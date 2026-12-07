import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { AnnotationMode, getDocument, PDFWorker } from 'pdfjs-dist';
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&inline';

class PdfResources {
  async fetch({ kind, filename }) {
    const bytes = await window.span.pdfResource(kind, filename);
    return new Uint8Array(bytes);
  }
}

export default memo(function PdfPreview({ data, view, update, scroll, pinnedTab, onReady }) {
  const pageNumber = view.page ?? 1;
  const fitPage = view.pdfFit === 'page';
  const [pdf, setPdf] = useState(null);
  const [error, setError] = useState('');
  const [paintedPage, setPaintedPage] = useState(0);
  const [size, setSize] = useState(null);
  const [pageEntry, setPageEntry] = useState(null);
  const paper = useRef(null);
  const paintedRaster = useRef(null);
  const reading = useRef(null);

  useLayoutEffect(() => {
    reading.current = null;
  }, [data, pageNumber, fitPage]);

  useEffect(() => {
    const reader = scroll.current;
    const surface = paper.current;
    let pending;
    let bounds;
    let resolution;
    const publish = () => {
      const width = Math.floor(bounds.width);
      const height = Math.floor(bounds.height);
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      setSize(previous => previous?.width === width && previous.height === height && previous.pixelRatio === pixelRatio
        ? previous : { width, height, pixelRatio });
    };
    const schedule = () => {
      clearTimeout(pending);
      if (bounds) pending = setTimeout(publish, 100);
    };
    const watchResolution = () => {
      resolution?.removeEventListener('change', watchResolution);
      resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      resolution.addEventListener('change', watchResolution);
      schedule();
    };
    watchResolution();
    const observer = new ResizeObserver(entries => {
      const paperHeight = entries.find(entry => entry.target === surface)?.contentRect.height;
      if (paperHeight && reader.dataset.fit === 'width' && reader.ariaBusy !== 'true') {
        const saved = reading.current;
        let top = reader.scrollTop;
        if (saved && saved.height !== paperHeight) {
          // A scroll and a split resize can land in the same frame. Use the live
          // offset for a new scroll unless layout clamped the saved position.
          const clamped = top < saved.actualTop && top >= reader.scrollHeight - reader.clientHeight - 1;
          const offset = top === saved.actualTop || clamped ? saved.top : top;
          // Scroll distance measures the page position at the reader's fixed top padding.
          top = offset * paperHeight / saved.height;
          reader.scrollTop = top;
        }
        reading.current = { height: paperHeight, top, actualTop: reader.scrollTop };
      }
      const contentRect = entries.find(entry => entry.target === reader)?.contentRect;
      if (!contentRect) return;
      const first = !bounds;
      bounds = contentRect;
      if (first) publish();
      else schedule();
    });
    observer.observe(reader);
    observer.observe(surface);
    return () => {
      clearTimeout(pending);
      resolution.removeEventListener('change', watchResolution);
      observer.disconnect();
    };
  }, [scroll]);

  useEffect(() => {
    const surface = paper.current;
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
        if (active) setPdf(pdf);
      }).catch(reason => {
        if (active) setError(reason.name === 'PasswordException' ? '此 PDF 需要密码。' : '无法读取这份 PDF。');
      });
    } catch {
      setError('无法启动 PDF 预览。');
    }
    return () => {
      active = false;
      const canvas = surface.firstElementChild;
      if (canvas) canvas.width = 0;
      paintedRaster.current = null;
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

  const width = size?.width;
  const height = fitPage && size ? Math.min(size.height, 1600) : 1600;
  const pixelRatio = size?.pixelRatio;
  useEffect(() => {
    if (!pdf || !width || !height) return;
    let active = true;
    let renderTask;
    let page;
    let target;
    let raster;
    setError('');
    pdf.getPage(pageNumber).then(result => {
      if (!active) return;
      const base = result.getViewport({ scale: 1 });
      const maxZoom = Math.min(height / base.height, 1.5);
      const zoom = Math.min(width / base.width, maxZoom);
      const painted = paintedRaster.current;
      // A taller page can keep the same fit when the pane gains horizontal space.
      if (painted?.pdf === pdf && painted.pageNumber === pageNumber
        && painted.fitPage === fitPage && painted.zoom === zoom && painted.pixelRatio === pixelRatio) return;
      page = result;
      raster = { pdf, pageNumber, fitPage, zoom, pixelRatio };
      const viewport = page.getViewport({ scale: zoom });
      // Keep the existing page visible while a new size is rasterized.
      target = document.createElement('canvas');
      target.setAttribute('aria-label', `PDF 第 ${pageNumber} 页`);
      target.width = Math.ceil(viewport.width * pixelRatio);
      target.height = Math.ceil(viewport.height * pixelRatio);
      // Let CSS size the visible page during a drag while the next raster is pending.
      target.style.width = `${fitPage ? viewport.width : base.width * maxZoom}px`;
      target.style.aspectRatio = `${viewport.width} / ${viewport.height}`;
      renderTask = page.render({ canvas: target, viewport, transform: [pixelRatio, 0, 0, pixelRatio, 0, 0],
        annotationMode: AnnotationMode.DISABLE });
      return renderTask.promise;
    }).then(() => {
      if (!active || !target || !paper.current) return;
      const previous = paper.current.firstElementChild;
      const changedPage = previous && paintedRaster.current?.pageNumber !== pageNumber;
      paper.current.replaceChildren(target);
      if (previous) previous.width = 0;
      if (changedPage) {
        reading.current = null;
        scroll.current?.scrollTo(0, 0);
      }
      paintedRaster.current = raster;
      setPaintedPage(pageNumber);
    }).catch(() => {
      if (active) setError('无法显示此页。');
    }).finally(() => {
      page?.cleanup();
      if (target && !target.isConnected) target.width = 0;
    });
    return () => {
      active = false;
      renderTask?.cancel();
    };
  }, [pdf, pageNumber, fitPage, width, height, pixelRatio, scroll]);

  const rendered = paintedPage === pageNumber;
  const rendering = !rendered && !error;
  const canBack = pageNumber > 1;
  const canForward = pdf && pageNumber < pdf.numPages;
  useLayoutEffect(() => {
    if (rendered) onReady?.();
  }, [onReady, rendered]);

  function rememberScroll(event) {
    const reader = event.currentTarget;
    const saved = reading.current;
    const top = reader.scrollTop;
    const surface = paper.current;
    // A resize can clamp the old scroll offset before its observer runs.
    if (reader.dataset.fit === 'width' && top !== saved?.actualTop) {
      if (!saved) {
        const height = surface.getBoundingClientRect().height;
        if (height) reading.current = { height, top, actualTop: top };
      } else if (surface.offsetHeight === Math.round(saved.height)) {
        saved.top = top;
        saved.actualTop = top;
      }
    }
  }
  return <div className="pdf-preview">
    {pdf && <div className="document-toolbar pdf-toolbar">
      <div className="document-pagination">
        <button type="button" className="icon-button" aria-label="PDF 上一页" aria-disabled={!canBack}
          tabIndex={canBack ? undefined : -1}
          onClick={() => { if (canBack) update({ page: pageNumber - 1 }); }}><ChevronLeft size={16} /></button>
        <input className="pdf-page-number" type="text" inputMode="numeric" autoComplete="off"
          aria-label="PDF 页码" title="输入页码后按 Enter"
          style={{ '--pdf-page-digits': `${String(pdf.numPages).length}ch` }}
          value={pageEntry ?? String(pageNumber)} onChange={event => setPageEntry(event.target.value)}
          onFocus={event => event.currentTarget.select()} onBlur={() => setPageEntry(null)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && pageEntry !== null) {
              event.preventDefault();
              event.stopPropagation();
              setPageEntry(null);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              const value = event.currentTarget.value.normalize('NFKC').trim();
              const target = /^\d+$/.test(value) ? Number(value) : NaN;
              setPageEntry(null);
              if (target >= 1 && target <= pdf.numPages && target !== pageNumber) update({ page: target });
            }
          }} />
        <span role="status" aria-label={`${rendering ? '正在渲染' : ''}第 ${pageNumber} 页，共 ${pdf.numPages} 页`}>
          / {pdf.numPages}
        </span>
        <button type="button" className="icon-button" aria-label="PDF 下一页" aria-disabled={!canForward}
          tabIndex={canForward ? undefined : -1}
          onClick={() => { if (canForward) update({ page: pageNumber + 1 }); }}><ChevronRight size={16} /></button>
      </div>
      <select aria-label="PDF 页面适配" value={fitPage ? 'page' : 'width'}
        onChange={event => update({ pdfFit: event.target.value })}>
        <option value="width">适合宽度</option>
        <option value="page">整页适应</option>
      </select>
    </div>}
    <div className="pdf-page" ref={scroll} data-fit={fitPage ? 'page' : 'width'} data-pinned-reading-tab={pinnedTab}
      onScroll={rendered ? rememberScroll : undefined} tabIndex={0}
      role="region" aria-label="PDF 页面" aria-busy={rendering || undefined}>
      {error ? <p role="alert">{error}</p> : !paintedPage && <p role="status">正在渲染 PDF…</p>}
      <div className="pdf-paper" ref={paper} hidden={!paintedPage || Boolean(error)} aria-hidden={!rendered || undefined} />
    </div>
  </div>;
});
