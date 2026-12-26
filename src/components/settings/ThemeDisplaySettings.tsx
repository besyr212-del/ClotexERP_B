import React, { useMemo, useState } from 'react';
import {
  Check,
  Columns3,
  LayoutGrid,
  MonitorSmartphone,
  Pin,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Table2,
  Type,
  Weight,
  X,
} from 'lucide-react';
import {
  ARABIC_FONT_LABELS,
  FONT_CSS_STACK,
  THEME_CSS_VARS,
  THEME_META,
  type ArabicFontId,
  type NavMode,
  type TableDensity,
  type ThemePresetId,
} from '../../theme/themeTokens';
import {
  DEFAULT_UI_PREFERENCES,
  useUiPreferences,
  type CartelaViewMode,
  type UiPreferencesData,
} from '../../theme/uiPreferencesStore';
import { usePermissions } from '../../hooks/usePermissions';
import { getBranchCurrencyBadge } from '../navigation/navCatalogGroups';
import { useToast } from '../NonBlockingToast';

const FONT_IDS = Object.keys(ARABIC_FONT_LABELS) as ArabicFontId[];
const THEME_IDS = Object.keys(THEME_META) as ThemePresetId[];

export const ThemeDisplaySettings = () => {
  const { user } = usePermissions();
  const { showToast } = useToast();
  const branchBadge = useMemo(() => getBranchCurrencyBadge(user), [user]);

  const savedPresetId = useUiPreferences((s) => s.presetId);
  const savedNavMode = useUiPreferences((s) => s.navMode);
  const savedSidebarCollapsed = useUiPreferences((s) => s.sidebarCollapsed);
  const savedTableDensity = useUiPreferences((s) => s.tableDensity);
  const savedShowQuickBar = useUiPreferences((s) => s.showQuickBar);
  const savedCartelaViewMode = useUiPreferences((s) => s.cartelaViewMode);
  const savedArabicFontId = useUiPreferences((s) => s.arabicFontId);
  const savedFontWeight = useUiPreferences((s) => s.fontWeight);
  const savedLetterSpacingEm = useUiPreferences((s) => s.letterSpacingEm);
  const applyPreferences = useUiPreferences((s) => s.applyPreferences);
  const resetPreferences = useUiPreferences((s) => s.resetPreferences);

  const savedSnapshot = useMemo<UiPreferencesData>(
    () => ({
      presetId: savedPresetId,
      appearance: 'light',
      navMode: savedNavMode,
      sidebarCollapsed: savedSidebarCollapsed,
      tableDensity: savedTableDensity,
      showQuickBar: savedShowQuickBar,
      cartelaViewMode: savedCartelaViewMode,
      arabicFontId: savedArabicFontId,
      fontWeight: savedFontWeight,
      letterSpacingEm: savedLetterSpacingEm,
    }),
    [
      savedPresetId,
      savedNavMode,
      savedSidebarCollapsed,
      savedTableDensity,
      savedShowQuickBar,
      savedCartelaViewMode,
      savedArabicFontId,
      savedFontWeight,
      savedLetterSpacingEm,
    ]
  );

  const [draft, setDraft] = useState<UiPreferencesData>(savedSnapshot);

  React.useEffect(() => {
    setDraft(savedSnapshot);
  }, [savedSnapshot]);

  const dirty =
    draft.presetId !== savedSnapshot.presetId ||
    draft.navMode !== savedSnapshot.navMode ||
    draft.sidebarCollapsed !== savedSnapshot.sidebarCollapsed ||
    draft.tableDensity !== savedSnapshot.tableDensity ||
    draft.showQuickBar !== savedSnapshot.showQuickBar ||
    draft.cartelaViewMode !== savedSnapshot.cartelaViewMode ||
    draft.arabicFontId !== savedSnapshot.arabicFontId ||
    draft.fontWeight !== savedSnapshot.fontWeight ||
    draft.letterSpacingEm !== savedSnapshot.letterSpacingEm;

  const previewVars = THEME_CSS_VARS[draft.presetId].light;

  const handleApplyAndSave = () => {
    applyPreferences(draft);
    showToast({ type: 'success', message: 'تم تطبيق وحفظ إعدادات المظهر والتنقل لهذا المستخدم.' });
  };

  const handleCancel = () => {
    setDraft(savedSnapshot);
    showToast({ type: 'info', message: 'تم التراجع عن التغييرات غير المحفوظة.' });
  };

  const handleResetDefault = () => {
    const next = { ...DEFAULT_UI_PREFERENCES };
    setDraft(next);
    resetPreferences();
    showToast({ type: 'success', message: 'تمت استعادة الإعدادات الافتراضية (كلوتكس الفاتح).' });
  };

  return (
    <div className="space-y-6" dir="rtl" data-testid="appearance-settings-panel">
      {/* الترويسة وشريط الإجراءات */}
      <div className="flex flex-col gap-4 rounded-[12px] border border-[#E5E3EB] bg-white p-4 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:p-5">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-2 text-lg font-bold text-[#242333]">
            <SlidersHorizontal className="h-5 w-5 shrink-0 text-[#54349A]" />
            المظهر والتنقل
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-[#68657A]">
            إعدادات خاصة بحسابك وفرعك الحالي على هذا المتصفح — لا تؤثر على بقية المستخدمين أو البيانات المحاسبية.
          </p>
        </div>

        <div className="grid w-full grid-cols-2 gap-2.5 sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:justify-end sm:gap-2.5">
          <button
            type="button"
            data-testid="appearance-save-btn"
            onClick={handleApplyAndSave}
            className="col-span-2 inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] bg-[#54349A] px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-[#462A84] sm:order-3 sm:col-span-1 sm:py-2"
          >
            <Save className="h-3.5 w-3.5 shrink-0" />
            تطبيق وحفظ
          </button>
          <button
            type="button"
            data-testid="appearance-cancel-btn"
            disabled={!dirty}
            onClick={handleCancel}
            className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] border border-[#E5E3EB] bg-white px-3.5 py-2.5 text-xs font-semibold text-[#4C495E] transition hover:bg-[#F4F3F8] disabled:opacity-45 sm:order-2 sm:py-2"
          >
            <X className="h-3.5 w-3.5 shrink-0" />
            إلغاء
          </button>
          <button
            type="button"
            data-testid="appearance-reset-btn"
            onClick={handleResetDefault}
            className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] border border-[#E5E3EB] bg-white px-3.5 py-2.5 text-xs font-semibold text-[#4C495E] transition hover:bg-[#F4F3F8] sm:order-1 sm:py-2"
          >
            <RotateCcw className="h-3.5 w-3.5 shrink-0" />
            استعادة الافتراضي
          </button>
        </div>
      </div>

      {/* المعاينة الحية */}
      <section
        data-testid="theme-live-preview"
        className="overflow-hidden rounded-[12px] border border-[#E5E3EB] bg-white"
      >
        <div className="flex items-center justify-between border-b border-[#EFEDF4] bg-[#F8F8FA] px-5 py-3">
          <span className="text-xs font-bold text-[#242333]">معاينة حية قبل الحفظ</span>
          <span className="rounded-full border border-[#E5E3EB] bg-white px-2.5 py-0.5 text-[10px] font-semibold text-[#68657A]">
            {draft.navMode === 'top' ? 'شريط علوي' : draft.sidebarCollapsed ? 'جانبي مصغّر (أيقونات)' : 'جانبي كامل'} ·{' '}
            {draft.tableDensity === 'compact' ? 'جداول مختصرة' : 'جداول مريحة'}
          </span>
        </div>

        <div className="p-4 sm:p-5" style={{ backgroundColor: previewVars['--page-bg'] }}>
          <div
            className="overflow-hidden rounded-[12px] border shadow-xs"
            style={{
              backgroundColor: '#FFFFFF',
              borderColor: previewVars['--border-default'],
              fontFamily: FONT_CSS_STACK[draft.arabicFontId],
              fontWeight: draft.fontWeight,
              letterSpacing: `${draft.letterSpacingEm}em`,
            }}
          >
            {/* شريط علوي مصغّر */}
            <div
              className="flex h-11 items-center justify-between border-b px-3"
              style={{ borderColor: previewVars['--border-default'] }}
            >
              <div className="flex items-center gap-2">
                <span
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[10px] font-bold text-white"
                  style={{ backgroundColor: previewVars['--ui-accent'] }}
                >
                  C
                </span>
                {draft.navMode === 'top' && (
                  <div className="hidden items-center gap-1 sm:flex">
                    {['المخزون', 'المبيعات', 'المشتريات', 'المالية'].map((lbl, idx) => (
                      <span
                        key={lbl}
                        className="rounded-md px-2 py-0.5 text-[11px] font-semibold"
                        style={
                          idx === 1
                            ? { backgroundColor: previewVars['--ui-accent-soft-bg'], color: previewVars['--ui-accent'] }
                            : { color: previewVars['--text-muted'] }
                        }
                      >
                        {lbl}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <span
                className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold cx-tabular"
                style={{
                  borderColor: previewVars['--border-default'],
                  color: previewVars['--text-primary'],
                  backgroundColor: '#FFFFFF',
                }}
              >
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: branchBadge.isEgypt ? '#B48B43' : previewVars['--ui-accent'] }}
                />
                {branchBadge.text}
              </span>
            </div>

            {/* شريط التثبيت السريع المصغّر */}
            {draft.showQuickBar && (
              <div
                className="flex items-center gap-1.5 border-b px-3 py-1.5"
                style={{ borderColor: previewVars['--border-subtle'], backgroundColor: '#FCFBFE' }}
              >
                <Pin className="h-3 w-3" style={{ color: previewVars['--ui-accent'] }} />
                {['فواتير البيع', 'دفتر اليومية', 'مكتبة الكارتيلات'].map((chip) => (
                  <span
                    key={chip}
                    className="rounded-full border px-2 py-0.5 text-[10px] font-medium"
                    style={{
                      borderColor: previewVars['--border-default'],
                      color: previewVars['--text-primary'],
                      backgroundColor: '#FFFFFF',
                    }}
                  >
                    {chip}
                  </span>
                ))}
              </div>
            )}

            {/* جسم المعاينة: جانبي (إن اختير) + صف جدول مالي */}
            <div className="flex min-h-[116px]">
              {draft.navMode === 'side' && (
                <div
                  className={`shrink-0 border-e p-2 ${draft.sidebarCollapsed ? 'w-11' : 'w-36'}`}
                  style={{ borderColor: previewVars['--border-default'], backgroundColor: '#FFFFFF' }}
                >
                  {['المخزون', 'المبيعات', 'المالية'].map((lbl, i) => (
                    <div
                      key={lbl}
                      className="mb-1 flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[10px] font-semibold"
                      style={
                        i === 1
                          ? { backgroundColor: previewVars['--ui-accent-soft-bg'], color: previewVars['--ui-accent'] }
                          : { color: previewVars['--text-muted'] }
                      }
                    >
                      <span
                        className="h-2 w-2 shrink-0 rounded-sm"
                        style={{ backgroundColor: i === 1 ? previewVars['--ui-accent'] : previewVars['--border-default'] }}
                      />
                      {!draft.sidebarCollapsed && <span className="truncate">{lbl}</span>}
                    </div>
                  ))}
                </div>
              )}

              <div className="flex-1 p-3">
                <table className="w-full text-right text-xs">
                  <thead style={{ backgroundColor: previewVars['--surface-table-header'] }}>
                    <tr style={{ color: previewVars['--text-muted'] }}>
                      <th className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'} font-semibold`}>رقم الفاتورة</th>
                      <th className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'} font-semibold`}>العميل</th>
                      <th className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'} font-semibold`}>الحالة</th>
                      <th className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'} text-left font-semibold`}>الإجمالي</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-t" style={{ borderColor: previewVars['--border-subtle'] }}>
                      <td
                        className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'} font-mono font-bold cx-tabular`}
                        style={{ color: previewVars['--ui-accent'] }}
                      >
                        FB0000028
                      </td>
                      <td
                        className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'} font-semibold`}
                        style={{ color: previewVars['--text-primary'] }}
                      >
                        عميل تجريبي — {branchBadge.branchLabel}
                      </td>
                      <td className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'}`}>
                        <span className="inline-block rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                          معتمدة
                        </span>
                      </td>
                      <td
                        className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'} text-left font-bold cx-tabular`}
                        style={{ color: previewVars['--text-primary'] }}
                        dir="ltr"
                      >
                        1,245.50 {branchBadge.currencyCode}
                      </td>
                    </tr>
                    <tr className="border-t" style={{ borderColor: previewVars['--border-subtle'] }}>
                      <td
                        className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'} font-mono font-bold cx-tabular`}
                        style={{ color: previewVars['--ui-accent'] }}
                      >
                        FB0000029
                      </td>
                      <td
                        className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'} font-semibold`}
                        style={{ color: previewVars['--text-primary'] }}
                      >
                        مسودة قيد التسعير
                      </td>
                      <td className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'}`}>
                        <span
                          className="inline-block rounded-full border px-2 py-0.5 text-[10px] font-semibold"
                          style={{
                            borderColor: previewVars['--ui-accent-border'],
                            backgroundColor: previewVars['--ui-accent-soft-bg'],
                            color: previewVars['--ui-accent'],
                          }}
                        >
                          مسودة
                        </span>
                      </td>
                      <td
                        className={`px-3 ${draft.tableDensity === 'compact' ? 'py-1.5' : 'py-2.5'} text-left font-bold cx-tabular`}
                        style={{ color: previewVars['--text-primary'] }}
                        dir="ltr"
                      >
                        480.00 {branchBadge.currencyCode}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* اختيار القالب (قالبان فاتحان مضبوطان فقط — بدون ثيم داكن) */}
      <section className="rounded-[12px] border border-[#E5E3EB] bg-white overflow-hidden">
        <div className="flex items-center gap-2 border-b border-[#EFEDF4] bg-[#F8F8FA] px-5 py-3">
          <MonitorSmartphone className="h-4 w-4 text-[#54349A]" />
          <h4 className="text-sm font-bold text-[#242333]">القوالب المعتمدة (الوضع الفاتح)</h4>
        </div>
        <div className="grid grid-cols-1 gap-4 p-5 md:grid-cols-2">
          {THEME_IDS.map((id) => {
            const meta = THEME_META[id];
            const selected = draft.presetId === id;
            return (
              <button
                key={id}
                type="button"
                data-testid={`theme-preset-${id}`}
                onClick={() => setDraft((d) => ({ ...d, presetId: id }))}
                className={`relative flex flex-col overflow-hidden rounded-[12px] border-2 text-right transition ${
                  selected
                    ? 'border-[#54349A] ring-2 ring-[#54349A]/15'
                    : 'border-[#E5E3EB] hover:border-[#D9CEF0]'
                }`}
              >
                <div className="h-12 w-full" style={{ background: meta.previewGradient }} aria-hidden />
                <div className="flex flex-1 flex-col gap-2 bg-white p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-[#242333]">{meta.labelAr}</span>
                    {selected && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[#F4F1FA] px-2 py-0.5 text-[11px] font-semibold text-[#54349A]">
                        <Check className="h-3 w-3" />
                        مُختار
                      </span>
                    )}
                  </div>
                  <p className="text-xs leading-relaxed text-[#68657A]">{meta.descriptionAr}</p>
                  <div className="mt-auto flex items-center gap-1.5 pt-2">
                    {[meta.bgHex, meta.cardHex, meta.borderHex, meta.textHex, meta.accentHex, meta.goldHex].map((hex) => (
                      <span
                        key={hex}
                        title={hex}
                        className="h-4 w-4 rounded-full border border-black/10"
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* التنقل والكثافة وشريط الاختصارات */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-[12px] border border-[#E5E3EB] bg-white p-5 space-y-4">
          <div className="flex items-center gap-2">
            <LayoutGrid className="h-4 w-4 text-[#54349A]" />
            <h4 className="text-sm font-bold text-[#242333]">وضع التنقل</h4>
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            {([
              { id: 'top', label: 'شريط علوي (افتراضي)', desc: 'سطر زجاجي موحّد بـ 6 قوائم' },
              { id: 'side', label: 'شريط جانبي (يمين)', desc: 'قائمة يمنى قابلة للطيّ في RTL' },
            ] as { id: NavMode; label: string; desc: string }[]).map((opt) => {
              const selected = draft.navMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`settings-nav-mode-${opt.id}`}
                  onClick={() => setDraft((d) => ({ ...d, navMode: opt.id }))}
                  className={`rounded-[10px] border-2 p-3 text-right transition ${
                    selected ? 'border-[#54349A] bg-[#F4F1FA]' : 'border-[#E5E3EB] bg-white hover:border-[#D9CEF0]'
                  }`}
                >
                  <p className="text-xs font-bold text-[#242333]">{opt.label}</p>
                  <p className="mt-0.5 text-[11px] text-[#68657A]">{opt.desc}</p>
                </button>
              );
            })}
          </div>

          {draft.navMode === 'side' && (
            <label className="flex cursor-pointer items-center justify-between rounded-[9px] border border-[#EFEDF4] bg-[#F8F8FA] px-3 py-2.5 text-xs font-semibold text-[#242333]">
              <span className="flex items-center gap-2">
                <Columns3 className="h-4 w-4 text-[#54349A]" />
                طيّ الشريط الجانبي افتراضياً (أيقونات فقط)
              </span>
              <input
                type="checkbox"
                checked={draft.sidebarCollapsed}
                onChange={(e) => setDraft((d) => ({ ...d, sidebarCollapsed: e.target.checked }))}
                className="h-4 w-4 accent-[#54349A]"
              />
            </label>
          )}

          <label className="flex cursor-pointer items-center justify-between rounded-[9px] border border-[#EFEDF4] bg-[#F8F8FA] px-3 py-2.5 text-xs font-semibold text-[#242333]">
            <span className="flex items-center gap-2">
              <Pin className="h-4 w-4 text-[#54349A]" />
              إظهار شريط الاختصارات المثبّتة أسفل الترويسة
            </span>
            <input
              type="checkbox"
              data-testid="settings-show-quick-bar"
              checked={draft.showQuickBar}
              onChange={(e) => setDraft((d) => ({ ...d, showQuickBar: e.target.checked }))}
              className="h-4 w-4 accent-[#54349A]"
            />
          </label>
        </section>

        <section className="rounded-[12px] border border-[#E5E3EB] bg-white p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Table2 className="h-4 w-4 text-[#54349A]" />
            <h4 className="text-sm font-bold text-[#242333]">كثافة الجداول</h4>
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            {([
              { id: 'comfortable', label: 'مريح (افتراضي)', desc: 'مسافات صفوف واسعة للقراءة السهلة' },
              { id: 'compact', label: 'مختصر', desc: 'عدد صفوف أكثر في الشاشة الواحدة' },
            ] as { id: TableDensity; label: string; desc: string }[]).map((opt) => {
              const selected = draft.tableDensity === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`settings-density-${opt.id}`}
                  onClick={() => setDraft((d) => ({ ...d, tableDensity: opt.id }))}
                  className={`rounded-[10px] border-2 p-3 text-right transition ${
                    selected ? 'border-[#54349A] bg-[#F4F1FA]' : 'border-[#E5E3EB] bg-white hover:border-[#D9CEF0]'
                  }`}
                >
                  <p className="text-xs font-bold text-[#242333]">{opt.label}</p>
                  <p className="mt-0.5 text-[11px] text-[#68657A]">{opt.desc}</p>
                </button>
              );
            })}
          </div>

          <div className="rounded-[9px] border border-[#EFEDF4] bg-[#F8F8FA] px-3 py-2.5 text-[11px] text-[#68657A]">
            يُطبَّق ضبط الكثافة تلقائياً على جميع جداول النظام مع تثبيت محاذاة الأرقام المالية (<code className="font-mono">tabular-nums</code>).
          </div>

          <div className="border-t border-[#EFEDF4] pt-4 space-y-2.5">
            <div className="flex items-center gap-2">
              <LayoutGrid className="h-4 w-4 text-[#54349A]" />
              <h4 className="text-sm font-bold text-[#242333]">عرض مكتبة الكارتيلات</h4>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {([
                { id: 'cards', label: 'كروت الستيكر (الافتراضي)', desc: 'معاينة اللصاقة 80×50 بنسبة أصلية مع حالة الربط والتوفر' },
                { id: 'table', label: 'جدول كثيف', desc: 'صفوف مضغوطة سريعة للمراجعة الجماعية والتحديد' },
              ] as { id: CartelaViewMode; label: string; desc: string }[]).map((opt) => {
                const selected = draft.cartelaViewMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    data-testid={`settings-cartela-view-${opt.id}`}
                    onClick={() => setDraft((d) => ({ ...d, cartelaViewMode: opt.id }))}
                    className={`rounded-[10px] border-2 p-3 text-right transition ${
                      selected ? 'border-[#54349A] bg-[#F4F1FA]' : 'border-[#E5E3EB] bg-white hover:border-[#D9CEF0]'
                    }`}
                  >
                    <p className="text-xs font-bold text-[#242333]">{opt.label}</p>
                    <p className="mt-0.5 text-[11px] text-[#68657A]">{opt.desc}</p>
                  </button>
                );
              })}
            </div>
          </div>
        </section>
      </div>

      {/* الخط العربي والوزن والتباعد */}
      <section className="rounded-[12px] border border-[#E5E3EB] bg-white overflow-hidden">
        <div className="flex items-center gap-2 border-b border-[#EFEDF4] bg-[#F8F8FA] px-5 py-3">
          <Type className="h-4 w-4 text-[#54349A]" />
          <h4 className="text-sm font-bold text-[#242333]">الخط العربي والوضوح</h4>
        </div>
        <div className="space-y-5 p-5">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 md:grid-cols-4">
            {FONT_IDS.map((fid) => (
              <button
                key={fid}
                type="button"
                onClick={() => setDraft((d) => ({ ...d, arabicFontId: fid }))}
                className={`rounded-[9px] border-2 px-3 py-2.5 text-right text-xs font-semibold transition ${
                  draft.arabicFontId === fid
                    ? 'border-[#54349A] bg-[#F4F1FA] text-[#54349A]'
                    : 'border-[#E5E3EB] bg-white text-[#242333] hover:border-[#D9CEF0]'
                }`}
              >
                {ARABIC_FONT_LABELS[fid]}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            <div className="space-y-2">
              <label className="flex items-center gap-1.5 text-xs font-semibold text-[#242333]">
                <Weight className="h-3.5 w-3.5 text-[#54349A]" />
                سمك الخط ({draft.fontWeight})
              </label>
              <input
                type="range"
                min={300}
                max={700}
                step={10}
                value={draft.fontWeight}
                onChange={(e) => setDraft((d) => ({ ...d, fontWeight: Number(e.target.value) }))}
                className="w-full accent-[#54349A]"
              />
            </div>
            <div className="space-y-2">
              <label className="flex items-center gap-1.5 text-xs font-semibold text-[#242333]">
                <Type className="h-3.5 w-3.5 text-[#54349A]" />
                تباعد الأحرف ({draft.letterSpacingEm >= 0 ? '+' : ''}{draft.letterSpacingEm.toFixed(3)}em)
              </label>
              <input
                type="range"
                min={-0.04}
                max={0.09}
                step={0.005}
                value={draft.letterSpacingEm}
                onChange={(e) => setDraft((d) => ({ ...d, letterSpacingEm: Number(e.target.value) }))}
                className="w-full accent-[#54349A]"
              />
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
