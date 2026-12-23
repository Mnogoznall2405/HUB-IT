import React, { useState } from 'react';
import { Box, Button, ButtonBase, InputAdornment, Stack, TextField, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { visuallyHidden } from '@mui/utils';
import AdminPanelSettingsOutlinedIcon from '@mui/icons-material/AdminPanelSettingsOutlined';
import DomainOutlinedIcon from '@mui/icons-material/DomainOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import ManageAccountsOutlinedIcon from '@mui/icons-material/ManageAccountsOutlined';
import PersonOutlineIcon from '@mui/icons-material/PersonOutline';
import SearchIcon from '@mui/icons-material/Search';
import WarningAmberOutlinedIcon from '@mui/icons-material/WarningAmberOutlined';
import { DetailCard } from './ComputerDrawer';

const unknown = 'Нет данных';
const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
const formatDate = (seconds) => Number.isInteger(seconds) && seconds > 0 && seconds <= 253402300799
  ? date.format(seconds * 1000) : unknown;
const answer = (value) => value === true ? 'Да' : value === false ? 'Нет' : unknown;
const numeric = (value, unit = '') => Number.isInteger(value) && value >= 0 ? `${value}${unit}` : unknown;
const accent = theme => theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.main;
const focus = { outline: '2px solid', outlineColor: accent, outlineOffset: -2 };
const active = account => account.kind === 'local' && account.enabled === true;
const missingDate = account => active(account) && !account.password_last_set;
const filters = [
  { label: 'Все', matches: () => true },
  { label: 'Активные', matches: active },
  { label: 'Отключены', matches: account => account.kind === 'local' && account.enabled === false },
  { label: 'Администраторы', matches: account => account.direct_admin === true },
  { label: 'Без даты смены', matches: missingDate },
];
const wide = '@container (min-width: 40rem)';
const narrow = '@container (max-width: 39.99rem)';
const policyFields = {
  MinPasswordLength: 'Минимальная длина',
  PasswordProperties: 'Свойства пароля',
  MinPasswordAge: 'Минимальный срок',
  MaxPasswordAge: 'Максимальный срок',
  PasswordHistoryLength: 'История паролей',
};

function Facts({ fields }) {
  return (
    <Box component="dl" sx={{
      m: 0, display: 'grid', gap: 1.5,
      gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))',
    }}>
      {fields.map(([label, value]) => (
        <Box key={label} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <Typography component="dt" variant="caption" color="text.secondary">{label}</Typography>
          <Typography component="dd" variant="body2" sx={{ m: 0, fontVariantNumeric: 'tabular-nums' }}>{value}</Typography>
        </Box>
      ))}
    </Box>
  );
}

function Disclosure({ summary, children }) {
  return (
    <Box component="details" sx={{
      minWidth: 0, borderRadius: '8px',
      '&[open]': { bgcolor: 'action.hover', '& > summary > svg': { transform: 'rotate(180deg)' } },
    }}>
      <Box component="summary" sx={{
        cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 1, p: 1.25,
        minHeight: 44, borderRadius: 'inherit', overflowWrap: 'anywhere',
        '&::-webkit-details-marker': { display: 'none' },
        '&:focus-visible': focus, '&:hover': { bgcolor: 'action.hover' },
        '@media (prefers-reduced-motion: no-preference)': { '& > svg': { transition: 'transform 140ms ease-out' } },
      }}>
        {summary}
        <ExpandMoreIcon fontSize="small" sx={{ color: 'text.secondary' }} />
      </Box>
      <Box sx={{ p: 1.5, borderTop: 1, borderColor: 'divider' }}>
        {children}
      </Box>
    </Box>
  );
}

