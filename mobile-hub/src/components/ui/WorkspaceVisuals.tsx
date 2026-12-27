import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import type { ComponentProps } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { heading, identityColor, ink, type FluentTokens } from '../../theme/workspaceTokens';

const artwork = {
  summit: require('../../../assets/summit.png'),
  skyline: require('../../../assets/skyline.png'),
  notebook: require('../../../assets/notebook.png'),
  frequency: require('../../../assets/frequency.png'),
};

export function Cover({ art = 'summit', height }: { art?: keyof typeof artwork; height?: number }) {
  return (
    <View pointerEvents="none" accessible={false} style={[styles.cover, height != null && { height, bottom: undefined }]}>
      <Image source={artwork[art]} accessible={false} resizeMode={art === 'notebook' ? 'contain' : 'cover'} style={styles.picture} />
    </View>
  );
}

export function IconBlock({ icon, color, size = 40 }: {
  icon: ComponentProps<typeof MaterialCommunityIcons>['name']; color?: string; size?: number;
}) {
  return (
    <View style={[styles.icon, { width: size, height: size, backgroundColor: color || identityColor(icon), borderRadius: size * 0.33 }]}>
      <MaterialCommunityIcons name={icon} color="#fff" size={Math.round(size * 0.55)} />
    </View>
  );
}

export function FileBadge({ name }: { name: string }) {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  const label = /^(xlsx?|csv)$/.test(ext) ? 'XLS' : /^docx?$/.test(ext) ? 'DOC' : ext === 'pdf' ? 'PDF' : '';
  if (!label) return <IconBlock icon="file-document-outline" color={ink.slate} />;
  return (
    <View style={[styles.file, { backgroundColor: label === 'XLS' ? ink.mint : label === 'PDF' ? ink.coral : ink.blue }]}>
      <View style={styles.fold} />
      <Text allowFontScaling={false} style={styles.extension}>{label}</Text>
    </View>
  );
}

export function ProgressTrack({ value, tokens, color }: { value: number; tokens: FluentTokens; color?: string }) {
  const percent = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
  return (
    <View style={[styles.track, { backgroundColor: tokens.panelInset }]}>
      <View style={{ height: 7, borderRadius: 4, width: `${percent}%`, minWidth: percent > 0 ? 2 : 0, backgroundColor: color || tokens.accentText }} />
    </View>
  );
}

const styles = StyleSheet.create({
  cover: { ...StyleSheet.absoluteFill, backgroundColor: '#123562', overflow: 'hidden' },
  picture: { width: '100%', height: '100%' },
  icon: { alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: '#ffffff26' },
  file: { width: 38, height: 46, borderRadius: 6, alignItems: 'center', justifyContent: 'flex-end', paddingBottom: 7 },
  fold: { position: 'absolute', top: 0, right: 0, width: 12, height: 12, backgroundColor: '#ffffff59', borderBottomLeftRadius: 5 },
  extension: { ...heading, color: 'white', fontSize: 12 },
  track: { borderRadius: 4, height: 7, overflow: 'hidden', marginVertical: 7 },
});
