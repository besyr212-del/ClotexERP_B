import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Link2, Layers, Package, Printer, Unlink } from 'lucide-react';
import {
  cartelaPrimaryIdentity,
  parseCompositionLines,
  type CartelaLabelDto,
  type CartelaLabelListItem,
} from '../../../lib/api/cartelaApi';
import {
  buildCartelaLabelPreviewHtml,
  cartelaQrPayload,
  CARTELA_DEFAULT_FONT_SIZE_PT,
  CARTELA_HEIGHT_MM,
  CARTELA_WIDTH_MM,
  type CartelaLabelData,
} from '../../../lib/printing/renderCartelaLabel';
import { generateQrSvg } from '../../../lib/printing/qrGenerator';
import { states } from '../CartelaLifecycle';

let cachedQrPromise: Promise<string> | null = null;
let cachedQrValue = '';

export function getSharedCartelaQrSvg(): Promise<string> {
  if (cachedQrValue) return Promise.resolve(cachedQrValue);
  if (!cachedQrPromise) {
    cachedQrPromise = generateQrSvg(cartelaQrPayload(), { size: 120, margin: 2 })
      .then((svg) => {
        cachedQrValue = svg;
        return svg;
      })
      .catch(() => '');
  }
  return cachedQrPromise;
}

export function useSharedCartelaQrSvg(): string {
  const [qr, setQr] = useState<string>(cachedQrValue);
  useEffect(() => {
    if (cachedQrValue) {
      setQr(cachedQrValue);
      return;
    }
    let mounted = true;
    void getSharedCartelaQrSvg().then((svg) => {
      if (mounted) setQr(svg);
    });
    return () => {
      mounted = false;
    };
  }, []);
  return qr;
}

export function cartelaRowToLabelData(
  row: CartelaLabelListItem | CartelaLabelDto,
  qrSvg: string,
  hideLogo = false,
): CartelaLabelData {
  return {
    artCode: String(row.art_code ?? ''),
    designNo: String(row.design_no ?? ''),
    colour: String(row.colour ?? ''),
    widthValue: String(row.width_value ?? ''),
    widthUnit: String(row.width_unit ?? 'cm'),
    widthToleranceEnabled: Boolean(row.width_tolerance_enabled ?? true),
    widthTolerancePercent: Number(row.width_tolerance_percent ?? 3),
    weightValue: String(row.weight_value ?? ''),
    weightUnit: String(row.weight_unit ?? 'gr/m²'),
    weightToleranceEnabled: Boolean(row.weight_tolerance_enabled ?? true),
    weightTolerancePercent: Number(row.weight_tolerance_percent ?? 5),
    compositionLines: parseCompositionLines(row.composition_lines),
    careSymbols: Array.isArray(row.care_symbols) ? row.care_symbols : [],
    serialNo: String(row.serial_no ?? ''),
    showLogo: hideLogo ? false : Boolean(row.show_logo ?? true),
    fontSizePt: Number(row.font_size_pt ?? CARTELA_DEFAULT_FONT_SIZE_PT),
    qrSvg,
  };
}

const fmtQty = (raw: string | number | undefined | null): string => {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
};

export interface LazyStickerPreviewCardProps {
  item: CartelaLabelListItem;
  qrSvg: string;
  selected: boolean;
  hideLogo?: boolean;
  activeDrawerId?: string | null;
  onToggleSelect: (id: string) => void;
  onOpen: (item: CartelaLabelListItem) => void;
  onQuickPrint: (item: CartelaLabelListItem) => void;
}

