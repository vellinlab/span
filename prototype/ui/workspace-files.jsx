import { memo, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Folder, FolderOpen, LoaderCircle } from 'lucide-react';
import { catalogRowHeight, useCatalogViewport } from './catalog-viewport.js';
import { FileReferenceName, WorkspaceFileIcon } from './file-reference-name.jsx';

function currentFileIndex(list) {
  const button = list.querySelector('button[aria-current="true"]');
  return button ? Number(button.dataset.fileIndex) : undefined;
}

export const WorkspaceFiles = memo(function WorkspaceFiles({
  entries, cwd, directory, directoryTitle, directoryPath, parent, parentTitle, labelRef, currentPath, openingFile,
  chooseWorkspace, openDirectory, openFile, returnFolder, scrollPosition, ref,
}) {
  const rows = useMemo(() => entries.map(({ name, directory: folder }) => ({
    key: name, name, folder, path: directory ? `${directory}/${name}` : name,
  })), [entries, directory]);
  const indexes = useMemo(() => new Map(rows.map((row, index) => [row.key, index])), [rows]);
  const focusTarget = useRef(null);
  const upButton = useRef(null);
  const [focusedKey, setFocusedKey] = useState(null);
  const active = indexes.get(focusedKey);
  const { scroll, band, offsets, ensureVisible } = useCatalogViewport(rows, indexes, directoryPath, scrollPosition, currentFileIndex);
  const end = Math.min(band.end, rows.length);
  const visible = Array.from({ length: Math.max(0, end - band.start) }, (_, offset) => band.start + offset);
  // The file preview returns focus to its opener. Keep that native button in the list.
  if (active < band.start) visible.unshift(active);
  else if (active >= end) visible.push(active);

  const focusRow = useCallback(index => {
    ensureVisible(index);
    const button = scroll.current.querySelector(`[data-file-index="${index}"]`);
    if (button) {
      focusTarget.current = null;
      button.focus({ preventScroll: true });
      return;
    }
    const key = rows[index].key;
    focusTarget.current = key;
    setFocusedKey(key);
  }, [ensureVisible, rows, scroll]);

  useImperativeHandle(ref, () => ({
    focusFile(path) {
      const index = indexes.get(path.slice(path.lastIndexOf('/') + 1));
      if (rows[index]?.path !== path || rows[index].folder) return false;
      focusRow(index);
      return true;
    },
  }), [focusRow, indexes, rows]);

  useLayoutEffect(() => {
    if (returnFolder.current && rows.length) {
      const { name, inset } = returnFolder.current;
      returnFolder.current = null;
      const index = indexes.get(name);
      // The directory read can finish after the user has moved on to another control.
      if (rows[index]?.folder && document.activeElement === labelRef.current) {
        focusTarget.current = name;
        ensureVisible(index, inset);
      }
    }
    const index = indexes.get(focusTarget.current);
    if (index === undefined) return;
    const button = scroll.current.querySelector(`[data-file-index="${index}"]`);
    if (button) {
      focusTarget.current = null;
      button.focus({ preventScroll: true });
    }
  }, [band, ensureVisible, focusedKey, indexes, labelRef, returnFolder, rows, scroll]);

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
    focusRow(next);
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
    <div className="side-list file-list" ref={scroll} data-items={rows.length} onKeyDown={onKeyDown}>
      <div className="file-list-rows" style={{ height: offsets.at(-1), '--file-row-height': `${catalogRowHeight}px` }}>
        {visible.map(index => {
          const { key, name, path, folder } = rows[index];
          const current = !folder && currentPath === path;
          const opening = !folder && openingFile?.root === cwd && openingFile?.path === path;
          return <button type="button" key={key} data-file-index={index} data-file-path={folder ? undefined : path}
            aria-label={name} aria-current={current || undefined} aria-busy={opening || undefined}
            aria-description={opening ? '正在打开预览' : undefined} title={name}
            tabIndex={index >= band.start && index < end ? undefined : -1}
            style={{ top: offsets[index] }} onFocus={() => setFocusedKey(key)}
            onClick={event => {
              if (folder) openDirectory(path, event.currentTarget.offsetTop - scroll.current.scrollTop);
              else {
                ensureVisible(index);
                openFile(cwd, path);
              }
            }}>
            {folder ? <><Folder size={15} aria-hidden="true" /><span>{name}</span></> : <>
              {opening ? <LoaderCircle className="file-preview-opening" size={15} aria-hidden="true" /> : <WorkspaceFileIcon path={name} />}
              <FileReferenceName name={name} path={name} preserveExtension="short" />
            </>}
          </button>;
        })}
      </div>
    </div>
  </>;
});
