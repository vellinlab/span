import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Copy, Eye, LoaderCircle, Pencil, Save, X } from 'lucide-react';
import { FileReferenceName, WorkspaceFileIcon } from './file-reference-name.jsx';
import { FileMarkdown } from './markdown.jsx';
import { copyWrappedCode, previewPosition, previewScrollPosition, restorePreviewPosition, TextFile, TextWrapButton } from './text-file.jsx';
import { windowsPath } from './workspace-path.js';

const tabLimit = 8;
const normalizeLines = text => text.replace(/\r\n?/g, '\n');
const markdownPath = /\.(?:md|markdown)$/i;
const binaryPath = /\.(?:pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|svg|zip|gz|exe)$/i;

export function canvasDirty(tab) {
  return !tab.readOnly && tab.dirty;
}

export function useCanvas(refreshDirectory) {
  const [tabs, setTabs] = useState([]);
  const currentTabs = useRef(tabs);
  currentTabs.current = tabs;
  const pending = useRef(new Set());
  const positions = useRef(new Map());
  const [closePrompt, setClosePrompt] = useState(null);
  const dirty = tabs.filter(canvasDirty).length;
  useEffect(() => { window.span.canvasDrafts?.(dirty); }, [dirty]);

  const lookup = useCallback((root, path) =>
    currentTabs.current.find(tab => tab.root === root && tab.path === path), []);
  const update = useCallback((id, patch) => {
    setTabs(tabs => tabs.map(tab => tab.id === id ? { ...tab, ...patch } : tab));
  }, []);
  const add = useCallback((workspace, file, readOnly = false) => {
    const open = file && lookup(file.root, file.path);
    if (open && (!open.readOnly || readOnly)) return open;
    if (!open && currentTabs.current.length >= tabLimit) return null;
    const original = readOnly ? null : file?.data ?? null;
    const savedText = normalizeLines(original ?? '');
    const tab = {
      id: open?.id ?? crypto.randomUUID(), workspace, root: file?.root ?? workspace,
      path: file?.path ?? '', name: file?.path ?? '未命名.md',
      readOnly, original, dirty: false, content: { text: savedText, savedText }, mode: 'edit',
      wrapCode: !readOnly && Boolean(file?.view?.wrapCode),
    };
    positions.current.set(tab.id, readOnly ? { view: file.view } : {});
    setTabs(tabs => open ? tabs.map(value => value.id === open.id ? tab : value) : [...tabs, tab]);
    return tab;
  }, [lookup]);
  const remove = useCallback(id => {
    positions.current.delete(id);
    setClosePrompt(null);
    setTabs(tabs => tabs.filter(tab => tab.id !== id));
  }, []);
  const position = useCallback(id => positions.current.get(id), []);

  const save = useCallback(async (tab, destination = tab.path || tab.name) => {
    if (pending.current.has(tab.id)) return;
    const path = destination === tab.path ? destination : destination.trim().replaceAll('\\', '/');
    const same = path === tab.path;
    if (!path || binaryPath.test(path)) {
      update(tab.id, { error: '请选择 Markdown、代码或其他纯文本文件名。' });
      return;
    }
    const original = same ? tab.original : null;
    const crlf = tab.original?.includes('\r\n') && !/(?<!\r)\n/.test(tab.original);
    const draft = tab.content.text;
    const data = crlf ? draft.replaceAll('\n', '\r\n') : draft;
    pending.current.add(tab.id);
    update(tab.id, { saving: true, saved: false, error: null });
    try {
      await window.span.request('files.save', { cwd: tab.root, path, original, text: data });
      tab.content.savedText = draft;
      const dirty = tab.content.text !== draft;
      update(tab.id, { path, name: path, original: data, dirty, saved: !dirty, copy: false });
      if (!same) refreshDirectory();
    } catch (error) {
      const message = error.message.replace(/^Error invoking remote method 'span:request': Error: /, '');
      update(tab.id, { error: message });
    } finally {
      pending.current.delete(tab.id);
      update(tab.id, { saving: false });
    }
  }, [refreshDirectory, update]);

  return { tabs, add, lookup, update, remove, save, closePrompt, setClosePrompt, position };
}

