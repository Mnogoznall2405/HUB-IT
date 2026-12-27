import { useContext, type ReactNode } from 'react';
import { KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaInsetsContext, initialWindowMetrics } from 'react-native-safe-area-context';
import { chatKeyboardAvoidingProps } from '../../chat/chatKeyboard';
import type { FluentTokens } from '../../theme/workspaceTokens';
import { NativeSheetHeader } from './NativeFilterControls';
import { NativeModal } from './NativeModal';

export function NativeActionSheet({ title, tokens, busy, onClose, children }: {
  title: string;
  tokens: FluentTokens;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const insets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  return (
    <NativeModal visible transparent animationType="slide" onRequestClose={() => { if (!busy) onClose(); }}>
      <KeyboardAvoidingView style={styles.backdrop} {...chatKeyboardAvoidingProps()}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} disabled={busy} onPress={onClose} />
        <View accessibilityViewIsModal style={[styles.sheet, {
          backgroundColor: tokens.panelSolid,
          paddingBottom: (insets?.bottom || 0) + 12,
          paddingHorizontal: Math.max(insets?.left || 0, insets?.right || 0),
        }]}>
          <View style={[styles.handle, { backgroundColor: tokens.borderStrong }]} />
          <NativeSheetHeader title={title} tokens={tokens} onClose={onClose} closeDisabled={busy} />
          <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
            {children}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </NativeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(7, 18, 33, 0.48)', justifyContent: 'flex-end' },
  sheet: { width: '100%', maxWidth: 640, alignSelf: 'center', maxHeight: '92%', borderTopLeftRadius: 24, borderTopRightRadius: 24 },
  handle: { width: 38, height: 4, borderRadius: 2, marginTop: 9, alignSelf: 'center' },
  body: { paddingHorizontal: 16, gap: 10, paddingBottom: 8 },
});
