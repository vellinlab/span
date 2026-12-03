import { chromium } from 'playwright';

const [port, command] = process.argv.slice(2);
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
  noDefaults: true,
  timeout: 12000,
});
try {
  const page = browser.contexts()[0].pages()[0];
  const terminalLine = () => page.locator('.xterm-rows').evaluate(element =>
    Number([...element.textContent.matchAll(/span-bench-(\d+)/g)].at(-1)?.[1]));
  const fileScroll = /^--(?:open-file-benchmark|trace-file-scroll-)/.test(command);
  const scroller = fileScroll ? page.locator('.file-list') : page.getByTestId('transcript');
  const traceStart = /^--trace-(?:file-)?scroll-start$/.test(command);
  const traceFinish = /^--trace-(?:file-)?scroll-finish$/.test(command);
  if (traceStart) {
    const top = await scroller.evaluate(async (timeline, fromTop) => {
      timeline.scrollTop = fromTop ? 0 : timeline.scrollHeight;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const now = () => performance.timeOrigin + performance.now();
      if (!timeline.spanScrollTrace) {
        timeline.addEventListener('wheel', event => {
          const entry = { direction: Math.sign(event.deltaY), dispatchedAt: performance.timeOrigin + event.timeStamp,
            receivedAt: now() };
          timeline.spanScrollTrace.push(entry);
          requestAnimationFrame(() => { entry.frameAt = now(); });
        }, { passive: true, capture: true });
        timeline.addEventListener('scroll', () => {
          const entry = timeline.spanScrollTrace.at(-1);
          if (!entry) return;
          entry.scrolledAt ??= now();
          entry.top = timeline.scrollTop;
        }, { passive: true });
      }
      timeline.spanScrollTrace = [];
      return timeline.scrollTop;
    }, fileScroll);
    console.log(JSON.stringify({ top, terminalLine: fileScroll ? undefined : await terminalLine() }));
  } else if (traceFinish) {
    const state = await scroller.evaluate(timeline =>
      ({ events: timeline.spanScrollTrace, top: timeline.scrollTop }));
    console.log(JSON.stringify({ ...state, terminalLine: fileScroll ? undefined : await terminalLine() }));
  } else if (command === '--open-file-benchmark') {
    await page.getByText('第 160 项', { exact: false }).waitFor();
    await page.getByRole('button', { name: '文件', exact: true }).click();
    await scroller.getByRole('button', { name: /^span-file-bench-/ }).click();
    await scroller.getByRole('button', { name: /^验收-0000 / }).waitFor();
    if (await scroller.getAttribute('data-items') !== '2000') throw new Error('Expected 2,000 test files');
    await scroller.evaluate(async list => {
      list.scrollTop = list.scrollHeight;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    await scroller.getByRole('button', { name: /^验收-1999 / }).waitFor();
    await scroller.evaluate(list => { list.scrollTop = 0; });
    await scroller.getByRole('button', { name: /^验收-0000 / }).waitFor();
  } else if (command === '--close-terminal') {
    await page.getByRole('button', { name: '关闭终端' }).click();
    await page.getByRole('region', { name: '终端' }).waitFor({ state: 'detached' });
  } else if (command === '--wait-for-history') {
    await page.getByText('第 160 项', { exact: false }).waitFor({ timeout: 12000 });
  } else if (command === '--catalog-top' || command === '--catalog-bottom') {
    const catalog = page.locator('.workspaces');
    const name = command === '--catalog-top' ? '工作台架构评审' : '目录会话 1199';
    await page.getByText('第 160 项', { exact: false }).waitFor({ timeout: 12000 });
    await catalog.evaluate((node, bottom) => { node.scrollTop = bottom ? node.scrollHeight : 0; }, command === '--catalog-bottom');
    const endpoint = catalog.getByText(name, { exact: true });
    await page.waitForFunction(name => {
      const list = document.querySelector('.workspaces');
      const bounds = list.getBoundingClientRect();
      return [...list.querySelectorAll('span')].some(node => {
        const row = node.getBoundingClientRect();
        return node.textContent === name && row.top >= bounds.top && row.bottom <= bounds.bottom;
      });
    }, name);
    if (await endpoint.count() !== 1) throw new Error(`Expected one visible catalog endpoint: ${name}`);
  } else if (/^--open-terminal(?:-dom|-webgl)?$/.test(command)) {
    await page.getByRole('button', { name: '切换终端' }).click();
    await page.locator('.xterm-helper-textarea').waitFor();
    if (command === '--open-terminal-webgl') {
      await page.locator('.terminal-canvas[data-renderer="webgl"] canvas').first().waitFor({ timeout: 12000 });
    } else await page.locator('.xterm-rows > div').first().waitFor();
  } else if (!command.startsWith('--')) {
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
  }
  if (command.startsWith('--') && !traceStart && !traceFinish) {
    const system = await browser.newBrowserCDPSession();
    const renderer = await page.context().newCDPSession(page);
    if (command === '--collect-heap') await renderer.send('HeapProfiler.collectGarbage');
    const [processes, heap, dom] = await Promise.all([
      system.send('SystemInfo.getProcessInfo'),
      renderer.send('Runtime.getHeapUsage'),
      renderer.send('Memory.getDOMCounters'),
    ]);
    const mounted = command.startsWith('--catalog-') ?
      await page.locator('.workspaces .session-list button, .workspaces [role="treeitem"][aria-level="2"]').count() : undefined;
    const terminal = command.startsWith('--open-terminal') || command === '--snapshot'
      ? await page.evaluate(() => {
        const host = document.querySelector('.terminal-canvas');
        if (!host) return null;
        const { x, y, width, height } = host.getBoundingClientRect();
        return { renderer: host.dataset.renderer, x, y, width, height };
      }) : undefined;
    const graphics = /^--open-terminal-(?:dom|webgl)$/.test(command)
      ? (await system.send('SystemInfo.getInfo')).gpu : undefined;
    const directory = command === '--open-file-benchmark' ? await scroller.boundingBox() : undefined;
    console.log(JSON.stringify({ processes: processes.processInfo.map(({ id, type }) => ({ id, type })),
      heap, dom, mounted, terminal, graphics, directory }));
  }
} finally {
  await browser.close();
}
