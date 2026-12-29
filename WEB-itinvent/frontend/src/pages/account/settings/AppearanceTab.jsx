import { Box, Button, ButtonBase, FormControl, InputLabel, MenuItem, Select, Slider, Stack, Typography, useMediaQuery } from '@mui/material';
import { DashboardWave } from '../../../components/brand/HubMotion';
import { personalPanelsSx } from '../shared/personalLayout';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import LightModeOutlinedIcon from '@mui/icons-material/LightModeOutlined';
import DarkModeOutlinedIcon from '@mui/icons-material/DarkModeOutlined';
import DesktopWindowsOutlinedIcon from '@mui/icons-material/DesktopWindowsOutlined';
import SectionCard from '../shared/SectionCard';
import { MobileBottomNavSettingsCard } from './MobileBottomNavSettingsCard';

const themes = [
  ['light', 'Светлая', LightModeOutlinedIcon],
  ['dark', 'Тёмная', DarkModeOutlinedIcon],
  ['system', 'Как в Windows', DesktopWindowsOutlinedIcon],
];

export default function AppearanceTab({
  themeMode,
  setThemeMode,
  fontFamily,
  setFontFamily,
  fontScale,
  setFontScale,
  availableNavigationItems,
  mobileBottomNavItems,
  resolvedMobileNavigationItems,
  setMobileBottomNavItems,
  handleSavePreferences,
  saving,
}) {
  const systemDark = useMediaQuery('(prefers-color-scheme: dark)');
  const dark = themeMode === 'dark' || (themeMode === 'system' && systemDark);
  const percent = Math.round(fontScale * 100) + '%';

  return (
    <Stack spacing={1.25} sx={personalPanelsSx}>
      <SectionCard title="Тема и текст" contentSx={{ p: 1.25 }}
        action={(
          <Button size="small" variant="contained" startIcon={<SaveOutlinedIcon />} onClick={handleSavePreferences} disabled={saving}
            sx={{ minHeight: { xs: 40, sm: 32 } }}>
            {saving ? 'Сохранение...' : 'Сохранить внешний вид'}
          </Button>
        )}>
        <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: { xs: '1fr', lg: 'minmax(0, 3fr) minmax(300px, 2fr)' } }}>
          <Stack spacing={1.5} sx={{ minWidth: 0 }}>
            <Box role="group" aria-label="Тема" sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
              {themes.map(([mode, label, Icon]) => (
                <ButtonBase key={mode} aria-pressed={themeMode === mode} onClick={() => setThemeMode(mode)}
                  sx={{ flex: '1 1 0', minWidth: 0, flexDirection: { xs: 'column', sm: 'row' }, minHeight: 44, gap: 0.5, p: 0.5, border: '1px solid',
                    borderColor: themeMode === mode ? 'primary.main' : 'divider', borderRadius: '10px',
                    bgcolor: themeMode === mode ? 'action.selected' : 'transparent',
                    '@media (prefers-reduced-motion: no-preference)': { transition: 'border-color 180ms, background-color 180ms' },
                    '&:hover': { bgcolor: 'action.hover' }, '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
                  <Icon color={themeMode === mode ? 'primary' : 'inherit'} fontSize="small" />
                  <Typography variant="body2" sx={{ fontWeight: 700 }}>{label}</Typography>
                </ButtonBase>
              ))}
            </Box>
            <Stack direction="row" spacing={2} alignItems="center">
              <FormControl size="small" sx={{ width: '40%' }}>
                <InputLabel id="appearance-font">Шрифт</InputLabel>
                <Select labelId="appearance-font" value={fontFamily} label="Шрифт" onChange={event => setFontFamily(event.target.value)}>
                  {['Aptos', 'Segoe UI', 'Inter', 'Roboto'].map(name => <MenuItem key={name} value={name}>{name}</MenuItem>)}
                </Select>
              </FormControl>
              <Box sx={{ flex: 1, minWidth: 0, px: 1, lineHeight: 0 }}>
                <Stack direction="row" justifyContent="space-between" alignItems="center">
                  <Typography variant="caption" color="text.secondary">Масштаб</Typography>
                  <Typography variant="caption" fontWeight={800}>{percent}</Typography>
                </Stack>
                <Slider aria-label="Масштаб шрифта" min={0.9} max={1.2} step={0.05} value={fontScale}
                  getAriaValueText={value => Math.round(value * 100) + '%'}
                  onChange={(_, value) => setFontScale(Array.isArray(value) ? value[0] : value)} />
              </Box>
            </Stack>
          </Stack>
          <Box role="region" aria-label="Пример оформления" sx={{
            position: 'relative', overflow: 'hidden', p: 1.25,
            '& .hub-wave': { width: '54%', opacity: 0.38 },
            '& > :not(.hub-wave)': { position: 'relative' },
            borderRadius: '12px', border: '1px solid', borderColor: 'divider',
            bgcolor: dark ? '#151b24' : '#f1f6fc', color: dark ? '#eef5ff' : '#152538',
            fontFamily: '"' + fontFamily + '", sans-serif', fontSize: 14 * fontScale, minHeight: { xs: 86, lg: 102 },
            display: 'flex', flexDirection: 'column', justifyContent: 'center',
            '@media (prefers-reduced-motion: no-preference)': { transition: 'background-color 180ms, color 180ms' },
          }}>
            <DashboardWave dark={dark} />
            <Box sx={{ fontSize: 12, fontWeight: 700, color: dark ? '#77c5ff' : '#0765aa' }}>Пример оформления</Box>
            <Box sx={{ fontSize: '1.28em', fontWeight: 800, my: 0.25 }}>Мой день</Box>
            <Box>Задачи, встречи и сообщения</Box>
          </Box>
        </Box>
      </SectionCard>
      <MobileBottomNavSettingsCard
        availableItems={availableNavigationItems}
        selectedPaths={mobileBottomNavItems}
        resolvedItems={resolvedMobileNavigationItems}
        onChange={setMobileBottomNavItems}
        onSave={handleSavePreferences}
        saving={saving}
      />
    </Stack>
  );
}
