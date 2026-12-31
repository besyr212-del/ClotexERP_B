import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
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

const stageText = (t: TFunction<'inventory'>, stage: 'RAW' | 'FINISHED' | null | undefined) => t(stage === 'RAW' ? 'stageBadge.raw' : stage === 'FINISHED' ? 'stageBadge.finished' : 'stageBadge.none');

function fmtQtyPair(t: TFunction<'inventory'>, meters: number, kg: number): string {
  const parts: string[] = [];
  if (meters > 0) parts.push(t('main.suggestionMeters', { value: meters.toFixed(2) }));
  if (kg > 0) parts.push(t('main.suggestionKg', { value: kg.toFixed(2) }));
  return parts.join(' · ') || '0';
}

/** سبب الإخفاء بلغة الواجهة من رمزه؛ نص الخادم العربي بديل لنسخة خادم لا ترسل الرموز. */
function hiddenReasonText(t: TFunction<'inventory'>, item: RollTaxonomyStatusItem, index: number): string {
  const code = item.hiddenReasonCodes?.[index];
  if (!code) return item.hiddenReasons[index];
  return t(`tree.hidden.${code}`, {
    shown: stageText(t, item.stage === 'RAW' ? 'FINISHED' : 'RAW'),
    own: stageText(t, item.stage),
    list: item.otherAuthorizedWarehouses.map((w) => `${w.warehouseName} (${[t('main.suggestionRolls', { count: w.rolls }), w.meters > 0 || w.kg > 0 ? fmtQtyPair(t, w.meters, w.kg) : ''].filter(Boolean).join(' · ')})`).join(', '),
  });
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
  const { t } = useTranslation('inventory');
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
          setErr(e instanceof Error ? e.message : t('tree.failed'));
          setData(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [trimmed, warehouseId, stage, scope, colorId, lotNo, season, patternId, refreshTick, t]);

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
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => setShowResults((v) => !v)}
        aria-expanded={showResults}
        aria-label={t(showResults ? 'tree.hide' : 'tree.show')}
        title={t(showResults ? 'tree.hide' : 'tree.show')}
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
        <span>{t('tree.title')}</span>
        {loading && !data ? (
          <Loader2 className="w-3 h-3 animate-spin text-indigo-500 shrink-0" />
        ) : err ? (
          <span className="rounded-full bg-rose-100 text-rose-800 px-1.5 py-0.5 text-[10px]">{t('tree.failedShort')}</span>
        ) : data ? (
          <>
            <span className="rounded-full bg-slate-100 border border-slate-200 px-1.5 py-0.5 text-[11px] font-extrabold text-slate-800">
              {data.items.length === 0 ? t('tree.undefined') : data.totalMatched}
            </span>
            {nonAvailableCount > 0 && (
              <span className="rounded-full bg-amber-100 border border-amber-200 px-1.5 py-0.5 text-[10px] font-extrabold text-amber-900">
                {t('tree.alerts', { n: nonAvailableCount })}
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
      <div className="space-y-2">
        {eyeToggleBar}
        <div
          className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600 flex items-center gap-2"
          data-testid="taxonomy-search-loading"
        >
          <Loader2 className="w-4 h-4 animate-spin text-indigo-600 shrink-0" />
          <span>{t('tree.searching')}</span>
        </div>
      </div>
    );
  }

  if (err) {
    return (
      <div className="space-y-2">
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
      <div className="space-y-2">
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
{t('tree.undefined')}
            </span>
          </div>
          <p className="text-sm font-bold text-slate-800">
            {t('tree.none')}
          </p>
          <p className="text-xs text-slate-500">
            {t('tree.query')} <span className="font-mono font-bold text-slate-700">{data.query}</span>
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {eyeToggleBar}
      <section
        className="space-y-2.5"
        aria-label={t('tree.title')}
        data-testid="taxonomy-search-results"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="text-xs font-bold text-slate-600 flex flex-wrap items-center gap-2">
            <span>
              {t('tree.title')}: <bdi className="text-slate-900">{data.query}</bdi>
            </span>
            <span className="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-slate-800">
              {t('tree.matched', { n: data.totalMatched })}
            </span>
            {nonAvailableCount > 0 && (
              <span className="rounded-full bg-amber-100 border border-amber-200 px-2 py-0.5 text-amber-900">
                {t('tree.attention', { n: nonAvailableCount })}
              </span>
            )}
            {data.truncated && (
              <span className="text-[11px] font-medium text-amber-700">
                {t('tree.truncated', { n: data.items.length })}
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
                        {t(`tree.status.${item.status}`)}
                      </span>
                      <span className="rounded-md bg-white/90 border border-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-700 whitespace-nowrap">
                        {t('tree.stage', { stage: stageText(t, item.stage) })}
                      </span>
                      {item.source === 'CATEGORY_TREE' && (
                        <span className="rounded-md bg-white/90 border border-sky-200 px-2 py-0.5 text-[11px] font-bold text-sky-700 whitespace-nowrap">
                          {t('tree.treeOnly')}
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
                          {t('tree.design')} <span className="font-mono font-bold text-slate-700">{item.designCode}</span>
                        </span>
                      )}
                    </div>

                    <p className="text-xs sm:text-sm font-semibold text-slate-800 leading-relaxed break-words">
                      {t(`tree.message.${item.status}`, { n: item.balance.availableRolls })}
                    </p>

                    {/* تفاصيل الرصيد حسب الحالة */}
                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-700 pt-0.5">
                      {item.status === 'OUT_OF_STOCK' || item.status === 'DEFINED_NO_HISTORY' ? (
                        <span className="font-bold text-slate-800">{t('tree.balanceZero')}</span>
                      ) : (
                        <>
                          {item.balance.availableRolls > 0 && (
                            <span className="text-emerald-800 font-bold">
                              {t('tree.bal.available', { n: item.balance.availableRolls })} ({fmtQtyPair(t, item.balance.availableMeters, item.balance.availableKg)})
                            </span>
                          )}
                          {item.balance.reservedRolls > 0 && (
                            <span className="text-amber-900 font-bold">
                              {t('tree.bal.reserved', { n: item.balance.reservedRolls })} ({fmtQtyPair(t, item.balance.reservedMeters, item.balance.reservedKg)})
                            </span>
                          )}
                          {item.balance.externalJobRolls > 0 && (
                            <span className="text-orange-900 font-bold">
                              {t('tree.bal.external', { n: item.balance.externalJobRolls })} ({fmtQtyPair(t, item.balance.externalJobMeters, item.balance.externalJobKg)})
                            </span>
                          )}
                          {item.balance.otherUnavailableRolls > 0 && (
                            <span className="text-rose-800 font-bold">
                              {t('tree.bal.other', { n: item.balance.otherUnavailableRolls })} ({fmtQtyPair(t, item.balance.otherUnavailableMeters, item.balance.otherUnavailableKg)})
                            </span>
                          )}
                          {item.status === 'FULLY_RESERVED' && (
                            <span className="text-amber-900">{t('tree.availableZero')}</span>
                          )}
                        </>
                      )}

                      {item.status === 'OUT_OF_STOCK' && (
                        <span className="text-slate-600">
                          {t('tree.lastStockMove')}{' '}
                          <b className="text-slate-800">
                            {item.history.lastMovementAt
                              ? fmtDateSafe(item.history.lastMovementAt)
                              : lastActivity
                                ? t('tree.lastActivity', { date: fmtDateSafe(lastActivity) })
                                : t('tree.noMove')}
                          </b>
                        </span>
                      )}
                      {item.status !== 'OUT_OF_STOCK' && item.history.lastMovementAt && (
                        <span className="text-slate-500">
                          {t('tree.lastMove')} {fmtDateSafe(item.history.lastMovementAt)}
                        </span>
                      )}
                    </div>

                    {/* أسباب الإخفاء (مستودع آخر مصرح أو فلتر فعال) */}
                    {item.hiddenReasons.length > 0 && (
                      <div
                        className="mt-1.5 rounded-lg border border-amber-300 bg-white/90 px-2.5 py-2 text-xs text-amber-950 space-y-1"
                        data-testid="taxonomy-hidden-reasons"
                      >
                        {item.hiddenReasons.map((_, idx) => (
                          <div key={idx} className="flex items-start gap-1.5 min-w-0">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
                            <span className="break-words">{hiddenReasonText(t, item, idx)}</span>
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
                      {t('tree.viewTree')}
                    </Link>
                  )}
                  {showMovementsBtn && (
                    <Link
                      to={buildMovementsUrl(item)}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 transition whitespace-nowrap"
                      data-testid="btn-view-movements-log"
                    >
                      <History className="w-3.5 h-3.5 shrink-0" />
{t('tree.moves')}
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
                      {t('tree.colors', { n: item.colors.length })}
                      {exhaustedColorsCount > 0 ? ` · ${t('tree.colorsOut', { n: exhaustedColorsCount })}` : ''}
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
                    <p className="text-xs text-slate-500 px-1">{t('tree.noColors')}</p>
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
                                  {c.name || t('tree.unnamedColor')}
                                </div>
                                <div className="text-[11px] font-mono text-slate-500 truncate">
                                  {c.code || t('tree.noCode')}
                                  {!c.isActive ? ` · ${t('tree.inactive')}` : ''}
                                </div>
                              </div>
                            </div>
                            <div className="text-end shrink-0">
                              {exhausted ? (
                                <span className="inline-block rounded-full bg-rose-50 border border-rose-200 px-2 py-0.5 text-[10px] font-bold text-rose-700 whitespace-nowrap">
{t('tree.zero')}
                                </span>
                              ) : (
                                <div className="space-y-0.5">
                                  <span className="inline-block rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-bold text-emerald-700 whitespace-nowrap">
                                    {t('main.suggestionRolls', { count: c.rollCount })}
                                  </span>
                                  <div className="text-[10px] text-slate-600 whitespace-nowrap">
                                    {fmtQtyPair(t, c.meters, c.kg)}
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
