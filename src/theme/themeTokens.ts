/** تعريف ثيمات الواجهة — مصدر واحد للمتغيرات المطبَّقة على document.documentElement (N-0265) */

export type ThemePresetId = 'clotex-light' | 'classic-refined' | 'clotex-clear';

export type AppearanceMode = 'light';

export type NavMode = 'top' | 'side';

export type TableDensity = 'comfortable' | 'compact';

export type ArabicFontId = 'cairo' | 'tajawal' | 'noto-naskh' | 'ibm-plex-arabic';

/** أسماء الخطوط المعروضة */
export const ARABIC_FONT_LABELS: Record<ArabicFontId, string> = {
  cairo: 'Cairo',
  tajawal: 'Tajawal',
  'noto-naskh': 'Noto Naskh',
  'ibm-plex-arabic': 'IBM Plex',
};

export const FONT_CSS_STACK: Record<ArabicFontId, string> = {
  cairo: '"Cairo", ui-sans-serif, system-ui, sans-serif',
  tajawal: '"Tajawal", ui-sans-serif, system-ui, sans-serif',
  'noto-naskh': '"Noto Naskh Arabic", ui-serif, serif',
  'ibm-plex-arabic': '"IBM Plex Sans Arabic", ui-sans-serif, system-ui, sans-serif',
};

export const DEFAULT_THEME_PRESET: ThemePresetId = 'clotex-light';

export const normalizeThemePresetId = (raw: unknown): ThemePresetId =>
  raw === 'classic-refined' || raw === 'clotex-clear' ? raw : DEFAULT_THEME_PRESET;

/** حجم خط البرنامج كله (مضاعف). */
export const TEXT_SCALES = [1, 1.1, 1.25, 1.4] as const;
export type TextScale = (typeof TEXT_SCALES)[number];

