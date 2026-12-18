import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  Alert, Box, Button, FormControlLabel, LinearProgress, Paper, Stack, Switch, TextField, Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import AssignmentOutlinedIcon from '@mui/icons-material/AssignmentOutlined';
import BoltOutlinedIcon from '@mui/icons-material/BoltOutlined';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import MemoryOutlinedIcon from '@mui/icons-material/MemoryOutlined';
import ContentCopyOutlinedIcon from '@mui/icons-material/ContentCopyOutlined';
import MonitorHeartOutlinedIcon from '@mui/icons-material/MonitorHeartOutlined';
import PrintOutlinedIcon from '@mui/icons-material/PrintOutlined';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import ScheduleOutlinedIcon from '@mui/icons-material/ScheduleOutlined';
import WarningAmberOutlinedIcon from '@mui/icons-material/WarningAmberOutlined';
import { Link as RouterLink, useNavigate } from 'react-router-dom';
import { computersFleetAPI } from '../../api/computersFleet';
import InventoryTaskDialog from '../../pages/database/InventoryTaskDialog';
import { copyTextToClipboard } from '../../lib/clipboard';
import { batteryFacts, diskFacts, memoryDescription, monitorDescription } from './hardwareFacts';
import { windowsSummary } from './ComputerStability';
import InventoryDelivery, { useDeliveryDetails } from './InventoryDelivery';
import {
  DiagnosticSection, Property, PropertyList, ResourceHistory, TimeValue, dateParts,
  formatBytes, formatDurationMs, formatNumber, number, obj, rows, text as safeText,
} from './DiagnosticSections';

const text = (value, fallback = 'нет данных') => safeText(value, fallback);
const measure = (value, suffix = '') => (number(value) === null ? 'нет данных' : `${value}${suffix}`);
const stamp = (value) => {
  const n = number(value);
  return n && Number.isFinite(new Date(n * 1000).getTime()) ? new Date(n * 1000).toLocaleString('ru-RU') : 'нет данных';
};
const failure = (err, fallback) => (typeof err?.response?.data?.detail === 'string' ? err.response.data.detail : fallback);
const CHANGE_LABELS = { cpu: 'процессор', ram: 'память', memory: 'память', storage: 'накопители', monitors: 'мониторы', gpu: 'видео', network: 'сеть', system: 'конфигурация ПК' };
const PRINTER = { 1: 'другое', 2: 'неизвестно', 3: 'готов', 4: 'печать', 5: 'прогрев', 6: 'печать остановлена', 7: 'не в сети' };
const BATTERY = { 1: 'разряжается', 2: 'питание от сети', 3: 'полностью заряжена', 4: 'низкий заряд', 5: 'критический заряд', 6: 'заряжается', 7: 'заряжается, высокий заряд', 8: 'заряжается, низкий заряд', 9: 'заряжается, критический заряд', 10: 'не определено', 11: 'частично заряжена' };
const COLLECTOR_LABELS = {
  host: 'Узел', health: 'Состояние ПК', outlook: 'Outlook', security: 'Безопасность', software: 'ПО', storage: 'Накопители',
  hardware_passport: 'Паспорт ПК', network: 'Сеть', monitors: 'Мониторы', logical_disks: 'Логические диски', cpu_model: 'Процессор',
  os_info: 'ОС', updates: 'Обновления', usb_devices: 'USB', ops_health: 'Рабочее состояние', system_serial: 'Серийный номер',
  windows_stability: 'Системный журнал Windows',
  profiles: 'Профили', user_profiles: 'Профили', software_inventory: 'Программы', antivirus: 'Антивирус', bitlocker: 'BitLocker', firewall: 'Брандмауэр',
  defender: 'Microsoft Defender', tpm: 'TPM', local_admins: 'Локальные администраторы',
};
const SECURITY_STAGES = ['antivirus', 'bitlocker', 'firewall', 'defender', 'tpm', 'local_admins'];
const REASON_LABELS = { timeout: 'превышено время ожидания', busy: 'агент был занят', unavailable: 'нет данных от Windows', UnauthorizedAccessException: 'отказано в доступе' };

function collectorLabel(name) {
  return text(COLLECTOR_LABELS[name], 'Этап сбора');
}

function skippedDetails(value) {
  return Object.entries(obj(value)).map(([name, reason]) => ({
    name,
    reason: typeof reason === 'string' ? reason : text(obj(reason).reason, ''),
  })).filter((item) => item.name || item.reason);
}

function reasonLabel(value) {
  return text(REASON_LABELS[value], 'этап не завершён');
}

function statusBand(posting, waiting, refreshExpired, refreshComplete, refreshDeadline, hasPreviousData) {
  const deadline = dateParts(number(refreshDeadline) === null ? null : refreshDeadline / 1000);
  if (posting) {
    return {
      severity: 'info', icon: <ScheduleOutlinedIcon fontSize="small" />, title: 'Запрашиваем отчёт…',
      detail: hasPreviousData ? 'Показаны прежние данные.' : null,
    };
  }
  if (waiting) {
    return {
      severity: 'info', icon: <ScheduleOutlinedIcon fontSize="small" />, title: 'Ждём отчёт агента',
      detail: [
        hasPreviousData ? 'Показаны прежние данные.' : null,
        deadline ? `Ожидание до ${deadline.timeSeconds}.` : null,
      ].filter(Boolean).join(' ') || null,
    };
  }
  if (refreshExpired) {
    return {
      severity: 'warning', icon: <WarningAmberOutlinedIcon fontSize="small" />, title: 'Новый отчёт не получен вовремя',
      detail: 'Проверьте связь с ПК и повторите запрос.',
    };
  }
  if (refreshComplete) {
    return {
      severity: 'success', icon: <CheckCircleOutlineIcon fontSize="small" />, title: 'Данные обновлены агентом',
      detail: null,
    };
  }
  return null;
}

