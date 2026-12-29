import { useEffect, useMemo, useRef } from 'react';
import { Badge, IconButton } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import NotificationsIcon from '@mui/icons-material/Notifications';
import { buildOfficeUiTokens, getOfficeQuietActionSx } from '../../theme/officeUiTokens';
import { useMainLayoutShell } from './MainLayoutShellContext';

export function NotificationBell({ count, sx }) {
  const icon = useRef(null);
  const previous = useRef(count);

  useEffect(() => {
    const increased = count > previous.current;
    previous.current = count;
    if (!increased || !window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches) return;
    const ring = icon.current?.animate?.(
      [0, -13, 9, -5, 0].map(angle => ({ transform: 'rotate(' + angle + 'deg)' })),
      { duration: 360, easing: 'ease-out' },
    );
    return () => ring?.cancel();
  }, [count]);

  return (
    <Badge color="error" badgeContent={count}>
      <NotificationsIcon ref={icon} sx={{ transformOrigin: '50% 20%', ...sx }} />
    </Badge>
  );
}

export default function ShellNotificationsButton({ sx = {}, iconSx = {}, size = 'medium' }) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const {
    openNotifications,
    notificationsBadgeValue,
    showNotificationsButton,
  } = useMainLayoutShell();

  if (!showNotificationsButton) return null;

  const dimension = size === 'small' ? 34 : 40;

  return (
    <IconButton
      aria-label="Открыть уведомления"
      data-testid="shell-notifications-button"
      onClick={openNotifications}
      sx={{
        width: dimension,
        height: dimension,
        flexShrink: 0,
        ...getOfficeQuietActionSx(ui, theme, 'neutral', {
          borderColor: 'transparent',
          bgcolor: 'transparent',
        }),
        ...sx,
      }}
    >
      <NotificationBell count={notificationsBadgeValue} sx={{ fontSize: size === 'small' ? 20 : 22, ...iconSx }} />
    </IconButton>
  );
}
