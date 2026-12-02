/**
 * Protocol errors mean the server violated the upload-session contract (for
 * example, echoed a different retention term or acknowledged impossible chunk
 * bounds). They are never retriable: repeating the same bytes would reproduce
 * the same contract violation while keeping the server reservation alive.
 */
export class MyFileUploadProtocolError extends Error {
  readonly isMyFileUploadProtocolError = true;

  constructor(message: string) {
    super(message);
    this.name = 'MyFileUploadProtocolError';
  }
}

export function createMyFileUploadProtocolError(message: string): MyFileUploadProtocolError {
  return new MyFileUploadProtocolError(message);
}

export function isMyFileUploadProtocolError(error: unknown): boolean {
  return Boolean(error)
    && typeof error === 'object'
    && (error as { isMyFileUploadProtocolError?: unknown }).isMyFileUploadProtocolError === true;
}

export function isRetriableUploadError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (isMyFileUploadProtocolError(error)) return false;
  const candidate = error as { name?: string; code?: string; response?: { status?: number } };
  if (candidate.name === 'AbortError' || candidate.code === 'ERR_CANCELED') return false;
  const status = Number(candidate.response?.status || 0);
  if (!status) return true;
  if (status === 408 || status === 425 || status === 429) return true;
  return status >= 500;
}
