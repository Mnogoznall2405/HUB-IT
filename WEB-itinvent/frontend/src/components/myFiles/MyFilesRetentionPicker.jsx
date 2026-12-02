import Box from '@mui/material/Box';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';

import { myFilesRetentionOptions } from '../../api/myFiles';

/** Russian plural for "день": 1 день, 3 дня, 7 дней. */
export const formatRetentionDaysFull = (days) => {
  const n = Number(days);
  if (n === 0) return 'Навсегда';
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} день`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} дня`;
  return `${n} дней`;
};

export const formatRetentionExpiryDateTime = (days) => new Date(
  Date.now() + Number(days) * 86400000,
).toLocaleString('ru-RU', {
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

/**
 * Segmented retention picker shared by the upload dialog and the
 * extend-retention dialog. `value` is null until the user makes an explicit
 * choice — callers must keep their submit action disabled while it is null.
 */
export default function MyFilesRetentionPicker({
  value,
  onChange,
  showExpiryHint = true,
  disabledOptions = [],
  expiryHintPrefix = 'Файлы будут удалены',
  expiryHintSuffix = 'Публичные ссылки перестанут работать.',
}) {
  return (
    <Box>
      <ToggleButtonGroup
        exclusive
        size="small"
        value={value}
        onChange={(_event, next) => { if (next !== null && !disabledOptions.includes(Number(next))) onChange(Number(next)); }}
        data-testid="my-files-retention-picker"
        sx={{
          flexWrap: 'wrap',
          gap: 0.5,
          '& .MuiToggleButton-root': {
            borderRadius: '8px !important',
            px: 1.5,
            textTransform: 'none',
          },
        }}
      >
        {myFilesRetentionOptions.map((days) => (
          <ToggleButton
            key={days}
            value={days}
            disabled={disabledOptions.includes(days)}
            data-testid={`my-files-retention-option-${days}`}
            aria-label={formatRetentionDaysFull(days)}
          >
            {formatRetentionDaysFull(days)}
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
      {showExpiryHint && value !== null && Number(value) > 0 ? (
        <Typography
          variant="caption"
          data-testid="my-files-expiry-date"
          color={Number(value) === 1 ? 'error.main' : 'text.secondary'}
          sx={{ display: 'block', mt: 0.75 }}
        >
          {`${expiryHintPrefix} ${formatRetentionExpiryDateTime(value)}. ${expiryHintSuffix}`}
        </Typography>
      ) : null}
      {showExpiryHint && value !== null && Number(value) === 0 ? (
        <Typography
          variant="caption"
          color="text.secondary"
          data-testid="my-files-expiry-date"
          sx={{ display: 'block', mt: 0.75 }}
        >
          Файлы не будут удаляться автоматически и занимают место в квоте.
        </Typography>
      ) : null}
    </Box>
  );
}
