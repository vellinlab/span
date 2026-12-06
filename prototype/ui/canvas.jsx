import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { FileReferenceName, WorkspaceFileIcon } from './file-reference-name.jsx';
import { windowsPath } from './workspace-path.js';

const tabLimit = 8;
const normalizeLines = text => text.replace(/\r\n?/g, '\n');
const binaryPath = /\.(?:pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|svg|zip|gz|exe)$/i;
let editorView;
let editorRequest;

function CanvasLoadError() {
  return <p className="preview-resuming" role="alert">无法加载画布。请重新打开 Span。</p>;
}

export function CanvasEditor(props) {
  const [View, setView] = useState(() => editorView);
  useEffect(() => {
    if (View) return;
    let open = true;
    editorRequest ??= import('./canvas-editor.jsx').then(module => module.default, () => CanvasLoadError);
    editorRequest.then(component => {
      editorView = component;
      if (open) setView(() => component);
    });
    return () => { open = false; };
  }, [View]);
  return View ? <View {...props} /> : <p className="preview-resuming" role="status">正在打开画布…</p>;
}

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
      update(tab.id, { error: error.message });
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

export const CanvasTabs = memo(function CanvasTabs({ tabs, active, select, previewName, previewPath, previewRoot }) {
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
      path: tab.path || tab.name, root: tab.root, selected: tab.id === active, dirty: canvasDirty(tab) })),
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
      {entries.map(({ tab, name, path, directory, directoryLabel, selected, dirty }) => {
        const label = <>
          {directory && <span className="canvas-tab-directory" dir="auto" title={directory}>{directoryLabel}</span>}
          <FileReferenceName name={name} path={path} preserveExtension />
          {dirty && <i title="未保存" aria-hidden="true" />}
        </>;
        return tab ? <button type="button" key={tab.id} title={path} ref={selected ? current : null}
          aria-label={directory ? name + ' · ' + directory : name} aria-description={dirty ? '未保存' : undefined}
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
        {entries.filter(entry => entry.tab).map(({ tab, name, path, directory, selected, dirty }) => <button type="button" key={tab.id} title={path}
          aria-label={directory ? name + ' · ' + directory : name} aria-description={dirty ? '未保存' : undefined} aria-pressed={selected} onClick={() => {
            popover.current.hidePopover();
            select(tab);
          }}>
          <WorkspaceFileIcon path={path} size={15} />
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
