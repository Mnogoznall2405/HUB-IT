import { Box, Stack, Typography } from '@mui/material';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ScheduleRoundedIcon from '@mui/icons-material/ScheduleRounded';
import RemoveRoundedIcon from '@mui/icons-material/RemoveRounded';

const states = {
  pending: ['На согласовании', ScheduleRoundedIcon, 'primary.main'],
  approved: ['Согласовано', CheckRoundedIcon, 'success.main'],
  rejected: ['Отклонено', CloseRoundedIcon, 'error.main'],
  incomplete: ['Согласование не завершено', RemoveRoundedIcon, 'text.secondary'],
  none: ['Нет маршрута в 1С', RemoveRoundedIcon, 'text.secondary'],
  unavailable: ['Согласование недоступно', RemoveRoundedIcon, 'text.secondary'],
};

function Mark({ status }) {
  const [, Icon, color] = states[status] || states.incomplete;
  return <Icon aria-hidden sx={{ fontSize: 18, color, flexShrink: 0 }} />;
}

export function approvalTitle(approval) {
  const [label] = states[approval.status] || states.incomplete;
  const roles = approval.status === 'rejected'
    ? approval.steps?.filter(step => step.state === 'rejected').map(step => step.role)
    : approval.current_roles;
  return [label, ...new Set(roles || [])].join(' · ');
}

export function ApprovalSummary({ approval }) {
  if (!approval) return null;
  return (
    <Stack direction="row" spacing={0.75} alignItems="center">
      <Mark status={approval.status} />
      <Typography variant="body2" fontWeight={600} sx={{ overflowWrap: 'anywhere' }}>
        {approvalTitle(approval)}
      </Typography>
    </Stack>
  );
}

function ApprovalStep({ step, formatDate, history, department }) {
  const pending = step.state === 'pending';
  const person = step.person?.trim();
  // A list summary can stand in for a failed detail request. It omits person by design.
  const missing = pending && !history && step.person !== undefined && !person;
  const date = step.at ? formatDate(step.at, history) : pending && step.due ? `до ${formatDate(step.due)}` : '';
  const label = step.decision || (history ? 'Без решения' : pending ? 'Ждём решения' : 'Не активен');
  return (
    <Box component="li" aria-current={pending ? 'step' : undefined} sx={{
      display: 'flex', alignItems: 'flex-start', gap: 1, px: 1, py: 0.85, borderRadius: '8px',
      bgcolor: pending ? 'action.selected' : 'transparent', overflowWrap: 'anywhere',
    }}>
      {!history && <Mark status={step.state} />}
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={{ xs: 0, sm: 1 }}>
          <Typography variant="body2" fontWeight={pending ? 700 : 500}>{step.role}</Typography>
          <Typography variant="body2" fontWeight={pending ? 600 : 400} sx={{
            flexShrink: 0, color: step.state === 'rejected' ? 'error.main' : pending ? 'text.primary' : 'text.secondary',
          }}>
            {[label, date].filter(Boolean).join(' · ')}
          </Typography>
        </Stack>
        {(person || (missing && department)) && (
          <Typography component="div" variant="caption" color="text.secondary">{person || department}</Typography>
        )}
        {missing && (
          <Typography component="div" variant="caption" sx={{
            color: theme => theme.palette.mode === 'dark' ? 'warning.light' : 'text.primary',
          }}>
            Согласующий не определён в 1С
          </Typography>
        )}
        {step.comment && <Typography variant="body2" sx={{ mt: 0.4, whiteSpace: 'pre-wrap' }}>{step.comment}</Typography>}
      </Box>
    </Box>
  );
}

export function ApprovalRoute({ approval, formatDate, department }) {
  if (!approval) return null;
  const { steps = [], history = [] } = approval;
  return (
    <Box component="section" aria-label="Согласование заявки" sx={{ borderBlock: '1px solid', borderColor: 'divider', py: 1.25 }}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1} mb={steps.length ? 0.75 : 0}>
        <Typography variant="subtitle1" component="h3" fontWeight={600}>Согласование</Typography>
        {steps.length > 0 && <Typography variant="body2" color="text.secondary">Согласовано {approval.approved} из {steps.length}</Typography>}
      </Stack>
      {steps.length ? (
        <Box component="ol" sx={{ listStyle: 'none', p: 0, m: 0 }}>
          {steps.map((step, i) => <ApprovalStep key={i} step={step} department={department?.trim()} formatDate={formatDate} />)}
        </Box>
      ) : <ApprovalSummary approval={approval} />}
      {history === null && <Typography variant="caption" color="text.secondary">История временно недоступна</Typography>}
      {history?.length > 0 && (
        <Box component="details" sx={{ mt: 0.5 }}>
          <Box component="summary" sx={{
            cursor: 'pointer', typography: 'body2', fontWeight: 600, color: 'text.secondary', px: 1, py: 0.8,
            borderRadius: 1, '&:hover': { bgcolor: 'action.hover' }, '&:focus-visible': { outline: '2px solid currentColor' },
          }}>История согласования · {history.length}</Box>
          <Box component="ol" sx={{ listStyle: 'none', p: 0, m: 0, '& li + li': { borderTop: '1px solid', borderColor: 'divider' } }}>
            {history.map((step, i) => <ApprovalStep key={i} step={step} history formatDate={formatDate} />)}
          </Box>
        </Box>
      )}
    </Box>
  );
}
