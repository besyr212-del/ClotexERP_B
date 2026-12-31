import { create } from 'zustand';
import {
  DEFAULT_THEME_PRESET,
  normalizeThemePresetId,
  TEXT_SCALES,
  type AppearanceMode,
  type ArabicFontId,
  type NavMode,
  type TableDensity,
  type TextScale,
  type ThemePresetId,
} from './themeTokens';

export type CartelaViewMode = 'cards' | 'table';

export interface UiPreferencesData {
  presetId: ThemePresetId;
  appearance: AppearanceMode;
  navMode: NavMode;
  sidebarCollapsed: boolean;
  tableDensity: TableDensity;
  showQuickBar: boolean;
  cartelaViewMode: CartelaViewMode;
  arabicFontId: ArabicFontId;
  /** حجم خط البرنامج كله */
  textScale: TextScale;
  /** سمك الخط الأساسي (300–700) */
  fontWeight: number;
  /** تباعد الأحرف بالـ em تقريباً */
  letterSpacingEm: number;
}

export interface UiPreferenceScopeInput {
  userId?: string | null;
  companyId?: string | null;
  companyCode?: string | null;
}

export interface UiPreferencesState extends UiPreferencesData {
  scopeKey: string;
  bindUserScope: (scope: UiPreferenceScopeInput | null | undefined) => void;
  applyPreferences: (patch: Partial<UiPreferencesData>) => void;
  setPresetId: (id: ThemePresetId) => void;
  setNavMode: (mode: NavMode) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebarCollapsed: () => void;
  setTableDensity: (density: TableDensity) => void;
  setShowQuickBar: (show: boolean) => void;
  setCartelaViewMode: (mode: CartelaViewMode) => void;
  setArabicFontId: (id: ArabicFontId) => void;
  setTextScale: (scale: TextScale) => void;
  setFontWeight: (w: number) => void;
  setLetterSpacingEm: (em: number) => void;
  resetPreferences: () => void;
}

export const DEFAULT_UI_PREFERENCES: UiPreferencesData = {
  presetId: DEFAULT_THEME_PRESET,
  appearance: 'light',
  navMode: 'side',
  sidebarCollapsed: false,
  tableDensity: 'comfortable',
  showQuickBar: true,
  cartelaViewMode: 'cards',
  arabicFontId: 'cairo',
  textScale: 1,
  fontWeight: 450,
  letterSpacingEm: 0,
};

const VALID_FONTS: readonly ArabicFontId[] = ['cairo', 'tajawal', 'noto-naskh', 'ibm-plex-arabic'];
const memoryFallback = new Map<string, string>();

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

const sanitizeSegment = (raw: string | null | undefined, fallback: string): string => {
  const s = String(raw ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return s || fallback;
};

export const buildUiPrefsStorageKey = (scope?: UiPreferenceScopeInput | null): string => {
  const branch = sanitizeSegment(scope?.companyCode || scope?.companyId, 'default');
  const user = sanitizeSegment(scope?.userId, 'guest');
  return `clotex:ui-prefs:v2:${branch}:${user}`;
};

const safeReadStorage = (key: string): string | null => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage.getItem(key);
    }
  } catch {
    // السقوط الآمن إلى الذاكرة عند حظر التخزين المحلي
  }
  return memoryFallback.get(key) ?? null;
};

const safeWriteStorage = (key: string, value: string): void => {
  memoryFallback.set(key, value);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // السقوط الآمن إلى الذاكرة عند حظر أو امتلاء التخزين المحلي
  }
};

const safeRemoveStorage = (key: string): void => {
  memoryFallback.delete(key);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // السقوط الآمن عند حظر التخزين المحلي
  }
};

