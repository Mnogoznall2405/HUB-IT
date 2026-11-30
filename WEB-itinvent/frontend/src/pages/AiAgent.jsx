import { useCallback, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import ArrowBackRoundedIcon from '@mui/icons-material/ArrowBackRounded';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import SmartToyOutlinedIcon from '@mui/icons-material/SmartToyOutlined';
import { Box, Button, Chip, IconButton, Typography } from '@mui/material';

const OPENCODE_GUI_URL = '/opencode-gui/';

export default function AiAgent() {
  const [frameInstance, setFrameInstance] = useState(0);
  const reloadFrame = useCallback(() => setFrameInstance((value) => value + 1), []);

  return (
    <Box
      component="main"
      sx={{
        height: '100dvh',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        bgcolor: '#07090c',
        color: '#f4f7fb',
        overflow: 'hidden',
      }}
    >
      <Box
        component="header"
        sx={{
          minHeight: 64,
          display: 'flex',
          alignItems: 'center',
          gap: 1.5,
          px: { xs: 1, sm: 2 },
          borderBottom: '1px solid rgba(255,255,255,0.1)',
          bgcolor: '#0b1017',
          flex: '0 0 auto',
        }}
      >
        <IconButton
          component={RouterLink}
          to="/dashboard"
          aria-label="Вернуться на главную"
          sx={{ color: 'inherit' }}
        >
          <ArrowBackRoundedIcon />
        </IconButton>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, minWidth: 0, flex: 1 }}>
          <SmartToyOutlinedIcon sx={{ color: '#8be9fd', flex: '0 0 auto' }} />
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="h1" sx={{ fontSize: 17, fontWeight: 700, lineHeight: 1.3 }}>
              AI-агент OpenCode
            </Typography>
            <Typography
              variant="body2"
              sx={{
                color: 'rgba(244,247,251,0.64)',
                fontSize: 12,
                lineHeight: 1.4,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              OC2-прототип: оригинальный GUI, полностью mock backend; файлы, команды и сеть недоступны.
            </Typography>
          </Box>
        </Box>
        <Chip
          label="MOCK"
          size="small"
          sx={{
            color: '#ffe9a8',
            borderColor: 'rgba(255,233,168,0.4)',
            bgcolor: 'rgba(255,233,168,0.08)',
            display: { xs: 'none', sm: 'flex' },
          }}
          variant="outlined"
        />
        <Button
          variant="outlined"
          size="small"
          startIcon={<RefreshRoundedIcon />}
          onClick={reloadFrame}
          sx={{
            color: 'inherit',
            borderColor: 'rgba(255,255,255,0.22)',
            minWidth: { xs: 44, sm: undefined },
            '& .MuiButton-startIcon': { mr: { xs: 0, sm: 1 }, ml: { xs: 0, sm: -0.5 } },
          }}
        >
          <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>Обновить</Box>
        </Button>
      </Box>
      <Box sx={{ flex: 1, minHeight: 0, bgcolor: '#fafafa' }}>
        <iframe
          key={frameInstance}
          title="OpenCode GUI prototype (mock backend)"
          src={OPENCODE_GUI_URL}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          style={{ display: 'block', width: '100%', height: '100%', border: 0 }}
        />
      </Box>
    </Box>
  );
}
