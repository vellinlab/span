import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Copy, Eye, Pencil, Save, X } from 'lucide-react';
import { FileReferenceName } from './file-reference-name.jsx';
import { FileMarkdown } from './markdown.jsx';
import { TextFile } from './text-file.jsx';

const tabLimit = 8;
const normalizeLines = text => text.replace(/\r\n?/g, '\n');
const markdownPath = /\.(?:md|markdown)$/i;
const binaryPath = /\.(?:pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|svg|zip|gz|exe)$/i;

export function canvasDirty(tab) {
  return !tab.readOnly && tab.draft !== normalizeLines(tab.original ?? '');
}

export function useCanvas(refreshDirectory) {
  const [tabs, setTabs] = useState([]);
  const currentTabs = useRef(tabs);
  currentTabs.current = tabs;
  const pending = useRef(new Set());
  const positions = useRef(new Map());
  const [closePrompt, setClosePrompt] = useState(null);
  const dirty = tabs.filter(canvasDirty).length;
  useEffect(() => { window.span.canvasDrafts?.(dirty); }, [dirty]);

  const lookup = useCallback((root, path) =>
    currentTabs.current.find(tab => tab.root === root && tab.path === path), []);
  const update = useCallback((id, patch) => {
    setTabs(tabs => tabs.map(tab => tab.id === id ? { ...tab, ...patch } : tab));
  }, []);
  const add = useCallback((workspace, file, readOnly = false) => {
    const open = file && lookup(file.root, file.path);
    if (open && (!open.readOnly || readOnly)) return open;
    if (!open && currentTabs.current.length >= tabLimit) return null;
    const original = readOnly ? null : file?.data ?? null;
    const tab = {
      id: open?.id ?? crypto.randomUUID(), workspace, root: file?.root ?? workspace,
      path: file?.path ?? '', name: file?.path ?? '未命名.md',
      readOnly, original, draft: normalizeLines(original ?? ''), mode: 'edit',
    };
    positions.current.set(tab.id, readOnly ? { view: file.view } : {});
    setTabs(tabs => open ? tabs.map(value => value.id === open.id ? tab : value) : [...tabs, tab]);
    return tab;
  }, [lookup]);
  const remove = useCallback(id => {
    positions.current.delete(id);
    setClosePrompt(null);
    setTabs(tabs => tabs.filter(tab => tab.id !== id));
  }, []);
  const position = useCallback(id => positions.current.get(id), []);

  async function save(tab, destination = tab.path || tab.name) {
    if (!tab || pending.current.has(tab.id)) return;
    const path = destination === tab.path ? destination : destination.trim().replaceAll('\\', '/');
    const same = path === tab.path;
    if (!path || binaryPath.test(path)) {
      update(tab.id, { error: '请选择 Markdown、代码或其他纯文本文件名。' });
      return;
    }
    const original = same ? tab.original : null;
    const crlf = tab.original?.includes('\r\n') && !/(?<!\r)\n/.test(tab.original);
    const data = crlf ? tab.draft.replaceAll('\n', '\r\n') : tab.draft;
    pending.current.add(tab.id);
    update(tab.id, { saving: true, saved: false, error: null });
    try {
      await window.span.request('files.save', { cwd: tab.root, path, original, text: data });
      update(tab.id, { path, name: path, original: data, saved: true, copy: false });
      if (!same) refreshDirectory();
    } catch (error) {
      update(tab.id, { error: error.message });
    } finally {
      pending.current.delete(tab.id);
      update(tab.id, { saving: false });
    }
  }

  return { tabs, add, lookup, update, remove, save, closePrompt, setClosePrompt, position };
}

export const CanvasTabs = memo(function CanvasTabs({ tabs, active, select, previewName, previewPath }) {
  const list = useRef(null);
  const current = useRef(null);
  const selection = active ?? previewPath;
  const count = tabs.length;
  useLayoutEffect(() => {
    const strip = list.current;
    const workspace = strip.closest('.workspace-area');
    const reveal = tab => {
      if (!tab || !strip.clientWidth) return;
      const viewport = strip.getBoundingClientRect();
      const bounds = tab.getBoundingClientRect();
      if (bounds.left < viewport.left) strip.scrollLeft += Math.floor(bounds.left - viewport.left);
      else if (bounds.right > viewport.right) strip.scrollLeft += Math.ceil(bounds.right - viewport.right);
    };
    reveal(current.current);
    let frame;
    const scheduleReveal = () => {
      if (frame !== undefined) return;
      // Wait for the resized scrollport to settle before moving within it.
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const focused = document.activeElement;
        reveal(focused?.parentElement === strip ? focused : current.current);
      });
    };
    const resize = new ResizeObserver(scheduleReveal);
    resize.observe(strip);
    for (const tab of strip.children) resize.observe(tab);
    // Returning to the same width within a frame can reset scrollLeft without emitting a resize.
    const split = new MutationObserver(scheduleReveal);
    if (workspace) split.observe(workspace, { attributeFilter: ['style', 'data-preview-overlay'] });
    return () => {
      resize.disconnect();
      split.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [selection, count]);
  return <div ref={list} className="canvas-tab-list" role="group" aria-label="右侧标签">
    {tabs.map(tab => {
      const name = tab.name.split('/').at(-1) || '未命名画布';
      const path = tab.path || tab.name;
      const selected = tab.id === active;
      const dirty = canvasDirty(tab);
      return <button type="button" key={tab.id} title={path} ref={selected ? current : null}
        aria-label={name} aria-description={dirty ? '未保存' : undefined} aria-pressed={selected} onClick={() => select(tab)}>
        <FileReferenceName name={name} path={path} />{dirty && <i title="未保存" aria-hidden="true" />}
      </button>;
    })}
    {!active && previewName && <span className="canvas-preview-tab" ref={current} aria-current="true">
      <FileReferenceName name={previewName} path={previewPath} />
    </span>}
  </div>;
});

