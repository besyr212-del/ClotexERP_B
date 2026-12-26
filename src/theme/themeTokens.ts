/** تعريف ثيمات الواجهة — مصدر واحد للمتغيرات المطبَّقة على document.documentElement (N-0265) */

export type ThemePresetId = 'clotex-light' | 'classic-refined';

export type AppearanceMode = 'light';

export type NavMode = 'top' | 'side';

export type TableDensity = 'comfortable' | 'compact';

export type ArabicFontId = 'cairo' | 'tajawal' | 'noto-naskh' | 'ibm-plex-arabic';

/** أسماء العرض العربية للخطوط */
export const ARABIC_FONT_LABELS: Record<ArabicFontId, string> = {
  cairo: 'Cairo — عصري ومتوازن',
  tajawal: 'Tajawal — واضح للواجهات',
  'noto-naskh': 'Noto Naskh Arabic — قراءة طويلة',
  'ibm-plex-arabic': 'IBM Plex Arabic — مهني وهادئ',
};

export const FONT_CSS_STACK: Record<ArabicFontId, string> = {
  cairo: '"Cairo", ui-sans-serif, system-ui, sans-serif',
  tajawal: '"Tajawal", ui-sans-serif, system-ui, sans-serif',
  'noto-naskh': '"Noto Naskh Arabic", ui-serif, serif',
  'ibm-plex-arabic': '"IBM Plex Sans Arabic", ui-sans-serif, system-ui, sans-serif',
};

export const DEFAULT_THEME_PRESET: ThemePresetId = 'clotex-light';

export const normalizeThemePresetId = (raw: unknown): ThemePresetId =>
  raw === 'classic-refined' ? 'classic-refined' : DEFAULT_THEME_PRESET;

export const THEME_META: Record<
  ThemePresetId,
  {
    labelAr: string;
    descriptionAr: string;
    previewGradient: string;
    accentHex: string;
    bgHex: string;
    cardHex: string;
    borderHex: string;
    textHex: string;
    goldHex: string;
  }
> = {
  'clotex-light': {
    labelAr: 'كلوتكس الفاتح (N-0265 — الافتراضي)',
    descriptionAr: 'خلفية فاتحة هادئة #F8F8FA مع بنفسجي #54349A ولمسة ذهبية خفيفة وحدود واضحة.',
    previewGradient: 'linear-gradient(135deg, #54349A 0%, #7C5CC4 55%, #F4F1FA 100%)',
    accentHex: '#54349A',
    bgHex: '#F8F8FA',
    cardHex: '#FFFFFF',
    borderHex: '#E5E3EB',
    textHex: '#242333',
    goldHex: '#B48B43',
  },
  'classic-refined': {
    labelAr: 'الكلاسيكي المنقّح',
    descriptionAr: 'طابع تشغيلي كلاسيكي متوازن بدرجة أردوازية بنفسجية هادئة وتباين مريح للجداول.',
    previewGradient: 'linear-gradient(135deg, #3D3566 0%, #635B96 55%, #ECEEF5 100%)',
    accentHex: '#3D3566',
    bgHex: '#F5F6FA',
    cardHex: '#FFFFFF',
    borderHex: '#DDE1EC',
    textHex: '#1F2436',
    goldHex: '#B48B43',
  },
};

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
      '--radius-card': '12px',
      '--radius-btn': '8px',
    },
  },
};
