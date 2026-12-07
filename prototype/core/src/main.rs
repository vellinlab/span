#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

mod agent;
#[path = "../../../src/clipboard_html.rs"]
mod clipboard_html;
mod fixture;

use agent::Agent;

use base64::{Engine, engine::general_purpose::STANDARD};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, BufRead, BufWriter, Read, Write},
    path::PathBuf,
    sync::{Arc, Condvar, Mutex, mpsc},
    thread,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Output = Arc<Mutex<BufWriter<io::Stdout>>>;
const MAX_RICH_CLIPBOARD_BYTES: usize = 1024 * 1024;

fn send(output: &Output, packet: Value) -> io::Result<()> {
    let mut output = output.lock().expect("stdout lock");
    serde_json::to_writer(&mut *output, &packet)?;
    output.write_all(b"\n")?;
    output.flush()
}

fn event(output: &Output, kind: &str, generation: u64, payload: Value) -> io::Result<()> {
    send(
        output,
        json!({"event":kind,"generation":generation,"data":payload}),
    )
}

struct Terminal {
    generation: u64,
    child: Box<dyn Child + Send + Sync>,
    master: Box<dyn MasterPty + Send>,
    input: mpsc::SyncSender<String>,
    output: Arc<TerminalOutput>,
}

impl Drop for Terminal {
    fn drop(&mut self) {
        self.output.close();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

const TERMINAL_OUTPUT_WINDOW: usize = 256 * 1024;

struct TerminalOutput {
    pending: Mutex<Option<usize>>,
    changed: Condvar,
}

impl TerminalOutput {
    fn new() -> Self {
        Self {
            pending: Mutex::new(Some(0)),
            changed: Condvar::new(),
        }
    }

    fn enqueue(&self, count: usize) -> bool {
        let mut pending = self
            .changed
            .wait_while(self.pending.lock().unwrap(), |pending| {
                pending.is_some_and(|bytes| bytes + count > TERMINAL_OUTPUT_WINDOW)
            })
            .unwrap();
        if let Some(bytes) = &mut *pending {
            *bytes += count;
            true
        } else {
            false
        }
    }

    fn acknowledge(&self, count: usize) {
        if let Some(bytes) = &mut *self.pending.lock().unwrap() {
            *bytes = bytes.saturating_sub(count);
        }
        self.changed.notify_one();
    }

    fn close(&self) {
        *self.pending.lock().unwrap() = None;
        self.changed.notify_one();
    }
}

fn ssh_destination(params: &Value) -> Result<Option<&str>> {
    let Some(target) = params
        .get("ssh")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    if target.starts_with('-')
        || target.len() > 512
        || !target
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"@.:_-%[]".contains(&b))
    {
        return Err("请使用 SSH 配置别名或 user@host。".into());
    }
    Ok(Some(target))
}

fn dimensions(params: &Value) -> PtySize {
    PtySize {
        cols: params["cols"].as_u64().unwrap_or(80).clamp(2, 500) as u16,
        rows: params["rows"].as_u64().unwrap_or(24).clamp(2, 250) as u16,
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn terminal_start(params: &Value, output: &Output, generation: u64) -> Result<Terminal> {
    let pair = native_pty_system().openpty(dimensions(params))?;
    let mut command;
    if let Some(target) = ssh_destination(params)? {
        command = CommandBuilder::new("ssh");
        command.args(["-tt", "--", target]);
    } else {
        let shell = if cfg!(windows) {
            env::var_os("COMSPEC").unwrap_or_else(|| "cmd.exe".into())
        } else {
            env::var_os("SHELL").unwrap_or_else(|| "/bin/bash".into())
        };
        command = CommandBuilder::new(shell);
        command.cwd(process_directory(params)?);
    }
    command.env("TERM", "xterm-256color");
    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let child = pair.slave.spawn_command(command)?;
    drop(pair.slave);
    let (input, keyboard) = mpsc::sync_channel::<String>(32);
    let write_output = output.clone();
    thread::spawn(move || {
        // The service must be able to read acknowledgments while a large paste waits on the PTY.
        while let Ok(data) = keyboard.recv() {
            if let Err(error) = writer
                .write_all(data.as_bytes())
                .and_then(|()| writer.flush())
            {
                let _ = event(
                    &write_output,
                    "terminal-error",
                    generation,
                    json!(error.to_string()),
                );
                break;
            }
        }
    });

    let flow = Arc::new(TerminalOutput::new());
    let read_flow = flow.clone();
    let output = output.clone();
    thread::spawn(move || {
        let mut buffer = [0; 16384];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 {
                break;
            }
            if !read_flow.enqueue(count) {
                // Older versions of ConPTY require the output pipe to be drained during close.
                continue;
            }
            let data = STANDARD.encode(&buffer[..count]);
            if event(&output, "terminal", generation, json!(data)).is_err() {
                return;
            }
        }
        let _ = event(&output, "terminal-closed", generation, Value::Null);
    });
    Ok(Terminal {
        generation,
        child,
        master: pair.master,
        input,
        output: flow,
    })
}

fn workspace(params: &Value) -> Result<PathBuf> {
    let cwd = params["cwd"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("尚未选择工作区。")?;
    let cwd = fs::canonicalize(cwd)?;
    if !cwd.is_dir() {
        return Err("工作区必须是目录。".into());
    }
    Ok(cwd)
}

fn process_directory(params: &Value) -> Result<PathBuf> {
    let _ = workspace(params)?;
    // Windows canonical paths carry a verbatim prefix that cmd.exe treats as UNC.
    Ok(PathBuf::from(
        params["cwd"].as_str().expect("validated workspace"),
    ))
}

fn entry_path(params: &Value) -> Result<PathBuf> {
    let root = workspace(params)?;
    let path = root
        .join(params["path"].as_str().unwrap_or_default())
        .canonicalize()?;
    if !path.starts_with(root) {
        return Err("路径超出工作区。".into());
    }
    Ok(path)
}

fn files(params: &Value) -> Result<Value> {
    let path = entry_path(params)?;
    let mut entries = fs::read_dir(path)?
        .filter_map(std::result::Result::ok)
        .take(2000)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let kind = entry.file_type().ok()?;
            (kind.is_dir() || kind.is_file()).then_some((!kind.is_dir(), name))
        })
        .collect::<Vec<_>>();
    entries.sort_unstable();
    Ok(json!(
        entries
            .into_iter()
            .map(|(file, name)| json!({"name":name,"directory":!file}))
            .collect::<Vec<_>>()
    ))
}

fn preview(params: &Value, describe_binary: bool) -> Result<Value> {
    const MAX_TEXT: u64 = 256 * 1024;
    const MAX_IMAGE: u64 = 4 * 1024 * 1024;
    const MAX_DOCUMENT: u64 = 12 * 1024 * 1024;
    let path = entry_path(params)?;
    if !fs::metadata(&path)?.is_file() {
        return Err("请选择一个普通文件。".into());
    }
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let image = match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    };
    if params["imageOnly"] == true && image.is_none() {
        return Err("请选择 PNG、JPEG、GIF 或 WebP 图片。".into());
    }
    let document = matches!(ext.as_str(), "pdf" | "docx" | "xlsx");
    let (limit, limit_error) = if image.is_some() {
        (MAX_IMAGE, "图片预览支持不超过 4 MiB 的文件。")
    } else if document {
        (MAX_DOCUMENT, "文档预览支持不超过 12 MiB 的文件。")
    } else {
        (MAX_TEXT, "文本预览支持不超过 256 KiB 的文件。")
    };
    if describe_binary
        && (image.is_some() || document)
        && let Some(path) = path.to_str()
    {
        let kind = if image.is_some() { "image" } else { &ext };
        return Ok(json!({
            "kind":kind,"mime":image,"file":path,"limit":limit,"limitError":limit_error
        }));
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(limit_error.into());
    }
    if let Some(image) = image {
        return Ok(json!({"kind":"image","mime":image,"data":STANDARD.encode(bytes)}));
    }
    if document {
        return Ok(json!({"kind":ext,"data":STANDARD.encode(bytes)}));
    }
    let text = String::from_utf8(bytes).map_err(|_| "暂不支持这种文件格式。")?;
    if text.contains('\0') {
        return Err("暂不支持这种文件格式。".into());
    }
    let kind = if matches!(ext.as_str(), "md" | "markdown") {
        "markdown"
    } else {
        "text"
    };
    Ok(json!({"kind":kind,"data":text}))
}

