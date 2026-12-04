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
  const sidebarGrip = command === '--sidebar-grip';
  if (sidebarGrip) {
    const geometry = await page.getByRole('separator', { name: '调整侧栏宽度', exact: true }).evaluate(async element => {
      await document.fonts.ready;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const { left, top, width, height } = element.getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2,
        size: element.parentElement.offsetWidth,
        readingWidth: document.querySelector('.timeline .reading-column').offsetWidth,
        dragging: element.dataset.dragging === 'true' };
    });
    console.log(JSON.stringify(geometry));
  } else if (command === '--trace-scroll-start') {
    const top = await page.getByTestId('transcript').evaluate(async timeline => {
      timeline.scrollTop = timeline.scrollHeight;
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
    });
    console.log(JSON.stringify({ top, terminalLine: await terminalLine() }));
  } else if (command === '--trace-scroll-finish') {
    const state = await page.getByTestId('transcript').evaluate(timeline =>
      ({ events: timeline.spanScrollTrace, top: timeline.scrollTop }));
    console.log(JSON.stringify({ ...state, terminalLine: await terminalLine() }));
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
    await page.locator('.xterm-helper-textarea').waitFor({ timeout: 8000 });
    const expected = command === '--open-terminal-webgl' ? 'webgl' : 'dom';
    const host = page.locator('.terminal-canvas');
    const painted = expected === 'webgl' ? '[data-renderer="webgl"] canvas' : '[data-renderer="dom"] .xterm-rows > div';
    try {
      await page.locator(`.terminal-canvas${painted}`).first().waitFor({ timeout: 8000 });
    } catch (error) {
      const actual = await host.getAttribute('data-renderer', { timeout: 1000 }).catch(() => null);
      throw new Error(`Expected terminal draw with ${expected}, found ${actual ?? 'no renderer'}`, { cause: error });
    }
  } else if (!command.startsWith('--')) {
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
  }
  if (command.startsWith('--') && !command.startsWith('--trace-scroll-') && !sidebarGrip) {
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
    const automaticWebgl = graphics ? await page.evaluate(() => window.span.terminalUsesWebgl()) : undefined;
    console.log(JSON.stringify({ processes: processes.processInfo.map(({ id, type }) => ({ id, type })),
      heap, dom, mounted, terminal, graphics, automaticWebgl }));
  }
} finally {
  await browser.close();
}
