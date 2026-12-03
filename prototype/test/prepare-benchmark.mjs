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
  const responsiveReadingWidth = command === '--capped-reading-width' || command === '--continuous-reading-width';
  const readingGeometry = command === '--reading-geometry' || responsiveReadingWidth;
  if (readingGeometry) {
    if (responsiveReadingWidth) {
      await page.addStyleTag({ content: `
        .composer-wrap.reading-column { width: min(var(--reading-width), 100% - 2 * var(--reading-gutter)); }
        .transcript-area .timeline > .reading-column {
          width: min(var(--reading-width), 100% - 2 * (var(--reading-gutter) - var(--scrollbar-width)));
        }
      ` });
    }
    if (command === '--continuous-reading-width') {
      await page.addStyleTag({ content: `
        .transcript-area, .composer-wrap { --reading-gutter: clamp(12px, calc(4cqi - 4px), 40px); }
      ` });
    }
    await page.waitForFunction(width => innerWidth === width, Number(desiredWidth));
    const geometry = await page.locator('main .conversation').evaluate(async pane => {
      await document.fonts.ready;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const area = pane.querySelector('.transcript-area');
      const rail = area.querySelector('.reading-column');
      const composer = pane.querySelector('.composer-wrap');
      const column = rail.getBoundingClientRect();
      return {
        paneWidth: pane.clientWidth, readingWidth: column.width, readingLeft: column.left,
        composerWidth: composer.getBoundingClientRect().width,
        readingWidthRule: rail.computedStyleMap().get('width').toString(),
        composerWidthRule: composer.computedStyleMap().get('width').toString(),
        gutter: parseFloat(getComputedStyle(area).getPropertyValue('--reading-gutter')),
      };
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
      script_ms: (after.ScriptDuration - before.ScriptDuration) * 1000,
      main_thread_cpu_ms: (after.ThreadTime - before.ThreadTime) * 1000,
    }));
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
  if (command.startsWith('--') && !command.startsWith('--trace-scroll-') && !readingGeometry && command !== '--reading-performance') {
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
