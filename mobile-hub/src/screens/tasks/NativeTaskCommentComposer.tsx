import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Pressable, StyleSheet, TextInput, View } from 'react-native';
import { formatApiError } from '../../api/formatError';
import { addTaskComment, type TaskComment } from '../../api/taskApi';
import { createNativeFormDraftSession } from '../../drafts/nativeFormDrafts';
import type { FluentTokens } from '../../theme/fluentTokens';

type Props = {
  taskId: string;
  userId: number;
  visible: boolean;
  offlineMode: boolean;
  tokens: FluentTokens;
  onSent: (comment: TaskComment) => void;
  onError: (message: string) => void;
};

// The parent is keyed by account and task. Open storage only on the first discussion visit.
function useCommentDraft(userId: number, taskId: string, visible: boolean, onError: Props['onError']) {
  const [draft, setDraft] = useState('');
  const [ready, setReady] = useState(false);
  const session = useRef<ReturnType<typeof createNativeFormDraftSession<{ body: string }>> | null>(null);
  const revision = useRef(0);
  const pending = useRef<(() => void) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const report = useRef(onError);
  report.current = onError;
  const opened = visible || ready;

  useEffect(() => {
    if (!opened || !userId) return;
    let active = true;
    const key = bytesToHex(sha256(utf8ToBytes(taskId))).slice(0, 48);
    const current = createNativeFormDraftSession<{ body: string }>(userId, `task-comment-${key}`);
    session.current = current;
    void current.read().then(saved => {
      if (!active) return;
      setDraft(saved?.body ?? '');
      setReady(true);
    }).catch(() => {
      if (active) report.current('Не удалось прочитать черновик. Откройте обсуждение заново.');
    });
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') pending.current?.();
    });
    return () => {
      active = false;
      subscription.remove();
      pending.current?.();
    };
  }, [opened, userId, taskId]);

  useEffect(() => { if (!visible) pending.current?.(); }, [visible]);

  function save(body: string, immediate = false) {
    const current = session.current;
    if (!current) return;
    clearTimeout(timer.current);
    const version = revision.current;
    const flush = () => {
      if (pending.current !== flush) return;
      pending.current = null;
      clearTimeout(timer.current);
      const operation = body ? current.write({ body }) : current.clear({ keepOpen: true });
      void operation.catch(() => {
        if (version !== revision.current || pending.current) return;
        pending.current = flush;
        report.current('Не удалось обновить черновик на устройстве.');
      });
    };
    pending.current = flush;
    if (immediate) flush();
    else timer.current = setTimeout(flush, 350);
  }

  function change(body: string) {
    revision.current += 1;
    setDraft(body);
    save(body);
  }

  function beginSend() {
    const submitted = revision.current;
    pending.current?.();
    setDraft('');
    // Retain the unsent copy on disk until ACK. Never replay a comment automatically.
    return (success: boolean) => {
      if (submitted !== revision.current) return;
      if (success) {
        revision.current += 1;
        save('', true);
      }
      else setDraft(draft);
    };
  }

  return { draft, ready, change, beginSend };
}

export function NativeTaskCommentComposer({ taskId, userId, visible, offlineMode, tokens, onSent, onError }: Props) {
  const { draft, ready, change, beginSend } = useCommentDraft(userId, taskId, visible, onError);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);

  // Hide the input, not its draft or pending send, while another tab is open.
  if (!visible) return null;

  const body = draft.trim();
  const disabled = !ready || sending || offlineMode || !body;
  const send = async () => {
    if (disabled || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    onError('');
    const settle = beginSend();
    try {
      onSent(await addTaskComment(taskId, body));
      settle(true);
    } catch (cause) {
      settle(false);
      onError(formatApiError(cause, 'Не удалось добавить комментарий.'));
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  return (
    <View style={[styles.composer, { backgroundColor: tokens.navBg, borderTopColor: tokens.borderSoft }]}>
      <TextInput
        testID="native-task-comment-input"
        value={draft}
        onChangeText={change}
        placeholder="Комментарий"
        placeholderTextColor={tokens.textTertiary}
        accessibilityLabel="Новый комментарий"
        multiline
        editable={ready && !offlineMode}
        style={[styles.composerInput, { color: tokens.textPrimary, borderColor: tokens.border }]}
      />
      <Pressable
        testID="native-task-comment-send"
        onPress={() => { void send(); }}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel="Отправить комментарий"
        accessibilityState={{ disabled }}
        style={[styles.sendButton, { backgroundColor: tokens.primary, opacity: disabled ? 0.5 : 1 }]}
      >
        {sending ? <ActivityIndicator size="small" color="#fff" /> : (
          <MaterialCommunityIcons name="send" size={19} color="#fff" />
        )}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  composer: { borderTopWidth: 1, paddingTop: 8, paddingHorizontal: 4, flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  composerInput: { flex: 1, minHeight: 44, maxHeight: 120, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  sendButton: { width: 44, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
});
