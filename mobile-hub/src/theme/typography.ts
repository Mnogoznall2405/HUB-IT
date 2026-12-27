import { heading } from './workspaceTokens';

export const type = {
  title: { ...heading, fontSize: 23, lineHeight: 31 },
  section: { ...heading, fontSize: 18, lineHeight: 25 },
  body: { fontSize: 16, lineHeight: 21, fontWeight: '500' as const },
  caption: { fontSize: 14, lineHeight: 19, fontWeight: '400' as const },
  meta: { fontSize: 12, lineHeight: 16, fontWeight: '400' as const },
};

export const radius = {
  control: 15,
  card: 21,
};
