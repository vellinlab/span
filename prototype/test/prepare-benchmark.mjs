import { once } from 'node:events';
import { chromium } from 'playwright';

const [port, command, desiredWidth] = process.argv.slice(2);
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
  noDefaults: true,
  timeout: 12000,
});
try {
  const page = browser.contexts()[0].pages()[0];
  const terminalLine = () => page.locator('.xterm-rows').evaluate(element =>
    Number([...element.textContent.matchAll(/span-bench-(\d+)/g)].at(-1)?.[1]));
  if (command === '--reading-geometry') {
    await page.waitForFunction(width => innerWidth === width, Number(desiredWidth));
    const geometry = await page.getByTestId('transcript').evaluate(async timeline => {
      document.activeElement?.blur();
      await document.fonts.ready;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const rail = timeline.querySelector('.rail');
      const { left, width } = rail.getBoundingClientRect();
      const bubble = [...rail.querySelectorAll('.user-message')].at(-1);
      const cell = [...rail.querySelectorAll('.agent-reply .table-scroll td:first-child')].at(-1);
      const sidebar = document.querySelector('.sidebar').getBoundingClientRect();
      const brand = document.querySelector('.brand').getBoundingClientRect();
      const workspace = document.querySelector('.workspace-area').getBoundingClientRect();
      const topbar = document.querySelector('.topbar').getBoundingClientRect();
      return { left, width, bubbleWidth: getComputedStyle(bubble).maxWidth,
        cellPadding: getComputedStyle(cell).paddingInlineEnd,
        sidebarWidth: sidebar.width, brandWidth: brand.width,
        workspaceLeft: workspace.left, topbarHeight: topbar.height,
        shell: getComputedStyle(document.querySelector('.workbench')).display };
    });
    console.log(JSON.stringify(geometry));
  } else if (command === '--reading-performance') {
    const renderer = await page.context().newCDPSession(page);
    const snapshot = async () => Object.fromEntries((await renderer.send('Performance.getMetrics')).metrics
      .map(({ name, value }) => [name, value]));
    await renderer.send('Performance.enable');
    const before = await snapshot();
    const finished = once(process.stdin, 'end');
    process.stdin.resume();
    console.log('ready');
    await finished;
    const after = await snapshot();
    console.log(JSON.stringify({
      layout_count: after.LayoutCount - before.LayoutCount,
      style_recalc_count: after.RecalcStyleCount - before.RecalcStyleCount,
      layout_ms: (after.LayoutDuration - before.LayoutDuration) * 1000,
      style_recalc_ms: (after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000,
      main_thread_cpu_ms: (after.ThreadTime - before.ThreadTime) * 1000,
    }));
  } else if (command === '--sidebar-grip') {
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
    await page.locator('.xterm-helper-textarea').waitFor();
    if (command === '--open-terminal-webgl') {
      await page.locator('.terminal-canvas[data-renderer="webgl"] canvas').first().waitFor({ timeout: 12000 });
    } else await page.locator('.xterm-rows > div').first().waitFor();
  } else if (!command.startsWith('--')) {
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
  }
  if (command.startsWith('--') && !/^(--trace-scroll-|--reading-|--sidebar-grip$)/.test(command)) {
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
    console.log(JSON.stringify({ processes: processes.processInfo.map(({ id, type }) => ({ id, type })),
      heap, dom, mounted, terminal, graphics }));
  }
} finally {
  await browser.close();
}
