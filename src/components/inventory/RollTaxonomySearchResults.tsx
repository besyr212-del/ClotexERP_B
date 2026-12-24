import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CheckCircle2,
  AlertCircle,
  Info,
  Lock,
  Clock,
  HelpCircle,
  ChevronDown,
  ChevronUp,
  FolderTree,
  History,
  Loader2,
  AlertTriangle,
  Palette,
  Eye,
  EyeOff,
} from 'lucide-react';
import {
  searchRollsTaxonomyStatus,
  type RollTaxonomyItemStatus,
  type RollTaxonomyStatusItem,
  type RollTaxonomyStatusResponse,
} from '../../lib/api/fabricRollsApi';
import { usePermissions } from '../../hooks/usePermissions';
import { canAccessRoute } from '../../lib/permissionNav';
import { fmtDateTime } from '../../lib/dateFormat';

interface Props {
  search: string;
  warehouseId?: string;
  stage?: '' | 'RAW' | 'FINISHED';
  scope: 'available' | 'sold' | 'inactive' | 'all';
  colorId?: string;
  lotNo?: string;
  season?: string;
  patternId?: string;
  visibleRollsCount: number;
  visibleRollsLoading: boolean;
  refreshTick?: number;
}

const STATUS_STYLES: Record<
  RollTaxonomyItemStatus,
  {
    card: string;
    badge: string;
    iconWrap: string;
    dot: string;
    Icon: React.FC<{ className?: string }>;
  }
> = {
  AVAILABLE: {
    card: 'border-emerald-200 bg-emerald-50/40',
    badge: 'bg-emerald-100 text-emerald-800 border-emerald-200',
    iconWrap: 'bg-emerald-100 text-emerald-700',
    dot: 'bg-emerald-500',
    Icon: CheckCircle2,
  },
  OUT_OF_STOCK: {
    card: 'border-rose-200 bg-rose-50/60',
    badge: 'bg-rose-100 text-rose-800 border-rose-200',
    iconWrap: 'bg-rose-100 text-rose-700',
    dot: 'bg-rose-500',
    Icon: AlertCircle,
  },
  DEFINED_NO_HISTORY: {
    card: 'border-sky-200 bg-sky-50/60',
    badge: 'bg-sky-100 text-sky-800 border-sky-200',
    iconWrap: 'bg-sky-100 text-sky-700',
    dot: 'bg-sky-500',
    Icon: Info,
  },
  FULLY_RESERVED: {
    card: 'border-amber-300 bg-amber-50/70',
    badge: 'bg-amber-100 text-amber-900 border-amber-300',
    iconWrap: 'bg-amber-100 text-amber-700',
    dot: 'bg-amber-500',
    Icon: Lock,
  },
  UNAVAILABLE_BALANCE: {
    card: 'border-orange-200 bg-orange-50/60',
    badge: 'bg-orange-100 text-orange-900 border-orange-200',
    iconWrap: 'bg-orange-100 text-orange-700',
    dot: 'bg-orange-500',
    Icon: Clock,
  },
};

function fmtStage(stage: 'RAW' | 'FINISHED' | null): string {
  if (stage === 'RAW') return 'خام';
  if (stage === 'FINISHED') return 'جاهز';
  return 'غير محددة';
}

function fmtQtyPair(meters: number, kg: number): string {
  const parts: string[] = [];
  if (meters > 0) parts.push(`${meters.toFixed(2)} م`);
  if (kg > 0) parts.push(`${kg.toFixed(2)} كجم`);
  return parts.join(' · ') || '0';
}

function fmtDateSafe(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return fmtDateTime(d);
}

function buildCategoriesUrl(item: RollTaxonomyStatusItem): string {
  const q = new URLSearchParams();
  if (item.categoryNodeId) q.set('focusCategoryId', item.categoryNodeId);
  if (item.stage) q.set('stage', item.stage);
  return `/inventory/categories?${q.toString()}`;
}

