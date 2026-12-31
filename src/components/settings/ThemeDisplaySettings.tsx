import React from 'react';
import { useTranslation } from 'react-i18next';
import { Minus, Plus, RotateCcw } from 'lucide-react';
import { ARABIC_FONT_LABELS, FONT_CSS_STACK, TEXT_SCALES, THEME_CSS_VARS, type ArabicFontId, type NavMode, type TableDensity, type ThemePresetId } from '../../theme/themeTokens';
import { useUiPreferences, type CartelaViewMode } from '../../theme/uiPreferencesStore';
import { useToast } from '../NonBlockingToast';

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section aria-label={title} className="rounded-[12px] border border-[#E5E3EB] bg-white p-4 sm:p-5">
    <h4 className="mb-3 text-base font-bold text-[#242333]">{title}</h4>
    {children}
  </section>
);

const Choice: React.FC<{ on: boolean; onPick: () => void; testId: string; className?: string; style?: React.CSSProperties; children: React.ReactNode }> = ({ on, onPick, testId, className = '', style, children }) => (
  <button type="button" data-testid={testId} aria-pressed={on} onClick={onPick} style={style}
    className={`min-h-11 rounded-[10px] border-2 px-3 py-2.5 text-start text-sm font-semibold transition ${on ? 'border-[#54349A] bg-[#F4F1FA] text-[#54349A]' : 'border-[#E5E3EB] bg-white text-[#242333] hover:border-[#D9CEF0]'} ${className}`}>
    {children}
  </button>
);

/** رسم مصغّر للتصميم: أين تقع القائمة. */
const DesignSketch: React.FC<{ mode: NavMode }> = ({ mode }) => (
  <span aria-hidden className="mb-2.5 flex h-20 flex-col overflow-hidden rounded-lg border border-[#E5E3EB] bg-[#F8F8FA]">
    <span className="flex h-4 shrink-0 items-center gap-1.5 border-b border-[#E5E3EB] bg-white px-2">
      {mode === 'top' && [0, 1, 2, 3, 4].map((i) => <span key={i} className="h-1.5 w-6 rounded-full bg-[#54349A]" />)}
    </span>
    {mode === 'top' && <span className="flex h-3 shrink-0 items-center gap-1 border-b border-[#E5E3EB] px-2">{[0, 1, 2].map((i) => <span key={i} className="h-1 w-5 rounded-full bg-[#B48B43]" />)}</span>}
    <span className="flex min-h-0 flex-1">
      {mode === 'side' && <span className="flex w-16 flex-col gap-1.5 border-e border-[#E5E3EB] bg-white p-2">{[0, 1, 2, 3].map((i) => <span key={i} className={`h-1.5 rounded-full ${i === 0 ? 'bg-[#54349A]' : 'bg-[#D9CEF0]'}`} />)}</span>}
    </span>
  </span>
);

