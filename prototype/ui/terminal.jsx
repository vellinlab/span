import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { SquareTerminal, X } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';
import { observeWindowHidden } from './window-visibility.js';

let generation = Math.trunc(performance.timeOrigin * 1_000);
const ACK_BYTES = 64 * 1024;
const OUTPUT_GAP_MS = 96;
const OUTPUT_BATCH_MS = 64;
const HIDDEN_OUTPUT_BATCH_MS = 160;
const INPUT_PRIORITY_MS = 140;

function dockGeometry(panel) {
  const style = getComputedStyle(panel);
  return {
    height: Math.round(panel.getBoundingClientRect().height),
    minimum: parseFloat(style.minHeight),
    maximum: Math.round(parseFloat(style.maxHeight)),
  };
}

function TerminalGrip({ reserveConversation }) {
  const grip = useRef(null);
  const drag = useRef(null);
  const [geometry, setGeometry] = useState(null);
  const [dragging, setDragging] = useState(false);
  useLayoutEffect(() => {
    const dock = grip.current.parentElement;
    const measure = () => {
      const next = dockGeometry(dock);
      setGeometry(previous => previous?.height === next.height && previous.minimum === next.minimum &&
        previous.maximum === next.maximum ? previous : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(dock);
    observer.observe(dock.parentElement);
    return () => observer.disconnect();
  }, [reserveConversation]);
  useLayoutEffect(() => {
    const dock = grip.current.parentElement;
    return () => finishDrag(dock);
  }, []);

  function resize(dock, height, { minimum, maximum }) {
    dock.style.height = `${Math.max(minimum, Math.min(maximum, height))}px`;
  }

  function applyDragHeight(dock, active, clientY) {
    if (clientY === active.start || clientY === undefined) dock.style.height = active.previous;
    else resize(dock, active.height + active.start - clientY, active);
  }

  function finishDrag(dock, clientY) {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    if (active.frame !== undefined) cancelAnimationFrame(active.frame);
    applyDragHeight(dock, active, clientY);
  }

  function reset() {
    grip.current.parentElement.style.removeProperty('height');
  }

  return <div ref={grip} className="terminal-grip" role="separator" tabIndex={0} aria-label="调整终端高度"
    aria-controls="workbench-terminal" aria-orientation="horizontal"
    aria-valuemin={geometry?.minimum} aria-valuemax={geometry?.maximum} aria-valuenow={geometry?.height}
    aria-valuetext={geometry && `${geometry.height} 像素`} data-dragging={dragging}
    title="拖动调整高度，双击恢复默认"
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0 || drag.current) return;
      const dock = grip.current.parentElement;
      drag.current = { ...dockGeometry(dock), start: event.clientY,
        previous: dock.style.height };
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }}
    onPointerMove={event => {
      const active = drag.current;
      if (!active || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
      active.clientY = event.clientY;
      if (active.frame !== undefined) return;
      const dock = event.currentTarget.parentElement;
      active.frame = requestAnimationFrame(() => {
        active.frame = undefined;
        applyDragHeight(dock, active, active.clientY);
      });
    }}
    onPointerUp={event => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      finishDrag(event.currentTarget.parentElement, event.clientY);
      event.currentTarget.releasePointerCapture(event.pointerId);
    }}
    onLostPointerCapture={event => {
      finishDrag(event.currentTarget.parentElement);
      setDragging(false);
    }}
    onDoubleClick={reset}
    onKeyDown={event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        reset();
        return;
      }
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      const dock = event.currentTarget.parentElement;
      const current = dockGeometry(dock);
      const sizes = { ArrowUp: current.height + 24, ArrowDown: current.height - 24,
        Home: current.minimum, End: current.maximum };
      event.preventDefault();
      resize(dock, sizes[event.key], current);
    }} />;
}