function RefreshProgress({ request, progress, complete }) {
  const match = progress?.id === request.id ? progress : {};
  const offered = dateParts(match.offered_at);
  const completed = complete ? dateParts(match.completed_at) : null;
  const finalLabel = complete ? 'Полный отчёт сохранён' : 'Сохранение полного отчёта';
  const steps = [
    ['Запрос создан', dateParts(request.requested_at), true],
    ...(!complete || offered ? [['Запрос в ответе Inventory', offered, Boolean(offered)]] : []),
    [finalLabel, completed, complete],
  ];
  return (
    <Box component="ol" aria-label="Ход запроса отчёта" sx={{ listStyle: 'none', m: 0, p: 0, display: 'grid', gap: 1,
      gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 175px), 1fr))' }}>
      {steps.map(([label, at, done], index) => {
        const active = !done && steps[index - 1]?.[2];
        const Icon = done ? CheckCircleOutlineIcon : ScheduleOutlinedIcon;
        return (
          <Stack component="li" key={label} direction="row" spacing={1} alignItems="flex-start"
            aria-current={active ? 'step' : undefined} sx={{ minWidth: 0, p: 1, borderRadius: 1, bgcolor: active ? 'action.selected' : 'action.hover' }}>
            <Icon aria-hidden="true" fontSize="small" sx={{ color: done ? 'success.main' : 'text.secondary' }} />
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="body2" fontWeight={600}>{label}</Typography>
              <Typography variant="caption" color="text.secondary">
                {done ? (at?.timeSeconds || 'Готово') : active ? 'Ожидание' : '—'}
              </Typography>
            </Box>
          </Stack>
        );
      })}
    </Box>
  );
}

function IssueAlert({ issue }) {
  const severity = ['error', 'warning', 'info', 'success'].includes(issue.severity) ? issue.severity : 'info';
  const title = text(issue.title, text(issue.code, 'Замечание'));
  return (
    <Alert severity={severity} role="note" sx={{ py: 0.4, alignItems: 'flex-start' }}>
      <Typography variant="body2" fontWeight={600} sx={{ overflowWrap: 'anywhere' }}>{title}</Typography>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
        {issue.confirmed === true ? 'Подтверждено измерениями' : 'Требуется проверка'}
      </Typography>
      {typeof issue.action === 'string' && issue.action ? (
        <Typography variant="body2" sx={{ mt: 0.3, overflowWrap: 'anywhere' }}>{issue.action}</Typography>
      ) : null}
    </Alert>
  );
}

function Freshness({ pc }) {
  const software = obj(pc?.software_inventory);
  const items = [
    ['Связь с ПК', number(pc?.last_seen_at) ?? number(pc?.timestamp)],
    ['Полный отчёт', number(pc?.last_full_snapshot_at)],
    ['Список ПО', number(software.collected_at)],
  ];
  return (
    <Box component="dl" sx={{
      m: 0,
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fit, minmax(74px, 1fr))',
      gap: 1,
      minWidth: 0,
    }}>
      {items.map(([label, value]) => (
        <Box key={label} sx={{ minWidth: 0 }}>
          <Typography component="dt" variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.15 }}>
            {label}
          </Typography>
          <Box component="dd" sx={{ m: 0 }}><TimeValue value={value} /></Box>
        </Box>
      ))}
    </Box>
  );
}

function Metric({ label, value, suffix = '', utilization = false }) {
  const n = number(value);
  if (n === null) return null;
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{label}</Typography>
      <Typography variant="body2" fontWeight={600} sx={{ fontSize: '1rem', whiteSpace: 'normal', overflowWrap: 'break-word' }}>{formatNumber(n)}{suffix}</Typography>
      {utilization ? (
        <LinearProgress
          variant="determinate"
          value={Math.max(0, Math.min(100, n))}
          aria-hidden
          sx={{ mt: 0.35, height: 3, borderRadius: 999, bgcolor: 'action.disabledBackground' }}
        />
      ) : null}
    </Box>
  );
}

function LatestResources({ pc, forecast }) {
  const health = obj(pc?.ops_health);
  const metricSpecs = [
    ['cpu', 'CPU', pc?.cpu_load_percent, '%', true],
    ['ram', 'ОЗУ', pc?.ram_used_percent, '%', true],
    ['disk', 'Свободно', health.system_drive_free_gb, ' ГиБ', false],
  ].filter(([, , value]) => number(value) !== null);
  const metrics = metricSpecs.map(([key, label, value, suffix, utilization]) => (
    <Metric key={key} label={label} value={value} suffix={suffix} utilization={utilization} />
  ));
  if (!metrics.length && number(forecast.days_left) === null) return null;
  return (
    <Box sx={{
      display: 'grid',
      gridTemplateColumns: metrics.length ? `repeat(${metrics.length}, minmax(0, 1fr))` : '1fr',
      gap: 1,
      alignItems: 'start',
      bgcolor: 'action.hover', borderRadius: '10px', px: 1.2, py: 0.8, minWidth: 0,
    }}>
      {metrics}
      {number(forecast.days_left) !== null ? (
        <Typography variant="caption" color="text.secondary" sx={{ gridColumn: '1 / -1' }}>
          Прогноз диска: {formatNumber(forecast.days_left, { maximumFractionDigits: 0 })} дн.
          {number(forecast.gb_per_day) !== null ? ` · ${formatNumber(forecast.gb_per_day)} ГиБ/день` : ''}
          {number(forecast.days_observed) !== null ? ` · дней наблюдений: ${formatNumber(forecast.days_observed, { maximumFractionDigits: 0 })}` : ''}
        </Typography>
      ) : null}
    </Box>
  );
}

function reportTypeLabel(value) {
  if (value === 'heartbeat') return 'Короткий отклик';
  if (value === 'full_snapshot') return 'Полный отчёт';
  return 'Сбор данных';
}

