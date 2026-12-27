import { useWorkspaceTabActive } from '../../../lib/workspace/tabContext';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  Layers,
  Link2,
  Loader2,
  Package,
  Palette,
  Pencil,
  Printer,
  ShieldAlert,
  Sparkles,
  Unlink,
  Warehouse,
  X,
} from 'lucide-react';
import {
  cartelaPrimaryIdentity,
  convertCartelaToTree,
  getCartelaLabel,
  parseCompositionLines,
  previewConvertCartelaToTree,
  type CartelaLabelDto,
  type ConvertToTreePreview,
} from '../../../lib/api/cartelaApi';
import {
  generateCartelaCopies,
  listCartelaStock,
  listCartelaStockColors,
  listCustodyRows,
  setCartelaStock,
  type CustodyRow,
  type StockRow,
} from '../../../lib/api/cartelaCustodyApi';
import { formatCompositionForLabel } from '../../../lib/cartela/careSymbols';
import {
  buildCartelaLabelPreviewHtml,
  CARTELA_HEIGHT_MM,
  CARTELA_WIDTH_MM,
} from '../../../lib/printing/renderCartelaLabel';
import { openDocumentPrintWindow } from '../../../lib/printing/documentPrint';
import { fmtDate } from '../../../lib/dateFormat';
import { useToast } from '../../NonBlockingToast';
import { CartelaColorSwatchesPanel } from '../CartelaColorPanels';
import { CartelaLifecycle, states } from '../CartelaLifecycle';
import { CartelaStockReconcileModal } from '../CartelaStockReconcileModal';
import { CartelaTreeColorsModal } from '../CartelaTreeColorsModal';
import { CartelaQuickInquiryPanel } from './CartelaQuickInquiryPanel';
import { cartelaRowToLabelData, useSharedCartelaQrSvg } from './LazyStickerPreviewCard';

export type DrawerTabKey = 'specs' | 'colors' | 'availability' | 'custody' | 'admin';

export interface CartelaDetailDrawerProps {
  cartelaId: string;
  initialTab?: DrawerTabKey;
  warehouseIds?: string[];
  canManage: boolean;
  hideLogo?: boolean;
  onClose: () => void;
  onEditSpecs: (cartelaId: string) => void;
  onPrintSticker: (row: CartelaLabelDto) => void;
  onSwitchCartela: (nextCartelaId: string) => void;
  onDataChanged: () => void;
}

