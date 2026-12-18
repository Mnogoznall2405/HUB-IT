import React from 'react';
import { Box, Stack, Typography } from '@mui/material';
import HistoryOutlinedIcon from '@mui/icons-material/HistoryOutlined';
import { DiagnosticSection, dateParts, formatNumber, obj, rows, text } from './DiagnosticSections';
import { diskFacts } from './hardwareFacts';

function windowsLog(pc) {
  const log = obj(pc?.os_info?.windows_stability);
  const collected = dateParts(log.collected_at);
  const skipped = pc?.agent_runtime?.collector_skipped;
  if (skipped?.windows_stability || skipped?.os_info) return { unavailable: true };
  if (!collected || !Array.isArray(log.events)) return null;
  const events = rows(log.events).slice(0, 12).filter((event) => (
    [41, 1001].includes(event.id) && Number.isSafeInteger(event.at) && dateParts(event.at)
    && event.at <= log.collected_at && event.at >= log.collected_at - 7 * 86400
  )).map((event) => {
    const label = event.id === 41 ? 'Нештатное завершение работы' : 'Перезагрузка после системной ошибки';
    const code = event.id === 41 && /^0x[0-9A-F]{8}$/i.test(text(event.bugcheck)) ? ` · ${event.bugcheck}` : '';
    return { at: dateParts(event.at), title: `${label} · ${event.id}${code}` };
  });
  if (events.length !== log.events.length) return { unavailable: true };
  return { events, collected, truncated: log.truncated === true };
}

export function windowsSummary(pc) {
  const log = windowsLog(pc);
  const latest = log?.events?.[0];
  return latest ? [`Последняя запись Windows (${latest.at.full}): ${latest.title}`] : [];
}

export function WindowsStability({ pc }) {
  const log = windowsLog(pc);
  if (!log) return null;
  return (
    <Box component="section" aria-label="Стабильность Windows" sx={{ borderTop: 1, borderColor: 'divider', pt: 1.5, minWidth: 0, overflowWrap: 'anywhere' }}>
      <Typography component="h4" variant="subtitle2" fontWeight={700}>Стабильность Windows</Typography>
      {log.unavailable ? (
        <Typography variant="body2" color="text.secondary">Не удалось проверить системный журнал.</Typography>
      ) : (
        <Stack spacing={0.75}>
          <Typography variant="caption" color="text.secondary">За 7 дней до проверки · {log.collected.full}</Typography>
          {log.events.length ? (
            <>
              <Typography variant="body2" fontWeight={600}>{log.events[0].title}</Typography>
              <Typography variant="body2" color="text.secondary">Последняя запись: {log.events[0].at.full}</Typography>
              <DiagnosticSection title="Журнал Windows" note={`${log.events.length}${log.truncated ? '+' : ''}`} icon={<HistoryOutlinedIcon fontSize="small" />}>
                <Typography variant="caption" color="text.secondary">
                  {log.truncated ? 'Показаны последние 12 записей. ' : ''}
                  События 41 и 1001 могут относиться к одной перезагрузке. Событие 41 само по себе не указывает причину.
                </Typography>
                <HistoryList items={log.events} />
              </DiagnosticSection>
            </>
          ) : <Typography variant="body2">Событий 41 и 1001 не найдено.</Typography>}
        </Stack>
      )}
    </Box>
  );
}

function HistoryList({ items }) {
  return (
    <Stack component="ol" spacing={1.25} sx={{ m: 0, pt: 1, pl: 0, listStyle: 'none', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }}>
      {items.map(({ at, title }, index) => (
        <Box component="li" key={`${at.iso}-${index}`}>
          <Typography variant="caption" color="text.secondary" component="time" dateTime={at.iso}>{at.full}</Typography>
          <Typography variant="body2">{title}</Typography>
        </Box>
      ))}
    </Stack>
  );
}

const metrics = [
  ['wear_pct', 'Износ', ' п. п.'],
  ['read_errors_total', 'Ошибки чтения', ''],
  ['write_errors_total', 'Ошибки записи', ''],
  ['read_errors_uncorrected', 'Не исправлено при чтении', ''],
  ['write_errors_uncorrected', 'Не исправлено при записи', ''],
];

function changes(previous, latest) {
  if (!previous) return [];
  return metrics.flatMap(([key, label, unit]) => {
    const a = previous[key];
    const b = latest[key];
    const valid = (value) => key === 'wear_pct' ? Number.isFinite(value) && value >= 0 && value <= 100 : Number.isSafeInteger(value) && value >= 0;
    if (!valid(a) || !valid(b) || a === b) return [];
    if (b < a) return [`${label}: показание снизилось, прирост не рассчитан`];
    return [`${label}: +${formatNumber(b - a)}${unit}`];
  });
}

export function SmartHistory({ disk }) {
  const points = rows(disk.smart_history).slice(-24).filter((point) => dateParts(point.at)).reverse();
  if (!points.length) return null;
  const delta = changes(points[1], points[0]);
  const items = points.map((point) => ({
    at: dateParts(point.at),
    title: diskFacts({ wear_out_percentage: point.wear_pct, temperature: point.temp_c, extended_info: point }).join(' · '),
  }));
  return (
    <Box sx={{ mt: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
      {delta.length > 0 && (
        <Box sx={{ mb: 1 }}>
          <Typography variant="caption" color="text.secondary">По двум последним замерам · {items[1].at.full} → {items[0].at.full}</Typography>
          {delta.map((line) => <Typography key={line} variant="body2" fontWeight={600}>{line}</Typography>)}
        </Box>
      )}
      <DiagnosticSection title="История SMART" note={String(items.length)} icon={<HistoryOutlinedIcon fontSize="small" />}>
        <Typography variant="caption" color="text.secondary">До 24 замеров за 8 дней, не чаще одного в час. Сначала новые.</Typography>
        <HistoryList items={items} />
      </DiagnosticSection>
    </Box>
  );
}