/** المظهر: كل خيار يُطبَّق فوراً على البرنامج كله، فالشاشة نفسها هي المعاينة. */
export const ThemeDisplaySettings = () => {
  const { t } = useTranslation('appearance');
  const { showToast } = useToast();
  const p = useUiPreferences();
  const step = TEXT_SCALES.indexOf(p.textScale);
  const sizeButton = 'inline-flex h-12 items-center justify-center rounded-[10px] border border-[#E5E3EB] bg-white text-[#54349A] max-sm:flex-1 sm:w-12 sm:shrink-0 hover:bg-[#F4F1FA] disabled:text-[#B1ACC2] disabled:hover:bg-white';
  const check = 'mt-3 flex min-h-11 cursor-pointer items-center gap-3 text-sm font-semibold text-[#242333]';

  return (
    <div className="space-y-4" data-testid="appearance-settings-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-lg font-bold text-[#242333]">{t('title')}</h3>
          <p className="mt-0.5 text-sm text-[#68657A]">{t('note')}</p>
        </div>
        <button type="button" data-testid="appearance-reset-btn" onClick={() => { p.resetPreferences(); showToast({ type: 'success', message: t('resetDone') }); }}
          className="inline-flex min-h-11 items-center gap-2 rounded-[9px] border border-[#E5E3EB] bg-white px-4 text-sm font-semibold text-[#4C495E] hover:bg-[#F4F1FA]">
          <RotateCcw className="h-4 w-4" />{t('reset')}
        </button>
      </div>

      <Section title={t('size')}>
        <div className="flex flex-wrap items-center gap-2.5 sm:flex-nowrap">
          <button type="button" data-testid="text-smaller" aria-label={t('size.smaller')} title={t('size.smaller')} disabled={step <= 0} onClick={() => p.setTextScale(TEXT_SCALES[step - 1])} className={sizeButton}><Minus className="h-5 w-5" /></button>
          <div className="grid min-w-0 flex-1 grid-cols-2 gap-2.5 max-sm:order-last max-sm:basis-full sm:grid-cols-4">
            {TEXT_SCALES.map((scale) => (
              <Choice key={scale} testId={`text-scale-${scale}`} on={p.textScale === scale} onPick={() => p.setTextScale(scale)} className="!text-center" style={{ fontSize: `${15 * scale}px` }}>{t(`size.${scale}`)}</Choice>
            ))}
          </div>
          <button type="button" data-testid="text-larger" aria-label={t('size.larger')} title={t('size.larger')} disabled={step >= TEXT_SCALES.length - 1} onClick={() => p.setTextScale(TEXT_SCALES[step + 1])} className={sizeButton}><Plus className="h-5 w-5" /></button>
        </div>
      </Section>

      <Section title={t('design')}>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {(['side', 'top'] as NavMode[]).map((mode) => (
            <Choice key={mode} testId={`settings-nav-mode-${mode}`} on={p.navMode === mode} onPick={() => p.setNavMode(mode)}>
              <DesignSketch mode={mode} />
              {t(mode === 'side' ? 'design.new' : 'design.old')}
              <span className="block text-[13px] font-medium text-[#68657A]">{t(mode === 'side' ? 'design.newHint' : 'design.oldHint')}</span>
            </Choice>
          ))}
        </div>
        {p.navMode === 'side' ? (
          <label className={`${check} max-lg:hidden`}><input type="checkbox" data-testid="settings-sidebar-collapsed" checked={p.sidebarCollapsed} onChange={(e) => p.setSidebarCollapsed(e.target.checked)} className="h-5 w-5 accent-[#54349A]" />{t('collapsed')}</label>
        ) : (
          <label className={`${check} max-lg:hidden`}><input type="checkbox" data-testid="settings-show-quick-bar" checked={p.showQuickBar} onChange={(e) => p.setShowQuickBar(e.target.checked)} className="h-5 w-5 accent-[#54349A]" />{t('quickBar')}</label>
        )}
      </Section>

      <Section title={t('font')}>
        <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
          {(Object.keys(ARABIC_FONT_LABELS) as ArabicFontId[]).map((id) => (
            <Choice key={id} testId={`font-${id}`} on={p.arabicFontId === id} onPick={() => p.setArabicFontId(id)} style={{ fontFamily: FONT_CSS_STACK[id] }}>
              <bdi>{ARABIC_FONT_LABELS[id]}</bdi><span className="block text-base">{t('font.sample')}</span>
            </Choice>
          ))}
        </div>
      </Section>

      <Section title={t('colors')}>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          {(Object.keys(THEME_CSS_VARS) as ThemePresetId[]).map((id) => {
            const vars = THEME_CSS_VARS[id].light;
            return (
              <Choice key={id} testId={`theme-preset-${id}`} on={p.presetId === id} onPick={() => p.setPresetId(id)}>
                <span aria-hidden className="mb-2 flex h-8 overflow-hidden rounded-md border" style={{ borderColor: vars['--border-default'] }}>
                  {['--ui-accent', '--text-primary', '--text-muted', '--border-default', '--ui-accent-soft-bg-strong', '--page-bg'].map((name) => <span key={name} className="flex-1" style={{ backgroundColor: vars[name] }} />)}
                </span>
                {t(`colors.${id}`)}
                {id === 'clotex-clear' && <span className="block text-[13px] font-medium text-[#68657A]">{t('colors.clearHint')}</span>}
              </Choice>
            );
          })}
        </div>
      </Section>

      <details className="rounded-[12px] border border-[#E5E3EB] bg-white">
        <summary className="flex min-h-12 cursor-pointer items-center px-4 text-sm font-bold text-[#242333] sm:px-5">{t('more')}</summary>
        <div className="grid grid-cols-1 gap-5 px-4 pb-5 sm:px-5 md:grid-cols-2">
          <div>
            <p className="mb-2 text-sm font-semibold text-[#242333]">{t('density')}</p>
            <div className="grid grid-cols-2 gap-2.5">{(['comfortable', 'compact'] as TableDensity[]).map((id) => <Choice key={id} testId={`settings-density-${id}`} on={p.tableDensity === id} onPick={() => p.setTableDensity(id)}>{t(`density.${id}`)}</Choice>)}</div>
          </div>
          <div>
            <p className="mb-2 text-sm font-semibold text-[#242333]">{t('cartela')}</p>
            <div className="grid grid-cols-2 gap-2.5">{(['cards', 'table'] as CartelaViewMode[]).map((id) => <Choice key={id} testId={`settings-cartela-view-${id}`} on={p.cartelaViewMode === id} onPick={() => p.setCartelaViewMode(id)}>{t(`cartela.${id}`)}</Choice>)}</div>
          </div>
          <label className="text-sm font-semibold text-[#242333]">{t('weight')}<input type="range" min={300} max={700} step={10} value={p.fontWeight} onChange={(e) => p.setFontWeight(Number(e.target.value))} className="mt-2 block w-full accent-[#54349A]" /></label>
          <label className="text-sm font-semibold text-[#242333]">{t('spacing')}<input type="range" min={-0.04} max={0.09} step={0.005} value={p.letterSpacingEm} onChange={(e) => p.setLetterSpacingEm(Number(e.target.value))} className="mt-2 block w-full accent-[#54349A]" /></label>
        </div>
      </details>
    </div>
  );
};
