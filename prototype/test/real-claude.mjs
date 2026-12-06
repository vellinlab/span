import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const [binary, executable, screenshot, ssh] = process.argv.slice(2);
const profile = await mkdtemp(join(tmpdir(), 'span-claude-'));
const workspaceName = 'Claude 工作区';
const workspace = join(profile, workspaceName);
const config = join(profile, 'claude');
const model = 'claude-sonnet-4-6';
const initial = '核对 Claude 的推理与工具审批。';
const next = '继续已保存的 Claude 会话。';
const reasoningStart = '先检查当前任务。';
const reasoningUpdate = '随后核对命令与权限。';
const command = 'echo span-claude-tool';
const answer = '已完成 Claude 的首次检查。';
const continued = 'Claude 已继续原会话。';
const objective = '验收结束时保持工作目录不变。';
const delegate = '委派子代理检查临时工作区。';
const childPrompt = '执行给定的验收命令并报告结果。';
const childAnswer = '子代理已核对验收标记。';
const delegateAnswer = '父会话收到子代理结果。';
const childCommand = "printf 'span-claude-child-%s\\n' {01..48}";
const toolId = 'toolu_span_claude_command';
const delegateId = 'toolu_span_claude_delegate';
const childToolId = 'toolu_span_claude_child_cmd';
let releaseReasoning;
let releaseTool;
let toolResult;
let childToolResult;
let resumedWithHistory = false;
let failure;
let messages = 0;

const gateway = createServer(async (request, response) => {
  try {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && path === '/v1/models') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: model, type: 'model', display_name: 'Claude Sonnet',
        created_at: '2026-01-01T00:00:00Z' }], has_more: false, first_id: model, last_id: model }));
      return;
    }
    if (path === '/v1/messages/count_tokens') {
      request.resume();
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ input_tokens: 32 }));
      return;
    }
    assert.equal(path, '/v1/messages');
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = JSON.parse(data);
    const message = { id: `msg_span_${++messages}`, type: 'message', role: 'assistant', content: [],
      model: body.model, stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 32, output_tokens: 0, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 } };
    if (!body.stream) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ...message, stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Claude 会话检查' }] }));
      return;
    }
    const users = body.messages.filter(message => message.role === 'user');
    const last = users.at(-1)?.content;
    const lastText = typeof last === 'string' ? last : (last ?? [])
      .filter(part => part.type === 'text').map(part => part.text).join('\n');
    const results = new Map((Array.isArray(last) ? last : []).filter(part => part.type === 'tool_result')
      .map(part => [part.tool_use_id, part.content]));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (type, value = {}) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
    const start = (index, content_block) => emit('content_block_start', { index, content_block });
    const delta = (index, delta) => emit('content_block_delta', { index, delta });
    const stop = index => emit('content_block_stop', { index });
    const reply = text => {
      start(0, { type: 'text', text: '' });
      delta(0, { type: 'text_delta', text });
      stop(0);
    };
    const tool = (index, id, name, input) => {
      start(index, { type: 'tool_use', id, name, input: {} });
      delta(index, { type: 'input_json_delta', partial_json: JSON.stringify(input) });
      stop(index);
    };
    emit('message_start', { message });
    let stopReason = 'end_turn';
    if (results.has(childToolId)) {
      childToolResult = JSON.stringify(results.get(childToolId));
      reply(childAnswer);
    } else if (results.has(delegateId)) {
      reply(delegateAnswer);
    } else if (results.has(toolId)) {
      toolResult = JSON.stringify(results.get(toolId));
      reply(answer);
    } else if (lastText.includes(childPrompt) && body.tools?.some(tool => tool.name === 'Bash')) {
      tool(0, childToolId, 'Bash', { command: childCommand, description: '输出子代理验收标记' });
      stopReason = 'tool_use';
    } else if (lastText.includes(delegate) && body.tools?.length) {
      const nativeAgent = body.tools.find(tool => ['Agent', 'Task'].includes(tool.name));
      assert.ok(nativeAgent, 'Claude must advertise its native delegation tool');
      tool(0, delegateId, nativeAgent.name, {
        description: '核对验收标记', prompt: childPrompt, subagent_type: 'general-purpose',
      });
      stopReason = 'tool_use';
    } else if (lastText.includes(next) && JSON.stringify(users).includes(initial)) {
      resumedWithHistory = true;
      reply(continued);
    } else if (lastText.includes(initial) && body.tools?.length) {
      start(0, { type: 'thinking', thinking: '' });
      delta(0, { type: 'thinking_delta', thinking: reasoningStart });
      await new Promise(done => { releaseReasoning = done; });
      delta(0, { type: 'thinking_delta', thinking: '\n' + reasoningUpdate });
      delta(0, { type: 'signature_delta', signature: 'span-fixture-thinking' });
      stop(0);
      await new Promise(done => { releaseTool = done; });
      tool(1, toolId, 'Bash', { command, description: '输出验收标记' });
      stopReason = 'tool_use';
    } else {
      reply('Claude 会话检查');
    }
    emit('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 12 } });
    emit('message_stop');
    response.end();
  } catch (error) {
    failure = error;
    if (!response.headersSent) response.writeHead(400, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Unexpected fixture request' } }));
  }
});
gateway.listen(0, '127.0.0.1');
await once(gateway, 'listening');

