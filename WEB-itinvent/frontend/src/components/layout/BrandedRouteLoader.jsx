import { useMemo } from 'react';
import { Box, Typography } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import { HubOrbit } from '../brand/HubMotion';
import { buildOfficeUiTokens } from '../../theme/officeUiTokens';

export default function BrandedRouteLoader({
  overlay = false,
  label = 'Загружаем...',
  sublabel = '',
}) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);

  return (
    <Box
      role="status"
      aria-live="polite"
      sx={{
        position: overlay ? 'absolute' : 'relative',
        inset: overlay ? 0 : 'auto',
        minHeight: overlay ? 0 : '100vh',
        display: 'grid',
        placeItems: 'center',
        px: 3,
        zIndex: overlay ? 18 : 1,
        pointerEvents: overlay ? 'none' : 'auto',
        bgcolor: overlay
          ? alpha(theme.palette.background.default, theme.palette.mode === 'dark' ? 0.72 : 0.64)
          : ui.pageBg,
        backdropFilter: overlay ? 'blur(10px)' : 'none',
      }}
    >
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 1.15,
          px: 2,
          py: 1.5,
        }}
      >
        <HubOrbit size={overlay ? 70 : 82} dark={theme.palette.mode === 'dark'} />

        <Box sx={{ textAlign: 'center' }}>
          <Typography
            sx={{
              fontSize: overlay ? '0.98rem' : '1.02rem',
              fontWeight: 800,
              letterSpacing: '-0.01em',
              color: theme.palette.text.primary,
            }}
          >
            {label}
          </Typography>
          {String(sublabel || '').trim() ? (
            <Typography
              sx={{
                mt: 0.45,
                fontSize: '0.82rem',
                color: ui.textSecondary,
              }}
            >
              {sublabel}
            </Typography>
          ) : null}
        </Box>
      </Box>
    </Box>
  );
}
