import type { ThemeMode } from '../constants/theme.ts';

export interface DesignationBadgeTheme {
  label: string;
  bg: string;
  text: string;
  dot: string;
  border: string;
}

interface ColorPreset {
  light: Omit<DesignationBadgeTheme, 'label'>;
  dark: Omit<DesignationBadgeTheme, 'label'>;
}

const DESIGNATION_PRESETS: Record<string, ColorPreset> = {
  counselor: {
    light: { bg: '#E0F2FE', text: '#0369A1', dot: '#0284C7', border: '#BAE6FD' },
    dark: { bg: '#0C3252', text: '#7DD3FC', dot: '#38BDF8', border: '#164E63' },
  },
  lead: {
    light: { bg: '#EDE9FE', text: '#6D28D9', dot: '#7C3AED', border: '#DDD6FE' },
    dark: { bg: '#2E1065', text: '#C4B5FD', dot: '#A78BFA', border: '#4C1D95' },
  },
  admission: {
    light: { bg: '#D1FAE5', text: '#047857', dot: '#059669', border: '#A7F3D0' },
    dark: { bg: '#064E3B', text: '#6EE7B7', dot: '#34D399', border: '#065F46' },
  },
  telecaller: {
    light: { bg: '#FEF3C7', text: '#B45309', dot: '#D97706', border: '#FDE68A' },
    dark: { bg: '#451A03', text: '#FCD34D', dot: '#FBBF24', border: '#78350F' },
  },
  coordinator: {
    light: { bg: '#FCE7F3', text: '#BE185D', dot: '#DB2777', border: '#FBCFE8' },
    dark: { bg: '#500724', text: '#F9A8D4', dot: '#F472B6', border: '#831843' },
  },
  default: {
    light: { bg: '#CCFBF1', text: '#0F766E', dot: '#0D9488', border: '#99F6E4' },
    dark: { bg: '#134E4A', text: '#5EEAD4', dot: '#2DD4BF', border: '#115E59' },
  },
};

const PALETTE_KEYS = ['counselor', 'lead', 'admission', 'telecaller', 'coordinator', 'default'] as const;

function pickPresetKey(designation: string): keyof typeof DESIGNATION_PRESETS {
  const lower = designation.toLowerCase();
  if (lower.includes('counsel') || lower.includes('advisor') || lower.includes('consultant')) {
    return 'counselor';
  }
  if (
    lower.includes('head') ||
    lower.includes('lead') ||
    lower.includes('manager') ||
    lower.includes('supervisor') ||
    lower.includes('senior')
  ) {
    return 'lead';
  }
  if (lower.includes('admission') || lower.includes('executive') || lower.includes('officer')) {
    return 'admission';
  }
  if (lower.includes('tele') || lower.includes('caller') || lower.includes('sales')) {
    return 'telecaller';
  }
  if (lower.includes('coord') || lower.includes('support') || lower.includes('desk')) {
    return 'coordinator';
  }

  let hash = 0;
  for (let i = 0; i < lower.length; i += 1) {
    hash = (hash * 31 + lower.charCodeAt(i)) >>> 0;
  }
  return PALETTE_KEYS[hash % PALETTE_KEYS.length];
}

/**
 * Resolves a clear, colored designation badge for the top profile card.
 * Displays ONLY the user's designation (never their system role like Employee/Manager),
 * falling back cleanly to `@username` if designation is not set.
 */
export function getDesignationBadgeTheme(
  designation: string | null | undefined,
  username: string | null | undefined,
  mode: ThemeMode
): DesignationBadgeTheme {
  const cleanDesignation = designation?.trim() || '';
  if (!cleanDesignation) {
    const fallbackLabel = username?.trim() ? `@${username.trim()}` : 'Team Member';
    const preset = DESIGNATION_PRESETS.default[mode];
    return { label: fallbackLabel, ...preset };
  }

  const key = pickPresetKey(cleanDesignation);
  const preset = DESIGNATION_PRESETS[key][mode];
  return {
    label: cleanDesignation,
    ...preset,
  };
}
