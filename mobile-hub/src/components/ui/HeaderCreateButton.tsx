import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Pressable, StyleSheet, View } from 'react-native';

export function HeaderCreateButton({
  label, onPress, backgroundColor, color, icon = 'plus', disabled = false, testID,
}: {
  label: string;
  onPress: () => void;
  backgroundColor: string;
  color: string;
  icon?: 'plus' | 'pencil-outline';
  disabled?: boolean;
  testID?: string;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.target, (pressed || disabled) && styles.dimmed]}
    >
      <View style={[styles.circle, { backgroundColor }]}>
        <MaterialCommunityIcons name={icon} size={icon === 'plus' ? 23 : 20} color={color} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  target: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  circle: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  dimmed: { opacity: 0.5 },
});
