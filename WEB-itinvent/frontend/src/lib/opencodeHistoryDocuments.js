import { documentCandidates } from './opencodeDocumentCandidates';
import { finalTurnDocuments } from './opencodeMailUploads';

// Only a verified edit in the same completed turn may supersede its source.
// Repeated downloads of identical bytes with the same name share one row.
export function historyDocuments(rows, sessionId) {
  const documents = [];
  const seen = new Set();
  if (!Array.isArray(rows)) return documents;
  for (let start = 0; start < rows.length;) {
    if (rows[start]?.type !== 'idle') {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < rows.length && rows[end]?.type !== 'idle') end++;
    if (rows[start].outcome === 'succeeded') {
      const turn = rows.slice(start, end);
      // A clipped page may omit the employee's request to keep an original.
      const collect = turn.some((row) => row?.type === 'user') ? finalTurnDocuments : documentCandidates;
      for (const doc of collect(turn, sessionId)) {
        const key = JSON.stringify([doc.fileName, doc.size, doc.sha256]);
        if (seen.has(key)) continue;
        seen.add(key);
        documents.push(doc);
      }
    }
    start = end;
  }
  return documents;
}
