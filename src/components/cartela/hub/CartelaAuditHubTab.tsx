import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowLeftRight,
  BarChart3,
  CheckCircle2,
  FileWarning,
  Info,
  Layers,
  Link2,
  Loader2,
  PackageX,
  Sparkles,
  Unlink,
} from 'lucide-react';
import {
  cartelaPrimaryIdentity,
  fetchCartelaPerformance,
  fetchReconcileSummary,
  fetchTreeColorSummary,
  getCartelaLinkSuggestions,
  linkCartelaToTree,
  getCartelaLabel,
  updateCartelaLabel,
  cartelaDtoToPayload,
  type CartelaLabelListItem,
  type CartelaLinkSuggestion,
  type CartelaPerformanceSummary,
  type ReconcileSummaryRow,
  type TreeColorSummaryRow,
} from '../../../lib/api/cartelaApi';
import { useToast } from '../../NonBlockingToast';
import { CartelaRecovery } from '../CartelaRecovery';
import { CartelaStockReconcileModal, REVIEW_META } from '../CartelaStockReconcileModal';
import { CartelaTreeColorsModal } from '../CartelaTreeColorsModal';
import type { DrawerTabKey } from './CartelaDetailDrawer';

type BucketKey =
  | 'new_colors'
  | 'code_diffs'
  | 'unlinked'
  | 'not_reviewed'
  | 'exhausted'
  | 'missing_identity';

export interface CartelaAuditHubTabProps {
  items: CartelaLabelListItem[];
  canManage: boolean;
  onOpenDrawer: (cartelaId: string, tab?: DrawerTabKey) => void;
  onRefreshLibrary: () => void;
}

