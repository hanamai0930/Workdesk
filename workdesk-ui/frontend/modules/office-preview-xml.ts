import type JSZip from 'jszip';

const PART_LIMIT = 4 * 1024 * 1024;

export async function xmlPart(zip: JSZip, path: string) {
  const entry = zip.file(path);
  if (!entry) throw new Error('文档缺少预览所需的数据。');
  // JSZip exposes this streaming API in the browser; its declarations only list the Node stream.
  const chunked = entry as JSZip.JSZipObject & { internalStream(type: 'uint8array'): JSZip.JSZipStreamHelper<Uint8Array> };
  const stream = chunked.internalStream('uint8array');
  const source = await new Promise<string>((resolve, reject) => {
    const decoder = new TextDecoder();
    const pieces: string[] = [];
    let size = 0;
    stream.on('error', reject).on('data', chunk => {
      size += chunk.length;
      if (size > PART_LIMIT) {
        stream.pause();
        reject(new Error('此文档超过预览范围，可以下载原件查看。'));
        return;
      }
      pieces.push(decoder.decode(chunk, { stream: true }));
    }).on('end', () => resolve(pieces.join('') + decoder.decode())).resume();
  });
  if (/<!DOCTYPE/i.test(source)) throw new Error('此文档使用了预览不支持的文档格式。');
  const xml = new DOMParser().parseFromString(source, 'application/xml');
  if (xml.getElementsByTagName('parsererror').length) throw new Error('文档内容无法解析。');
  return xml;
}

export function elements(xml: Element | Document, tag: string) {
  return Array.from(xml.getElementsByTagNameNS('*', tag));
}
