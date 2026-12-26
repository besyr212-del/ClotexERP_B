import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  Barcode,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Layers,
  Loader2,
  Package,
  Search,
  ShoppingBag,
  Warehouse,
} from 'lucide-react';
import {
  cartelaPrimaryIdentity,
  fetchCartelaQuickInquiry,
  type CartelaQuickInquiryResult,
  type QuickInquiryColorRow,
} from '../../../lib/api/cartelaApi';
import {
  lookupCartelaScan,
  type CartelaAmbiguousCandidate,
} from '../../../lib/api/cartelaColorApi';
import { scanCartelaCopy, type ScannedCopy } from '../../../lib/api/cartelaCustodyApi';
import { ApiRequestError } from '../../../lib/api/client';

const fmtNum = (n: number, maxFrac = 2) =>
  Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: maxFrac });

interface RecentScanEntry {
  token: string;
  cartelaId: string;
  label: string;
  matchedColorCode?: string | null;
}

export interface CartelaQuickInquiryPanelProps {
  /** عند التمرير داخل درج التفاصيل، يعرض توفر هذه الكارتيلة مباشرة بدون شريط المسح المتتالي */
  fixedCartelaId?: string | null;
  warehouseIds?: string[];
  canCreateReservationOrOrder?: boolean;
  onOpenCartelaDrawer?: (cartelaId: string) => void;
}

