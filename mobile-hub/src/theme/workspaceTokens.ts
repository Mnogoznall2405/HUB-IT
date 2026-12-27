import { getFluentTokens, useAppFluentTokens, useFluentTokens, type FluentColorScheme, type FluentTokens } from './fluentTokens';

export type { FluentTokens };

// A screen-level Fluent palette: the root, chat and floating navigation keep their own tokens.
const light: FluentTokens = {
  ...getFluentTokens('light'),
  pageBg: '#eef3fa', headerBandBg: '#eef3fa', shellBg: '#eef3fa',
  panelMuted: '#f5f8fc', panelInset: '#e7eef8', actionBg: '#f4f7fb',
  textPrimary: '#102640', iconPrimary: '#102640', textSecondary: '#506582',
  textTertiary: '#516681', iconMuted: '#506582', emptyStateBg: '#ffffff',
  primary: '#095ec2', accentText: '#095ec2', selected: '#e1efff', accentSoft: '#e1efff',
  selectedBorder: '#98c2f5', border: '#cedaeb', borderSoft: '#dce6f2',
  cardRadius: 21, controlRadius: 15,
};
const dark: FluentTokens = {
  ...getFluentTokens('dark'),
  pageBg: '#0a1523', shellBg: '#0a1523', headerBandBg: '#0a1523',
  panelSolid: '#162638', panelBg: '#162638', surfaceRaised: '#1b3046', panelMuted: '#122235',
  panelInset: '#1e3249', textPrimary: '#f1f6fc', iconPrimary: '#f1f6fc',
  textSecondary: '#aabfd5', textTertiary: '#a3b8d0', iconMuted: '#aabfd5',
  primary: '#1866ce', accentText: '#80bcff', selected: '#19395e', accentSoft: '#19395e',
  selectedBorder: '#375f88', border: '#304660', borderSoft: '#293c50',
  warningSoft: '#3d3023', errorSoft: '#402433', cardRadius: 21, controlRadius: 15,
};

export const workspaceTokens = (scheme: FluentColorScheme) => scheme === 'dark' ? dark : light;
export function useAppWorkspaceTokens() {
  return workspaceTokens(useAppFluentTokens().scheme);
}
export function useWorkspaceTokens(mode?: string) {
  return workspaceTokens(useFluentTokens(mode).scheme);
}

export const ink = {
  blue: '#1967ce', mint: '#007e76', orange: '#b75610',
  coral: '#c13859', iris: '#614fbd', slate: '#336a94',
};
const tones = Object.values(ink);
export function identityColor(key: string) {
  let hash = 0;
  for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return tones[hash % tones.length];
}

export const heading = { fontFamily: 'Manrope', fontWeight: '800', letterSpacing: -0.45 } as const;
export const raised = { borderRadius: 21, elevation: 2, shadowColor: '#102744' } as const;
