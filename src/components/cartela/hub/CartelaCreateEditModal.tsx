import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Layers,
  Link2,
  Loader2,
  Plus,
  Printer,
  Save,
  Search,
  Trash2,
  Unlink,
} from 'lucide-react';
import { ClotexModal } from '../../common/ClotexModal';
import {
  CARTELA_PERCENT_OPTIONS,
  cartelaDtoToPayload,
  createCartelaFiberType,
  fetchTreeColorSuggestions,
  generateCartelaLabel,
  getCartelaLabel,
  listCartelaFiberTypes,
  parseCompositionLines,
  updateCartelaLabel,
  type CartelaFiberType,
  type CartelaLabelDto,
  type CartelaLabelPayload,
} from '../../../lib/api/cartelaApi';
import { createCartelaColor } from '../../../lib/api/cartelaColorApi';
import { getCategoryTree, type ApiCategory } from '../../../lib/api/fabricCategoriesApi';
import {
  getFabricItem,
  listFabricItems,
  type ApiFabricItem,
} from '../../../lib/api/fabricItemsApi';
import { ApiRequestError } from '../../../lib/api/client';
import {
  CARTELA_CARE_SYMBOLS,
  compositionSum,
  validateCompositionLines,
  type CartelaCareSymbolId,
  type CartelaCompositionLine,
} from '../../../lib/cartela/careSymbols';
import { getCareSymbolSvg } from '../../../lib/cartela/careSymbolSvg';
import { loadLastCartelaDefaults, saveLastCartelaDefaults } from '../../../lib/cartela/cartelaDefaults';
import { loadDefaultCartelaFontSizePt } from '../../../lib/cartela/cartelaFontSettings';
import {
  CARTELA_SERIAL_MANUAL_MAX_LEN,
  sanitizeManualCartelaSerialInput,
  validateManualCartelaSerial,
} from '../../../lib/cartelaSerial';
import { commercialItemCode } from '../../../lib/importDisplay';
import {
  buildCartelaLabelPreviewHtml,
  CARTELA_HEIGHT_MM,
  CARTELA_MAX_FONT_SIZE_PT,
  CARTELA_MIN_FONT_SIZE_PT,
  CARTELA_WIDTH_MM,
  type CartelaLabelData,
} from '../../../lib/printing/renderCartelaLabel';
import { useToast } from '../../NonBlockingToast';
import { useSharedCartelaQrSvg } from './LazyStickerPreviewCard';

type SourceKind = 'ITEM' | 'TREE' | 'STANDALONE';

type TreePick = {
  level2Id: string;
  material: string;
  dsan: string;
  materialCode: string;
  dsanCode: string;
  colours: { name: string; code: string }[];
};

type InitialColorDraft = {
  colorCode: string;
  nameAr: string;
};

const emptyCompositionLine = (): CartelaCompositionLine => ({
  percent: 0,
  fiberTypeId: null,
  fiberName: '',
});

const buildInitialForm = (): CartelaLabelPayload => {
  const defaults = loadLastCartelaDefaults();
  return {
    title: '', // لا اسم مختصر للكارتيلات الجديدة إطلاقاً
    artCode: '',
    designNo: '',
    colour: '',
    widthValue: defaults.widthValue ?? '',
    widthUnit: defaults.widthUnit ?? 'cm',
    widthToleranceEnabled: defaults.widthToleranceEnabled ?? true,
    widthTolerancePercent: Number(defaults.widthTolerancePercent ?? 3),
    weightValue: defaults.weightValue ?? '',
    weightUnit: defaults.weightUnit ?? 'gr/m²',
    weightToleranceEnabled: defaults.weightToleranceEnabled ?? true,
    weightTolerancePercent: Number(defaults.weightTolerancePercent ?? 5),
    compositionLines: defaults.compositionLines?.length
      ? defaults.compositionLines
      : [{ percent: 100, fiberTypeId: null, fiberName: 'POLYESTER' }],
    careSymbols: defaults.careSymbols ?? [],
    serialNo: '',
    showLogo: defaults.showLogo ?? true,
    fontSizePt: loadDefaultCartelaFontSizePt(),
  };
};

const activeLines = (lines: CartelaCompositionLine[]) =>
  lines.filter((line) => line.percent > 0 && line.fiberName.trim());

export interface CartelaCreateEditModalProps {
  editId?: string | null;
  onClose: () => void;
  onSaved: (saved: CartelaLabelDto, opts?: { openTreeColors?: boolean; printNow?: boolean }) => void;
  onOpenExisting?: (existingCartelaId: string) => void;
}

