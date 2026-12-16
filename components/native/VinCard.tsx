import { COLORS, RADIUS, SPACE } from '@garage/design-tokens/native';
import { Text, View } from 'react-native';

// Owned by the vehicles team. The phone draws it from the same tokens.
export function VinCard({ props }: { props: Record<string, unknown> }) {
  const vin = String(props.vin ?? '');
  const title = [props.year, props.make, props.model].filter(Boolean).join(' ');
  return (
    <View accessibilityLabel={`Vehicle ${title || vin}`} style={{ borderWidth: 1, borderColor: COLORS.line, borderRadius: RADIUS.sm, backgroundColor: COLORS.surface, padding: SPACE.md, gap: 4 }}>
      <Text style={{ color: COLORS.muted, fontSize: 14 }}>{title || 'Vehicle identification number'}</Text>
      <Text accessibilityLabel={`VIN ${vin.split('').join(' ')}`} style={{ alignSelf: 'flex-start', borderWidth: 2, borderColor: COLORS.ink, backgroundColor: COLORS.blush, borderRadius: RADIUS.sm, paddingHorizontal: SPACE.md, paddingVertical: 4, fontFamily: 'monospace', fontSize: 18, letterSpacing: 2, color: COLORS.ink }}>{vin}</Text>
    </View>
  );
}
