import { Unzip, UnzipInflate } from 'fflate';

// Read just the document body. Never render Office markup, load relationships or
// follow external links. A large document still has the original download option.
export async function wordText(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let length = 0;
  let complete = false;
  const parts = [];
  const zip = new Unzip((entry) => {
    if (entry.name !== 'word/document.xml' || complete) return;
    entry.ondata = (error, chunk, last) => {
      if (error) throw error;
      length += chunk.byteLength;
      if (length > 3 * 1024 * 1024) throw new Error('Document too large for text preview');
      parts.push(chunk);
      complete = last;
    };
    entry.start();
  });
  zip.register(UnzipInflate);
  for (let i = 0; i < bytes.length && !complete; i += 4096) {
    zip.push(bytes.subarray(i, i + 4096), i + 4096 >= bytes.length);
  }
  if (!complete) throw new Error('Missing document body');
  const xml = new globalThis.TextDecoder().decode(await new globalThis.Blob(parts).arrayBuffer());
  if (/<!DOCTYPE/i.test(xml)) throw new Error('Unexpected XML declaration');
  const doc = new globalThis.DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid document');
  const paragraphs = Array.from(doc.getElementsByTagNameNS('*', 'p'), (p) =>
    Array.from(p.getElementsByTagNameNS('*', 't'), (node) => node.textContent).join(''));
  const text = paragraphs.join('\n');
  if (!text.trim()) throw new Error('No text');
  return { text: text.slice(0, 150000), truncated: text.length > 150000 };
}