export const CartelaDetailDrawer: React.FC<CartelaDetailDrawerProps> = ({
  cartelaId,
  initialTab = 'specs',
  warehouseIds = [],
  canManage,
  hideLogo = false,
  onClose,
  onEditSpecs,
  onPrintSticker,
  onSwitchCartela,
  onDataChanged,
}) => {
  const { showToast } = useToast();
  const qrSvg = useSharedCartelaQrSvg();

  const [tab, setTab] = useState<DrawerTabKey>(initialTab);
  const [loading, setLoading] = useState(true);
  const [row, setRow] = useState<CartelaLabelDto | null>(null);

  // نوافذ فرعية متزامنة
  const [treeColorsOpen, setTreeColorsOpen] = useState(false);
  const [reconcileOpen, setReconcileOpen] = useState(false);
  const [convertPreview, setConvertPreview] = useState<ConvertToTreePreview | null>(null);
  const [convertBusy, setConvertBusy] = useState(false);

  // بيانات تبويب النسخ المادية والعهد KC
  const [stockRows, setStockRows] = useState<StockRow[]>([]);
  const [custodyRows, setCustodyRows] = useState<CustodyRow[]>([]);
  const [custodyLoading, setCustodyLoading] = useState(false);
  const [stockInput, setStockInput] = useState<string>('');
  const [genCount, setGenCount] = useState<number>(3);
  const [genBusy, setGenBusy] = useState(false);

  const loadRow = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getCartelaLabel(cartelaId);
      setRow(data);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحميل الكارتيلة' });
      onClose();
    } finally {
      setLoading(false);
    }
  }, [cartelaId, onClose, showToast]);

  useEffect(() => {
    setTab(initialTab);
  }, [cartelaId, initialTab]);

  useEffect(() => {
    void loadRow();
  }, [loadRow]);

  const tabActive = useWorkspaceTabActive();
  useEffect(() => {
    if (!tabActive) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !treeColorsOpen && !reconcileOpen) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, treeColorsOpen, reconcileOpen, tabActive]);

  const [savedRootQty, setSavedRootQty] = useState<number | null>(null);

  const loadCustodyTab = useCallback(async () => {
    if (!row) return;
    setCustodyLoading(true);
    try {
      const [rootList, colorStocks, openCustody] = await Promise.all([
        listCartelaStock(row.serial_no),
        listCartelaStockColors(row.id),
        listCustodyRows({ search: row.serial_no, status: 'OPEN' }),
      ]);
      const rootRow = rootList.find((s) => s.cartelaId === row.id && !s.colorId) ?? null;
      const merged = [...(rootRow ? [rootRow] : []), ...colorStocks];
      setStockRows(merged);
      setSavedRootQty(rootRow?.quantity ?? null);
      setStockInput(rootRow?.quantity != null ? String(rootRow.quantity) : '');
      setCustodyRows(
        openCustody.filter((c) => c.cartelaId === row.id || c.serialNo === row.serial_no),
      );
    } catch {
      setStockRows([]);
      setSavedRootQty(null);
      setCustodyRows([]);
    } finally {
      setCustodyLoading(false);
    }
  }, [row]);

  useEffect(() => {
    if (tab === 'custody' && row) {
      void loadCustodyTab();
    }
  }, [tab, row, loadCustodyTab]);

  const previewHtml = useMemo(() => {
    if (!row) return '';
    return buildCartelaLabelPreviewHtml(cartelaRowToLabelData(row, qrSvg, hideLogo));
  }, [row, qrSvg, hideLogo]);

  const identity = useMemo(() => (row ? cartelaPrimaryIdentity(row) : null), [row]);
  const compText = useMemo(
    () => (row ? formatCompositionForLabel(parseCompositionLines(row.composition_lines)) : ''),
    [row],
  );

  const handleSaveRootStock = async () => {
    if (!row) return;
    const trimmed = stockInput.trim();
    const qty = trimmed === '' ? null : Math.max(0, Math.floor(Number(trimmed) || 0));
    try {
      await setCartelaStock({ cartelaId: row.id, colorId: null, quantity: qty });
      showToast({ type: 'success', message: 'تم تحديث رصيد نسخ الكارتيلة' });
      await loadCustodyTab();
      onDataChanged();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر حفظ رصيد النسخ' });
    }
  };

  const handleGenerateKcCopies = async () => {
    if (!row) return;
    setGenBusy(true);
    try {
      const res = await generateCartelaCopies({
        cartelaId: row.id,
        colorId: null,
        count: Math.min(50, Math.max(1, Math.floor(genCount || 1))),
      });
      const idInfo = cartelaPrimaryIdentity(row);
      const cardsHtml = res.barcodes
        .map(
          (bc) =>
            `<div style="border:1px solid #cbd5e1;border-radius:8px;padding:10px;margin:6px;display:inline-block;font-family:monospace;text-align:center;min-width:180px">
              <div style="font-size:11px;font-weight:700">${idInfo.headline}</div>
              <div style="font-size:16px;font-weight:900;margin:4px 0">${bc}</div>
              <div style="font-size:10px;color:#64748b">#${idInfo.serialNo} · نسخة عهدة KC</div>
            </div>`,
        )
        .join('');
      openDocumentPrintWindow(
        `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;padding:16px"><h3>باركود النسخ المادية (KC) — #${idInfo.serialNo}</h3>${cardsHtml}</div>`,
        `KC-${idInfo.serialNo}`,
      );
      showToast({ type: 'success', message: `تم توليد ${res.barcodes.length} نسخة مادية (KC)` });
      await loadCustodyTab();
      onDataChanged();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر توليد نسخ KC' });
    } finally {
      setGenBusy(false);
    }
  };

  const handlePreviewConvert = async () => {
    if (!row) return;
    setConvertBusy(true);
    try {
      setConvertPreview(await previewConvertCartelaToTree(row.id));
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت معاينة الربط بالشجرة' });
    } finally {
      setConvertBusy(false);
    }
  };

  const handleConfirmConvert = async () => {
    if (!row || !convertPreview) return;
    setConvertBusy(true);
    try {
      const res = await convertCartelaToTree(row.id, convertPreview.level2Id);
      showToast({ type: 'success', message: `تم ربط الكارتيلة بالشجرة (${res.linkedColours} لون)` });
      setConvertPreview(null);
      await loadRow();
      onDataChanged();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تنفيذ التحويل' });
    } finally {
      setConvertBusy(false);
    }
  };

  const tabs: Array<{ key: DrawerTabKey; label: string; icon: React.ComponentType<{ className?: string }>; adminOnly?: boolean }> = [
    { key: 'specs', label: 'المواصفات والستيكر', icon: Printer },
    { key: 'colors', label: 'الألوان والباركود', icon: Palette },
    { key: 'availability', label: 'توفر القماش', icon: Warehouse },
    { key: 'custody', label: 'النسخ والعهد (KC)', icon: Package },
    { key: 'admin', label: 'إدارة وتدقيق', icon: ShieldAlert, adminOnly: true },
  ];

  return (
    <div
      className="fixed inset-0 z-[1150] flex justify-end bg-slate-950/40 backdrop-blur-[1px]"
      dir="rtl"
      role="dialog"
      aria-modal="true"
      aria-label="بطاقة تفاصيل الكارتيلة"
      data-testid="cartela-detail-drawer"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-full w-full max-w-3xl flex-col overflow-hidden bg-[#F8F8FA] shadow-2xl">
        {/* رأس الدرج */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E3EB] bg-white px-4 py-3">
          <div className="min-w-0">
            {row && identity ? (
              <div className="flex flex-wrap items-center gap-2">
                <span dir="ltr" className="rounded-lg bg-[#242333] px-2.5 py-1 font-mono text-xs font-black text-white">
                  #{identity.serialNo}
                </span>
                <h2 dir="ltr" className="truncate text-base font-black text-[#242333]">
                  {identity.artCode || 'بدون اسم خامة'}
                </h2>
                {identity.designNo && (
                  <span dir="ltr" className="rounded-lg bg-[#54349A]/10 px-2 py-0.5 font-mono text-xs font-black text-[#54349A]">
                    {identity.designNo}
                  </span>
                )}
                {row.lifecycle !== 'active' && (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-800">
                    {states[row.lifecycle] ?? row.lifecycle}
                  </span>
                )}
              </div>
            ) : (
              <span className="text-sm font-bold text-slate-500">بطاقة الكارتيلة</span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {row && (
              <button
                type="button"
                onClick={() => onPrintSticker(row)}
                data-testid="drawer-print-sticker-btn"
                className="inline-flex items-center gap-1 rounded-xl border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs font-bold text-[#242333] hover:border-[#54349A]"
              >
                <Printer className="h-3.5 w-3.5 text-[#54349A]" /> طباعة 80×50
              </button>
            )}
            {row && canManage && (
              <button
                type="button"
                onClick={() => onEditSpecs(row.id)}
                data-testid="drawer-edit-specs-btn"
                className="inline-flex items-center gap-1 rounded-xl bg-[#54349A] px-3 py-1.5 text-xs font-black text-white hover:bg-[#462a82]"
              >
                <Pencil className="h-3.5 w-3.5" /> تعديل المواصفات
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="إغلاق بطاقة الكارتيلة"
              data-testid="drawer-close-btn"
              className="rounded-xl p-1.5 text-slate-500 hover:bg-slate-100 hover:text-[#242333]"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* تبويبات الدرج المتزامنة */}
        <div className="flex gap-1 overflow-x-auto border-b border-[#E5E3EB] bg-white px-4 pt-2">
          {tabs
            .filter((t) => !t.adminOnly || canManage)
            .map((t) => {
              const Icon = t.icon;
              const active = tab === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  data-testid={`drawer-tab-${t.key}`}
                  onClick={() => setTab(t.key)}
                  className={`inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-black transition ${
                    active
                      ? 'border-[#54349A] text-[#54349A]'
                      : 'border-transparent text-slate-500 hover:text-[#242333]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t.label}
                </button>
              );
            })}
        </div>

        {/* جسم الدرج القابل للتمرير */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {loading || !row || !identity ? (
            <div className="flex items-center justify-center gap-2 py-16 text-sm font-bold text-slate-500">
              <Loader2 className="h-5 w-5 animate-spin text-[#54349A]" /> جاري التحميل...
            </div>
          ) : tab === 'specs' ? (
            <div className="space-y-4">
              <div className="mx-auto max-w-md rounded-2xl border border-[#E5E3EB] bg-white p-4 shadow-xs">
                <div
                  className="w-full overflow-hidden rounded-lg border border-slate-300 bg-white"
                  style={{ aspectRatio: `${CARTELA_WIDTH_MM} / ${CARTELA_HEIGHT_MM}` }}
                >
                  <iframe
                    title={`drawer-sticker-${row.serial_no}`}
                    srcDoc={previewHtml}
                    scrolling="no"
                    className="block h-full w-full border-0 bg-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 rounded-2xl border border-[#E5E3EB] bg-white p-4 sm:grid-cols-2">
                <div>
                  <div className="text-[11px] font-bold text-slate-400">ART CODE (اسم الخامة)</div>
                  <div dir="ltr" className="mt-0.5 text-right font-mono text-sm font-black text-[#242333]">
                    {identity.artCode || '—'}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-bold text-slate-400">DESIGN NO (كود الدسان)</div>
                  <div dir="ltr" className="mt-0.5 text-right font-mono text-sm font-black text-[#54349A]">
                    {identity.designNo || '—'}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-bold text-slate-400">SERIAL (السيريال الثابت)</div>
                  <div dir="ltr" className="mt-0.5 text-right font-mono text-sm font-black text-[#242333]">
                    #{identity.serialNo}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-bold text-slate-400">حالة الارتباط بالتصنيف والمخزون</div>
                  <div className="mt-0.5 text-xs font-bold">
                    {row.fabric_item_id ? (
                      <span className="inline-flex items-center gap-1 text-emerald-700">
                        <Link2 className="h-3.5 w-3.5" /> مرتبطة بصنف مخزني فعلي
                      </span>
                    ) : row.external_kind === 'TREE' ? (
                      <span className="inline-flex items-center gap-1 text-[#54349A]">
                        <Layers className="h-3.5 w-3.5" /> مرتبطة بشجرة التصنيفات
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-slate-600">
                        <Unlink className="h-3.5 w-3.5" /> خارجية مستقلة
                      </span>
                    )}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-bold text-slate-400">العرض (WIDTH)</div>
                  <div dir="ltr" className="mt-0.5 text-right font-mono text-sm font-bold text-[#242333]">
                    {row.width_value ? `${row.width_value} ${row.width_unit}` : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-bold text-slate-400">الوزن المرجعي (GSM)</div>
                  <div dir="ltr" className="mt-0.5 text-right font-mono text-sm font-bold text-[#242333]">
                    {row.weight_value ? `${row.weight_value} ${row.weight_unit}` : '—'}
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <div className="text-[11px] font-bold text-slate-400">التركيب (COMP.)</div>
                  <div dir="ltr" className="mt-0.5 text-right font-mono text-xs font-bold text-[#242333]">
                    {compText || row.composition || '—'}
                  </div>
                </div>
              </div>
            </div>
          ) : tab === 'colors' ? (
            <div className="space-y-3">
              {canManage && (row.fabric_item_id || row.external_kind === 'TREE') && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#54349A]/20 bg-white px-4 py-3">
                  <div className="text-xs font-bold text-[#242333]">
                    مزامنة الألوان المعتمدة من شجرة التصنيفات والمخزون لهذه الكارتيلة
                  </div>
                  <button
                    type="button"
                    onClick={() => setTreeColorsOpen(true)}
                    data-testid="drawer-open-tree-colors-btn"
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#54349A] px-3 py-1.5 text-xs font-black text-white hover:bg-[#462a82]"
                  >
                    <Sparkles className="h-3.5 w-3.5" /> ألوان شجرة التصنيفات
                  </button>
                </div>
              )}
              <div className="rounded-2xl border border-[#E5E3EB] bg-white p-3">
                <CartelaColorSwatchesPanel
                  cartelaId={row.id}
                  serialNo={row.serial_no}
                  onChanged={() => {
                    void loadRow();
                    onDataChanged();
                  }}
                />
              </div>
            </div>
          ) : tab === 'availability' ? (
            <CartelaQuickInquiryPanel
              fixedCartelaId={row.id}
              warehouseIds={warehouseIds}
              canCreateReservationOrOrder={canManage}
            />
          ) : tab === 'custody' ? (
            <div className="space-y-4">
              {/* إدارة رصيد النسخ المادية وتوليد باركود KC */}
              {canManage && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-2xl border border-[#E5E3EB] bg-white p-3.5">
                    <div className="text-xs font-black text-[#242333]">سقف النسخ المادية بالمكتبة</div>
                    <p className="mt-0.5 text-[11px] text-slate-500">
                      مفصول تماماً عن مخزون الأتواب — التسليم للعميل لا يخصم متراً ولا كيلو.
                    </p>
                    <div className="mt-2.5 flex items-center gap-2">
                      <input
                        type="number"
                        min={0}
                        value={stockInput}
                        onChange={(e) => setStockInput(e.target.value)}
                        placeholder="بلا سقف"
                        className="w-28 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5 font-mono text-xs font-bold"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSaveRootStock()}
                        data-testid="drawer-save-ceiling-btn"
                        className="rounded-xl bg-[#54349A] px-3 py-1.5 text-xs font-black text-white"
                      >
                        تثبيت العدد
                      </button>
                    </div>
                    <div
                      data-testid="drawer-saved-ceiling-badge"
                      className="mt-2 text-[11px] font-bold text-slate-600"
                    >
                      {savedRootQty !== null ? (
                        <>السقف المحفوظ حالياً: <b className="font-mono text-[#54349A]">{savedRootQty}</b> نسخة</>
                      ) : (
                        'السقف المحفوظ حالياً: بلا سقف عددي'
                      )}
                    </div>
                  </div>

                  <div className="rounded-2xl border border-[#E5E3EB] bg-white p-3.5">
                    <div className="text-xs font-black text-[#242333]">توليد نسخ مادية بباركود KC مستقل</div>
                    <p className="mt-0.5 text-[11px] text-slate-500">
                      لتتبع كل نسخة كارتيلة مسلّمة للعملاء بدقة (KC000001...).
                    </p>
                    <div className="mt-2.5 flex items-center gap-2">
                      <input
                        type="number"
                        min={1}
                        max={50}
                        value={genCount}
                        onChange={(e) => setGenCount(Number(e.target.value) || 1)}
                        className="w-20 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-1.5 font-mono text-xs font-bold"
                      />
                      <button
                        type="button"
                        disabled={genBusy}
                        onClick={() => void handleGenerateKcCopies()}
                        className="rounded-xl border border-[#54349A] bg-white px-3 py-1.5 text-xs font-black text-[#54349A] hover:bg-[#54349A]/5 disabled:opacity-50"
                      >
                        توليد وطباعة KC
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {custodyLoading ? (
                <div className="py-8 text-center text-xs font-bold text-slate-500">جاري جلب حالة النسخ...</div>
              ) : (
                <>
                  {stockRows.length > 0 && (
                    <div className="overflow-hidden rounded-2xl border border-[#E5E3EB] bg-white">
                      <div className="border-b border-[#E5E3EB] bg-[#F8F8FA] px-3.5 py-2 text-xs font-black text-[#242333]">
                        ملخص مخزون النسخ
                      </div>
                      <table className="w-full text-right text-xs">
                        <thead className="border-b border-slate-100 text-[11px] text-slate-500">
                          <tr>
                            <th className="px-3 py-2">النطاق</th>
                            <th className="px-3 py-2">الإجمالي</th>
                            <th className="px-3 py-2">مسلّم بالخارج</th>
                            <th className="px-3 py-2">المتاح</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {stockRows.map((sr, i) => (
                            <tr key={`${sr.colorId ?? 'root'}-${i}`}>
                              <td className="px-3 py-2 font-bold">
                                {sr.colorId ? `${sr.colorName || ''} (${sr.colorCode || ''})` : 'الكارتيلة الأم'}
                              </td>
                              <td className="px-3 py-2 font-mono">{sr.quantity ?? '—'}</td>
                              <td className="px-3 py-2 font-mono font-bold text-[#54349A]">{sr.held}</td>
                              <td className="px-3 py-2 font-mono font-black text-emerald-700">{sr.available ?? '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <div className="overflow-hidden rounded-2xl border border-[#E5E3EB] bg-white">
                    <div className="border-b border-[#E5E3EB] bg-[#F8F8FA] px-3.5 py-2 text-xs font-black text-[#242333]">
                      النسخ المسلّمة حالياً للعملاء ({custodyRows.length})
                    </div>
                    {custodyRows.length === 0 ? (
                      <div className="p-5 text-center text-xs font-bold text-slate-400">
                        لا توجد نسخ KC مسلّمة خارجياً لهذه الكارتيلة حالياً.
                      </div>
                    ) : (
                      <table className="w-full text-right text-xs">
                        <thead className="border-b border-slate-100 text-[11px] text-slate-500">
                          <tr>
                            <th className="px-3 py-2">العميل</th>
                            <th className="px-3 py-2">السند</th>
                            <th className="px-3 py-2">باركود KC</th>
                            <th className="px-3 py-2">تاريخ التسليم</th>
                            <th className="px-3 py-2">موعد الإرجاع</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {custodyRows.map((cr) => (
                            <tr key={cr.lineId}>
                              <td className="px-3 py-2 font-bold text-[#242333]">{cr.customerName}</td>
                              <td dir="ltr" className="px-3 py-2 text-right font-mono font-bold text-[#54349A]">
                                {cr.voucherNo}
                              </td>
                              <td dir="ltr" className="px-3 py-2 text-right font-mono">{cr.barcode}</td>
                              <td className="px-3 py-2">{fmtDate(cr.deliveredOn)}</td>
                              <td className="px-3 py-2 font-bold">
                                {cr.dueDate ? (
                                  <span className={cr.status === 'LATE' ? 'text-rose-600' : 'text-slate-700'}>
                                    {fmtDate(cr.dueDate)}{cr.status === 'LATE' ? ` (متأخرة ${cr.daysLate} يوم)` : ''}
                                  </span>
                                ) : (
                                  <span className="text-amber-700">بلا موعد</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </>
              )}
            </div>
          ) : (
            /* تبويب الإدارة والتدقيق (الإجراءات الحساسة معزولة عن العرض اليومي) */
            <div className="space-y-4" data-testid="drawer-admin-panel">
              <div className="rounded-2xl border border-[#E5E3EB] bg-white p-4">
                <h3 className="text-xs font-black text-[#242333]">مطابقة الكارتيلة مع شجرة التصنيفات والمخزون</h3>
                <p className="mt-1 text-xs text-slate-500">
                  يعرض مقارنة قبل/بعد بين الشجرة والمخزون وألوان الكارتيلة مع معاينة إلزامية قبل أي اعتماد.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setReconcileOpen(true)}
                    data-testid="drawer-open-reconcile-btn"
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#54349A] px-3.5 py-2 text-xs font-black text-white hover:bg-[#462a82]"
                  >
                    <ArrowLeftRight className="h-3.5 w-3.5" /> فتح نافذة المطابقة والتدقيق
                  </button>

                  {!row.fabric_item_id && row.external_kind !== 'TREE' && (
                    <button
                      type="button"
                      disabled={convertBusy}
                      onClick={() => void handlePreviewConvert()}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[#54349A]/30 bg-white px-3.5 py-2 text-xs font-black text-[#54349A] hover:bg-[#54349A]/5"
                    >
                      <Layers className="h-3.5 w-3.5" /> معاينة التحويل لمرتبطة بالشجرة
                    </button>
                  )}
                </div>

                {convertPreview && (
                  <div className="mt-3 space-y-2 rounded-xl border border-violet-200 bg-violet-50/60 p-3 text-xs">
                    <div className="font-black text-[#242333]">
                      معاينة التحويل (لم يُنفَّذ شيء بعد): {convertPreview.material} · {convertPreview.dsan}
                    </div>
                    <div className="text-slate-600">
                      مطابق: {convertPreview.summary.matched} · اختلاف اسم: {convertPreview.summary.nameDiffers} · غير موجود بالشجرة:{' '}
                      {convertPreview.summary.notInTree}
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={convertBusy || !convertPreview.treeMatched}
                        onClick={() => void handleConfirmConvert()}
                        className="rounded-lg bg-[#54349A] px-3 py-1.5 font-black text-white disabled:opacity-50"
                      >
                        تأكيد الربط بالشجرة
                      </button>
                      <button
                        type="button"
                        onClick={() => setConvertPreview(null)}
                        className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-bold text-slate-700"
                      >
                        إغلاق المعاينة
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="rounded-2xl border border-[#E5E3EB] bg-white p-4">
                <h3 className="mb-2 text-xs font-black text-[#242333]">
                  دورة الحياة والسجل الرقابي (تصحيح الارتباط / الإيقاف / الاستبدال / الإلغاء)
                </h3>
                <CartelaLifecycle
                  id={row.id}
                  open={onSwitchCartela}
                  refresh={() => {
                    void loadRow();
                    onDataChanged();
                  }}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {treeColorsOpen && row && (
        <CartelaTreeColorsModal
          cartelaId={row.id}
          onClose={() => setTreeColorsOpen(false)}
          onChanged={() => {
            void loadRow();
            onDataChanged();
          }}
        />
      )}

      {reconcileOpen && row && (
        <CartelaStockReconcileModal
          cartelaId={row.id}
          onClose={() => setReconcileOpen(false)}
          onChanged={() => {
            void loadRow();
            onDataChanged();
          }}
        />
      )}
    </div>
  );
};
