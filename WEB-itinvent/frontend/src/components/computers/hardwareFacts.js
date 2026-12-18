import { formatBytes, formatNumber, number, obj, text } from './DiagnosticSections';

const join = (parts) => parts.filter(Boolean).join(' · ');
const percent = (raw) => {
  const n = number(raw);
  return n !== null && n <= 100 ? `${formatNumber(n)}%` : null;
};
const capacity = (raw) => number(raw) > 0 ? `${formatNumber(number(raw) / 1000, { maximumFractionDigits: 3 })} Вт·ч` : null;

export function memoryDescription(item) {
  return join([text(item.type), formatBytes(item.capacity_bytes), number(item.speed_mhz) > 0 ? `${formatNumber(item.speed_mhz)} МГц` : null,
    [text(item.manufacturer), text(item.part_number)].filter(Boolean).join(' ')]);
}

export function batteryFacts(passport) {
  return [
    ['Состояние', percent(passport.battery_health_percent)],
    ['Износ', percent(passport.battery_wear_percent)],
    ['При полном заряде', capacity(passport.battery_full_charge_capacity_mwh)],
    ['Проектная ёмкость', capacity(passport.battery_design_capacity_mwh)],
  ].filter(([, value]) => value);
}

export function hasUncorrectedErrors(disk) {
  const extra = obj(disk.extended_info);
  return [extra.read_errors_uncorrected, extra.write_errors_uncorrected]
    .map(number).some((value) => Number.isSafeInteger(value) && value > 0);
}

export function diskFacts(disk) {
  const extra = obj(disk.extended_info);
  const count = (key) => {
    const n = number(extra[key]);
    return Number.isSafeInteger(n) ? formatNumber(n) : null;
  };
  const errors = (kind) => {
    const total = count(`${kind}_errors_total`);
    const failed = count(`${kind}_errors_uncorrected`);
    return join([total && `всего ${total}`, failed && `не исправлено ${failed}`]);
  };
  const hours = count('power_on_hours');
  const cycles = count('start_stop_cycle_count');
  const wear = percent(disk.wear_out_percentage);
  const temp = number(disk.temperature);
  return [
    join([wear && `Износ: ${wear}`, temp !== null && temp <= 150 ? `Температура: ${formatNumber(temp)} °C` : null]),
    join([hours && `Наработка: ${hours} ч`, cycles && `Запуски и остановки: ${cycles}`]),
    ...[['read', 'Ошибки чтения'], ['write', 'Ошибки записи']].map(([kind, label]) => {
      const details = errors(kind);
      return details && `${label}: ${details}`;
    }),
  ].filter(Boolean);
}

export function monitorDescription(monitor) {
  const name = [text(monitor.manufacturer), text(monitor.model)].filter(Boolean).join(' ');
  const code = text(monitor.product_code);
  const resolution = /^(\d{2,5})x(\d{2,5})$/.exec(text(monitor.preferred_resolution));
  return {
    title: join([name, code && code !== text(monitor.model) ? code : null]) || 'Неизвестно',
    preferred: resolution ? `Предпочтительное разрешение: ${resolution[1]} × ${resolution[2]}` : '',
  };
}
