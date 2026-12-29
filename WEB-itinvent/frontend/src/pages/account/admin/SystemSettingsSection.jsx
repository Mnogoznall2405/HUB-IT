import { useState } from 'react';
import { Box, Button, Paper, Stack } from '@mui/material';
import { usePanelReveal } from '../../../components/brand/FlowMotion';

import ShieldOutlinedIcon from '@mui/icons-material/ShieldOutlined';
import AssignmentOutlinedIcon from '@mui/icons-material/AssignmentOutlined';
import SmartToyOutlinedIcon from '@mui/icons-material/SmartToyOutlined';
import TuneOutlinedIcon from '@mui/icons-material/TuneOutlined';
import KeyOutlinedIcon from '@mui/icons-material/KeyOutlined';
import { AdminLoginAllowlistSettingsCard } from './AdminLoginAllowlistSettingsCard';
import { AssistantWebSettingsCard } from './AssistantWebSettingsCard';
import EnvVariablesTab from './EnvVariablesTab';
import { PasswordVaultGroupsSettingsCard } from './PasswordVaultGroupsSettingsCard';
import { TransferActReminderSettingsCard } from './TransferActReminderSettingsCard';

const groups = [
  ['access', 'Вход', ShieldOutlinedIcon],
  ['acts', 'Акты перемещения', AssignmentOutlinedIcon],
  ['assistant', 'Ассистент', SmartToyOutlinedIcon],
  ['env', 'Переменные', TuneOutlinedIcon],
  ['vault', 'Группы паролей', KeyOutlinedIcon],
];

export default function SystemSettingsSection({
  appSettings,
  appSettingsLoading,
  savingAppSettings,
  onSaveAppSettings,
  envState,
  envLoading,
  savingEnv,
  onRefreshEnv,
  onSaveEnv,
  passwordGroups,
  passwordGroupsLoading,
  passwordGroupsSaving,
  onRefreshPasswordGroups,
  onCreatePasswordGroup,
  onUpdatePasswordGroup,
  onArchivePasswordGroup,
}) {
  const [active, setActive] = useState('access');
  const content = usePanelReveal(active);
  // Keep the five independent forms mounted when switching between them.
  const panels = {
    access: <AdminLoginAllowlistSettingsCard
        appSettings={appSettings}
        loading={appSettingsLoading}
        saving={savingAppSettings}
        onSave={onSaveAppSettings}
      />,
    acts: <TransferActReminderSettingsCard
        appSettings={appSettings}
        loading={appSettingsLoading}
        saving={savingAppSettings}
        onSave={onSaveAppSettings}
      />,
    assistant: <AssistantWebSettingsCard
        appSettings={appSettings}
        loading={appSettingsLoading}
        saving={savingAppSettings}
        onSave={onSaveAppSettings}
      />,
    env: <EnvVariablesTab
        envState={envState}
        loading={envLoading}
        saving={savingEnv}
        onRefresh={onRefreshEnv}
        onSave={onSaveEnv}
      />,
    vault: <PasswordVaultGroupsSettingsCard
        groups={passwordGroups}
        loading={passwordGroupsLoading}
        saving={passwordGroupsSaving}
        onRefresh={onRefreshPasswordGroups}
        onCreate={onCreatePasswordGroup}
        onUpdate={onUpdatePasswordGroup}
        onArchive={onArchivePasswordGroup}
      />,
  };
  return (
    <Stack spacing={1.25}>
      <Paper variant="outlined" role="group" aria-label="Системные настройки" sx={{
        display: 'flex', flexWrap: 'wrap', p: 0.5, gap: 0.5, borderRadius: '14px',
      }}>
        {groups.map(([key, label, Icon]) => (
          <Button key={key} startIcon={<Icon />} aria-pressed={key === active} aria-controls={'system-' + key}
            onClick={() => setActive(key)} variant={key === active ? 'contained' : 'text'}
            color={key === active ? 'primary' : 'inherit'}
            sx={{ flexGrow: { xs: 1, md: 0 }, minHeight: { xs: 44, sm: 36 }, borderRadius: '10px' }}>
            {label}
          </Button>
        ))}
      </Paper>
      <Box ref={content} sx={{ minWidth: 0 }}>
        {groups.map(([key, label]) => (
          <Box key={key} id={'system-' + key} role="region" aria-label={label} hidden={active !== key}>
            {panels[key]}
          </Box>
        ))}
      </Box>
    </Stack>
  );
}