function ComputerAutomation({ mac, scope }) {
  const [expanded, setExpanded] = useState(false);
  const [rule, setRule] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const actionRef = useRef(null);

  useEffect(() => {
    if (!expanded) return undefined;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    computersFleetAPI.getAutomation(mac, scope, controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      setRule(obj(data));
      setEnabled(data?.enabled === true);
    }).catch((err) => {
      if (!controller.signal.aborted) setError(failure(err, 'Не удалось загрузить настройки автозадач.'));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => {
      controller.abort();
      actionRef.current?.abort();
    };
  }, [expanded, mac, scope]);

  const apply = async () => {
    actionRef.current?.abort();
    const controller = new AbortController();
    actionRef.current = controller;
    setLoading(true);
    setError('');
    try {
      const data = await computersFleetAPI.setAutomation(mac, scope, enabled, controller.signal);
      if (controller.signal.aborted) return;
      setRule(obj(data));
      setEnabled(data?.enabled === true);
    } catch (err) {
      if (!controller.signal.aborted) setError(failure(err, 'Не удалось сохранить настройки автозадач.'));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };
  const incidents = rows(rule?.incidents);
  const canReview = enabled && rule?.enabled === true && rule?.needs_review === true && rule?.available === true;
  return (
    <DiagnosticSection
      title="Автозадачи"
      icon={<BoltOutlinedIcon fontSize="small" sx={{ color: 'text.secondary' }} />}
      expanded={expanded}
      onChange={(_event, value) => setExpanded(value)}
    >
      <Typography variant="body2" color="text.secondary">
        После трёх независимых часовых измерений состояние проверяется при полном отчёте.
        Отключение останавливает будущие задачи, но не отменяет уже создаваемую задачу.
      </Typography>
      {loading ? <LinearProgress sx={{ my: 1 }} /> : null}
      {error ? <Alert severity="error">{error}</Alert> : null}
      {rule?.needs_review === true ? <Alert severity="warning">Привязка или ответственный изменились. Проверьте настройку.</Alert> : null}
      {rule && rule.available !== true ? <Alert severity="info">Нет однозначной привязки к ответственному специалисту.</Alert> : null}
      {rule ? (
        <Stack spacing={1} sx={{ mt: 1 }}>
          <FormControlLabel
            control={<Switch checked={enabled} onChange={(event) => setEnabled(event.target.checked)} disabled={loading || (!enabled && rule.available !== true)} />}
            label="Автозадачи по диску и памяти"
          />
          {enabled && rule.enabled !== true ? <Alert severity="warning">После применения задачи смогут создаваться автоматически.</Alert> : null}
          <Box>
            <Button sx={{ minHeight: 44 }} onClick={apply} disabled={loading || (enabled && rule.available !== true) || (enabled === (rule.enabled === true) && !canReview)}>
              {canReview ? 'Подтвердить привязку' : 'Применить'}
            </Button>
          </Box>
          {incidents.map((item, index) => (
            <Typography variant="body2" key={`${text(item.task_id, 'task')}-${index}`}>
              {item.code === 'disk' ? 'Диск' : item.code === 'ram' ? 'Память' : 'Инцидент'}:{' '}
              {typeof item.task_id === 'string' && item.task_id ? (
                <Button component={RouterLink} to={`/tasks?task=${encodeURIComponent(item.task_id)}`} sx={{ minHeight: 44 }}>Открыть задачу</Button>
              ) : 'нет ссылки'}
              {item.recovered_at ? ' · Показатели восстановились, проверьте возможность закрытия задачи.' : ''}
            </Typography>
          ))}
        </Stack>
      ) : null}
    </DiagnosticSection>
  );
}

const scanStates = {
  acknowledged: 'Ответ получен', unconfirmed: 'Нет подтверждения', stale: 'Данные устарели', unknown: 'Нет данных',
};

function AgentChannels({ pc, runtime, observation, delivery }) {
  const wsAt = dateParts(runtime.inventory_ws_sampled_at);
  const wsSample = wsAt && typeof runtime.inventory_ws_connected === 'boolean'
    ? `${runtime.inventory_ws_connected ? 'Подключён' : 'Не подключён'} · ${wsAt.full}` : 'Нет данных';
  const moduleAlive = obj(obj(runtime.sidecars).scan).alive;
  const rawState = typeof observation.state === 'string' ? observation.state : '';
  const ack = Object.hasOwn(scanStates, rawState) ? rawState : 'unknown';
  const pcStatus = typeof pc.status === 'string' ? pc.status : '';
  const matched = ack === 'acknowledged' && pcStatus === 'online' && moduleAlive === true
    && Boolean(text(observation.version, '')) && observation.version === runtime.agent_version;
  const mismatched = ack === 'acknowledged' && text(observation.version, '') && text(runtime.agent_version, '')
    && observation.version !== runtime.agent_version;
  const counter = (value) => {
    const n = number(value);
    return Number.isSafeInteger(n) ? formatNumber(n) : 'нет данных';
  };
  const timestamp = (value) => dateParts(value)?.full || 'Нет данных';
  const inventoryStates = { online: 'Недавний отклик', stale: 'Данные устарели', offline: 'Нет связи' };
  const channels = [
    ['Inventory', Object.hasOwn(inventoryStates, pcStatus) ? inventoryStates[pcStatus] : 'Нет данных', runtime.inventory_queue_depth, runtime.inventory_dead_letter_depth],
    ['Scan', scanStates[ack], runtime.scan_outbox_depth, runtime.scan_dead_letter_depth],
  ];
  const failedDelivery = number(runtime.scan_dead_letter_depth) > 0 || number(runtime.inventory_dead_letter_depth) > 0;
  const note = failedDelivery ? 'Ошибки доставки'
    : delivery.present && delivery.outdated ? 'Снимок устарел'
    : delivery.rejected ? 'Проверьте доставку'
    : delivery.pending ? 'Есть очередь'
    : delivery.present && !delivery.confirmed ? 'Нет подтверждения'
    : moduleAlive === false ? 'Scan остановлен'
    : mismatched ? 'Версии различаются' : matched ? 'Версии совпадают' : `Scan: ${scanStates[ack]}`;
  return (
    <DiagnosticSection title="Связь и доставка" note={note}
      icon={<MonitorHeartOutlinedIcon fontSize="small" sx={{ color: 'text.secondary' }} />}>
      <Stack spacing={1.5}>
        <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 185px), 1fr))', gap: 1 }}>
          {channels.map(([name, state, queued, failed]) => (
            <Box key={name} component="section" aria-label={name} sx={{ minWidth: 0, p: 1.25, bgcolor: 'action.hover', borderRadius: 1 }}>
              <Typography variant="subtitle2" component="h4">{name}</Typography>
              <Typography variant="body2" fontWeight={600}>{state}</Typography>
              <Typography variant="caption" component="div">В очереди: {counter(queued)}</Typography>
              <Typography variant="caption" component="div" color={number(failed) > 0 ? 'error.main' : 'text.secondary'}>{name === 'Inventory' ? 'Без повторной отправки' : 'Ошибки доставки'}: {counter(failed)}</Typography>
            </Box>
          ))}
        </Box>
        <InventoryDelivery details={delivery} />
        <PropertyList>
          <Property label="WebSocket на момент проверки">{wsSample}</Property>
          <Property label="Модуль Scan">{moduleAlive === true ? 'Запущен' : moduleAlive === false ? 'Остановлен' : 'Нет данных'}</Property>
          <Property label="Последняя проверка Scan">{timestamp(observation.at)}</Property>
          <Property label="Ответ сервера Scan">{timestamp(observation.last_ok_at)}</Property>
          <Property label="Доставка документов">{timestamp(runtime.last_scan_ingest_ok_at)}</Property>
          <Property label="Версия Scan">{text(observation.version, 'Нет данных')}</Property>
        </PropertyList>
        {mismatched ? <Alert severity="warning" role="note">Версии Inventory и Scan различаются</Alert> : null}
        <Typography variant="caption" color="text.secondary">По отчёту агента. Ответ Scan за 30 минут подтверждает связь, но не установку обновления.</Typography>
      </Stack>
    </DiagnosticSection>
  );
}

