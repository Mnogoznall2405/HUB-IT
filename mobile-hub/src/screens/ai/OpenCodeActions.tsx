import * as Clipboard from 'expo-clipboard';
import { randomUUID } from 'expo-crypto';
import { router } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Cover } from '../../components/ui/WorkspaceVisuals';
import { NATIVE_MAIL_ENABLED } from '../../mail/nativeMailFeature';
import { pickIncomingShareMailbox, resolveIncomingShareMailboxes, stageIncomingShareMailDraft } from '../../share/incomingMailDraft';
import { getSessionGeneration } from '../../auth/tokenStore';
import { heading, type FluentTokens } from '../../theme/workspaceTokens';
import { AccountActionRow, AccountPrimaryButton, AccountSubpage } from '../account/AccountChrome';

const suggestions = [
  'Напиши ответ о проверке рабочих мест',
  'Составь план передачи техники',
  'Подготовь объявление о работах',
];

// The embedded assistant owns its input and responses. Exchange only user-selected text.
export function OpenCodeActions({ tokens, userId, mail }: { tokens: FluentTokens; userId: number; mail: boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const active = useRef(false);
  const pending = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const createDraft = async () => {
    if (pending.current || !text.trim() || !mail) return;
    const generation = getSessionGeneration();
    const current = () => active.current && generation === getSessionGeneration();
    pending.current = true;
    setBusy(true);
    setStatus('');
    try {
      const boxes = await resolveIncomingShareMailboxes(userId, false);
      if (!current()) return;
      const mailboxId = pickIncomingShareMailbox(boxes);
      if (!mailboxId) { setStatus('Нет активного почтового ящика.'); return; }
      const shareId = randomUUID();
      await stageIncomingShareMailDraft({ userId, mailboxId, shareId, body: text, subject: '', files: [] });
      if (!current()) return;
      router.push({ pathname: '/(shell)/mail/compose', params: { mode: 'new', mailboxId, shareId } });
      setOpen(false);
      setText('');
    } catch {
      if (current()) setStatus('Не удалось открыть черновик. Текст остался в поле.');
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  };
  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel="Примеры запросов и действия OpenCode"
        style={[styles.bar, { backgroundColor: tokens.panelSolid }]} onPress={() => { setStatus(''); setOpen(true); }}>
        <Text style={[heading, { fontSize: 17, color: tokens.textPrimary }]}>OpenCode</Text>
        <Text style={{ color: tokens.accentText, fontWeight: '700' }}>Быстрые действия</Text>
      </Pressable>
      {open ? <AccountSubpage visible title="OpenCode" tokens={tokens} onClose={() => { if (!pending.current) setOpen(false); }}>
        <View style={styles.cover}>
          <Cover art="frequency" height={94} />
          <Text style={[heading, { color: '#fff', fontSize: 21 }]}>Чем помочь?</Text>
        </View>
        <Text style={{ color: tokens.textSecondary }}>Скопируйте запрос и вставьте его в поле OpenCode. Перед отправкой добавьте подробности.</Text>
        {suggestions.map(prompt => (
          <AccountActionRow key={prompt} icon="content-copy" label={prompt} tokens={tokens} onPress={() => {
            void Clipboard.setStringAsync(prompt).then(() => setStatus('Запрос скопирован.'), () => setStatus('Не удалось скопировать запрос.'));
          }} />
        ))}
        {mail && NATIVE_MAIL_ENABLED ? <>
          <Text style={[heading, { color: tokens.textPrimary, fontSize: 17 }]}>Ответ в письмо</Text>
          <TextInput value={text} onChangeText={setText} editable={!busy} multiline placeholder="Вставьте скопированный ответ"
            accessibilityLabel="Текст для нового письма" placeholderTextColor={tokens.textSecondary}
            style={[styles.input, { backgroundColor: tokens.panelSolid, color: tokens.textPrimary }]} />
          <AccountPrimaryButton tokens={tokens} label="В новый черновик" disabled={!text.trim() || busy} loading={busy} onPress={() => { void createDraft(); }} />
        </> : null}
        {status ? <Text accessibilityLiveRegion="polite" style={{ color: tokens.textPrimary }}>{status}</Text> : null}
      </AccountSubpage> : null}
    </>
  );
}

const styles = StyleSheet.create({
  bar: { minHeight: 44, paddingHorizontal: 14, gap: 7, flexWrap: 'wrap', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  cover: { padding: 16, paddingTop: 96, borderRadius: 22, overflow: 'hidden', backgroundColor: '#123562' },
  input: { minHeight: 120, padding: 12, textAlignVertical: 'top', fontSize: 16, borderRadius: 15 },
});
