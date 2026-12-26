import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Pin,
  Receipt,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { getDashboardSummary, type DashboardSummary } from '../lib/api/reportsApi';
import { fetchPricingQueue } from '../lib/api/pricingQueueApi';
import { pendingEditRequests } from '../lib/api/editRequestsApi';
import { listInventoryWaste } from '../lib/api/inventoryWasteApi';
import { getCheckDueSummary } from '../lib/api/checksApi';
import { usePermissions } from '../hooks/usePermissions';
import { canAccessRoute, canViewModule } from '../lib/permissionNav';
import { canApproveUser, canPriceUser } from '../lib/priceAccess';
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

interface PendingActionCapsule {
  key: string;
  label: string;
  count: number;
  to: string;
  icon: React.ComponentType<{ className?: string }>;
  tone: 'violet' | 'amber' | 'rose';
}

export const Dashboard = () => {
  const { t, i18n } = useTranslation(['dashboard', 'common', 'nav']);
  const numberLocale = i18n.language === 'tr' ? 'tr-TR' : 'ar-SY';
  const { user } = usePermissions();
  const canMod = (m: string) => !!user && canViewModule(user, m);

  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const qa = useQuickAccess();
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [inquiryOpen, setInquiryOpen] = useState(false);

  // كبسولات «ما ينتظر إجراءك» (مفلترة حسب صلاحيات المستخدم ومصنّفة حسب نوع المستند وحالته ليطابق كل عداد شاشته تماماً)
  const [pricingCounts, setPricingCounts] = useState({ sales: 0, purchase: 0, externalPending: 0, externalPriced: 0, returns: 0 });
  const [approvalsCount, setApprovalsCount] = useState(0);
  const [wasteCount, setWasteCount] = useState(0);
  const [checksDueCount, setChecksDueCount] = useState(0);

  const mayPriceSales = canPriceUser(user, 'sales.invoices');
  const mayPricePurchases = canPriceUser(user, 'purchases.invoices');
  const mayPrice = mayPriceSales || mayPricePurchases;
  const mayApproveWaste = canApproveUser(user, 'inventory.waste');
  const mayChecks = canMod('treasury.checks') || canMod('treasury.cashboxes');

  const loadPendingActions = async () => {
    const tasks: Promise<void>[] = [];
    if (mayPrice) {
      tasks.push(
        fetchPricingQueue()
          .then((r) => {
            let sales = 0;
            let purchase = 0;
            const pendingDocs = new Set<string>();
            const pricedDocs = new Set<string>();
            let returns = 0;
            for (const it of r.items) {
              if (it.kind === 'SALES') sales += 1;
              else if (it.kind === 'PURCHASE') purchase += 1;
              else if (it.kind === 'EXTERNAL') {
                const key = it.docKey ?? it.id;
                const hasCounts = typeof it.pendingCount === 'number' || typeof it.pricedCount === 'number';
                if (hasCounts) {
                  if ((it.pendingCount ?? 0) > 0) pendingDocs.add(key);
                  if ((it.pricedCount ?? 0) > 0) pricedDocs.add(key);
                } else if (String(it.label ?? '').includes('بانتظار الفوترة')) {
                  pricedDocs.add(key);
                } else {
                  pendingDocs.add(key);
                }
              }
              else if (it.kind === 'RETURN') returns += 1;
            }
            setPricingCounts({
              sales,
              purchase,
              externalPending: pendingDocs.size,
              externalPriced: pricedDocs.size,
              returns,
            });
          })
          .catch(() => setPricingCounts({ sales: 0, purchase: 0, externalPending: 0, externalPriced: 0, returns: 0 }))
      );
    } else {
      setPricingCounts({ sales: 0, purchase: 0, externalPending: 0, externalPriced: 0, returns: 0 });
    }
    if (user) {
      tasks.push(
        pendingEditRequests()
          .then((r) => setApprovalsCount(r.length))
          .catch(() => setApprovalsCount(0))
      );
    }
    if (mayApproveWaste) {
      tasks.push(
        listInventoryWaste({ status: 'DRAFT', page: 1, pageSize: 1 })
          .then((r) => setWasteCount(Number((r as { total?: number }).total ?? r.data?.length ?? 0)))
          .catch(() => setWasteCount(0))
      );
    } else {
      setWasteCount(0);
    }
    if (mayChecks) {
      tasks.push(
        getCheckDueSummary()
          .then((r) => setChecksDueCount((r.data?.overdue ?? 0) + (r.data?.dueSoon ?? 0)))
          .catch(() => setChecksDueCount(0))
      );
    } else {
      setChecksDueCount(0);
    }
    await Promise.allSettled(tasks);
  };

  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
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

  useEffect(() => {
    void loadSummary();
    void loadPendingActions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mayPrice, mayApproveWaste, mayChecks, user?.id]);

  useLiveRefresh(
    ['inventory', 'sales', 'treasury', 'reservations', 'customers', 'suppliers', 'purchases'],
    () => {
      void loadSummary(true);
      void loadPendingActions();
    },
    8000
  );

  const pendingCapsules = useMemo<PendingActionCapsule[]>(() => {
    const out: PendingActionCapsule[] = [];
    if (mayPriceSales && pricingCounts.sales > 0 && canAccessRoute(user, '/invoices/sales')) {
      out.push({
        key: 'pricing-sales',
        label: 'فواتير بيع بانتظار التسعير',
        count: pricingCounts.sales,
        to: '/invoices/sales?wf=NEEDS_PRICING',
        icon: Receipt,
        tone: 'violet',
      });
    }
    if (mayPricePurchases && pricingCounts.purchase > 0 && canAccessRoute(user, '/invoices/purchases')) {
      out.push({
        key: 'pricing-purchases',
        label: 'فواتير شراء بانتظار التسعير',
        count: pricingCounts.purchase,
        to: '/invoices/purchases?pricing=WAITING',
        icon: Receipt,
        tone: 'violet',
      });
    }
    if (mayPricePurchases && pricingCounts.externalPending > 0 && canAccessRoute(user, '/purchases/external-billing')) {
      out.push({
        key: 'pricing-external-pending',
        label: 'مصنعية بانتظار التسعير',
        count: pricingCounts.externalPending,
        to: '/purchases/external-billing?status=PENDING',
        icon: Receipt,
        tone: 'amber',
      });
    }
    if (mayPricePurchases && pricingCounts.externalPriced > 0 && canAccessRoute(user, '/purchases/external-billing')) {
      out.push({
        key: 'pricing-external-priced',
        label: 'مصنعية مسعّرة بانتظار الفوترة',
        count: pricingCounts.externalPriced,
        to: '/purchases/external-billing?status=PRICED',
        icon: Receipt,
        tone: 'violet',
      });
    }
    if (mayPriceSales && pricingCounts.returns > 0 && canAccessRoute(user, '/invoices/returns')) {
      out.push({
        key: 'pricing-returns',
        label: 'مرتجعات بانتظار التسعير',
        count: pricingCounts.returns,
        to: '/invoices/returns',
        icon: Receipt,
        tone: 'amber',
      });
    }
    if (approvalsCount > 0 && canAccessRoute(user, '/approvals-center')) {
      out.push({
        key: 'approvals',
        label: 'طلبات إذن تعديل',
        count: approvalsCount,
        to: '/approvals-center',
        icon: ClipboardCheck,
        tone: 'violet',
      });
    }
    if (mayApproveWaste && wasteCount > 0 && canAccessRoute(user, '/inventory/depreciation')) {
      out.push({
        key: 'waste',
        label: 'مسودات إهلاك للاعتماد',
        count: wasteCount,
        to: '/inventory/depreciation',
        icon: Trash2,
        tone: 'rose',
      });
    }
    if (mayChecks && checksDueCount > 0 && canAccessRoute(user, '/treasury/checks-vault')) {
      out.push({
        key: 'checks',
        label: 'شيكات مستحقة أو متأخرة',
        count: checksDueCount,
        to: '/treasury/checks-vault',
        icon: Clock,
        tone: 'amber',
      });
    }
    return out;
  }, [mayPriceSales, mayPricePurchases, pricingCounts, approvalsCount, mayApproveWaste, wasteCount, mayChecks, checksDueCount, user]);

  const visibleItems = useMemo(() => {
    const ok = !user ? [] : qa.items.filter((i) => canAccessRoute(user, pathOnly(i.path)));
    return [...ok.filter((i) => qa.isBarPinned(i.path)), ...ok.filter((i) => !qa.isBarPinned(i.path))];
  }, [qa.items, qa.isBarPinned, user]);
  const quickGroups = useMemo(() => {
    const m = new Map<string, QuickItem[]>();
    for (const i of visibleItems) {
      const g = i.group?.trim() || '';
      m.set(g, [...(m.get(g) ?? []), i]);
    }
    return [...m.entries()].sort((a, b) => (a[0] === '' ? -1 : b[0] === '' ? 1 : 0));
  }, [visibleItems]);

  const layout = useDashboardLayout();
  const fmt = useMemo(
    () => ({
      num: (v: unknown, digits = 0) => fmtNumber(v, numberLocale, digits),
      money: (rows: { currency_code: string; total: string }[] | undefined) => fmtMoneyByCurrency(rows, numberLocale),
      noData: t('noAttendanceData') as string,
    }),
    [numberLocale, t]
  );
  const widgetAllowed = (id: string) => {
    const w = WIDGET_BY_ID.get(id);
    return !!w && (Array.isArray(w.module) ? w.module.some(canMod) : canMod(w.module)) && (!w.path || canAccessRoute(user, pathOnly(w.path)));
  };
  const shownWidgets = useMemo(
    () => layout.widgets.filter((p) => p.visible && widgetAllowed(p.id)).map((p) => WIDGET_BY_ID.get(p.id)!),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layout.widgets, user]
  );
  const cardWidgets = shownWidgets.filter((w) => w.kind === 'card');
  const opWidgets = shownWidgets.filter((w) => w.kind === 'op');
  const panelWidgets = shownWidgets.filter((w) => w.kind === 'panel');
  const cashRows = canMod('treasury.cashboxes') ? (summary?.total_cash_by_currency ?? []) : [];
  const damagedRolls = numberValue(summary?.damaged_or_waste_rolls_count);
  const [dashSettingsOpen, setDashSettingsOpen] = useState(false);

  const capsuleToneCls = (tone: PendingActionCapsule['tone']) => {
    if (tone === 'rose') return 'border-rose-200 bg-rose-50/70 text-rose-800 hover:bg-rose-100/70';
    if (tone === 'amber') return 'border-amber-200 bg-amber-50/70 text-amber-800 hover:bg-amber-100/70';
    return 'border-[#D9CEF0] bg-[#F4F1FA] text-[#3D2275] hover:bg-[#EAE3F6]';
  };

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      {/* رأس الصفحة */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-[#242333] sm:text-2xl">{t('title')}</h2>
          <p className="mt-0.5 text-xs text-[#68657A] sm:text-sm">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canMod('inventory.rolls') && (
            <button
              type="button"
              data-testid="material-inquiry-btn"
              onClick={() => setInquiryOpen(true)}
              className="inline-flex items-center gap-2 rounded-[9px] bg-[var(--ui-accent)] px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-[var(--ui-accent-hover)] sm:text-sm"
            >
              <Search className="h-4 w-4" />
              {t('button.open', { ns: 'materialInquiry' })}
            </button>
          )}
          <button
            type="button"
            onClick={() => { void loadSummary(); void loadPendingActions(); }}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-[9px] border border-[var(--border-default)] bg-white px-3.5 py-2 text-xs font-semibold text-[#242333] transition hover:bg-[#F4F3F8] disabled:opacity-60 sm:text-sm"
          >
            <RefreshCw className={`h-4 w-4 text-[#68657A] ${loading ? 'animate-spin' : ''}`} />
            {t('refresh')}
          </button>
        </div>
      </div>

      {/* شريط كبسولات «ما ينتظر إجراءك» */}
      <section
        data-testid="pending-actions-strip"
        className="rounded-[12px] border border-[var(--border-default)] bg-white px-4 py-3"
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex shrink-0 items-center gap-1.5 text-xs font-bold text-[#242333]">
            {pendingCapsules.length > 0 ? (
              <ShieldAlert className="h-4 w-4 text-[#54349A]" />
            ) : (
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
            )}
            <span>ما ينتظر إجراءك</span>
          </div>

          {pendingCapsules.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              {pendingCapsules.map((cap) => {
                const Icon = cap.icon;
                return (
                  <Link
                    key={cap.key}
                    to={cap.to}
                    data-testid={`pending-capsule-${cap.key}`}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition ${capsuleToneCls(cap.tone)}`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span>{cap.label}</span>
                    <span className="rounded-full bg-white/90 px-1.5 py-0.5 text-[10px] font-bold cx-tabular">
                      {cap.count}
                    </span>
                  </Link>
                );
              })}
            </div>
          ) : (
            <span className="text-xs text-[#68657A]">لا توجد إجراءات معلّقة حالياً ضمن صلاحياتك.</span>
          )}
        </div>
      </section>

      <MaterialInquiryModal open={inquiryOpen} onClose={() => setInquiryOpen(false)} />

      {error && (
        <div className="flex items-center gap-2 rounded-[12px] border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-900">
          <AlertTriangle className="h-4.5 w-4.5 shrink-0" />
          {error}
        </div>
      )}

      {/* بطاقة الوصول السريع */}
      <div className="rounded-[12px] border border-[var(--border-default)] bg-white p-4" data-testid="quick-access">
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-[#242333] sm:text-base">{t('quickAccess')}</h3>
              <span className="rounded-full bg-[#F4F3F8] px-2 py-0.5 text-[11px] font-semibold text-[#68657A] cx-tabular">
                {t('shortcutsCount', { count: visibleItems.length })}
              </span>
              <span
                data-testid="qa-bar-pinned-count"
                className="inline-flex items-center gap-1 rounded-full border border-[#D9CEF0] bg-[#F4F1FA] px-2 py-0.5 text-[11px] font-semibold text-[#54349A] cx-tabular"
              >
                <Pin className="h-3 w-3" />
                مُثبّت بالشريط: {visibleItems.filter((i) => qa.isBarPinned(i.path)).length}
              </span>
            </div>
            <p className="mt-1 text-[11px] text-[#68657A]">
              الشريط العلوي يعرض المثبّتة فقط، بينما تضم هذه اللوحة جميع اختصاراتك — إزالة عنصر من الشريط لا تحذفه من اللوحة.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void qa.reset()}
              data-testid="qa-reset-default"
              title="إعادة ضبط شريط المثبّتات العلوي ولوحة الوصول السريع للافتراضي"
              className="inline-flex items-center gap-1 rounded-[9px] border border-[var(--border-default)] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#68657A] transition hover:bg-[#F4F3F8] hover:text-[#242333]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              إعادة الضبط للافتراضي
            </button>
            <button
              type="button"
              data-testid="qa-customize"
              onClick={() => setIsSettingsOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-[9px] border border-[#D9CEF0] bg-[#F4F1FA] px-3 py-1.5 text-xs font-semibold text-[#54349A] transition hover:bg-[#EAE3F6]"
            >
              <Settings className="h-3.5 w-3.5" />
              {t('customize')}
            </button>
          </div>
        </div>
        {qa.error && <p className="mb-2 text-xs font-semibold text-amber-700">{qa.error}</p>}
        <div className="space-y-3">
          {quickGroups.map(([group, its]) => (
            <div key={group || '_'}>
              {group && (
                <p className="mb-1.5 text-xs font-bold text-[#68657A]" data-testid="qa-group-title">
                  {group}
                </p>
              )}
              <div
                className={`grid gap-2.5 ${
                  its.length <= 4
                    ? 'grid-cols-2 sm:grid-cols-4'
                    : its.length === 5
                      ? 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-5'
                      : its.length === 6
                        ? 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-6'
                        : its.length === 7
                          ? 'grid-cols-2 sm:grid-cols-4 lg:grid-cols-7'
                          : its.length === 8
                            ? 'grid-cols-2 sm:grid-cols-4 lg:grid-cols-4'
                            : its.length === 9
                              ? 'grid-cols-3 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-9'
                              : its.length === 10
                                ? 'grid-cols-2 sm:grid-cols-5 lg:grid-cols-5'
                                : 'grid-cols-2 sm:grid-cols-4 lg:grid-cols-6'
                }`}
              >
                {its.map((it) => {
                  const Icon = iconOf(it.icon);
                  const pinnedOnBar = qa.isBarPinned(it.path);
                  return (
                    <div
                      key={it.path}
                      data-testid="qa-tile"
                      data-pinned={pinnedOnBar ? 'true' : 'false'}
                      className={`group/tile relative rounded-[10px] border transition ${
                        pinnedOnBar
                          ? 'border-[#D9CEF0] bg-[#F4F1FA] text-[#3D2275] hover:bg-[#EAE3F6]/80'
                          : 'border-[var(--border-default)] bg-[#F8F8FA] text-[#242333] hover:border-[#D9CEF0] hover:bg-[#F4F1FA]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          void qa.toggleBarPin({
                            path: it.path,
                            label: labelOf((k) => t(k) as string, it),
                            icon: it.icon ?? 'star',
                            group: it.group ?? null,
                          })
                        }
                        title={pinnedOnBar ? 'إزالة من الشريط العلوي (يبقى في اللوحة)' : 'تثبيت في الشريط العلوي'}
                        aria-label={pinnedOnBar ? 'إزالة من الشريط العلوي' : 'تثبيت في الشريط العلوي'}
                        className={`absolute end-1.5 top-1.5 rounded-md p-1 transition ${
                          pinnedOnBar
                            ? 'text-[#54349A] hover:bg-white/80'
                            : 'text-[#B1ACC2] opacity-0 group-hover/tile:opacity-100 hover:bg-white/80 hover:text-[#54349A]'
                        }`}
                      >
                        {pinnedOnBar ? <X className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
                      </button>
                      <Link
                        to={it.path}
                        className="flex flex-col items-center justify-center gap-2 p-3 text-center"
                      >
                        <span
                          className={`flex h-9 w-9 items-center justify-center rounded-[9px] border ${
                            it.pinned
                              ? 'border-[#D9CEF0] bg-white text-[#54349A]'
                              : 'border-[#E5E3EB] bg-white text-[#54349A]'
                          }`}
                        >
                          <Icon className="h-4.5 w-4.5" strokeWidth={1.9} />
                        </span>
                        <span className="line-clamp-2 text-xs font-semibold leading-snug">
                          {labelOf((k) => t(k) as string, it)}
                        </span>
                      </Link>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {!qa.loading && visibleItems.length === 0 && (
            <p className="text-xs font-medium text-[#68657A]">لا اختصارات ظاهرة. اضغط «تخصيص» لإضافة شاشاتك.</p>
          )}
        </div>
      </div>

      {/* شريط تحديث وتخصيص المؤشرات */}
      <div className="flex items-center justify-between gap-2" data-testid="dash-toolbar">
        <p className="text-[11px] text-[#68657A] cx-tabular" data-testid="dash-updated">
          {lastUpdated ? `آخر تحديث: ${lastUpdated.toLocaleTimeString(numberLocale)} — يتحدّث تلقائياً` : ''}
        </p>
        <button
          type="button"
          data-testid="dash-customize"
          onClick={() => setDashSettingsOpen(true)}
          className="inline-flex items-center gap-1.5 rounded-[9px] border border-[var(--border-default)] bg-white px-3 py-1.5 text-xs font-semibold text-[#4C495E] transition hover:border-[#D9CEF0] hover:bg-[#F4F1FA] hover:text-[#54349A]"
        >
          <Settings className="h-3.5 w-3.5" />
          {t('customizeDashboard')}
        </button>
      </div>

      {/* بطاقات المؤشرات */}
      {cardWidgets.length > 0 && (
        <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4" data-testid="dash-cards">
          {cardWidgets.map((w) => {
            const val = loading && !summary ? '...' : w.value!((summary ?? {}) as never, fmt);
            const inner = (
              <>
                <div className={`rounded-[10px] p-2.5 sm:p-3 ${w.bg}`}>
                  <w.icon className={`h-5 w-5 ${w.color}`} />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[#68657A]">{t(w.labelKey)}</p>
                  <p
                    className={`mt-0.5 whitespace-pre-line font-bold text-[#242333] cx-tabular ${
                      val === fmt.noData ? 'text-xs text-[#68657A] sm:text-sm' : 'text-lg sm:text-xl'
                    }`}
                  >
                    {val}
                  </p>
                </div>
              </>
            );
            const cls =
              'flex flex-col items-start gap-2.5 rounded-[12px] border border-[var(--border-default)] bg-white p-3.5 sm:flex-row sm:items-center sm:gap-3.5 sm:p-4';
            return w.path ? (
              <Link
                key={w.id}
                to={w.path}
                data-testid="dash-card"
                data-widget={w.id}
                className={`${cls} transition hover:border-[#D9CEF0] hover:bg-[#FCFBFE]`}
              >
                {inner}
              </Link>
            ) : (
              <div key={w.id} data-testid="dash-card" data-widget={w.id} className={cls}>
                {inner}
              </div>
            );
          })}
        </div>
      )}

      {/* المؤشرات التشغيلية والصناديق */}
      {(opWidgets.length > 0 || panelWidgets.length > 0) && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {opWidgets.length > 0 && (
            <div
              className={`rounded-[12px] border border-[var(--border-default)] bg-white p-4 sm:p-5 ${
                panelWidgets.length > 0 ? 'lg:col-span-2' : 'lg:col-span-3'
              }`}
              data-testid="dash-ops"
            >
              <h3 className="mb-3.5 text-sm font-bold text-[#242333] sm:text-base">{t('operationalIndicators')}</h3>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {opWidgets.map((w) => (
                  <Link
                    key={w.id}
                    to={w.path!}
                    data-testid="dash-op"
                    data-widget={w.id}
                    className="flex items-center justify-between rounded-[10px] border border-[var(--border-subtle)] bg-[#F8F8FA] px-3.5 py-2.5 transition hover:border-[#D9CEF0] hover:bg-[#F4F1FA]"
                  >
                    <span className="text-xs font-semibold text-[#4C495E] sm:text-sm">{t(w.labelKey)}</span>
                    <span className="font-mono text-base font-bold text-[#242333] cx-tabular">
                      {loading && !summary ? '...' : w.value!((summary ?? {}) as never, fmt)}
                    </span>
                  </Link>
                ))}
              </div>
            </div>
          )}
          {panelWidgets.length > 0 && (
            <div
              className={`space-y-4 ${
                opWidgets.length === 0 ? 'lg:col-span-3 lg:grid lg:grid-cols-2 lg:gap-4 lg:space-y-0' : ''
              }`}
              data-testid="dash-panels"
            >
              {panelWidgets.map((w) =>
                w.id === 'panel.cashboxes' ? (
                  <div
                    key={w.id}
                    data-testid="dash-panel"
                    data-widget={w.id}
                    className="rounded-[12px] border border-[var(--border-default)] bg-white p-4 sm:p-5"
                  >
                    <h3 className="mb-3 text-sm font-bold text-[#242333] sm:text-base">{t('cashboxBalances')}</h3>
                    {cashRows.length === 0 ? (
                      <div className="rounded-[10px] bg-[#F8F8FA] p-4 text-center text-xs font-semibold text-[#68657A]">
                        {t('noActiveCashboxes')}
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {cashRows.map((row) => (
                          <div
                            key={row.currency_code}
                            className="flex items-center justify-between rounded-[10px] border border-[var(--border-subtle)] bg-[#F8F8FA] px-3.5 py-2.5"
                          >
                            <span className="text-xs font-bold text-[#4C495E]">{row.currency_code}</span>
                            <span className="font-mono text-base font-bold text-[#242333] cx-tabular">
                              {fmtMoney(row.total, numberLocale, row.currency_code)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div
                    key={w.id}
                    data-testid="dash-panel"
                    data-widget={w.id}
                    className={`rounded-[12px] border p-4 sm:p-5 ${
                      damagedRolls > 0 ? 'border-rose-200 bg-rose-50/60' : 'border-[var(--border-default)] bg-white'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <AlertTriangle
                        className={`h-5 w-5 ${damagedRolls > 0 ? 'text-rose-600' : 'text-[#54349A]'}`}
                      />
                      <div>
                        <p className="text-xs font-semibold text-[#68657A]">{t('damagedRolls')}</p>
                        <p
                          className={`text-xl font-bold cx-tabular ${
                            damagedRolls > 0 ? 'text-rose-700' : 'text-[#242333]'
                          }`}
                        >
                          {loading && !summary ? '...' : fmtNumber(damagedRolls, numberLocale)}
                        </p>
                      </div>
                    </div>
                  </div>
                )
              )}
            </div>
          )}
        </div>
      )}

      {dashSettingsOpen && (
        <DashboardCustomizeModal
          initial={layout.widgets}
          allowed={widgetAllowed}
          onClose={() => setDashSettingsOpen(false)}
          onSave={layout.save}
          onReset={layout.reset}
        />
      )}

      {/* شريط الهوية الفاتح (بدون ثيم داكن أو علامات مائية) */}
      <div className="flex items-center justify-between rounded-[12px] border border-[var(--border-default)] bg-white px-5 py-3.5">
        <div className="flex items-center gap-3">
          <span className="h-6 w-1 rounded-full" style={{ backgroundColor: 'var(--ui-gold, #B48B43)' }} />
          <p className="text-sm font-semibold text-[#242333]">
            {i18n.language === 'tr' ? 'Kumaşımız, işinizin başarısının başlangıcı' : 'قماشنا بداية لنجاح شغلك'}
          </p>
        </div>
        <span className="text-[11px] font-medium text-[#68657A]" dir="ltr">
          CLOTEX ERP
        </span>
      </div>

      {isSettingsOpen && (
        <QuickAccessCustomizeModal
          user={user}
          initial={qa.items}
          onClose={() => setIsSettingsOpen(false)}
          onSave={qa.save}
          onReset={qa.reset}
        />
      )}
    </div>
  );
};