function ReportSection({ pc, runtime, slow, hasFull }) {
  const security = obj(runtime.security_ms);
  const securityRows = SECURITY_STAGES
    .filter((name) => number(security[name]) !== null)
    .map((name) => [name, security[name]]);
  const duration = formatDurationMs(runtime.collection_ms);
  const typeLabel = reportTypeLabel(hasFull ? 'full_snapshot' : pc?.report_type);
  const hasDetails = typeof pc?.report_type === 'string' || duration || slow.length || securityRows.length;
  if (!hasDetails) return null;
  return (
    <DiagnosticSection
      title="Отчёт агента"
      note={`${typeLabel}${duration ? ` · ${duration}` : ''}`}
      icon={<DescriptionOutlinedIcon fontSize="small" sx={{ color: 'text.secondary' }} />}
    >
      <Stack spacing={1.2}>
        <PropertyList>
          <Property label="Тип отчёта">{hasFull || typeof pc?.report_type === 'string' ? typeLabel : null}</Property>
          {hasFull && <Property label="Дата сбора">{stamp(runtime.at)}</Property>}
          <Property label="Длительность">{duration}</Property>
          {hasFull && pc.report_type === 'heartbeat' && number(pc.timestamp) > runtime.at && (
            <Property label="Короткий отклик">{formatDurationMs(pc.agent_runtime?.collection_ms)}</Property>
          )}
          {slow.map(([name, value]) => (
            <Property key={name} label={collectorLabel(name)}>{formatDurationMs(value)}</Property>
          ))}
        </PropertyList>
        {securityRows.length ? (
          <Box>
            <Typography variant="caption" color="text.secondary" fontWeight={700}>Этапы проверки безопасности</Typography>
            <PropertyList>
              {securityRows.map(([name, value]) => (
                <Property key={name} label={collectorLabel(name)}>{formatDurationMs(value)}</Property>
              ))}
            </PropertyList>
          </Box>
        ) : null}
      </Stack>
    </DiagnosticSection>
  );
}

function hardwareSummary(pc, issues = rows(obj(pc?.diagnostics).issues)) {
  const passport = obj(pc?.hardware_passport);
  const host = text(pc?.hostname, text(pc?.mac_address, 'ПК'));
  const facts = batteryFacts(passport);
  return [
    `Компьютер: ${host}`,
    `Инвентарный номер: ${text(pc?.inventory_inv_no)}`,
    `Филиал: ${text(pc?.branch_name)}`,
    ...(dateParts(pc?.last_full_snapshot_at) ? [`Полный отчёт: ${stamp(pc.last_full_snapshot_at)}`] : []),
    ...windowsSummary(pc),
    ...issues.map((issue) => `Проверить: ${text(issue.title, text(issue.code, 'состояние'))}`),
    ...(safeText(pc?.agent_runtime?.agent_version) ? [`Агент: ${safeText(pc.agent_runtime.agent_version)}`] : []),
    ...(safeText(pc?.cpu_model) ? [`Процессор: ${safeText(pc.cpu_model)}`] : []),
    ...(number(pc?.ram_gb) > 0 ? [`ОЗУ: ${formatNumber(pc.ram_gb)} ГиБ`] : []),
    `Слоты памяти: всего ${measure(passport.ram_slots_total)}, занято ${measure(passport.ram_slots_used)}, свободно ${measure(passport.ram_slots_free)}`,
    ...rows(passport.ram_modules).slice(0, 64).map((item, i) => `Память (${text(item.slot, `модуль ${i + 1}`)}): ${memoryDescription(item) || 'нет данных'}`),
    `Системный диск: ${measure(obj(pc?.ops_health).system_drive_free_gb, ' ГиБ свободно')}`,
    `Использование памяти: ${measure(pc?.ram_used_percent, '%')}`,
    ...rows(pc?.storage).slice(0, 64).map((disk, i) => [`Диск ${i + 1}: ${text(disk.display_name, text(disk.model))}`, text(disk.health_status, ''), ...diskFacts(disk)].filter(Boolean).join('; ')),
    ...rows(pc?.monitors).slice(0, 64).map((monitor, i) => {
      const { title, preferred } = monitorDescription(monitor);
      return [`Монитор ${i + 1}: ${title}`, preferred].filter(Boolean).join('; ');
    }),
    ...(facts.length ? [`Батарея: ${facts.map(([key, value]) => `${key}: ${value}`).join('; ')}`] : []),
  ].map((line) => line.replace(/[\r\n]+/g, ' ')).join('\n');
}

