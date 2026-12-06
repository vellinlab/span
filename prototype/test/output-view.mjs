import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';

const [candidate, screenshot, baseline] = process.argv.slice(2);
const lastLine = 'warning: 已核对全部命令输出。';
const shortResult = '  发现一项配置异常。\n' + '  保留后续检查记录。\n'.repeat(18);
const fullCommand = [
  'workspace inspect --profile desktop --path prototype/resources/workbench/verification/candidate \\',
  '\t--check output-and-history --keep-annotations \\',
  '    --include-summary',
].join('\n');

async function check(binary, legacy, screenshot) {
  const profile = await mkdtemp(join(tmpdir(), 'span-output-'));
  let app;
  try {
    app = await electron.launch({
      executablePath: binary,
      args: ['--demo', ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-webgl'] : ['--terminal-renderer=dom'])],
      env: { ...process.env, SPAN_PREVIEW_PROFILE: profile },
    });
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
    await page.waitForFunction(() => innerWidth <= 760 && innerHeight <= 540);
    const timeline = page.getByTestId('transcript');
    await timeline.getByText('第 160 项', { exact: false }).waitFor();
    await page.getByRole('button', { name: '切换终端' }).click();
    await page.locator('.xterm-helper-textarea').waitFor();
    const composer = page.getByRole('textbox', { name: '消息' });
    await composer.fill('验证完整命令输出。');
    await composer.press('Enter');
    const command = timeline.locator('[data-card="command"]').filter({ hasText: 'workspace verify --all' });
    const summary = command.locator('summary');
    await summary.getByText('退出码 3', { exact: true }).waitFor();
    await summary.getByText('失败', { exact: true }).waitFor();
    await timeline.getByText('检查已结束。', { exact: true }).waitFor();
    assert.equal(await command.locator('pre').count(), 0);
    assert.equal(await summary.locator('.card-failure-preview').count(), 0);
    if (!legacy) {
      const summaryNode = await summary.elementHandle();
      const { x, y, delta } = await summaryNode.evaluate(element => {
        const bounds = element.closest('.timeline').getBoundingClientRect();
        const column = element.closest('.reading-column').getBoundingClientRect();
        return { x: (bounds.left + column.left) / 2, y: bounds.top + bounds.height / 2,
          delta: Math.round(element.getBoundingClientRect().bottom - bounds.bottom + 10) };
      });
      await page.mouse.move(x, y);
      if (delta) await page.mouse.wheel(0, delta);
      await page.waitForFunction(element => {
        const view = element.closest('.timeline').getBoundingClientRect();
        const gap = view.bottom - element.getBoundingClientRect().bottom;
        return gap >= 0 && gap <= 24;
      }, summaryNode);
      await summaryNode.dispose();
    }
    await summary.click();
    const viewport = command.locator('pre');
    await viewport.waitFor();
    if (!legacy) {
      const outputNode = await viewport.elementHandle();
      await page.waitForFunction(element => {
        const rows = element.querySelectorAll('.output-line');
        if (rows.length < 2) return false;
        const view = element.closest('.timeline').getBoundingClientRect();
        const heading = element.closest('details').firstElementChild.getBoundingClientRect();
        return heading.top >= view.top - 1 && rows[0].getBoundingClientRect().top >= view.top &&
          rows[1].getBoundingClientRect().bottom <= view.bottom + 1;
      }, outputNode);
      await outputNode.dispose();
      if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-open.png') });
    }
    await command.evaluate(async element => {
      const timeline = element.closest('.timeline');
      let stableFrames = 0;
      for (let frame = 0; frame < 30; frame++) {
        const delta = element.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 6;
        if (Math.abs(delta) <= 1) {
          if (++stableFrames === 3) return;
        } else {
          stableFrames = 0;
          timeline.scrollTop += delta;
        }
        await new Promise(requestAnimationFrame);
      }
    });
    if (screenshot) await page.screenshot({ path: screenshot });
    if (legacy) {
      const displayed = await viewport.textContent();
      assert.equal(displayed.length, 256 * 1024 + 2);
      assert.ok(displayed.endsWith('\n…') && !displayed.includes(lastLine));
      return { mountedCharacters: displayed.length };
    }
    assert.equal(await command.locator('.command-text').count(), 0);
    const heading = command.locator('.tool-output-heading');
    const directory = heading.locator('code');
    assert.match(await directory.textContent(), /[\\/]sample$/);
    await heading.getByRole('img', { name: '工作目录' }).waitFor();
    const pathBox = await directory.boundingBox();
    const copyBox = await heading.getByRole('button', { name: '复制输出' }).boundingBox();
    assert.ok(pathBox.x + pathBox.width <= copyBox.x && pathBox.y < copyBox.y + copyBox.height &&
      copyBox.y < pathBox.y + pathBox.height, 'The working directory and copy button share the output header');

    const lines = viewport.locator('.output-line');
    await lines.getByText('prepare', { exact: false }).waitFor();
    const mountedAtStart = await lines.count();
    assert.ok(mountedAtStart > 0 && mountedAtStart <= 40);
    const navigation = command.getByRole('navigation', { name: '输出分页' });
    await navigation.getByText('1–8192 行', { exact: true }).waitFor();
    assert.ok(await navigation.evaluate(element => {
      const view = element.closest('.timeline').getBoundingClientRect();
      const controls = element.getBoundingClientRect();
      return controls.top >= view.top && controls.bottom <= view.bottom;
    }), 'Output controls fit above the composer and terminal');
    const selected = await lines.first().evaluate(element => {
      const selection = window.getSelection();
      selection.selectAllChildren(element);
      const text = selection.toString();
      selection.removeAllRanges();
      return text;
    });
    assert.ok(selected.startsWith('    prepare\t'));
    const outerPosition = await timeline.evaluate(element => element.scrollTop);
    await viewport.evaluate(element => element.scrollTo({ top: 1e8, left: 0 }));
    await lines.getByText('feature_08191.rs', { exact: false }).waitFor();
    assert.equal(await timeline.evaluate(element => element.scrollTop), outerPosition);
    const next = navigation.getByRole('button', { name: '下一段' });
    await next.click();
    await lines.getByText('feature_08192.rs', { exact: false }).waitFor();
    await navigation.getByText('8193–16384 行', { exact: true }).waitFor();
    await next.press('Enter');
    await lines.getByText('feature_16384.rs', { exact: false }).waitFor();
    await navigation.getByText('16385–20001 行', { exact: true }).waitFor();
    assert.equal(await next.getAttribute('aria-disabled'), 'true');
    assert.ok(await next.evaluate(element => element === document.activeElement));
    await viewport.evaluate(element => element.scrollTo({ top: 1e8, left: 0 }));
    await lines.getByText(lastLine, { exact: true }).waitFor();
    const mountedAtEnd = await lines.count();
    assert.ok(mountedAtEnd > 0 && mountedAtEnd <= 40);
    if (screenshot) await page.screenshot({ path: screenshot.replace(/\.png$/, '-end.png') });
    await command.getByRole('button', { name: '复制输出' }).click();
    await command.locator('[title="已复制输出"]').waitFor();
    const readClipboard = async () => (await app.evaluate(({ clipboard }) => clipboard.readText())).replaceAll('\r\n', '\n');
    const raw = await readClipboard();
    assert.ok(raw.length > 256 * 1024 && raw.startsWith('    prepare\t') && raw.endsWith(lastLine + '\n'));
    assert.equal(raw.split('\n').length, 20_002);
    const saved = await viewport.evaluate(element => {
      element.scrollTo({ top: element.scrollHeight, left: 72 });
      return { page: Number(element.dataset.page), top: element.scrollTop, left: element.scrollLeft };
    });
    assert.equal(saved.page, 2);
    assert.ok(saved.top > 0 && saved.left > 0);
    const verifyRestoredOutput = async () => {
      await navigation.getByText('16385–20001 行', { exact: true }).waitFor();
      await lines.getByText(lastLine, { exact: true }).waitFor();
      await viewport.evaluate(async () => {
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
      });
      const restored = await viewport.evaluate(element => ({ page: Number(element.dataset.page),
        top: element.scrollTop, end: element.scrollHeight - element.clientHeight, left: element.scrollLeft }));
      assert.equal(restored.page, saved.page);
      assert.equal(restored.left, saved.left);
      assert.ok(Math.abs(restored.end - restored.top) <= 1,
        `Expected restored output at ${restored.end}, got ${restored.top}`);
      assert.ok(await lines.count() <= 40);
    };
    await summary.press('Enter');
    await viewport.waitFor({ state: 'detached' });
    await summary.press('Enter');
    await verifyRestoredOutput();
    assert.ok(await summary.evaluate(element => element === document.activeElement));
    await timeline.evaluate(element => { element.scrollTop = Math.max(200, element.scrollTop - 2400); });
    await command.waitFor({ state: 'detached' });
    // The virtualizer can measure earlier rows while away, shifting the command's absolute offset.
    await page.getByRole('button', { name: '滚到最新消息' }).click();
    await summary.scrollIntoViewIfNeeded();
    await verifyRestoredOutput();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 680));
    await page.waitForFunction(() => innerHeight === 680);
    const tallerOutput = await viewport.evaluate(element => {
      element.scrollTo({ top: element.scrollHeight });
      return element.clientHeight;
    });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
    await page.waitForFunction(() => innerHeight === 520);
    await verifyRestoredOutput();
    assert.ok(await viewport.evaluate(element => element.clientHeight) < tallerOutput,
      'Shrinking an open output viewport keeps the last line visible');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 680));
    await page.waitForFunction(() => innerHeight === 680);
    await viewport.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await summary.press('Enter');
    await viewport.waitFor({ state: 'detached' });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 520));
    await page.waitForFunction(() => innerHeight === 520);
    await summary.press('Enter');
    await verifyRestoredOutput();
    assert.ok(await viewport.evaluate(element => element.clientHeight) < tallerOutput,
      'Restoring the output at its last line also works in a shorter viewport');
    await summary.press('Enter');
    await viewport.waitFor({ state: 'detached' });
    const shortTool = timeline.locator('[data-card="tool"]').filter({ hasText: '核对异常项' });
    await shortTool.locator('summary').click();
    const shortOutput = shortTool.locator('pre');
    assert.equal(await shortOutput.textContent(), shortResult);
    assert.ok(await shortOutput.evaluate(element => {
      const available = Math.max(72, element.closest('.timeline').clientHeight - 145);
      return element.scrollHeight > element.clientHeight && element.clientHeight <= available + 1;
    }));
    assert.equal(await shortTool.locator('.output-line').count(), 0);
    assert.equal(await shortTool.getByRole('navigation').count(), 0);
    await shortTool.getByRole('button', { name: '复制输出' }).click();
    await shortTool.locator('[title="已复制输出"]').waitFor();
    assert.equal(await readClipboard(), shortResult);

    const longCard = timeline.locator('[data-card="command"]').filter({ hasText: 'workspace inspect --profile desktop' });
    const longSummary = longCard.locator('summary');
    const outcome = longSummary.locator('.card-status[data-status="failed"]');
    await outcome.getByText('退出码 17', { exact: true }).waitFor();
    await outcome.getByText('失败', { exact: true }).waitFor();
    assert.ok(await longSummary.evaluate(element => {
      const label = element.querySelector('.card-title');
      const status = element.querySelector('.card-status');
      return label.scrollWidth > label.clientWidth && status.scrollWidth === status.clientWidth &&
        status.getBoundingClientRect().right <= element.getBoundingClientRect().right;
    }));
    const original = longCard.getByLabel('完整命令');
    assert.equal(await original.count(), 0);
    await longSummary.press('Enter');
    await original.waitFor();
    assert.equal(await original.textContent(), fullCommand);
    assert.ok(await longCard.evaluate(element => {
      const title = element.querySelector('.card-title').getBoundingClientRect();
      const body = element.querySelector('.card-body');
      const command = element.querySelector('.command-text');
      const output = element.querySelector('.output-scroll');
      const commandStyle = getComputedStyle(command);
      const commandTextStart = command.getBoundingClientRect().left + parseFloat(commandStyle.paddingLeft);
      return Math.abs(title.left - commandTextStart) <= 1 && getComputedStyle(body).backgroundColor === 'rgba(0, 0, 0, 0)' &&
        commandStyle.backgroundColor === getComputedStyle(output).backgroundColor;
    }), 'The full command aligns with its title and the raw text surfaces have no outer fill');
    const wrappedPath = longCard.locator('.output-directory code');
    const pathText = await wrappedPath.textContent();
    assert.match(pathText.replaceAll('\\', '/'), /\/sample\/validation environment\/workbench-desktop\/artifact review$/);
    const pathLayout = await wrappedPath.evaluate(element => {
      const selection = window.getSelection();
      selection.selectAllChildren(element);
      const selected = selection.toString();
      selection.removeAllRanges();
      const range = document.createRange();
      const parts = Array.from(element.children, part => {
        range.selectNodeContents(part);
        return Array.from(range.getClientRects(), ({ top }) => top);
      });
      const header = element.closest('.tool-output-heading');
      const copy = header.querySelector('button').getBoundingClientRect();
      const path = element.getBoundingClientRect();
      return { selected, parts, copyAlongsideFirstLine: path.right < copy.left && path.top < copy.bottom };
    });
    assert.equal(pathLayout.selected, pathText);
    assert.ok(pathLayout.parts.every(part => part.length === 1), 'Folder names remain on one line when they fit');
    assert.ok(new Set(pathLayout.parts.flat()).size > 1, 'The deep working directory wraps in the narrow window');
    assert.ok(pathLayout.copyAlongsideFirstLine);
    await original.focus();
    assert.ok(await original.evaluate(element => element === document.activeElement));
    if (screenshot) {
      await longCard.evaluate(async element => {
        const frame = () => new Promise(requestAnimationFrame);
        await frame();
        await frame();
        const view = element.closest('.timeline');
        view.scrollTop += element.getBoundingClientRect().top - view.getBoundingClientRect().top - 6;
        await frame();
      });
      await page.screenshot({ path: screenshot.replace(/\.png$/, '-command.png') });
    }
    await longCard.getByRole('button', { name: '复制命令' }).click();
    await longCard.locator('[title="已复制命令"]').waitFor();
    assert.equal(await readClipboard(), fullCommand);
    await longSummary.press('Enter');
    await original.waitFor({ state: 'detached' });
    return { mountedAtStart, mountedAtEnd, restoredPage: saved.page + 1,
      restoredScroll: { top: saved.top, left: saved.left }, rawLines: 20_001, rawCharacters: raw.length };
  } finally {
    await app?.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

const prior = baseline ? await check(baseline, true, screenshot?.replace(/\.png$/, '-before.png')) : undefined;
const current = await check(candidate, false, screenshot);
console.log(JSON.stringify({ platform: process.platform, prior, current }, null, 2));
