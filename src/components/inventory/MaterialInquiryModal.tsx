import { displayItemCode } from '../../lib/importDisplay';
import { BarcodeScanButton } from '../common/BarcodeScanner';
import { BulkInquiryModal } from './BulkInquiryModal';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2, Package, Palette, Printer, Search, X } from 'lucide-react';
import { bulkLookupRolls, listFabricRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import { getFabricItem, listFabricItems, type ApiFabricItem } from '../../lib/api/fabricItemsApi';
import { ApiRequestError } from '../../lib/api/client';
import { lookupCartelaScan, type CartelaColorLookupResult } from '../../lib/api/cartelaColorApi';
import { scanCartelaCopy, type ScannedCopy } from '../../lib/api/cartelaCustodyApi';
import { InventoryPrintOptionsModal, type InventoryPrintContext } from './InventoryPrintOptionsModal';
import {
  canIncludeMissingRollInBalance,
  getRollWeightKg,
  isRollHeld,
  summarizeRollAvailability,
  type RollAvailabilitySummary,
} from '../../lib/inventory/rollAvailability';
import { ClassificationFilter, EMPTY_CLASS_FILTER, type ClassFilter } from './ClassificationFilter';
import { ColorInventoryStickersModal } from './ColorInventoryStickersModal';
import { usePermissions } from '../../hooks/usePermissions';

type Props = {
  open: boolean;
  onClose: () => void;
};

type WeightFlags = { hasWeight: boolean; hasUnrecordedWeight: boolean };
type Bucket = {
  key: string;
  label: string;
  rollCount: number;
  totalMeters: number;
  av: RollAvailabilitySummary;
  wf: { physical: WeightFlags; reserved: WeightFlags; available: WeightFlags };
};

/** حد عرض للحفاظ على سرعة ووضوح البطاقة عند بحث واسع (مثل اسم لون يطابق عشرات الخامات). */
const MAX_GROUPS_SHOWN = 12;
const MAX_BUCKET_ROWS = 12;
const INQUIRY_PAGE_LIMIT = 500;

type MaterialGroup = {
  name: string;
  rollCount: number;
  totalMeters: number;
  byCode: Bucket[];
  byColor: Bucket[];
  rolls: FabricRollDto[];
  av: RollAvailabilitySummary;
  wf: { physical: WeightFlags; reserved: WeightFlags; available: WeightFlags };
};

/** أمتار فعلية فقط: الأتواب المُدخلة بالوزن لا تُحتسب أمتاراً (طولها مشتق). */
const rollMeters = (roll: FabricRollDto) => (roll.entry_basis === 'WEIGHT' ? 0 : Number.parseFloat(roll.length_m ?? '0') || 0);

function computeWeightFlags(rolls: FabricRollDto[]): { physical: WeightFlags; reserved: WeightFlags; available: WeightFlags } {
  const mk = (): WeightFlags => ({ hasWeight: false, hasUnrecordedWeight: false });
  const out = { physical: mk(), reserved: mk(), available: mk() };
  for (const r of rolls) {
    if ((r.status !== 'AVAILABLE' && r.status !== 'RESERVED') || isRollHeld(r)) continue;
    if (r.entry_basis !== 'WEIGHT') continue;
    const unrecorded = getRollWeightKg(r) === null;
    const keys: Array<'physical' | 'reserved' | 'available'> = r.status === 'RESERVED' ? ['physical', 'reserved'] : ['physical', 'available'];
    for (const k of keys) {
      out[k].hasWeight = true;
      if (unrecorded) out[k].hasUnrecordedWeight = true;
    }
  }
  return out;
}

function buildBuckets(rolls: FabricRollDto[], pick: (roll: FabricRollDto) => string): Bucket[] {
  const groups = new Map<string, FabricRollDto[]>();
  for (const roll of rolls) {
    const label = pick(roll);
    const list = groups.get(label) ?? [];
    list.push(roll);
    groups.set(label, list);
  }
  const out: Bucket[] = [...groups.entries()].map(([label, list]) => ({
    key: label,
    label,
    rollCount: list.length,
    totalMeters: list.reduce((a, x) => a + rollMeters(x), 0),
    av: summarizeRollAvailability(list),
    wf: computeWeightFlags(list),
  }));
  return out.sort(
    (a, b) =>
      (b.av.meters.physical + b.av.kg.physical) - (a.av.meters.physical + a.av.kg.physical) ||
      b.rollCount - a.rollCount,
  );
}

/** عرض المتر والكيلو منفصلَين دائماً بلا أي تحويل بينهما (ولا يُستعمل length_m ككيلو أبداً). */
const qty = (m: number, kg: number, wf?: WeightFlags) => {
  const parts: string[] = [];
  if (m > 0) parts.push(`${m.toFixed(2)} م`);
  if (kg > 0 || wf?.hasWeight) parts.push(`${kg.toFixed(2)} كغ`);
  if (!parts.length) parts.push('0.00 م');
  if (wf?.hasUnrecordedWeight) parts.push('الوزن غير مسجّل');
  return parts.join(' · ');
};

/** نص ولون حالة التوب الممسوح: اللون الأخضر للمتاح فقط؛ الموقوف يعرض «موقوف — غير متاح للبيع»؛ المباع «مباع». */
function formatExactRollStatus(roll: FabricRollDto, held: boolean): { label: string; className: string } {
  if (held || isRollHeld(roll)) {
    return { label: 'موقوف — غير متاح للبيع', className: 'text-rose-700' };
  }
  switch (roll.status) {
    case 'AVAILABLE':
      return { label: 'متاح للبيع', className: 'text-emerald-700' };
    case 'RESERVED':
      return { label: 'محجوز — غير متاح للبيع', className: 'text-amber-700' };
    case 'SOLD':
      return { label: 'مباع', className: 'text-slate-600' };
    case 'DAMAGED':
      return { label: 'تالف — غير متاح للبيع', className: 'text-rose-700' };
    case 'INACTIVE':
      return { label: 'غير نشط — غير متاح للبيع', className: 'text-slate-600' };
    case 'TRANSFERRED':
      return { label: 'منقول', className: 'text-slate-600' };
    case 'AT_EXTERNAL_JOB':
      return { label: 'في مصنعية خارجية', className: 'text-amber-700' };
    default:
      return { label: roll.status, className: 'text-slate-600' };
  }
}

export const MaterialInquiryModal: React.FC<Props> = ({ open, onClose }) => {
  const [bulkInqOpen, setBulkInqOpen] = useState(false);
  const { t } = useTranslation('materialInquiry');
  const { user: permUser } = usePermissions();
  const canPrintInquiry = Boolean(
    permUser &&
      (permUser.role === 'admin' ||
        permUser.permMode !== 'CUSTOM' ||
        (permUser.permMatrix ?? []).includes('p:inventory.rolls.print')),
  );
  const inputRef = useRef<HTMLInputElement>(null);
  const requestIdRef = useRef(0);
  // قراءة السكانر: نكتشف دفعة أحرف سريعة؛ بعدها يُحدَّد النص كاملاً ليحل التوب التالي محله.
  const lastKeyAtRef = useRef(0);
  const burstRef = useRef(0);
  const scannedRef = useRef(false);
  const coarsePointer = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  // على الهاتف/السكانر المحمول: لا لوحة مفاتيح حتى يلمس المستخدم الحقل بنفسه.
  const [softKeyboard, setSoftKeyboard] = useState(!coarsePointer);

  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [rolls, setRolls] = useState<FabricRollDto[]>([]);
  const [rollsTotal, setRollsTotal] = useState(0);
  const [scannedExactRoll, setScannedExactRoll] = useState<FabricRollDto | null>(null);
  const [scannedExactRollHeld, setScannedExactRollHeld] = useState(false);
  const [colorStickersOpen, setColorStickersOpen] = useState(false);
  const [items, setItems] = useState<ApiFabricItem[]>([]);
  const [identityNotice,setIdentityNotice]=useState('');
  const [cartela, setCartela] = useState<CartelaColorLookupResult | null>(null);
  const [kcCopy, setKcCopy] = useState<ScannedCopy | null>(null);
  /** تصفية داخلية بنفس البطاقة (كود أو لون) — لا انتقال لأي شاشة. */
  const [focus, setFocus] = useState<{ kind: 'code' | 'color'; value: string } | null>(null);

  /** لوحة بيانات الخامة الكاملة — تُفتح بالضغط على اسم الخامة بكارتيلة مرتبطة. */
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailItem, setDetailItem] = useState<ApiFabricItem | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  /** كل ألوان/أتواب كود الخامة — عند الضغط على الكود داخل لوحة البيانات،
   * بعكس rolls الرئيسية التي تبقى مُقيَّدة بلون الكارتيلة الممسوحة فقط. */
  const [allStockLoading, setAllStockLoading] = useState(false);
  const [allStockRolls, setAllStockRolls] = useState<FabricRollDto[] | null>(null);
  const [allStockTotal, setAllStockTotal] = useState(0);

  /** فلتر التصنيف الداخلي (موسم / نمط) للاستعلام — داخلي فقط. */
  const [classFilter, setClassFilter] = useState<ClassFilter>(EMPTY_CLASS_FILTER);
  /** فلتر اللوط (على الأتواب المجلوبة): فارغ = كل اللوطات. */
  const [lotFilter, setLotFilter] = useState('');

  const openItemDetail = async (fabricItemId: string) => {
    setDetailOpen(true);
    setDetailLoading(true);
    setDetailItem(null);
    setDetailError(null);
    setAllStockRolls(null);
    setAllStockTotal(0);
    try {
      const item = await getFabricItem(fabricItemId);
      setDetailItem(item);
    } catch (e) {
      setDetailError(e instanceof ApiRequestError ? e.message : t('detail.loadFailed'));
    } finally {
      setDetailLoading(false);
    }
  };

  const loadAllStockForItem = async (fabricItemId: string) => {
    setAllStockLoading(true);
    setAllStockRolls(null);
    setAllStockTotal(0);
    try {
      const res = await listFabricRolls({ itemId: fabricItemId, onlyAvailable: true, pageSize: INQUIRY_PAGE_LIMIT });
      setAllStockRolls(res.data);
      setAllStockTotal(res.total);
    } catch {
      setAllStockRolls([]);
      setAllStockTotal(0);
    } finally {
      setAllStockLoading(false);
    }
  };

  const clearSearch = () => {
    requestIdRef.current += 1;
    scannedRef.current = false;
    setLoading(false);
    setIdentityNotice('');setQuery('');
    setRollsTotal(0);
    setScannedExactRoll(null);
    setScannedExactRollHeld(false);
    setKcCopy(null);
    setFocus(null);
    inputRef.current?.focus();
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const now = Date.now();
    if (e.key === 'Enter') {
      e.preventDefault();
      const value = e.currentTarget.value.trim();
      if (value) {
        if (burstRef.current >= 3) scannedRef.current = true;
        void runSearch(value);
        if (scannedRef.current) e.currentTarget.select();
      }
      burstRef.current = 0;
      return;
    }
    if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
    const gap = now - lastKeyAtRef.current;
    lastKeyAtRef.current = now;
    if (scannedRef.current && gap > 150) {
      // بداية قراءة جديدة بعد قراءة سابقة: استبدال النص القديم بالكامل.
      e.currentTarget.select();
      scannedRef.current = false;
      requestIdRef.current += 1;
      setRolls([]); setRollsTotal(0); setScannedExactRoll(null); setScannedExactRollHeld(false); setItems([]); setCartela(null); setKcCopy(null); setSearched(false); setLoading(false);
      burstRef.current = 0;
    }
    burstRef.current = gap < 60 ? burstRef.current + 1 : 1;
    if (burstRef.current >= 4) scannedRef.current = true;
  };

  const runSearch = useCallback(async (raw: string) => {
    const value = raw.trim();
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setFocus(null);
    try {
      // دعم باركود نسخ الكارتيلات المادية (KC0000001...) مع إبقاء القماش مفصولاً تماماً عن نسخة العهدة
      if (/^KC\d+/i.test(value)) {
        try {
          const scannedKc = await scanCartelaCopy(value);
          if (requestId !== requestIdRef.current) return;
          setKcCopy(scannedKc);
          setIdentityNotice('');
          let linkedCartela: CartelaColorLookupResult | null = null;
          let rollRows: FabricRollDto[] = [];
          let totalCount = 0;
          try {
            const lookupToken =
              scannedKc.colorCode && scannedKc.serialNo
                ? `${scannedKc.serialNo}-${scannedKc.colorCode}`
                : scannedKc.serialNo;
            if (lookupToken) {
              linkedCartela = await lookupCartelaScan(lookupToken).catch(() =>
                scannedKc.serialNo ? lookupCartelaScan(scannedKc.serialNo) : null,
              );
            }
          } catch {
            linkedCartela = null;
          }
          if (linkedCartela?.lifecycle === 'active' && !linkedCartela.color_archived && linkedCartela.fabric_item_id) {
            try {
              const linked = await listFabricRolls({
                itemId: linkedCartela.fabric_item_id,
                variantId: linkedCartela.fabric_variant_id || undefined,
                colorId: linkedCartela.color?.fabric_color_id || undefined,
                onlyAvailable: true,
                pageSize: INQUIRY_PAGE_LIMIT,
                season: classFilter.season || undefined,
                patternId: classFilter.patternId || undefined,
              });
              rollRows = linked.data;
              totalCount = linked.total;
            } catch {
              rollRows = [];
              totalCount = 0;
            }
          }
          if (requestId !== requestIdRef.current) return;
          setCartela(linkedCartela);
          setScannedExactRoll(null);
          setScannedExactRollHeld(false);
          setRolls(rollRows);
          setRollsTotal(totalCount);
          setItems([]);
          setSearched(true);
          return;
        } catch {
          if (requestId !== requestIdRef.current) return;
          setKcCopy(null);
        }
      } else {
        setKcCopy(null);
      }

      const [rollsRes, itemsRes, cartelaRes] = await Promise.allSettled([
        listFabricRolls({ search: value, onlyAvailable: true, pageSize: INQUIRY_PAGE_LIMIT, season: classFilter.season || undefined, patternId: classFilter.patternId || undefined }),
        listFabricItems({ search: value, pageSize: 100, inStock: true, season: classFilter.season || undefined, patternId: classFilter.patternId || undefined }),
        lookupCartelaScan(value),
      ]);
      if (requestId !== requestIdRef.current) return;
      const conflict=cartelaRes.status==='rejected' && cartelaRes.reason?.statusCode===409 ? cartelaRes.reason : null;
      if(conflict){
        const stLabel = (s?: string) => s === 'active' ? 'فعالة' : s === 'paused' ? 'موقوفة' : s === 'cancelled' ? 'ملغاة' : s === 'replaced' ? 'مستبدلة' : '';
        const choices=Array.isArray(conflict.body?.details)?conflict.body.details.map((m: Record<string, any>)=>[
          m.serial_no,
          m.title || 'هوية تاريخية محجوزة',
          m.art_code,
          m.design_no,
          stLabel(m.lifecycle),
          typeof m.color_count === 'number' ? `${m.color_count} لون` : '',
          m.linked ? `مرتبطة: ${m.linked_item_name || ''}${m.linked_item_code ? ` (${m.linked_item_code})` : ''}` : (m.id ? 'غير مرتبطة بصنف' : ''),
          m.created_at ? new Date(m.created_at).toLocaleDateString('ar') : '',
        ].filter(Boolean).join(' · ')):[];
        setIdentityNotice([conflict.message,...choices].join('\n'));
        setRolls([]);setRollsTotal(0);setScannedExactRoll(null);setScannedExactRollHeld(false);setItems([]);setCartela(null);setKcCopy(null);setSearched(false);return;
      }
      setIdentityNotice('');
      const cartelaData = cartelaRes.status === 'fulfilled' ? cartelaRes.value : null;
      let rollRows = rollsRes.status === 'fulfilled' ? rollsRes.value.data : [];
      let totalCount = rollsRes.status === 'fulfilled' ? rollsRes.value.total : 0;
      let matchedRoll: FabricRollDto | null = null;

      // كارتيله مرتبطة بخامة حقيقية — ربط فعلي بقاعدة البيانات (itemId/variantId)،
      // لا بحث نصي عن باركود الكارتيله الممسوح (قد يطابق خامة أخرى بالصدفة).
      if (cartelaData?.lifecycle === 'active' && !cartelaData.color_archived && cartelaData.fabric_item_id) {
        try {
          const linked = await listFabricRolls({
            itemId: cartelaData.fabric_item_id,
            variantId: cartelaData.fabric_variant_id || undefined,
            colorId: cartelaData.color?.fabric_color_id || undefined,
            onlyAvailable: true,
            pageSize: INQUIRY_PAGE_LIMIT,
            season: classFilter.season || undefined,
            patternId: classFilter.patternId || undefined,
          });
          if (requestId !== requestIdRef.current) return;
          rollRows = linked.data;
          totalCount = linked.total;
        } catch {
          rollRows = [];
          totalCount = 0;
        }
      } else {
        // مسح باركود توب بعينه: نعرض التوب، وتحته رصيد خامته ولونه كاملاً (عدد الأتواب والفعلي والمحجوز والمتاح).
        const lowerVal = value.toLocaleLowerCase();
        matchedRoll = rollRows.find((r) => (r.barcode ?? '').trim().toLocaleLowerCase() === lowerVal) ?? null;
        let serverVerifiedUnheld = Boolean(matchedRoll && !isRollHeld(matchedRoll));
        let matchedRollHeld = Boolean(matchedRoll && isRollHeld(matchedRoll));

        if (!matchedRoll && !/\s/.test(value) && value.length >= 3) {
          try {
            const bulk = await bulkLookupRolls([value]);
            if (requestId !== requestIdRef.current) return;
            matchedRoll = bulk.find((r) => (r.barcode ?? '').trim().toLocaleLowerCase() === lowerVal) ?? null;
          } catch {
            // ignore fallback lookup error
          }

          if (matchedRoll) {
            if (isRollHeld(matchedRoll)) {
              serverVerifiedUnheld = false;
              matchedRollHeld = true;
            } else if (matchedRoll.status === 'AVAILABLE' || matchedRoll.status === 'RESERVED') {
              // التحقق عبر شرط onlyAvailable على السيرفر (مع barcode لتجاوز شرط length_m > 0 فقط دون تجاوز شروط الإيقاف)
              try {
                const verifyRes = await listFabricRolls({
                  barcode: matchedRoll.barcode,
                  onlyAvailable: true,
                  pageSize: 10,
                });
                if (requestId !== requestIdRef.current) return;
                const passedOnlyAvailable = verifyRes.data.some((r) => r.id === matchedRoll!.id);
                serverVerifiedUnheld = passedOnlyAvailable;
                matchedRollHeld = !passedOnlyAvailable;
              } catch {
                // إذا تعذّر التأكد أنه غير موقوف، لا يُضاف للرصيد ولا يُعرض كمتاح للبيع
                serverVerifiedUnheld = false;
                matchedRollHeld = true;
              }
            }
          }
        }

        if (matchedRoll?.item_id) {
          try {
            const balanceRes = await listFabricRolls({
              itemId: matchedRoll.item_id,
              colorId: matchedRoll.color_id || undefined,
              onlyAvailable: true,
              pageSize: INQUIRY_PAGE_LIMIT,
              season: classFilter.season || undefined,
              patternId: classFilter.patternId || undefined,
            });
            if (requestId !== requestIdRef.current) return;
            let balanceRows = matchedRoll.color_id
              ? balanceRes.data
              : balanceRes.data.filter((r) => !r.color_id);
            const balanceTotal = matchedRoll.color_id
              ? balanceRes.total
              : balanceRes.total > balanceRes.data.length
                ? balanceRes.total
                : balanceRows.length;
            // الاستثناء الوحيد: توب وزن طوله 0 وله وزن مسجّل ومؤكَّد من السيرفر أنه غير موقوف
            if (
              !balanceRows.some((r) => r.id === matchedRoll!.id) &&
              canIncludeMissingRollInBalance(matchedRoll, serverVerifiedUnheld)
            ) {
              balanceRows = [matchedRoll, ...balanceRows];
            }
            rollRows = balanceRows;
            totalCount = Math.max(balanceTotal, balanceRows.length);
          } catch {
            // fallback to initial rolls (which already came from onlyAvailable=true)
          }
        }

        setScannedExactRollHeld(matchedRollHeld);
      }

      if (cartelaData?.lifecycle === 'active' && !cartelaData.color_archived && cartelaData.fabric_item_id) {
        setScannedExactRollHeld(false);
      }
      setScannedExactRoll(matchedRoll);
      setRolls(rollRows);
      setRollsTotal(totalCount);
      setItems(itemsRes.status === 'fulfilled' ? itemsRes.value.data : []);
      setCartela(cartelaData);
      setSearched(true);
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
        // أبقِ التركيز على الحقل لتكون القراءة التالية جاهزة دون لمس الشاشة.
        const ae = document.activeElement;
        if (!ae || ae === document.body || ae === inputRef.current) inputRef.current?.focus();
      }
    }
  }, [classFilter]);

  // بحث فوري بلا زر — نفس نمط لوحة مسح الكارتيلا المعتمد بالمشروع.
  useEffect(() => {
    if (!open) return;
    const value = query.trim();
    if (value.length < 2 && !value.includes('-')) {
      setSearched(false);
      setRolls([]);
      setRollsTotal(0);
      setScannedExactRoll(null);
      setScannedExactRollHeld(false);
      setItems([]);
      setCartela(null);
      setKcCopy(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void runSearch(value);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [query, open, runSearch]);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (open) return;
    setIdentityNotice('');setQuery('');
    setRolls([]);
    setRollsTotal(0);
    setScannedExactRoll(null);
    setScannedExactRollHeld(false);
    setItems([]);
    setCartela(null);
    setSearched(false);
    setFocus(null);
    setDetailOpen(false);
    setDetailItem(null);
    setDetailError(null);
    setAllStockRolls(null);
    setAllStockTotal(0);
  }, [open]);

  const materials = useMemo<MaterialGroup[]>(() => {
    const map = new Map<string, FabricRollDto[]>();
    for (const roll of rolls) {
      const name = (roll.item_name ?? '').trim() || (roll.internal_code ?? '').trim() || '—';
      const list = map.get(name) ?? [];
      list.push(roll);
      map.set(name, list);
    }
    return [...map.entries()]
      .map(([name, groupRolls]) => ({
        name,
        rollCount: groupRolls.length,
        totalMeters: groupRolls.reduce((sum, r) => sum + rollMeters(r), 0),
        av: summarizeRollAvailability(groupRolls),
        wf: computeWeightFlags(groupRolls),
        byCode: buildBuckets(groupRolls, (r) => displayItemCode(r.internal_code, r.supplier_code_item).trim() || '—'),
        byColor: buildBuckets(groupRolls, (r) => (r.color_name_ar ?? '').trim() || t('material.noColor')),
        rolls: groupRolls,
      }))
      .sort(
        (a, b) =>
          (b.av.meters.physical + b.av.kg.physical) - (a.av.meters.physical + a.av.kg.physical) ||
          b.rollCount - a.rollCount,
      );
  }, [rolls, t]);

  /** الأتواب المعروضة فعلاً بعد التصفية الداخلية — تُستخدم للطباعة أيضاً. */
  const lotOptions = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rolls) { const l = String(r.lot_no ?? '').trim(); if (l) m.set(l, (m.get(l) ?? 0) + 1); }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).map(([lot, n]) => ({ lot, n }));
  }, [rolls]);
  useEffect(() => { if (lotFilter && !lotOptions.some((o) => o.lot === lotFilter)) setLotFilter(''); }, [lotOptions, lotFilter]);

  const visibleRolls = useMemo(() => {
    const byLot = lotFilter ? rolls.filter((r) => String(r.lot_no ?? '').trim() === lotFilter) : rolls;
    if (!focus) return byLot;
    if (focus.kind === 'code') {
      return byLot.filter((r) => (displayItemCode(r.internal_code, r.supplier_code_item).trim() || '—') === focus.value);
    }
    return byLot.filter((r) => ((r.color_name_ar ?? '').trim() || t('material.noColor')) === focus.value);
  }, [rolls, focus, lotFilter, t]);

  /** توب واحد مطابق تماماً للباركود المكتوب — يُبرز أعلى النتائج. */
  const exactRoll = useMemo(() => {
    if (scannedExactRoll) return scannedExactRoll;
    const value = query.trim().toLocaleLowerCase();
    if (!value) return null;
    return rolls.find((r) => (r.barcode ?? '').trim().toLocaleLowerCase() === value) ?? null;
  }, [scannedExactRoll, rolls, query]);

  /** تجاوز النتيجة حد الـ500 توب: لا نعرض مجموعاً ناقصاً بلا تنبيه واضح. */
  const isTruncated = rollsTotal > rolls.length;

  /** أصناف معرَّفة بالنظام لكن بلا أي أتواب متوفرة بنتيجة البحث. */
  const itemsWithoutStock = useMemo(() => {
    const stocked = new Set(rolls.map((r) => (r.internal_code ?? '').trim()));
    return items.filter((item) => !stocked.has(item.internal_code.trim()));
  }, [items, rolls]);

  const cartelaMaterialHasStock = useMemo(() => {
    if (!cartela) return false;
    // كارتيله مرتبطة — rolls بهذه الحالة هي بالفعل أتواب هذه الخامة/اللون
    // بالضبط (جُلبت بـitemId/variantId)، فوجود أي سطر يكفي كدليل رصيد.
    if (cartela.fabric_item_id) return rolls.length > 0;
    const art = cartela.art_code.trim().toLocaleLowerCase();
    if (!art) return false;
    return rolls.some((r) => (r.item_name ?? '').trim().toLocaleLowerCase() === art);
  }, [cartela, rolls]);

  const [printCtx, setPrintCtx] = useState<InventoryPrintContext | null>(null);
  /** شاشة خيارات الطباعة الموحّدة: الكشف (A4/حراري) والستيكر (لون واحد أو شامل لكل الألوان). */
  const handlePrint = () => {
    if (!canPrintInquiry || visibleRolls.length === 0) return;
    const first = visibleRolls[0];
    const uniqueItemIds = new Set(visibleRolls.map((r) => r.item_id).filter(Boolean));
    const uniqueColorIds = new Set(visibleRolls.map((r) => r.color_id ?? '__none__'));
    const singleItemId = uniqueItemIds.size === 1 ? first.item_id : null;
    const isSingleColorScope = Boolean(singleItemId && uniqueColorIds.size === 1);
    setPrintCtx({
      rolls: visibleRolls,
      searchQuery: query.trim(),
      warehouseLabel: '',
      scopeLabel: t('print.scopeLabel'),
      scope: isSingleColorScope ? 'color' : 'cartela',
      materialName: String(first.item_name ?? ''),
      baseCode: displayItemCode(first.internal_code, first.supplier_code_item),
      cartelaCode: cartela?.serial_no ?? '',
      loadAllColorRolls:
        isSingleColorScope && singleItemId
          ? async () => {
              const all = await listFabricRolls({
                itemId: singleItemId,
                onlyAvailable: true,
                pageSize: 50000,
              });
              return all.data;
            }
          : undefined,
    });
  };

  if (!open) return null;

  const hasAnyResult = Boolean(kcCopy) || Boolean(cartela) || Boolean(exactRoll) || rolls.length > 0 || itemsWithoutStock.length > 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 overflow-y-auto"
      dir="rtl"
      role="dialog"
      aria-modal="true"
    >
    <BulkInquiryModal open={bulkInqOpen} onClose={() => setBulkInqOpen(false)} />
    {printCtx && <InventoryPrintOptionsModal ctx={printCtx} onClose={() => setPrintCtx(null)} />}
    {colorStickersOpen && <ColorInventoryStickersModal rolls={visibleRolls} onClose={() => setColorStickersOpen(false)} />}
      <div className="my-6 w-full max-w-3xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 bg-emerald-50 p-4">
          <div className="flex items-start gap-2">
            <Search className="mt-0.5 h-5 w-5 text-emerald-700" />
            <div>
              <h3 className="text-lg font-black text-slate-900">{t('modal.title')}</h3>
              <p className="mt-0.5 text-xs text-slate-600">{t('modal.subtitle')}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            title={t('modal.close')}
            className="rounded-lg p-2 text-slate-500 transition hover:bg-white hover:text-slate-800"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-4 p-4">
          <div>
            <div className="flex items-stretch gap-2">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute right-3 top-3 h-5 w-5 text-slate-400" />
              {loading && <Loader2 className="absolute left-11 top-3 h-5 w-5 animate-spin text-emerald-600" />}
              {query && (
                <button
                  type="button"
                  data-testid="inquiry-clear"
                  aria-label="مسح"
                  title="مسح"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={clearSearch}
                  className="absolute left-2 top-2 rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="h-5 w-5" />
                </button>
              )}
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={handleInputKeyDown}
                onPointerDown={() => {
                  if (!softKeyboard) {
                    setSoftKeyboard(true);
                    window.setTimeout(() => { inputRef.current?.blur(); inputRef.current?.focus(); }, 0);
                  }
                  scannedRef.current = false;
                }}
                inputMode={softKeyboard ? 'text' : 'none'}
                enterKeyHint="search"
                placeholder={t('search.placeholder')}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                className="w-full rounded-xl border-2 border-emerald-200 bg-white py-3 pr-11 pl-20 text-base font-bold text-slate-900 outline-none transition focus:border-emerald-500 focus:ring-4 focus:ring-emerald-500/15"
              />
            </div>
            <button type="button" data-testid="open-bulk-inquiry" onClick={() => setBulkInqOpen(true)} className="inline-flex items-center justify-center rounded-xl border-2 border-emerald-200 bg-white px-3 text-sm font-black text-emerald-700 hover:bg-emerald-50">استعلام جماعي</button>
            <BarcodeScanButton onDetect={async (code) => {
              try {
                // الاستعلام يقبل باركود توب أو نسخة كارتيلة KC أو ملصق كارتيلة أو كود/اسم خامة؛ الرفض فقط إن لم يطابق أياً منها
                const c = code.trim();
                if (/^KC\d+/i.test(c)) {
                  const kc = await scanCartelaCopy(c).catch(() => null);
                  if (kc) {
                    scannedRef.current = true;
                    setQuery(c);
                    void runSearch(c);
                    return { ok: true, meters: 0 };
                  }
                }
                const [rollsR, cartelaR, itemsR] = await Promise.allSettled([bulkLookupRolls([c]), lookupCartelaScan(c), listFabricItems({ search: c, pageSize: 1 })]);
                const roll = rollsR.status === 'fulfilled' ? rollsR.value[0] : undefined;
                if(cartelaR.status==='rejected' && cartelaR.reason?.statusCode===409){
                  setQuery(c);void runSearch(c);return {ok:false,message:cartelaR.reason.message};
                }
                const hit = !!roll || (cartelaR.status === 'fulfilled' && !!cartelaR.value) || (itemsR.status === 'fulfilled' && itemsR.value.data.length > 0);
                const allFailed = [rollsR, cartelaR, itemsR].every((r) => r.status === 'rejected');
                if (!hit && !allFailed) return { ok: false, message: 'غير موجود في النظام' };
                scannedRef.current = true; setQuery(code); void runSearch(code);
                return { ok: true, meters: roll ? Number(roll.length_m) || 0 : 0 };
              } catch { return { ok: false, message: 'تعذّر التحقق' }; }
            }} className="inline-flex items-center justify-center rounded-xl border-2 border-emerald-200 bg-white px-3 text-emerald-700 hover:bg-emerald-50" />
            </div>
            <p className="mt-1.5 text-xs text-slate-500">
              {loading ? t('search.searching') : t('search.hint')}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <ClassificationFilter value={classFilter} onChange={setClassFilter} compact />
              {lotOptions.length > 0 && (
                <label className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600" data-testid="inquiry-lot-filter">
                  اللوط
                  <select value={lotFilter} onChange={(e) => setLotFilter(e.target.value)} dir="ltr"
                    className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs font-bold text-slate-800">
                    <option value="">كل اللوطات ({lotOptions.length})</option>
                    {lotOptions.map((o) => <option key={o.lot} value={o.lot}>{o.lot} ({o.n})</option>)}
                  </select>
                </label>
              )}
            </div>
          </div>

          {identityNotice && query.trim() && <div role="alert" className="whitespace-pre-line rounded-lg bg-amber-50 p-3">{identityNotice}</div>}
          {kcCopy && (
            <section
              data-testid="material-inquiry-kc-card"
              className="rounded-xl border border-violet-200 bg-violet-50/70 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="text-xs font-black text-[#54349A]">نسخة كارتيلة مادية (KC — ليست سلعة مباعة)</div>
                  <div className="flex flex-wrap items-center gap-2 text-sm font-black text-[#242333]">
                    <bdi dir="ltr" className="rounded bg-white px-2 py-0.5 font-mono text-[#54349A] shadow-xs">
                      {kcCopy.barcode}
                    </bdi>
                    <bdi dir="ltr">{kcCopy.artCode || '—'}</bdi>
                    {kcCopy.designNo ? <bdi dir="ltr" className="font-mono text-xs text-slate-600">· {kcCopy.designNo}</bdi> : null}
                    <bdi dir="ltr" className="font-mono text-xs text-slate-600">(#{kcCopy.serialNo})</bdi>
                  </div>
                  {(kcCopy.colorName || kcCopy.colorCode) && (
                    <div className="text-xs font-bold text-slate-600">
                      اللون: {kcCopy.colorName || kcCopy.colorCode}
                      {kcCopy.colorCode ? <> (<bdi dir="ltr" className="font-mono">{kcCopy.colorCode}</bdi>)</> : null}
                    </div>
                  )}
                </div>
                <div className="text-xs font-black">
                  {kcCopy.heldBy ? (
                    <span className="rounded-full bg-amber-100 px-3 py-1 text-amber-800">
                      في عهدة: {kcCopy.heldBy.customerName} ({kcCopy.heldBy.voucherNo})
                    </span>
                  ) : (
                    <span className="rounded-full bg-emerald-100 px-3 py-1 text-emerald-800">
                      نسخة متاحة بالمكتبة
                    </span>
                  )}
                </div>
              </div>
            </section>
          )}
          {cartela && (
            <section className="rounded-xl border border-fuchsia-200 bg-fuchsia-50/60 p-4">
              <div className="mb-2 flex items-center gap-1.5 text-xs font-black text-fuchsia-700">
                <Palette className="h-4 w-4" />
                {t('color.sectionTitle')}
              </div>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <h4 className="text-lg font-black text-slate-900">{cartela.art_code || cartela.title}</h4>
                  <p className="text-sm text-slate-600">
                    {cartela.original_serial&&<b>مستبدلة {cartela.original_serial} · المعتمدة {cartela.serial_no} · </b>}
                    {cartela.color_archived&&<b className="text-rose-700">{cartela.color_archive_reason || 'باركود لون مؤرشف — غير قابل للاستخدام التشغيلي'} · </b>}
                    {cartela.lifecycle!=='active'&&<b>{cartela.lifecycle==='paused'?'موقوفة':'ملغاة'} · {cartela.lifecycle_reason} · </b>}
                    {t('color.designSerial', { design: cartela.design_no || '—', serial: cartela.serial_no || '—' })}
                  </p>
                  {cartela.color && (
                    <p className="text-sm font-bold text-fuchsia-800">
                      {t('color.colorLine', {
                        name: (cartela.color.name_ar || cartela.color.name_tr || cartela.color.color_code).trim(),
                        code: cartela.color.color_code,
                      })}
                    </p>
                  )}
                  <p className="text-xs text-slate-600">
                    {t('color.width')}: {cartela.width_value || '—'} {cartela.width_unit} · {t('color.weight')}:{' '}
                    {cartela.weight_value || '—'} {cartela.weight_unit}
                  </p>
                  <p className="text-xs text-slate-600">
                    {t('color.composition')}: {cartela.composition || '—'}
                  </p>
                </div>
                {cartela.color?.image_url && (
                  <img
                    src={cartela.color.image_url}
                    alt={cartela.color.color_code}
                    className="h-20 w-20 rounded-lg border border-slate-200 bg-white object-cover"
                  />
                )}
              </div>

              {cartela.fabric_item_id ? (
                <div className="mt-3 rounded-lg border border-fuchsia-200 bg-white p-3">
                  <p className="text-xs font-bold text-slate-600">{t('color.belongsTo')}</p>
                  <button
                    type="button"
                    onClick={() => void openItemDetail(cartela.fabric_item_id!)}
                    className="mt-1 text-base font-black text-indigo-700 underline decoration-indigo-300 decoration-2 underline-offset-4 hover:text-indigo-900"
                  >
                    {cartela.title || cartela.art_code || '—'}
                  </button>
                  <p className="mt-1 text-[11px] text-slate-500">
                    {cartelaMaterialHasStock
                      ? t('color.belongsToHint')
                      : cartela.color
                        ? t('color.noStockForColor')
                        : t('color.noStockForMaterial')}
                  </p>
                </div>
              ) : (
                cartela.art_code.trim() && (
                  <div className="mt-3 rounded-lg border border-fuchsia-200 bg-white p-3">
                    <p className="text-xs font-bold text-slate-600">{t('color.belongsTo')}</p>
                    <button
                      type="button"
                      onClick={() => setQuery(cartela.art_code.trim())}
                      className="mt-1 text-base font-black text-indigo-700 underline decoration-indigo-300 decoration-2 underline-offset-4 hover:text-indigo-900"
                    >
                      {cartela.art_code.trim()}
                    </button>
                    <p className="mt-1 text-[11px] text-slate-500">
                      {cartelaMaterialHasStock
                        ? t('color.belongsToHint')
                        : cartela.color
                          ? t('color.noStockForColor')
                          : t('color.noStockForMaterial')}
                    </p>
                  </div>
                )
              )}
            </section>
          )}

          {exactRoll && (
            <section className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-4" data-testid="inquiry-exact-roll">
              <div className="mb-2 flex items-center gap-1.5 text-xs font-black text-indigo-700">
                <Package className="h-4 w-4" />
                {t('roll.sectionTitle')}
              </div>
              <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
                <div><span className="text-slate-500">{t('roll.barcode')}: </span><span className="font-mono font-bold" dir="ltr">{exactRoll.barcode}</span></div>
                <div><span className="text-slate-500">{t('roll.material')}: </span><span className="font-bold">{exactRoll.item_name || '—'}</span></div>
                <div><span className="text-slate-500">{t('roll.code')}: </span><span className="font-mono font-bold" dir="ltr">{displayItemCode(exactRoll.internal_code, exactRoll.supplier_code_item) || '—'}</span></div>
                <div><span className="text-slate-500">{t('roll.color')}: </span><span className="font-bold">{exactRoll.color_name_ar || '—'}</span></div>
                {exactRoll.entry_basis === 'WEIGHT' ? (
                  (() => {
                    const weightKg = getRollWeightKg(exactRoll);
                    return (
                      <div>
                        <span className="text-slate-500">الوزن: </span>
                        <span className="font-mono font-bold" data-testid="exact-roll-qty">
                          {weightKg != null ? `${weightKg.toFixed(2)} كغ` : 'الوزن غير مسجّل'}
                        </span>
                      </div>
                    );
                  })()
                ) : (
                  <div>
                    <span className="text-slate-500">{t('roll.meters')}: </span>
                    <span className="font-mono font-bold" data-testid="exact-roll-qty">{rollMeters(exactRoll).toFixed(2)} م</span>
                  </div>
                )}
                {(() => {
                  const st = formatExactRollStatus(exactRoll, scannedExactRollHeld);
                  return (
                    <div>
                      <span className="text-slate-500">{t('roll.status')}: </span>
                      <span className={`font-bold ${st.className}`} data-testid="exact-roll-status">{st.label}</span>
                    </div>
                  );
                })()}
                <div><span className="text-slate-500">{t('roll.warehouse')}: </span><span className="font-bold">{exactRoll.warehouse_name || '—'}</span></div>
              </div>
            </section>
          )}

          {isTruncated && (
            <div
              role="alert"
              data-testid="inquiry-truncation-warning"
              className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs font-bold text-amber-900"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div>
                <p>
                  تنبيه: النتيجة تتجاوز الحد الأقصى للعرض ({rolls.length} من أصل {rollsTotal} توب).
                </p>
                <p className="mt-0.5 font-normal text-amber-800">
                  المجاميع المعروضة أدناه جزئية لأول {rolls.length} توب فقط ولا تمثّل كامل الرصيد — ضيّق البحث أو الفلتر لعرض الرصيد الكامل بدقة.
                </p>
              </div>
            </div>
          )}

          {materials.length > 0 && (
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-black text-slate-800">
                    {exactRoll
                      ? `رصيد الخامة واللون كاملاً${exactRoll.color_name_ar ? ` (${exactRoll.color_name_ar})` : ''}`
                      : t('material.sectionTitle')}
                  </h4>
                  {isTruncated && (
                    <p className="text-[11px] font-bold text-amber-700">
                      مجموع جزئي (أول {rolls.length} من {rollsTotal} توب)
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {focus && (
                    <span className="flex items-center gap-1.5 rounded-lg bg-slate-100 px-2 py-1 text-xs font-bold text-slate-600">
                      {t('material.filterActive', { label: focus.value })}
                      <button type="button" onClick={() => setFocus(null)} className="text-rose-600 hover:text-rose-800">
                        {t('material.clearFilter')}
                      </button>
                    </span>
                  )}
                  {canPrintInquiry && (
                    <>
                      <button
                        type="button"
                        onClick={handlePrint}
                        disabled={visibleRolls.length === 0}
                        data-testid="inquiry-print-options-btn"
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-emerald-800 disabled:opacity-40"
                      >
                        <Printer className="h-3.5 w-3.5" />
                        طباعة (كشف A4 / حراري / ستيكر شامل)
                      </button>
                      <button
                        type="button"
                        onClick={() => setColorStickersOpen(true)}
                        disabled={visibleRolls.length === 0}
                        data-testid="inquiry-color-inventory-stickers"
                        className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-700 bg-white px-3 py-1.5 text-xs font-bold text-emerald-800 transition hover:bg-emerald-50 disabled:opacity-50"
                      >
                        <Palette className="h-3.5 w-3.5" />
                        ستيكر صغير (جرد الألوان)
                      </button>
                    </>
                  )}
                </div>
              </div>

              {materials.length > MAX_GROUPS_SHOWN && (
                <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-600">
                  {t('material.groupsShown', { shown: MAX_GROUPS_SHOWN, total: materials.length })}
                </p>
              )}

              {materials.slice(0, MAX_GROUPS_SHOWN).map((group) => (
                <div key={group.name} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                  <h5 className="text-base font-black text-slate-900">{group.name}</h5>
                  <div className="mt-1 grid grid-cols-3 gap-2 text-center text-xs font-bold" data-testid="inquiry-availability">
                    <div className="rounded-lg bg-slate-100 px-2 py-1.5 text-slate-800">الفعلي في المخزن<div className="font-mono text-sm">{group.av.rolls.physical} توب · {qty(group.av.meters.physical, group.av.kg.physical, group.wf.physical)}</div></div>
                    <div className="rounded-lg bg-amber-50 px-2 py-1.5 text-amber-800">محجوز (لا يُباع)<div className="font-mono text-sm">{group.av.rolls.reserved} توب · {qty(group.av.meters.reserved, group.av.kg.reserved, group.wf.reserved)}</div></div>
                    <div className="rounded-lg bg-emerald-50 px-2 py-1.5 text-emerald-800">المتاح للبيع<div className="font-mono text-sm">{group.av.rolls.available} توب · {qty(group.av.meters.available, group.av.kg.available, group.wf.available)}</div></div>
                  </div>

                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <BucketTable
                      title={t('material.byCodeTitle')}
                      firstColLabel={t('material.colCode')}
                      rollsLabel={t('material.colRolls')}
                      metersLabel={t('material.colMeters')}
                      buckets={group.byCode}
                      activeValue={focus?.kind === 'code' ? focus.value : null}
                      onPick={(value) =>
                        setFocus((prev) =>
                          prev?.kind === 'code' && prev.value === value ? null : { kind: 'code', value },
                        )
                      }
                      mono
                    />
                    <BucketTable
                      title={t('material.byColorTitle')}
                      firstColLabel={t('material.colColor')}
                      rollsLabel={t('material.colRolls')}
                      metersLabel={t('material.colMeters')}
                      buckets={group.byColor}
                      activeValue={focus?.kind === 'color' ? focus.value : null}
                      onPick={(value) =>
                        setFocus((prev) =>
                          prev?.kind === 'color' && prev.value === value ? null : { kind: 'color', value },
                        )
                      }
                    />
                  </div>
                </div>
              ))}
            </section>
          )}

          {itemsWithoutStock.length > 0 && (
            <section className="rounded-xl border border-amber-200 bg-amber-50 p-3">
              <h4 className="mb-1.5 text-xs font-black text-amber-800">{t('noStock.sectionTitle')}</h4>
              <ul className="space-y-0.5 text-xs text-amber-900">
                {itemsWithoutStock.slice(0, 20).map((item) => (
                  <li key={item.id}>{t('noStock.line', { name: item.name, code: displayItemCode(item.internal_code, (item as { supplier_code?: string | null }).supplier_code) })}</li>
                ))}
              </ul>
            </section>
          )}

          {searched && !loading && !hasAnyResult && (
            <p className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-center text-sm font-bold text-slate-500">
              {t('search.noResults')}
            </p>
          )}
        </div>
      </div>

      {detailOpen && (
        <div
          className="fixed inset-0 z-[60] flex items-start justify-center bg-black/50 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="my-6 w-full max-w-lg overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl">
            <div className="flex items-center justify-between gap-3 border-b border-slate-200 bg-indigo-50 p-4">
              <h4 className="text-base font-black text-slate-900">{t('detail.title')}</h4>
              <button
                type="button"
                onClick={() => setDetailOpen(false)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-white hover:text-slate-800"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="max-h-[70vh] overflow-y-auto p-4">
              {detailLoading && (
                <div className="flex items-center justify-center gap-2 py-8 text-slate-500">
                  <Loader2 className="h-5 w-5 animate-spin" />
                  {t('detail.loading')}
                </div>
              )}
              {!detailLoading && detailError && (
                <p className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm font-bold text-rose-700">
                  {detailError}
                </p>
              )}
              {!detailLoading && !detailError && detailItem && (
                <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
                  <DetailRow label={t('detail.name')} value={detailItem.name} />
                  <div>
                    <dt className="text-[11px] font-bold text-slate-500">{t('detail.internalCode')}</dt>
                    <dd className="mt-0.5">
                      <button
                        type="button"
                        onClick={() => void loadAllStockForItem(detailItem.id)}
                        className="font-mono font-bold text-indigo-700 underline decoration-indigo-300 decoration-2 underline-offset-4 hover:text-indigo-900"
                        dir="ltr"
                        title={t('detail.showAllStockHint')}
                      >
                        {displayItemCode(detailItem.internal_code, (detailItem as { supplier_code?: string | null }).supplier_code)}
                      </button>
                    </dd>
                  </div>
                  <DetailRow label={t('detail.designCode')} value={detailItem.design_code || '—'} mono />
                  <DetailRow label={t('detail.designNo')} value={detailItem.design_no || '—'} mono />
                  <DetailRow label={t('detail.supplierCode')} value={detailItem.supplier_code || '—'} mono />
                  <DetailRow label={t('detail.fabricType')} value={detailItem.fabric_type || '—'} />
                  <DetailRow label={t('detail.category')} value={detailItem.category_name || '—'} />
                  <DetailRow label={t('detail.supplier')} value={detailItem.supplier_name || '—'} />
                  <DetailRow label={t('detail.unit')} value={detailItem.unit} />
                  <DetailRow
                    label={t('detail.status')}
                    value={detailItem.is_active ? t('detail.statusActive') : t('detail.statusInactive')}
                  />
                  <DetailRow
                    label={t('detail.width')}
                    value={detailItem.width_value ? `${detailItem.width_value} ${detailItem.width_unit || ''}` : '—'}
                  />
                  <DetailRow
                    label={t('detail.weight')}
                    value={detailItem.weight_value ? `${detailItem.weight_value} ${detailItem.weight_unit || ''}` : '—'}
                  />
                  <DetailRow
                    label={t('detail.composition')}
                    value={formatCompositionSummary(detailItem.composition_lines) || '—'}
                    full
                  />
                  <DetailRow
                    label={t('detail.notes')}
                    value={detailItem.notes || '—'}
                    full
                  />
                </dl>
              )}

              {allStockLoading && (
                <div className="mt-4 flex items-center justify-center gap-2 border-t border-slate-200 py-4 text-slate-500">
                  <Loader2 className="h-5 w-5 animate-spin" />
                  {t('detail.allStockLoading')}
                </div>
              )}
              {!allStockLoading && allStockRolls && (
                <div className="mt-4 border-t border-slate-200 pt-4 space-y-2">
                  {allStockTotal > allStockRolls.length && (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-900"
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                      <span>
                        تنبيه: تم عرض أول {allStockRolls.length} توب من أصل {allStockTotal} توب — المجاميع أدناه جزئية ولا تمثّل كامل الرصيد.
                      </span>
                    </div>
                  )}
                  <p className="text-xs font-black text-indigo-700">
                    {(() => {
                      const av = summarizeRollAvailability(allStockRolls);
                      const wf = computeWeightFlags(allStockRolls);
                      return `${allStockRolls.length} توب · متاح: ${qty(av.meters.available, av.kg.available, wf.available)}`;
                    })()}
                  </p>
                  {allStockRolls.length === 0 ? (
                    <p className="text-sm text-slate-500">{t('detail.allStockEmpty')}</p>
                  ) : (
                    <BucketTable
                      title={t('material.byColorTitle')}
                      firstColLabel={t('material.colColor')}
                      rollsLabel={t('material.colRolls')}
                      metersLabel={t('material.colMeters')}
                      buckets={buildBuckets(allStockRolls, (r) => (r.color_name_ar ?? '').trim() || t('material.noColor'))}
                      activeValue={null}
                      onPick={() => {}}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

const DetailRow: React.FC<{ label: string; value: string; mono?: boolean; full?: boolean }> = ({
  label,
  value,
  mono,
  full,
}) => (
  <div className={full ? 'sm:col-span-2' : undefined}>
    <dt className="text-[11px] font-bold text-slate-500">{label}</dt>
    <dd className={`mt-0.5 font-bold text-slate-900 ${mono ? 'font-mono' : ''}`} dir={mono ? 'ltr' : undefined}>
      {value}
    </dd>
  </div>
);

function formatCompositionSummary(lines: unknown): string {
  if (!Array.isArray(lines)) return '';
  return lines
    .map((line) => {
      const row = line as { percent?: number; fiberName?: string; fiber_name?: string };
      const percent = Number(row.percent ?? 0);
      const fiberName = String(row.fiberName ?? row.fiber_name ?? '').trim();
      if (!percent || !fiberName) return '';
      return `${percent}% ${fiberName}`;
    })
    .filter(Boolean)
    .join('، ');
}

const BucketTable: React.FC<{
  title: string;
  firstColLabel: string;
  rollsLabel: string;
  metersLabel: string;
  buckets: Bucket[];
  activeValue: string | null;
  onPick: (value: string) => void;
  mono?: boolean;
}> = ({ title, firstColLabel, rollsLabel, metersLabel, buckets, activeValue, onPick, mono }) => (
  <div className="overflow-hidden rounded-lg border border-slate-200">
    <p className="border-b border-slate-200 bg-slate-50 px-2 py-1.5 text-xs font-black text-slate-600">{title}</p>
    <table className="w-full text-xs">
      <thead>
        <tr className="bg-slate-50/70 text-slate-500 font-bold">
          <th className="px-2 py-1 text-right">{firstColLabel}</th>
          <th className="px-2 py-1 text-right">{rollsLabel}</th>
          <th className="px-2 py-1 text-right">{metersLabel}</th>
          <th className="px-2 py-1 text-right text-amber-700">محجوز</th>
          <th className="px-2 py-1 text-right text-emerald-700">متاح</th>
        </tr>
      </thead>
      <tbody>
        {buckets.slice(0, MAX_BUCKET_ROWS).map((bucket) => (
          <tr
            key={bucket.key}
            onClick={() => onPick(bucket.label)}
            className={`cursor-pointer border-t border-slate-100 transition hover:bg-emerald-50 ${
              activeValue === bucket.label ? 'bg-emerald-50 font-black' : ''
            }`}
          >
            <td className={`px-2 py-1.5 text-slate-800 font-bold ${mono ? 'font-mono' : ''}`}>{bucket.label}</td>
            <td className="px-2 py-1.5 font-mono text-slate-600">{bucket.rollCount}</td>
            <td className="px-2 py-1.5 font-mono text-slate-600">{qty(bucket.av.meters.physical, bucket.av.kg.physical, bucket.wf.physical)}</td>
            <td className="px-2 py-1.5 font-mono text-amber-700">{qty(bucket.av.meters.reserved, bucket.av.kg.reserved, bucket.wf.reserved)}</td>
            <td className="px-2 py-1.5 font-mono font-bold text-emerald-700">{qty(bucket.av.meters.available, bucket.av.kg.available, bucket.wf.available)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);