function Policy({ policy }) {
  const changes = Array.isArray(policy.password_changes) ? policy.password_changes : [];
  const cycle = policy.laps_cycle_ok === true ? 'Успешно' : policy.laps_cycle_ok === false ? 'Ошибка' : unknown;
  return (
    <Box sx={{ borderRadius: '8px', bgcolor: 'action.hover' }}>
      <Disclosure summary={(
        <Box component="span" sx={{
          display: 'grid', flex: 1, minWidth: 0, gap: 0.5,
          gridTemplateColumns: '1fr 1fr', alignItems: 'center',
          [wide]: { gridTemplateColumns: '1.5fr repeat(4, 1fr)', gap: 1 },
        }}>
          <Stack component="span" direction="row" alignItems="center" gap={0.75} sx={{ [narrow]: { gridColumn: '1 / -1' } }}>
            <KeyOutlinedIcon fontSize="small" sx={{ color: accent }} />
            <Typography component="span" variant="subtitle2">Политика паролей</Typography>
          </Stack>
          {[
            ['Минимум', numeric(policy.min_length, ' симв.'), policy.min_length === 0],
            ['Сложность', answer(policy.complexity), policy.complexity === false],
            ['Срок', policy.max_age_days === 0 ? 'Без ограничения' : numeric(policy.max_age_days, ' дн.')],
            ['Автовход', answer(policy.auto_logon), policy.auto_logon === true],
          ].map(([label, value, warning]) => (
            <Typography component="span" key={label} variant="caption" color="text.secondary">
              {label} <Box component="strong" sx={{ color: warning ? 'warning.main' : 'text.primary', [wide]: { display: 'block', typography: 'body2', fontWeight: 700 } }}>{value}</Box>
            </Typography>
          ))}
        </Box>
      )}>
        <Typography variant="subtitle2" component="h4" sx={{ mb: 1 }}>История политики, блокировка и Windows LAPS</Typography>
        <Facts fields={[
          ['В домене Windows', answer(policy.domain_joined)],
          ['Последнее событие в журнале', formatDate(changes[0]?.at)],
          ['Минимальный срок', numeric(policy.min_age_days, ' дн.')],
          ['История паролей', numeric(policy.history_length)],
          ['Порог блокировки', policy.lockout_threshold === 0 ? 'Отключён' : numeric(policy.lockout_threshold, ' попыток')],
          ...(policy.lockout_threshold > 0 ? [
            ['Время блокировки', policy.lockout_minutes === 0 ? 'До разблокировки' : numeric(policy.lockout_minutes, ' мин.')],
            ['Сброс счётчика', numeric(policy.reset_minutes, ' мин.')],
          ] : []),
          ['Последний цикл LAPS', policy.laps_cycle_at ? `${cycle} · ${formatDate(policy.laps_cycle_at)}` : unknown],
          ['Последняя смена через LAPS', formatDate(policy.laps_rotation_at)],
        ]} />
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
          {policy.laps_log !== 'read' ? 'Журнал LAPS недоступен. ' : ''}
          Успешный цикл LAPS не подтверждает смену пароля. Автовход не означает, что пароль пустой.
        </Typography>
        <Typography variant="subtitle2" component="h5" sx={{ mt: 2 }}>Изменения правил паролей · 4739</Typography>
        {changes.length > 0 && (
          <Box component="ul" sx={{ pl: 2, my: 1 }}>
            {changes.map(({ at, fields }, index) => (
              <Typography component="li" variant="body2" key={`${at}:${index}`}>
                {formatDate(at)} — {fields.map(key => policyFields[key]).join(', ')}
              </Typography>
            ))}
          </Box>
        )}
        <Typography variant="body2" color="text.secondary">
          {policy.security_log === 'unavailable' ? 'Журнал безопасности недоступен. '
            : policy.security_log === 'limited' ? 'Проверена только часть журнала. '
              : changes.length === 0 ? 'В доступном журнале изменений не найдено. ' : ''}
          Показано до 10 последних событий. Это не обязательно дата введения политики.
        </Typography>
      </Disclosure>
    </Box>
  );
}

const columns = 'minmax(0, 1.65fr) 1fr 1.25fr 1fr';

