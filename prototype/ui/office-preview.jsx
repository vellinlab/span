import { useEffect, useState } from 'react';

export function useOfficeDocument(WorkerClass, data) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    let worker;
    let timer;
    function finish(value) {
      clearTimeout(timer);
      worker?.terminate();
      setResult(value);
    }
    try {
      worker = new WorkerClass();
      worker.onmessage = event => finish(event.data);
      worker.onerror = () => finish({ error: '无法解析此文档。' });
      const bytes = data.slice();
      worker.postMessage(bytes, [bytes.buffer]);
      timer = setTimeout(() => finish({ error: '文档超出预览处理时间。' }), 20_000);
    } catch {
      finish({ error: '无法启动文档预览。' });
    }
    return () => {
      clearTimeout(timer);
      worker?.terminate();
    };
  }, [WorkerClass, data]);
  return result;
}

export function OfficeStatus({ result }) {
  return result?.error ? <p role="alert">无法预览此文件。{result.error}</p>
    : <p role="status">正在解析文档…</p>;
}
