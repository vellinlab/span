import { _electron as electron } from 'playwright';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { pasteNativeImage, samplePng } from './clipboard-image.mjs';

const args = process.argv.slice(2);
const [binary, route = 'stdio', ssh] = args.filter(arg => !arg.startsWith('--'));
const imageTest = args.includes('--image');
const diffTest = args.includes('--diff');
const reviewTest = args.includes('--review');
const skillsTest = args.includes('--skills');
const agentTest = args.includes('--agents');
const expected = imageTest ? 'Span preview sent two images.' : 'Span preview is connected.';
const reviewResult = 'The modified heading no longer matches the documented section.';
const imageName = '会话验收.png';
const profile = await mkdtemp(join(tmpdir(), 'span-real-'));
const image = join(profile, imageName);
const open = () => electron.launch({
  executablePath: binary,
  args: ['--no-sandbox', '--disable-gpu'],
  env: { ...process.env, SPAN_PREVIEW_PROFILE: profile },
});
async function checkChildTranscript(page) {
  const composer = page.getByRole('textbox', { name: '消息' });
  await composer.fill('/agents');
  await composer.press('Enter');
  const roster = page.getByRole('region', { name: '代理与团队', exact: true });
  const member = roster.getByRole('button', { name: /^查看 .+ 的会话记录$/ });
  await member.press('Enter');
  const trace = page.getByTestId('subagent-transcript');
  await trace.getByText('The child verified the keyboard navigation marker.', { exact: true }).waitFor();
  assert.equal(await page.getByTestId('transcript').locator('.agent-reply').getByText(
    'The child verified the keyboard navigation marker.', { exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  await member.waitFor();
  assert.ok(await member.evaluate(element => element === document.activeElement));
  await page.keyboard.press('Escape');
  await roster.waitFor({ state: 'detached' });
}
let app;
try {
  app = await open();
  const page = await app.firstWindow();
  const ready = page.locator(`.connection[data-route="${route}"]`).filter({ has: page.locator('i.ready') });
  if (ssh) {
    await page.locator('.connection').filter({ hasText: '本机' }).filter({ has: page.locator('i.ready') })
      .waitFor({ timeout: 30_000 });
    await page.getByRole('button', { name: '主机', exact: true }).click();
    await page.getByLabel('SSH 目标').fill(ssh);
    await page.getByRole('button', { name: '连接 SSH' }).click();
  }
  await (ssh ? ready.filter({ hasText: ssh }) : ready).waitFor({ timeout: 30_000 });
  if (diffTest || skillsTest) {
    const workspace = join(profile, 'git workspace');
    await mkdir(workspace);
    const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8' });
    git('init', '-q');
    if (diffTest) {
      await writeFile(join(workspace, 'README.md'), 'Committed text\n');
      git('add', 'README.md');
      git('-c', 'user.name=Span CI', '-c', 'user.email=ci@example.test', 'commit', '-qm', 'Workspace diff fixture');
      await writeFile(join(workspace, 'README.md'), 'Current working tree\n');
      await writeFile(join(workspace, 'Untracked notes.md'), 'Local notes\n');
    }
    if (skillsTest) {
      const skillDirectory = join(workspace, '.agents', 'skills', 'span-project-skill');
      await mkdir(skillDirectory, { recursive: true });
      await writeFile(join(skillDirectory, 'SKILL.md'), '---\nname: span-project-skill\ndescription: Check the Span project.\n---\n\nCheck the worktree.\n');
    }
    await app.evaluate(({ dialog }, workspace) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
    }, workspace);
    await page.getByRole('button', { name: '选择本地工作区', exact: true }).click();
    await page.locator('.breadcrumb-workspace').getByText('git workspace', { exact: true }).waitFor();
    await ready.waitFor({ timeout: 30_000 });
    if (skillsTest) {
      const composer = page.getByRole('textbox', { name: '消息' });
      await composer.fill('/skills span-project-skill');
      await composer.press('Enter');
      const panel = page.getByRole('region', { name: '技能', exact: true });
      await panel.getByText('span-project-skill', { exact: true }).waitFor();
      await panel.getByText('工作区', { exact: true }).waitFor();
      await panel.getByRole('searchbox', { name: '搜索技能' }).press('Escape');
      await panel.waitFor({ state: 'detached' });
      console.log('Verified shared Codex lists skills from the selected workspace before the first turn.');
    }
  }
  if (imageTest) {
    await page.getByRole('button', { name: '功能菜单', exact: true }).click();
    await page.getByRole('button', { name: '运行设置', exact: true }).click();
    const model = page.getByRole('region', { name: '运行设置', exact: true }).getByRole('combobox', { name: '模型', exact: true });
    const vision = model.locator('option[value="gpt-6.2-sol"]');
    await vision.waitFor({ state: 'attached' });
    await model.selectOption('gpt-6.2-sol');
    await page.getByRole('button', { name: '关闭面板' }).click();
    await writeFile(image, samplePng);
    await app.evaluate(({ dialog }, image) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [image] });
    }, image);
    await page.getByRole('button', { name: '添加本机文件' }).click();
    const draft = page.getByRole('list', { name: '待发送的附件' });
    await draft.getByRole('button', { name: '预览图片 · ' + imageName }).waitFor();
    await pasteNativeImage(app, page.getByRole('textbox', { name: '消息' }));
    await draft.getByRole('button', { name: '预览图片 · 截图 1.png', exact: true }).waitFor();
  }
  await page.getByRole('textbox', { name: '消息' }).fill(imageTest ? 'Check the preview image.' : 'Check the preview connection.');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const reply = page.getByText(expected, { exact: true });
  const alert = page.getByRole('alert');
  await reply.or(alert).first().waitFor({ timeout: 20_000 });
  if (await alert.isVisible()) throw new Error(await alert.innerText());
  await page.getByRole('button', { name: '发送', exact: true }).waitFor();
  assert.equal(await alert.count(), 0);
  const title = `Span CI Search ${randomUUID()}`;
  const composer = page.getByRole('textbox', { name: '消息' });
  if (agentTest) {
    await composer.fill('Check the preview child conversation.');
    await composer.press('Enter');
    const parentReply = page.getByTestId('transcript').getByText('The parent received the delegated result.', { exact: true });
    await parentReply.or(alert).first().waitFor();
    if (await alert.isVisible()) throw new Error(await alert.innerText());
    await page.getByRole('button', { name: '发送', exact: true }).waitFor();
    await checkChildTranscript(page);
  }
  if (diffTest) {
    await composer.fill('/diff');
    await composer.press('Enter');
    const diff = page.getByRole('region', { name: '工作区 Git 改动' });
    await diff.getByText('+Current working tree', { exact: true }).waitFor();
    await diff.getByText('Untracked notes.md', { exact: true }).waitFor();
    await diff.getByRole('button', { name: '关闭面板' }).press('Escape');
    console.log('Verified /diff against the real Codex App Server and a local Git worktree.');
  }
  if (reviewTest) {
    await composer.fill('/review');
    await composer.press('Enter');
    const transcript = page.getByTestId('transcript');
    await transcript.getByText('当前工作区改动', { exact: true }).waitFor();
    await transcript.locator('.agent-reply').getByText(reviewResult, { exact: true }).waitFor();
    await page.getByRole('button', { name: '停止', exact: true }).waitFor({ state: 'detached' });
    assert.equal(await transcript.getByText(reviewResult, { exact: true }).count(), 1);
    assert.equal(await transcript.locator('.user-message').getByText(/^Review the current code changes/).count(), 0);
    await composer.fill('/copy');
    await composer.press('Enter');
    await page.waitForFunction(() => document.querySelector('.composer textarea').value === '');
    const text = await app.evaluate(({ clipboard }) => clipboard.readText());
    assert.ok(text.startsWith(reviewResult) && text.includes('[P2] Keep the documented heading') &&
      text.includes('README.md:1-1'));
  }
  await composer.fill(`/rename ${title}`);
  await composer.press('Enter');
  await page.locator('.breadcrumb strong').filter({ hasText: title }).waitFor();
  await page.getByRole('button', { name: '搜索' }).click();
  const search = page.getByRole('textbox', { name: '搜索会话' });
  const catalog = page.getByTestId('session-catalog');
  await search.fill(title);
  await catalog.getByRole('treeitem', { name: title }).waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid="session-catalog"]')?.getAttribute('aria-busy') !== 'true');
  assert.equal(await catalog.getByText('搜索失败', { exact: true }).count(), 0);
  await search.fill(`${title} absent`);
  await catalog.getByRole('status').filter({ hasText: '没有匹配的会话' }).waitFor();
  if (imageTest) {
    await pasteNativeImage(app, composer);
    await page.getByRole('list', { name: '待发送的附件' })
      .getByRole('button', { name: '预览图片 · 截图 2.png', exact: true }).waitFor();
  }
  await app.close();
  if (imageTest) assert.equal((await readdir(join(profile, 'screenshots'))).length, 1);
  app = await open();
  const resumed = await app.firstWindow();
  await resumed.locator(`.connection[data-route="${route}"]`).filter({ has: resumed.locator('i.ready') })
    .filter({ hasText: ssh ?? '本机' }).waitFor({ timeout: 30_000 });
  await resumed.locator('.breadcrumb strong').getByText(title, { exact: true }).waitFor();
  await resumed.getByTestId('transcript').getByText(expected, { exact: true }).waitFor();
  if (agentTest) {
    await checkChildTranscript(resumed);
    console.log('Verified the real Codex App Server delegates and reads the saved child from the parent, including after restart.');
  }
  if (reviewTest) {
    const transcript = resumed.getByTestId('transcript');
    const finding = transcript.locator('.agent-reply li').filter({ hasText: '[P2] Keep the documented heading' });
    await finding.waitFor();
    assert.equal(await finding.count(), 1);
    assert.equal(await transcript.locator('.user-message').getByText(/^Review the current code changes/).count(), 0);
    console.log('Verified a real Codex review produces one readable, copyable result and reopens with the same content.');
  }
  if (imageTest) {
    const attachments = resumed.getByRole('list', { name: '已发送的附件' });
    const attachment = attachments.getByRole('button', { name: '预览图片 · ' + imageName });
    const pasted = attachments.getByRole('button', { name: '预览图片 · 截图 1.png', exact: true });
    const closePreview = resumed.locator('#file-preview').getByRole('button', { name: '关闭预览' });
    await app.evaluate(({ dialog }, { file, name }) => {
      let choices = 0;
      dialog.showOpenDialog = async (_window, options) => {
        if (options.defaultPath !== name || !options.properties.includes('openFile')) throw Error('Expected a native image chooser.');
        return ++choices === 1 ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [file] };
      };
    }, { file: image, name: imageName });
    await pasted.press('Enter');
    await resumed.waitForFunction(() => document.querySelector('#file-preview img')?.naturalWidth > 0);
    await closePreview.press('Escape');
    assert.ok(await pasted.evaluate(element => document.activeElement === element));
    await attachment.press('Enter');
    assert.equal(await resumed.getByRole('complementary', { name: '文件预览' }).count(), 0);
    await attachment.press('Enter');
    await resumed.waitForFunction(() => document.querySelector('#file-preview img')?.naturalWidth > 0);
    await closePreview.press('Escape');
    assert.ok(await attachment.evaluate(element => document.activeElement === element));

    const activeSessionId = () => JSON.parse(localStorage.getItem('span.workbench.recent.v1'))[0].sessionId;
    const source = await resumed.evaluate(activeSessionId);
    assert.ok(source);
    await resumed.getByRole('button', { name: /^会话操作 · / }).click();
    await resumed.getByRole('button', { name: '复制会话', exact: true }).click();
    const copy = await resumed.waitForFunction(previous => {
      const current = JSON.parse(localStorage.getItem('span.workbench.recent.v1'))[0].sessionId;
      return current !== previous && current;
    }, source).then(handle => handle.jsonValue());
    await resumed.getByTestId('transcript').getByText(expected, { exact: true }).waitFor();
    await app.close();
    app = await open();
    const restoredCopy = await app.firstWindow();
    await restoredCopy.getByTestId('transcript').getByText(expected, { exact: true }).waitFor();
    assert.equal(await restoredCopy.evaluate(activeSessionId), copy);
    console.log('Verified a real Codex fork has a distinct ID, copies the conversation, and reopens after restart.');
  }
  console.log(`Verified real Codex on ${ssh ? 'SSH' : 'the local host'} using ${route} transport, including automatic session restore${imageTest ? ' with selected and pasted images' : ''}.`);
} finally {
  await app?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
