import { useLayoutEffect, type ReactNode } from 'react';
import { FONT_CSS_STACK, THEME_CSS_VARS } from './themeTokens';
import { LIGHT_CONTENT_SURFACES } from './contentSurfaces';
import { useUiPreferences } from './uiPreferencesStore';

/** يطبّق متغيرات الثيم الفاتح وكثافة الجداول والخط على الجذر قبل الرسم لتقليل الوميض */
export function ThemeApplier({ children }: { children: ReactNode }) {
  const presetId = useUiPreferences((s) => s.presetId);
  const navMode = useUiPreferences((s) => s.navMode);
  const tableDensity = useUiPreferences((s) => s.tableDensity);
  const arabicFontId = useUiPreferences((s) => s.arabicFontId);
  const fontWeight = useUiPreferences((s) => s.fontWeight);
  const textScale = useUiPreferences((s) => s.textScale);
  const letterSpacingEm = useUiPreferences((s) => s.letterSpacingEm);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = presetId;
    root.dataset.appearance = 'light';
    root.dataset.density = tableDensity;
    root.dataset.navMode = navMode;

    const palette = THEME_CSS_VARS[presetId].light;
    Object.entries(palette).forEach(([key, value]) => {
      root.style.setProperty(key, value);
    });

    Object.entries(LIGHT_CONTENT_SURFACES).forEach(([key, value]) => {
      root.style.setProperty(key, value);
    });

    root.style.setProperty('--ui-font-family', FONT_CSS_STACK[arabicFontId]);
    root.style.setProperty('--ui-text-scale', String(textScale));
    root.style.setProperty('--ui-font-weight', String(fontWeight));
    root.style.setProperty('--ui-letter-spacing', `${letterSpacingEm.toFixed(4)}em`);
  }, [presetId, navMode, tableDensity, arabicFontId, textScale, fontWeight, letterSpacingEm]);

  return <>{children}</>;
}