#[derive(Default)]
struct Service {
    agent: Option<Agent>,
    terminal: Option<Terminal>,
}

impl Service {
    fn request(&mut self, output: &Output, message: &Value) -> Result<Value> {
        let params = &message["params"];
        let generation = params["generation"].as_u64().unwrap_or(0);
        match message["method"].as_str().unwrap_or_default() {
            "agent.start" => {
                self.agent.take();
                self.agent = Some(Agent::start(params, output, generation)?);
            }
            "agent.close" => {
                if self
                    .agent
                    .as_ref()
                    .is_some_and(|agent| agent.generation == generation)
                {
                    self.agent.take();
                }
            }
            "agent.send" => {
                let agent = self
                    .agent
                    .as_ref()
                    .filter(|agent| agent.generation == generation)
                    .ok_or("Agent 尚未连接。")?;
                agent.send(&params["packet"])?;
            }
            "terminal.start" => {
                self.terminal.take();
                self.terminal = Some(terminal_start(params, output, generation)?);
            }
            "terminal.close" => {
                if self
                    .terminal
                    .as_ref()
                    .is_some_and(|terminal| terminal.generation == generation)
                {
                    self.terminal.take();
                }
            }
            "terminal.write" => {
                let terminal = self
                    .terminal
                    .as_ref()
                    .filter(|terminal| terminal.generation == generation)
                    .ok_or("终端尚未连接。")?;
                let input = params["data"].as_str().ok_or("无效的终端输入。")?;
                terminal
                    .input
                    .try_send(input.to_owned())
                    .map_err(|error| match error {
                        mpsc::TrySendError::Full(_) => "终端输入队列已满，请稍后重试。",
                        mpsc::TrySendError::Disconnected(_) => "终端尚未连接。",
                    })?;
            }
            "terminal.ack" => {
                if let Some(terminal) = self
                    .terminal
                    .as_ref()
                    .filter(|terminal| terminal.generation == generation)
                {
                    let bytes = params["bytes"]
                        .as_u64()
                        .unwrap_or(0)
                        .min(TERMINAL_OUTPUT_WINDOW as u64);
                    terminal.output.acknowledge(bytes as usize);
                }
            }
            "terminal.resize" => {
                let terminal = self
                    .terminal
                    .as_ref()
                    .filter(|terminal| terminal.generation == generation)
                    .ok_or("终端尚未连接。")?;
                terminal.master.resize(dimensions(params))?;
            }
            "files.list" => return files(params),
            "files.preview" => return preview(params, false),
            "files.previewBinary" => return preview(params, true),
            "clipboard.rich" => {
                let markdown = params["markdown"]
                    .as_str()
                    .filter(|text| text.len() <= MAX_RICH_CLIPBOARD_BYTES)
                    .ok_or("富文本超出长度限制，请使用 /copy markdown。")?;
                return Ok(json!(clipboard_html::rich_html(markdown)));
            }
            _ => return Err("未知的工作台请求。".into()),
        }
        Ok(Value::Null)
    }
}

fn main() -> Result<()> {
    match env::args().nth(1).as_deref() {
        Some("--fixture") => return fixture::run(),
        Some("--pi-fixture") => return agent::pi_fixture(),
        _ => {}
    }
    let output = Arc::new(Mutex::new(BufWriter::new(io::stdout())));
    let mut service = Service::default();
    for line in io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line?)?;
        let response = match service.request(&output, &message) {
            Ok(value) => json!({"id":message["id"],"result":value}),
            Err(error) => json!({"id":message["id"],"error":error.to_string()}),
        };
        send(&output, response)?;
    }
    Ok(())
}
