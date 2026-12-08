import { memo, useEffect, useRef } from 'react';
import DOMPurify from 'dompurify';
import WordWorker from './word-worker.js?worker&inline';
import { OfficeStatus, useOfficeDocument } from './office-preview.jsx';

const smallDocumentLimit = 128 * 1024;
const smallDocuments = {
  // Reopening a parked preview reuses its byte object. Closing or rereading it releases that key.
  results: new WeakMap(),
  accepts: result => typeof result.html === 'string' &&
    result.images.reduce((size, image) => size + image.bytes.byteLength, result.html.length) <= smallDocumentLimit,
};

function WordDocument({ html, images, restoreThrough, onReady }) {
  const article = useRef(null);
  useEffect(() => {
    const target = article.current;
    const fragment = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: ['p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'u', 's', 'sup', 'sub',
        'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'img', 'hr'],
      ALLOWED_ATTR: ['alt', 'data-word-image', 'rowspan', 'colspan'],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    });
    for (const table of fragment.querySelectorAll('table')) {
      const scroll = document.createElement('div');
      scroll.className = 'table-scroll';
      table.before(scroll);
      scroll.append(table);
    }
    // DOMPurify's detached document cannot load the images we wait for during restoration.
    if (restoreThrough >= 0) target.ownerDocument.adoptNode(fragment);
    const urls = new Map();
    const pendingImages = [];
    const followingBlock = fragment.children[restoreThrough + 1];
    const imageEvents = new AbortController();
    for (const image of fragment.querySelectorAll('img')) {
      const index = image.getAttribute('data-word-image') ?? '';
      const media = /^\d+$/.test(index) ? images[Number(index)] : undefined;
      if (!media) {
        image.remove();
        continue;
      }
      image.removeAttribute('data-word-image');
      if (restoreThrough >= 0 && (!fragment.contains(followingBlock ?? null) ||
        (image.compareDocumentPosition(followingBlock) & Node.DOCUMENT_POSITION_FOLLOWING))) {
        pendingImages.push(new Promise(resolve => {
          const options = { once: true, signal: imageEvents.signal };
          image.addEventListener('load', resolve, options);
          image.addEventListener('error', resolve, options);
        }));
      }
      let url = urls.get(media);
      if (!url) {
        url = URL.createObjectURL(new Blob([media.bytes], { type: media.type }));
        urls.set(media, url);
      }
      image.src = url;
    }
    const show = () => {
      if (imageEvents.signal.aborted || !target.isConnected) return;
      target.replaceChildren(fragment);
      onReady?.();
    };
    // Images above the saved paragraph must have their intrinsic size when restoring the scroll offset.
    if (pendingImages.length) Promise.all(pendingImages).then(show);
    else show();
    return () => {
      imageEvents.abort();
      target.replaceChildren();
      for (const url of urls.values()) URL.revokeObjectURL(url);
    };
  }, [html, images, restoreThrough, onReady]);
  return <article className="prose word-preview" aria-label="Word 文档内容" ref={article} />;
}

export default memo(function WordPreview({ data, restoreThrough, onReady }) {
  const result = useOfficeDocument(WordWorker, data, smallDocuments);
  if (!result || result.error) return <OfficeStatus result={result} />;
  return <WordDocument html={result.html} images={result.images} restoreThrough={restoreThrough} onReady={onReady} />;
});
