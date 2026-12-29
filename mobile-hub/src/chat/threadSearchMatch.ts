import type { ChatMessage } from '../api/types';

/** Search returns the whole message, including files that did not match. */
export function threadSearchMatch(message: ChatMessage, normalizedQuery: string): string | undefined {
  const body = message.body_text || message.body;
  if (body?.toLocaleLowerCase('ru-RU').includes(normalizedQuery)) return body;
  return message.attachments?.find(file =>
    file.file_name?.toLocaleLowerCase('ru-RU').includes(normalizedQuery)
  )?.file_name;
}
