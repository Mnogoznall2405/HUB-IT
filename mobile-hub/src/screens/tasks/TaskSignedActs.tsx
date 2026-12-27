import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { getTransferActReminder } from '../../api/databaseApi';
import { formatApiError } from '../../api/formatError';
import { getSessionGeneration } from '../../auth/tokenStore';
import { FileBadge } from '../../components/ui/WorkspaceVisuals';
import { downloadEquipmentAct } from '../../database/nativeDatabaseFiles';
import { openNativeFile } from '../../files/nativeAttachmentDownloads';
import type { FluentTokens } from '../../theme/workspaceTokens';
import { AccountSectionCard } from '../account/AccountChrome';

export type SignedAct = { docNo: number; name: string; invNo?: string };

export function TaskSignedActs({ taskId, reminderId, databaseId, recent, tokens, revision }: {
  taskId: string; reminderId: string; databaseId?: string; recent: SignedAct[]; tokens: FluentTokens; revision: number;
}) {
  const [documents, setDocuments] = useState<SignedAct[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState<number>();
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void getTransferActReminder(reminderId, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      if (data.task_id !== taskId || data.reminder_id !== reminderId || (data.db_id || '') !== (databaseId || '')) {
        throw new Error('Не удалось подтвердить привязку актов к задаче.');
      }
      const entries: SignedAct[] = [];
      for (const group of data.completed_groups) {
        const docNo = Number(group.matched_doc_no);
        if (Number.isSafeInteger(docNo) && docNo > 0) {
          entries.push({ docNo, name: `Акт ${group.matched_doc_number || docNo}.pdf`, invNo: group.inv_nos[0] });
        }
      }
      setDocuments(entries);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(formatApiError(cause, 'Не удалось загрузить подписанные акты.'));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [databaseId, reminderId, taskId, revision]);

  const open = async (act: SignedAct) => {
    if (opening) return;
    const lease = getSessionGeneration();
    setOpening(act.docNo);
    setError('');
    try {
      const file = await downloadEquipmentAct(act.docNo, { databaseId, invNo: act.invNo, fileName: `act-${act.docNo}.pdf` });
      if (active.current && getSessionGeneration() === lease) await openNativeFile(file, 'application/pdf');
    } catch (cause) {
      if (active.current) setError(formatApiError(cause, 'Не удалось открыть акт.'));
    } finally {
      if (active.current) setOpening(undefined);
    }
  };
  // A single PDF may close several groups; keep the picked filename for this session.
  const unique = new Map([...documents, ...recent].map(act => [act.docNo, act]));
  return (
    <AccountSectionCard title="Подписанные акты" tokens={tokens}>
      {loading ? <ActivityIndicator color={tokens.accentText} /> : null}
      {error ? <Text accessibilityRole="alert" style={{ color: tokens.error }}>{error}</Text> : null}
      {Array.from(unique.values()).map(act => (
        <Pressable key={act.docNo} accessibilityRole="button" disabled={!!opening} onPress={() => { void open(act); }}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 60 }}>
          <FileBadge name={act.name} />
          <View style={{ flex: 1 }}>
            <Text style={{ color: tokens.textPrimary, fontWeight: '700' }}>{act.name}</Text>
            <Text style={{ color: tokens.textSecondary }}>Документ № {act.docNo}</Text>
          </View>
          {opening === act.docNo ? <ActivityIndicator color={tokens.accentText} /> : null}
        </Pressable>
      ))}
    </AccountSectionCard>
  );
}
