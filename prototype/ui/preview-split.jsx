import { useLayoutEffect, useRef, useState } from 'react';

const storageKey = 'span.preview.share';
const previewMinimum = 252;
const conversationMinimum = 368;
export const splitWorkspaceWidth = previewMinimum + conversationMinimum;
export const splitLimits = {
  '--preview-min': `${previewMinimum}px`,
  '--conversation-min': `${conversationMinimum}px`,
};

export function PreviewGrip() {
  const grip = useRef(null);
  const drag = useRef(null);
  const [dragging, setDragging] = useState(false);

  function split() {
    const pane = grip.current.parentElement;
    return { pane, workspace: pane.parentElement };
  }

  useLayoutEffect(() => {
    const handle = grip.current;
    const { pane, workspace } = split();
    const ratio = Number(localStorage.getItem(storageKey));
    if (ratio > 0 && ratio < 1) pane.style.setProperty('--preview-width', `${ratio * 100}%`);
    let width;
    let maximum;
    // Geometry is already committed by CSS. Publish it directly to the separator.
    const measure = () => {
      const nextWidth = pane.offsetWidth;
      const nextMaximum = Math.max(previewMinimum, workspace.clientWidth - conversationMinimum);
      if (width !== nextWidth) {
        width = nextWidth;
        handle.setAttribute('aria-valuenow', String(width));
        handle.setAttribute('aria-valuetext', `${width} 像素`);
      }
      if (maximum !== nextMaximum) {
        maximum = nextMaximum;
        handle.setAttribute('aria-valuemax', String(maximum));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    observer.observe(workspace);
    return () => {
      observer.disconnect();
      finishDrag(pane);
    };
  }, []);

  function apply(width, persist = false) {
    const { pane, workspace } = split();
    if (width === null) {
      pane.style.removeProperty('--preview-width');
      localStorage.removeItem(storageKey);
      return;
    }
    const total = workspace.clientWidth;
    if (total < splitWorkspaceWidth) return;
    const ratio = Math.round(Math.max(previewMinimum, Math.min(total - conversationMinimum, width))) / total;
    pane.style.setProperty('--preview-width', `${ratio * 100}%`);
    if (persist) localStorage.setItem(storageKey, String(ratio));
  }

  function finishDrag(pane, clientX) {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    if (active.frame !== undefined) cancelAnimationFrame(active.frame);
    if (clientX !== undefined && active.start !== clientX) apply(active.width + active.start - clientX, true);
    else pane.style.setProperty('--preview-width', active.previous);
  }

  return <div ref={grip} className="preview-grip" role="separator" tabIndex={0} aria-label="调整预览宽度"
    aria-controls="file-preview" aria-orientation="vertical" aria-valuemin={previewMinimum}
    data-dragging={dragging} title="拖动调整宽度，双击恢复默认"
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0 || drag.current) return;
      const { pane } = split();
      drag.current = { start: event.clientX, width: pane.getBoundingClientRect().width,
        previous: pane.style.getPropertyValue('--preview-width') };
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }}
    onPointerMove={event => {
      const active = drag.current;
      if (!active || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
      active.clientX = event.clientX;
      if (active.frame !== undefined) return;
      // Applying the width reads workspace geometry before writing the split.
      active.frame = requestAnimationFrame(() => {
        active.frame = undefined;
        apply(active.width + active.start - active.clientX);
      });
    }}
    onPointerUp={event => {
      if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
      finishDrag(split().pane, event.clientX);
      event.currentTarget.releasePointerCapture(event.pointerId);
    }}
    onLostPointerCapture={() => {
      if (drag.current) finishDrag(split().pane);
      setDragging(false);
    }}
    onDoubleClick={() => apply(null)}
    onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const { pane, workspace } = split();
      const width = pane.getBoundingClientRect().width;
      const sizes = { ArrowLeft: width + 24, ArrowRight: width - 24, Home: previewMinimum,
        End: workspace.clientWidth - conversationMinimum };
      event.preventDefault();
      apply(sizes[event.key], true);
    }} />;
}
