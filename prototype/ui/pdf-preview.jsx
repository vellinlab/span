import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { AnnotationMode, getDocument, PDFWorker } from 'pdfjs-dist';
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&inline';

class PdfResources {
  async fetch({ kind, filename }) {
    const bytes = await window.span.pdfResource(kind, filename);
    return new Uint8Array(bytes);
  }
}

export default function PdfPreview({ data, pageNumber, setPageNumber }) {
  const [document, setDocument] = useState(null);
  const [error, setError] = useState('');
  const [paintedPage, setPaintedPage] = useState(0);
  const [width, setWidth] = useState(0);
  const frame = useRef(null);
  const canvas = useRef(null);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    let port;
    let worker;
    let task;
    try {
      port = new PdfWorker();
      worker = PDFWorker.create({ port });
      task = getDocument({
        data: data.slice(), worker, isEvalSupported: false, useWasm: false,
        useSystemFonts: true, enableXfa: false, maxImageSize: 16_000_000,
        useWorkerFetch: false, BinaryDataFactory: PdfResources,
      });
      task.promise.then(pdf => {
        if (active) setDocument(pdf);
      }).catch(reason => {
        if (active) setError(reason.name === 'PasswordException' ? '此 PDF 需要密码。' : '无法读取这份 PDF。');
      });
    } catch {
      setError('无法启动 PDF 预览。');
    }
    return () => {
      active = false;
      const release = () => { worker?.destroy(); port?.terminate(); };
      if (!task) {
        release();
        return;
      }
      const deadline = setTimeout(release, 1000);
      const finish = () => { clearTimeout(deadline); release(); };
      task.destroy().then(finish, finish);
    };
  }, [data]);

  useEffect(() => {
    if (!document || !width) return;
    let active = true;
    let renderTask;
    let page;
    setPaintedPage(0);
    setError('');
    document.getPage(pageNumber).then(result => {
      page = result;
      if (!active) return;
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(width / base.width, 1600 / base.height, 1.5) });
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      const target = canvas.current;
      target.width = Math.ceil(viewport.width * scale);
      target.height = Math.ceil(viewport.height * scale);
      target.style.width = `${viewport.width}px`;
      target.style.height = `${viewport.height}px`;
      renderTask = page.render({ canvas: target, viewport, transform: [scale, 0, 0, scale, 0, 0],
        annotationMode: AnnotationMode.DISABLE });
      return renderTask.promise;
    }).then(() => {
      if (active) setPaintedPage(pageNumber);
    }).catch(() => {
      if (active) setError('无法显示此页。');
    }).finally(() => page?.cleanup());
    return () => {
      active = false;
      renderTask?.cancel();
    };
  }, [document, pageNumber, width]);

  const rendered = paintedPage === pageNumber;
  return <div className="pdf-preview">
    {document && <div className="document-toolbar">
      <button type="button" className="icon-button" aria-label="PDF 上一页" disabled={pageNumber <= 1}
        onClick={() => setPageNumber(pageNumber - 1)}><ChevronLeft size={16} /></button>
      <span role="status">{pageNumber} / {document.numPages}</span>
      <button type="button" className="icon-button" aria-label="PDF 下一页" disabled={pageNumber >= document.numPages}
        onClick={() => setPageNumber(pageNumber + 1)}><ChevronRight size={16} /></button>
    </div>}
    <div className="pdf-page" ref={frame}>
      {error ? <p role="alert">{error}</p> : !rendered && <p role="status">正在渲染 PDF…</p>}
      <canvas aria-label={`PDF 第 ${pageNumber} 页`} hidden={!rendered || Boolean(error)} ref={canvas} />
    </div>
  </div>;
}