export const LazyStickerPreviewCard: React.FC<LazyStickerPreviewCardProps> = React.memo(({
  item,
  qrSvg,
  selected,
  hideLogo = false,
  activeDrawerId,
  onToggleSelect,
  onOpen,
  onQuickPrint,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    if (inView) return;
    const node = hostRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '260px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [inView]);

  const previewHtml = useMemo(() => {
    if (!inView) return '';
    return buildCartelaLabelPreviewHtml(cartelaRowToLabelData(item, qrSvg, hideLogo));
  }, [inView, item, qrSvg, hideLogo]);

  const identity = useMemo(() => cartelaPrimaryIdentity(item), [item]);
  const isLinked = Boolean(item.linked || item.fabric_item_id);
  const isTreeOnly = !isLinked && item.external_kind === 'TREE';
  const metersText = fmtQty(item.stock_meters);
  const kgText = fmtQty(item.stock_kg);
  const rolls = Number(item.stock_rolls ?? 0);
  const reservedRolls = Number(item.reserved_rolls ?? 0);
  const colorCount = Number(item.color_count ?? 0);
  const colorsInStock = Number(item.colors_in_stock ?? 0);
  const copiesHeld = Number(item.copies_held ?? 0);
  const copiesAvail = item.copies_available;
  const isActiveCard = activeDrawerId === item.id;

  return (
    <article
      ref={hostRef}
      data-testid={`cartela-sticker-card-${item.serial_no}`}
      className={`group flex flex-col overflow-hidden rounded-2xl border bg-white transition-all ${
        isActiveCard
          ? 'border-[#54349A] ring-2 ring-[#54349A]/20 shadow-md'
          : selected
          ? 'border-[#54349A]/70 bg-[#54349A]/[0.02] shadow-sm'
          : 'border-[#E5E3EB] hover:border-[#54349A]/45 hover:shadow-md'
      }`}
    >
      {/* شريط البطاقة العلوي: تحديد + هوية سريعة + طباعة مباشرة */}
      <div className="flex items-center justify-between gap-2 border-b border-[#E5E3EB]/70 bg-[#F8F8FA] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect(item.id);
            }}
            aria-label={`تحديد الكارتيلة ${item.serial_no}`}
            data-testid={`cartela-select-${item.serial_no}`}
            className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition ${
              selected
                ? 'border-[#54349A] bg-[#54349A] text-white'
                : 'border-slate-300 bg-white text-transparent hover:border-[#54349A]'
            }`}
          >
            <Check className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onOpen(item)}
            className="min-w-0 text-right"
            title="فتح تفاصيل الكارتيلة"
          >
            <div className="flex items-center gap-1.5">
              <span dir="ltr" className="rounded-md bg-[#242333] px-1.5 py-0.5 font-mono text-xs font-black text-white">
                #{identity.serialNo || '—'}
              </span>
              {item.lifecycle && item.lifecycle !== 'active' && (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-800">
                  {states[item.lifecycle] ?? item.lifecycle}
                </span>
              )}
            </div>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isLinked ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-700">
              <Link2 className="h-3 w-3" /> مرتبطة
            </span>
          ) : isTreeOnly ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-violet-50 px-2 py-0.5 text-[11px] font-bold text-[#54349A]">
              <Layers className="h-3 w-3" /> شجرة
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-600">
              <Unlink className="h-3 w-3" /> خارجية
            </span>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onQuickPrint(item);
            }}
            aria-label={`طباعة ستيكر الكارتيلة ${item.serial_no}`}
            title="طباعة ستيكر 80×50"
            data-testid={`cartela-quick-print-${item.serial_no}`}
            className="rounded-lg border border-[#E5E3EB] bg-white p-1.5 text-slate-600 transition hover:border-[#54349A]/40 hover:text-[#54349A]"
          >
            <Printer className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* معاينة الستيكر الحراري الحقيقي بنسبة 80:50 دون تمطيط أو صور وهمية */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => onOpen(item)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpen(item);
          }
        }}
        data-testid={`cartela-open-${item.serial_no}`}
        className="relative cursor-pointer bg-slate-50/70 p-2.5 transition group-hover:bg-[#54349A]/[0.02]"
      >
        <div
          className="relative w-full overflow-hidden rounded-lg border border-slate-300 bg-white shadow-sm"
          style={{ aspectRatio: `${CARTELA_WIDTH_MM} / ${CARTELA_HEIGHT_MM}` }}
        >
          {inView && previewHtml ? (
            <iframe
              title={`sticker-${item.serial_no}`}
              srcDoc={previewHtml}
              scrolling="no"
              tabIndex={-1}
              className="pointer-events-none block h-full w-full border-0 bg-white"
            />
          ) : (
            <div className="flex h-full w-full flex-col justify-between p-3 text-left" dir="ltr">
              <div>
                <div className="truncate text-xs font-black text-[#242333]">{identity.artCode || '—'}</div>
                <div className="truncate font-mono text-[11px] font-bold text-slate-500">{identity.designNo || '—'}</div>
              </div>
              <div className="self-end font-mono text-lg font-black text-[#242333]">{identity.serialNo}</div>
            </div>
          )}
        </div>
      </div>

      {/* شريط البيانات التشغيلية السفلي: الهوية + الألوان + توفر القماش (م/كغ مستقلان) + نسخ KC */}
      <button
        type="button"
        onClick={() => onOpen(item)}
        className="flex flex-1 flex-col justify-between gap-2 border-t border-[#E5E3EB]/80 bg-white px-3 py-2.5 text-right"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div dir="ltr" className="truncate text-right text-sm font-black text-[#242333]">
              {identity.artCode || 'بدون اسم خامة'}
            </div>
            <div dir="ltr" className="truncate text-right font-mono text-xs font-bold text-[#54349A]">
              {identity.designNo ? `DESIGN: ${identity.designNo}` : 'بدون كود دسان'}
            </div>
          </div>
          <span
            className={`shrink-0 rounded-lg px-2 py-1 text-[11px] font-bold ${
              !isLinked ? 'bg-slate-100 text-slate-600' : 'bg-[#F8F8FA] text-slate-700'
            }`}
          >
            {!isLinked ? `${colorCount} لون · خارجية` : `${colorCount} لون · متوفر ${colorsInStock}`}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-1.5 border-t border-slate-100 pt-2 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="font-bold text-slate-500">توفر القماش:</span>
            {!isLinked ? (
              <span
                data-testid={`card-unlinked-${item.serial_no}`}
                className="rounded-full bg-slate-100 px-2 py-0.5 font-bold text-slate-600"
              >
                غير مرتبطة — لا بيانات مخزون
              </span>
            ) : rolls > 0 || metersText || kgText ? (
              <div className="flex flex-wrap items-center gap-1.5 font-black text-emerald-700" dir="rtl">
                <span className="rounded bg-emerald-50 px-1.5 py-0.5">{rolls} توب</span>
                <span className="rounded bg-emerald-50/70 px-1.5 py-0.5">
                  م: <bdi dir="ltr" className="font-mono">{metersText ?? '—'}</bdi>
                </span>
                <span className="rounded bg-sky-50 px-1.5 py-0.5 text-sky-800">
                  كغ: <bdi dir="ltr" className="font-mono">{kgText ?? '—'}</bdi>
                </span>
                {reservedRolls > 0 ? <span className="text-amber-700">(محجوز {reservedRolls})</span> : null}
              </div>
            ) : (
              <span
                data-testid={`card-exhausted-${item.serial_no}`}
                className="rounded-full bg-rose-50 px-2 py-0.5 font-bold text-rose-600"
              >
                نافد (0){reservedRolls > 0 ? ` · محجوز ${reservedRolls}` : ''}
              </span>
            )}
          </div>

          <div className="flex items-center justify-between gap-1">
            <span className="inline-flex items-center gap-1 font-bold text-slate-500">
              <Package className="h-3 w-3 text-slate-400" /> نسخ KC:
            </span>
            <span className="font-bold text-slate-700">
              {item.copies_tracked && copiesAvail !== null && copiesAvail !== undefined
                ? `متاح ${copiesAvail}`
                : 'بلا سقف عددي'}
              {' · '}
              <span className={copiesHeld > 0 ? 'font-black text-[#54349A]' : 'text-slate-500'}>
                مسلّم {copiesHeld}
              </span>
            </span>
          </div>
        </div>
      </button>
    </article>
  );
});

LazyStickerPreviewCard.displayName = 'LazyStickerPreviewCard';