export const CartelaCreateEditModal: React.FC<CartelaCreateEditModalProps> = ({
  editId = null,
  onClose,
  onSaved,
  onOpenExisting,
}) => {
  const { showToast } = useToast();
  const qrSvg = useSharedCartelaQrSvg();
  const isEdit = Boolean(editId);

  const [loadingEdit, setLoadingEdit] = useState(Boolean(editId));
  const [saving, setSaving] = useState(false);
  const [sourceKind, setSourceKind] = useState<SourceKind>('ITEM');
  const [form, setForm] = useState<CartelaLabelPayload>(buildInitialForm);
  const [preservedHistoricalTitle, setPreservedHistoricalTitle] = useState('');

  // البحث عن صنف مخزني (مرتبطة بالمخزون)
  const [itemQuery, setItemQuery] = useState('');
  const [itemSearching, setItemSearching] = useState(false);
  const [itemResults, setItemResults] = useState<ApiFabricItem[]>([]);
  const [selectedItem, setSelectedItem] = useState<ApiFabricItem | null>(null);

  // البحث في شجرة التصنيفات الجاهزة (مرتبطة بالشجرة قبل وصول بضاعة)
  const [treeQuery, setTreeQuery] = useState('');
  const [treeOptions, setTreeOptions] = useState<TreePick[]>([]);
  const [treePick, setTreePick] = useState<TreePick | null>(null);

  // قائمة الألياف
  const [fiberTypes, setFiberTypes] = useState<CartelaFiberType[]>([]);
  const [newFiber, setNewFiber] = useState('');
  const [addingFiber, setAddingFiber] = useState(false);

  // ألوان فرعية أولية عند الإنشاء السريع
  const [initialColors, setInitialColors] = useState<InitialColorDraft[]>([]);
  const [duplicateConflictId, setDuplicateConflictId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    void listCartelaFiberTypes()
      .then(setFiberTypes)
      .catch(() => setFiberTypes([]));
  }, []);

  useEffect(() => {
    if (!editId) return;
    let mounted = true;
    setLoadingEdit(true);
    void getCartelaLabel(editId)
      .then((row) => {
        if (!mounted) return;
        const payload = cartelaDtoToPayload(row);
        setPreservedHistoricalTitle(row.title ?? '');
        setForm(payload);
        if (row.fabric_item_id) setSourceKind('ITEM');
        else if (row.external_kind === 'TREE') setSourceKind('TREE');
        else setSourceKind('STANDALONE');
      })
      .catch((e) => {
        if (!mounted) return;
        showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحميل بيانات الكارتيلة' });
        onClose();
      })
      .finally(() => {
        if (mounted) setLoadingEdit(false);
      });
    return () => {
      mounted = false;
    };
  }, [editId, onClose, showToast]);

  useEffect(() => {
    if (isEdit || sourceKind !== 'ITEM' || selectedItem) {
      setItemResults([]);
      return;
    }
    const q = itemQuery.trim();
    if (q.length < 1) {
      setItemResults([]);
      return;
    }
    setItemSearching(true);
    const timer = window.setTimeout(() => {
      listFabricItems({ search: q, status: 'active', pageSize: 25 })
        .then((res) =>
          setItemResults(
            res.data.filter((i) => (i as { fabric_stage?: string | null }).fabric_stage !== 'RAW'),
          ),
        )
        .catch(() => setItemResults([]))
        .finally(() => setItemSearching(false));
    }, 240);
    return () => window.clearTimeout(timer);
  }, [isEdit, sourceKind, itemQuery, selectedItem]);

  useEffect(() => {
    if (isEdit || sourceKind !== 'TREE' || treeOptions.length > 0) return;
    let mounted = true;
    getCategoryTree('FINISHED')
      .then((tree: ApiCategory[]) => {
        if (!mounted) return;
        const act = (list?: ApiCategory[]) => (list ?? []).filter((c) => c.is_active !== false);
        const out: TreePick[] = [];
        for (const m of act(tree)) {
          for (const d of act(m.children)) {
            const colours: { name: string; code: string }[] = [];
            for (const c3 of act(d.children)) {
              const codes = act(c3.children);
              if (codes.length === 0) colours.push({ name: c3.name || c3.code, code: '' });
              for (const c4 of codes) colours.push({ name: c3.name || c3.code, code: c4.code || c4.name });
            }
            out.push({
              level2Id: d.id,
              material: m.name || m.code,
              dsan: d.name || d.code,
              materialCode: m.code ?? '',
              dsanCode: d.code ?? '',
              colours,
            });
          }
        }
        setTreeOptions(out);
      })
      .catch(() => {
        if (mounted) setTreeOptions([]);
      });
    return () => {
      mounted = false;
    };
  }, [isEdit, sourceKind, treeOptions.length]);

  const treeMatches = useMemo(() => {
    const q = treeQuery.trim().toLowerCase();
    if (!q) return treeOptions.slice(0, 20);
    const squash = (s: string) => s.replace(/[\s\-_/.]+/g, '');
    const qs = squash(q);
    return treeOptions
      .filter((o) => {
        const hay = `${o.material} ${o.materialCode} ${o.dsan} ${o.dsanCode}`.toLowerCase();
        return hay.includes(q) || (qs.length > 0 && squash(hay).includes(qs));
      })
      .slice(0, 30);
  }, [treeOptions, treeQuery]);

  const handlePickFabricItem = async (item: ApiFabricItem) => {
    setItemQuery(item.name);
    setItemResults([]);
    try {
      const full = await getFabricItem(item.id);
      setSelectedItem(full);
      const lines = parseCompositionLines(full.composition_lines);
      setForm((cur) => ({
        ...cur,
        title: '', // بدون اسم مختصر إطلاقاً
        artCode: full.design_code || full.name || '',
        designNo:
          full.design_no ||
          commercialItemCode(full as { internal_code?: string | null; supplier_code?: string | null }),
        widthValue: full.width_value || cur.widthValue,
        widthUnit: full.width_unit || cur.widthUnit,
        widthToleranceEnabled: full.width_tolerance_enabled ?? cur.widthToleranceEnabled,
        widthTolerancePercent:
          full.width_tolerance_percent != null
            ? Number(full.width_tolerance_percent)
            : cur.widthTolerancePercent,
        weightValue: full.weight_value || cur.weightValue,
        weightUnit: full.weight_unit || cur.weightUnit,
        weightToleranceEnabled: full.weight_tolerance_enabled ?? cur.weightToleranceEnabled,
        weightTolerancePercent:
          full.weight_tolerance_percent != null
            ? Number(full.weight_tolerance_percent)
            : cur.weightTolerancePercent,
        compositionLines: lines.length ? lines : cur.compositionLines,
        careSymbols: full.care_symbols?.length
          ? (full.care_symbols as CartelaCareSymbolId[])
          : cur.careSymbols,
      }));
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحميل مواصفات الخامة' });
    }
  };

  const handlePickTree = (pick: TreePick) => {
    setTreePick(pick);
    setTreeQuery(`${pick.material} · ${pick.dsanCode || pick.dsan}`);
    setForm((cur) => ({
      ...cur,
      title: '',
      artCode: pick.material,
      designNo: pick.dsanCode || pick.dsan,
    }));
  };

  const labelData = useMemo<CartelaLabelData>(
    () => ({
      artCode: form.artCode,
      designNo: form.designNo,
      colour: form.colour,
      widthValue: form.widthValue,
      widthUnit: form.widthUnit,
      widthToleranceEnabled: form.widthToleranceEnabled,
      widthTolerancePercent: form.widthTolerancePercent,
      weightValue: form.weightValue,
      weightUnit: form.weightUnit,
      weightToleranceEnabled: form.weightToleranceEnabled,
      weightTolerancePercent: form.weightTolerancePercent,
      compositionLines: activeLines(form.compositionLines),
      careSymbols: form.careSymbols,
      serialNo: form.serialNo || 'AUTO',
      showLogo: form.showLogo,
      fontSizePt: form.fontSizePt,
      qrSvg,
    }),
    [form, qrSvg],
  );

  const previewHtml = useMemo(() => buildCartelaLabelPreviewHtml(labelData), [labelData]);
  const compTotal = compositionSum(activeLines(form.compositionLines));

  const handleAddNewFiber = async () => {
    const name = newFiber.trim();
    if (!name) return;
    setAddingFiber(true);
    try {
      await createCartelaFiberType(name);
      setNewFiber('');
      setFiberTypes(await listCartelaFiberTypes());
      showToast({ type: 'success', message: 'تمت إضافة نوع الألياف' });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت إضافة نوع الألياف' });
    } finally {
      setAddingFiber(false);
    }
  };

  const submitSave = async (printNow = false) => {
    setErrorMsg(null);
    setDuplicateConflictId(null);

    if (!isEdit) {
      if (sourceKind === 'ITEM' && !selectedItem) {
        setErrorMsg('اختر الصنف من المخزون أولاً أو حوّل النوع إلى شجرة التصنيفات / خارجية مستقلة.');
        return;
      }
      if (sourceKind === 'TREE' && !treePick) {
        setErrorMsg('اختر الخامة والدسان من شجرة التصنيفات.');
        return;
      }
      if (!form.artCode.trim()) {
        setErrorMsg('حقل ART CODE (اسم الخامة) مطلوب.');
        return;
      }
      if (!form.designNo.trim()) {
        setErrorMsg('حقل DESIGN NO (كود الدسان) مطلوب.');
        return;
      }
    }

    const serialErr = validateManualCartelaSerial(form.serialNo);
    if (serialErr) {
      setErrorMsg(serialErr);
      return;
    }

    const activeComp = activeLines(form.compositionLines);
    if (sourceKind === 'ITEM' && !isEdit && activeComp.length === 0) {
      setErrorMsg('أدخل تركيب القماش (COMP. بمجموع 100%) للكارتيلة المرتبطة.');
      return;
    }
    const compErr = validateCompositionLines(activeComp);
    if (compErr) {
      setErrorMsg(compErr);
      return;
    }

    setSaving(true);
    try {
      const payload: CartelaLabelPayload = {
        ...form,
        // لا نطلب ولا نحشو الاسم المختصر: فارغ للجديد، ومحفوظ بصمت للسجل التاريخي عند التعديل
        title: isEdit ? preservedHistoricalTitle : '',
        artCode: form.artCode.trim(),
        designNo: form.designNo.trim(),
        serialNo: form.serialNo.trim(),
        compositionLines: activeComp,
        fabricItemId: isEdit ? form.fabricItemId ?? null : sourceKind === 'ITEM' ? selectedItem?.id ?? null : null,
        externalKind: isEdit
          ? form.externalKind ?? null
          : sourceKind === 'TREE'
          ? 'TREE'
          : sourceKind === 'STANDALONE'
          ? 'STANDALONE'
          : null,
        treeLevel2Id: !isEdit && sourceKind === 'TREE' ? treePick?.level2Id ?? null : null,
      };

      const saved = isEdit && editId
        ? await updateCartelaLabel(editId, payload)
        : await generateCartelaLabel(payload);

      saveLastCartelaDefaults({ ...payload, title: '' });

      // إنشاء ألوان فرعية أولية مضافة في نفس الجلسة (إن وجدت)
      if (!isEdit && initialColors.length > 0) {
        for (const c of initialColors) {
          if (!c.colorCode.trim()) continue;
          try {
            await createCartelaColor(saved.id, {
              colorCode: c.colorCode.trim(),
              nameAr: c.nameAr.trim(),
            });
          } catch {
            /* يستكمل بقية الألوان دون إسقاط الكارتيلة الأم */
          }
        }
      }

      let openTreeColors = false;
      if (!isEdit && (saved.fabric_item_id || saved.external_kind === 'TREE')) {
        try {
          const sug = await fetchTreeColorSuggestions(saved.id);
          if (sug.candidates.length > 0) openTreeColors = true;
        } catch {
          /* اختياري */
        }
      }

      showToast({
        type: 'success',
        message: isEdit
          ? `تم حفظ تعديلات الكارتيلة #${saved.serial_no}`
          : `تم إنشاء الكارتيلة #${saved.serial_no} بنجاح`,
      });
      onSaved(saved, { openTreeColors, printNow });
    } catch (e) {
      if (e instanceof ApiRequestError) {
        const details = e.body?.details as { existingCartelaId?: string; cartelaId?: string } | undefined;
        const dupId = details?.existingCartelaId ?? details?.cartelaId ?? null;
        if (e.statusCode === 409 && dupId) {
          setDuplicateConflictId(dupId);
        }
        setErrorMsg(e.message);
      } else {
        setErrorMsg(e instanceof Error ? e.message : 'تعذّر حفظ الكارتيلة');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <ClotexModal
      title={isEdit ? `تعديل مواصفات الكارتيلة #${form.serialNo}` : 'إنشاء كارتيلة جديدة'}
      onClose={onClose}
      maxWidth="max-w-5xl"
      testId="cartela-create-edit-modal"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-[#E5E3EB] bg-white px-4 py-2.5 text-sm font-bold text-slate-700 hover:bg-slate-50"
          >
            إلغاء
          </button>
          <button
            type="button"
            disabled={saving || loadingEdit}
            onClick={() => void submitSave(true)}
            data-testid="cartela-save-and-print-btn"
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#54349A]/35 bg-white px-4 py-2.5 text-sm font-black text-[#54349A] transition hover:bg-[#54349A]/5 disabled:opacity-50"
          >
            <Printer className="h-4 w-4" /> حفظ وطباعة 80×50
          </button>
          <button
            type="button"
            disabled={saving || loadingEdit}
            onClick={() => void submitSave(false)}
            data-testid="cartela-save-submit-btn"
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#54349A] px-5 py-2.5 text-sm font-black text-white transition hover:bg-[#462a82] disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {isEdit ? 'حفظ المواصفات' : 'إنشاء الكارتيلة'}
          </button>
        </>
      }
    >
      {loadingEdit ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm font-bold text-slate-500">
          <Loader2 className="h-5 w-5 animate-spin text-[#54349A]" /> جاري تحميل بيانات الكارتيلة...
        </div>
      ) : (
        <div className="space-y-4">
          {/* شريط المسار المختصر: النوع <- الهوية <- المواصفات والألوان <- المعاينة */}
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-xs font-bold text-slate-600">
            <span className="rounded-md bg-[#54349A] px-2 py-0.5 text-white">1. النوع</span>
            <span>←</span>
            <span className="rounded-md bg-white px-2 py-0.5 text-[#242333]">2. ART CODE & DESIGN NO</span>
            <span>←</span>
            <span className="rounded-md bg-white px-2 py-0.5 text-[#242333]">3. المواصفات والألوان</span>
            <span>←</span>
            <span className="rounded-md bg-white px-2 py-0.5 text-[#242333]">4. المعاينة والحفظ</span>
          </div>

          {errorMsg && (
            <div
              role="alert"
              data-testid="cartela-modal-error"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-bold text-rose-800"
            >
              <span>{errorMsg}</span>
              {duplicateConflictId && onOpenExisting && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenExisting(duplicateConflictId);
                  }}
                  className="rounded-lg bg-[#54349A] px-3 py-1 text-xs font-black text-white"
                >
                  فتح الكارتيلة الموجودة لإضافة الألوان
                </button>
              )}
            </div>
          )}

          <div className="grid gap-5 lg:grid-cols-12">
            {/* العمود الأيمن: خطوات الإدخال المبسطة */}
            <div className="space-y-4 lg:col-span-7">
              {/* 1. اختيار النوع (عند الإنشاء فقط) */}
              {!isEdit && (
                <div className="space-y-2 rounded-2xl border border-[#E5E3EB] bg-white p-3.5">
                  <div className="text-xs font-black text-[#242333]">1. نوع الكارتيلة ومصدر الهوية</div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {(
                      [
                        {
                          key: 'ITEM' as const,
                          label: 'مرتبطة بصنف مخزني',
                          sub: 'تسحب الاسم والدسان من المخزون',
                          icon: Link2,
                        },
                        {
                          key: 'TREE' as const,
                          label: 'مرتبطة بشجرة التصنيف',
                          sub: 'قبل وصول البضاعة للمستودع',
                          icon: Layers,
                        },
                        {
                          key: 'STANDALONE' as const,
                          label: 'خارجية مستقلة',
                          sub: 'إدخال مباشر لـ ART و DESIGN',
                          icon: Unlink,
                        },
                      ]
                    ).map((opt) => {
                      const Icon = opt.icon;
                      const active = sourceKind === opt.key;
                      return (
                        <button
                          key={opt.key}
                          type="button"
                          data-testid={`cartela-source-${opt.key}`}
                          onClick={() => {
                            setSourceKind(opt.key);
                            setSelectedItem(null);
                            setTreePick(null);
                            setErrorMsg(null);
                          }}
                          className={`flex flex-col items-start rounded-xl border p-2.5 text-right transition ${
                            active
                              ? 'border-[#54349A] bg-[#54349A]/[0.06] ring-1 ring-[#54349A]'
                              : 'border-[#E5E3EB] bg-[#F8F8FA] hover:bg-white'
                          }`}
                        >
                          <span className="inline-flex items-center gap-1.5 text-xs font-black text-[#242333]">
                            <Icon className={`h-3.5 w-3.5 ${active ? 'text-[#54349A]' : 'text-slate-500'}`} />
                            {opt.label}
                          </span>
                          <span className="mt-0.5 text-[11px] text-slate-500">{opt.sub}</span>
                        </button>
                      );
                    })}
                  </div>

                  {/* باحث الصنف المخزني */}
                  {sourceKind === 'ITEM' && (
                    <div className="mt-2 space-y-1.5">
                      {selectedItem ? (
                        <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs">
                          <span className="font-bold text-emerald-900">
                            الصنف المرتبط: <b dir="ltr">{selectedItem.name}</b> ({commercialItemCode(selectedItem)})
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedItem(null);
                              setItemQuery('');
                            }}
                            className="font-black text-rose-700 hover:underline"
                          >
                            تغيير
                          </button>
                        </div>
                      ) : (
                        <div className="relative">
                          <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                          <input
                            type="text"
                            value={itemQuery}
                            onChange={(e) => setItemQuery(e.target.value)}
                            placeholder="ابحث باسم الخامة الجاهزة أو كود الدسان في المخزون..."
                            data-testid="cartela-item-search-input"
                            className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] py-2 pr-9 pl-3 text-xs font-bold text-[#242333] focus:border-[#54349A] focus:bg-white focus:outline-none"
                          />
                          {itemSearching && (
                            <Loader2 className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-[#54349A]" />
                          )}
                          {itemResults.length > 0 && (
                            <div className="mt-1 max-h-44 overflow-y-auto rounded-xl border border-[#E5E3EB] bg-white shadow-lg">
                              {itemResults.map((it) => (
                                <button
                                  key={it.id}
                                  type="button"
                                  data-testid={`cartela-pick-item-${it.id}`}
                                  onClick={() => void handlePickFabricItem(it)}
                                  className="flex w-full items-center justify-between border-b border-slate-100 px-3 py-2 text-right text-xs hover:bg-[#F8F8FA]"
                                >
                                  <span dir="ltr" className="font-black text-[#242333]">{it.name}</span>
                                  <span dir="ltr" className="font-mono font-bold text-[#54349A]">
                                    {commercialItemCode(it)}
                                  </span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* باحث شجرة التصنيفات الجاهزة */}
                  {sourceKind === 'TREE' && (
                    <div className="mt-2 space-y-1.5">
                      {treePick ? (
                        <div className="flex items-center justify-between rounded-xl border border-violet-200 bg-violet-50/70 px-3 py-2 text-xs">
                          <span className="font-bold text-[#242333]">
                            التصنيف: <b dir="ltr">{treePick.material}</b> · دسان{' '}
                            <b dir="ltr">{treePick.dsanCode || treePick.dsan}</b> ({treePick.colours.length} لون بالشجرة)
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setTreePick(null);
                              setTreeQuery('');
                            }}
                            className="font-black text-rose-700 hover:underline"
                          >
                            تغيير
                          </button>
                        </div>
                      ) : (
                        <div>
                          <input
                            type="text"
                            value={treeQuery}
                            onChange={(e) => setTreeQuery(e.target.value)}
                            placeholder="ابحث في شجرة التصنيفات (اسم الخامة أو كود الدسان)..."
                            data-testid="cartela-tree-search-input"
                            className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-xs font-bold text-[#242333] focus:border-[#54349A] focus:bg-white focus:outline-none"
                          />
                          {treeMatches.length > 0 && (
                            <div className="mt-1 max-h-40 overflow-y-auto rounded-xl border border-[#E5E3EB] bg-white shadow-md">
                              {treeMatches.map((tm) => (
                                <button
                                  key={tm.level2Id}
                                  type="button"
                                  onClick={() => handlePickTree(tm)}
                                  className="flex w-full items-center justify-between border-b border-slate-100 px-3 py-2 text-right text-xs hover:bg-[#F8F8FA]"
                                >
                                  <span dir="ltr" className="font-black text-[#242333]">{tm.material}</span>
                                  <span dir="ltr" className="font-mono font-bold text-[#54349A]">
                                    {tm.dsanCode || tm.dsan} ({tm.colours.length} لون)
                                  </span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* 2. الهوية الرسمية (ART CODE + DESIGN NO — بدون الاسم المختصر نهائياً) */}
              <div className="space-y-3 rounded-2xl border border-[#E5E3EB] bg-white p-3.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-[#242333]">2. الهوية الرسمية (تُطبع على ستيكر 80×50)</span>
                  {isEdit && (
                    <span className="text-[11px] font-bold text-slate-500">
                      لتغيير ارتباط الخامة/الدسان استخدم تبويب «إدارة وتدقيق»
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="block text-xs font-bold text-slate-700">
                    ART CODE (اسم الخامة) <span className="text-rose-600">*</span>
                    <input
                      type="text"
                      dir="ltr"
                      readOnly={isEdit || (!isEdit && sourceKind === 'TREE' && Boolean(treePick))}
                      value={form.artCode}
                      onChange={(e) => setForm((c) => ({ ...c, artCode: e.target.value }))}
                      placeholder="مثال: COTTON SLUB"
                      data-testid="cartela-input-art-code"
                      className="mt-1 w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-left font-mono text-sm font-black text-[#242333] read-only:opacity-75 focus:border-[#54349A] focus:bg-white focus:outline-none"
                    />
                  </label>

                  <label className="block text-xs font-bold text-slate-700">
                    DESIGN NO (كود الدسان) <span className="text-rose-600">*</span>
                    <input
                      type="text"
                      dir="ltr"
                      readOnly={isEdit || (!isEdit && sourceKind === 'TREE' && Boolean(treePick))}
                      value={form.designNo}
                      onChange={(e) => setForm((c) => ({ ...c, designNo: e.target.value }))}
                      placeholder="مثال: D-2040"
                      data-testid="cartela-input-design-no"
                      className="mt-1 w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-left font-mono text-sm font-black text-[#242333] read-only:opacity-75 focus:border-[#54349A] focus:bg-white focus:outline-none"
                    />
                  </label>
                </div>
              </div>

              {/* 3. المواصفات والتركيب ورموز العناية والألوان الأولية */}
              <div className="space-y-3 rounded-2xl border border-[#E5E3EB] bg-white p-3.5">
                <div className="text-xs font-black text-[#242333]">3. المواصفات الفنية والألوان</div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="block text-xs font-bold text-slate-700">
                    العرض (WIDTH)
                    <div className="mt-1 flex gap-1">
                      <input
                        type="text"
                        dir="ltr"
                        value={form.widthValue}
                        onChange={(e) => setForm((c) => ({ ...c, widthValue: e.target.value }))}
                        placeholder="150"
                        data-testid="cartela-input-width"
                        className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-2 text-left font-mono text-sm font-bold focus:border-[#54349A] focus:bg-white focus:outline-none"
                      />
                      <select
                        value={form.widthUnit}
                        onChange={(e) => setForm((c) => ({ ...c, widthUnit: e.target.value }))}
                        className="rounded-xl border border-[#E5E3EB] bg-white px-2 text-xs font-bold"
                      >
                        <option value="cm">cm</option>
                        <option value="inch">inch</option>
                      </select>
                    </div>
                  </label>

                  <label className="block text-xs font-bold text-slate-700">
                    وزن المتر المربع (GSM)
                    <div className="mt-1 flex items-center gap-1">
                      <input
                        type="text"
                        dir="ltr"
                        value={form.weightValue}
                        onChange={(e) => setForm((c) => ({ ...c, weightValue: e.target.value }))}
                        placeholder="180"
                        data-testid="cartela-input-gsm"
                        className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-2 text-left font-mono text-sm font-bold focus:border-[#54349A] focus:bg-white focus:outline-none"
                      />
                      <span dir="ltr" className="shrink-0 text-[11px] font-bold text-slate-500">gr/m²</span>
                    </div>
                  </label>

                  <label className="block text-xs font-bold text-slate-700">
                    لون الملصق الرئيسي <span className="font-normal text-slate-400">(اختياري)</span>
                    <input
                      type="text"
                      dir="ltr"
                      value={form.colour}
                      onChange={(e) => setForm((c) => ({ ...c, colour: e.target.value }))}
                      placeholder="— (Optional)"
                      className="mt-1 w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-2 text-left font-mono text-sm font-bold focus:border-[#54349A] focus:bg-white focus:outline-none"
                    />
                  </label>
                </div>

                {/* التركيب COMP. */}
                <div className="space-y-2 border-t border-slate-100 pt-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-700">
                      تركيب القماش (COMP.) — المجموع:{' '}
                      <b className={compTotal === 100 || compTotal === 0 ? 'text-emerald-700' : 'text-rose-600'}>
                        {compTotal}%
                      </b>
                    </span>
                    {form.compositionLines.length < 5 && (
                      <button
                        type="button"
                        onClick={() =>
                          setForm((c) => ({
                            ...c,
                            compositionLines: [...c.compositionLines, emptyCompositionLine()],
                          }))
                        }
                        className="inline-flex items-center gap-1 text-xs font-black text-[#54349A] hover:underline"
                      >
                        <Plus className="h-3.5 w-3.5" /> إضافة مكوّن
                      </button>
                    )}
                  </div>

                  {form.compositionLines.map((line, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <select
                        value={line.percent || ''}
                        onChange={(e) => {
                          const p = Number(e.target.value || 0);
                          setForm((c) => ({
                            ...c,
                            compositionLines: c.compositionLines.map((l, i) =>
                              i === idx ? { ...l, percent: p } : l,
                            ),
                          }));
                        }}
                        className="w-24 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2 py-1.5 font-mono text-xs font-bold"
                      >
                        <option value="">0%</option>
                        {CARTELA_PERCENT_OPTIONS.map((p) => (
                          <option key={p} value={p}>{p}%</option>
                        ))}
                      </select>

                      <input
                        type="text"
                        dir="ltr"
                        list="cartela-hub-fibers"
                        value={line.fiberName}
                        onChange={(e) =>
                          setForm((c) => ({
                            ...c,
                            compositionLines: c.compositionLines.map((l, i) =>
                              i === idx ? { ...l, fiberName: e.target.value } : l,
                            ),
                          }))
                        }
                        placeholder="POLYESTER / COTTON / LYCRA ..."
                        data-testid={`cartela-comp-fiber-${idx}`}
                        className="flex-1 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5 text-left font-mono text-xs font-bold uppercase focus:border-[#54349A] focus:bg-white focus:outline-none"
                      />

                      <button
                        type="button"
                        aria-label="حذف مكوّن"
                        onClick={() =>
                          setForm((c) => ({
                            ...c,
                            compositionLines:
                              c.compositionLines.length <= 1
                                ? [emptyCompositionLine()]
                                : c.compositionLines.filter((_, i) => i !== idx),
                          }))
                        }
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                  <datalist id="cartela-hub-fibers">
                    {fiberTypes.map((ft) => (
                      <option key={ft.id} value={ft.name_en} />
                    ))}
                  </datalist>
                </div>

                {/* رموز العناية */}
                <div className="space-y-1.5 border-t border-slate-100 pt-3">
                  <div className="text-xs font-bold text-slate-700">رموز العناية ({form.careSymbols.length})</div>
                  <div className="flex flex-wrap gap-1.5">
                    {CARTELA_CARE_SYMBOLS.map((sym) => {
                      const active = form.careSymbols.includes(sym.id);
                      return (
                        <button
                          key={sym.id}
                          type="button"
                          title={sym.labelAr}
                          onClick={() =>
                            setForm((c) => ({
                              ...c,
                              careSymbols: active
                                ? c.careSymbols.filter((x) => x !== sym.id)
                                : [...c.careSymbols, sym.id],
                            }))
                          }
                          className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-bold transition ${
                            active
                              ? 'border-[#54349A] bg-[#54349A]/10 text-[#54349A]'
                              : 'border-[#E5E3EB] bg-[#F8F8FA] text-slate-600 hover:bg-white'
                          }`}
                        >
                          <span
                            className="inline-block h-3.5 w-3.5 [&>svg]:h-full [&>svg]:w-full"
                            dangerouslySetInnerHTML={{ __html: getCareSymbolSvg(sym.id) }}
                          />
                          <span>{sym.labelAr}</span>
                          {active && <Check className="h-3 w-3" />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* إضافة سريعة لألوان فرعية أثناء الإنشاء */}
                {!isEdit && (
                  <div className="space-y-2 border-t border-slate-100 pt-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-700">
                        ألوان فرعية فورية <span className="font-normal text-slate-400">(اختياري — يُولَّد لكل لون باركود مستقل)</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setInitialColors((p) => [...p, { colorCode: '', nameAr: '' }])}
                        data-testid="cartela-add-initial-color-btn"
                        className="inline-flex items-center gap-1 text-xs font-black text-[#54349A] hover:underline"
                      >
                        <Plus className="h-3.5 w-3.5" /> إضافة لون
                      </button>
                    </div>
                    {initialColors.map((c, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <input
                          type="text"
                          dir="ltr"
                          value={c.colorCode}
                          onChange={(e) =>
                            setInitialColors((p) =>
                              p.map((x, i) => (i === idx ? { ...x, colorCode: e.target.value } : x)),
                            )
                          }
                          placeholder="كود اللون (مثال: C01)"
                          data-testid={`cartela-init-color-code-${idx}`}
                          className="w-36 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-1.5 text-left font-mono text-xs font-bold"
                        />
                        <input
                          type="text"
                          value={c.nameAr}
                          onChange={(e) =>
                            setInitialColors((p) =>
                              p.map((x, i) => (i === idx ? { ...x, nameAr: e.target.value } : x)),
                            )
                          }
                          placeholder="اسم اللون (مثال: أسود)"
                          data-testid={`cartela-init-color-name-${idx}`}
                          className="flex-1 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-1.5 text-xs font-bold"
                        />
                        <button
                          type="button"
                          aria-label="إزالة اللون"
                          onClick={() => setInitialColors((p) => p.filter((_, i) => i !== idx))}
                          className="rounded-lg p-1.5 text-slate-400 hover:text-rose-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* العمود الأيسر: 4. المعاينة الفورية 80×50 + خيارات الطباعة المتقدمة المطوية */}
            <div className="space-y-3 lg:col-span-5">
              <div className="rounded-2xl border border-[#E5E3EB] bg-[#F8F8FA] p-3.5">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-black text-[#242333]">4. معاينة ستيكر الطباعة الحرارية (80×50 مم)</span>
                  {form.serialNo ? (
                    <span dir="ltr" className="rounded-md bg-[#242333] px-2 py-0.5 font-mono text-xs font-black text-white">
                      #{form.serialNo}
                    </span>
                  ) : (
                    <span className="rounded-md bg-[#242333] px-2 py-0.5 text-xs font-black text-white">
                      سيريال تلقائي
                    </span>
                  )}
                </div>
                <div
                  className="w-full overflow-hidden rounded-xl border border-slate-300 bg-white shadow-sm"
                  style={{ aspectRatio: `${CARTELA_WIDTH_MM} / ${CARTELA_HEIGHT_MM}` }}
                  data-testid="cartela-modal-sticker-preview"
                >
                  <iframe
                    title="cartela-modal-preview"
                    srcDoc={previewHtml}
                    scrolling="no"
                    className="block h-full w-full border-0 bg-white"
                  />
                </div>
                <p className="mt-2 text-[11px] text-slate-500">
                  تطابق 100% مع محرك الطباعة الحراري المعتمد (80×50 مم) دون تغيير السيريال أو الباركود.
                </p>
              </div>

              {/* خيارات الطباعة المتقدمة — مطوية افتراضياً لتقليل الضجيج */}
              <details
                className="group rounded-2xl border border-[#E5E3EB] bg-white"
                data-testid="cartela-advanced-print-options"
              >
                <summary className="flex cursor-pointer list-none items-center justify-between px-3.5 py-2.5 text-xs font-black text-slate-700">
                  <span>خيارات متقدمة (حجم الخط، التفاوت ±%، الشعار، السيريال اليدوي)</span>
                  <span className="text-[#54349A] group-open:rotate-180">▾</span>
                </summary>
                <div className="space-y-3 border-t border-slate-100 p-3.5 text-xs">
                  {!isEdit && (
                    <label className="block font-bold text-slate-700">
                      سيريال يدوي <span className="font-normal text-slate-400">(اتركه فارغاً للتوليد التلقائي 4 خانات)</span>
                      <input
                        type="text"
                        dir="ltr"
                        maxLength={CARTELA_SERIAL_MANUAL_MAX_LEN}
                        value={form.serialNo}
                        onChange={(e) =>
                          setForm((c) => ({ ...c, serialNo: sanitizeManualCartelaSerialInput(e.target.value) }))
                        }
                        placeholder="تلقائي (مثال: 0150)"
                        className="mt-1 w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5 text-left font-mono text-xs font-bold"
                      />
                    </label>
                  )}

                  <div className="grid grid-cols-2 gap-2">
                    <label className="block font-bold text-slate-700">
                      حجم الخط (pt)
                      <input
                        type="number"
                        step="0.2"
                        min={CARTELA_MIN_FONT_SIZE_PT}
                        max={CARTELA_MAX_FONT_SIZE_PT}
                        value={form.fontSizePt}
                        onChange={(e) =>
                          setForm((c) => ({ ...c, fontSizePt: Number(e.target.value) || 6.8 }))
                        }
                        className="mt-1 w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-1.5 font-mono text-xs"
                      />
                    </label>
                    <label className="flex items-center gap-2 pt-5 font-bold text-slate-700">
                      <input
                        type="checkbox"
                        checked={form.showLogo}
                        onChange={(e) => setForm((c) => ({ ...c, showLogo: e.target.checked }))}
                        className="h-4 w-4 accent-[#54349A]"
                      />
                      إظهار شعار CLOTEX
                    </label>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex items-center gap-1.5 font-bold text-slate-700">
                      <input
                        type="checkbox"
                        checked={form.widthToleranceEnabled}
                        onChange={(e) => setForm((c) => ({ ...c, widthToleranceEnabled: e.target.checked }))}
                        className="accent-[#54349A]"
                      />
                      تفاوت العرض ±
                      <input
                        type="number"
                        min={0}
                        max={25}
                        value={form.widthTolerancePercent}
                        onChange={(e) =>
                          setForm((c) => ({ ...c, widthTolerancePercent: Number(e.target.value) || 0 }))
                        }
                        className="w-14 rounded-lg border border-[#E5E3EB] px-1.5 py-1 font-mono"
                      />
                      %
                    </label>
                    <label className="flex items-center gap-1.5 font-bold text-slate-700">
                      <input
                        type="checkbox"
                        checked={form.weightToleranceEnabled}
                        onChange={(e) => setForm((c) => ({ ...c, weightToleranceEnabled: e.target.checked }))}
                        className="accent-[#54349A]"
                      />
                      تفاوت الوزن ±
                      <input
                        type="number"
                        min={0}
                        max={25}
                        value={form.weightTolerancePercent}
                        onChange={(e) =>
                          setForm((c) => ({ ...c, weightTolerancePercent: Number(e.target.value) || 0 }))
                        }
                        className="w-14 rounded-lg border border-[#E5E3EB] px-1.5 py-1 font-mono"
                      />
                      %
                    </label>
                  </div>

                  <div className="flex items-center gap-1.5 border-t border-slate-100 pt-2">
                    <input
                      type="text"
                      dir="ltr"
                      value={newFiber}
                      onChange={(e) => setNewFiber(e.target.value)}
                      placeholder="إضافة نوع ألياف جديد (مثال: MODAL)"
                      className="flex-1 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-1.5 text-left font-mono text-xs"
                    />
                    <button
                      type="button"
                      disabled={addingFiber || !newFiber.trim()}
                      onClick={() => void handleAddNewFiber()}
                      className="rounded-xl border border-[#54349A]/30 px-2.5 py-1.5 font-bold text-[#54349A] disabled:opacity-50"
                    >
                      + حفظ
                    </button>
                  </div>
                </div>
              </details>
            </div>
          </div>
        </div>
      )}
    </ClotexModal>
  );
};
