// DateTimeFormat constructs an ICU formatter. Reuse the small set of display
// formats across list rows, but pick up device time zone changes on resume.
const dateFormats = new Map<string, Intl.DateTimeFormat>();

export function clearDateFormats() {
  dateFormats.clear();
}

export function russianDateFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify(options);
  let formatter = dateFormats.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('ru-RU', options);
    dateFormats.set(key, formatter);
  }
  return formatter;
}

export function formatShortTime(iso?: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return russianDateFormat({ hour: '2-digit', minute: '2-digit' }).format(date);
  }
  const weekAgo = now.getTime() - 7 * 24 * 60 * 60 * 1000;
  if (date.getTime() > weekAgo) {
    return russianDateFormat({ weekday: 'short' }).format(date);
  }
  return russianDateFormat({ day: '2-digit', month: '2-digit' }).format(date);
}
