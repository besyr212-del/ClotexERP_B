import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  FileText,
  Layers,
  Package,
  Pin,
  ClipboardList,
  PlusCircle,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  ShoppingCart,
  TrendingUp,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { getDashboardSummary, type DashboardSummary } from '../lib/api/reportsApi';
import { usePermissions } from '../hooks/usePermissions';
import { canAccessRoute, canViewModule } from '../lib/permissionNav';
import { MaterialInquiryModal } from '../components/inventory/MaterialInquiryModal';
import { useQuickAccess } from '../hooks/useQuickAccess';
import { useLiveRefresh } from '../lib/liveSync';
import { useDashboardLayout } from '../hooks/useDashboardLayout';
import { DashboardCustomizeModal } from '../components/dashboard/DashboardCustomizeModal';
import { WIDGET_BY_ID } from '../lib/dashboardWidgets';
import { QuickAccessCustomizeModal, labelOf } from '../components/quickAccess/QuickAccessCustomizeModal';
import { iconOf, pathOnly, type QuickItem } from '../lib/quickAccessCatalog';

function numberValue(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(String(value ?? '0').replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function fmtNumber(value: unknown, locale: string, digits = 0): string {
  return numberValue(value).toLocaleString(locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function fmtMoney(value: unknown, locale: string, currency: string): string {
  return `${fmtNumber(value, locale, 2)} ${currency}`;
}

function fmtMoneyByCurrency(rows: { currency_code: string; total: string }[] | undefined, locale: string): string {
  if (!rows || rows.length === 0) return fmtNumber(0, locale, 2);
  return rows.map((r) => `${r.currency_code} ${fmtNumber(r.total, locale, 2)}`).join('\n');
}

export const Dashboard = () => {
  const { t, i18n } = useTranslation(['dashboard', 'common', 'nav']);
  const numberLocale = i18n.language === 'tr' ? 'tr-TR' : 'ar-SY';
  const { user } = usePermissions();
  // حساب مقيَّد: لا يظهر له إلا ما مُنح (اختصارات ومؤشرات وصناديق)، دون طلبات مرفوضة أو أخطاء.
  const canMod = (m: string) => !!user && canViewModule(user, m);

  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const qa = useQuickAccess();
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [inquiryOpen, setInquiryOpen] = useState(false);

  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  /** silent: تحديث تلقائي بلا وميض ولا مسح للأرقام الحالية عند فشل عابر. */
  const loadSummary = async (silent = false) => {
    if (!silent) { setLoading(true); setError(null); }
    try {
      const res = await getDashboardSummary();
      setSummary(res.data); setLastUpdated(new Date()); setError(null);
    } catch (e) {
      if (!silent) { setSummary(null); setError(e instanceof Error ? e.message : t('loadError')); }
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => { void loadSummary(); }, []);
  // التحديث التلقائي عبر آلية البث الحيّ الموحّدة (لا استطلاع دوري): تتحدّث الأرقام فور تغيّر البيانات من أي مستخدم/نافذة.
  useLiveRefresh(['inventory', 'sales', 'treasury', 'reservations', 'customers', 'suppliers', 'purchases'], () => void loadSummary(true), 8000);

  /** المعروض: المسموح بصلاحيات المستخدم فقط، المثبّت أولاً ثم الترتيب اليدوي، مجمّعاً بالمجموعات. */
  const visibleItems = useMemo(() => {
    const ok = !user ? [] : qa.items.filter((i) => canAccessRoute(user, pathOnly(i.path)));
    return [...ok.filter((i) => i.pinned), ...ok.filter((i) => !i.pinned)];
  }, [qa.items, user]);
  const quickGroups = useMemo(() => {
    const m = new Map<string, QuickItem[]>();
    for (const i of visibleItems) { const g = i.group?.trim() || ''; m.set(g, [...(m.get(g) ?? []), i]); }
    return [...m.entries()].sort((a, b) => (a[0] === '' ? -1 : b[0] === '' ? 1 : 0));
  }, [visibleItems]);

  // مؤشرات اللوحة: التخطيط الشخصي (ترتيب/إخفاء) محفوظ في الحساب، ولا يظهر إلا المسموح؛ والخادم يحجب بيانات غير المسموح أصلاً.
  const layout = useDashboardLayout();
  const fmt = useMemo(() => ({ num: (v: unknown, digits = 0) => fmtNumber(v, numberLocale, digits), money: (rows: { currency_code: string; total: string }[] | undefined) => fmtMoneyByCurrency(rows, numberLocale), noData: t('noAttendanceData') as string }), [numberLocale, t]);
  const widgetAllowed = (id: string) => { const w = WIDGET_BY_ID.get(id); return !!w && (Array.isArray(w.module) ? w.module.some(canMod) : canMod(w.module)) && (!w.path || canAccessRoute(user, pathOnly(w.path))); };
  const shownWidgets = useMemo(
    () => layout.widgets.filter((p) => p.visible && widgetAllowed(p.id)).map((p) => WIDGET_BY_ID.get(p.id)!),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layout.widgets, user],
  );
  const cardWidgets = shownWidgets.filter((w) => w.kind === 'card');
  const opWidgets = shownWidgets.filter((w) => w.kind === 'op');
  const panelWidgets = shownWidgets.filter((w) => w.kind === 'panel');
  const cashRows = canMod('treasury.cashboxes') ? (summary?.total_cash_by_currency ?? []) : [];
  const damagedRolls = numberValue(summary?.damaged_or_waste_rolls_count);
  const [dashSettingsOpen, setDashSettingsOpen] = useState(false);

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-black text-slate-950">{t('title')}</h2>
          <p className="mt-1 text-sm text-slate-500">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canMod('inventory.rolls') && (
          <button
            type="button"
            onClick={() => setInquiryOpen(true)}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-black text-white shadow-md shadow-emerald-600/20 transition hover:bg-emerald-700"
          >
            <Search className="h-4 w-4" />
            {t('button.open', { ns: 'materialInquiry' })}
          </button>
          )}
          <button
            type="button"
            onClick={() => void loadSummary()}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-bold text-slate-700 shadow-sm hover:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            {t('refresh')}
          </button>
        </div>
      </div>

      <MaterialInquiryModal open={inquiryOpen} onClose={() => setInquiryOpen(false)} />

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-bold text-amber-900">
          <AlertTriangle className="h-5 w-5" />
          {error}
        </div>
      )}

      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm" data-testid="quick-access">
        <div className="mb-4 flex items-center justify-between border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2">
            <h3 className="text-lg font-black text-slate-900">{t('quickAccess')}</h3>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-bold text-slate-500">{t('shortcutsCount', { count: visibleItems.length })}</span>
          </div>
          <button type="button" data-testid="qa-customize" onClick={() => setIsSettingsOpen(true)} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-sm font-bold text-slate-600 hover:border-indigo-200 hover:bg-indigo-50 hover:text-indigo-700">
            <Settings className="h-4 w-4" />
            {t('customize')}
          </button>
        </div>
        {qa.error && <p className="mb-2 text-xs font-bold text-amber-700">{qa.error}</p>}
        <div className="space-y-3">
          {quickGroups.map(([group, its]) => (
            <div key={group || '_'}>
              {group && <p className="mb-1.5 text-xs font-black text-slate-500" data-testid="qa-group-title">{group}</p>}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
                {its.map((it) => { const Icon = iconOf(it.icon); return (
                  <Link key={it.path} to={it.path} data-testid="qa-tile" className={`relative flex flex-col items-center justify-center gap-2 rounded-xl border p-3 text-center shadow-sm transition ${it.pinned ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100' : 'border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100'}`}>
                    {it.pinned && <Pin className="absolute end-1.5 top-1.5 h-3 w-3" />}
                    <Icon className="h-6 w-6" />
                    <span className="text-sm font-black">{labelOf((k) => t(k) as string, it)}</span>
                  </Link>
                ); })}
              </div>
            </div>
          ))}
          {!qa.loading && visibleItems.length === 0 && <p className="text-sm font-bold text-slate-500">لا اختصارات ظاهرة. اضغط «تخصيص» لإضافة شاشاتك.</p>}
        </div>
      </div>

      <div className="flex items-center justify-between gap-2" data-testid="dash-toolbar">
        <p className="text-xs text-slate-500" data-testid="dash-updated">{lastUpdated ? `آخر تحديث: ${lastUpdated.toLocaleTimeString(numberLocale)} — يتحدّث تلقائياً` : ''}</p>
        <button type="button" data-testid="dash-customize" onClick={() => setDashSettingsOpen(true)} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-sm font-bold text-slate-600 hover:border-indigo-200 hover:bg-indigo-50 hover:text-indigo-700">
          <Settings className="h-4 w-4" />{t('customizeDashboard')}
        </button>
      </div>

      {cardWidgets.length > 0 && (
        <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4" data-testid="dash-cards">
          {cardWidgets.map((w) => {
            const val = loading && !summary ? '...' : w.value!((summary ?? {}) as never, fmt);
            const inner = (
              <>
                <div className={`rounded-2xl p-3 sm:p-4 ${w.bg}`}><w.icon className={`h-5 w-5 sm:h-6 sm:w-6 ${w.color}`} /></div>
                <div>
                  <p className="text-xs font-bold text-slate-500 sm:text-sm">{t(w.labelKey)}</p>
                  <p className={`mt-1 whitespace-pre-line font-black text-slate-950 ${val === fmt.noData ? 'text-sm text-slate-500 sm:text-base' : 'text-xl sm:text-2xl'}`}>{val}</p>
                </div>
              </>
            );
            const cls = 'flex flex-col items-start gap-2 rounded-2xl border border-slate-200 bg-white p-3 shadow-sm sm:flex-row sm:items-center sm:gap-4 sm:p-5';
            return w.path ? <Link key={w.id} to={w.path} data-testid="dash-card" data-widget={w.id} className={`${cls} transition hover:border-indigo-200 hover:shadow-md`}>{inner}</Link> : <div key={w.id} data-testid="dash-card" data-widget={w.id} className={cls}>{inner}</div>;
          })}
        </div>
      )}

      {(opWidgets.length > 0 || panelWidgets.length > 0) && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {opWidgets.length > 0 && (
            <div className={`rounded-2xl border border-slate-200 bg-white p-5 shadow-sm ${panelWidgets.length > 0 ? 'lg:col-span-2' : 'lg:col-span-3'}`} data-testid="dash-ops">
              <h3 className="mb-4 text-lg font-black text-slate-900">{t('operationalIndicators')}</h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {opWidgets.map((w) => (
                  <Link key={w.id} to={w.path!} data-testid="dash-op" data-widget={w.id} className="flex items-center justify-between rounded-xl border border-slate-100 bg-slate-50 px-4 py-3 transition hover:border-indigo-200 hover:bg-indigo-50">
                    <span className="font-bold text-slate-700">{t(w.labelKey)}</span>
                    <span className="font-mono text-lg font-black text-slate-950">{loading && !summary ? '...' : w.value!((summary ?? {}) as never, fmt)}</span>
                  </Link>
                ))}
              </div>
            </div>
          )}
          {panelWidgets.length > 0 && (
            <div className={`space-y-4 ${opWidgets.length === 0 ? 'lg:col-span-3 lg:grid lg:grid-cols-2 lg:gap-4 lg:space-y-0' : ''}`} data-testid="dash-panels">
              {panelWidgets.map((w) => w.id === 'panel.cashboxes' ? (
                <div key={w.id} data-testid="dash-panel" data-widget={w.id} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                  <h3 className="mb-4 text-lg font-black text-slate-900">{t('cashboxBalances')}</h3>
                  {cashRows.length === 0 ? (
                    <div className="rounded-xl bg-slate-50 p-4 text-center text-sm font-bold text-slate-500">{t('noActiveCashboxes')}</div>
                  ) : (
                    <div className="space-y-2">
                      {cashRows.map((row) => (
                        <div key={row.currency_code} className="flex items-center justify-between rounded-xl bg-slate-50 px-4 py-3">
                          <span className="font-black text-slate-700">{row.currency_code}</span>
                          <span className="font-mono text-lg font-black text-emerald-700">{fmtMoney(row.total, numberLocale, row.currency_code)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div key={w.id} data-testid="dash-panel" data-widget={w.id} className={`rounded-2xl border p-5 shadow-sm ${damagedRolls > 0 ? 'border-rose-200 bg-rose-50' : 'border-emerald-200 bg-emerald-50'}`}>
                  <div className="flex items-center gap-3">
                    <AlertTriangle className={`h-6 w-6 ${damagedRolls > 0 ? 'text-rose-600' : 'text-emerald-600'}`} />
                    <div>
                      <p className="text-sm font-bold text-slate-600">{t('damagedRolls')}</p>
                      <p className={`text-2xl font-black ${damagedRolls > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>{loading && !summary ? '...' : fmtNumber(damagedRolls, numberLocale)}</p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {dashSettingsOpen && (
        <DashboardCustomizeModal initial={layout.widgets} allowed={widgetAllowed} onClose={() => setDashSettingsOpen(false)} onSave={layout.save} onReset={layout.reset} />
      )}

      {/* بانر الهوية (الشعار الترويجي) */}
      <div className="relative overflow-hidden rounded-2xl p-6 text-white shadow-md sm:p-8" style={{ background: 'linear-gradient(120deg, #1d0e45 0%, #2e1856 55%, #5b34a3 100%)' }}>
        <svg aria-hidden className="pointer-events-none absolute inset-0 h-full w-full opacity-30" preserveAspectRatio="none" viewBox="0 0 800 120">
          <defs><pattern id="clx-weave" width="16" height="16" patternUnits="userSpaceOnUse"><path d="M0 8h16M8 0v16" stroke="#e8c27a" strokeWidth="0.6" fill="none" /></pattern></defs>
          <rect width="800" height="120" fill="url(#clx-weave)" />
        </svg>
        <p className="relative text-xl font-black sm:text-2xl">{i18n.language === 'tr' ? 'Kumaşımız, işinizin başarısının başlangıcı' : 'قماشنا بداية لنجاح شغلك'}</p>
        <span aria-hidden className="relative mt-2 block h-1 w-24 rounded-full bg-gradient-to-l from-amber-300 to-amber-500" />
      </div>

      {isSettingsOpen && (
        <QuickAccessCustomizeModal user={user} initial={qa.items} onClose={() => setIsSettingsOpen(false)} onSave={qa.save} onReset={qa.reset} />
      )}
    </div>
  );
};
