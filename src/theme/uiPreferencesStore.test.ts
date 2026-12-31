import assert from 'node:assert/strict';
import {
  __resetUiPrefsMemoryForTests,
  buildUiPrefsStorageKey,
  DEFAULT_UI_PREFERENCES,
  useUiPreferences,
} from './uiPreferencesStore';

// Helper to mock window.localStorage
function withLocalStorage(storage: Storage | null, fn: () => void) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = storage ? { localStorage: storage } : {};
  try {
    fn();
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
}

function createMapStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (k: string) => data.get(k) ?? null,
    key: (i: number) => Array.from(data.keys())[i] ?? null,
    removeItem: (k: string) => { data.delete(k); },
    setItem: (k: string, v: string) => { data.set(k, v); },
  };
}

function createThrowingStorage(): Storage {
  const boom = () => { throw new Error('SecurityError: storage blocked'); };
  return {
    get length() { return 0; },
    clear: boom,
    getItem: boom,
    key: boom,
    removeItem: boom,
    setItem: boom,
  };
}

// 1. Key formatting & user/branch isolation
assert.equal(buildUiPrefsStorageKey({ companyCode: 'TR', userId: 'u-1' }), 'clotex:ui-prefs:v2:TR:u-1');
assert.equal(buildUiPrefsStorageKey({ companyId: 'comp-eg', userId: 'u-2' }), 'clotex:ui-prefs:v2:comp-eg:u-2');
assert.equal(buildUiPrefsStorageKey(null), 'clotex:ui-prefs:v2:default:guest');

__resetUiPrefsMemoryForTests();
const mockStorage = createMapStorage();
withLocalStorage(mockStorage, () => {
  // User A in Turkey chooses the top bar, larger text + compact density + classic-refined
  useUiPreferences.getState().bindUserScope({ companyCode: 'TR', userId: 'user-a' });
  useUiPreferences.getState().applyPreferences({
    presetId: 'classic-refined',
    navMode: 'top',
    textScale: 1.25,
    sidebarCollapsed: true,
    tableDensity: 'compact',
    showQuickBar: false,
    cartelaViewMode: 'table',
  });
  assert.equal(useUiPreferences.getState().presetId, 'classic-refined');
  assert.equal(useUiPreferences.getState().navMode, 'top');
  assert.equal(useUiPreferences.getState().textScale, 1.25);
  assert.equal(useUiPreferences.getState().sidebarCollapsed, true);
  assert.equal(useUiPreferences.getState().tableDensity, 'compact');
  assert.equal(useUiPreferences.getState().showQuickBar, false);
  assert.equal(useUiPreferences.getState().cartelaViewMode, 'table');

  // User B in Egypt stays on defaults (strict isolation)
  useUiPreferences.getState().bindUserScope({ companyCode: 'EG', userId: 'user-b' });
  assert.equal(useUiPreferences.getState().presetId, 'clotex-light');
  assert.equal(useUiPreferences.getState().navMode, 'side');
  assert.equal(useUiPreferences.getState().textScale, 1);
  assert.equal(useUiPreferences.getState().tableDensity, 'comfortable');
  assert.equal(useUiPreferences.getState().showQuickBar, true);
  assert.equal(useUiPreferences.getState().cartelaViewMode, 'cards');

  // Switching back to User A in Turkey restores User A's settings
  useUiPreferences.getState().bindUserScope({ companyCode: 'TR', userId: 'user-a' });
  assert.equal(useUiPreferences.getState().presetId, 'classic-refined');
  assert.equal(useUiPreferences.getState().navMode, 'top');
  assert.equal(useUiPreferences.getState().textScale, 1.25);
  assert.equal(useUiPreferences.getState().sidebarCollapsed, true);
  assert.equal(useUiPreferences.getState().cartelaViewMode, 'table');

  // Same User A in Egypt has separate branch scope
  useUiPreferences.getState().bindUserScope({ companyCode: 'EG', userId: 'user-a' });
  assert.equal(useUiPreferences.getState().presetId, 'clotex-light');
  assert.equal(useUiPreferences.getState().navMode, 'side');
  assert.equal(useUiPreferences.getState().textScale, 1);
  assert.equal(useUiPreferences.getState().cartelaViewMode, 'cards');

  // Legacy preset values fall back safely to clotex-light (no dark mode)
  mockStorage.setItem(
    buildUiPrefsStorageKey({ companyCode: 'SY', userId: 'user-c' }),
    JSON.stringify({ themeId: 'ocean-teal', appearance: 'dark', navMode: 'top', fontWeight: 999 })
  );
  useUiPreferences.getState().bindUserScope({ companyCode: 'SY', userId: 'user-c' });
  assert.equal(useUiPreferences.getState().presetId, 'clotex-light');
  assert.equal(useUiPreferences.getState().appearance, 'light');
  assert.equal(useUiPreferences.getState().fontWeight, 700);
  // «علوي» المحفوظ قبل القائمة الجديدة كان الافتراضي لا اختياراً؛ وحجم خط غير معروف يعود للعادي
  assert.equal(useUiPreferences.getState().navMode, 'side');
  useUiPreferences.getState().applyPreferences({ navMode: 'top', textScale: 3 as never });
  assert.equal(useUiPreferences.getState().textScale, 1);
  assert.equal(useUiPreferences.getState().cartelaViewMode, 'cards');

  // resetPreferences clears back to defaults
  useUiPreferences.getState().bindUserScope({ companyCode: 'TR', userId: 'user-a' });
  useUiPreferences.getState().resetPreferences();
  assert.equal(useUiPreferences.getState().presetId, DEFAULT_UI_PREFERENCES.presetId);
  assert.equal(useUiPreferences.getState().navMode, DEFAULT_UI_PREFERENCES.navMode);
  assert.equal(useUiPreferences.getState().tableDensity, DEFAULT_UI_PREFERENCES.tableDensity);
  assert.equal(useUiPreferences.getState().showQuickBar, DEFAULT_UI_PREFERENCES.showQuickBar);
  assert.equal(useUiPreferences.getState().cartelaViewMode, 'cards');
});

// 2. Throwing localStorage falls back safely to in-memory Map without crashing
__resetUiPrefsMemoryForTests();
withLocalStorage(createThrowingStorage(), () => {
  useUiPreferences.getState().bindUserScope({ companyCode: 'TR', userId: 'safe-user' });
  useUiPreferences.getState().setNavMode('top');
  useUiPreferences.getState().setTableDensity('compact');
  assert.equal(useUiPreferences.getState().navMode, 'top');
  assert.equal(useUiPreferences.getState().tableDensity, 'compact');

  // Switch away and back — memory fallback preserves scope safely
  useUiPreferences.getState().bindUserScope({ companyCode: 'EG', userId: 'other-user' });
  assert.equal(useUiPreferences.getState().navMode, 'side');
  useUiPreferences.getState().bindUserScope({ companyCode: 'TR', userId: 'safe-user' });
  assert.equal(useUiPreferences.getState().navMode, 'top');
  assert.equal(useUiPreferences.getState().tableDensity, 'compact');
});

console.log('uiPreferencesStore.test.ts: PASS (isolation, legacy clamp, reset, throwing storage fallback)');