export function HardwareCopyButton({ pc }) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!status) return undefined;
    const timer = window.setTimeout(() => setStatus(''), 4000);
    return () => window.clearTimeout(timer);
  }, [status]);
  const copy = async () => {
    try {
      const copied = await copyTextToClipboard(hardwareSummary(pc));
      setStatus(copied ? 'Сводка скопирована' : 'Не удалось скопировать сводку');
    } catch {
      setStatus('Не удалось скопировать сводку');
    }
  };
  return (
    <Stack alignItems="flex-end" sx={{ minWidth: 0 }}>
      <Button type="button" size="small" startIcon={<ContentCopyOutlinedIcon />} sx={{ minHeight: 44 }} aria-label="Скопировать сводку" onClick={copy}>
        <span role="status" aria-live="polite">{status || 'Скопировать сводку'}</span>
      </Button>
    </Stack>
  );
}

export function HardwareSection({ passport: rawPassport, inline = false, fallback = null }) {
  const passport = obj(rawPassport);
  const modules = rows(passport.ram_modules).slice(0, 64);
  const graphics = rows(passport.graphics).slice(0, 64);
  const batteries = rows(passport.batteries).slice(0, 64);
  const facts = batteryFacts(passport);
  const slotRows = [
    number(passport.ram_slots_total) !== null ? `всего ${formatNumber(passport.ram_slots_total, { maximumFractionDigits: 0 })}` : null,
    number(passport.ram_slots_used) !== null ? `занято ${formatNumber(passport.ram_slots_used, { maximumFractionDigits: 0 })}` : null,
    number(passport.ram_slots_free) !== null ? `свободно ${formatNumber(passport.ram_slots_free, { maximumFractionDigits: 0 })}` : null,
  ].filter(Boolean).join(', ');
  if (!(text(passport.board, '') || text(passport.bios, '') || slotRows || modules.length || graphics.some((item) => text(item.name, '')) || batteries.length || facts.length)) return fallback;
  const slotNote = number(passport.ram_slots_used) !== null && number(passport.ram_slots_total) !== null
    ? `Слоты ОЗУ: ${passport.ram_slots_used}/${passport.ram_slots_total}` : undefined;
  const hasPassportRows = number(passport.collected_at) !== null || text(passport.board, '') || text(passport.bios, '');
  const content = (
    <Stack spacing={1.4} sx={{ minWidth: 0, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }}>
      {hasPassportRows ? (
        <Box>
          <Typography variant="caption" color="text.secondary" fontWeight={700}>Паспорт ПК</Typography>
          <PropertyList>
            <Property label="Дата сбора">{number(passport.collected_at) !== null ? stamp(passport.collected_at) : null}</Property>
            <Property label="Плата">{text(passport.board, '')}</Property>
            <Property label="BIOS">{text(passport.bios, '')}</Property>
          </PropertyList>
        </Box>
      ) : null}
      {slotRows || modules.length ? (
        <Box>
          <Typography variant="caption" color="text.secondary" fontWeight={700}>Память</Typography>
          <PropertyList>
            <Property label="Слоты">{slotRows}</Property>
            {modules.map((item, index) => (
              <Property key={`ram-${index}`} label={text(item.slot, `Модуль ${index + 1}`)}>{memoryDescription(item)}</Property>
            ))}
          </PropertyList>
        </Box>
      ) : null}
      {graphics.some((item) => text(item.name, '')) ? (
        <Box>
          <Typography variant="caption" color="text.secondary" fontWeight={700}>Видео</Typography>
          <PropertyList>
            {graphics.map((item, index) => {
              if (!text(item.name, '')) return null;
              const memory = formatBytes(item.memory_bytes);
              return <Property key={`gpu-${index}`} label={`GPU ${index + 1}`}>{`${text(item.name, '')}${memory ? ` · ${memory}` : ''}`}</Property>;
            })}
          </PropertyList>
        </Box>
      ) : null}
      {batteries.length || facts.length ? (
        <Box>
          <Typography variant="caption" color="text.secondary" fontWeight={700}>Батарея</Typography>
          <PropertyList>
            {facts.map(([label, value]) => <Property key={label} label={label}>{value}</Property>)}
            {batteries.map((item, index) => {
              const parts = [
                number(item.charge_percent) !== null ? `заряд ${formatNumber(item.charge_percent)}%` : null,
                text(BATTERY[number(item.status)], ''),
              ].filter(Boolean);
              return <Property key={`battery-${index}`} label={text(item.name, `Батарея ${index + 1}`)}>{parts.join(' · ') || 'Нет измерений'}</Property>;
            })}
          </PropertyList>
        </Box>
      ) : null}
    </Stack>
  );
  if (inline) return content;
  return (
    <DiagnosticSection title="Оборудование" icon={<MemoryOutlinedIcon fontSize="small" sx={{ color: 'text.secondary' }} />} note={slotNote}>
      {content}
    </DiagnosticSection>
  );
}

function spoolerLabel(value) {
  const state = text(value, '').toLowerCase();
  if (state === 'running') return 'Работает';
  if (state === 'stopped') return 'Остановлена';
  return state ? 'Состояние неизвестно' : '';
}

