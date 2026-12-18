import React, { useState } from 'react';
import { Box, Chip, Stack, Typography } from '@mui/material';
import { ListPager } from './ComputerDrawer';
import { dateParts, rows, text } from './DiagnosticSections';

const kinds = {
  appeared: ['Появилась в списке', 'success'],
  missing: ['Больше не видна', 'default'],
  version: ['Смена версии', 'primary'],
  metadata: ['Сведения о версии', 'default'],
};
const scopes = { machine: 'На компьютере', user: 'У пользователя', store: 'Microsoft Store', portable: 'Portable' };
const PAGE_SIZE = 6;

function versionLabel(event) {
  const before = text(event.before, 'не указана');
  const after = text(event.after, 'не указана');
  if (event.kind === 'appeared') return `Версия: ${after}`;
  if (event.kind === 'missing') return `Прежняя версия: ${before}`;
  return `${before} → ${after}`;
}

export default function ComputerSoftwareHistory({ history, needle, portableOnly }) {
  const [page, setPage] = useState(0);
  const events = rows(history.events).slice(0, 100).filter((event) => (
    text(event.name) && Object.hasOwn(kinds, text(event.kind)) && Object.hasOwn(scopes, text(event.scope))
  ));
  const filtered = events.filter((event) => (
    (!portableOnly || event.scope === 'portable')
    && (!needle || [event.name, event.publisher, event.before, event.after].some((value) => text(value).toLowerCase().includes(needle)))
  ));
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const visible = filtered.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);
  const since = dateParts(history.compared_from);
  let note = '';
  if (history.state === 'incomplete') note = 'Последний список неполный. Изменения по нему не рассчитаны.';
  else if (history.state === 'baseline') note = 'Для сравнения нужен ещё один полный список программ.';
  else if (since) note = `Предыдущий список: ${since.full}.`;
  return (
    <Stack component="section" aria-label="История изменений ПО" spacing={1.25} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <Typography variant="body2" color="text.secondary">
        {note} {history.state === 'compared' && !history.portable_compared && 'Для portable нет двух полных списков.'}
      </Typography>
      {events.length > 0 && (
        <Typography variant="caption" color="text.secondary">
          До 100 последних изменений. Указано время обнаружения. Если программа пропала из отчёта, это не обязательно означает удаление.
        </Typography>
      )}
      <Typography role="status" variant="body2" fontWeight={600}>
        {filtered.length ? `Изменений: ${filtered.length}${filtered.length !== events.length ? ` из ${events.length}` : ''}`
          : events.length ? 'Изменений по выбранным условиям нет.'
            : history.state === 'compared' ? 'Различий в сравниваемых списках нет.' : 'История пока пуста.'}
      </Typography>
      {!!visible.length && (
        <Stack component="ol" sx={{ listStyle: 'none', p: 0, m: 0, minWidth: 0 }}>
          {visible.map((event, index) => {
            const [label, color] = kinds[text(event.kind)];
            const at = dateParts(event.at);
            return (
              <Box component="li" key={`${at?.iso}-${index}`} sx={{ borderTop: 1, borderColor: 'divider', py: 1.25, minWidth: 0 }}>
                <Stack direction="row" alignItems="center" justifyContent="space-between" useFlexGap flexWrap="wrap" gap={0.75}>
                  <Typography variant="body2" fontWeight={700}>{text(event.name)}</Typography>
                  <Chip
                    size="small" variant="outlined" label={label} color={color}
                    sx={{ '&&': { color: 'text.primary', fontWeight: 600 } }}
                  />
                </Stack>
                <Typography variant="body2" sx={{ my: 0.5, fontVariantNumeric: 'tabular-nums' }}>{versionLabel(event)}</Typography>
                <Typography variant="caption" color="text.secondary" component="div">
                  {[scopes[text(event.scope)], text(event.publisher)].filter(Boolean).join(' · ')}
                  {at && <Box component="time" dateTime={at.iso} title={at.full} sx={{ display: 'inline-block', ml: 1 }}>{at.dateText}, {at.time}</Box>}
                </Typography>
              </Box>
            );
          })}
        </Stack>
      )}
      <ListPager page={current} pages={pages} onChange={setPage} label="истории ПО" />
    </Stack>
  );
}
