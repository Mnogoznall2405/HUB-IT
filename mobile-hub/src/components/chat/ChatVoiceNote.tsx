import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer, type AudioStatus } from 'expo-audio';
import type { ChatAttachment } from '../../api/types';
import {
  buildVoiceWaveform,
  formatVoiceDuration,
  isAudioChatAttachment,
  voicePlaybackProgress,
} from '../../chat/chatVoice';
import { downloadChatAttachment } from '../../files/nativeAttachmentDownloads';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ChatVoiceWaveform } from './ChatVoiceWaveform';

type ActiveVoice = {
  stop: () => void;
};

let activeVoice: ActiveVoice | null = null;

export function ChatVoiceNote(props: {
  attachment: ChatAttachment;
  isOwn: boolean;
  offline?: boolean;
  width?: number;
}) {
  return <VoicePlayback key={String(props.attachment.id || props.attachment.file_name || 'voice')} {...props} />;
}

function VoicePlayback({
  attachment,
  isOwn,
  offline = false,
  width = 220,
}: {
  attachment: ChatAttachment;
  isOwn: boolean;
  offline?: boolean;
  width?: number;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [failure, setFailure] = useState('');
  const failed = Boolean(failure);
  const playerRef = useRef<AudioPlayer | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const lifeRef = useRef(0);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const owner = useRef<ActiveVoice>({ stop: () => undefined }).current;
  const duration = Number(attachment.duration_seconds || playerRef.current?.duration || 0);
  const effectiveDuration = duration > 0 ? duration : 0;
  const progress = voicePlaybackProgress(elapsed, effectiveDuration);
  const label = formatVoiceDuration(playing || elapsed > 0 ? elapsed : duration);
  const waveform = useMemo(
    () => buildVoiceWaveform(String(attachment.id || attachment.file_name || 'voice')),
    [attachment.file_name, attachment.id],
  );

  const releasePlayer = () => {
    const player = playerRef.current;
    if (!player) return;
    playerRef.current = null;
    try { player.pause(); } catch { /* player may already be released */ }
    try { player.remove(); } catch { /* player may already be released */ }
  };

  const stopPlayback = () => {
    const player = playerRef.current;
    if (player) {
      try { player.pause(); } catch { /* ignore released players */ }
      try {
        void Promise.resolve(player.seekTo(0)).catch(() => undefined);
      } catch { /* released */ }
    }
    setPlaying(false);
    setElapsed(0);
    pendingSeekRef.current = null;
    if (activeVoice === owner) activeVoice = null;
  };

  owner.stop = () => {
    lifeRef.current += 1;
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
    releasePlayer();
    stopPlayback();
    setBusy(false);
  };

  useEffect(() => () => {
    lifeRef.current += 1;
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
    if (activeVoice === owner) activeVoice = null;
    releasePlayer();
    pendingSeekRef.current = null;
  }, [owner]);

  useFocusEffect(useCallback(() => () => owner.stop(), [owner]));

  // A download still in flight when the network drops can never succeed —
  // cancel it, but leave an already playing cached file untouched.
  useLayoutEffect(() => {
    if (offline && downloadAbortRef.current) {
      owner.stop();
      setFailure('Нет подключения. Повторите попытку.');
    }
  }, [offline, owner]);

  const pausePlayback = () => {
    try { playerRef.current?.pause(); } catch { /* ignore released players */ }
    setPlaying(false);
    if (activeVoice === owner) activeVoice = null;
  };

  const seekToRatio = async (ratio: number) => {
    const total = effectiveDuration || Number(playerRef.current?.duration || 0);
    if (total <= 0) return;
    const next = Math.min(total, Math.max(0, ratio * total));
    setElapsed(next);
    const player = playerRef.current;
    if (player) {
      try {
        await player.seekTo(next);
      } catch {
        if (playerRef.current !== player) return;
      }
      return;
    }
    pendingSeekRef.current = next;
  };

  const togglePlayback = async () => {
    if (playing) {
      pausePlayback();
      return;
    }
    if (busy || (activeVoice === owner && !playing)) return;
    if (activeVoice && activeVoice !== owner) activeVoice.stop();
    activeVoice = owner;
    const life = lifeRef.current;
    const stale = () => lifeRef.current !== life;
    setBusy(true);
    setFailure('');
    try {
      if (!playerRef.current) {
        const controller = new AbortController();
        downloadAbortRef.current = controller;
        const file = await downloadChatAttachment(attachment, { signal: controller.signal, cacheOnly: offline });
        if (downloadAbortRef.current === controller) downloadAbortRef.current = null;
        if (stale()) return;
        await setAudioModeAsync({
          allowsRecording: false,
          playsInSilentMode: true,
        });
        if (stale()) return;
        const player = createAudioPlayer({ uri: file.uri });
        playerRef.current = player;
        player.addListener('playbackStatusUpdate', (status: AudioStatus) => {
          if (lifeRef.current !== life || playerRef.current !== player || activeVoice !== owner) return;
          setElapsed(Math.max(0, Number(status.currentTime || 0)));
          if (status.didJustFinish) stopPlayback();
        });
        if (pendingSeekRef.current != null) {
          try {
            await player.seekTo(pendingSeekRef.current);
          } catch {
            if (playerRef.current !== player) return;
          }
          pendingSeekRef.current = null;
          if (stale()) return;
        }
      }
      if (stale()) return;
      playerRef.current?.play();
      setPlaying(true);
    } catch (cause) {
      if (!stale()) {
        downloadAbortRef.current = null;
        releasePlayer();
        stopPlayback();
        setFailure(
          (cause as { code?: string } | null)?.code === 'CHAT_CACHE_MISS'
            ? 'Не сохранено на устройстве'
            : 'Не удалось воспроизвести',
        );
      }
    } finally {
      if (!stale()) setBusy(false);
    }
  };

  if (!isAudioChatAttachment(attachment)) return null;

  const filledColor = isOwn ? chatTokens.bubbleOwnText : chatTokens.accentText;
  const emptyColor = isOwn ? 'rgba(17,27,33,0.24)' : chatTokens.borderSoft;
  const iconColor = isOwn ? chatTokens.bubbleOwnBg : chatTokens.scheme === 'dark' ? chatTokens.panelBg : '#fff';

  return (
    <View style={[styles.wrap, { width }]}>
      <Pressable
        onPress={(event) => {
          event.stopPropagation();
          void togglePlayback();
        }}
        style={({ pressed }) => [
          styles.button,
          { backgroundColor: filledColor },
          pressed && styles.pressed,
        ]}
        accessibilityRole="button"
        accessibilityLabel={failed
          ? 'Повторить воспроизведение'
          : playing
            ? `Пауза голосового сообщения ${label}`
            : `Воспроизвести голосовое сообщение ${label}`}
        disabled={busy}
        accessibilityState={{ busy, disabled: busy }}
      >
        {busy ? (
          <ActivityIndicator color={iconColor} />
        ) : (
          <MaterialCommunityIcons name={failed ? 'refresh' : playing ? 'pause' : 'play'} size={22} color={iconColor} />
        )}
      </Pressable>
      <View style={styles.meta}>
        <ChatVoiceWaveform
          bars={waveform}
          progress={progress}
          filledColor={filledColor}
          emptyColor={emptyColor}
          currentTime={elapsed}
          duration={effectiveDuration}
          onSeek={(ratio) => void seekToRatio(ratio)}
        />
        <Text style={[styles.duration, isOwn ? styles.durationOwn : styles.durationOther]}>
          {(playing || elapsed > 0) && effectiveDuration > 0 ? `${label} / ${formatVoiceDuration(effectiveDuration)}` : label}
        </Text>
        {failed ? (
          <Text accessibilityLiveRegion="polite" style={[styles.failure, isOwn ? styles.durationOwn : styles.durationOther]}>
            {failure}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  wrap: { maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 },
  button: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: { transform: [{ scale: 0.96 }], opacity: 0.88 },
  meta: { flex: 1, minWidth: 0 },
  duration: { marginTop: 2, fontSize: 12, fontWeight: '700', fontVariant: ['tabular-nums'] },
  durationOwn: { color: chatTokens.bubbleOwnMetaText },
  durationOther: { color: chatTokens.textSecondary },
  failure: { marginTop: 1, fontSize: 12, lineHeight: 16 },
});