export const CartelaQuickInquiryPanel: React.FC<CartelaQuickInquiryPanelProps> = ({
  fixedCartelaId = null,
  warehouseIds = [],
  canCreateReservationOrOrder = true,
  onOpenCartelaDrawer,
}) => {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);

  const [scanInput, setScanInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ambiguous, setAmbiguous] = useState<CartelaAmbiguousCandidate[]>([]);
  const [kcCopyInfo, setKcCopyInfo] = useState<ScannedCopy | null>(null);
  const [matchedColor, setMatchedColor] = useState<{
    code: string;
    barcode: string;
    archived?: boolean;
    archiveReason?: string;
  } | null>(null);
  const [inquiry, setInquiry] = useState<CartelaQuickInquiryResult | null>(null);
  const [recentScans, setRecentScans] = useState<RecentScanEntry[]>([]);
  const [colorFilter, setColorFilter] = useState<'ALL' | 'IN_STOCK' | 'EXHAUSTED'>('ALL');
  const [expandedColorKeys, setExpandedColorKeys] = useState<Set<string>>(new Set());

  const focusScanner = useCallback(() => {
    if (fixedCartelaId) return;
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [fixedCartelaId]);

  const loadInquiryById = useCallback(
    async (
      cartelaId: string,
      opts?: {
        scanToken?: string;
        colorMatch?: { code: string; barcode: string; archived?: boolean; archiveReason?: string } | null;
        kcInfo?: ScannedCopy | null;
      },
    ) => {
      setBusy(true);
      setError(null);
      setAmbiguous([]);
      try {
        const res = await fetchCartelaQuickInquiry(cartelaId, warehouseIds);
        setInquiry(res);
        setMatchedColor(opts?.colorMatch ?? null);
        setKcCopyInfo(opts?.kcInfo ?? null);
        setExpandedColorKeys(new Set());
        if (opts?.scanToken) {
          const idInfo = cartelaPrimaryIdentity(res.cartela);
          setRecentScans((prev) => {
            const next: RecentScanEntry = {
              token: opts.scanToken!,
              cartelaId: res.cartela.id,
              label: `${idInfo.headline} (#${idInfo.serialNo})`,
              matchedColorCode: opts.colorMatch?.code ?? null,
            };
            return [next, ...prev.filter((x) => x.token.toUpperCase() !== opts.scanToken!.toUpperCase())].slice(0, 8);
          });
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'تعذّر تحميل بطاقة التوفر الفوري');
      } finally {
        setBusy(false);
        focusScanner();
      }
    },
    [warehouseIds, focusScanner],
  );

  useEffect(() => {
    if (fixedCartelaId) {
      void loadInquiryById(fixedCartelaId);
    } else {
      focusScanner();
    }
  }, [fixedCartelaId, loadInquiryById, focusScanner]);

  const handleScanSubmit = async (rawOverride?: string) => {
    const token = (rawOverride ?? scanInput).trim();
    if (!token) return;
    setBusy(true);
    setError(null);
    setAmbiguous([]);
    setKcCopyInfo(null);
    setMatchedColor(null);

    try {
      // 1) مسح نسخة مادية KC... -> فصل تام بين باركود النسخة المادية وباركود التوب/اللون
      if (/^KC\d+$/i.test(token)) {
        const copy = await scanCartelaCopy(token);
        setScanInput('');
        await loadInquiryById(copy.cartelaId, {
          scanToken: token,
          kcInfo: copy,
          colorMatch: copy.colorCode ? { code: copy.colorCode, barcode: copy.barcode } : null,
        });
        return;
      }

      // 2) مسح سيريال كارتيلة (0014) أو باركود لون فرعي (0014-DOT-QA-R1 / DOT-QA-R1)
      const hit = await lookupCartelaScan(token);
      setScanInput('');
      await loadInquiryById(hit.id, {
        scanToken: token,
        colorMatch:
          hit.match_type === 'color' && hit.color
            ? {
                code: hit.color.color_code,
                barcode: hit.color.barcode_code,
                archived: hit.color_archived,
                archiveReason: hit.color_archive_reason,
              }
            : null,
      });
    } catch (e) {
      if (e instanceof ApiRequestError && e.statusCode === 409 && e.body?.code === 'CARTELA_AMBIGUOUS') {
        const rawDetails = e.body?.details ?? (e.body as { data?: unknown } | undefined)?.data;
        const candidates = Array.isArray(rawDetails) ? (rawDetails as CartelaAmbiguousCandidate[]) : [];
        setAmbiguous(candidates);
        setError(e.message || 'الرقم مشترك بين أكثر من كارتيلة؛ اختر الكارتيلة المقصودة:');
      } else {
        setError(e instanceof Error ? e.message : 'لم يُعثر على كارتيلة أو لون مطابق لهذا المسح');
      }
      setBusy(false);
      focusScanner();
    }
  };

  const toggleExpandColor = (key: string) => {
    setExpandedColorKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const sortedColors = useMemo<QuickInquiryColorRow[]>(() => {
    if (!inquiry) return [];
    const base = inquiry.colors.filter((c) => {
      if (colorFilter === 'IN_STOCK') return !c.exhausted;
      if (colorFilter === 'EXHAUSTED') return c.exhausted;
      return true;
    });
    if (!matchedColor) return base;
    const mc = matchedColor.code.trim().toUpperCase();
    const mb = matchedColor.barcode.trim().toUpperCase();
    return [...base].sort((a, b) => {
      const aHit =
        a.colorCode.trim().toUpperCase() === mc || (a.barcodeCode ?? '').trim().toUpperCase() === mb ? 0 : 1;
      const bHit =
        b.colorCode.trim().toUpperCase() === mc || (b.barcodeCode ?? '').trim().toUpperCase() === mb ? 0 : 1;
      return aHit - bHit;
    });
  }, [inquiry, colorFilter, matchedColor]);

  const identity = useMemo(
    () => (inquiry ? cartelaPrimaryIdentity(inquiry.cartela) : null),
    [inquiry],
  );

  return (
    <section
      className="space-y-4"
      dir="rtl"
      data-testid={fixedCartelaId ? 'cartela-drawer-availability' : 'cartela-quick-inquiry-panel'}
    >
      {/* شريط المسح المتتالي للهاتف وقارئ Zebra (مخفي عند التضمين داخل درج كارتيلة محددة) */}
      {!fixedCartelaId && (
        <div className="rounded-2xl border border-[#54349A]/25 bg-white p-4 shadow-sm">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#54349A]/10 text-[#54349A]">
                <Barcode className="h-4 w-4" />
              </span>
              <div>
                <h2 className="text-sm font-black text-[#242333]">المسح المتتالي والاستعلام الفوري عن التوفر</h2>
                <p className="text-xs text-slate-500">
                  امسح سيريال الكارتيلة (<span dir="ltr">0014</span>) أو باركود اللون (<span dir="ltr">0014-DOT-QA-R1</span>) أو نسخة العهدة (<span dir="ltr">KC...</span>) — الحقل يبقى جاهزاً للمسحة التالية تلقائياً.
                </p>
              </div>
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleScanSubmit();
            }}
            className="flex flex-col gap-2 sm:flex-row"
          >
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                ref={inputRef}
                type="text"
                dir="ltr"
                value={scanInput}
                onChange={(e) => setScanInput(e.target.value)}
                placeholder="0014 / 0014-DOT-QA-R1 / KC0000001 ..."
                data-testid="cartela-quick-scan-input"
                className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] py-2.5 pr-9 pl-3 text-left font-mono text-sm font-bold text-[#242333] focus:border-[#54349A] focus:bg-white focus:outline-none"
              />
            </div>
            <button
              type="submit"
              disabled={busy || !scanInput.trim()}
              data-testid="cartela-quick-scan-submit"
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#54349A] px-5 py-2.5 text-sm font-black text-white transition hover:bg-[#462a82] disabled:opacity-50"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Barcode className="h-4 w-4" />}
              استعلام فوري
            </button>
          </form>

          {recentScans.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2.5">
              <span className="text-[11px] font-bold text-slate-400">آخر المسحات:</span>
              {recentScans.map((item) => (
                <button
                  key={item.token}
                  type="button"
                  onClick={() => void handleScanSubmit(item.token)}
                  className="rounded-full border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-1 text-xs font-bold text-[#242333] transition hover:border-[#54349A]/50 hover:bg-white"
                >
                  <span dir="ltr">{item.token}</span> · {item.label}
                </button>
              ))}
            </div>
          )}

          {error && (
            <div
              role="alert"
              data-testid="cartela-quick-scan-error"
              className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs font-bold text-amber-900"
            >
              {error}
            </div>
          )}

          {ambiguous.length > 0 && (
            <div className="mt-3 grid gap-2 sm:grid-cols-2" data-testid="cartela-quick-scan-ambiguous">
              {ambiguous.map((cand) => {
                const cid = cartelaPrimaryIdentity(cand);
                return (
                  <button
                    key={cand.id ?? cand.serial_no}
                    type="button"
                    disabled={!cand.id}
                    onClick={() => cand.id && void loadInquiryById(cand.id, { scanToken: cand.serial_no })}
                    className="flex items-center justify-between rounded-xl border border-[#E5E3EB] bg-white p-3 text-right transition hover:border-[#54349A]"
                  >
                    <div>
                      <div dir="ltr" className="text-sm font-black text-[#242333]">{cid.headline}</div>
                      <div className="text-xs text-slate-500">
                        {cand.linked ? `مرتبطة (${cand.linked_item_name ?? ''})` : 'خارجية غير مرتبطة'} · {cand.color_count ?? 0} لون
                      </div>
                    </div>
                    <span dir="ltr" className="rounded-lg bg-[#242333] px-2 py-1 font-mono text-xs font-black text-white">
                      #{cid.serialNo}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* حالة التحميل */}
      {busy && !inquiry && (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-[#E5E3EB] bg-white py-10 text-sm font-bold text-slate-500">
          <Loader2 className="h-5 w-5 animate-spin text-[#54349A]" /> جاري جلب بيانات التوفر...
        </div>
      )}

      {/* بطاقة التوفر الفوري */}
      {inquiry && identity && (
        <div
          className="overflow-hidden rounded-2xl border border-[#E5E3EB] bg-white shadow-sm"
          data-testid="cartela-availability-card"
        >
          {/* شريط تنبيه النسخة المادية KC عند مسح باركود KC */}
          {kcCopyInfo && (
            <div
              data-testid="cartela-kc-scan-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-violet-200 bg-violet-50/80 px-4 py-2.5 text-xs"
            >
              <div className="font-bold text-[#242333]">
                نسخة كارتيلة مادية <span dir="ltr" className="font-mono font-black text-[#54349A]">{kcCopyInfo.barcode}</span>
                {kcCopyInfo.colorName || kcCopyInfo.colorCode
                  ? ` · اللون: ${kcCopyInfo.colorName || kcCopyInfo.colorCode}`
                  : ''}
              </div>
              <div className="font-black">
                {kcCopyInfo.heldBy ? (
                  <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-amber-800">
                    في عهدة: {kcCopyInfo.heldBy.customerName} ({kcCopyInfo.heldBy.voucherNo})
                  </span>
                ) : (
                  <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-emerald-800">
                    نسخة متاحة بالمكتبة (ليست سلعة مباعة)
                  </span>
                )}
              </div>
            </div>
          )}

          {/* شريط تنبيه باركود اللون الممسوح */}
          {matchedColor && (
            <div
              data-testid="cartela-color-scan-banner"
              className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs font-bold ${
                matchedColor.archived
                  ? 'border-rose-200 bg-rose-50 text-rose-800'
                  : 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
              }`}
            >
              <span>
                اللون الممسوح:{' '}
                <bdi dir="ltr" style={{ direction: 'ltr', unicodeBidi: 'isolate' }} className="inline-block font-mono font-black">
                  {matchedColor.code}
                </bdi>{' '}
                (باركود:{' '}
                <bdi dir="ltr" style={{ direction: 'ltr', unicodeBidi: 'isolate' }} className="inline-block font-mono">
                  {matchedColor.barcode}
                </bdi>
                )
              </span>
              {matchedColor.archived && (
                <span className="inline-flex items-center gap-1 font-black">
                  <AlertTriangle className="h-3.5 w-3.5" /> {matchedColor.archiveReason || 'باركود مؤرشف'}
                </span>
              )}
            </div>
          )}

          {/* رأس بطاقة التوفر: الهوية الرسمية + أفعال رسمية */}
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#E5E3EB] bg-[#F8F8FA] px-4 py-3.5">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span dir="ltr" className="rounded-lg bg-[#242333] px-2.5 py-1 font-mono text-xs font-black text-white">
                  #{identity.serialNo}
                </span>
                <h3 dir="ltr" className="text-base font-black text-[#242333]">
                  {identity.artCode || 'بدون اسم خامة'}
                </h3>
                {identity.designNo && (
                  <span dir="ltr" className="rounded-lg bg-[#54349A]/10 px-2.5 py-0.5 font-mono text-xs font-black text-[#54349A]">
                    DESIGN: {identity.designNo}
                  </span>
                )}
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                    inquiry.linked
                      ? 'bg-emerald-100 text-emerald-800'
                      : 'bg-slate-200 text-slate-700'
                  }`}
                >
                  {inquiry.linked ? 'مرتبطة بالمخزون' : 'خارجية غير مرتبطة'}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                {inquiry.cartela.widthValue && (
                  <span>
                    العرض: <b dir="ltr">{inquiry.cartela.widthValue} {inquiry.cartela.widthUnit}</b>
                  </span>
                )}
                {inquiry.cartela.weightValue && (
                  <span>
                    الوزن المرجعي (GSM): <b dir="ltr">{inquiry.cartela.weightValue} {inquiry.cartela.weightUnit}</b>
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {canCreateReservationOrOrder && inquiry.linked && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const q = new URLSearchParams({ new: '1' });
                      const term = inquiry.cartela.designNo || inquiry.cartela.artCode || inquiry.cartela.serialNo;
                      if (term) q.set('search', term);
                      if (inquiry.cartela.fabricItemId) q.set('itemId', inquiry.cartela.fabricItemId);
                      if (matchedColor?.code) q.set('color', matchedColor.code);
                      navigate(`/inventory/reservations?${q.toString()}`);
                    }}
                    data-testid="cartela-inquiry-reserve-btn"
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#54349A]/30 bg-white px-3 py-1.5 text-xs font-black text-[#54349A] transition hover:bg-[#54349A]/5"
                  >
                    <Layers className="h-3.5 w-3.5" /> حجز بضاعة
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate('/orders')}
                    data-testid="cartela-inquiry-order-btn"
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#54349A] px-3.5 py-1.5 text-xs font-black text-white transition hover:bg-[#462a82]"
                  >
                    <ShoppingBag className="h-3.5 w-3.5" /> إنشاء طلبية
                  </button>
                </>
              )}
              {!fixedCartelaId && onOpenCartelaDrawer && (
                <button
                  type="button"
                  onClick={() => onOpenCartelaDrawer(inquiry.cartela.id)}
                  className="inline-flex items-center gap-1 rounded-xl border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
                >
                  <ExternalLink className="h-3.5 w-3.5" /> بطاقة الكارتيلة
                </button>
              )}
            </div>
          </div>

          {/* محتوى التوفر: حالة خارجية غير مرتبطة vs مرتبطة بالمخزون */}
          {!inquiry.linked || !inquiry.summary ? (
            <div className="p-5" data-testid="cartela-unlinked-stock-notice">
              <div className="rounded-xl border border-slate-200 bg-[#F8F8FA] p-4 text-center">
                <p className="text-sm font-black text-[#242333]">غير مرتبطة — لا بيانات مخزون</p>
                <p className="mt-1 text-xs text-slate-500">
                  هذه الكارتيلة خارجية مستقلة غير مربوطة بصنف مخزني في هذا الفرع. لا يُفترض لها رصيد أقمشة.
                </p>
                <div className="mt-3 inline-flex items-center gap-2 rounded-lg bg-white px-3 py-1.5 text-xs font-bold text-slate-700 shadow-xs">
                  <Package className="h-3.5 w-3.5 text-[#54349A]" />
                  نسخ الكارتيلة المادية (KC): متاح{' '}
                  {inquiry.custody.tracked && inquiry.custody.available !== null
                    ? inquiry.custody.available
                    : 'غير محدد'}{' '}
                  · مسلّم للعملاء {inquiry.custody.held}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-4 p-4">
              {/* بطاقات الملخص الأربع — الطول (م) والوزن (كغ) منفصلان تماماً */}
              <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
                <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/40 p-3" data-testid="inquiry-kpi-available">
                  <div className="text-[11px] font-bold text-emerald-800">المتاح الفعلي للبيع</div>
                  <div className="mt-1 text-base font-black text-emerald-950">
                    {inquiry.summary.availableRolls} توب
                  </div>
                  <div className="mt-1 flex flex-col gap-0.5 text-[11px] font-bold">
                    <span className="text-emerald-800">الطول (م): <bdi dir="ltr" className="font-mono">{fmtNum(inquiry.summary.availableMeters)}</bdi></span>
                    <span className="text-sky-800">الوزن (كغ): <bdi dir="ltr" className="font-mono">{fmtNum(inquiry.summary.availableKg)}</bdi></span>
                  </div>
                </div>

                <div className="rounded-xl border border-amber-200/80 bg-amber-50/40 p-3" data-testid="inquiry-kpi-reserved">
                  <div className="text-[11px] font-bold text-amber-800">المحجوز الفعّال</div>
                  <div className="mt-1 text-base font-black text-amber-950">
                    {inquiry.summary.reservedRolls} توب
                  </div>
                  <div className="mt-1 flex flex-col gap-0.5 text-[11px] font-bold">
                    <span className="text-amber-800">الطول (م): <bdi dir="ltr" className="font-mono">{fmtNum(inquiry.summary.reservedMeters)}</bdi></span>
                    <span className="text-amber-900">الوزن (كغ): <bdi dir="ltr" className="font-mono">{fmtNum(inquiry.summary.reservedKg)}</bdi></span>
                  </div>
                </div>

                <div className="rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] p-3">
                  <div className="text-[11px] font-bold text-slate-600">تغطية الألوان</div>
                  <div className="mt-1 text-base font-black text-[#242333]">
                    {inquiry.summary.inStockColors} / {inquiry.summary.totalColors} متوفر
                  </div>
                  <div className="mt-0.5 text-xs font-bold text-rose-600">
                    {Math.max(0, inquiry.summary.totalColors - inquiry.summary.inStockColors)} لون نافد (0)
                  </div>
                </div>

                <div className="rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] p-3" data-testid="inquiry-kpi-kc">
                  <div className="text-[11px] font-bold text-slate-600">نسخ الكارتيلة (KC)</div>
                  <div className="mt-1 text-base font-black text-[#54349A]">
                    {inquiry.custody.tracked && inquiry.custody.available !== null
                      ? `${inquiry.custody.available} متاح`
                      : 'بلا سقف عددي'}
                  </div>
                  <div className="mt-0.5 text-xs font-bold text-slate-600">
                    مسلّم: {inquiry.custody.held}
                    {inquiry.custody.late > 0 ? ` · متأخر ${inquiry.custody.late}` : ''}
                  </div>
                </div>
              </div>

              {/* شريط فلتر جدول الألوان */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-black text-[#242333]">
                  تفصيل كافة الألوان ({inquiry.colors.length}) — اضغط على الكمية لعرض المستودعات واللوطات
                </div>
                <div className="flex items-center gap-1 rounded-xl bg-[#F8F8FA] p-1 text-xs">
                  {(
                    [
                      ['ALL', `الكل (${inquiry.colors.length})`],
                      ['IN_STOCK', `متوفر (${inquiry.colors.filter((c) => !c.exhausted).length})`],
                      ['EXHAUSTED', `نافد 0 (${inquiry.colors.filter((c) => c.exhausted).length})`],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setColorFilter(key)}
                      className={`rounded-lg px-2.5 py-1 font-bold transition ${
                        colorFilter === key ? 'bg-[#54349A] text-white' : 'text-slate-600 hover:text-[#242333]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* جدول الألوان شاملاً النافد (0) + توسيع المستودعات واللوطات */}
              <div className="overflow-x-auto rounded-xl border border-[#E5E3EB]">
                <table className="w-full min-w-[580px] text-right text-xs">
                  <thead className="border-b border-[#E5E3EB] bg-[#F8F8FA] text-[11px] font-black text-slate-600">
                    <tr>
                      <th className="px-3 py-2.5">اللون والكود</th>
                      <th className="px-3 py-2.5">باركود اللون</th>
                      <th className="px-3 py-2.5">المتاح (توب)</th>
                      <th className="px-3 py-2.5">الطول (م)</th>
                      <th className="px-3 py-2.5">الوزن (كغ)</th>
                      <th className="px-3 py-2.5">المحجوز</th>
                      <th className="px-3 py-2.5">المستودع / اللوط</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {sortedColors.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-6 text-center font-bold text-slate-400">
                          لا توجد ألوان مطابقة للفلتر الحالي
                        </td>
                      </tr>
                    ) : (
                      sortedColors.map((row) => {
                        const isScanned =
                          matchedColor &&
                          (row.colorCode.trim().toUpperCase() === matchedColor.code.trim().toUpperCase() ||
                            (row.barcodeCode ?? '').trim().toUpperCase() === matchedColor.barcode.trim().toUpperCase());
                        const expanded = expandedColorKeys.has(row.key);
                        const canExpand = row.warehousesLots.length > 0;
                        return (
                          <React.Fragment key={row.key}>
                            <tr
                              data-testid={`inquiry-color-row-${row.colorCode || row.key}`}
                              className={`transition ${
                                isScanned
                                  ? 'bg-[#54349A]/[0.07]'
                                  : row.exhausted
                                  ? 'bg-slate-50/60 text-slate-500'
                                  : 'hover:bg-[#F8F8FA]'
                              }`}
                            >
                              <td className="px-3 py-2.5 font-bold text-[#242333]">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span>{row.colorName || '—'}</span>
                                  {row.colorCode && (
                                    <span dir="ltr" className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-black text-slate-700">
                                      {row.colorCode}
                                    </span>
                                  )}
                                  {isScanned && (
                                    <span className="rounded-full bg-[#54349A] px-2 py-0.5 text-[10px] font-black text-white">
                                      مطابق للمسح
                                    </span>
                                  )}
                                  {!row.inCartela && (
                                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                                      بالمخزون فقط
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-3 py-2.5 text-right text-[11px] text-slate-500">
                                <span dir="ltr" className="inline-block font-mono">
                                  {row.barcodeCode || '—'}
                                </span>
                              </td>
                              <td className="px-3 py-2.5">
                                {row.exhausted ? (
                                  <span className="inline-flex rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-black text-rose-700">
                                    0 — نافد
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => canExpand && toggleExpandColor(row.key)}
                                    data-testid={`inquiry-expand-color-${row.colorCode || row.key}`}
                                    className="font-black text-emerald-700 underline decoration-dotted underline-offset-4"
                                  >
                                    {row.availableRolls} توب
                                  </button>
                                )}
                              </td>
                              <td className="px-3 py-2.5 text-right font-bold text-[#242333]">
                                {row.availableMeters > 0 ? (
                                  <>
                                    <span dir="ltr" className="inline-block font-mono">
                                      {fmtNum(row.availableMeters)}
                                    </span>{' '}
                                    م
                                  </>
                                ) : (
                                  <span className="font-mono text-slate-400">0</span>
                                )}
                              </td>
                              <td className="px-3 py-2.5 text-right font-bold text-[#242333]">
                                {row.availableKg > 0 ? (
                                  <>
                                    <span dir="ltr" className="inline-block font-mono">
                                      {fmtNum(row.availableKg)}
                                    </span>{' '}
                                    كغ
                                  </>
                                ) : (
                                  <span className="font-mono text-slate-400">0</span>
                                )}
                              </td>
                              <td className="px-3 py-2.5 font-bold text-amber-700">
                                {row.reservedRolls > 0
                                  ? `${row.reservedRolls} توب (${
                                      row.reservedMeters > 0
                                        ? `${fmtNum(row.reservedMeters)} م`
                                        : `${fmtNum(row.reservedKg)} كغ`
                                    })`
                                  : '0'}
                              </td>
                              <td className="px-3 py-2.5">
                                {canExpand ? (
                                  <button
                                    type="button"
                                    onClick={() => toggleExpandColor(row.key)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-[#E5E3EB] bg-white px-2 py-1 text-[11px] font-bold text-slate-700 hover:border-[#54349A]"
                                  >
                                    <Warehouse className="h-3 w-3 text-[#54349A]" />
                                    {row.warehousesLots.length} مستودع/لوط
                                    {expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                                  </button>
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </td>
                            </tr>
                            {expanded && canExpand && (
                              <tr className="bg-[#F8F8FA]/80" data-testid={`inquiry-lots-${row.colorCode || row.key}`}>
                                <td colSpan={7} className="px-4 py-2.5">
                                  <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                                    {row.warehousesLots.map((wl, idx) => (
                                      <div
                                        key={`${wl.warehouseId}-${wl.lotNo}-${idx}`}
                                        className="flex items-center justify-between rounded-lg border border-[#E5E3EB] bg-white px-3 py-1.5 text-[11px]"
                                      >
                                        <div>
                                          <span className="font-black text-[#242333]">{wl.warehouseName}</span>
                                          <span className="mr-1.5 text-slate-500">
                                            · لوط: <b dir="ltr">{wl.lotNo}</b>
                                          </span>
                                        </div>
                                        <div className="font-bold text-emerald-700">
                                          {wl.availableRolls} توب
                                          {wl.availableMeters > 0 ? ` · ${fmtNum(wl.availableMeters)} م` : ''}
                                          {wl.availableKg > 0 ? ` · ${fmtNum(wl.availableKg)} كغ` : ''}
                                          {wl.reservedRolls > 0 ? (
                                            <span className="mr-1 text-amber-700">(محجوز {wl.reservedRolls})</span>
                                          ) : null}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