function PrintersSection({ passport, printers }) {
  const [showAll, setShowAll] = useState(false);
  const spooler = spoolerLabel(passport.spooler_state);
  const jobsMeasured = number(passport.print_jobs) !== null;
  if (!printers.length && !spooler && !jobsMeasured) return null;
  const visible = showAll ? printers : printers.slice(0, 4);
  return (
    <DiagnosticSection title="Принтеры" note={printers.length ? `${printers.length}` : undefined} icon={<PrintOutlinedIcon fontSize="small" sx={{ color: 'text.secondary' }} />}>
      <Stack spacing={1}>
        {spooler || jobsMeasured ? (
          <PropertyList>
            <Property label="Диспетчер печати">{spooler}</Property>
            <Property label="Задания">{jobsMeasured ? formatNumber(passport.print_jobs, { maximumFractionDigits: 0 }) : null}</Property>
          </PropertyList>
        ) : null}
        {printers.length ? (
          <Stack component="ul" spacing={0} sx={{ m: 0, p: 0, listStyle: 'none' }}>
            {visible.map((item, index) => {
              const name = text(item.name, 'Принтер');
              const driver = text(item.driver, '');
              const status = text(PRINTER[number(item.status)], '');
              const flags = [
                item.is_default === true ? 'по умолчанию' : null,
                item.offline === true ? 'автономный режим' : null,
                status,
              ].filter(Boolean);
              return (
                <Box component="li" key={`printer-${index}`} sx={{
                  py: 0.85,
                  borderTop: index === 0 ? 0 : '1px solid',
                  borderColor: 'divider',
                  minWidth: 0,
                }}>
                  <Typography variant="body2" fontWeight={600} sx={{ overflowWrap: 'anywhere' }}>{name}</Typography>
                  {flags.length ? <Typography variant="caption" color="text.secondary">{flags.join(' · ')}</Typography> : null}
                  {driver && driver !== name ? (
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
                      Драйвер: {driver}
                    </Typography>
                  ) : null}
                </Box>
              );
            })}
          </Stack>
        ) : null}
        {printers.length > 4 ? (
          <Box>
            <Button type="button" size="small" onClick={() => setShowAll((value) => !value)} sx={{ minHeight: { xs: 44, sm: 36 } }}>
              {showAll ? 'Свернуть список' : `Показать все (${printers.length})`}
            </Button>
          </Box>
        ) : null}
      </Stack>
    </DiagnosticSection>
  );
}