const sanitizePreferences = (raw: unknown): UiPreferencesData => {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const presetRaw = src.presetId ?? src.themeId;
  const navMode: NavMode = src.navMode === 'top' ? 'top' : 'side';
  const tableDensity: TableDensity = src.tableDensity === 'compact' ? 'compact' : 'comfortable';
  const cartelaViewMode: CartelaViewMode = src.cartelaViewMode === 'table' ? 'table' : 'cards';
  const arabicFontId: ArabicFontId = VALID_FONTS.includes(src.arabicFontId as ArabicFontId)
    ? (src.arabicFontId as ArabicFontId)
    : DEFAULT_UI_PREFERENCES.arabicFontId;
  const textScale = TEXT_SCALES.find((scale) => scale === src.textScale) ?? DEFAULT_UI_PREFERENCES.textScale;
  const fw = Number(src.fontWeight);
  const ls = Number(src.letterSpacingEm);

  return {
    presetId: normalizeThemePresetId(presetRaw),
    appearance: 'light',
    navMode,
    sidebarCollapsed: Boolean(src.sidebarCollapsed),
    tableDensity,
    showQuickBar: typeof src.showQuickBar === 'boolean' ? src.showQuickBar : DEFAULT_UI_PREFERENCES.showQuickBar,
    cartelaViewMode,
    arabicFontId,
    textScale,
    fontWeight: Number.isFinite(fw) ? clamp(Math.round(fw), 300, 700) : DEFAULT_UI_PREFERENCES.fontWeight,
    letterSpacingEm: Number.isFinite(ls) ? clamp(ls, -0.04, 0.09) : DEFAULT_UI_PREFERENCES.letterSpacingEm,
  };
};

const extractData = (s: UiPreferencesData): UiPreferencesData => ({
  presetId: s.presetId,
  appearance: 'light',
  navMode: s.navMode,
  sidebarCollapsed: s.sidebarCollapsed,
  tableDensity: s.tableDensity,
  showQuickBar: s.showQuickBar,
  cartelaViewMode: s.cartelaViewMode,
  arabicFontId: s.arabicFontId,
  textScale: s.textScale,
  fontWeight: s.fontWeight,
  letterSpacingEm: s.letterSpacingEm,
});

const readScopedPreferences = (key: string): UiPreferencesData => {
  const raw = safeReadStorage(key);
  if (!raw) return { ...DEFAULT_UI_PREFERENCES };
  try {
    const saved = JSON.parse(raw) as { version?: number } | null;
    // قبل النسخة 3 كان «علوي» هو الافتراضي ويُحفظ مع أي تعديل، فلا يدل على اختيار: يبدأ الجميع بالقائمة الجديدة
    return sanitizePreferences(saved && (saved.version ?? 0) < 3 ? { ...saved, navMode: 'side' } : saved);
  } catch {
    return { ...DEFAULT_UI_PREFERENCES };
  }
};

const persistScoped = (key: string, data: UiPreferencesData): void => {
  try {
    safeWriteStorage(key, JSON.stringify({ version: 3, ...extractData(data) }));
  } catch {
    // لا نسمح بفشل التسلسل بكسر الواجهة
  }
};

const initialKey = buildUiPrefsStorageKey(null);
const initialData = readScopedPreferences(initialKey);

export const __resetUiPrefsMemoryForTests = () => {
  memoryFallback.clear();
};

export const useUiPreferences = create<UiPreferencesState>()((set, get) => {
  const commit = (patch: Partial<UiPreferencesData>) => {
    const current = get();
    const merged = sanitizePreferences({ ...extractData(current), ...patch });
    persistScoped(current.scopeKey, merged);
    set(merged);
  };

  return {
    ...initialData,
    scopeKey: initialKey,
    bindUserScope: (scope) => {
      const nextKey = buildUiPrefsStorageKey(scope);
      const nextData = readScopedPreferences(nextKey);
      set({ ...nextData, scopeKey: nextKey });
    },
    applyPreferences: (patch) => commit(patch),
    setPresetId: (presetId) => commit({ presetId }),
    setNavMode: (navMode) => commit({ navMode }),
    setSidebarCollapsed: (sidebarCollapsed) => commit({ sidebarCollapsed }),
    toggleSidebarCollapsed: () => commit({ sidebarCollapsed: !get().sidebarCollapsed }),
    setTableDensity: (tableDensity) => commit({ tableDensity }),
    setShowQuickBar: (showQuickBar) => commit({ showQuickBar }),
    setCartelaViewMode: (cartelaViewMode) => commit({ cartelaViewMode }),
    setArabicFontId: (arabicFontId) => commit({ arabicFontId }),
    setTextScale: (textScale) => commit({ textScale }),
    setFontWeight: (fontWeight) => commit({ fontWeight }),
    setLetterSpacingEm: (letterSpacingEm) => commit({ letterSpacingEm }),
    resetPreferences: () => {
      const key = get().scopeKey;
      safeRemoveStorage(key);
      set({ ...DEFAULT_UI_PREFERENCES });
    },
  };
});
