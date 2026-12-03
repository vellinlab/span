import { useEffect, useRef, useState } from 'react';

const key = 'span.sidebar.width';
const smallestWidth = 120;

export function Sidebar({ children }) {
  const [preferred, setPreferred] = useState(() => {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value >= smallestWidth ? Math.round(value) : null;
  });
  const [viewport, setViewport] = useState(window.innerWidth);
  const [dragWidth, setDragWidth] = useState(null);
  const drag = useRef(null);
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
      cancelDragFrame();
    };
  }, []);
  // Match the viewport limits that CSS applies during the window resize.
  const compact = viewport <= 680;
  const minimum = compact ? Math.round(Math.max(smallestWidth, Math.min(148, viewport * 0.5 - 63))) : 190;
  const viewportLimit = Math.min(600, Math.floor(viewport * 0.42));
  const maximum = Math.max(minimum, compact ? Math.min(viewportLimit, viewport - 366) : viewportLimit);
  const clamp = value => Math.round(Math.max(minimum, Math.min(maximum, value)));
  const defaultWidth = compact ? Math.min(205, viewport * 0.42 - 80) : Math.max(205, Math.min(270, viewport * 0.2));
  const width = clamp(dragWidth ?? preferred ?? defaultWidth);

  function save(value) {
    setPreferred(value);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  }

  function cancelDragFrame() {
    const frame = drag.current?.frame;
    if (frame !== undefined) cancelAnimationFrame(frame);
    drag.current = null;
  }

  return <aside className="sidebar" id="workbench-sidebar" style={{ width: dragWidth ?? preferred ?? undefined }}>
    {children}
    <div className="sidebar-grip" role="separator" tabIndex={0} aria-label="调整侧栏宽度"
      aria-controls="workbench-sidebar" aria-orientation="vertical" aria-valuemin={minimum}
      aria-valuemax={maximum} aria-valuenow={width} aria-valuetext={width + ' 像素'}
      data-dragging={dragWidth !== null} title="拖动调整宽度，双击恢复默认"
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        drag.current = { grabOffset: event.clientX - width };
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragWidth(width);
      }}
      onPointerMove={event => {
        const active = drag.current;
        if (!active || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        active.width = clamp(event.clientX - active.grabOffset);
        if (active.frame !== undefined) return;
        active.frame = requestAnimationFrame(() => {
          active.frame = undefined;
          setDragWidth(active.width);
        });
      }}
      onPointerUp={event => {
        const active = drag.current;
        if (!active || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        cancelDragFrame();
        save(clamp(event.clientX - active.grabOffset));
        event.currentTarget.releasePointerCapture(event.pointerId);
        setDragWidth(null);
      }}
      onLostPointerCapture={() => {
        cancelDragFrame();
        setDragWidth(null);
      }}
      onDoubleClick={() => save(null)}
      onKeyDown={event => {
        const widths = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: minimum, End: maximum };
        if (!Object.hasOwn(widths, event.key)) return;
        event.preventDefault();
        save(clamp(widths[event.key]));
      }} />
  </aside>;
}