function buildMovementsUrl(item: RollTaxonomyStatusItem): string {
  const q = new URLSearchParams();
  if (item.itemId) q.set('itemId', item.itemId);
  if (item.name) q.set('itemName', item.name);
  q.set('view', 'detail');
  return `/inventory/movements-log?${q.toString()}`;
}

export const RollTaxonomySearchResults: React.FC<Props> = ({
  search,
  warehouseId,
  stage,
  scope,
  colorId,
  lotNo,
  season,
  patternId,
  visibleRollsCount,
  visibleRollsLoading,
  refreshTick = 0,
}) => {
  const { user: permUser } = usePermissions();
  const canOpenCategories = canAccessRoute(permUser, '/inventory/categories');
  const canOpenMovements = canAccessRoute(permUser, '/inventory/movements-log');

  const trimmed = search.trim();
  const [data, setData] = useState<RollTaxonomyStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [showResults, setShowResults] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setShowResults(false);
    setExpandedKeys(new Set());
    if (!trimmed) {
      setData(null);
      setErr('');
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErr('');
    searchRollsTaxonomyStatus({
      search: trimmed,
      warehouseId: warehouseId || undefined,
      stage: stage || undefined,
      scope,
      colorId: colorId || undefined,
      lotNo: lotNo || undefined,
      season: season || undefined,
      patternId: patternId || undefined,
    })
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setErr(e instanceof Error ? e.message : 'تعذّر فحص حالة الخامات في شجرة التصنيفات');
          setData(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [trimmed, warehouseId, stage, scope, colorId, lotNo, season, patternId, refreshTick]);

  // Default view: render nothing and make zero API calls when not searching.
  if (!trimmed) return null;

  // When searching a roll barcode that doesn't match item name/code, keep search clean without noise
  if (!loading && !err && data && data.items.length === 0 && (visibleRollsLoading || visibleRollsCount > 0)) {
    return null;
  }

  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const matchedItems = data?.items ?? [];
  const nonAvailableCount = matchedItems.filter((i) => i.status !== 'AVAILABLE' || i.hiddenReasons.length > 0).length;

  const eyeToggleBar = (
    <div className="flex flex-wrap items-center gap-2" dir="rtl">
      <button
        type="button"
        onClick={() => setShowResults((v) => !v)}
        aria-expanded={showResults}
        aria-label={showResults ? 'إخفاء نتائج فحص الشجرة' : 'إظهار نتائج فحص الشجرة'}
        title={showResults ? 'إخفاء نتائج فحص الشجرة' : 'إظهار نتائج فحص الشجرة'}
        data-testid="btn-toggle-taxonomy-results"
        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-bold transition max-w-full ${
          showResults
            ? 'border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100'
            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 shadow-xs'
        }`}
      >
        {showResults ? (
          <Eye className="w-3.5 h-3.5 shrink-0 text-indigo-600" />
        ) : (
          <EyeOff className="w-3.5 h-3.5 shrink-0 text-slate-500" />
        )}
        <span>نتائج فحص الشجرة</span>
        {loading && !data ? (
          <Loader2 className="w-3 h-3 animate-spin text-indigo-500 shrink-0" />
        ) : err ? (
          <span className="rounded-full bg-rose-100 text-rose-800 px-1.5 py-0.5 text-[10px]">تعذّر</span>
        ) : data ? (
          <>
            <span className="rounded-full bg-slate-100 border border-slate-200 px-1.5 py-0.5 text-[11px] font-extrabold text-slate-800">
              {data.items.length === 0 ? 'غير معرّفة' : data.totalMatched}
            </span>
            {nonAvailableCount > 0 && (
              <span className="rounded-full bg-amber-100 border border-amber-200 px-1.5 py-0.5 text-[10px] font-extrabold text-amber-900">
                {nonAvailableCount} تنبيه
              </span>
            )}
          </>
        ) : null}
      </button>
    </div>
  );

  // Collapsed by default on search: show only the small closed-eye button without crowding the rolls table
  if (!showResults) {
    return eyeToggleBar;
  }

  if (loading && !data) {
    return (
      <div className="space-y-2" dir="rtl">
        {eyeToggleBar}
        <div
          className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600 flex items-center gap-2"
          data-testid="taxonomy-search-loading"
        >
          <Loader2 className="w-4 h-4 animate-spin text-indigo-600 shrink-0" />
          <span>جارٍ البحث في المخزون وشجرة التصنيفات وسجل الحركات...</span>
        </div>
      </div>
    );
  }

  if (err) {
    return (
      <div className="space-y-2" dir="rtl">
        {eyeToggleBar}
        <div
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 flex items-center gap-2"
          data-testid="taxonomy-search-error"
        >
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{err}</span>
        </div>
      </div>
    );
  }

  if (!data) return eyeToggleBar;

  if (data.items.length === 0) {
    return (
      <div className="space-y-2" dir="rtl">
        {eyeToggleBar}
        <div
          className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-5 text-center space-y-1.5"
          data-testid="taxonomy-search-undefined"
        >
          <div className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-slate-200 text-slate-600 mx-auto">
            <HelpCircle className="w-5 h-5" />
          </div>
          <div className="flex items-center justify-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-white px-2.5 py-0.5 text-xs font-bold text-slate-700">
              <span className="w-2 h-2 rounded-full bg-slate-400" />
              غير معرّفة
            </span>
          </div>
          <p className="text-sm font-bold text-slate-800">
            {data.emptyMessage ?? 'لم يُعثر على خامة مطابقة في شجرة التصنيفات ضمن نطاق البحث'}
          </p>
          <p className="text-xs text-slate-500">
            كلمة البحث: <span className="font-mono font-bold text-slate-700">{data.query}</span>
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2.5" dir="rtl">
      {eyeToggleBar}
      <section
        className="space-y-2.5"
        aria-label="نتائج البحث في شجرة التصنيفات والمخزون"
        data-testid="taxonomy-search-results"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="text-xs font-bold text-slate-600 flex flex-wrap items-center gap-2">
            <span>
              نتائج فحص شجرة التصنيفات لـ «<span className="text-slate-900">{data.query}</span>»:
            </span>
            <span className="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-slate-800">
              {data.totalMatched} خامة مطابقة
            </span>
            {nonAvailableCount > 0 && (
              <span className="rounded-full bg-amber-100 border border-amber-200 px-2 py-0.5 text-amber-900">
                {nonAvailableCount} تحتاج انتباه
              </span>
            )}
            {data.truncated && (
              <span className="text-[11px] font-medium text-amber-700">
                (عُرض أول {data.items.length} نتيجة — خصّص البحث لمزيد من الدقة)
              </span>
            )}
          </div>
          {loading && <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-500" />}
        </div>

      <div className="grid grid-cols-1 gap-2.5">
        {data.items.map((item) => {
          const st = STATUS_STYLES[item.status];
          const Icon = st.Icon;
          const isExpanded = expandedKeys.has(item.key);
          const codeLabel = item.commercialCode || item.designCode || '—';
          const exhaustedColorsCount = item.colors.filter((c) => c.rollCount === 0).length;
          const showTreeBtn = canOpenCategories && Boolean(item.categoryNodeId);
          const showMovementsBtn = canOpenMovements && Boolean(item.itemId);
          const lastActivity = item.history.lastMovementAt || item.history.lastRollActivityAt;

          return (
            <article
              key={item.key}
              className={`rounded-xl border p-3 sm:p-3.5 shadow-sm transition min-w-0 ${st.card}`}
              data-testid={`taxonomy-card-${item.status}`}
              data-item-code={codeLabel}
            >
              <div className="flex flex-col sm:flex-row sm:items-start gap-3 min-w-0">
                <div className="flex items-start gap-2.5 flex-1 min-w-0">
                  <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${st.iconWrap}`}>
                    <Icon className="w-4 h-4" />
                  </div>
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-bold whitespace-nowrap ${st.badge}`}>
                        <span className={`w-2 h-2 rounded-full ${st.dot}`} />
                        {item.statusLabel}
                      </span>
                      <span className="rounded-md bg-white/90 border border-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-700 whitespace-nowrap">
                        المرحلة: {fmtStage(item.stage)}
                      </span>
                      {item.source === 'CATEGORY_TREE' && (
                        <span className="rounded-md bg-white/90 border border-sky-200 px-2 py-0.5 text-[11px] font-bold text-sky-700 whitespace-nowrap">
                          شجرة التصنيفات فقط
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
                      <h3 className="text-sm sm:text-base font-black text-slate-900 break-words">
                        {item.name}
                      </h3>
                      <span className="text-xs font-mono font-bold text-indigo-700 bg-white/80 border border-slate-200 rounded px-1.5 py-0.5 break-all">
                        {codeLabel}
                      </span>
                      {item.designCode && item.designCode !== item.commercialCode && (
                        <span className="text-xs text-slate-500">
                          الدسان: <span className="font-mono font-bold text-slate-700">{item.designCode}</span>
                        </span>
                      )}
                    </div>

                    <p className="text-xs sm:text-sm font-semibold text-slate-800 leading-relaxed break-words">
                      {item.message}
                    </p>

                    {/* تفاصيل الرصيد حسب الحالة */}
                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-700 pt-0.5">
                      {item.status === 'OUT_OF_STOCK' || item.status === 'DEFINED_NO_HISTORY' ? (
                        <span className="font-bold text-slate-800">الرصيد الحالي: 0</span>
                      ) : (
                        <>
                          {item.balance.availableRolls > 0 && (
                            <span className="text-emerald-800 font-bold">
                              متاح: {item.balance.availableRolls} توب ({fmtQtyPair(item.balance.availableMeters, item.balance.availableKg)})
                            </span>
                          )}
                          {item.balance.reservedRolls > 0 && (
                            <span className="text-amber-900 font-bold">
                              محجوز: {item.balance.reservedRolls} توب ({fmtQtyPair(item.balance.reservedMeters, item.balance.reservedKg)})
                            </span>
                          )}
                          {item.balance.externalJobRolls > 0 && (
                            <span className="text-orange-900 font-bold">
                              قيد المصنعية: {item.balance.externalJobRolls} توب ({fmtQtyPair(item.balance.externalJobMeters, item.balance.externalJobKg)})
                            </span>
                          )}
                          {item.balance.otherUnavailableRolls > 0 && (
                            <span className="text-rose-800 font-bold">
                              غير متاح/تالف: {item.balance.otherUnavailableRolls} توب ({fmtQtyPair(item.balance.otherUnavailableMeters, item.balance.otherUnavailableKg)})
                            </span>
                          )}
                          {item.status === 'FULLY_RESERVED' && (
                            <span className="text-amber-900">المتاح للبيع: 0</span>
                          )}
                        </>
                      )}

                      {item.status === 'OUT_OF_STOCK' && (
                        <span className="text-slate-600">
                          آخر حركة مخزنية:{' '}
                          <b className="text-slate-800">
                            {item.history.lastMovementAt
                              ? fmtDateSafe(item.history.lastMovementAt)
                              : lastActivity
                                ? `${fmtDateSafe(lastActivity)} (آخر نشاط للتوب)`
                                : 'لا توجد حركة مسجلة'}
                          </b>
                        </span>
                      )}
                      {item.status !== 'OUT_OF_STOCK' && item.history.lastMovementAt && (
                        <span className="text-slate-500">
                          آخر حركة: {fmtDateSafe(item.history.lastMovementAt)}
                        </span>
                      )}
                    </div>

                    {/* أسباب الإخفاء (مستودع آخر مصرح أو فلتر فعال) */}
                    {item.hiddenReasons.length > 0 && (
                      <div
                        className="mt-1.5 rounded-lg border border-amber-300 bg-white/90 px-2.5 py-2 text-xs text-amber-950 space-y-1"
                        data-testid="taxonomy-hidden-reasons"
                      >
                        {item.hiddenReasons.map((reason, idx) => (
                          <div key={idx} className="flex items-start gap-1.5 min-w-0">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
                            <span className="break-words">{reason}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* الإجراءات الإضافية */}
                <div className="flex flex-wrap sm:flex-col gap-1.5 sm:items-end shrink-0 pt-1 sm:pt-0">
                  {showTreeBtn && (
                    <Link
                      to={buildCategoriesUrl(item)}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-50 transition whitespace-nowrap"
                      data-testid="btn-view-in-tree"
                    >
                      <FolderTree className="w-3.5 h-3.5 shrink-0" />
                      عرض في شجرة التصنيفات
                    </Link>
                  )}
                  {showMovementsBtn && (
                    <Link
                      to={buildMovementsUrl(item)}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 transition whitespace-nowrap"
                      data-testid="btn-view-movements-log"
                    >
                      <History className="w-3.5 h-3.5 shrink-0" />
                      سجل الحركات
                    </Link>
                  )}
                  <button
                    type="button"
                    onClick={() => toggleExpand(item.key)}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white/90 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-white transition whitespace-nowrap"
                    data-testid="btn-toggle-colors"
                  >
                    <Palette className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                    <span>
                      الألوان ({item.colors.length})
                      {exhaustedColorsCount > 0 ? ` · ${exhaustedColorsCount} منتهي` : ''}
                    </span>
                    {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              {/* تفاصيل الألوان وأكوادها (بما فيها المنتهية ذات الرصيد 0) */}
              {isExpanded && (
                <div
                  className="mt-3 pt-3 border-t border-slate-200/80"
                  data-testid="taxonomy-colors-panel"
                >
                  {item.colors.length === 0 ? (
                    <p className="text-xs text-slate-500 px-1">لا توجد ألوان معرّفة لهذه الخامة بعد.</p>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                      {item.colors.map((c, idx) => {
                        const exhausted = c.rollCount === 0;
                        return (
                          <div
                            key={`${c.colorId ?? 'tree'}-${c.name}-${c.code}-${idx}`}
                            className={`rounded-lg border px-2.5 py-2 flex items-center justify-between gap-2 min-w-0 ${
                              exhausted ? 'bg-white/70 border-slate-200' : 'bg-white border-emerald-200'
                            }`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className="w-3.5 h-3.5 rounded-full border border-slate-300 shrink-0"
                                style={{ backgroundColor: c.hexColor || (exhausted ? '#e2e8f0' : '#10b981') }}
                                aria-hidden="true"
                              />
                              <div className="min-w-0">
                                <div className="text-xs font-bold text-slate-800 truncate">
                                  {c.name || 'لون بلا اسم'}
                                </div>
                                <div className="text-[11px] font-mono text-slate-500 truncate">
                                  {c.code || 'بلا كود'}
                                  {!c.isActive ? ' · معطّل' : ''}
                                </div>
                              </div>
                            </div>
                            <div className="text-left shrink-0">
                              {exhausted ? (
                                <span className="inline-block rounded-full bg-rose-50 border border-rose-200 px-2 py-0.5 text-[10px] font-bold text-rose-700 whitespace-nowrap">
                                  رصيد 0
                                </span>
                              ) : (
                                <div className="space-y-0.5">
                                  <span className="inline-block rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-bold text-emerald-700 whitespace-nowrap">
                                    {c.rollCount} توب
                                  </span>
                                  <div className="text-[10px] text-slate-600 whitespace-nowrap">
                                    {fmtQtyPair(c.meters, c.kg)}
                                  </div>
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>
      </section>
    </div>
  );
};