function tabDirectory({ path, root }, includeRoot) {
  const directory = path.slice(0, Math.max(0, path.lastIndexOf('/')));
  if (!includeRoot || !root) return directory;
  const base = windowsPath.test(root) ? root.replaceAll('\\', '/') : root;
  return directory ? base.replace(/\/$/, '') + '/' + directory : base;
}

function describeTabLocations(entries) {
  return entries.map(entry => {
    const others = entries.filter(other => other.name === entry.name &&
      (other.path !== entry.path || other.root !== entry.root));
    if (!others.length) return entry;
    const includeRoot = others.some(other => other.path === entry.path);
    const directory = tabDirectory(entry, includeRoot);
    if (!directory) return { ...entry, directory: '工作区根目录', directoryLabel: '根目录' };
    const parts = directory.split('/');
    const otherDirectories = others.map(other => tabDirectory(other, includeRoot));
    let index = parts.length - 1;
    let label = parts[index];
    while (index > 0 && otherDirectories.some(other => other === label || other.endsWith('/' + label))) {
      label = parts.slice(--index).join('/');
    }
    return { ...entry, directory, directoryLabel: label || directory };
  });
}

function navigateTabButtons(event, previousKey, nextKey) {
  if (event.defaultPrevented || event.nativeEvent.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const key = event.key;
  if (key !== previousKey && key !== nextKey && key !== 'Home' && key !== 'End') return;
  const buttons = Array.from(event.currentTarget.querySelectorAll(':scope > button'));
  const index = buttons.indexOf(event.target);
  if (index < 0) return;
  let next;
  switch (key) {
    case previousKey: next = Math.max(0, index - 1); break;
    case nextKey: next = Math.min(buttons.length - 1, index + 1); break;
    case 'Home': next = 0; break;
    case 'End': next = buttons.length - 1; break;
  }
  event.preventDefault();
  const button = buttons[next];
  button.focus({ preventScroll: true });
  button.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
}

export const CanvasTabs = memo(function CanvasTabs({ tabs, active, select, previewName, previewPath, previewRoot, openingTab }) {
  const id = useId();
  const group = useRef(null);
  const list = useRef(null);
  const current = useRef(null);
  const picker = useRef(null);
  const popover = useRef(null);
  const [showPicker, setShowPicker] = useState(false);
  const selection = active ?? previewPath;
  const count = tabs.length;
  const transient = !active && previewName ? { name: previewName, path: previewPath, root: previewRoot } : null;
  const entries = describeTabLocations([
    ...tabs.map(tab => ({ tab, name: tab.name.split('/').at(-1) || '未命名画布',
      path: tab.path || tab.name, root: tab.root, selected: tab.id === active, opening: tab.id === openingTab, dirty: canvasDirty(tab) })),
    ...(transient ? [transient] : []),
  ]);
  const hasMatchingNames = entries.some(entry => entry.directory);
  useLayoutEffect(() => {
    const strip = list.current;
    const pane = strip.closest('.preview');
    const workspace = pane?.parentElement;
    const reveal = tab => {
      if (!tab || !strip.clientWidth) return;
      const viewport = strip.getBoundingClientRect();
      const bounds = tab.getBoundingClientRect();
      if (bounds.left < viewport.left) strip.scrollLeft += Math.floor(bounds.left - viewport.left);
      else if (bounds.right > viewport.right) strip.scrollLeft += Math.ceil(bounds.right - viewport.right);
    };
    const measure = () => {
      const width = group.current.clientWidth;
      // Include the picker's space so it cannot cause its own overflow.
      const next = width > 0 && strip.childElementCount > 1 && (hasMatchingNames || strip.scrollWidth > width);
      const focused = document.activeElement;
      if (!next && width && picker.current && (focused === picker.current || popover.current?.contains(focused))) {
        const tab = current.current?.matches('button') ? current.current : strip.querySelector('button');
        tab?.focus({ preventScroll: true });
      }
      setShowPicker(next);
      reveal(focused?.parentElement === strip ? focused : current.current);
    };
    measure();
    let frame;
    const scheduleReveal = () => {
      if (frame !== undefined) return;
      // Wait for the resized scrollport to settle before moving within it.
      frame = requestAnimationFrame(() => {
        frame = undefined;
        measure();
      });
    };
    const resize = new ResizeObserver(scheduleReveal);
    resize.observe(strip);
    for (const tab of strip.children) resize.observe(tab);
    // Returning to the same width within a frame can reset scrollLeft without emitting a resize.
    const split = new MutationObserver(scheduleReveal);
    if (pane) split.observe(pane, { attributeFilter: ['style'] });
    if (workspace) split.observe(workspace, { attributeFilter: ['data-preview-overlay'] });
    return () => {
      resize.disconnect();
      split.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [selection, count, hasMatchingNames]);
  return <div ref={group} className="canvas-tabs" onKeyDown={event => {
    if (event.key === 'Escape' && popover.current?.matches(':popover-open')) event.stopPropagation();
  }}>
    <div ref={list} className="canvas-tab-list" role="group" aria-label="右侧标签"
      onKeyDown={event => navigateTabButtons(event, 'ArrowLeft', 'ArrowRight')}>
      {entries.map(({ tab, name, path, directory, directoryLabel, selected, dirty, opening }) => {
        const label = <>
          {opening && <LoaderCircle className="file-preview-opening" size={12} aria-hidden="true" />}
          {directory && <span className="canvas-tab-directory" dir="auto" title={directory}>{directoryLabel}</span>}
          <FileReferenceName name={name} path={path} preserveExtension />
          {dirty && <i title="未保存" aria-hidden="true" />}
        </>;
        return tab ? <button type="button" key={tab.id} title={path} ref={selected ? current : null}
          aria-label={directory ? name + ' · ' + directory : name}
          aria-busy={opening || undefined} aria-description={opening ? '正在打开预览' : dirty ? '未保存' : undefined}
          aria-pressed={selected} onClick={() => select(tab)}>{label}</button>
          : <span key="transient" className="canvas-preview-tab" ref={current} aria-current="true">{label}</span>;
      })}
    </div>
    {showPicker && <>
      <button ref={picker} type="button" className="icon-button canvas-tab-switch" popoverTarget={id}
        aria-label="切换右侧标签" title="切换右侧标签"><ChevronDown size={15} aria-hidden="true" /></button>
      <div ref={popover} id={id} className="canvas-tab-picker popup-surface" popover="auto" role="region"
        aria-label="已打开的右侧标签"
        onKeyDown={event => navigateTabButtons(event, 'ArrowUp', 'ArrowDown')} onToggle={event => {
          if (event.nativeEvent.newState !== 'open') return;
          const panel = event.currentTarget;
          (panel.querySelector('[aria-pressed="true"]') || panel.querySelector('button'))?.focus();
        }}>
        {entries.filter(entry => entry.tab).map(({ tab, name, path, directory, selected, dirty, opening }) => <button type="button" key={tab.id} title={path}
          aria-label={directory ? name + ' · ' + directory : name} aria-busy={opening || undefined}
          aria-description={opening ? '正在打开预览' : dirty ? '未保存' : undefined} aria-pressed={selected} onClick={() => {
            popover.current.hidePopover();
            select(tab);
          }}>
          {opening ? <LoaderCircle className="file-preview-opening" size={15} aria-hidden="true" /> : <WorkspaceFileIcon path={path} size={15} />}
          <span className="canvas-picker-label">
            <span className="canvas-tab-name" dir="auto">{name}</span>
            {directory && <span className="canvas-tab-directory" dir="auto">{directory}</span>}
          </span>
          {dirty && <i title="未保存" aria-hidden="true" />}
          {selected && <Check className="canvas-tab-check" size={14} aria-hidden="true" />}
        </button>)}
      </div>
    </>}
  </div>;
});

export const CanvasEditor = memo(function CanvasEditor({ tab, position, update, save, parked, cancelClose, discard }) {
  const editor = useRef(null);
  const rendered = useRef(null);
  const filename = useRef(null);
  const copyButton = useRef(null);
  const focusCopyName = useRef(false);
  const returnAfterNaming = useRef(false);
  const continueButton = useRef(null);
  const editFocusFrom = useRef(null);
  const [draft, setDraft] = useState(() => tab.content.text);
  const confirmingClose = Boolean(discard);
  const edit = tab.mode === 'edit';
  const dirty = canvasDirty(tab);
  const chooseName = !tab.path || tab.copy;
  const name = tab.copy ? tab.copyName : tab.name;
  const saveStatus = !chooseName && (tab.saving ? '正在保存…' : tab.saved ? '已保存' : '');
  const canSave = !tab.saving && (chooseName || dirty);
  const markdown = markdownPath.test(name);
  const wrapCode = !markdown && tab.wrapCode;
  const attachFilename = useCallback(input => {
    filename.current = input;
    if (!input) return;
    return () => {
      returnAfterNaming.current = input === input.ownerDocument.activeElement;
      filename.current = null;
    };
  }, []);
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
  useLayoutEffect(() => {
    if (confirmingClose && !parked) continueButton.current?.focus({ preventScroll: true });
  }, [confirmingClose, parked]);
  useLayoutEffect(() => {
    if (parked) return;
    if (tab.copy && focusCopyName.current) {
      focusCopyName.current = false;
      filename.current?.focus({ preventScroll: true });
      filename.current?.select();
    }
    if (!chooseName && returnAfterNaming.current) {
      returnAfterNaming.current = false;
      const reader = editor.current ?? rendered.current;
      if (reader && reader.ownerDocument.activeElement === reader.ownerDocument.body) reader.focus({ preventScroll: true });
    }
  }, [chooseName, parked, tab.copy]);
  function toggleCopy() {
    if (tab.saving) return;
    if (tab.copy) {
      copyButton.current?.focus({ preventScroll: true });
      update(tab.id, { copy: false });
    } else {
      focusCopyName.current = true;
      update(tab.id, { copy: true, copyName: tab.path.replace(/(\.[^/.]+)?$/, ' 副本$1') });
    }
  }
  function continueEditing() {
    cancelClose();
    (editor.current ?? rendered.current)?.focus({ preventScroll: true });
  }
  function rememberSelection(event) {
    const input = event.currentTarget;
    Object.assign(position, { start: input.selectionStart, end: input.selectionEnd,
      direction: input.selectionDirection, top: input.scrollTop, left: input.scrollLeft });
  }

  return <section className="canvas-editor" data-format={markdown ? 'markdown' : undefined}
    aria-label={edit ? '编辑画布' : '画布预览'} onKeyDown={event => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && confirmingClose) {
      event.preventDefault();
      event.stopPropagation();
      continueEditing();
      return;
    }
    if (event.key === 'Escape' && tab.copy) {
      event.preventDefault();
      event.stopPropagation();
      toggleCopy();
      return;
    }
    if (event.altKey || event.shiftKey ||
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
      {chooseName && <input ref={attachFilename} aria-label="文件名" value={name} title={name} placeholder="文件名或工作区相对路径"
        onChange={event => update(tab.id, { [tab.copy ? 'copyName' : 'name']: event.target.value, error: null })}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) saveDraft(); }} />}
      <div className="canvas-actions">
        {tab.path && <button type="button" ref={copyButton} className="icon-button canvas-copy" disabled={tab.saving}
          aria-label={tab.copy ? '取消另存' : '另存副本'} title={tab.copy ? '取消另存' : '另存副本'}
          onClick={toggleCopy}>{tab.copy ? <X size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}</button>}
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
    {confirmingClose && <div className="canvas-confirm" role="alert">
      <span>放弃此画布的未保存修改？</span>
      <div className="canvas-confirm-actions">
        <button type="button" ref={continueButton} onClick={continueEditing}>继续编辑</button>
        <button type="button" className="canvas-discard" onClick={discard}>放弃修改</button>
      </div>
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
