/**
 * Shared projection of verified document artifacts out of an OpenCode session history.
 * Used by the desktop local-history archive and the shared-dialog document list: both
 * read the exact same newest-first `/api/session/{id}/message` shape, and both must
 * accept only the identical verified-receipt envelope.
 */

import { isLocalHistoryDocument } from '../api/assistantDocumentTransfer';

const ASSISTANT_MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9]{1,76}$/;
const DOCS_TOOL_PATTERN = /^docs_(?:create_(?:docx|xlsx|pptx|pdf)|edit_(?:docx|xlsx|pptx|pdf)|fill_template|convert_document)$/;
const MAX_TOOL_OUTPUT_CHARS = 8192;
// OpenCodeDocumentResults.cs uses the same bound for the per-cell Excel change report.
const MAX_EXCEL_EDIT_OUTPUT_CHARS = 64 * 1024;

// A receipt is evidence of a single completed tool step. Publishing the
// document still requires the enclosing turn's successful idle below.
export const verifiedDocumentReceipt = (row, part, sessionId) => {
  if (row?.type !== 'assistant' || row.error || typeof row.id !== 'string'
    || !ASSISTANT_MESSAGE_ID_PATTERN.test(row.id)) return null;
  if (part?.type !== 'tool' || part.executed !== false || typeof part.name !== 'string'
    || !DOCS_TOOL_PATTERN.test(part.name) || part.state?.status !== 'completed'
    || typeof part.id !== 'string') return null;
  const maxChars = part.name === 'docs_edit_xlsx' ? MAX_EXCEL_EDIT_OUTPUT_CHARS : MAX_TOOL_OUTPUT_CHARS;
  const content = part.state?.content;
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text'
    || typeof content[0]?.text !== 'string' || content[0].text.length > maxChars) return null;
  try {
    const root = JSON.parse(content[0].text);
    const value = root?.artifact ?? root;
    if (!root || typeof root !== 'object' || root.valid !== true) return null;
    if (root.artifact && root.committed !== true) return null;
    if (!value || typeof value !== 'object' || value.valid !== true || value.reopenedOk !== true) return null;
    if (value.download?.type !== 'file' || typeof value.download.name !== 'string') return null;
    if (value.path !== `output/${value.download.name}`) return null;
    const candidate = {
      key: `${row.id}:${part.id}`,
      sessionId,
      messageId: row.id,
      toolId: part.id,
      fileName: value.download.name,
      size: value.sizeBytes,
      sha256: typeof value.sha256 === 'string' ? value.sha256.toLowerCase() : value.sha256,
    };
    return isLocalHistoryDocument(candidate) ? candidate : null;
  } catch {
    return null;
  }
};

// Document candidates walk the newest-first history tracking the terminal outcome of
// the enclosing turn: only a completed docs_* tool artifact inside a succeeded turn is
// eligible, and the artifact JSON must prove a verified file in the output directory.
// The final field validation is the shared native receipt predicate, never a local copy.
export const documentCandidates = (data, sessionId) => {
  const candidates = [];
  let turnOutcome = null;
  for (const row of Array.isArray(data) ? data : []) {
    if (row?.type === 'idle') {
      turnOutcome = row.outcome;
      continue;
    }
    if (turnOutcome !== 'succeeded' || !Array.isArray(row?.content)) continue;
    for (const part of row.content) {
      const candidate = verifiedDocumentReceipt(row, part, sessionId);
      if (candidate) candidates.push(candidate);
    }
  }
  return candidates;
};
