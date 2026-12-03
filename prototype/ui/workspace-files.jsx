import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Folder, FolderOpen } from 'lucide-react';
import { catalogRowHeight, useCatalogViewport } from './catalog-viewport.js';
import { FileReferenceName, WorkspaceFileIcon } from './file-reference-name.jsx';

function currentFileIndex(list) {
  const button = list.querySelector('button[aria-current="true"]');
  return button ? Number(button.dataset.fileIndex) : undefined;
}

const WorkspaceFileRow = memo(function WorkspaceFileRow({ row, index, current, tabIndex, top }) {
  const { name, folder } = row;
  return <button type="button" data-file-index={index} aria-label={name} aria-current={current || undefined}
    title={name} tabIndex={tabIndex} style={{ top }}>
    {folder ? <><Folder size={15} aria-hidden="true" /><span>{name}</span></>
      : <><WorkspaceFileIcon path={name} /><FileReferenceName name={name} path={name} preserveExtension="short" /></>}
  </button>;
});

export const WorkspaceFiles = memo(function WorkspaceFiles({
  entries, cwd, directory, directoryTitle, directoryPath, parent, parentTitle, labelRef, preview,
  chooseWorkspace, openDirectory, openFile,
}) {
  const rows = useMemo(() => entries.map(({ name, directory: folder }) => ({
    key: name, name, folder, path: directory ? `${directory}/${name}` : name,
  })), [entries, directory]);
  const indexes = useMemo(() => new Map(rows.map((row, index) => [row.key, index])), [rows]);
  const position = useRef({ scope: undefined, top: 0 });
  const focusTarget = useRef(null);
  const upButton = useRef(null);
  const [focusedKey, setFocusedKey] = useState(null);
  const active = indexes.get(focusedKey);
  const { scroll, band, offsets, ensureVisible } = useCatalogViewport(rows, indexes, directory, position, currentFileIndex);
  const end = Math.min(band.end, rows.length);
  const visible = Array.from({ length: Math.max(0, end - band.start) }, (_, offset) => band.start + offset);
  // The file preview returns focus to its opener. Keep that native button in the list.
  if (active < band.start) visible.unshift(active);
  else if (active >= end) visible.push(active);

  useLayoutEffect(() => {
    const index = indexes.get(focusTarget.current);
    if (index === undefined) return;
    const button = scroll.current.querySelector(`[data-file-index="${index}"]`);
    if (button) {
      focusTarget.current = null;
      button.focus({ preventScroll: true });
    }
  }, [band, focusedKey, indexes, scroll]);

  function onKeyDown(event) {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const index = Number(event.target.dataset.fileIndex);
    if (!Number.isInteger(index)) return;
    // The fixed parent button precedes the virtual rows in the keyboard order.
    const first = directory ? -1 : 0;
    const page = Math.max(1, Math.floor(scroll.current.clientHeight / catalogRowHeight));
    let next;
    switch (event.key) {
      case 'ArrowDown': next = index + 1; break;
      case 'ArrowUp': next = index - 1; break;
      case 'PageDown': next = Math.min(rows.length - 1, index + page); break;
      case 'PageUp': next = Math.max(first, index - page); break;
      case 'Home': next = first; break;
      case 'End': next = rows.length - 1; break;
      case 'Tab':
        next = index + (event.shiftKey ? -1 : 1);
        if (next === -1 || (next >= band.start && next < end)) return;
        break;
      default: return;
    }
    if (next < first || next >= rows.length) return;
    event.preventDefault();
    if (next === -1) {
      scroll.current.scrollTop = 0;
      upButton.current.focus({ preventScroll: true });
      return;
    }
    if (index === next) return;
    focusTarget.current = rows[next].key;
    setFocusedKey(rows[next].key);
    ensureVisible(next);
  }

  function onFileFocus(event) {
    const row = rows[Number(event.target.dataset.fileIndex)];
    if (row) setFocusedKey(row.key);
  }

  function onFileClick(event) {
    const button = event.target.closest('button[data-file-index]');
    if (!button) return;
    const index = Number(button.dataset.fileIndex);
    const { folder, path } = rows[index];
    if (folder) openDirectory(path);
    else {
      ensureVisible(index);
      openFile(cwd, path);
    }
  }

  return <>
    <div className="file-location">
      <button type="button" className="icon-button file-choose" aria-label="选择本地工作区" title="选择本地工作区"
        disabled={!chooseWorkspace} onClick={chooseWorkspace}><FolderOpen size={16} aria-hidden="true" /></button>
      <div className="file-path">
        {directory && <div className="file-parent" title={parentTitle}>{parentTitle}</div>}
        <div className="file-directory" ref={labelRef} tabIndex={-1} title={directoryPath}>{directoryTitle || '文件'}</div>
      </div>
      {directory && <button type="button" className="icon-button file-up" ref={upButton} data-file-index={-1}
        aria-label="上一级" title={`上一级 · ${parentTitle}`} onKeyDown={onKeyDown} onClick={() => openDirectory(parent)}>
        <ArrowUp size={15} aria-hidden="true" />
      </button>}
    </div>
    <div className="side-list file-list" ref={scroll} data-items={rows.length}
      onKeyDown={onKeyDown} onClick={onFileClick} onFocus={onFileFocus}>
      <div className="file-list-rows" style={{ height: offsets.at(-1), '--file-row-height': `${catalogRowHeight}px` }}>
        {visible.map(index => {
          const row = rows[index];
          const current = !row.folder && !preview?.parked && preview?.root === cwd && preview?.path === row.path;
          return <WorkspaceFileRow key={row.key} row={row} index={index} top={offsets[index]} current={current}
            tabIndex={index >= band.start && index < end ? undefined : -1}
          />;
        })}
      </div>
    </div>
  </>;
});
