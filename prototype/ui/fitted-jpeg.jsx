import { useEffect, useEffectEvent, useRef } from 'react';

function sourceSize(bytes) {
  const header = new DataView(bytes);
  if (header.byteLength < 4 || header.getUint16(0) !== 0xffd8) return;
  for (let markerAt = 2; markerAt + 3 < header.byteLength;) {
    if (header.getUint8(markerAt++) !== 0xff) return;
    while (markerAt < header.byteLength && header.getUint8(markerAt) === 0xff) markerAt++;
    if (markerAt + 2 >= header.byteLength) return;
    const marker = header.getUint8(markerAt++);
    if (marker === 0xd9 || marker === 0xda) return;
    const length = header.getUint16(markerAt);
    if (length < 2 || markerAt + length > header.byteLength) return;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 8) return;
      const height = header.getUint16(markerAt + 3);
      const width = header.getUint16(markerAt + 5);
      return { width, height };
    }
    markerAt += length;
  }
}

export function FittedJpeg({ blob, name, onLoad, onFallback }) {
  const surface = useRef(null);
  const didLoad = useEffectEvent((canvas, width, height) => onLoad(canvas, width, height));
  const useOriginal = useEffectEvent(() => onFallback(blob));
  useEffect(() => {
    const canvas = surface.current;
    const reader = canvas.parentElement;
    let closed = false;
    let reading = false;
    let firstBytes;
    let original;
    let decoder;
    let timer;
    let renderedWidth = 0;
    let displaySize;

    async function fit() {
      if (closed || reading) return;
      const longestEdge = Math.max(reader.clientWidth, reader.clientHeight) * window.devicePixelRatio;
      if (!longestEdge || !original) return;
      // JPEG decoders support direct scaled output in eighths of the original dimensions.
      const divisor = [8, 4, 2].find(scale => Math.max(original.width, original.height) / scale >= longestEdge);
      if (!divisor) {
        useOriginal();
        return;
      }
      const desiredWidth = Math.ceil(original.width / divisor);
      if (renderedWidth >= desiredWidth) return;
      reading = true;
      let frame;
      try {
        const bytes = firstBytes ?? await blob.arrayBuffer();
        firstBytes = undefined;
        if (closed) return;
        decoder = new ImageDecoder({
          data: bytes, transfer: [bytes], type: 'image/jpeg',
          desiredWidth, desiredHeight: Math.ceil(original.height / divisor),
        });
        ({ image: frame } = await decoder.decode());
        if (closed) return;
        if (frame.codedWidth >= original.width && frame.codedHeight >= original.height) {
          useOriginal();
          return;
        }
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
        canvas.getContext('2d', { alpha: false }).drawImage(frame, 0, 0);
        renderedWidth = desiredWidth;
        if (!displaySize) {
          const rotated = frame.displayWidth !== frame.codedWidth && frame.displayWidth === frame.codedHeight;
          displaySize = rotated ? [original.height, original.width] : [original.width, original.height];
          didLoad(canvas, ...displaySize);
        }
      } catch {
        if (!closed) useOriginal();
      } finally {
        frame?.close();
        decoder?.close();
        decoder = undefined;
        reading = false;
        // A resize can arrive while the decoder is working.
        if (!closed && displaySize) schedule();
      }
    }

    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(fit, 100);
    }

    const resize = new ResizeObserver(schedule);
    resize.observe(reader);
    window.addEventListener('resize', schedule);
    blob.arrayBuffer().then(bytes => {
      if (closed) return;
      original = sourceSize(bytes);
      if (!original || original.width * original.height < 12_000_000) {
        useOriginal();
        return;
      }
      firstBytes = bytes;
      return fit();
    }).catch(() => { if (!closed) useOriginal(); });
    return () => {
      closed = true;
      clearTimeout(timer);
      resize.disconnect();
      window.removeEventListener('resize', schedule);
      decoder?.close();
      decoder = undefined;
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [blob]);
  return <canvas ref={surface} width={0} height={0} data-preview-image="" role="img" aria-label={name} />;
}
