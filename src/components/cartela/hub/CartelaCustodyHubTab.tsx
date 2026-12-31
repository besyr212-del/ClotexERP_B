import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Barcode,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Loader2,
  Package,
  Printer,
  Send,
  Trash2,
  Undo2,
} from 'lucide-react';
import { BRAND } from '../../../branding';
import { SmartPartySearch } from '../../SmartPartySearch';
import { ClotexModal } from '../../common/ClotexModal';
import { DateInput } from '../../common/DateInput';
import { useToast } from '../../NonBlockingToast';
import { listCustomers, type ApiCustomer } from '../../../lib/api/customersApi';
import { fetchCartelaPerformance, type CartelaPerformanceSummary } from '../../../lib/api/cartelaApi';
import {
  createDeliveryVoucher,
  extendCartelaDue,
  getCustomerCartelaStatement,
  listCustodyRows,
  returnCartelaCopies,
  scanCartelaCopy,
  type CustodyRow,
  type CustodyStatus,
  type DeliveryResult,
  type ScannedCopy,
} from '../../../lib/api/cartelaCustodyApi';
import { todayYmd } from '../../../lib/businessDate';
import { fmtDate } from '../../../lib/dateFormat';
import { useLiveRefresh } from '../../../lib/liveSync';
import { openDocumentPrintWindow } from '../../../lib/printing/documentPrint';
import { renderCartelaDeliveryVoucherHtml } from '../../../lib/printing/renderCartelaDeliveryVoucher';

type SubMode = 'registry' | 'deliver' | 'return';
type DeliveryLine = { copy: ScannedCopy; qty: number; days: string; dueDate: string };

const poolKey = (c: ScannedCopy) => `${c.cartelaId}|${c.levelColorId ?? ''}`;
const addDays = (ymd: string, days: number) =>
  new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const esc = (s: string) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const STATUS_META: Record<CustodyStatus, { label: string; cls: string }> = {
  HELD: { label: 'مسلّمة بالخارج', cls: 'bg-sky-100 text-sky-800' },
  LATE: { label: 'متأخرة', cls: 'bg-rose-100 text-rose-800' },
  RETURNED: { label: 'مُرجعة', cls: 'bg-emerald-100 text-emerald-800' },
};

export interface CartelaCustodyHubTabProps {
  initialMode?: SubMode;
  canManage: boolean;
  onOpenCartela?: (cartelaId: string) => void;
}

