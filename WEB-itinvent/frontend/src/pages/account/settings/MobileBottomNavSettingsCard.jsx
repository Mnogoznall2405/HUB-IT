import { useCallback, useMemo, useState } from 'react';
import {
  Box,
  Button,
  ButtonBase,
  Chip,
  TextField,
  Stack,
  Typography,
} from '@mui/material';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import { alpha, useTheme } from '@mui/material/styles';
import { DEFAULT_MOBILE_BOTTOM_NAV_ITEMS } from '../../../contexts/PreferencesContext';
import { buildOfficeUiTokens, getOfficeSubtlePanelSx } from '../../../theme/officeUiTokens';
import { TaskCheck } from '../../../components/brand/FlowMotion';
import SectionCard from '../shared/SectionCard';

export function MobileBottomNavSettingsCard({
  availableItems,
  selectedPaths,
  resolvedItems,
  onChange,
  onSave,
  saving = false,
}) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const availablePathSet = useMemo(
    () => new Set(availableItems.map((item) => item.path)),
    [availableItems],
  );
  const visibleSelectedPaths = useMemo(
    () => selectedPaths.filter((path) => availablePathSet.has(path)).slice(0, 4),
    [availablePathSet, selectedPaths],
  );
  const selectedPathSet = useMemo(() => new Set(visibleSelectedPaths), [visibleSelectedPaths]);

  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase().replaceAll('ё', 'е');
  const matches = (item) => [item.label, item.shortLabel].some(label =>
    label?.toLowerCase().replaceAll('ё', 'е').includes(term));
  const options = term ? availableItems.filter(item => selectedPathSet.has(item.path) || matches(item)) : availableItems;

  const toggleItem = useCallback((path) => {
    if (selectedPathSet.has(path)) {
      onChange(visibleSelectedPaths.filter((selectedPath) => selectedPath !== path));
      return;
    }
    if (visibleSelectedPaths.length >= 4) return;
    onChange([...visibleSelectedPaths, path]);
  }, [onChange, selectedPathSet, visibleSelectedPaths]);

  return (
    <SectionCard
      title="Нижнее меню"
      description="На телефоне можно закрепить до четырёх разделов. Чтобы заменить пункт, снимите с него отметку."
      contentSx={{ p: 1.5 }}
    >
      <Box sx={{
        display: 'grid', gap: 1.25, alignItems: 'start',
        gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'minmax(0, 1fr) minmax(290px, 30%)' },
      }}>
        <Stack direction="row" alignItems="center" flexWrap="wrap" gap={1} sx={{ gridColumn: '1 / -1' }}>
          <TextField type="search" size="small" label="Найти раздел меню" value={query}
            onChange={event => setQuery(event.target.value)} sx={{ flex: '1 1 200px', maxWidth: { sm: 340 }, '& input': { boxSizing: 'border-box', height: { xs: 44, sm: 36 } } }} />
          <Chip
            size="small"
            color={visibleSelectedPaths.length === 4 ? 'primary' : 'default'}
            label={`Выбрано ${visibleSelectedPaths.length} из 4`}
            sx={{ fontWeight: 800, color: 'text.primary' }}
          />
          <Button
            size="small"
            sx={{ marginInlineStart: 'auto', minHeight: 36 }}
            onClick={() => { setQuery(''); onChange([...DEFAULT_MOBILE_BOTTOM_NAV_ITEMS]); }}
            disabled={DEFAULT_MOBILE_BOTTOM_NAV_ITEMS.every((path) => selectedPaths.includes(path))}
          >
            По умолчанию
          </Button>
        </Stack>

        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 145px), 1fr))',
            gap: 0.75,
          }}
        >
          {term && !availableItems.some(matches) && (
            <Typography role="status" variant="body2" color="text.secondary" sx={{ gridColumn: '1 / -1' }}>Совпадений нет</Typography>
          )}
          {options.map((item) => {
            const selected = selectedPathSet.has(item.path);
            const disabled = !selected && visibleSelectedPaths.length >= 4;
            return (
              <ButtonBase
                key={item.path}
                data-testid={`mobile-bottom-nav-option-${item.path.replace(/^\//, '')}`}
                aria-pressed={selected}
                disabled={disabled}
                onClick={() => toggleItem(item.path)}
                sx={{
                  minHeight: { xs: 44, md: 38 },
                  p: 0.75,
                  borderRadius: '10px',
                  '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: '-2px' },
                  border: '1px solid',
                  borderColor: selected ? theme.palette.primary.main : ui.borderSoft,
                  bgcolor: selected
                    ? alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.18 : 0.08)
                    : ui.panelSolid,
                  color: selected ? theme.palette.primary.main : ui.iconMuted,
                  justifyContent: 'flex-start',
                  textAlign: 'left',
                  opacity: disabled ? 0.65 : 1,
                  transition: theme.transitions.create(['border-color', 'background-color', 'opacity', 'color'], {
                    duration: theme.transitions.duration.shorter,
                  }),
                  '&:hover': {
                    bgcolor: selected
                      ? alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.22 : 0.11)
                      : ui.actionHover,
                  },
                  '@media (prefers-reduced-motion: reduce)': {
                    transition: 'none',
                  },
                }}
              >
                <Stack direction="row" spacing={0.9} alignItems="center" sx={{ minWidth: 0 }}>
                  <Box sx={{ lineHeight: 0, flexShrink: 0 }}>{item.icon}</Box>
                  <Typography variant="body2" sx={{ color: 'text.primary', fontWeight: 700, textAlign: 'start', overflowWrap: 'anywhere', lineHeight: 1.2 }}>
                    {item.shortLabel || item.label}
                  </Typography>
                </Stack>
                <Box component="span" sx={{
                  ml: 'auto', pl: 0.5, flexShrink: 0, lineHeight: 0,
                  visibility: selected ? 'visible' : 'hidden',
                  '& .hub-check': { width: 18, height: 18 },
                }}>
                  <TaskCheck checked={selected} />
                </Box>
              </ButtonBase>
            );
          })}
        </Box>

        <Box sx={getOfficeSubtlePanelSx(ui, { p: 1.25, borderRadius: '12px', bgcolor: ui.panelInset })}>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.75 }}>
            Предпросмотр
          </Typography>
          <Stack
            direction="row"
            alignItems="stretch"
            sx={{
              minHeight: 62,
              borderRadius: '16px',
              overflow: 'hidden',
              bgcolor: alpha(ui.navBg, theme.palette.mode === 'dark' ? 0.86 : 0.9),
              boxShadow: theme.palette.mode === 'dark'
                ? '0 8px 24px rgba(0,0,0,0.24)'
                : '0 8px 22px rgba(15,23,42,0.10)',
            }}
          >
            {resolvedItems.map((item, index) => (
              <Stack
                key={item.path}
                alignItems="center"
                justifyContent="center"
                spacing={0.15}
                sx={{
                  flex: 1,
                  minWidth: 0,
                  color: index === 0 ? theme.palette.primary.main : ui.iconMuted,
                }}
              >
                <Box
                  sx={{
                    width: 40,
                    height: 28,
                    borderRadius: '14px',
                    display: 'grid',
                    placeItems: 'center',
                    bgcolor: index === 0 ? alpha(theme.palette.primary.main, 0.13) : 'transparent',
                    '& .MuiSvgIcon-root': { fontSize: 22 },
                  }}
                >
                  {item.icon}
                </Box>
                <Typography
                  sx={{
                    maxWidth: '100%',
                    px: 0.2,
                    color: index === 0 ? 'text.primary' : 'text.secondary',
                    fontSize: '0.62rem',
                    fontWeight: index === 0 ? 800 : 700,
                    lineHeight: 1.1,
                  }}
                  noWrap
                >
                  {item.shortLabel || item.label}
                </Typography>
              </Stack>
            ))}
          </Stack>
          <Stack spacing={1} sx={{ mt: 1.5 }}>
            <Typography variant="caption" color="text.secondary">
              Пункт «Меню» всегда остаётся последним.
            </Typography>
            <Button
              variant="contained"
              startIcon={<SaveOutlinedIcon />}
              onClick={onSave}
              disabled={saving || !onSave}
              sx={{ minHeight: 44, flexShrink: 0 }}
            >
              {saving ? 'Сохранение...' : 'Сохранить нижнее меню'}
            </Button>
          </Stack>
        </Box>
      </Box>
    </SectionCard>
  );
}
