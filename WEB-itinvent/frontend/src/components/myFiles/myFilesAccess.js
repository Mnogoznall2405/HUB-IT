// Shared access vocabulary for «Мои файлы»: library membership roles and the
// per-document resolution the backend reports as document_role/document_role_source.
// Ranks mirror _LIBRARY_ROLE_RANK in backend/services/my_files_service.py — keep in sync.

export const LIBRARY_ROLE_RANK = { view: 1, comment: 2, content: 3, edit: 4, manage: 5 };
export const LIBRARY_ROLE_LABELS = { manage: 'Управление', edit: 'Правка', content: 'Редактор содержимого', comment: 'Комментарии', view: 'Просмотр' };
export const DOCUMENT_ROLE_LABELS = { owner: 'Редактирование', edit: 'Редактирование', comment: 'Комментарии', view: 'Просмотр' };
export const DOCUMENT_SOURCES = { library: 'Общая папка', direct: 'Личное приглашение', author: 'Автор файла', admin: 'Администратор HUB' };
export const documentRole = (item) => item?.document_role || item?.my_role;
export const documentCaption = (item) => {
  const label = DOCUMENT_ROLE_LABELS[item?.document_role];
  if (!label) return '';
  const source = DOCUMENT_SOURCES[item.document_role_source];
  return source ? `${label} · ${source}` : label;
};