export const CartelaCustodyHubTab: React.FC<CartelaCustodyHubTabProps> = ({
  initialMode = 'registry',
  canManage,
  onOpenCartela,
}) => {
  const { showToast } = useToast();
  const [params] = useSearchParams();
  const deliverScanRef = useRef<HTMLInputElement>(null);
  const returnScanRef = useRef<HTMLInputElement>(null);

  const [subMode, setSubMode] = useState<SubMode>(initialMode);
  const [viewLayout, setViewLayout] = useState<'grouped' | 'flat'>('grouped');
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [perf, setPerf] = useState<CartelaPerformanceSummary | null>(null);

  // فلاتر سجل العهد
  const [filterCustomerId, setFilterCustomerId] = useState(params.get('customerId') ?? '');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'OPEN' | 'ALL' | CustodyStatus>('OPEN');
  const [onlyNoDue, setOnlyNoDue] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [rows, setRows] = useState<CustodyRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [expandedCustomers, setExpandedCustomers] = useState<Set<string>>(new Set());

  // تمديد موعد الإرجاع
  const [extendRow, setExtendRow] = useState<CustodyRow | null>(null);
  const [extendDate, setExtendDate] = useState('');
  const [extendBusy, setExtendBusy] = useState(false);

  // التسليم السريع بالمسح
  const [delCustomerId, setDelCustomerId] = useState('');
  const [delDate, setDelDate] = useState(() => todayYmd());
  const [delNotes, setDelNotes] = useState('');
  const [delScan, setDelScan] = useState('');
  const [delScanning, setDelScanning] = useState(false);
  const [delLines, setDelLines] = useState<DeliveryLine[]>([]);
  const [delSaving, setDelSaving] = useState(false);
  const [delScanWarning, setDelScanWarning] = useState<string | null>(null);
  const [delCustomerOpenRows, setDelCustomerOpenRows] = useState<CustodyRow[]>([]);
  const [voucherPreview, setVoucherPreview] = useState<{ html: string; title: string; no: string } | null>(null);

  // الإرجاع السريع بالمسح
  const [retCustomerId, setRetCustomerId] = useState('');
  const [retDate, setRetDate] = useState(() => todayYmd());
  const [retScan, setRetScan] = useState('');
  const [retList, setRetList] = useState<string[]>([]);
  const [retSaving, setRetSaving] = useState(false);
  const [retScanning, setRetScanning] = useState(false);
  const [retScanWarning, setRetScanWarning] = useState<string | null>(null);

  useEffect(() => {
    setSubMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (!delCustomerId) {
      setDelCustomerOpenRows([]);
      return;
    }
    let alive = true;
    void listCustodyRows({ customerId: delCustomerId, status: 'OPEN' })
      .then((list) => {
        if (alive) setDelCustomerOpenRows(list);
      })
      .catch(() => {
        if (alive) setDelCustomerOpenRows([]);
      });
    return () => {
      alive = false;
    };
  }, [delCustomerId]);

  useEffect(() => {
    void listCustomers({ status: 'active', pageSize: 500 })
      .then((r) => setCustomers(r.data ?? []))
      .catch(() => setCustomers([]));
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [perfData, custodyData] = await Promise.all([
        fetchCartelaPerformance().catch(() => null),
        filterCustomerId
          ? getCustomerCartelaStatement(filterCustomerId, {
              from: fromDate || undefined,
              to: toDate || undefined,
              status: statusFilter,
            }).then((r) => r.rows)
          : listCustodyRows({
              search: search || undefined,
              from: fromDate || undefined,
              to: toDate || undefined,
              status: statusFilter,
            }),
      ]);
      if (perfData) setPerf(perfData);
      setRows(custodyData);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحميل سجل عهد الكارتيلات' });
    } finally {
      setLoading(false);
    }
  }, [filterCustomerId, search, fromDate, toDate, statusFilter, showToast]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useLiveRefresh(['inventory'], () => void loadData());

  const displayedRows = useMemo(
    () => (onlyNoDue ? rows.filter((r) => r.dueUndefined && r.status !== 'RETURNED') : rows),
    [rows, onlyNoDue],
  );

  // تجميع حسب العميل ← السند CV ← نسخ KC
  const groupedByCustomer = useMemo(() => {
    const map = new Map<
      string,
      {
        customerId: string;
        customerName: string;
        openCount: number;
        lateCount: number;
        vouchers: Map<string, { voucherId: string; voucherNo: string; deliveredOn: string; lines: CustodyRow[] }>;
      }
    >();
    for (const r of displayedRows) {
      let cEntry = map.get(r.customerId);
      if (!cEntry) {
        cEntry = {
          customerId: r.customerId,
          customerName: r.customerName,
          openCount: 0,
          lateCount: 0,
          vouchers: new Map(),
        };
        map.set(r.customerId, cEntry);
      }
      if (r.status !== 'RETURNED') cEntry.openCount += 1;
      if (r.status === 'LATE') cEntry.lateCount += 1;
      let vEntry = cEntry.vouchers.get(r.voucherId);
      if (!vEntry) {
        vEntry = {
          voucherId: r.voucherId,
          voucherNo: r.voucherNo,
          deliveredOn: r.deliveredOn,
          lines: [],
        };
        cEntry.vouchers.set(r.voucherId, vEntry);
      }
      vEntry.lines.push(r);
    }
    return [...map.values()];
  }, [displayedRows]);

  const formatRowIdentity = (r: { artCode?: string; materialName?: string; designNo?: string; serialNo?: string; cartelaTitle?: string }) => {
    const primary = r.materialName?.trim() || r.artCode?.trim() || '';
    const design = r.designNo?.trim() || '';
    const parts: string[] = [];
    if (primary) parts.push(primary);
    if (design && design.toLowerCase() !== primary.toLowerCase()) parts.push(design);
    const head = parts.length > 0 ? parts.join(' · ') : r.cartelaTitle?.trim() || '';
    const serial = r.serialNo ? `#${r.serialNo}` : '';
    return [head, serial].filter(Boolean).join(' · ') || '—';
  };

  // طباعة كشف عهد الكارتيلات (بهوية ART CODE · DESIGN NO · #SERIAL بدون الاسم المختصر)
  const handlePrintStatement = () => {
    const cust = customers.find((c) => c.id === filterCustomerId);
    const body = displayedRows
      .map(
        (r) =>
          `<tr>
            <td dir="ltr">${esc(r.barcode)}</td>
            <td dir="ltr">${esc(formatRowIdentity(r))}</td>
            <td>${esc(r.colorName || r.colorCode || '—')}</td>
            <td>${esc(r.customerName)}</td>
            <td dir="ltr">${esc(r.voucherNo)}</td>
            <td>${esc(r.deliveredOn)}</td>
            <td>${esc(r.dueDate ?? 'بلا موعد')}</td>
            <td>${esc(r.returnedOn ?? '—')}</td>
            <td>${r.daysHeld}</td>
            <td>${esc(r.status === 'LATE' ? `متأخرة (${r.daysLate} يوم)` : STATUS_META[r.status].label)}</td>
          </tr>`,
      )
      .join('');
    const html = `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;padding:20px">
      <h2>كشف عهد الكارتيلات (KC)${cust ? ` — ${esc(cust.name)}` : ''}</h2>
      <p style="font-size:12px;color:#475569">نسخ عهدة مرجعية للعرض فقط — ليست سلعة مباعة ولا تخصم من مخزون الأتواب.</p>
      <table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;width:100%;font-size:12px">
        <thead><tr style="background:#F8F8FA">
          <th>باركود KC</th><th>الكارتيلة (ART · DESIGN · #SERIAL)</th><th>اللون</th><th>العميل</th><th>السند</th><th>التسليم</th><th>موعد الإرجاع</th><th>الإرجاع</th><th>الأيام</th><th>الحالة</th>
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
    openDocumentPrintWindow(html, 'كشف عهد الكارتيلات');
  };

  // التسليم السريع بالمسح
  const handleAddDeliveryScan = async () => {
    const code = delScan.trim();
    if (!code) return;
    setDelScanning(true);
    setDelScanWarning(null);
    try {
      const copy = await scanCartelaCopy(code);
      if (copy.originalSerial) {
        showToast({ type: 'success', message: `${copy.originalSerial} مستبدلة · المعتمدة #${copy.serialNo}` });
      }
      if (copy.poolMode) {
        const idx = delLines.findIndex((l) => l.copy.poolMode && poolKey(l.copy) === poolKey(copy));
        const available = copy.stock?.available ?? 0;
        const current = idx >= 0 ? delLines[idx].qty : 0;
        if (current + 1 > available) {
          const msg = `لا توجد نسخ متاحة كافية (المتاح: ${available})`;
          setDelScanWarning(msg);
          showToast({ type: 'error', message: msg });
        } else if (idx >= 0) {
          setDelLines((p) => p.map((l, i) => (i === idx ? { ...l, qty: l.qty + 1 } : l)));
        } else {
          setDelLines((p) => [...p, { copy, qty: 1, days: '', dueDate: '' }]);
        }
      } else if (delLines.some((l) => l.copy.barcode.toUpperCase() === copy.barcode.toUpperCase())) {
        const msg = `النسخة ${copy.barcode} مضافة بالفعل في السند الحالي`;
        setDelScanWarning(msg);
        showToast({ type: 'warning', message: msg });
      } else if (copy.heldBy) {
        const msg = `النسخة ${copy.barcode} مسلّمة حالياً للعميل ${copy.heldBy.customerName} (${copy.heldBy.voucherNo}) — لا يمكن تسليمها مرة أخرى قبل إرجاعها`;
        setDelScanWarning(msg);
        showToast({ type: 'error', message: msg });
      } else {
        setDelLines((p) => [...p, { copy, qty: 1, days: '', dueDate: '' }]);
      }
      setDelScan('');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'لم يُعثر على النسخة أو الكارتيلة';
      setDelScanWarning(msg);
      showToast({ type: 'error', message: msg });
    } finally {
      setDelScanning(false);
      deliverScanRef.current?.focus();
    }
  };

  const buildVoucherHtml = (res: DeliveryResult, copies: DeliveryLine[]) => {
    const title = `سند تسليم كارتيلات ${res.voucherNo}`;
    const html = renderCartelaDeliveryVoucherHtml(
      {
        voucherNo: res.voucherNo,
        customerName: res.customerName,
        deliveryDate: res.deliveryDate,
        notes: delNotes || null,
        logoSrc: BRAND.logoInline,
        brandName: BRAND.name,
        rows: copies.map((l) => ({
          barcode: l.copy.barcode,
          cartelaTitle: l.copy.artCode || `#${l.copy.serialNo}`,
          artCode: [l.copy.designNo, l.copy.serialNo ? `#${l.copy.serialNo}` : ''].filter(Boolean).join(' · '),
          colorName: l.copy.colorName || l.copy.colorCode || null,
          qty: l.qty,
          dueDate: l.dueDate || null,
        })),
      },
      {
        title: 'سند تسليم كارتيلات (عهدة مرجعية)',
        customer: 'العميل',
        deliveryDate: 'تاريخ التسليم',
        barcode: 'الباركود',
        cartela: 'اسم الخامة (ART CODE)',
        code: 'الدسان والسيريال',
        color: 'اللون',
        qty: 'العدد',
        dueDate: 'موعد الإرجاع',
        dueUndefined: 'غير محدد',
        notes: 'ملاحظات',
        receiverSignature: 'توقيع المستلم',
        total: 'إجمالي النسخ',
      },
    );
    return { html, title, no: res.voucherNo };
  };

  const handleConfirmDelivery = async () => {
    if (!delCustomerId || delLines.length === 0) return;
    setDelSaving(true);
    try {
      const snapshot = [...delLines];
      const res = await createDeliveryVoucher({
        customerId: delCustomerId,
        deliveryDate: delDate,
        notes: delNotes || null,
        lines: delLines.map((l) => ({
          barcode: l.copy.barcode,
          quantity: l.qty,
          dueDate: l.dueDate || null,
        })),
      });
      setVoucherPreview(buildVoucherHtml(res, snapshot));
      showToast({ type: 'success', message: `تم اعتماد سند التسليم ${res.voucherNo}` });
      setDelLines([]);
      setDelNotes('');
      await loadData();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر حفظ سند التسليم' });
    } finally {
      setDelSaving(false);
    }
  };

  // الإرجاع السريع بالمسح — تحقق مبكر من صاحب العهدة قبل إضافة السطر (مع بقاء تحقق الخادم عند الاعتماد)
  const handleAddReturnScan = async () => {
    const code = retScan.trim();
    if (!code) return;
    setRetScanWarning(null);
    if (/^KC\d+$/i.test(code) && retList.some((x) => x.toUpperCase() === code.toUpperCase())) {
      const msg = `باركود النسخة ${code} مضاف بالفعل في قائمة الإرجاع`;
      setRetScanWarning(msg);
      showToast({ type: 'warning', message: msg });
      setRetScan('');
      return;
    }
    setRetScanning(true);
    try {
      const copy = await scanCartelaCopy(code);
      if (!copy.poolMode && !copy.heldBy) {
        const msg = `تحذير مبكر: النسخة ${copy.barcode} غير بعهدة أي عميل حالياً (أُرجعت مسبقاً أو لم تُسلَّم بعد)`;
        setRetScanWarning(msg);
        showToast({ type: 'error', message: msg });
        return;
      }
      if (copy.heldBy && retCustomerId && copy.heldBy.customerId !== retCustomerId) {
        const msg = `تحذير مبكر: النسخة ${copy.barcode} مسجّلة بعهدة عميل آخر (${copy.heldBy.customerName} · ${copy.heldBy.voucherNo}) — تأكد من اختيار العميل الصحيح قبل إضافة السطر`;
        setRetScanWarning(msg);
        showToast({ type: 'error', message: msg });
        return;
      }
      if (copy.heldBy && !retCustomerId) {
        const msg = `ملاحظة: النسخة ${copy.barcode} بعهدة ${copy.heldBy.customerName} (${copy.heldBy.voucherNo}) — اختر العميل قبل اعتماد الإرجاع`;
        setRetScanWarning(msg);
        showToast({ type: 'warning', message: msg });
      }
      setRetList((p) => [...p, copy.barcode || code]);
      setRetScan('');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'لم يُعثر على نسخة مطابقة لهذا الباركود';
      setRetScanWarning(msg);
      showToast({ type: 'error', message: msg });
    } finally {
      setRetScanning(false);
      returnScanRef.current?.focus();
    }
  };

  const handleConfirmReturn = async () => {
    if (!retCustomerId || retList.length === 0) return;
    setRetSaving(true);
    try {
      const res = await returnCartelaCopies({
        customerId: retCustomerId,
        barcodes: retList,
        returnedOn: retDate,
      });
      showToast({ type: 'success', message: `تم إرجاع ${res.returned.length} نسخة كارتيلة بنجاح` });
      setRetList([]);
      setRetScanWarning(null);
      await loadData();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تنفيذ الإرجاع' });
    } finally {
      setRetSaving(false);
    }
  };

  const handleQuickSingleReturn = async (row: CustodyRow) => {
    try {
      const res = await returnCartelaCopies({
        customerId: row.customerId,
        barcodes: [row.barcode],
        returnedOn: todayYmd(),
      });
      showToast({ type: 'success', message: `تم إرجاع النسخة ${res.returned[0]?.barcode ?? row.barcode}` });
      await loadData();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر إرجاع النسخة' });
    }
  };

  const handleSaveExtend = async () => {
    if (!extendRow || !extendDate) return;
    setExtendBusy(true);
    try {
      await extendCartelaDue({ lineId: extendRow.lineId, newDueDate: extendDate });
      showToast({ type: 'success', message: 'تم تمديد موعد الإرجاع' });
      setExtendRow(null);
      setExtendDate('');
      await loadData();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تمديد الموعد' });
    } finally {
      setExtendBusy(false);
    }
  };

  const kpis = perf?.custodyKpis ?? {
    availableCopies: 0,
    heldCopies: rows.filter((r) => r.status !== 'RETURNED').length,
    lateCopies: rows.filter((r) => r.status === 'LATE').length,
    noDueCopies: rows.filter((r) => r.status !== 'RETURNED' && r.dueUndefined).length,
  };

  const selectedDeliveryCustomer = customers.find((c) => c.id === delCustomerId);
  const selectedReturnCustomer = customers.find((c) => c.id === retCustomerId);
  const totalDeliveryQty = delLines.reduce((s, l) => s + l.qty, 0);

  return (
    <div className="space-y-4" dir="rtl" data-testid="cartela-custody-hub-tab">
      {/* بطاقات ملخص النسخ المادية الأربع */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-2xl border border-[#E5E3EB] bg-white p-3.5 shadow-xs" data-testid="custody-kpi-available">
          <div className="text-xs font-bold text-slate-500">نسخ متاحة بالمكتبة</div>
          <div className="mt-1 text-2xl font-black text-emerald-700">{kpis.availableCopies}</div>
          <div className="text-[11px] text-slate-400">ضمن الكارتيلات المتتبَّعة عددياً</div>
        </div>
        <div className="rounded-2xl border border-[#E5E3EB] bg-white p-3.5 shadow-xs" data-testid="custody-kpi-held">
          <div className="text-xs font-bold text-slate-500">نسخ مسلّمة للعملاء (KC)</div>
          <div className="mt-1 text-2xl font-black text-[#54349A]">{kpis.heldCopies}</div>
          <div className="text-[11px] text-slate-400">عهدة خارجية نشطة حالياً</div>
        </div>
        <div className="rounded-2xl border border-rose-200 bg-rose-50/40 p-3.5 shadow-xs" data-testid="custody-kpi-late">
          <div className="text-xs font-bold text-rose-800">نسخ متأخرة عن الموعد</div>
          <div className="mt-1 text-2xl font-black text-rose-700">{kpis.lateCopies}</div>
          <div className="text-[11px] text-rose-700/80">تجاوزت تاريخ الاستحقاق</div>
        </div>
        <div className="rounded-2xl border border-amber-200 bg-amber-50/40 p-3.5 shadow-xs" data-testid="custody-kpi-nodue">
          <div className="text-xs font-bold text-amber-800">مسلّمة بلا موعد إرجاع</div>
          <div className="mt-1 text-2xl font-black text-amber-800">{kpis.noDueCopies}</div>
          <div className="text-[11px] text-amber-700/80">تحتاج تحديد موعد متابعة</div>
        </div>
      </div>

      {/* تنبيه إداري داخلي (بدون إرسال رسائل خارجية تلقائية إطلاقاً) */}
      {(kpis.lateCopies > 0 || kpis.noDueCopies > 0) && (
        <div
          data-testid="custody-manager-alert-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs"
        >
          <div className="flex items-center gap-2 font-bold text-amber-950">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" />
            <span>
              تنبيه إداري داخلي: توجد <b>{kpis.lateCopies}</b> نسخة كارتيلة متأخرة و{' '}
              <b>{kpis.noDueCopies}</b> نسخة مسلّمة بلا موعد إرجاع (تنبُّه رقابي داخل النظام فقط دون إرسال خارجي تلقائي).
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {kpis.lateCopies > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSubMode('registry');
                  setStatusFilter('LATE');
                  setOnlyNoDue(false);
                }}
                className="rounded-lg bg-rose-600 px-2.5 py-1 font-black text-white hover:bg-rose-700"
              >
                عرض المتأخرة
              </button>
            )}
            {kpis.noDueCopies > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSubMode('registry');
                  setStatusFilter('OPEN');
                  setOnlyNoDue(true);
                }}
                className="rounded-lg border border-amber-400 bg-white px-2.5 py-1 font-black text-amber-900 hover:bg-amber-100"
              >
                عرض بلا موعد
              </button>
            )}
          </div>
        </div>
      )}

      {/* شريط أوضاع التسليم والعهد */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#E5E3EB] bg-white p-2">
        <div className="flex flex-wrap gap-1">
          <button
            type="button"
            data-testid="custody-mode-registry"
            onClick={() => setSubMode('registry')}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-black transition ${
              subMode === 'registry' ? 'bg-[#54349A] text-white' : 'text-slate-600 hover:bg-[#F8F8FA]'
            }`}
          >
            <ClipboardList className="h-3.5 w-3.5" /> سجل العهد المجمّع (عميل ← سند CV)
          </button>
          {canManage && (
            <>
              <button
                type="button"
                data-testid="custody-mode-deliver"
                onClick={() => setSubMode('deliver')}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-black transition ${
                  subMode === 'deliver' ? 'bg-[#54349A] text-white' : 'text-slate-600 hover:bg-[#F8F8FA]'
                }`}
              >
                <Send className="h-3.5 w-3.5" /> تسليم سريع بالمسح (سند CV)
              </button>
              <button
                type="button"
                data-testid="custody-mode-return"
                onClick={() => setSubMode('return')}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-black transition ${
                  subMode === 'return' ? 'bg-[#54349A] text-white' : 'text-slate-600 hover:bg-[#F8F8FA]'
                }`}
              >
                <Undo2 className="h-3.5 w-3.5" /> إرجاع سريع بالمسح
              </button>
            </>
          )}
        </div>

        {subMode === 'registry' && (
          <div className="flex items-center gap-2">
            <div className="flex rounded-xl bg-[#F8F8FA] p-1 text-xs">
              <button
                type="button"
                onClick={() => setViewLayout('grouped')}
                className={`rounded-lg px-2.5 py-1 font-bold ${
                  viewLayout === 'grouped' ? 'bg-white text-[#242333] shadow-xs' : 'text-slate-500'
                }`}
              >
                مجمّع بالعميل والسند
              </button>
              <button
                type="button"
                onClick={() => setViewLayout('flat')}
                className={`rounded-lg px-2.5 py-1 font-bold ${
                  viewLayout === 'flat' ? 'bg-white text-[#242333] shadow-xs' : 'text-slate-500'
                }`}
              >
                جدول تفصيلي
              </button>
            </div>
            <button
              type="button"
              onClick={handlePrintStatement}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs font-bold text-[#242333] hover:border-[#54349A]"
            >
              <Printer className="h-3.5 w-3.5 text-[#54349A]" /> طباعة الكشف
            </button>
          </div>
        )}
      </div>

      {/* 1) وضع التسليم السريع بالمسح */}
      {subMode === 'deliver' && (
        <div className="space-y-4 rounded-2xl border border-[#E5E3EB] bg-white p-4 shadow-xs" data-testid="custody-fast-deliver-panel">
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs font-black text-[#242333]">العميل المستلم *</label>
              <SmartPartySearch
                options={customers}
                selectedId={delCustomerId}
                onSelect={setDelCustomerId}
                placeholder="اختر العميل لتسليمه نسخ الكارتيلات..."
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-black text-[#242333]">تاريخ التسليم</label>
              <DateInput
                value={delDate}
                onChange={(e) => setDelDate(e.target.value)}
                className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-xs font-bold"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-black text-[#242333]">ملاحظات السند</label>
              <input
                type="text"
                value={delNotes}
                onChange={(e) => setDelNotes(e.target.value)}
                placeholder="مندوب / معرض / ملاحظة..."
                className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-xs font-bold"
              />
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleAddDeliveryScan();
            }}
            className="flex flex-col gap-2 sm:flex-row"
          >
            <input
              ref={deliverScanRef}
              type="text"
              dir="ltr"
              value={delScan}
              onChange={(e) => setDelScan(e.target.value)}
              placeholder="امسح باركود النسخة المادية (KC000001) أو سيريال الكارتيلة (0014)..."
              data-testid="custody-deliver-scan-input"
              className="flex-1 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3.5 py-2.5 text-left font-mono text-sm font-bold focus:border-[#54349A] focus:bg-white focus:outline-none"
            />
            <button
              type="submit"
              disabled={delScanning || !delScan.trim()}
              data-testid="custody-deliver-add-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#54349A] bg-white px-4 py-2.5 text-xs font-black text-[#54349A] hover:bg-[#54349A]/5 disabled:opacity-50"
            >
              {delScanning ? <Loader2 className="h-4 w-4 animate-spin" /> : <Barcode className="h-4 w-4" />}
              إضافة للسند
            </button>
          </form>

          {delScanWarning && (
            <div
              role="alert"
              data-testid="custody-early-scan-warning"
              className="flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-bold text-rose-800"
            >
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
                {delScanWarning}
              </span>
              <button
                type="button"
                onClick={() => setDelScanWarning(null)}
                className="rounded px-2 py-0.5 text-[11px] font-black text-rose-700 hover:bg-rose-100"
              >
                إغلاق
              </button>
            </div>
          )}

          {delCustomerId && delCustomerOpenRows.length > 0 && (() => {
            const lateOpen = delCustomerOpenRows.filter((r) => r.status === 'LATE');
            const dupCartelaIds = new Set(delLines.map((l) => l.copy.cartelaId));
            const matchingOpen = delCustomerOpenRows.filter((r) => r.cartelaId && dupCartelaIds.has(r.cartelaId));
            return (
              <div
                data-testid="custody-early-customer-warning"
                className="space-y-1 rounded-xl border border-amber-200 bg-amber-50/90 px-3.5 py-2.5 text-xs text-amber-950"
              >
                <div className="flex items-center gap-1.5 font-black">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                  تحذير مبكر قبل الحفظ: للعميل حالياً {delCustomerOpenRows.length} نسخة كارتيلة بعهدته
                  {lateOpen.length > 0 ? (
                    <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[11px] text-rose-700">
                      منها {lateOpen.length} متأخرة عن الموعد
                    </span>
                  ) : null}
                </div>
                {matchingOpen.length > 0 && (
                  <div className="font-bold text-amber-900">
                    لدى هذا العميل بالفعل نسخ مفتوحة من نفس الكارتيلة في السند:{' '}
                    {matchingOpen
                      .map((m) => `${m.barcode} (#${m.serialNo || '—'} · ${m.voucherNo})`)
                      .join('، ')}
                  </div>
                )}
              </div>
            );
          })()}

          {delLines.length > 0 && (
            <div className="space-y-3">
              <div className="overflow-x-auto rounded-xl border border-[#E5E3EB]">
                <table className="w-full min-w-[560px] text-right text-xs">
                  <thead className="border-b border-[#E5E3EB] bg-[#F8F8FA] font-black text-slate-600">
                    <tr>
                      <th className="px-3 py-2">باركود KC / السيريال</th>
                      <th className="px-3 py-2">الكارتيلة (ART · DESIGN · #SERIAL)</th>
                      <th className="px-3 py-2">اللون</th>
                      <th className="px-3 py-2">العدد</th>
                      <th className="px-3 py-2">أيام الإعارة</th>
                      <th className="px-3 py-2">موعد الإرجاع</th>
                      <th className="px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {delLines.map((line, idx) => (
                      <tr key={`${line.copy.barcode}-${idx}`}>
                        <td dir="ltr" className="px-3 py-2 text-right font-mono font-black text-[#54349A]">
                          {line.copy.barcode}
                        </td>
                        <td dir="ltr" className="px-3 py-2 text-right font-bold text-[#242333]">
                          {formatRowIdentity(line.copy)}
                        </td>
                        <td className="px-3 py-2">{line.copy.colorName || line.copy.colorCode || '—'}</td>
                        <td className="px-3 py-2">
                          {line.copy.poolMode ? (
                            <input
                              type="number"
                              min={1}
                              max={line.copy.stock?.available ?? 99}
                              value={line.qty}
                              onChange={(e) => {
                                const max = line.copy.stock?.available ?? 99;
                                const n = Math.min(Math.max(1, Math.floor(Number(e.target.value) || 1)), max);
                                setDelLines((p) => p.map((l, i) => (i === idx ? { ...l, qty: n } : l)));
                              }}
                              className="w-16 rounded-lg border border-[#E5E3EB] px-2 py-1 font-mono font-bold"
                            />
                          ) : (
                            <span className="font-mono font-bold">1</span>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          <input
                            type="number"
                            min={1}
                            placeholder="أيام"
                            value={line.days}
                            onChange={(e) => {
                              const v = e.target.value;
                              setDelLines((p) =>
                                p.map((l, i) =>
                                  i === idx
                                    ? { ...l, days: v, dueDate: Number(v) > 0 ? addDays(delDate, Number(v)) : '' }
                                    : l,
                                ),
                              );
                            }}
                            className="w-16 rounded-lg border border-[#E5E3EB] px-2 py-1 font-mono"
                          />
                        </td>
                        <td className="px-3 py-2">
                          <DateInput
                            value={line.dueDate}
                            onChange={(e) =>
                              setDelLines((p) =>
                                p.map((l, i) => (i === idx ? { ...l, dueDate: e.target.value, days: '' } : l)),
                              )
                            }
                            className="w-36 rounded-lg border border-[#E5E3EB] px-2 py-1 text-xs"
                          />
                        </td>
                        <td className="px-3 py-2">
                          <button
                            type="button"
                            aria-label="حذف سطر"
                            onClick={() => setDelLines((p) => p.filter((_, i) => i !== idx))}
                            className="rounded-lg p-1 text-slate-400 hover:text-rose-600"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* شريط تأكيد العميل والعدد قبل الاعتماد */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#54349A]/25 bg-[#F8F8FA] px-4 py-3">
                <div className="text-xs font-bold text-[#242333]">
                  تأكيد التسليم: العميل{' '}
                  <b className="text-[#54349A]">{selectedDeliveryCustomer?.name || '— اختر العميل أولاً —'}</b> · إجمالي النسخ:{' '}
                  <b>{totalDeliveryQty}</b> نسخة (عهدة كارتيلة فقط — لا تخصم من مخزون القماش)
                </div>
                <button
                  type="button"
                  disabled={delSaving || !delCustomerId || delLines.length === 0}
                  onClick={() => void handleConfirmDelivery()}
                  data-testid="custody-deliver-confirm-btn"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#54349A] px-5 py-2 text-xs font-black text-white hover:bg-[#462a82] disabled:opacity-50"
                >
                  {delSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  اعتماد سند التسليم (CV)
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 2) وضع الإرجاع السريع بالمسح */}
      {subMode === 'return' && (
        <div className="space-y-4 rounded-2xl border border-[#E5E3EB] bg-white p-4 shadow-xs" data-testid="custody-fast-return-panel">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-black text-[#242333]">العميل المُعيد للنسخ *</label>
              <SmartPartySearch
                options={customers}
                selectedId={retCustomerId}
                onSelect={(id) => {
                  setRetCustomerId(id);
                  setRetScanWarning(null);
                }}
                placeholder="اختر العميل لتسجيل إرجاع النسخ..."
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-black text-[#242333]">تاريخ الإرجاع</label>
              <DateInput
                value={retDate}
                onChange={(e) => setRetDate(e.target.value)}
                className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-xs font-bold"
              />
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleAddReturnScan();
            }}
            className="flex flex-col gap-2 sm:flex-row"
          >
            <input
              ref={returnScanRef}
              type="text"
              dir="ltr"
              value={retScan}
              onChange={(e) => setRetScan(e.target.value)}
              placeholder="امسح باركود النسخة المُعادة (KC000001) أو سيريال الكارتيلة..."
              data-testid="custody-return-scan-input"
              className="flex-1 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3.5 py-2.5 text-left font-mono text-sm font-bold focus:border-[#54349A] focus:bg-white focus:outline-none"
            />
            <button
              type="submit"
              disabled={retScanning || !retScan.trim()}
              data-testid="custody-return-add-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#54349A] bg-white px-4 py-2.5 text-xs font-black text-[#54349A] hover:bg-[#54349A]/5 disabled:opacity-50"
            >
              {retScanning ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              إضافة لقائمة الإرجاع
            </button>
          </form>

          {retScanWarning && (
            <div
              role="alert"
              data-testid="custody-early-return-warning"
              className="flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-bold text-rose-800"
            >
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
                {retScanWarning}
              </span>
              <button
                type="button"
                onClick={() => setRetScanWarning(null)}
                className="rounded px-2 py-0.5 text-[11px] font-black text-rose-700 hover:bg-rose-100"
              >
                إغلاق
              </button>
            </div>
          )}

          {retList.length > 0 && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-1.5">
                {retList.map((bc, idx) => (
                  <span
                    key={`${bc}-${idx}`}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1 font-mono text-xs font-black text-[#242333]"
                  >
                    <span dir="ltr">{bc}</span>
                    <button
                      type="button"
                      onClick={() => setRetList((p) => p.filter((_, i) => i !== idx))}
                      className="text-rose-600"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/50 px-4 py-3">
                <div className="text-xs font-bold text-emerald-950">
                  تأكيد الإرجاع: العميل <b>{selectedReturnCustomer?.name || '— اختر العميل —'}</b> · العدد:{' '}
                  <b>{retList.length}</b> نسخة
                </div>
                <button
                  type="button"
                  disabled={retSaving || !retCustomerId}
                  onClick={() => void handleConfirmReturn()}
                  data-testid="custody-return-confirm-btn"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#54349A] px-5 py-2 text-xs font-black text-white hover:bg-[#462a82] disabled:opacity-50"
                >
                  {retSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
                  تأكيد إرجاع النسخ
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 3) سجل العهد المجمّع بالعميل والسند CV */}
      {subMode === 'registry' && (
        <div className="space-y-3">
          {/* فلاتر السجل */}
          <div className="grid gap-2.5 rounded-2xl border border-[#E5E3EB] bg-white p-3.5 md:grid-cols-12">
            <div className="md:col-span-4">
              <SmartPartySearch
                options={customers}
                selectedId={filterCustomerId}
                onSelect={setFilterCustomerId}
                placeholder="فلترة حسب العميل (الكل)..."
              />
            </div>
            <div className="md:col-span-3">
              <input
                type="text"
                value={search}
                disabled={Boolean(filterCustomerId)}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="بحث: ART CODE / DESIGN / KC / CV..."
                className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-xs font-bold disabled:opacity-50"
              />
            </div>
            <div className="md:col-span-2">
              <select
                value={onlyNoDue ? 'NO_DUE' : statusFilter}
                onChange={(e) => {
                  if (e.target.value === 'NO_DUE') {
                    setStatusFilter('OPEN');
                    setOnlyNoDue(true);
                  } else {
                    setOnlyNoDue(false);
                    setStatusFilter(e.target.value as 'OPEN' | 'ALL' | CustodyStatus);
                  }
                }}
                className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-2 text-xs font-bold"
              >
                <option value="OPEN">العهد المفتوحة حالياً</option>
                <option value="LATE">المتأخرة فقط</option>
                <option value="NO_DUE">بلا موعد إرجاع</option>
                <option value="RETURNED">المُرجعة</option>
                <option value="ALL">كافة الحركات</option>
              </select>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 md:col-span-3 [&>input:not([type=date])]:min-w-[8.5rem] [&>input:not([type=date])]:flex-1">
              <DateInput
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                placeholder="من"
                className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2 py-2 text-xs"
              />
              <DateInput
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                placeholder="إلى"
                className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2 py-2 text-xs"
              />
            </div>
          </div>

          {loading ? (
            <div className="flex items-center justify-center gap-2 rounded-2xl border border-[#E5E3EB] bg-white py-12 text-xs font-bold text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin text-[#54349A]" /> جاري تحميل سجل العهد...
            </div>
          ) : displayedRows.length === 0 ? (
            <div className="rounded-2xl border border-[#E5E3EB] bg-white py-12 text-center text-xs font-bold text-slate-400">
              لا توجد عهد كارتيلات مطابقة للفلاتر المحددة.
            </div>
          ) : viewLayout === 'grouped' ? (
            <div className="space-y-3" data-testid="custody-grouped-customers">
              {groupedByCustomer.map((cust) => {
                const isCollapsed = expandedCustomers.has(cust.customerId); // القيمة في المجموعة تعني مطوي يدوياً؛ مفتوح افتراضياً لسهولة القراءة
                const isOpen = !isCollapsed;
                return (
                  <div
                    key={cust.customerId}
                    className="overflow-hidden rounded-2xl border border-[#E5E3EB] bg-white shadow-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E3EB] bg-[#F8F8FA] px-4 py-3">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedCustomers((prev) => {
                            const next = new Set(prev);
                            if (next.has(cust.customerId)) next.delete(cust.customerId);
                            else next.add(cust.customerId);
                            return next;
                          })
                        }
                        className="flex items-center gap-2 text-right"
                      >
                        {isOpen ? <ChevronUp className="h-4 w-4 text-slate-500" /> : <ChevronDown className="h-4 w-4 text-slate-500" />}
                        <span className="text-sm font-black text-[#242333]">{cust.customerName}</span>
                        <span className="rounded-full bg-[#54349A]/10 px-2.5 py-0.5 text-xs font-black text-[#54349A]">
                          {cust.openCount} بالخارج
                        </span>
                        {cust.lateCount > 0 && (
                          <span className="rounded-full bg-rose-100 px-2.5 py-0.5 text-xs font-black text-rose-700">
                            {cust.lateCount} متأخرة
                          </span>
                        )}
                      </button>

                      {canManage && cust.openCount > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setRetCustomerId(cust.customerId);
                            setSubMode('return');
                          }}
                          className="inline-flex items-center gap-1 rounded-xl border border-[#54349A]/30 bg-white px-3 py-1 text-xs font-bold text-[#54349A] hover:bg-[#54349A]/5"
                        >
                          <Undo2 className="h-3.5 w-3.5" /> إرجاع بالمسح لهذا العميل
                        </button>
                      )}
                    </div>

                    {isOpen && (
                      <div className="divide-y divide-slate-100">
                        {[...cust.vouchers.values()].map((v) => (
                          <div key={v.voucherId} className="p-3.5">
                            <div className="mb-2 flex items-center justify-between text-xs">
                              <div className="flex items-center gap-2">
                                <span dir="ltr" className="rounded-lg bg-slate-900 px-2 py-0.5 font-mono font-black text-white">
                                  {v.voucherNo}
                                </span>
                                <span className="font-bold text-slate-500">
                                  تاريخ السند: {fmtDate(v.deliveredOn)} · ({v.lines.length} سطر)
                                </span>
                              </div>
                            </div>

                            <div className="overflow-x-auto rounded-xl border border-slate-100">
                              <table className="w-full min-w-[540px] text-right text-xs">
                                <thead className="bg-slate-50/80 text-[11px] font-bold text-slate-500">
                                  <tr>
                                    <th className="px-3 py-2">باركود KC</th>
                                    <th className="px-3 py-2">الكارتيلة (ART · DESIGN · #SERIAL)</th>
                                    <th className="px-3 py-2">اللون</th>
                                    <th className="px-3 py-2">موعد الإرجاع</th>
                                    <th className="px-3 py-2">الحالة</th>
                                    <th className="px-3 py-2">إجراءات</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100">
                                  {v.lines.map((line) => (
                                    <tr key={line.lineId}>
                                      <td dir="ltr" className="px-3 py-2 text-right font-mono font-black text-[#54349A]">
                                        <span className="inline-flex items-center gap-1">
                                          <Package className="h-3 w-3" /> {line.barcode}
                                        </span>
                                      </td>
                                      <td className="px-3 py-2">
                                        {line.cartelaId && onOpenCartela ? (
                                          <button
                                            type="button"
                                            dir="ltr"
                                            onClick={() => onOpenCartela(line.cartelaId!)}
                                            className="font-bold text-[#242333] hover:text-[#54349A] hover:underline"
                                          >
                                            {formatRowIdentity(line)}
                                          </button>
                                        ) : (
                                          <span dir="ltr" className="font-bold text-[#242333]">
                                            {formatRowIdentity(line)}
                                          </span>
                                        )}
                                      </td>
                                      <td className="px-3 py-2 text-slate-600">
                                        {line.colorName || line.colorCode || '—'}
                                      </td>
                                      <td className="px-3 py-2 font-bold">
                                        {line.dueDate ? fmtDate(line.dueDate) : <span className="text-amber-700">بلا موعد</span>}
                                      </td>
                                      <td className="px-3 py-2">
                                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-black ${STATUS_META[line.status].cls}`}>
                                          {line.status === 'LATE'
                                            ? `متأخرة (${line.daysLate} يوم)`
                                            : STATUS_META[line.status].label}
                                        </span>
                                      </td>
                                      <td className="px-3 py-2">
                                        {canManage && line.status !== 'RETURNED' && (
                                          <div className="flex items-center gap-1.5">
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setExtendRow(line);
                                                setExtendDate(line.dueDate ?? todayYmd());
                                              }}
                                              className="inline-flex items-center gap-1 rounded-lg border border-[#E5E3EB] px-2 py-1 text-[11px] font-bold text-slate-700 hover:border-[#54349A]"
                                            >
                                              <CalendarClock className="h-3 w-3" /> موعد
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => void handleQuickSingleReturn(line)}
                                              data-testid={`custody-quick-return-${line.barcode}`}
                                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2 py-1 text-[11px] font-black text-emerald-800 hover:bg-emerald-100"
                                            >
                                              <Undo2 className="h-3 w-3" /> إرجاع
                                            </button>
                                          </div>
                                        )}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-2xl border border-[#E5E3EB] bg-white">
              <table className="w-full min-w-[680px] text-right text-xs">
                <thead className="border-b border-[#E5E3EB] bg-[#F8F8FA] font-black text-slate-600">
                  <tr>
                    <th className="px-3 py-2.5">باركود KC</th>
                    <th className="px-3 py-2.5">الكارتيلة (ART · DESIGN · #SERIAL)</th>
                    <th className="px-3 py-2.5">اللون</th>
                    <th className="px-3 py-2.5">العميل</th>
                    <th className="px-3 py-2.5">السند</th>
                    <th className="px-3 py-2.5">التسليم</th>
                    <th className="px-3 py-2.5">موعد الإرجاع</th>
                    <th className="px-3 py-2.5">الحالة</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {displayedRows.map((r) => (
                    <tr key={r.lineId} className="hover:bg-[#F8F8FA]">
                      <td dir="ltr" className="px-3 py-2.5 text-right font-mono font-black text-[#54349A]">{r.barcode}</td>
                      <td dir="ltr" className="px-3 py-2.5 text-right font-bold text-[#242333]">{formatRowIdentity(r)}</td>
                      <td className="px-3 py-2.5">{r.colorName || r.colorCode || '—'}</td>
                      <td className="px-3 py-2.5 font-bold">{r.customerName}</td>
                      <td dir="ltr" className="px-3 py-2.5 text-right font-mono">{r.voucherNo}</td>
                      <td className="px-3 py-2.5">{fmtDate(r.deliveredOn)}</td>
                      <td className="px-3 py-2.5">{r.dueDate ? fmtDate(r.dueDate) : 'بلا موعد'}</td>
                      <td className="px-3 py-2.5">
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-black ${STATUS_META[r.status].cls}`}>
                          {STATUS_META[r.status].label}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* نافذة تمديد موعد الإرجاع */}
      {extendRow && (
        <ClotexModal
          title={`تحديد / تمديد موعد الإرجاع — ${extendRow.barcode}`}
          onClose={() => setExtendRow(null)}
          testId="custody-extend-modal"
          footer={
            <>
              <button
                type="button"
                onClick={() => setExtendRow(null)}
                className="rounded-xl border border-[#E5E3EB] bg-white px-4 py-2 text-xs font-bold text-slate-700"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={extendBusy || !extendDate}
                onClick={() => void handleSaveExtend()}
                className="rounded-xl bg-[#54349A] px-4 py-2 text-xs font-black text-white disabled:opacity-50"
              >
                حفظ الموعد
              </button>
            </>
          }
        >
          <div className="space-y-3 text-xs">
            <div className="font-bold text-[#242333]">
              العميل: {extendRow.customerName} · السند: <span dir="ltr">{extendRow.voucherNo}</span>
            </div>
            <label className="block font-bold text-slate-700">
              موعد الإرجاع الجديد
              <DateInput
                value={extendDate}
                onChange={(e) => setExtendDate(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-xs font-bold"
              />
            </label>
          </div>
        </ClotexModal>
      )}

      {/* معاينة سند التسليم A5 بعد الحفظ */}
      {voucherPreview && (
        <ClotexModal
          title={voucherPreview.title}
          onClose={() => setVoucherPreview(null)}
          maxWidth="max-w-3xl"
          testId="custody-voucher-preview-modal"
          footer={
            <>
              <button
                type="button"
                onClick={() => setVoucherPreview(null)}
                className="rounded-xl border border-[#E5E3EB] bg-white px-4 py-2 text-xs font-bold text-slate-700"
              >
                إغلاق
              </button>
              <button
                type="button"
                onClick={() => openDocumentPrintWindow(voucherPreview.html, voucherPreview.title)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#54349A] px-5 py-2 text-xs font-black text-white"
              >
                <Printer className="h-4 w-4" /> طباعة السند
              </button>
            </>
          }
        >
          <div className="h-[60vh] overflow-hidden rounded-xl border border-[#E5E3EB] bg-white">
            <iframe title={voucherPreview.title} srcDoc={voucherPreview.html} className="h-full w-full border-0" />
          </div>
        </ClotexModal>
      )}
    </div>
  );
};