const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const remoteBin = '/home/span-preview-ci/.claude-agent-acp/bin';
const wrapper = join(remoteBin, 'claude-agent-acp');
const remoteLog = join(config, 'acp-stderr.log');
let app;
let page;
try {
  await mkdir(workspace);
  await mkdir(config);
  await writeFile(join(config, 'settings.json'), JSON.stringify({ permissions: {
    defaultMode: 'default', allow: ['Agent', 'Task'], ask: ['Bash'],
  } }));
  const env = {
    CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false', DISABLE_AUTOUPDATER: '1',
    ANTHROPIC_API_KEY: 'span-fixture', ANTHROPIC_MODEL: model,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + gateway.address().port,
  };
  if (ssh) {
    await mkdir(remoteBin, { recursive: true });
    const exports = Object.entries(env).map(([key, value]) => key + '=' + shellQuote(value)).join(' ');
    await writeFile(wrapper, `#!/bin/sh\nexec env ${exports} ${shellQuote(resolve(executable))} "$@" 2>>${shellQuote(remoteLog)}\n`,
      { mode: 0o755 });
    execFileSync('chmod', ['0711', profile]);
    execFileSync('chown', ['-R', 'span-preview-ci:span-preview-ci', config]);
  }
  async function open(selectConnection) {
    app = await electron.launch({
      executablePath: binary, args: ['--no-sandbox', '--disable-gpu'],
      env: { ...process.env, ...env, SPAN_PREVIEW_PROFILE: profile, SPAN_CLAUDE_ACP_PATH: resolve(executable) },
    });
    page = await app.firstWindow();
    if (selectConnection) {
      await page.getByRole('button', { name: '主机', exact: true }).click();
      if (ssh) await page.getByLabel('SSH 目标').fill(ssh);
      else {
        await app.evaluate(({ dialog }, directory) => {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
        }, workspace);
        await page.locator('.host-form').getByRole('button', { name: '选择本地工作区' }).click();
        await page.locator('.host-form').getByText(workspaceName, { exact: true }).waitFor();
      }
      await page.getByLabel('Agent 后端').selectOption('claude');
      await page.getByRole('button', { name: ssh ? '连接 SSH' : '连接本机', exact: true }).click();
    }
    await page.locator('.connection[data-route="stdio"]').filter({
      hasText: 'Claude Code · ' + (ssh ?? '本机'), has: page.locator('i.ready'),
    }).waitFor({ timeout: 40_000 });
  }

  async function send(text) {
    const composer = page.getByRole('textbox', { name: '消息' });
    await composer.fill(text);
    await composer.press('Enter');
  }

  async function narrow() {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
    await page.waitForFunction(() => Math.abs(innerWidth - 740) <= 2 && Math.abs(innerHeight - 520) <= 2);
  }

  await open(true);
  await narrow();
  const quota = page.getByRole('button', { name: '订阅额度', exact: true });
  await quota.waitFor();
  assert.match(await quota.getAttribute('aria-description'), /^Claude Code · /);
  assert.equal(await page.getByRole('button', { name: '上下文余量', exact: true }).count(), 0,
    'Claude subscription support alone must not add a context indicator.');
  await quota.press('Enter');
  const subscription = page.getByRole('region', { name: '订阅额度', exact: true });
  await subscription.getByText('等待后端上报订阅额度。', { exact: true }).waitFor();
  assert.equal(await subscription.getByRole('button', { name: '刷新用量' }).count(), 0);
  await subscription.getByRole('button', { name: '关闭面板' }).press('Escape');
  await send(initial);
  const reasoning = page.getByRole('button', { name: '实时任务进度' });
  await reasoning.getByText(reasoningStart, { exact: true }).waitFor();
  const position = await reasoning.boundingBox();
  releaseReasoning();
  await reasoning.getByText(reasoningUpdate, { exact: true }).waitFor();
  assert.deepEqual(await reasoning.boundingBox(), position);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-reasoning.png') });
  releaseTool();
  const approval = page.getByRole('button', { name: '仅允许这次', exact: true });
  await approval.waitFor();
  assert.equal(await page.getByLabel('待执行命令').textContent(), command);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-approval.png') });
  await approval.press('Enter');
  const transcript = () => page.getByTestId('transcript');
  await transcript().getByText(answer, { exact: true }).waitFor();
  assert.match(toolResult ?? '', /span-claude-tool/);
  await page.getByRole('button', { name: '发送', exact: true }).waitFor();
  await send('/usage');
  const usage = page.getByRole('region', { name: '用量', exact: true });
  const recentUsage = usage.getByRole('region', { name: '最近一次用量' });
  await recentUsage.getByText('总计', { exact: true }).waitFor();
  await recentUsage.getByText('缓存写入', { exact: true }).waitFor();
  await usage.getByRole('button', { name: '关闭面板' }).press('Escape');
  await app.close();

  await open(false);
  await transcript().getByText(answer, { exact: true }).waitFor();
  await transcript().getByRole('button', { name: '任务过程', exact: true }).last().press('Enter');
  await transcript().locator('[data-card="command"]').filter({ hasText: command }).waitFor();
  assert.equal(await transcript().getByText(initial, { exact: true }).count(), 1);
  await send(next);
  await transcript().getByText(continued, { exact: true }).waitFor();
  assert.ok(resumedWithHistory, 'Claude should receive the original request on resume');
  await page.getByRole('button', { name: '发送', exact: true }).waitFor();
  await narrow();
  await send('/goal ' + objective);
  const goal = page.locator('.goal-strip').filter({ hasText: objective });
  await goal.waitFor();
  await page.getByRole('button', { name: '发送', exact: true }).waitFor();
  await goal.getByText('已启用', { exact: true }).waitFor();
  assert.ok(await goal.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const composer = document.querySelector('.composer').getBoundingClientRect();
    return bounds.bottom < composer.top && Math.abs(bounds.left - composer.left) <= 1;
  }), 'The Goal card belongs above the composer and aligns with it');
  await goal.click();
  const goalPanel = page.getByRole('region', { name: '会话目标', exact: true });
  await goalPanel.getByRole('button', { name: '编辑', exact: true }).waitFor();
  assert.equal(await goalPanel.getByRole('button', { name: '暂停', exact: true }).count(), 0);
  assert.equal(await goalPanel.getByRole('button', { name: '继续', exact: true }).count(), 0);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-goal.png') });
  await goalPanel.getByRole('button', { name: '清除', exact: true }).click();
  await goal.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '发送', exact: true }).waitFor();
  // Goal can leave its Claude session in Auto mode. Start the approval case
  // in a fresh session that uses the fixture's interactive permission mode.
  await send('/new');
  await page.getByPlaceholder('描述要完成的任务…').waitFor();
  await send(delegate);
  const childCard = () => transcript().locator('[data-card="delegation"]').last();
  const openChild = () => childCard().getByRole('button', { name: /^查看 .+ 的会话记录$/ });
  await childCard().locator('summary').click();
  await openChild().waitFor();
  assert.equal(await childCard().locator('summary .card-status').count(), 0);
  await childCard().locator('.agent-state[data-status="running"]').waitFor();
  const pendingCommand = page.getByLabel('待执行命令');
  await pendingCommand.waitFor();
  assert.equal(await pendingCommand.textContent(), childCommand);
  const approvalCard = page.getByRole('region', { name: '执行命令', exact: true });
  await approvalCard.getByText('子代理', { exact: true }).waitFor();
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-subagent-approval.png') });
  await openChild().click();
  const childTranscript = () => page.getByTestId('subagent-transcript');
  const delegatedPrompt = childTranscript().getByText(childPrompt, { exact: true });
  await delegatedPrompt.waitFor();
  const promptOffset = await delegatedPrompt.evaluate(element =>
    element.getBoundingClientRect().top - element.closest('.timeline').getBoundingClientRect().top);
  assert.ok(promptOffset >= 0 && promptOffset <= 36, `Short child transcripts should start under the header (${promptOffset}px)`);
  await approvalCard.getByRole('button', { name: '仅允许这次', exact: true }).press('Enter');
  await childTranscript().getByText(childAnswer, { exact: true }).waitFor();
  assert.match(childToolResult ?? '', /span-claude-child-01.*span-claude-child-48/);
  await transcript().getByText(delegateAnswer, { exact: true }).waitFor();
  assert.equal(await transcript().getByText(childAnswer, { exact: true }).count(), 0);
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-subagent.png') });
  const childPanel = () => page.locator('.agent-panel[data-kind="subagent"]');
  await childPanel().getByRole('button', { name: '关闭面板' }).press('Escape');
  await childPanel().waitFor({ state: 'hidden' });
  assert.ok(await openChild().evaluate(button => button === button.ownerDocument.activeElement));
  await page.getByRole('button', { name: '发送', exact: true }).waitFor();
  await app.close();
  await open(false);
  await narrow();
  await transcript().getByText(delegateAnswer, { exact: true }).waitFor();
  await childCard().locator('summary').click();
  await openChild().click();
  await childTranscript().getByText(childAnswer, { exact: true }).waitFor();
  await childTranscript().getByText(childPrompt, { exact: true }).waitFor();
  await childTranscript().getByRole('button', { name: '任务过程', exact: true }).last().press('Enter');
  const restoredCommand = childTranscript().locator('[data-card="command"]').filter({ hasText: childCommand });
  await restoredCommand.locator('summary').press('Enter');
  const restoredOutput = restoredCommand.getByLabel('工具输出', { exact: true });
  const firstOutputLine = restoredOutput.getByText('span-claude-child-01', { exact: true });
  await firstOutputLine.waitFor();
  await restoredOutput.scrollIntoViewIfNeeded();
  await restoredOutput.focus();
  const outputSize = await restoredOutput.evaluate(element => ({
    height: element.clientHeight,
    contentHeight: element.scrollHeight,
    transcriptHeight: element.closest('.timeline').clientHeight,
  }));
  assert.ok(outputSize.contentHeight > outputSize.height && outputSize.height <= outputSize.transcriptHeight - 60,
    `Long output should leave room for the card heading and controls (${JSON.stringify(outputSize)})`);
  assert.ok(await restoredOutput.locator('.output-line').count() < 40, 'Only nearby output lines should be mounted');
  const childScroll = await childTranscript().evaluate(element => element.scrollTop);
  const parentScroll = await transcript().evaluate(element => element.scrollTop);
  if (screenshot) await page.screenshot({ path: screenshot });
  await page.keyboard.press('End');
  await page.waitForFunction(() => {
    const output = document.querySelector('[data-testid="subagent-transcript"] [aria-label="工具输出"]');
    return output && output.scrollHeight - output.clientHeight - output.scrollTop <= 2;
  });
  const lastOutputLine = restoredOutput.getByText('span-claude-child-48', { exact: true });
  await lastOutputLine.waitFor();
  assert.ok(await lastOutputLine.evaluate(element => {
    const line = element.getBoundingClientRect();
    const output = element.closest('.output-scroll').getBoundingClientRect();
    const child = element.closest('.timeline').getBoundingClientRect();
    return line.top >= Math.max(output.top, child.top) - 1 && line.bottom <= Math.min(output.bottom, child.bottom) + 1;
  }), 'The final line should be visible inside the child transcript');
  assert.ok(await restoredOutput.evaluate(element => element === document.activeElement));
  assert.equal(await childTranscript().evaluate(element => element.scrollTop), childScroll);
  assert.equal(await transcript().evaluate(element => element.scrollTop), parentScroll);
  const copyOutput = restoredCommand.getByRole('button', { name: '复制输出', exact: true });
  await copyOutput.click();
  await restoredCommand.locator('[title="已复制输出"]').waitFor();
  const copiedOutput = (await app.evaluate(({ clipboard }) => clipboard.readText())).trim().split(/\r?\n/);
  assert.deepEqual(copiedOutput, Array.from({ length: 48 }, (_, index) =>
    `span-claude-child-${String(index + 1).padStart(2, '0')}`));
  await childPanel().getByRole('button', { name: '关闭面板' }).press('Escape');
  await send('/agents');
  const roster = page.getByRole('region', { name: '代理与团队', exact: true });
  const rosterChild = roster.getByRole('button', { name: /^查看 .+ 的会话记录$/ });
  await rosterChild.press('Enter');
  await childTranscript().getByText(childAnswer, { exact: true }).waitFor();
  const backToRoster = childPanel().getByRole('button', { name: '返回代理与团队' });
  assert.ok(await backToRoster.evaluate(button => button === button.ownerDocument.activeElement));
  if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-subagent-roster.png') });
  await backToRoster.press('Escape');
  assert.ok(await rosterChild.evaluate(button => button === button.ownerDocument.activeElement));
  await rosterChild.press('Escape');
  await roster.waitFor({ state: 'hidden' });
  assert.ok(await page.getByRole('textbox', { name: '消息' }).evaluate(box => box === box.ownerDocument.activeElement));
  assert.equal(failure, undefined);
  console.log(`Verified Claude Code ACP reasoning, approvals, usage, goals, and restored child transcripts on ${ssh ?? process.platform}`);
} catch (error) {
  if (page) {
    console.error(await page.getByRole('alert').allTextContents().catch(() => []));
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-failure.png') }).catch(() => {});
  }
  if (failure) console.error(failure);
  if (ssh) {
    const stderr = await readFile(remoteLog, 'utf8').catch(() => '');
    if (stderr) console.error(stderr.slice(-6000));
  }
  throw error;
} finally {
  releaseReasoning?.();
  releaseTool?.();
  await app?.close().catch(() => {});
  gateway.closeAllConnections();
  gateway.close();
  if (ssh) await rm(wrapper, { force: true });
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
