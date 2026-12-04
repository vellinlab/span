import { useLayoutEffect, useRef, useState } from 'react';
import { previewPosition, restorePreviewPosition } from './text-file.jsx';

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
  const reading = useRef(null);
  const [dragging, setDragging] = useState(false);

  function split() {
    const pane = grip.current.parentElement;
    return { pane, workspace: pane.parentElement };
  }

  function takeReading() {
    const saved = reading.current;
    reading.current = null;
    if (saved) cancelAnimationFrame(saved.frame);
    return saved;
  }

  function writeWidth(pane, value) {
    if (pane.style.getPropertyValue('--preview-width') === value) return;
    if (!reading.current) {
      const reader = pane.querySelector('.canvas-rendered') ?? pane.querySelector(':scope > .preview-content');
      const body = reader?.firstElementChild;
      if (reader?.scrollTop && body?.matches('.code-file, .prose:not(.markdown-pending, :empty)')) {
        const position = previewPosition(reader);
        if (position.anchor) {
          const saved = { reader, body, position };
          reading.current = saved;
          // A clamped width may produce no resize notification.
          saved.frame = requestAnimationFrame(() => {
            saved.frame = requestAnimationFrame(takeReading);
          });
        }
      }
    }
    pane.style.setProperty('--preview-width', value);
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
        const saved = takeReading();
        if (saved && saved.reader.firstElementChild === saved.body && pane.contains(saved.reader)) {
          restorePreviewPosition(saved.reader, saved.position);
        }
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
      takeReading();
    };
  }, []);

  function apply(width, persist = false) {
    const { pane, workspace } = split();
    if (width === null) {
      writeWidth(pane, '');
      localStorage.removeItem(storageKey);
      return;
    }
    const total = workspace.clientWidth;
    if (total < splitWorkspaceWidth) return;
    const ratio = Math.round(Math.max(previewMinimum, Math.min(total - conversationMinimum, width))) / total;
    writeWidth(pane, `${ratio * 100}%`);
    if (persist) localStorage.setItem(storageKey, String(ratio));
  }

  function finishDrag(pane, clientX) {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    if (active.frame !== undefined) cancelAnimationFrame(active.frame);
    if (clientX !== undefined && active.start !== clientX) apply(active.width + active.start - clientX, true);
    else writeWidth(pane, active.previous);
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