/** متغيرات CSS للثيمات الفاتحة المعتمدة فقط (لا يوجد ثيم داكن). */
export const THEME_CSS_VARS: Record<ThemePresetId, Record<AppearanceMode, Record<string, string>>> = {
  'clotex-light': {
    light: {
      '--ui-accent': '#54349A',
      '--ui-accent-hover': '#462A84',
      '--ui-accent-muted': '#6E4DB8',
      '--ui-accent-soft-bg': '#F4F1FA',
      '--ui-accent-soft-bg-strong': '#EAE3F6',
      '--ui-accent-border': '#D9CEF0',
      '--ui-gold': '#B48B43',
      '--ui-gold-soft': '#FBF6EC',
      '--ui-logo-bg': '#54349A',
      '--ui-nav-active-bg': '#F0EBF9',
      '--ui-nav-active-text': '#3D2275',
      '--ui-nav-active-border': '#D5C9EE',
      '--ui-nav-active-icon': '#54349A',
      '--ui-dropdown-hover-bg': '#F5F2FB',
      '--ui-mobile-accent-border': '#54349A',
      '--surface-header': 'rgba(255, 255, 255, 0.90)',
      '--surface-muted-nav': '#F4F3F8',
      '--surface-table-header': '#F4F3F8',
      '--surface-mobile-shell': '#FFFFFF',
      '--border-default': '#E5E3EB',
      '--border-subtle': '#EFEDF4',
      '--page-bg': '#F8F8FA',
      '--text-primary': '#242333',
      '--text-muted': '#68657A',
      '--text-heading': '#242333',
      '--scrollbar-track': '#F1EFF6',
      '--scrollbar-thumb': '#C9C4D6',
      '--ui-accent-strong': '#38216B',
      '--ui-accent-soft-bg-alt': '#F1EDFA',
      '--border-strong': '#D6D3E0',
      '--border-subtle-alt': '#ECEAF2',
      '--text-secondary': '#4C495E',
      '--text-secondary-alt': '#5A5670',
      '--text-faint': '#7A768F',
      '--text-fainter': '#8E8A9E',
      '--text-detail': '#4F4C60',
      '--text-detail-soft': '#5F5B72',
      '--icon-faint': '#9B97AC',
      '--icon-fainter': '#B1ACC2',
      '--radius-card': '12px',
      '--radius-btn': '9px',
    },
  },
  'classic-refined': {
    light: {
      '--ui-accent': '#3D3566',
      '--ui-accent-hover': '#302A54',
      '--ui-accent-muted': '#5B528C',
      '--ui-accent-soft-bg': '#F0F1F8',
      '--ui-accent-soft-bg-strong': '#E3E5F2',
      '--ui-accent-border': '#CED3E6',
      '--ui-gold': '#B48B43',
      '--ui-gold-soft': '#FAF5EC',
      '--ui-logo-bg': '#3D3566',
      '--ui-nav-active-bg': '#ECEDF6',
      '--ui-nav-active-text': '#2A254B',
      '--ui-nav-active-border': '#C8CDE3',
      '--ui-nav-active-icon': '#3D3566',
      '--ui-dropdown-hover-bg': '#F2F3F9',
      '--ui-mobile-accent-border': '#3D3566',
      '--surface-header': 'rgba(255, 255, 255, 0.92)',
      '--surface-muted-nav': '#F1F2F7',
      '--surface-table-header': '#F1F2F7',
      '--surface-mobile-shell': '#FFFFFF',
      '--border-default': '#DDE1EC',
      '--border-subtle': '#ECEEF5',
      '--page-bg': '#F5F6FA',
      '--text-primary': '#1F2436',
      '--text-muted': '#5F667A',
      '--text-heading': '#1F2436',
      '--scrollbar-track': '#ECEEF5',
      '--scrollbar-thumb': '#C3C9D9',
      '--ui-accent-strong': '#2A254B',
      '--ui-accent-soft-bg-alt': '#ECEDF6',
      '--border-strong': '#C8CDE3',
      '--border-subtle-alt': '#E6E9F2',
      '--text-secondary': '#434A5E',
      '--text-secondary-alt': '#525A6E',
      '--text-faint': '#6B7286',
      '--text-fainter': '#858CA0',
      '--text-detail': '#474D60',
      '--text-detail-soft': '#575E72',
      '--icon-faint': '#939AAD',
      '--icon-fainter': '#A9B0C2',
      '--radius-card': '12px',
      '--radius-btn': '8px',
    },
  },
  'clotex-clear': {
    light: {
      '--ui-accent': '#38216B',
      '--ui-accent-hover': '#2A1952',
      '--ui-accent-muted': '#462A84',
      '--ui-accent-soft-bg': '#EDE6F9',
      '--ui-accent-soft-bg-strong': '#DDD0F2',
      '--ui-accent-border': '#9579CF',
      '--ui-gold': '#8A6524',
      '--ui-gold-soft': '#FBF6EC',
      '--ui-logo-bg': '#38216B',
      '--ui-nav-active-bg': '#DDD0F2',
      '--ui-nav-active-text': '#2A1952',
      '--ui-nav-active-border': '#9579CF',
      '--ui-nav-active-icon': '#38216B',
      '--ui-dropdown-hover-bg': '#EDE6F9',
      '--ui-mobile-accent-border': '#38216B',
      '--surface-header': '#FFFFFF',
      '--surface-muted-nav': '#E9E7F0',
      '--surface-table-header': '#E9E7F0',
      '--surface-mobile-shell': '#FFFFFF',
      '--border-default': '#A29DB4',
      '--border-subtle': '#C4C0D1',
      '--page-bg': '#F4F3F8',
      '--text-primary': '#0E0D16',
      '--text-muted': '#3F3C4F',
      '--text-heading': '#0E0D16',
      '--scrollbar-track': '#E9E7F0',
      '--scrollbar-thumb': '#8E8A9E',
      '--ui-accent-strong': '#1C103A',
      '--ui-accent-soft-bg-alt': '#E6DDF6',
      '--border-strong': '#8E8A9E',
      '--border-subtle-alt': '#C4C0D1',
      '--text-secondary': '#2B293A',
      '--text-secondary-alt': '#2F2D3D',
      '--text-faint': '#46435A',
      '--text-fainter': '#565269',
      '--text-detail': '#3F3C4F',
      '--text-detail-soft': '#46435A',
      '--icon-faint': '#565269',
      '--icon-fainter': '#68657A',
      '--radius-card': '12px',
      '--radius-btn': '9px',
    },
  },
};