export const TerminalPanel = memo(function TerminalPanel({
  workspace, ssh, renderer, windowsPty, collapsed, covered, reserveConversation, focusRequest, onInsertSelection, onClose,
}) {
  const element = useRef(null);
  const instance = useRef(null);
  const panelHidden = collapsed || covered;
  const hidden = useRef(panelHidden);
  const applyRenderVisibility = useRef(null);
  const [error, setError] = useState('');
  const [hasSelection, setHasSelection] = useState(false);
  useLayoutEffect(() => observeWindowHidden(windowHidden => {
    const paused = panelHidden || windowHidden;
    if (hidden.current === paused) return;
    hidden.current = paused;
    applyRenderVisibility.current?.();
  }), [panelHidden]);
  useEffect(() => {
    setError('');
    setHasSelection(false);
    const host = element.current;
    const source = ++generation;
    const terminal = new Terminal({
      scrollback: 2000,
      // ConPTY repaints the visible rows on resize. Keep older rows in scrollback.
      windowsPty: windowsPty ?? {},
      fontFamily: 'Cascadia Mono, Consolas, Liberation Mono, monospace',
      fontSize: 12,
      minimumContrastRatio: 4.5,
      theme: {
        background: '#171817', foreground: '#dedede',
        cursor: '#bdd8c6', selectionBackground: '#43554b',
        black: '#262b2d', red: '#e17f79', green: '#9ecb9a', yellow: '#d7bd7c',
        blue: '#82acf0', magenta: '#b59acf', cyan: '#82c3c7', white: '#d6dcda',
        brightBlack: '#808b8e', brightRed: '#ffaba4', brightGreen: '#bee7b4', brightYellow: '#f1d89d',
        brightBlue: '#a9c9f8', brightMagenta: '#d7b4ec', brightCyan: '#afe0e0', brightWhite: '#f1f5f2',
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    fit.fit();
    instance.current = terminal;
    const selection = terminal.onSelectionChange(() => setHasSelection(terminal.hasSelection()));
    let frame;
    let fitPending = false;
    let fitPaint;
    const renderService = terminal._core?._renderService;
    const viewport = terminal._core?._viewport;
    const canCoalesceFitPaint = typeof renderService?.refreshRows === 'function' &&
      typeof renderService._renderRows === 'function' && typeof renderService._handleIntersectionChange === 'function';
    const clearFitPaint = () => {
      if (!fitPaint) return;
      renderService.refreshRows = fitPaint.refreshRows;
      fitPaint = undefined;
    };
    // Keep the PTY at its last visible size until the terminal is revealed.
    const fitWhenVisible = (resized = false) => {
      fitPending = hidden.current;
      if (fitPending) return;
      clearFitPaint();
      const { cols, rows } = terminal;
      const dom = resized && canCoalesceFitPaint && host.dataset.renderer === 'dom' && !renderService._isPaused
        ? renderService._renderer?.value : undefined;
      fit.fit();
      if (dom && (cols !== terminal.cols || rows !== terminal.rows)) {
        // xterm 6 already paints all DOM rows synchronously when its grid changes.
        const refreshRows = renderService.refreshRows;
        fitPaint = { renderer: dom, viewportY: terminal.buffer.active.viewportY, refreshRows };
        // Invalidate only the pending resize paint if another refresh is requested.
        renderService.refreshRows = (start, end, redrawOnly) => {
          clearFitPaint();
          refreshRows.call(renderService, start, end, redrawOnly);
        };
      }
    };
    let syncViewport;
    let viewportSyncDeferred = false;
    let intersection = { isIntersecting: true };
    const outsideViewport = { isIntersecting: false };
    const setIntersection = typeof renderService?._handleIntersectionChange === 'function'
      ? renderService._handleIntersectionChange.bind(renderService) : undefined;
    if (setIntersection) {
      // A preview can cover the terminal without changing its intersection. Keeping the grid in place
      // lets the renderer resume on the next frame without waiting for an intersection notification.
      renderService._handleIntersectionChange = entry => {
        intersection = entry;
        if (!hidden.current) setIntersection(entry);
      };
      if (typeof renderService._renderRows === 'function') {
        if (typeof viewport?._sync === 'function' && typeof viewport.queueSync === 'function') {
          syncViewport = viewport._sync.bind(viewport);
          viewport._sync = row => { if (!viewportSyncDeferred) syncViewport(row); };
        }
        const drawRows = renderService._renderRows.bind(renderService);
        renderService._renderRows = (start, end) => {
          // A frame can already be queued when the window is hidden.
          if (hidden.current) {
            terminal.refresh(start, end);
            return;
          }
          if (viewportSyncDeferred && !renderService._isPaused) {
            viewportSyncDeferred = false;
            viewport.queueSync();
          }
          const paint = fitPaint;
          if (!paint) {
            drawRows(start, end);
            return;
          }
          clearFitPaint();
          const dom = renderService._renderer?.value;
          if (!dom || paint.renderer !== dom || host.dataset.renderer !== 'dom' ||
              paint.viewportY !== terminal.buffer.active.viewportY || renderService._isPaused ||
              renderService._needsSelectionRefresh || terminal.hasSelection() ||
              terminal.modes.synchronizedOutputMode !== false || typeof dom.renderRows !== 'function') {
            drawRows(start, end);
            return;
          }
          // Let xterm deliver its normal render events and viewport callbacks.
          const renderRows = dom.renderRows;
          dom.renderRows = () => { dom.renderRows = renderRows; };
          try {
            drawRows(start, end);
          } finally {
            dom.renderRows = renderRows;
          }
        };
      }
    }
    // xterm 6 redraws all DOM rows for a selection refresh, including on buffer scroll.
    let restoreSelection;
    if (typeof renderService?.handleSelectionChanged === 'function') {
      const refreshSelection = renderService.handleSelectionChanged.bind(renderService);
      let selectionDrawn = false;
      const drawSelection = (start, end, columnSelectMode) => {
        const selected = Boolean(start && end && (start[0] !== end[0] || start[1] !== end[1]));
        if (!selected && !selectionDrawn) return;
        refreshSelection(selected ? start : undefined, selected ? end : undefined, columnSelectMode);
        selectionDrawn = selected;
      };
      let deferredSelection;
      renderService.handleSelectionChanged = (...selection) => {
        if (hidden.current) deferredSelection = selection;
        else drawSelection(...selection);
      };
      restoreSelection = () => {
        if (!deferredSelection) return;
        drawSelection(...deferredSelection);
        deferredSelection = undefined;
      };
    }
    let closed = false;
    host.dataset.renderer = 'dom';
    if (renderer !== 'dom') {
      import('@xterm/addon-webgl').then(({ WebglAddon }) => {
        if (closed) return;
        const webgl = new WebglAddon();
        try {
          terminal.loadAddon(webgl);
        } catch {
          webgl.dispose();
          return;
        }
        host.dataset.renderer = 'webgl';
        flushOutput();
        fitWhenVisible();
        webgl.onContextLoss(() => {
          webgl.dispose();
          host.dataset.renderer = 'dom';
          fitWhenVisible();
        });
      }).catch(() => {
        // The DOM renderer is already active if the optional addon cannot load.
      });
    }
    const update = (method, params) => window.span.request('terminal.' + method, {
      ...params, generation: source,
    }).catch(error => {
      if (!closed) setError(error.message);
    });
    let unacknowledged = 0;
    let lastOutput = -Infinity;
    let prioritizeInputUntil = 0;
    let outputTimer;
    let queuedOutput = [];
    let queuedBytes = 0;
    const writeOutput = bytes => {
      unacknowledged += bytes.length;
      if (unacknowledged < ACK_BYTES) {
        terminal.write(bytes);
        return;
      }
      const processed = unacknowledged;
      unacknowledged = 0;
      terminal.write(bytes, () => { if (!closed) update('ack', { bytes: processed }); });
    };
    function flushOutput() {
      if (!queuedBytes) return;
      clearTimeout(outputTimer);
      outputTimer = undefined;
      let batch = queuedOutput[0];
      if (queuedOutput.length > 1) {
        batch = new Uint8Array(queuedBytes);
        let offset = 0;
        for (const bytes of queuedOutput) {
          batch.set(bytes, offset);
          offset += bytes.length;
        }
      }
      queuedOutput = [];
      queuedBytes = 0;
      writeOutput(batch);
    }
    applyRenderVisibility.current = () => {
      if (!hidden.current) {
        flushOutput();
        if (fitPending) fitWhenVisible();
      }
      setIntersection?.(hidden.current ? outsideViewport : intersection);
      if (!hidden.current) restoreSelection?.();
    };
    if (hidden.current) applyRenderVisibility.current();
    const unsubscribe = window.span.onEvent(packet => {
      if (packet.generation !== source) return;
      if (packet.event === 'terminal') {
        const bytes = Uint8Array.fromBase64(packet.data);
        const now = performance.now();
        const continuous = now - lastOutput < OUTPUT_GAP_MS;
        lastOutput = now;
        // The hidden terminal keeps parsing, including enough output to acknowledge the PTY window.
        // A visible terminal still shows the first output and key echoes immediately.
        const paused = hidden.current;
        const immediate = !paused && (!continuous || now < prioritizeInputUntil || host.dataset.renderer === 'webgl');
        if (immediate && !queuedBytes) {
          writeOutput(bytes);
        } else {
          queuedOutput.push(bytes);
          queuedBytes += bytes.length;
          // xterm can parse the first write after a key synchronously. Include the reply in that write.
          if (immediate || queuedBytes >= ACK_BYTES) flushOutput();
          else outputTimer ??= setTimeout(flushOutput, paused ? HIDDEN_OUTPUT_BATCH_MS : OUTPUT_BATCH_MS);
        }
      }
      if (packet.event === 'terminal-closed') {
        flushOutput();
        terminal.writeln('\r\n[终端已退出]');
      }
      if (packet.event === 'terminal-error') setError(packet.data);
    }, { events: ['terminal', 'terminal-closed', 'terminal-error'], generation: source });
    update('start', { cwd: workspace, ssh, cols: terminal.cols, rows: terminal.rows });
    const input = terminal.onData(data => {
      // Send input before parsing queued output. Its response can arrive in the same paint as that output.
      prioritizeInputUntil = performance.now() + INPUT_PRIORITY_MS;
      update('write', { data });
    });
    const size = terminal.onResize(value => {
      // xterm 6's pending scrollbar sync can use the row cached before buffer reflow.
      // Let it read the buffer's adjusted viewport row after the grid changes.
      if (viewport && '_latestYDisp' in viewport) viewport._latestYDisp = undefined;
      // The paused renderer still reports its old canvas height. Syncing against
      // it clamps the scroll position and feeds the wrong row back into the buffer.
      if (syncViewport && renderService._isPaused) viewportSyncDeferred = true;
      update('resize', value);
    });
    let hostSize;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      const resized = hostSize && (hostSize.width !== width || hostSize.height !== height);
      hostSize = entry.contentRect;
      fitPending = true;
      if (hidden.current) return;
      // Fit the DOM grid after layout so it can paint with the resized window.
      if (host.dataset.renderer === 'dom') {
        fitWhenVisible(resized);
        return;
      }
      // Resizing the WebGL canvas can trigger a second resize observation.
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (fitPending) fitWhenVisible();
      });
    });
    observer.observe(host);
    return () => {
      closed = true;
      clearFitPaint();
      instance.current = null;
      applyRenderVisibility.current = null;
      clearTimeout(outputTimer);
      queuedOutput = [];
      cancelAnimationFrame(frame);
      observer.disconnect();
      unsubscribe();
      input.dispose();
      size.dispose();
      selection.dispose();
      terminal.dispose();
      update('close', {});
    };
  }, [workspace, ssh, renderer, windowsPty]);
  useEffect(() => {
    if (panelHidden || !focusRequest?.current) return;
    const origin = focusRequest.current.deref();
    focusRequest.current = null;
    if (document.activeElement === origin || document.activeElement === document.body) instance.current?.focus();
  }, [panelHidden, focusRequest]);
  return <section id="workbench-terminal" className="terminal-panel" aria-label="终端"
    data-reserve-conversation={reserveConversation || undefined} hidden={collapsed}>
    {!panelHidden && <TerminalGrip reserveConversation={reserveConversation} />}
    <header><SquareTerminal size={16} /> <strong>终端</strong><span>{ssh || '本地'}</span>
      {hasSelection && <button type="button" className="panel-link terminal-insert" title="加入当前会话草稿" onClick={() => {
        const text = instance.current?.getSelection();
        if (text) onInsertSelection(text);
      }}>加入选区</button>}
      <button className="icon-button" title="关闭终端" onClick={onClose}><X size={16} /></button>
    </header>
    {error && <div role="alert" className="terminal-error">{error}</div>}
    <div className="terminal-canvas" ref={element} />
  </section>;
});