function AccountSummary({ account }) {
  const local = account.kind === 'local';
  const disabled = local && account.enabled === false;
  const locked = local && account.locked === true;
  const optional = active(account) && account.password_required === false;
  const Icon = account.direct_admin ? AdminPanelSettingsOutlinedIcon : local ? PersonOutlineIcon : DomainOutlinedIcon;
  const role = [local ? 'Локальная' : 'Доменный профиль', account.direct_admin && 'администратор'].filter(Boolean).join(' · ');
  const status = locked ? 'Заблокирована' : disabled ? 'Отключена' : active(account) ? 'Активна' : unknown;
  return (
    <Box component="span" sx={{
      flex: 1, minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto',
      alignItems: 'center', columnGap: 1, rowGap: 0.5, typography: 'body2',
      [wide]: { gridTemplateColumns: columns, columnGap: 1.5 },
    }}>
      <Stack component="span" direction="row" alignItems="center" gap={1} sx={{ minWidth: 0 }}>
        <Box component="span" sx={theme => ({
          display: 'grid', placeItems: 'center', flexShrink: 0, width: 32, height: 32, borderRadius: '50%',
          color: account.direct_admin ? accent(theme) : 'text.secondary',
          bgcolor: account.direct_admin ? alpha(accent(theme), 0.12) : 'action.hover',
        })}>
          <Icon fontSize="small" />
        </Box>
        <Box component="span" sx={{ minWidth: 0 }}>
          <Typography component="span" display="block" variant="body2" fontWeight={700}>{account.name}</Typography>
          <Typography component="span" display="block" variant="caption" color={account.direct_admin ? accent : 'text.secondary'}>
            {role}
          </Typography>
        </Box>
      </Stack>
      <Box component="span" sx={{ justifySelf: 'end', [wide]: { justifySelf: 'start' },
        '@container (max-width: 19rem)': { gridColumn: '1 / -1', justifySelf: 'start' } }}>
        {local && (
          <Box component="span" sx={{
            display: 'inline-flex', alignItems: 'center', gap: 0.75, typography: 'caption', fontWeight: 600,
            color: locked ? 'warning.main' : active(account) ? 'success.main' : 'text.secondary',
            '&::before': { content: '""', width: 7, height: 7, borderRadius: '50%', bgcolor: 'currentColor' },
          }}>
            {status}
          </Box>
        )}
        {locked && disabled && <Typography component="span" display="block" variant="caption">Отключена</Typography>}
      </Box>
      <Box component="span" sx={{
        gridColumn: '1 / -1', display: 'flex', gap: 0.5, alignItems: 'center', flexWrap: 'wrap',
        color: optional ? 'warning.main' : 'text.secondary', typography: 'caption',
        [wide]: { gridColumn: 'auto', fontSize: '0.8125rem' },
      }}>
        {optional && <WarningAmberOutlinedIcon sx={{ fontSize: 16 }} />}
        <span>{!local ? 'Политика домена' : account.password_required === false ? 'Пароль необязателен'
          : account.password_required === true ? 'Пароль обязателен' : 'Требование неизвестно'}</span>
        {local && account.password_expires === false && (
          <Box component="span" sx={{ color: 'text.secondary', typography: 'caption', flexBasis: '100%' }}>Бессрочный</Box>
        )}
      </Box>
      <Typography component="span" variant="caption" sx={{
        gridColumn: '1 / -1', fontVariantNumeric: 'tabular-nums', position: 'relative',
        color: missingDate(account) ? 'warning.main' : 'text.secondary',
        [wide]: { gridColumn: 'auto', fontSize: '0.8125rem' },
      }}>
        {local ? (
          <>
            <Box component="span" sx={{ [wide]: { ...visuallyHidden, inset: 0 } }}>Смена пароля: </Box>
            {formatDate(account.password_last_set)}
          </>
        ) : <Box component="span" sx={{ [narrow]: { display: 'none' } }}>Не применимо</Box>}
      </Typography>
    </Box>
  );
}

