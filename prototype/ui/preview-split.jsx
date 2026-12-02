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
  const [geometry, setGeometry] = useState({ width: previewMinimum, maximum: previewMinimum });

  function split() {
    const pane = grip.current.parentElement;
    return { pane, workspace: pane.parentElement };
  }

  useLayoutEffect(() => {
    const { pane, workspace } = split();
    const ratio = Number(localStorage.getItem(storageKey));
    if (ratio > 0 && ratio < 1) workspace.style.setProperty('--preview-width', `${ratio * 100}%`);
    const measure = () => {
      const width = Math.round(pane.getBoundingClientRect().width);
      const maximum = Math.max(previewMinimum, workspace.clientWidth - conversationMinimum);
      setGeometry(previous => previous.width === width && previous.maximum === maximum ? previous : { width, maximum });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    observer.observe(workspace);
    return () => {
      observer.disconnect();
      finishDrag(workspace);
    };
  }, []);

  function apply(width, persist = false) {
    const { workspace } = split();
    if (width === null) {
      workspace.style.removeProperty('--preview-width');
      localStorage.removeItem(storageKey);
      return;
    }
    const total = workspace.clientWidth;
    if (total < splitWorkspaceWidth) return;
    const ratio = Math.round(Math.max(previewMinimum, Math.min(total - conversationMinimum, width))) / total;
    workspace.style.setProperty('--preview-width', `${ratio * 100}%`);
    if (persist) localStorage.setItem(storageKey, String(ratio));
  }

  function finishDrag(workspace, clientX) {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    if (active.frame !== undefined) cancelAnimationFrame(active.frame);
    if (clientX !== undefined && active.start !== clientX) apply(active.width + active.start - clientX, true);
    else workspace.style.setProperty('--preview-width', active.previous);
  }

  return <div ref={grip} className="preview-grip" role="separator" tabIndex={0} aria-label="调整预览宽度"
    aria-controls="file-preview" aria-orientation="vertical" aria-valuemin={previewMinimum}
    aria-valuemax={geometry.maximum} aria-valuenow={geometry.width} aria-valuetext={`${geometry.width} 像素`}
    data-dragging={dragging} title="拖动调整宽度，双击恢复默认"
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0 || drag.current) return;
      const { pane, workspace } = split();
      drag.current = { start: event.clientX, width: pane.getBoundingClientRect().width,
        previous: workspace.style.getPropertyValue('--preview-width') };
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
      finishDrag(split().workspace, event.clientX);
      event.currentTarget.releasePointerCapture(event.pointerId);
    }}
    onLostPointerCapture={() => {
      if (drag.current) finishDrag(split().workspace);
      setDragging(false);
    }}
    onDoubleClick={() => apply(null)}
    onKeyDown={event => {
      const width = split().pane.getBoundingClientRect().width;
      const sizes = { ArrowLeft: width + 24, ArrowRight: width - 24, Home: previewMinimum, End: geometry.maximum };
      if (!Object.hasOwn(sizes, event.key)) return;
      event.preventDefault();
      apply(sizes[event.key], true);
    }} />;
}
