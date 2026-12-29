import { Button, IconButton, Stack, Tooltip, Typography } from '@mui/material';
import ClearAllRounded from '@mui/icons-material/ClearAllRounded';
import StarIcon from '@mui/icons-material/Star';

// Reserve the desktop row before the first selection creates a recent contact.
const rowSize = { flexShrink: 0, height: 36, '@media (pointer: coarse)': { height: 44 } };
export default function AddressBookListModes({
  fixedRow = false,
  mode = 'all',
  favoritesCount = 0,
  recentsCount = 0,
  onChange,
  onClearRecent,
}) {
  if (favoritesCount <= 0 && recentsCount <= 0) {
    return fixedRow ? (
      <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ ...rowSize, px: 1 }}>
        <Typography variant="body2" fontWeight={650}>Все сотрудники</Typography>
        <Typography variant="caption" color="text.secondary" sx={{ '@media (pointer: coarse)': { display: 'none' } }}>
          Выбор ↑ ↓
        </Typography>
      </Stack>
    ) : null;
  }

  const segments = [
    { key: 'all', label: 'Все', testId: 'address-book-mode-all' },
    ...(favoritesCount > 0 ? [{
      key: 'favorites',
      label: `Избранные (${favoritesCount})`,
      testId: 'address-book-mode-favorites',
      icon: <StarIcon sx={{ fontSize: 15 }} />,
    }] : []),
    ...(recentsCount > 0 ? [{
      key: 'recent',
      label: `Недавние (${recentsCount})`,
      testId: 'address-book-mode-recent',
    }] : []),
  ];

  return (
    <Stack
      direction="row"
      spacing={0.5}
      useFlexGap
      flexWrap={fixedRow ? 'nowrap' : 'wrap'}
      alignItems="center"
      role="group"
      aria-label="Показать"
      sx={fixedRow ? rowSize : { flexShrink: 0 }}
      data-testid="address-book-list-modes"
    >
      {segments.map((segment) => {
        const active = mode === segment.key;
        return (
          <Button
            key={segment.key}
            size="small"
            variant={active ? 'contained' : 'outlined'}
            color={active ? 'primary' : 'inherit'}
            startIcon={segment.icon || null}
            aria-pressed={active}
            onClick={() => onChange?.(segment.key)}
            data-testid={segment.testId}
            sx={{
              minHeight: { xs: 44, sm: 36 },
              '@media (pointer: coarse)': { minHeight: 44 },
              // Density tokens shrink small buttons to 28px on desktop; the
              // mode switcher is a navigation control and keeps 36px.
              '&.MuiButton-sizeSmall': {
                minHeight: { xs: 44, sm: 36 },
                '@media (pointer: coarse)': { minHeight: 44 },
              },
              px: fixedRow ? 0.75 : 1.25,
              ...(fixedRow && { minWidth: segment.key === 'all' ? 44 : 0, flexGrow: 1,
                '& .MuiButton-startIcon': { display: 'none' } }),
              textTransform: 'none',
              fontSize: '0.8125rem',
              fontWeight: 600,
              whiteSpace: 'nowrap',
            }}
          >
            <Typography component="span" variant="inherit" noWrap>{segment.label}</Typography>
          </Button>
        );
      })}
      {mode === 'recent' && fixedRow ? (
        <Tooltip title="Очистить недавние">
          <IconButton aria-label="Очистить недавние" onClick={onClearRecent}
            data-testid="address-book-clear-recent" sx={{ ml: 'auto', p: 0.75 }}>
            <ClearAllRounded fontSize="small" />
          </IconButton>
        </Tooltip>
      ) : mode === 'recent' ? (
        <Button
          size="small"
          onClick={onClearRecent}
          sx={{
            ml: 'auto',
            minHeight: { xs: 44, sm: 32 },
            '@media (pointer: coarse)': { minHeight: 44 },
            '&.MuiButton-sizeSmall': {
              minHeight: { xs: 44, sm: 32 },
              '@media (pointer: coarse)': { minHeight: 44 },
            },
            textTransform: 'none',
            fontSize: '0.75rem',
          }}
          data-testid="address-book-clear-recent"
        >
          Очистить недавние
        </Button>
      ) : null}
    </Stack>
  );
}
