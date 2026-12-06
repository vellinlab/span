import { memo, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy, Eye, Pencil, Save, X } from 'lucide-react';
import { canvasDirty } from './canvas.jsx';
import { FileMarkdown } from './markdown.jsx';
import { copyWrappedCode, previewPosition, previewScrollPosition, restorePreviewPosition, TextFile, TextWrapButton } from './text-file.jsx';

const markdownPath = /\.(?:md|markdown)$/i;

export default memo(function CanvasEditor({ tab, position, update, save, parked, cancelClose, discard }) {
  const editor = useRef(null);
  const rendered = useRef(null);
  const filename = useRef(null);
  const editFocusFrom = useRef(null);
  const [draft, setDraft] = useState(() => tab.content.text);
  const edit = tab.mode === 'edit';
  const dirty = canvasDirty(tab);
  const chooseName = !tab.path || tab.copy;
  const name = tab.copy ? tab.copyName : tab.name;
  const saveStatus = !chooseName && (tab.saving ? '正在保存…' : tab.saved ? '已保存' : '');
  const canSave = !tab.saving && (chooseName || dirty);
  const markdown = markdownPath.test(name);
  const wrapCode = !markdown && tab.wrapCode;
  // Reattach after resuming or wrapping so the new layout can restore the reading position.
  const restoreReading = useCallback(body => {
    if (body && !parked && position.rendered) restorePreviewPosition(body.parentElement, position.rendered);
  }, [parked, position, wrapCode]);
  const saveDraft = () => {
    if (canSave) save(tab, chooseName ? name : tab.path);
  };
  function selectMode(mode) {
    if (tab.mode === mode) return;
    if (mode === 'edit') editFocusFrom.current = document.activeElement;
    update(tab.id, { mode });
  }
  useLayoutEffect(() => {
    const textarea = editor.current;
    const control = textarea ?? rendered.current;
    // While this module loads, the pane holds the requested focus. Keep any later user focus change.
    if (control && control.ownerDocument.activeElement === control.closest('.preview-content')) {
      control.focus({ preventScroll: true });
    }
    if (!textarea) return;
    const from = editFocusFrom.current;
    editFocusFrom.current = null;
    // Focus the editor as part of the mode change, before another control can receive input.
    if (from && textarea.ownerDocument.activeElement === from) textarea.focus({ preventScroll: true });
    const { start, end, direction, top, left } = position;
    if (start === undefined) return;
    textarea.setSelectionRange(start, end, direction);
    textarea.scrollTo({ top, left });
  }, [edit, position]);
  function rememberSelection(event) {
    const input = event.currentTarget;
    Object.assign(position, { start: input.selectionStart, end: input.selectionEnd,
      direction: input.selectionDirection, top: input.scrollTop, left: input.scrollLeft });
  }

  return <section className="canvas-editor" data-format={markdown ? 'markdown' : undefined}
    aria-label={edit ? '编辑画布' : '画布预览'} onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.altKey || event.shiftKey ||
        !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    saveDraft();
  }}>
    <div className="canvas-toolbar" data-naming={chooseName ? (tab.copy ? 'copy' : 'new') : undefined}>
      <div className="canvas-view-actions">
        <div className="canvas-mode-switch" role="group" aria-label="画布视图">
          <button type="button" aria-label="编辑" title="编辑" aria-pressed={edit} onClick={() => selectMode('edit')}>
            <Pencil size={13} aria-hidden="true" /><span>编辑</span>
          </button>
          <button type="button" aria-label="预览" title="预览" aria-pressed={!edit} onClick={() => selectMode('preview')}>
            <Eye size={14} aria-hidden="true" /><span>预览</span>
          </button>
          <span className="canvas-current-mode" aria-hidden="true">{edit ? '编辑' : '预览'}</span>
        </div>
        {!edit && !markdown && <TextWrapButton wrap={wrapCode} onToggle={() => {
          position.rendered = previewPosition(rendered.current);
          update(tab.id, { wrapCode: !wrapCode });
        }} />}
      </div>
      {chooseName && <input ref={filename} aria-label="文件名" value={name} title={name} placeholder="文件名或工作区相对路径"
        onChange={event => update(tab.id, { [tab.copy ? 'copyName' : 'name']: event.target.value, error: null })}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) saveDraft(); }} />}
      <div className="canvas-actions">
        {tab.path && <button type="button" className="icon-button canvas-copy" disabled={tab.saving}
          aria-label={tab.copy ? '取消另存' : '另存副本'} title={tab.copy ? '取消另存' : '另存副本'}
          onClick={() => {
            update(tab.id, { copy: !tab.copy, copyName: tab.path.replace(/(\.[^/.]+)?$/, ' 副本$1') });
            if (!tab.copy) requestAnimationFrame(() => filename.current?.select());
          }}>{tab.copy ? <X size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}</button>}
        <div className="canvas-save-slot">
          <button type="button" className={saveStatus ? 'canvas-save-status' : 'canvas-save'}
            aria-label={saveStatus || '保存'} title={saveStatus || '保存 (Ctrl+S)'}
            aria-disabled={!canSave || undefined} tabIndex={canSave ? undefined : -1} onClick={saveDraft}>
            {!saveStatus ? <Save size={14} aria-hidden="true" /> : !tab.saving && <Check size={14} aria-hidden="true" />}
            <span>{saveStatus || '保存'}</span>
          </button>
          <span role="status" className="canvas-save-announcement">{saveStatus}</span>
        </div>
      </div>
    </div>
    {tab.error && <p className="canvas-error" role="alert">{tab.error}</p>}
    {discard && <div className="canvas-confirm" role="alert">
      <span>放弃此画布的未保存修改？</span>
      <button type="button" onClick={cancelClose}>继续编辑</button>
      <button type="button" onClick={discard}>放弃修改</button>
    </div>}
    {edit ? <textarea ref={editor} aria-label="画布内容" spellCheck={false} value={draft}
      onSelect={rememberSelection} onScroll={rememberSelection}
      onChange={event => {
        rememberSelection(event);
        // The tab keeps the draft across editor remounts. Only changes in its status reach the workbench.
        const { content } = tab;
        const wasDirty = content.text !== content.savedText;
        const text = event.target.value;
        content.text = text;
        setDraft(text);
        const changed = text !== content.savedText;
        if (wasDirty !== changed || tab.saved) update(tab.id, { dirty: changed, saved: false });
      }} />
      : <div ref={rendered} className="canvas-rendered" tabIndex={0} data-wrap={wrapCode || undefined}
        onScroll={parked ? undefined : event => {
          const reader = event.currentTarget;
          if (reader.firstElementChild?.matches('pre, .prose:not(.markdown-pending)')) {
            position.rendered = previewScrollPosition(event.nativeEvent);
          }
        }}
        onCopy={wrapCode ? copyWrappedCode : undefined}>
        {markdown ? <FileMarkdown text={draft} onBodyReady={restoreReading} />
          : <TextFile path={name} text={draft} wrap={wrapCode} onReady={restoreReading} />}
      </div>}
  </section>;
});