export const CartelaAuditHubTab: React.FC<CartelaAuditHubTabProps> = ({
  items,
  canManage,
  onOpenDrawer,
  onRefreshLibrary,
}) => {
  const { showToast } = useToast();

  const [activeBucket, setActiveBucket] = useState<BucketKey>('code_diffs');
  const [loading, setLoading] = useState(true);
  const [treeSummary, setTreeSummary] = useState<TreeColorSummaryRow[]>([]);
  const [reconcileSummary, setReconcileSummary] = useState<ReconcileSummaryRow[]>([]);
  const [linkSuggestions, setLinkSuggestions] = useState<CartelaLinkSuggestion[]>([]);
  const [performance, setPerformance] = useState<CartelaPerformanceSummary | null>(null);

  const [treeModalCartelaId, setTreeModalCartelaId] = useState<string | null>(null);
  const [reconcileModalCartelaId, setReconcileModalCartelaId] = useState<string | null>(null);
  const [linkingId, setLinkingId] = useState<string | null>(null);

  const loadAuditData = useCallback(async () => {
    setLoading(true);
    try {
      const [ts, rs, ls, perf] = await Promise.all([
        fetchTreeColorSummary().catch(() => []),
        fetchReconcileSummary().catch(() => []),
        getCartelaLinkSuggestions().catch(() => []),
        fetchCartelaPerformance().catch(() => null),
      ]);
      setTreeSummary(ts);
      setReconcileSummary(rs);
      setLinkSuggestions(ls);
      setPerformance(perf);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAuditData();
  }, [loadAuditData]);

  const itemById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const reconcileById = useMemo(
    () => new Map(reconcileSummary.map((r) => [r.cartelaId, r])),
    [reconcileSummary],
  );

  const buckets = useMemo(() => {
    const newColors = treeSummary.filter((r) => r.available > 0 && itemById.has(r.cartelaId));
    const codeDiffs = reconcileSummary.filter(
      (r) =>
        itemById.has(r.cartelaId) &&
        (r.remaining > 0 || r.state === 'NEEDS_RECONCILE' || r.state === 'NEW_DIFFERENCES' || r.state === 'PARTIAL'),
    );
    const unlinked = items.filter((i) => !i.linked && !i.fabric_item_id);
    const notReviewed = items.filter((i) => {
      if (!i.linked && !i.fabric_item_id && i.external_kind !== 'TREE') return false;
      const st = reconcileById.get(i.id)?.state ?? 'NOT_REVIEWED';
      return st === 'NOT_REVIEWED';
    });
    const exhausted = items.filter(
      (i) =>
        Boolean(i.linked || i.fabric_item_id) &&
        (!i.has_stock || (Number(i.color_count ?? 0) > 0 && Number(i.colors_in_stock ?? 0) < Number(i.color_count ?? 0))),
    );
    // السجلات التاريخية التي ينقصها ART CODE أو DESIGN NO: تُعرض للمراجعة اليدوية دون اختراع أو إعادة تسمية تلقائية
    const missingIdentity = items.filter(
      (i) => !String(i.art_code ?? '').trim() || !String(i.design_no ?? '').trim(),
    );

    return {
      new_colors: newColors,
      code_diffs: codeDiffs,
      unlinked,
      not_reviewed: notReviewed,
      exhausted,
      missing_identity: missingIdentity,
    };
  }, [items, treeSummary, reconcileSummary, itemById, reconcileById]);

  const suggestionByCartelaId = useMemo(
    () => new Map(linkSuggestions.map((s) => [s.cartela_id, s])),
    [linkSuggestions],
  );

  const handleExplicitLinkSuggestion = async (sug: CartelaLinkSuggestion) => {
    setLinkingId(sug.cartela_id);
    try {
      if (sug.item_id) {
        const row = await getCartelaLabel(sug.cartela_id);
        await updateCartelaLabel(sug.cartela_id, {
          ...cartelaDtoToPayload(row),
          fabricItemId: sug.item_id,
          fabricColorId: null,
        });
      } else {
        await linkCartelaToTree(sug.cartela_id);
      }
      showToast({ type: 'success', message: `تم ربط الكارتيلة #${sug.serial_no}؛ راجع الألوان الفرعية للتأكيد` });
      await loadAuditData();
      onRefreshLibrary();
      setTreeModalCartelaId(sug.cartela_id);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر ربط الكارتيلة' });
    } finally {
      setLinkingId(null);
    }
  };

  const bucketCards: Array<{
    key: BucketKey;
    label: string;
    count: number;
    desc: string;
    icon: React.ComponentType<{ className?: string }>;
    tone: string;
  }> = [
    {
      key: 'code_diffs',
      label: 'اختلافات أكواد وأسماء',
      count: buckets.code_diffs.length,
      desc: 'معاينة قبل/بعد بين الشجرة والمخزون والكارتيلة',
      icon: ArrowLeftRight,
      tone: 'text-rose-700 bg-rose-50',
    },
    {
      key: 'new_colors',
      label: 'ألوان جديدة للإضافة',
      count: buckets.new_colors.length,
      desc: 'ألوان فعّالة بالشجرة أو المخزون لم تُضف للكارتيلة',
      icon: Sparkles,
      tone: 'text-[#54349A] bg-[#54349A]/10',
    },
    {
      key: 'unlinked',
      label: 'خارجية غير مرتبطة',
      count: buckets.unlinked.length,
      desc: `${linkSuggestions.length} منها لها صنف مطابق جاهز للربط`,
      icon: Unlink,
      tone: 'text-amber-800 bg-amber-50',
    },
    {
      key: 'not_reviewed',
      label: 'غير مراجَعة بعد',
      count: buckets.not_reviewed.length,
      desc: 'كارتيلات مرتبطة بانتظار اعتماد المطابقة الأول',
      icon: AlertCircle,
      tone: 'text-slate-700 bg-slate-100',
    },
    {
      key: 'exhausted',
      label: 'ألوان / خامات نفدت (0)',
      count: buckets.exhausted.length,
      desc: 'كارتيلات مرتبطة بها ألوان رصيدها صفر بالمستودع',
      icon: PackageX,
      tone: 'text-orange-700 bg-orange-50',
    },
    {
      key: 'missing_identity',
      label: 'ناقصة الهوية للمراجعة',
      count: buckets.missing_identity.length,
      desc: 'سجلات تاريخية ينقصها ART CODE أو DESIGN NO',
      icon: FileWarning,
      tone: 'text-indigo-800 bg-indigo-50',
    },
  ];

  return (
    <div className="space-y-5" dir="rtl" data-testid="cartela-audit-hub-tab">
      {/* تنبيه عدم التعديل التلقائي */}
      <div className="flex items-center justify-between gap-2 rounded-2xl border border-[#E5E3EB] bg-white px-4 py-3 text-xs">
        <div className="flex items-center gap-2 font-bold text-[#242333]">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-[#54349A]" />
          <span>
            مركز صحة ومطابقة الكارتيلات: فحص رقابي للقراءة فقط — لا يتم تنفيذ أي إعادة تسمية أو دمج أو أرشفة تلقائية دون معاينة قبل/بعد واعتماد يدوي.
          </span>
        </div>
        <button
          type="button"
          onClick={() => void loadAuditData()}
          className="shrink-0 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5 font-bold text-slate-700 hover:bg-white"
        >
          تحديث الفحص
        </button>
      </div>

      {/* بطاقات الحالات الست */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        {bucketCards.map((b) => {
          const Icon = b.icon;
          const active = activeBucket === b.key;
          return (
            <button
              key={b.key}
              type="button"
              data-testid={`audit-bucket-${b.key}`}
              onClick={() => setActiveBucket(b.key)}
              className={`flex flex-col items-start rounded-2xl border p-3 text-right transition ${
                active
                  ? 'border-[#54349A] bg-white ring-2 ring-[#54349A]/20 shadow-sm'
                  : 'border-[#E5E3EB] bg-white hover:border-[#54349A]/40'
              }`}
            >
              <div className="flex w-full items-center justify-between">
                <span className={`rounded-xl p-1.5 ${b.tone}`}>
                  <Icon className="h-4 w-4" />
                </span>
                <span className="text-xl font-black text-[#242333]">{b.count}</span>
              </div>
              <div className="mt-2 text-xs font-black text-[#242333]">{b.label}</div>
              <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-500">{b.desc}</div>
            </button>
          );
        })}
      </div>

      {/* جدول البند النشط */}
      <div className="overflow-hidden rounded-2xl border border-[#E5E3EB] bg-white shadow-xs">
        <div className="border-b border-[#E5E3EB] bg-[#F8F8FA] px-4 py-3 text-xs font-black text-[#242333]">
          {bucketCards.find((b) => b.key === activeBucket)?.label}
        </div>

        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-xs font-bold text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin text-[#54349A]" /> جاري الفحص...
          </div>
        ) : activeBucket === 'new_colors' ? (
          buckets.new_colors.length === 0 ? (
            <div className="py-8 text-center text-xs font-bold text-slate-400">لا توجد ألوان جديدة غير مضافة حالياً.</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {buckets.new_colors.map((r) => {
                const it = itemById.get(r.cartelaId);
                const idInfo = cartelaPrimaryIdentity(it ?? { art_code: r.material, design_no: r.dsan, serial_no: r.serialNo });
                return (
                  <div key={r.cartelaId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
                    <div className="flex items-center gap-2">
                      <span dir="ltr" className="rounded bg-[#242333] px-2 py-0.5 font-mono font-black text-white">
                        #{idInfo.serialNo}
                      </span>
                      <span dir="ltr" className="font-black text-[#242333]">{idInfo.headline}</span>
                      <span className="rounded-full bg-violet-50 px-2.5 py-0.5 font-bold text-[#54349A]">
                        {r.available} لون متاح للإضافة ({r.inStock} بالمخزون)
                      </span>
                    </div>
                    {canManage && (
                      <button
                        type="button"
                        onClick={() => setTreeModalCartelaId(r.cartelaId)}
                        className="rounded-xl bg-[#54349A] px-3 py-1.5 font-black text-white hover:bg-[#462a82]"
                      >
                        معاينة وإضافة الألوان
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : activeBucket === 'code_diffs' ? (
          buckets.code_diffs.length === 0 ? (
            <div className="py-8 text-center text-xs font-bold text-slate-400">لا توجد اختلافات أكواد أو أسماء مفتوحة.</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {buckets.code_diffs.map((r) => {
                const it = itemById.get(r.cartelaId);
                const idInfo = cartelaPrimaryIdentity(it ?? { serial_no: r.serialNo });
                const meta = REVIEW_META[r.state];
                return (
                  <div key={r.cartelaId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span dir="ltr" className="rounded bg-[#242333] px-2 py-0.5 font-mono font-black text-white">
                        #{idInfo.serialNo}
                      </span>
                      <span dir="ltr" className="font-black text-[#242333]">{idInfo.headline}</span>
                      <span className={`rounded-full px-2 py-0.5 font-bold ${meta.cls}`}>{meta.label}</span>
                      {r.remaining > 0 && (
                        <span className="font-bold text-rose-700">{r.remaining} بند غير متطابق</span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setReconcileModalCartelaId(r.cartelaId)}
                      className="rounded-xl bg-[#54349A] px-3 py-1.5 font-black text-white hover:bg-[#462a82]"
                    >
                      معاينة قبل/بعد والمطابقة
                    </button>
                  </div>
                );
              })}
            </div>
          )
        ) : activeBucket === 'unlinked' ? (
          buckets.unlinked.length === 0 ? (
            <div className="py-8 text-center text-xs font-bold text-slate-400">كافة الكارتيلات مرتبطة بالمخزون.</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {buckets.unlinked.map((it) => {
                const idInfo = cartelaPrimaryIdentity(it);
                const sug = suggestionByCartelaId.get(it.id);
                return (
                  <div key={it.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span dir="ltr" className="rounded bg-[#242333] px-2 py-0.5 font-mono font-black text-white">
                        #{idInfo.serialNo}
                      </span>
                      <span dir="ltr" className="font-black text-[#242333]">{idInfo.headline}</span>
                      {sug ? (
                        <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 font-bold text-emerald-800">
                          يوجد صنف مطابق: {sug.item_name} ({sug.rolls_in_stock} توب)
                        </span>
                      ) : it.external_kind === 'TREE' ? (
                        <span className="rounded-full bg-violet-50 px-2 py-0.5 font-bold text-[#54349A]">
                          مرتبطة بالشجرة (بانتظار وصول بضاعة)
                        </span>
                      ) : (
                        <span className="rounded-full bg-slate-100 px-2 py-0.5 font-bold text-slate-600">
                          خارجية مستقلة
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {canManage && sug && (
                        <button
                          type="button"
                          disabled={linkingId === it.id}
                          onClick={() => void handleExplicitLinkSuggestion(sug)}
                          className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3 py-1.5 font-black text-white hover:bg-emerald-700 disabled:opacity-50"
                        >
                          <Link2 className="h-3.5 w-3.5" /> ربط بالصنف المطابق
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onOpenDrawer(it.id, 'admin')}
                        className="rounded-xl border border-[#E5E3EB] bg-white px-3 py-1.5 font-bold text-[#242333] hover:border-[#54349A]"
                      >
                        فتح للمعاينة
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : activeBucket === 'not_reviewed' ? (
          buckets.not_reviewed.length === 0 ? (
            <div className="py-8 text-center text-xs font-bold text-slate-400">جميع الكارتيلات المرتبطة تمت مراجعتها.</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {buckets.not_reviewed.map((it) => {
                const idInfo = cartelaPrimaryIdentity(it);
                return (
                  <div key={it.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
                    <div className="flex items-center gap-2">
                      <span dir="ltr" className="rounded bg-[#242333] px-2 py-0.5 font-mono font-black text-white">
                        #{idInfo.serialNo}
                      </span>
                      <span dir="ltr" className="font-black text-[#242333]">{idInfo.headline}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setReconcileModalCartelaId(it.id)}
                      className="rounded-xl border border-[#54349A] bg-white px-3 py-1.5 font-black text-[#54349A] hover:bg-[#54349A]/5"
                    >
                      مراجعة المطابقة
                    </button>
                  </div>
                );
              })}
            </div>
          )
        ) : activeBucket === 'exhausted' ? (
          buckets.exhausted.length === 0 ? (
            <div className="py-8 text-center text-xs font-bold text-slate-400">لا توجد كارتيلات مرتبطة نافدة المخزون.</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {buckets.exhausted.map((it) => {
                const idInfo = cartelaPrimaryIdentity(it);
                return (
                  <div key={it.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
                    <div className="flex items-center gap-2">
                      <span dir="ltr" className="rounded bg-[#242333] px-2 py-0.5 font-mono font-black text-white">
                        #{idInfo.serialNo}
                      </span>
                      <span dir="ltr" className="font-black text-[#242333]">{idInfo.headline}</span>
                      <span className="rounded-full bg-orange-50 px-2.5 py-0.5 font-bold text-orange-800">
                        متوفر {it.colors_in_stock ?? 0} من {it.color_count ?? 0} لون · {it.stock_rolls ?? 0} توب
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenDrawer(it.id, 'availability')}
                      className="rounded-xl border border-[#E5E3EB] bg-white px-3 py-1.5 font-bold text-[#242333] hover:border-[#54349A]"
                    >
                      تفصيل التوفر والألوان
                    </button>
                  </div>
                );
              })}
            </div>
          )
        ) : (
          /* سجلات تاريخية ناقصة الهوية (ART CODE أو DESIGN NO) للمراجعة اليدوية */
          buckets.missing_identity.length === 0 ? (
            <div className="py-8 text-center text-xs font-bold text-slate-400">
              ممتاز — كافة الكارتيلات تحتوي على ART CODE و DESIGN NO مكتملين.
            </div>
          ) : (
            <div className="divide-y divide-slate-100" data-testid="audit-missing-identity-list">
              {buckets.missing_identity.map((it) => (
                <div key={it.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span dir="ltr" className="rounded bg-[#242333] px-2 py-0.5 font-mono font-black text-white">
                      #{it.serial_no}
                    </span>
                    <span className="font-bold text-[#242333]">
                      ART: <b dir="ltr">{it.art_code?.trim() || '— ناقص —'}</b> · DESIGN:{' '}
                      <b dir="ltr">{it.design_no?.trim() || '— ناقص —'}</b>
                    </span>
                    {it.title?.trim() && (
                      <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-500">
                        مرجع تاريخي: {it.title}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenDrawer(it.id, canManage ? 'admin' : 'specs')}
                    className="rounded-xl border border-[#54349A] bg-white px-3 py-1.5 font-black text-[#54349A] hover:bg-[#54349A]/5"
                  >
                    مراجعة يدوية
                  </button>
                </div>
              ))}
            </div>
          )
        )}
      </div>

      {/* استرداد الهويات التاريخية المحجوزة */}
      {canManage && <CartelaRecovery />}

      {/* تقرير أداء الكارتيلات مع شرح صريح لمصدر المؤشر */}
      {performance && (
        <div className="overflow-hidden rounded-2xl border border-[#E5E3EB] bg-white shadow-xs" data-testid="cartela-performance-report">
          <div className="border-b border-[#E5E3EB] bg-[#F8F8FA] px-4 py-3">
            <div className="flex items-center gap-2 text-sm font-black text-[#242333]">
              <BarChart3 className="h-4 w-4 text-[#54349A]" />
              <span>تقرير أداء الكارتيلات والطلب على أصنافها المرتبطة</span>
            </div>
            <div
              data-testid="cartela-performance-indicator-source"
              className="mt-2 flex items-start gap-2 rounded-xl border border-[#54349A]/20 bg-white px-3 py-2 text-xs text-slate-700"
            >
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#54349A]" />
              <div>
                <b className="text-[#242333]">مصدر المؤشر: </b>
                {performance.indicatorSourceAr}
              </div>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-right text-xs">
              <thead className="border-b border-[#E5E3EB] bg-slate-50/70 text-[11px] font-black text-slate-600">
                <tr>
                  <th className="px-3 py-2.5">السيريال</th>
                  <th className="px-3 py-2.5">الكارتيلة (ART CODE · DESIGN NO)</th>
                  <th className="px-3 py-2.5">الربط</th>
                  <th className="px-3 py-2.5">إجمالي تسليمات KC</th>
                  <th className="px-3 py-2.5">عهدة نشطة</th>
                  <th className="px-3 py-2.5">عملاء مميزون</th>
                  <th className="px-3 py-2.5">حجوزات الصنف النشطة</th>
                  <th className="px-3 py-2.5">بنود مبيعات الصنف المؤكدة</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {performance.rows.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center font-bold text-slate-400">
                      لا توجد حركات عهد أو طلب مسجلة بعد على الكارتيلات في هذا الفرع.
                    </td>
                  </tr>
                ) : (
                  performance.rows.slice(0, 50).map((row) => {
                    const idInfo = cartelaPrimaryIdentity(row);
                    return (
                      <tr key={row.cartelaId} className="hover:bg-[#F8F8FA]">
                        <td dir="ltr" className="px-3 py-2.5 text-right font-mono font-black text-[#242333]">
                          #{idInfo.serialNo}
                        </td>
                        <td className="px-3 py-2.5">
                          <button
                            type="button"
                            dir="ltr"
                            onClick={() => onOpenDrawer(row.cartelaId, 'specs')}
                            className="font-black text-[#242333] hover:text-[#54349A] hover:underline"
                          >
                            {idInfo.headline}
                          </button>
                        </td>
                        <td className="px-3 py-2.5">
                          {row.linked ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-700">
                              <Layers className="h-3 w-3" /> مرتبطة
                            </span>
                          ) : (
                            <span className="text-slate-400">خارجية</span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 font-mono font-bold text-[#54349A]">{row.deliveriesTotal}</td>
                        <td className="px-3 py-2.5 font-mono font-bold">
                          {row.activeHeld}
                          {row.lateHeld > 0 ? <span className="mr-1 text-rose-600">(متأخر {row.lateHeld})</span> : null}
                        </td>
                        <td className="px-3 py-2.5 font-mono">{row.uniqueCustomers}</td>
                        <td className="px-3 py-2.5 font-mono font-bold text-amber-700">
                          {row.linked ? row.linkedActiveReservations : '—'}
                        </td>
                        <td className="px-3 py-2.5 font-mono font-bold text-emerald-700">
                          {row.linked ? row.linkedConfirmedSalesLines : '—'}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {treeModalCartelaId && (
        <CartelaTreeColorsModal
          cartelaId={treeModalCartelaId}
          onClose={() => setTreeModalCartelaId(null)}
          onChanged={() => {
            void loadAuditData();
            onRefreshLibrary();
          }}
        />
      )}

      {reconcileModalCartelaId && (
        <CartelaStockReconcileModal
          cartelaId={reconcileModalCartelaId}
          onClose={() => setReconcileModalCartelaId(null)}
          onChanged={() => {
            void loadAuditData();
            onRefreshLibrary();
          }}
        />
      )}
    </div>
  );
};
