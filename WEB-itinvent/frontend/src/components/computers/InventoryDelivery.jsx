import React, { useEffect, useState } from 'react';
import { Alert, Box, Stack, Typography } from '@mui/material';
import { dateParts, obj, Property, PropertyList } from './DiagnosticSections';

const reasons = {
  access: 'Сервер отказал в доступе. Проверьте регистрацию агента.',
  conflict: 'Сервер отклонил отчёт из-за конфликта. Сверьте привязку ПК.',
  size: 'Отчёт слишком большой. Проверьте размер отчёта и лимит приёма.',
  busy: 'Сервер ограничил частоту запросов. Дождитесь повторной отправки.',
  server: 'Ошибка сервера Inventory. Проверьте состояние службы приёма.',
  invalid_ack: 'Нет корректного подтверждения. Проверьте адрес Inventory и ответ прокси.',
  configuration: 'Не настроено подключение агента. Проверьте конфигурацию.',
  queue: 'Ошибка локальной очереди. Проверьте свободное место и доступ к папке агента.',
  timeout: 'Сервер не ответил вовремя. Проверьте сеть и доступность Inventory.',
  http: 'Сервер отклонил отчёт. Проверьте журнал Inventory.',
  network: 'Не удалось передать отчёт. Проверьте сеть и доступность Inventory.',
};

function age(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 0) return 'Нет данных';
  if (seconds < 60) return `${seconds} с`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} мин`;
  return `${Math.floor(seconds / 3600)} ч ${Math.floor((seconds % 3600) / 60)} мин`;
}

export function useDeliveryDetails(pc, runtime) {
  const data = obj(runtime.inventory_delivery);
  const [, refreshAge] = useState(0);
  const sampledAt = data.sampled_at;
  useEffect(() => {
    if (!Number.isSafeInteger(sampledAt)) return undefined;
    const remaining = (sampledAt + 1801) * 1000 - Date.now();
    if (remaining <= 0 || remaining > 1801000) return undefined;
    const timer = setTimeout(() => refreshAge((tick) => tick + 1), remaining + 10);
    return () => clearTimeout(timer);
  }, [sampledAt]);
  const pending = Number.isSafeInteger(runtime.inventory_queue_depth) && runtime.inventory_queue_depth > 0;
  const now = Math.floor(Date.now() / 1000);
  const valid = (value, limit) => Number.isSafeInteger(value) && value > 0 && value <= limit;
  const sample = valid(data.sampled_at, now) ? dateParts(data.sampled_at) : null;
  const ack = sample && valid(data.last_ack_at, data.sampled_at) ? dateParts(data.last_ack_at) : null;
  const failed = sample && valid(data.last_failure_at, data.sampled_at) ? dateParts(data.last_failure_at) : null;
  const confirmed = data.outcome === 'ack' && Boolean(ack) && (!failed || data.last_failure_at <= data.last_ack_at);
  const outdated = !sample || pc?.status !== 'online' || now - data.sampled_at > 1800;
  const rejected = data.outcome === 'failed' || data.outcome === 'stale';
  let result = 'Нет данных';
  if (sample && data.outcome === 'stale') result = 'Сервер пропустил устаревший отчёт';
  else if (data.outcome === 'failed' && failed) result = 'Отправка не удалась';
  else if (confirmed) result = 'Сервер подтвердил приём';
  const advice = typeof data.reason === 'string' && Object.hasOwn(reasons, data.reason)
    ? reasons[data.reason] : 'Причина не указана. Проверьте журнал агента.';
  return {
    present: Object.keys(data).length > 0, confirmed, sample, ack, failed, pending, outdated, rejected, result, advice,
    oldest: pending ? age(runtime.inventory_queue_oldest_seconds) : null,
  };
}

export default function InventoryDelivery({ details }) {
  const { present, sample, ack, failed, pending, outdated, rejected, result, advice, oldest } = details;
  if (!present) return null;
  return (
    <Stack component="section" aria-label="Доставка Inventory" spacing={1} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <Typography component="h4" variant="subtitle2" fontWeight={700}>Доставка Inventory</Typography>
      {outdated && <Alert severity="info" role="note">Это последний известный снимок. Текущее состояние доставки неизвестно.</Alert>}
      <PropertyList>
        <Property label="Замер перед отправкой">{sample?.full || 'Нет данных'}</Property>
        <Property label="Предыдущая отправка">{result}</Property>
        <Property label="Последний приём">{ack?.full || 'Нет данных'}</Property>
        {pending && <Property label="Старейший отчёт в очереди">{oldest}</Property>}
      </PropertyList>
      {failed && (
        <Box sx={{ borderLeft: 3, borderColor: rejected ? 'warning.main' : 'divider', pl: 1.25 }}>
          <Typography variant="caption" color="text.secondary">Последняя ошибка · {failed.full}</Typography>
          <Typography variant="body2">{advice}</Typography>
        </Box>
      )}
      <Typography variant="caption" color="text.secondary">
        Очередь измерена до отправки этого отчёта. Подтверждение приёма не означает, что данные уже обработаны.
      </Typography>
    </Stack>
  );
}
