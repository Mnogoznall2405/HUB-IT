const RETENTION_OPTIONS = [1, 3, 7, 10, 30, 0];

export const myFilesRetentionOptions = RETENTION_OPTIONS;

export const formatMyFilesRetentionLabel = (days) => (
  Number(days) === 0 ? 'Навсегда' : `${days} дн.`
);
