import { Link as RouterLink } from 'react-router-dom';
import {
  Box,
  Link,
  Paper,
  Skeleton,
  Stack,
  Typography,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import { buildOfficeUiTokens } from '../../theme/officeUiTokens';
import AccountTreeOutlinedIcon from '@mui/icons-material/AccountTreeOutlined';
import ArrowForwardRoundedIcon from '@mui/icons-material/ArrowForwardRounded';
import { constructionDirectionPath } from './constructionShared';


function ProjectCount({ label, value, tone = 'default' }) {
  if (value == null) return null;
  return (
    <Typography
      variant="body2"
      color={tone === 'warning' && value > 0 ? 'warning.main' : 'text.secondary'}
      sx={{ fontVariantNumeric: 'tabular-nums' }}
    >
      {`${label}: ${value}`}
    </Typography>
  );
}


export function ConstructionDirectionCards({
  objectId,
  groups = [],
  directionStats = null,
  loading = false,
  statsUnavailable = false,
}) {
  const ui = buildOfficeUiTokens(useTheme());
  const statsByRef = new Map(
    (directionStats || []).map((item) => [String(item.group_ref || '').toLowerCase(), item]),
  );

  if (loading && !groups.length) {
    return (
      <Stack spacing={1.25}>
        {[0, 1].map((item) => <Skeleton key={item} variant="rounded" height={120} />)}
      </Stack>
    );
  }

  if (!groups.length) {
    return (
      <Paper variant="outlined" sx={{ p: 3, borderRadius: 3, textAlign: 'center' }}>
        <Typography variant="h6" fontWeight={850}>Проектов пока нет</Typography>
        <Typography color="text.secondary">Проекты появятся после первой заявки в 1С 3.0.</Typography>
      </Paper>
    );
  }

  return (
    <Box
      component="ul"
      aria-label="Проекты площадки"
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'repeat(2, minmax(0, 1fr))' },
        gap: 1.25,
        m: 0,
        p: 0,
        listStyle: 'none',
      }}
    >
      {groups.map((group) => {
        const title = group.group_name?.replace(/^Проект "(.+)"$/u, '$1') || group.group_ref;
        const href = constructionDirectionPath(objectId, group.group_ref);
        const stats = statsByRef.get(String(group.group_ref || '').toLowerCase());
        const active = statsUnavailable ? null : (stats?.active ?? null);
        const overdue = statsUnavailable ? null : (stats?.overdue ?? null);
        return (
          <Paper
            component="li"
            key={group.group_ref}
            variant="outlined"
            sx={{
              minWidth: 0,
              boxShadow: 'none',
              transition: 'border-color 120ms ease',
              '&:hover': { borderColor: ui.borderStrong },
              '&:focus-within': { outline: '2px solid', outlineColor: ui.brand, outlineOffset: -2 },
            }}
          >
            <Link
              component={RouterLink}
              to={href}
              underline="none"
              color="inherit"
              aria-label={`Проект ${title}`}
              sx={{
                display: 'block',
                p: 1.75,
                height: '100%',
                '&:hover': { bgcolor: ui.actionHover },
                '&, &:hover, &:focus, &:active': { textDecoration: 'none' },
                '&:focus-visible': { outline: 'none' },
              }}
            >
              <Stack direction="row" spacing={1.25} alignItems="flex-start">
                <Box
                  aria-hidden="true"
                  sx={{
                    width: 40,
                    height: 40,
                    borderRadius: '10px',
                    display: 'grid',
                    placeItems: 'center',
                    bgcolor: ui.panelBg,
                    color: ui.iconMuted,
                    flexShrink: 0,
                  }}
                >
                  <AccountTreeOutlinedIcon fontSize="small" />
                </Box>
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Typography component="h3" variant="subtitle1" fontWeight={600} sx={{ overflowWrap: 'anywhere' }}>
                    {title}
                  </Typography>
                  <Stack direction="row" useFlexGap flexWrap="wrap" columnGap={2} rowGap={0.5} sx={{ mt: 0.75 }}>
                    <ProjectCount label="Заявок" value={statsUnavailable ? null : group.request_count} />
                    <ProjectCount label="Активных" value={active} />
                    <ProjectCount label="Просрочено" value={overdue} tone="warning" />
                    {statsUnavailable ? (
                      <Typography variant="caption" color="text.secondary">Счётчики заявок временно недоступны</Typography>
                    ) : null}
                  </Stack>
                </Box>
                <ArrowForwardRoundedIcon sx={{ color: ui.iconMuted, fontSize: 18, mt: 0.5 }} />
              </Stack>
            </Link>
          </Paper>
        );
      })}
    </Box>
  );
}
