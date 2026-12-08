import { useLayoutEffect, useRef } from 'react';

const key = 'span.sidebar.width';
const smallestWidth = 120;
const preferredWidth = '--sidebar-preferred-width';

function sidebarLimits() {
  // Match the widths enforced by the corresponding viewport rules in CSS.
  const viewport = window.innerWidth;
  const compact = viewport <= 680;
  const desktopMinimum = viewport >= 820 && viewport < 1000 ? 170 : 190;
  const minimum = compact ? Math.round(Math.max(smallestWidth, Math.min(148, viewport * 0.5 - 63))) : desktopMinimum;
  const viewportLimit = Math.min(600, Math.floor(viewport * 0.42));
  const maximum = Math.max(minimum, compact ? Math.min(viewportLimit, viewport - 366) : viewportLimit);
  return { minimum, maximum };
}

function clampWidth(width, { minimum, maximum } = sidebarLimits()) {
  return Math.round(Math.max(minimum, Math.min(maximum, width)));
}

function applyWidth(sidebar, value) {
  const brand = sidebar.closest('.workbench')?.querySelector('.brand');
  sidebar.style.setProperty(preferredWidth, value);
  brand?.style.setProperty(preferredWidth, value);
}

export function Sidebar({ children, overlay }) {
  const drag = useRef(null);
  const grip = useRef(null);
  useLayoutEffect(() => {
    if (overlay) return;
    const handle = grip.current;
    const sidebar = handle.parentElement;
    const preferred = Number(localStorage.getItem(key));
    if (Number.isFinite(preferred) && preferred >= smallestWidth) {
      applyWidth(sidebar, `${Math.round(preferred)}px`);
    }
    let width = sidebar.offsetWidth;
    let published;
    const announceWidth = () => {
      const { minimum, maximum } = sidebarLimits();
      if (published?.width === width && published.minimum === minimum && published.maximum === maximum) return;
      published = { width, minimum, maximum };
      handle.setAttribute('aria-valuemin', String(minimum));
      handle.setAttribute('aria-valuemax', String(maximum));
      handle.setAttribute('aria-valuenow', String(width));
      handle.setAttribute('aria-valuetext', width + ' 像素');
    };
    announceWidth();
    // CSS already resizes the sidebar. Read the applied width after layout to
    // keep the separator current without rendering React on each window resize.
    const observer = new ResizeObserver(entries => {
      const measurement = entries.find(entry => entry.target === sidebar);
      if (measurement) width = Math.round(measurement.borderBoxSize[0].inlineSize);
      announceWidth();
    });
    observer.observe(sidebar, { box: 'border-box' });
    observer.observe(document.documentElement);
    return () => {
      observer.disconnect();
      cancelDragFrame();
      applyWidth(sidebar, '');
    };
  }, [overlay]);

  function save(sidebar, value) {
    applyWidth(sidebar, value === null ? '' : `${value}px`);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  }

  function cancelDragFrame() {
    const frame = drag.current?.frame;
    if (frame !== undefined) cancelAnimationFrame(frame);
    drag.current = null;
  }

  return <aside className="sidebar" id="workbench-sidebar">
    {children}
    {!overlay && <div ref={grip} className="sidebar-grip" role="separator" tabIndex={0} aria-label="调整侧栏宽度"
      aria-controls="workbench-sidebar" aria-orientation="vertical"
      title="拖动调整宽度，双击恢复默认"
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        const handle = event.currentTarget;
        const sidebar = handle.parentElement;
        const width = sidebar.offsetWidth;
        drag.current = { sidebar, grabOffset: event.clientX - width,
          previousWidth: sidebar.style.getPropertyValue(preferredWidth) };
        handle.setPointerCapture(event.pointerId);
        handle.dataset.dragging = 'true';
      }}
      onPointerMove={event => {
        const active = drag.current;
        if (!active || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        active.clientX = event.clientX;
        if (active.frame !== undefined) return;
        active.frame = requestAnimationFrame(() => {
          active.frame = undefined;
          applyWidth(active.sidebar, `${clampWidth(active.clientX - active.grabOffset)}px`);
        });
      }}
      onPointerUp={event => {
        const active = drag.current;
        const handle = event.currentTarget;
        if (!active || !handle.hasPointerCapture(event.pointerId)) return;
        cancelDragFrame();
        save(active.sidebar, clampWidth(event.clientX - active.grabOffset));
        delete handle.dataset.dragging;
        handle.releasePointerCapture(event.pointerId);
      }}
      onLostPointerCapture={event => {
        const active = drag.current;
        if (!active) return;
        cancelDragFrame();
        applyWidth(active.sidebar, active.previousWidth);
        delete event.currentTarget.dataset.dragging;
      }}
      onDoubleClick={event => save(event.currentTarget.parentElement, null)}
      onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const sidebar = event.currentTarget.parentElement;
        const limits = sidebarLimits();
        const width = sidebar.offsetWidth;
        const widths = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: limits.minimum, End: limits.maximum };
        event.preventDefault();
        save(sidebar, clampWidth(widths[event.key], limits));
      }} />}
  </aside>;
}
