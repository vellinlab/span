import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import { observeWindowHidden } from './window-visibility.js';

let transcriptRequest;
let transcriptView;

function TranscriptLoadError() {
  return <p role="status">无法加载会话记录，请重新打开 Span。</p>;
}

export function prepareTranscript() {
  return transcriptRequest ??= import('./transcript.jsx')
    .then(module => module.Transcript, () => TranscriptLoadError)
    .then(view => (transcriptView = view));
}

export function DeferredTranscript({ fallback, ...props }) {
  const [View, setView] = useState(() => transcriptView);
  useEffect(() => {
    if (View) return;
    let mounted = true;
    prepareTranscript().then(ready => { if (mounted) setView(() => ready); });
    return () => { mounted = false; };
  }, [View]);
  return View ? <View {...props} /> : fallback;
}

export function transcriptIsAtEnd(element) {
  return !element || element.scrollHeight - element.clientHeight - element.scrollTop < 40;
}

export function LatestMessageButton({ scroll, className, label = '滚到最新消息', iconOnly = false, running, onJump,
  preservePointerFocus }) {
  const button = useRef(null);
  useLayoutEffect(() => {
    if (!running) return;
    const control = button.current;
    const stop = observeWindowHidden(hidden => control.toggleAttribute('data-window-hidden', hidden));
    return () => {
      stop();
      control.removeAttribute('data-window-hidden');
    };
  }, [running]);
  return <button ref={button} type="button" className={`jump-latest ${className}`} data-running={running || undefined}
    title={label} aria-label={label} aria-description={running ? '任务仍在运行' : undefined}
    onMouseDown={event => {
      // Blurring a tall draft on press can move the button before release.
      if (event.button === 0) event.preventDefault();
    }}
    onClick={event => {
      onJump?.();
      const timeline = scroll.current;
      timeline.scrollTop = timeline.scrollHeight;
      const keepFocus = event.detail > 0 && timeline.ownerDocument.activeElement === preservePointerFocus?.current;
      if (!keepFocus) timeline.focus({ preventScroll: true });
    }}>
    <ArrowDown className="jump-arrow" size={15} aria-hidden="true" />
    {running && <span className="jump-dots" aria-hidden="true"><i /><i /><i /></span>}
    {!iconOnly && <span>最新消息</span>}
  </button>;
}