const ComputerDiagnostics = forwardRef(function ComputerDiagnostics({ pc, scope, canManage, admin, canTask, canPurchase, onRefresh, waiting, refreshExpired, refreshComplete, refreshDeadline, refreshRequest }, ref) {
  const navigate = useNavigate();
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState('');
  const [taskOpen, setTaskOpen] = useState(false);
  const [draftOpen, setDraftOpen] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const requestRef = useRef(null);
  useEffect(() => () => requestRef.current?.abort(), []);
  const diagnostics = obj(pc?.diagnostics);
  const diagnosticsPresent = Boolean(pc?.diagnostics && typeof pc.diagnostics === 'object' && !Array.isArray(pc.diagnostics));
  const issues = rows(diagnostics.issues).slice().sort((a, b) => {
    const rank = { error: 0, warning: 1, info: 2, success: 3 };
    return (rank[a.severity] ?? 2) - (rank[b.severity] ?? 2);
  });
  const passport = obj(pc?.hardware_passport);
  const runtime = obj(pc?.agent_runtime);
  const observation = obj(diagnostics.scan_observation);
  const history = rows(pc?.resource_history).slice(-192).reverse();
  const printers = rows(passport.printers).slice(0, 64);
  const forecast = obj(diagnostics.disk_forecast);
  const monitors = rows(pc?.monitors).filter((monitor) => typeof monitor.serial_number === 'string' && monitor.serial_number.trim() && !monitor.inventory_inv_no);
  const changes = rows(pc?.recent_changes).slice(0, 10);
  const delivery = useDeliveryDetails(pc, runtime);
  const full = obj(pc?.last_full_collection);
  const hasFull = Boolean(dateParts(full.at) && full.at === pc?.last_full_snapshot_at);
  const report = hasFull ? full : runtime;
  const slow = Object.entries(obj(report.collector_ms))
    .filter(([, value]) => number(value) !== null).sort((a, b) => b[1] - a[1]).slice(0, 24);
  const capable = canManage && runtime.inventory_refresh_supported === true && !pc?.is_hidden && !pc?.hidden_at;
  const host = text(pc?.hostname, text(pc?.mac_address, 'ПК'));
  const skipped = skippedDetails(report.collector_skipped);
  const pendingStage = text(report.security_pending, '');
  const collectionIncomplete = skipped.length > 0 || Boolean(pendingStage);
  const knownHealthy = diagnosticsPresent && Array.isArray(diagnostics.issues) && diagnostics.issues.length === 0
    && !collectionIncomplete && !posting && !waiting && !refreshExpired && !postError && Boolean(dateParts(pc?.last_full_snapshot_at))
    && obj(obj(runtime.sidecars).scan).alive !== false && observation.state !== 'unconfirmed'
    && observation.state !== 'stale' && pc?.status !== 'offline' && pc?.status !== 'stale'
    && !(number(runtime.scan_dead_letter_depth) > 0) && !(number(runtime.inventory_dead_letter_depth) > 0)
    && !delivery.pending && !delivery.rejected && !(delivery.present && (delivery.outdated || !delivery.confirmed))
    && !(observation.state === 'acknowledged' && text(observation.version, '') && text(runtime.agent_version, '') && observation.version !== runtime.agent_version);
  const summary = draftOpen || taskOpen ? hardwareSummary(pc, issues) : '';

  const request = async () => {
    if (!capable || posting || waiting) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setPosting(true);
    setPostError('');
    onRefresh(null);
    try {
      const result = await computersFleetAPI.requestRefresh(pc.mac_address, scope, controller.signal);
      if (controller.signal.aborted) return;
      if (typeof result?.id !== 'string' || !/^[0-9a-f]{32}$/.test(result.id)) throw new Error('invalid response');
      onRefresh({ ...result, mac: pc.mac_address, scope });
    } catch (err) {
      if (!controller.signal.aborted) setPostError(failure(err, 'Не удалось запросить отчёт. Попробуйте снова.'));
    } finally {
      if (!controller.signal.aborted) setPosting(false);
    }
  };

  useImperativeHandle(ref, () => ({ request }));

  const hasContent = issues.length > 0 || history.length > 0 || Object.keys(passport).length > 0 || slow.length > 0
    || number(runtime.collection_ms) !== null || number(forecast.days_left) !== null || diagnosticsPresent
    || changes.length > 0 || number(pc?.last_seen_at) !== null || number(pc?.timestamp) !== null || typeof pc?.report_type === 'string'
    || Object.keys(runtime).length > 0;
  if (!hasContent && !capable && !admin && !canTask && !canPurchase) return null;

  const hasPreviousData = Boolean(
    dateParts(pc?.last_seen_at) || dateParts(pc?.timestamp) || dateParts(pc?.last_full_snapshot_at)
    || dateParts(obj(pc?.software_inventory).collected_at) || history.length || Object.keys(passport).length
    || Array.isArray(diagnostics.issues) || number(pc?.cpu_load_percent) !== null || number(pc?.ram_used_percent) !== null
    || number(obj(pc?.ops_health).system_drive_free_gb) !== null,
  );
  const state = statusBand(posting, waiting, refreshExpired, refreshComplete, refreshDeadline, hasPreviousData);
  const progress = obj(diagnostics.refresh_progress);
  const offered = waiting && refreshRequest?.id && progress.id === refreshRequest.id && dateParts(progress.offered_at);
  const actionColor = (theme) => (theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark);
  const firstIssue = issues[0];
  const remainingIssues = issues.slice(1);
  const missingDiagnostics = !collectionIncomplete && !Array.isArray(diagnostics.issues);
  const hasIssueContent = Boolean(firstIssue || knownHealthy || missingDiagnostics || skipped.length || pendingStage);
  const accountHasContent = Boolean(
    text(pc?.inventory_inv_no, '') || text(pc?.inventory_model_name, '') || monitors.length || changes.length
    || text(pc?.it_object_ref, '') || canTask || canPurchase,
  );

  return (
    <Paper
      component="section"
      aria-label="Диагностика"
      variant="outlined"
      data-testid="computer-diagnostics"
      sx={{
        minWidth: 0,
        overflow: 'hidden',
        overflowWrap: 'anywhere',
        fontVariantNumeric: 'tabular-nums',
        '& .MuiButton-textPrimary:not(.Mui-disabled), & .MuiButton-outlinedPrimary:not(.Mui-disabled):not([aria-disabled="true"]):not(.diagnostics-refresh-action)': {
          color: (theme) => (theme.palette.mode === 'dark' ? theme.palette.info.light : theme.palette.primary.dark),
          borderColor: (theme) => alpha(theme.palette.mode === 'dark' ? theme.palette.info.light : theme.palette.primary.dark, 0.48),
        },
        '& .MuiButtonBase-root:focus-visible': {
          outline: '2px solid',
          outlineColor: (theme) => (theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark),
          outlineOffset: '-2px',
        },
      }}
    >
      <Stack spacing={1.5} sx={{ p: 2 }}>
        <Stack direction="row" flexWrap="wrap" useFlexGap spacing={1} alignItems="center" justifyContent="space-between">
          <Stack direction="row" spacing={1} alignItems="center" sx={{ minWidth: 0, flex: '1 1 190px' }}>
            <MonitorHeartOutlinedIcon fontSize="small" sx={{ color: (theme) => (theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark), flexShrink: 0 }} />
            <Box sx={{ minWidth: 0 }}>
              <Typography component="h3" variant="subtitle1" fontWeight={700} sx={{ lineHeight: 1.2 }}>Диагностика</Typography>
              {typeof runtime.agent_version === 'string' && runtime.agent_version ? (
                <Typography variant="caption" color="text.secondary">Агент {runtime.agent_version}</Typography>
              ) : null}
            </Box>
          </Stack>
          {capable ? (
            <Button
              type="button"
              variant="outlined"
              color="primary"
              className="diagnostics-refresh-action"
              startIcon={<RefreshRoundedIcon fontSize="small" />}
              onClick={request}
              aria-disabled={posting || waiting}
              sx={(theme) => {
                const tone = actionColor(theme);
                return {
                  minHeight: 44,
                  flexShrink: 0,
                  whiteSpace: 'nowrap',
                  '&.MuiButton-outlinedPrimary': {
                    color: tone,
                    borderColor: alpha(tone, theme.palette.mode === 'dark' ? 0.62 : 0.48),
                    backgroundColor: alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.10 : 0.04),
                  },
                  '&.MuiButton-outlinedPrimary .MuiButton-startIcon': { color: 'inherit' },
                  '&.MuiButton-outlinedPrimary:hover': {
                    borderColor: tone,
                    backgroundColor: alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.18 : 0.08),
                  },
                  '&[aria-disabled="true"]': {
                    color: theme.palette.text.secondary,
                    borderColor: theme.palette.divider,
                    backgroundColor: 'transparent',
                    cursor: 'default',
                  },
                  '&[aria-disabled="true"]:hover': {
                    color: theme.palette.text.secondary,
                    borderColor: theme.palette.divider,
                    backgroundColor: 'transparent',
                  },
                };
              }}
            >
              Запросить отчёт
            </Button>
          ) : null}
        </Stack>

        <Box
          role="status"
          aria-live="polite"
          aria-atomic="true"
          sx={{
            m: 0,
            ...(state ? {} : {
              position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', clipPath: 'inset(50%)',
            }),
          }}
        >
          {state ? (
            <Alert severity={state.severity} icon={state.icon} role="presentation" sx={{ py: 0.4 }}>
              <Typography variant="body2" fontWeight={700}>{offered ? 'Сервер передал запрос в ответе Inventory' : state.title}</Typography>
              {state.detail ? <Typography variant="caption" color="text.secondary">{state.detail}</Typography> : null}
            </Alert>
          ) : null}
        </Box>
        {refreshRequest ? <RefreshProgress request={refreshRequest} progress={progress} complete={refreshComplete} /> : null}
        {postError ? <Alert severity="error" icon={<ErrorOutlineIcon fontSize="small" />}>{postError}</Alert> : null}

        <Freshness pc={pc} />
        <LatestResources pc={pc} forecast={forecast} />

        {hasIssueContent ? (
        <Stack spacing={0.8}>
          {firstIssue ? <IssueAlert issue={firstIssue} /> : knownHealthy ? (
            <Stack direction="row" spacing={0.7} alignItems="center">
              <CheckCircleOutlineIcon color="success" fontSize="small" />
              <Typography variant="body2" fontWeight={600}>Без замечаний</Typography>
            </Stack>
          ) : missingDiagnostics ? (
            <Typography variant="body2" color="text.secondary">Нет результатов диагностики</Typography>
          ) : null}
          {remainingIssues.length ? (
            <>
              <Button
                type="button"
                size="small"
                aria-expanded={issuesOpen}
                onClick={() => setIssuesOpen((value) => !value)}
                endIcon={<ExpandMoreIcon sx={{ transform: issuesOpen ? 'rotate(180deg)' : 'none' }} />}
                sx={{ alignSelf: 'flex-start', minHeight: { xs: 44, sm: 36 }, color: 'text.secondary' }}
              >
                Все замечания ({issues.length})
              </Button>
              {issuesOpen ? remainingIssues.map((issue, index) => (
                <IssueAlert issue={issue} key={`${text(issue.code, 'issue')}-${index + 1}`} />
              )) : null}
            </>
          ) : null}
          {skipped.length || pendingStage ? (
            <Alert severity="warning" role="note" sx={{ py: 0.4 }}>
              <Typography variant="body2" fontWeight={700}>Часть данных не собрана</Typography>
              {skipped.map((item, index) => (
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }} key={`${item.name}-${index}`}>
                  {collectorLabel(item.name)}: {reasonLabel(item.reason)}
                </Typography>
              ))}
              {pendingStage ? (
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                  Ожидается этап: {collectorLabel(pendingStage)}
                </Typography>
              ) : null}
              <Typography variant="caption" component="div" sx={{ mt: 0.5 }}>
                {hasFull ? `Полный сбор: ${stamp(full.at)}. ` : ''}Повторите сбор. Если пропуск повторяется, проверьте журнал агента и доступ к данным Windows.
              </Typography>
            </Alert>
          ) : null}
        </Stack>
        ) : null}
      </Stack>

      {history.length > 0 && <ResourceHistory history={history} />}
      {Object.keys(runtime).length > 0 && <AgentChannels pc={pc} runtime={runtime} observation={observation} delivery={delivery} />}
      <ReportSection pc={pc} runtime={report} slow={slow} hasFull={hasFull} />
      <HardwareSection passport={passport} />
      <PrintersSection passport={passport} printers={printers} />
      {accountHasContent ? (
        <DiagnosticSection title="Учёт и изменения" icon={<AssignmentOutlinedIcon fontSize="small" sx={{ color: 'text.secondary' }} />} note={changes.length ? `${changes.length}` : undefined}>
          <Stack spacing={1.2}>
            <PropertyList>
              <Property label="Инвентарный №">{text(pc?.inventory_inv_no, '')}</Property>
              <Property label="Модель в учёте">{text(pc?.inventory_model_name, '')}</Property>
            </PropertyList>
            {monitors.length ? (
              <Alert severity="info" sx={{ py: 0.4 }}>
                Мониторов без совпадения: {monitors.length}. Требуется сверка; это не учётные данные.
              </Alert>
            ) : null}
            {changes.length ? (
              <Stack spacing={0.6}>
                <Typography variant="caption" color="text.secondary" fontWeight={700}>Последние изменения</Typography>
                {changes.map((change, index) => {
                  const keys = Object.keys(obj(change.diff));
                  const source = keys.length ? keys : (Array.isArray(change.change_types) ? change.change_types : []);
                  const fields = source.filter((key) => typeof key === 'string').slice(0, 8)
                    .map((key) => text(CHANGE_LABELS[key], keys.length ? '' : key)).filter(Boolean);
                  return (
                    <Typography variant="body2" key={`change-${index}`} sx={{ overflowWrap: 'anywhere' }}>
                      {stamp(change.detected_at)} · {fields.length ? fields.join(', ') : text(change.change_type, 'проверьте историю')}
                    </Typography>
                  );
                })}
              </Stack>
            ) : null}
            {typeof pc?.it_object_ref === 'string' && pc.it_object_ref ? (
              <Box>
                <Button component={RouterLink} to={`/it/objects/${encodeURIComponent(pc.it_object_ref)}`} sx={{ minHeight: 44 }}>Открыть объект ИТ</Button>
              </Box>
            ) : null}
            {canTask || canPurchase ? (
              <Stack direction="row" flexWrap="wrap" useFlexGap spacing={1}>
                {canTask ? <Button type="button" variant="outlined" sx={{ minHeight: 44 }} onClick={() => setTaskOpen(true)}>Создать задачу</Button> : null}
                {canPurchase ? <Button type="button" variant="outlined" sx={{ minHeight: 44 }} onClick={() => setDraftOpen((value) => !value)}>Подготовить заявку на МПЗ</Button> : null}
              </Stack>
            ) : null}
            {draftOpen ? (
              <Stack spacing={1}>
                <TextField label="Черновик заявки" value={summary} multiline minRows={4} fullWidth InputProps={{ readOnly: true }} />
                <Box><Button component={RouterLink} to="/it/requests" sx={{ minHeight: 44 }}>Открыть заявки на МПЗ</Button></Box>
              </Stack>
            ) : null}
          </Stack>
        </DiagnosticSection>
      ) : null}
      {admin && !pc?.is_hidden && !pc?.hidden_at ? <ComputerAutomation mac={pc.mac_address} scope={scope} /> : null}
      {canTask && taskOpen ? <InventoryTaskDialog open initialTitle={`Проверить ПК — ${host}`} dialogTitle="Задача по компьютеру" description={summary} onClose={() => setTaskOpen(false)} onOpenTasks={() => navigate('/tasks')} /> : null}
    </Paper>
  );
});

export default ComputerDiagnostics;
