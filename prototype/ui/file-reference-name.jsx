import { memo } from 'react';
import { File, FileCode2, FileSpreadsheet, FileText, FileType2, Image } from 'lucide-react';
import { imageFileName } from './file-references.js';
import { codeLanguage } from './text-file.jsx';

const fileIcons = {
  code: FileCode2, docx: FileText, image: Image, markdown: FileText, pdf: FileType2, xlsx: FileSpreadsheet,
};

function workspaceFileType(path, kind) {
  if (kind && kind !== 'text') return kind;
  if (!kind) {
    const filename = path.split('/').at(-1);
    const dot = filename.lastIndexOf('.');
    if (dot > 0) {
      const extension = filename.slice(dot + 1).toLowerCase();
      if (imageFileName(filename)) return 'image';
      if (extension === 'md' || extension === 'markdown') return 'markdown';
      if (extension === 'pdf' || extension === 'docx' || extension === 'xlsx') return extension;
    }
  }
  return codeLanguage(path) ? 'code' : 'text';
}

export function WorkspaceFileIcon({ path, kind, size = 15 }) {
  const type = workspaceFileType(path, kind);
  const Icon = Object.hasOwn(fileIcons, type) ? fileIcons[type] : File;
  return <Icon className="file-type-icon" data-file-type={type} size={size} aria-hidden="true" />;
}

export const PathText = memo(function PathText({ path, className }) {
  // POSIX absolute paths can contain literal backslashes in a filename.
  const segments = path.match(path.startsWith('/') ? /\/*[^/]+\/*|\/+/g : /[\\/]*[^\\/]+[\\/]*|[\\/]+/g);
  return <code className={className}>{segments?.map((segment, index) =>
    <span className="path-segment" key={index}>{segment}</span>)}</code>;
});

export function FileReferenceName({ name, path, preserveExtension = false }) {
  let end = '';
  // Long names can share a prefix and extension, so keep their distinguishing tail by default.
  if (preserveExtension !== true && name.length > 16) {
    end = Array.from(name).slice(-9).join('');
  } else if (preserveExtension) {
    const extension = /\.[a-z0-9]{1,8}$/i.exec(name);
    if (extension?.index > 0) end = extension[0];
  }
  return <span className="file-reference-name" title={path}>
    {end ? <><span>{name.slice(0, -end.length)}</span>{end}</> : name}
  </span>;
}

export function AttachmentReference({ file, onPreview }) {
  const image = file.kind === 'image';
  const label = <>{image ? <Image size={14} role="img" aria-label="图片" />
    : <WorkspaceFileIcon path={file.path || file.name} size={14} />}
    <FileReferenceName name={file.name} path={file.path} /></>;
  return onPreview && file.path
    ? <button type="button" className="attachment-preview" title={file.path} aria-label={`${image ? '预览图片' : '预览附件'} · ${file.name}`}
        onClick={() => onPreview(file)}>{label}</button>
    : label;
}
