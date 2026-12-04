import { memo, useCallback, useEffect, useId, useState } from 'react';
import { Box, Tab, Tabs } from '@mui/material';
import ChatUnicodeEmojiTab from './ChatUnicodeEmojiTab';
import TelegramStickersTab from './TelegramStickersTab';
import { ChatPerfProbe } from './ChatPerfProbe';

const TELEGRAM_CHAT_FONT_FAMILY = [
  '"SF Pro Text"',
  '"SF Pro Display"',
  '"Segoe UI Variable Text"',
  '"Segoe UI"',
  'Roboto',
  'Helvetica',
  'Arial',
  'sans-serif',
].join(', ');

const PANEL_HEIGHT = 320;
const TAB_BAR_HEIGHT = 42;

// Активная вкладка переживает размонтирование панели (preview ↔ pinned ↔
// повторное открытие), как в Telegram Desktop.
const persistedPanelState = { activeTab: 0 };

/* ─── Tab panel wrapper ─── */
// Вкладка монтируется при первой активации и дальше скрывается стилем:
// переключение не платит за remount emoji-picker-react/сетки стикеров
// (~250–300 мс по замерам) и сохраняет их внутренний скролл и поиск.
function TabPanel({ value, index, panelId, children, forceMounted = false }) {
  const [wasActive, setWasActive] = useState(value === index);
  useEffect(() => {
    if (value === index && !wasActive) setWasActive(true);
  }, [index, value, wasActive]);
  if (!wasActive && !forceMounted) return null;
  return (
    <Box role="tabpanel" id={`${panelId}-${index}`} aria-labelledby={`${panelId}-tab-${index}`} sx={{
      flex: 1,
      minHeight: 0,
      overflow: 'hidden',
      display: value === index ? undefined : 'none',
    }}>
      {children}
    </Box>
  );
}

/* ─── Stickers tab ─── */
const StickersTab = memo(function StickersTab({ theme, ui, onSendSticker, dense = false, currentUserId = null, visible = true }) {
  return (
    <TelegramStickersTab
      theme={theme}
      ui={ui}
      onSendSticker={onSendSticker}
      dense={dense}
      currentUserId={currentUserId}
      visible={visible}
    />
  );
});

/* ─── Main panel component ─── */
const ChatEmojiPanel = memo(function ChatEmojiPanel({
  open,
  theme,
  ui,
  onInsertEmoji,
  onSendSticker,
  onClose,
  desktopDocked = false,
  currentUserId = null,
  // Видимость keep-alive обёртки: док/поповер держат панель смонтированной
  // под display:none — скрытая вкладка стикеров не должна делать запросов.
  visible = true,
}) {
  const [activeTab, setActiveTabState] = useState(() => persistedPanelState.activeTab);
  const setActiveTab = useCallback((value) => {
    persistedPanelState.activeTab = value;
    setActiveTabState(value);
  }, []);
  const panelId = useId();

  // Прогрев скрытой вкладки в idle-время: первое переключение
  // «Эмодзи ↔ Стикеры» встречает уже смонтированную сетку. Картинки
  // стикеров при этом не грузятся — display:none не пересекается с IO.
  const [warmHiddenTabs, setWarmHiddenTabs] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    const schedule = window.requestIdleCallback || ((cb) => window.setTimeout(cb, 1500));
    const cancel = window.cancelIdleCallback || window.clearTimeout;
    const id = schedule(() => setWarmHiddenTabs(true), { timeout: 3000 });
    return () => cancel.call(window, id);
  }, [open]);

  if (!open) return null;

  const panelBg = ui.composerBg || ui.panelBg || theme.palette.background.paper;

  return (
    <ChatPerfProbe id="chat-emoji-panel">
    <Box
      data-testid="chat-emoji-panel"
      className="chat-emoji-sprite-scope"
      data-layout={desktopDocked ? 'desktop-docked' : 'compact'}
      sx={{
        width: '100%',
        height: desktopDocked ? '100%' : `min(${PANEL_HEIGHT}px, 42dvh)`,
        minHeight: 0,
        bgcolor: panelBg,
        borderTop: desktopDocked ? 'none' : `1px solid ${ui.borderSoft || theme.palette.divider}`,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      {/* Tab bar */}
      <Tabs
        value={activeTab}
        aria-label="Эмодзи и стикеры"
        onChange={(_, v) => setActiveTab(v)}
        variant="fullWidth"
        sx={{
          minHeight: TAB_BAR_HEIGHT,
          borderBottom: `1px solid ${ui.borderSoft || theme.palette.divider}`,
          '& .MuiTab-root': {
            minHeight: TAB_BAR_HEIGHT,
            textTransform: 'none',
            fontFamily: TELEGRAM_CHAT_FONT_FAMILY,
            fontSize: 13,
            fontWeight: 600,
            color: ui.textSecondary || theme.palette.text.secondary,
            py: 0,
          },
          '& .Mui-selected': {
            color: `${ui.accentText || theme.palette.primary.main} !important`,
          },
          '& .MuiTabs-indicator': {
            bgcolor: ui.accentText || theme.palette.primary.main,
            height: 2.5,
            borderRadius: 2,
            transform: 'scaleX(0.32)',
          },
        }}
      >
        <Tab id={`${panelId}-tab-0`} aria-controls={`${panelId}-0`} label="Эмодзи" />
        <Tab id={`${panelId}-tab-1`} aria-controls={`${panelId}-1`} label="Стикеры" />
      </Tabs>

      {/* Emoji tab */}
      <TabPanel value={activeTab} index={0} panelId={panelId} forceMounted={warmHiddenTabs}>
        <ChatUnicodeEmojiTab
          key={currentUserId ?? 'device'}
          theme={theme}
          ui={ui}
          currentUserId={currentUserId}
          onInsertEmoji={onInsertEmoji}
          visible={visible && activeTab === 0}
          desktopDocked={desktopDocked}
        />
      </TabPanel>

      {/* Stickers tab */}
      <TabPanel value={activeTab} index={1} panelId={panelId} forceMounted={warmHiddenTabs}>
        <StickersTab
          theme={theme}
          ui={ui}
          onSendSticker={onSendSticker}
          dense={desktopDocked}
          currentUserId={currentUserId}
          visible={visible && activeTab === 1}
        />
      </TabPanel>
    </Box>
    </ChatPerfProbe>
  );
});

export default ChatEmojiPanel;