function AccountRow({ account, extended }) {
  const local = account.kind === 'local';
  const lifetime = account.password_expires === false
    ? 'Бессрочный'
    : account.password_expires_at ? formatDate(account.password_expires_at)
      : account.password_expires === true ? 'Ограничен' : unknown;
  const fields = [
    ['Администратор напрямую', answer(account.direct_admin)],
    ...(local ? [
      ['Включена', answer(account.enabled)],
      ['Требование пароля', answer(account.password_required)],
      ['Непустой пароль', 'Не проверялся'],
      ['Последняя смена', formatDate(account.password_last_set)],
      ['Срок действия пароля', lifetime],
    ] : [['Политика домена', unknown]]),
    ...(extended ? [['Использование профиля', formatDate(account.profile_used_at)]] : []),
  ];
  return (
    <Box component="li" sx={{ '&:not(:first-of-type)': { borderTop: 1, borderColor: 'divider' } }}>
      <Disclosure summary={<AccountSummary account={account} />}>
        <Facts fields={fields} />
        {local && extended && (
          <>
            <Typography variant="subtitle2" component="h4" sx={{ mt: 2, mb: 1 }}>Вход и изменения</Typography>
            <Facts fields={[
              ['Создана · 4720', formatDate(account.created_at)],
              ['Последний вход', formatDate(account.last_logon_at)],
              ['Заблокирована', answer(account.locked)],
              ['Может менять пароль', answer(account.may_change_password)],
              ['Смена доступна с', formatDate(account.password_changeable_at)],
              ['Запись действует до', formatDate(account.account_expires_at)],
            ]} />
            <Typography variant="body2" sx={{ mt: 1.5 }}>
              Изменения записи · 4738: {account.account_changes?.length
                ? account.account_changes.map(formatDate).join(' · ') : unknown}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              До пяти последних событий. Изменение записи не обязательно связано с паролем.
            </Typography>
          </>
        )}
      </Disclosure>
    </Box>
  );
}

function missingAccounts(skipped, fullAt) {
  if (!fullAt) return 'Полного отчёта пока нет. Запросите его на вкладке «Агент».';
  if (skipped === 'timeout' || skipped === 'TimeoutException') {
    return 'Полный отчёт сохранён, но агент не успел собрать сведения об учётных записях за отведённое время.';
  }
  if (skipped === 'busy') return 'Агент пропустил этот раздел: предыдущий сбор ещё не завершился.';
  if (skipped) return 'Полный отчёт сохранён, но агент не смог собрать сведения об учётных записях.';
  return 'В полном отчёте нет сведений об учётных записях. Проверьте версию агента (1.4.45 или новее) и настройки проверки безопасности.';
}

