import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import { Check, ChevronDown, ListChecks } from 'lucide-react';
import { Markdown, StreamingMarkdown } from './markdown.jsx';
import { hasReasoningSection } from './timeline.js';

let sentenceSegmenter;

export const ReasoningPreview = memo(function ReasoningPreview({ text, id }) {
  sentenceSegmenter ??= new Intl.Segmenter(undefined, { granularity: 'sentence' });
  const first = sentenceSegmenter.segment(text)[Symbol.iterator]().next().value;
  // Retain the action at the start of a single step and the newest update in a longer report.
  return <span id={id} className="reasoning-preview" data-clip-start={first?.segment.length < text.length || undefined}
    title={text}><bdi>{text}</bdi></span>;
});

const ReasoningSections = memo(function ReasoningSections({ row, scroll }) {
  return <div className="reasoning-sections">{row.sections.map((text, index) => hasReasoningSection(row, index) &&
    <div key={index} className="reasoning-section">{scroll
      ? <StreamingMarkdown text={text} streaming={!row.final} following={false} scroll={scroll} />
      : <Markdown text={text} />}</div>)}</div>;
});

export const ReasoningText = memo(function ReasoningText({ rows, scroll, archived }) {
  const content = useRef(null);
  const hasContent = Boolean(rows?.length);
  useEffect(() => {
    const viewport = scroll?.current;
    const body = content.current;
    if (!viewport || !body || archived) return;
    let following = false;
    const rememberScroll = () => {
      following = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 24;
    };
    const rememberBoundaryKey = event => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      // A short summary fits in the panel and Home or End may produce no scroll event.
      if (event.key === 'Home' || event.key === 'End') following = event.key === 'End';
    };
    const observer = new ResizeObserver(() => {
      if (!following) return;
      const selection = viewport.ownerDocument.getSelection();
      if (selection?.type === 'Range' && selection.containsNode(body, true)) return;
      viewport.scrollTop = viewport.scrollHeight;
    });
    observer.observe(body);
    observer.observe(viewport);
    viewport.addEventListener('scroll', rememberScroll, { passive: true });
    viewport.addEventListener('keydown', rememberBoundaryKey);
    return () => {
      observer.disconnect();
      viewport.removeEventListener('scroll', rememberScroll);
      viewport.removeEventListener('keydown', rememberBoundaryKey);
    };
  }, [hasContent, scroll, archived]);
  return hasContent && <div ref={content} className="reasoning-text">{rows.map(row =>
    <ReasoningSections key={row.key} row={row} scroll={scroll} />)}</div>;
});

export const ReasoningStrip = memo(function ReasoningStrip({ turnId, itemKey, preview, completed, feedback, expanded, toggle, hadFocus }) {
  const trigger = useRef(null);
  useLayoutEffect(() => {
    const button = trigger.current;
    return () => {
      hadFocus.current = document.activeElement === button;
    };
  }, [hadFocus]);
  const Icon = completed ? Check : ListChecks;
  return <button type="button" ref={trigger} className="reasoning-strip" data-card="live-reasoning" data-turn-id={turnId}
    data-item-key={itemKey} data-completed={completed || undefined}
    aria-label="实时任务进度" aria-describedby={completed ? 'live-reasoning-preview live-reasoning-status' : 'live-reasoning-preview'} aria-expanded={expanded}
    aria-controls={expanded ? 'reasoning-panel' : undefined} onClick={toggle}>
    <Icon size={15} aria-hidden="true" />
    <ReasoningPreview id="live-reasoning-preview" text={preview} />
    {completed && <span id="live-reasoning-status" className="reasoning-status">已完成</span>}
    {feedback && <span className="reasoning-feedback" aria-hidden="true" title={feedback}>{feedback}</span>}
    <ChevronDown size={13} className="reasoning-chevron" aria-hidden="true" />
  </button>;
});