export function CanvasEditor({ tab, position, update, save, closing, cancelClose, discard }) {
  const editor = useRef(null);
  const filename = useRef(null);
  const edit = tab.mode === 'edit';
  const dirty = canvasDirty(tab);
  const chooseName = !tab.path || tab.copy;
  const name = tab.copy ? tab.copyName : tab.name;
  const markdown = markdownPath.test(name);
  const saveDraft = () => save(tab, chooseName ? name : tab.path);
  function selectMode(mode) {
    if (tab.mode === mode) return;
    update(tab.id, { mode });
    if (mode === 'edit') requestAnimationFrame(() => editor.current?.focus({ preventScroll: true }));
  }
  useLayoutEffect(() => {
    const textarea = editor.current;
    const { start, end, direction, top, left } = position;
    if (!textarea || start === undefined) return;
    textarea.setSelectionRange(start, end, direction);
    textarea.scrollTo({ top, left });
  }, [edit, position]);
  function rememberSelection(event) {
    const input = event.currentTarget;
    Object.assign(position, { start: input.selectionStart, end: input.selectionEnd,
      direction: input.selectionDirection, top: input.scrollTop, left: input.scrollLeft });
  }

  return <section className="canvas-editor" data-format={markdown ? 'markdown' : undefined}
    aria-label={edit ? '编辑画布' : '画布预览'} onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.altKey || event.shiftKey ||
        !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    saveDraft();
  }}>
    <div className="canvas-toolbar">
      <div className="canvas-mode-switch" role="group" aria-label="画布视图">
        <button type="button" aria-label="编辑" title="编辑" aria-pressed={edit} onClick={() => selectMode('edit')}>
          <Pencil size={13} aria-hidden="true" /><span>编辑</span>
        </button>
        <button type="button" aria-label="预览" title="预览" aria-pressed={!edit} onClick={() => selectMode('preview')}>
          <Eye size={14} aria-hidden="true" /><span>预览</span>
        </button>
      </div>
      {chooseName ? <input ref={filename} aria-label="文件名" value={name} title={name} placeholder="文件名或工作区相对路径"
        onChange={event => update(tab.id, { [tab.copy ? 'copyName' : 'name']: event.target.value, error: null })}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) saveDraft(); }} />
        : <span role="status">{tab.saving ? '正在保存…' : dirty ? '未保存' : tab.saved ? '已保存' : ''}</span>}
      <div className="canvas-actions">
        {tab.path && <button type="button" className="icon-button canvas-copy" disabled={tab.saving}
          aria-label={tab.copy ? '取消另存' : '另存副本'} title={tab.copy ? '取消另存' : '另存副本'}
          onClick={() => {
            update(tab.id, { copy: !tab.copy, copyName: tab.path.replace(/(\.[^/.]+)?$/, ' 副本$1') });
            if (!tab.copy) requestAnimationFrame(() => filename.current?.select());
          }}>{tab.copy ? <X size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}</button>}
        <button type="button" className="canvas-save" title="保存 (Ctrl+S)" onClick={saveDraft}
          disabled={tab.saving || (!chooseName && !dirty)}><Save size={14} aria-hidden="true" />保存</button>
      </div>
    </div>
    {tab.error && <p className="canvas-error" role="alert">{tab.error}</p>}
    {closing && <div className="canvas-confirm" role="alert">
      <span>放弃此画布的未保存修改？</span>
      <button type="button" onClick={cancelClose}>继续编辑</button>
      <button type="button" onClick={discard}>放弃修改</button>
    </div>}
    {edit ? <textarea ref={editor} aria-label="画布内容" spellCheck={false} value={tab.draft}
      onSelect={rememberSelection} onScroll={rememberSelection}
      onChange={event => {
        rememberSelection(event);
        update(tab.id, { draft: event.target.value, saved: false });
      }} />
      : <div className="canvas-rendered" tabIndex={0}>
        {markdown ? <FileMarkdown text={tab.draft} /> : <TextFile path={name} text={tab.draft} />}
      </div>}
  </section>;
}