export default function AccountPolicyPanel({ snapshot, skipped, fullAt }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState(filters[0]);
  const accounts = Array.isArray(snapshot?.items) ? snapshot.items : null;
  const needle = query.trim().toLowerCase();
  const visible = accounts?.filter(account => filter.matches(account) && account.name.toLowerCase().includes(needle));
  return (
    <DetailCard title="Учётные записи" icon={<ManageAccountsOutlinedIcon sx={{ color: accent }} />}
      sx={{ containerType: 'inline-size' }}
      aside={fullAt > 0 && <Typography variant="caption" color="text.secondary">Отчёт · {formatDate(fullAt)}</Typography>}>
      {!accounts && <Typography variant="body2" color="text.secondary">{missingAccounts(skipped, fullAt)}</Typography>}
      {snapshot?.partial && (
        <Stack direction="row" alignItems="center" gap={0.75} sx={{ color: 'warning.main' }}>
          <WarningAmberOutlinedIcon fontSize="small" />
          <Typography variant="body2">Часть сведений получить не удалось.</Typography>
        </Stack>
      )}
      {snapshot?.policy && <Policy policy={snapshot.policy} />}
      {accounts && !snapshot.policy && (
        <Typography variant="body2" color="text.secondary">Для истории и правил ПК нужен полный отчёт агента 1.4.46 или новее.</Typography>
      )}
      {accounts?.length === 0 && !snapshot.partial && <Typography variant="body2">Учётных записей не найдено.</Typography>}
      {accounts?.length > 0 && (
        <Stack gap={1.25}>
          <Box role="group" aria-label="Фильтры учётных записей" sx={{
            display: 'grid', gridTemplateColumns: 'repeat(6, minmax(0, 1fr))', gap: 0.5,
            [wide]: { display: 'flex', flexWrap: 'wrap' },
          }}>
            {filters.map(option => {
              const { label, matches } = option;
              const selected = filter === option;
              const count = accounts.filter(matches).length;
              return (
                <ButtonBase key={label} aria-label={`${label} ${count}`} aria-pressed={selected} onClick={() => setFilter(option)}
                  sx={theme => ({
                    borderRadius: '8px', px: 1, gap: 0.75, minHeight: 36,
                    typography: 'body2', fontWeight: 600, color: selected ? accent(theme) : 'text.secondary',
                    bgcolor: selected ? alpha(accent(theme), 0.12) : 'transparent',
                    [narrow]: {
                      minHeight: 44, px: 0, gap: 0, flexDirection: 'column-reverse', typography: 'caption', overflowWrap: 'anywhere',
                      gridColumn: 'span 2', '&:nth-of-type(n+4)': { gridColumn: 'span 3' },
                    },
                    '&:hover': { bgcolor: selected ? alpha(accent(theme), 0.18) : 'action.hover' },
                    '&.Mui-focusVisible': focus,
                  })}>
                  {label}
                  <Box component="span" sx={{
                    fontVariantNumeric: 'tabular-nums', typography: 'subtitle2', fontWeight: 700,
                    [wide]: { bgcolor: 'action.hover', px: 0.75, borderRadius: '6px' },
                    color: matches === missingDate && count ? 'warning.main' : 'text.primary',
                  }}>
                    {count}
                  </Box>
                </ButtonBase>
              );
            })}
          </Box>
          <Stack direction="row" alignItems="center" useFlexGap flexWrap="wrap" gap={1}>
            <TextField type="search" size="small" placeholder="Поиск по имени" sx={{
              flex: '1 1 10rem', minWidth: 0,
              '& .MuiOutlinedInput-root.MuiInputBase-sizeSmall': { minHeight: { xs: 44, sm: 36 } },
              '& .MuiOutlinedInput-input.MuiInputBase-inputSizeSmall': { py: 0.75, height: '1.5em' },
            }}
              inputProps={{ 'aria-label': 'Поиск по имени учётной записи' }}
              InputProps={{
                startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" sx={{ color: 'text.secondary' }} /></InputAdornment>,
              }}
              value={query} onChange={event => setQuery(event.target.value)} />
            <Typography variant="caption" role="status" color="text.secondary">
              Показано: {visible.length} из {accounts.length}
            </Typography>
          </Stack>
          <Stack direction="row" alignItems="flex-start" gap={0.75} sx={{ color: 'text.secondary' }}>
            <InfoOutlinedIcon sx={{ fontSize: 16, mt: '2px' }} />
            <Typography variant="caption">
              {filter.matches === missingDate && 'Только активные локальные записи без даты смены. '}
              Требование пароля и дата смены не показывают, задан ли непустой пароль.
            </Typography>
          </Stack>
        </Stack>
      )}
      {accounts?.length > 0 && !visible.length && (
        <Stack alignItems="center" gap={0.5} sx={{ py: 2 }}>
          <Typography variant="subtitle2">Нет совпадений</Typography>
          <Button sx={{ color: accent }} onClick={() => { setQuery(''); setFilter(filters[0]); }}>Сбросить фильтры</Button>
        </Stack>
      )}
      {visible?.length > 0 && (
        <Box>
          <Box aria-hidden="true" sx={{
            display: 'none', [wide]: { display: 'grid' }, gridTemplateColumns: columns, gap: 1.5,
            pl: 1.25, pr: '38px', py: 0.75, borderBottom: 1, borderColor: 'divider',
            typography: 'caption', color: 'text.secondary', fontWeight: 600,
          }}>
            <span>Учётная запись</span><span>Состояние</span><span>Правило Windows</span><span>Смена пароля</span>
          </Box>
          <Box component="ul" sx={{ listStyle: 'none', p: 0, m: 0 }}>
            {visible.map(account => <AccountRow key={`${account.kind}:${account.name}`} account={account} extended={!!snapshot.policy} />)}
          </Box>
        </Box>
      )}
    </DetailCard>
  );
}
