/**
 * نموذج تقرير ذمم العملاء/الموردين المشترك بين الشاشة والطباعة وPDF وExcel (N-0225):
 * مصدر واحد للأعمدة والأقسام والإجماليات حتى تتطابق الأرقام بكل المخرجات.
 * الرصيد الدائن لا يُعدّ تعرضاً سالباً، والشيك يُحتسب مرة واحدة (الخادم يضمن ذلك).
 */
import type { CurrencyBalance, PartyBalanceRow, PartyBalancesSummary } from './api/partyBalancesApi';

export type ReportKind = 'customers' | 'suppliers';
export type ReportMode = 'compact' | 'detailed';
export type Side = 'OWES_US' | 'WE_OWE' | 'ZERO';
export interface Entry { r: PartyBalanceRow; c: CurrencyBalance }
export type Tone = 'pending' | 'danger' | 'debit' | 'credit' | '';

export const nf = (n: number): string => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const r2 = (n: number) => Math.round(n * 100) / 100;
/** مدين/دائن بمعنى واحد للعملاء والموردين: OWES_US = مدين، WE_OWE = دائن. */
export const sideWord = (side: Side): string => (side === 'OWES_US' ? 'مدين' : side === 'WE_OWE' ? 'دائن' : '');

export interface ColDef {
  key: string;
  label: string;
  /** يظهر بالوضع التفصيلي فقط. */
  detailedOnly?: boolean;
  customerOnly?: boolean;
  type: 'serial' | 'text' | 'num' | 'bal' | 'signed' | 'date';
  tone?: Tone;
  /** يُجمع بصف الإجمالي. */
  sum?: boolean;
  /** القيمة الرقمية (للأعمدة الرقمية). */
  val?: (e: Entry) => number;
  str?: (e: Entry) => string;
}

export function columnsFor(kind: ReportKind): ColDef[] {
  const all: ColDef[] = [
    { key: 'serial', label: 'م', type: 'serial' },
    { key: 'code', label: 'كود العميل', type: 'text', str: (e) => e.r.code ?? '' },
    { key: 'name', label: 'اسم العميل', type: 'text', str: (e) => e.r.name },
    { key: 'balance', label: 'الرصيد الحالي', type: 'bal', sum: true, tone: 'debit', val: (e) => e.c.balance },
    { key: 'pending', label: 'شيكات قيد التحصيل', type: 'num', sum: true, tone: 'pending', customerOnly: true, val: (e) => e.c.pendingCheques },
    { key: 'exposure', label: 'المديونية في حال ارتجاع الشيكات', type: 'num', sum: true, customerOnly: true, val: (e) => e.c.exposure },
    { key: 'lastPaymentAmount', label: 'قيمة آخر دفعة', type: 'num', val: (e) => e.c.lastPaymentAmount },
    { key: 'lastPaymentDate', label: 'تاريخ آخر دفعة', type: 'date', str: (e) => e.c.lastPaymentDate ?? '' },
    { key: 'totalDebit', label: 'إجمالي المدين', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.totalDebit },
    { key: 'totalCredit', label: 'إجمالي الدائن', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.totalCredit },
    { key: 'endorsed', label: 'الشيكات المظهّرة', type: 'num', sum: true, tone: 'pending', detailedOnly: true, customerOnly: true, val: (e) => e.c.endorsedCheques },
    { key: 'overdue', label: 'الشيكات المتأخرة', type: 'num', sum: true, tone: 'danger', detailedOnly: true, customerOnly: true, val: (e) => e.c.overdueCheques },
    { key: 'returned', label: 'الشيكات المرتجعة', type: 'num', sum: true, tone: 'danger', detailedOnly: true, customerOnly: true, val: (e) => e.c.returnedCheques },
    { key: 'potential', label: 'صافي الرصيد المحتمل عند الارتجاع', type: 'signed', sum: true, detailedOnly: true, customerOnly: true, val: (e) => e.c.expectedBalance },
    { key: 'age0', label: 'أعمار الديون 0–30', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.aging.d0_30 },
    { key: 'age31', label: '31–60', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.aging.d31_60 },
    { key: 'age61', label: '61–90', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.aging.d61_90 },
    { key: 'age90', label: 'أكثر من 90', type: 'num', sum: true, detailedOnly: true, tone: 'danger', val: (e) => e.c.aging.d90plus },
    { key: 'ageUn', label: 'غير مخصص', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.aging.unallocated },
    { key: 'creditLimit', label: 'حد الائتمان', type: 'num', detailedOnly: true, customerOnly: true, val: (e) => e.c.creditLimit ?? 0 },
    { key: 'owner', label: 'المسؤول', type: 'text', detailedOnly: true, str: (e) => e.r.profile?.ownerName ?? '' },
    { key: 'collectionDate', label: 'موعد التحصيل', type: 'date', detailedOnly: true, str: (e) => e.r.profile?.expectedCollectionDate ?? '' },
    { key: 'notes', label: 'الملاحظات', type: 'text', detailedOnly: true, str: (e) => e.r.lastNote ?? '' },
  ];
  return all
    .filter((c) => kind === 'customers' || !c.customerOnly)
    .map((c) => (kind === 'suppliers' && c.key === 'code' ? { ...c, label: 'كود المورد' } : kind === 'suppliers' && c.key === 'name' ? { ...c, label: 'اسم المورد' } : kind === 'suppliers' && c.key === 'collectionDate' ? { ...c, label: 'موعد السداد' } : c));
}

/** أعمدة العرض: الوضع يحدد الأساس، وإن حفظ المستخدم اختياره يُحترم (يُتجاهل ما لا ينتمي للنوع). */
export function visibleColumns(kind: ReportKind, mode: ReportMode, saved?: string[] | null): ColDef[] {
  const cols = columnsFor(kind);
  const pick = saved && saved.length ? saved : cols.filter((c) => mode === 'detailed' || !c.detailedOnly).map((c) => c.key);
  const set = new Set(pick);
  const out = cols.filter((c) => c.key === 'serial' || c.key === 'name' || set.has(c.key));
  return out;
}

export function cellText(col: ColDef, e: Entry, serial: number): string {
  switch (col.type) {
    case 'serial': return String(serial);
    case 'bal': return e.c.side === 'ZERO' ? nf(0) : `${nf(Math.abs(e.c.balance))} ${sideWord(e.c.side)}`;
    case 'signed': { const v = col.val!(e); return Math.abs(v) < 0.005 ? nf(0) : `${nf(Math.abs(v))} ${v > 0 ? 'مدين' : 'دائن'}`; }
    case 'num': { const v = col.val!(e); return col.key === 'creditLimit' && !e.c.creditLimit ? '—' : v === 0 && col.key === 'lastPaymentAmount' ? '—' : nf(v); }
    case 'date': return col.str!(e) || '—';
    default: return col.str!(e);
  }
}

export interface Section { side: Side; band: string; items: Entry[]; totals: Record<string, number>; subtotalLabel: string }
export interface CurrencyGroup { currency: string; sections: Section[]; debtors: number; creditors: number; net: number; parties: number }

const sectionTotals = (cols: ColDef[], items: Entry[]): Record<string, number> => {
  const t: Record<string, number> = {};
  for (const c of cols) {
    if (!c.sum || !c.val) continue;
    t[c.key] = r2(items.reduce((a, e) => a + (c.type === 'bal' ? Math.abs(c.val!(e)) : c.val!(e)), 0));
  }
  return t;
};

export function buildGroups(
  kind: ReportKind, rows: PartyBalanceRow[], cols: ColDef[],
  opts: { currency?: string; sort: 'name' | 'balance' | 'lastPayment' | 'lastOperation'; dir: 'asc' | 'desc' },
): CurrencyGroup[] {
  const byCcy = new Map<string, Entry[]>();
  for (const r of rows) {
    if (!r.currencies.length) {
      const ccy = opts.currency || 'USD';
      const zeroEntry: CurrencyBalance = {
        currency: ccy,
        balance: 0,
        side: 'ZERO',
        pendingCheques: 0,
        overdueCheques: 0,
        returnedCheques: 0,
        inHandCheques: 0,
        depositedCheques: 0,
        endorsedCheques: 0,
        dueTodayCheques: 0,
        exposure: 0,
        lastPaymentAmount: 0,
        totalDebit: 0,
        totalCredit: 0,
        expectedBalance: 0,
        aging: { d0_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, unallocated: 0 },
        openInvoices: 0,
        sales12m: 0,
        lastOperationDate: null,
        lastPaymentDate: null,
        creditLimit: r.profile?.creditLimit ?? null,
        limitExceeded: false,
      };
      byCcy.set(ccy, [...(byCcy.get(ccy) ?? []), { r, c: zeroEntry }]);
      continue;
    }
    for (const c of r.currencies) {
      if (opts.currency && c.currency !== opts.currency) continue;
      byCcy.set(c.currency, [...(byCcy.get(c.currency) ?? []), { r, c }]);
    }
  }
  const k = opts.dir === 'asc' ? 1 : -1;
  const cmp = (x: Entry, y: Entry) => opts.sort === 'name' ? x.r.name.localeCompare(y.r.name, 'ar') * k
    : opts.sort === 'lastPayment' ? String(x.c.lastPaymentDate ?? '').localeCompare(String(y.c.lastPaymentDate ?? '')) * k
    : opts.sort === 'lastOperation' ? String(x.c.lastOperationDate ?? '').localeCompare(String(y.c.lastOperationDate ?? '')) * k
    : (Math.abs(x.c.balance) - Math.abs(y.c.balance)) * k;
  const order: Side[] = kind === 'suppliers' ? ['WE_OWE', 'OWES_US', 'ZERO'] : ['OWES_US', 'WE_OWE', 'ZERO'];
  const isC = kind === 'customers';
  const band = (s: Side) => (s === 'OWES_US' ? (isC ? 'العملاء المدينون (عليهم لنا)' : 'الموردون المدينون (عليهم لنا)') : s === 'WE_OWE' ? (isC ? 'العملاء الدائنون (لهم علينا)' : 'الموردون الدائنون (لهم علينا)') : 'رصيد صفري');
  return [...byCcy.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([currency, items]) => {
    const sections = order.map((side) => {
      const list = items.filter((i) => i.c.side === side).sort(cmp);
      return { side, band: band(side), items: list, totals: sectionTotals(cols, list), subtotalLabel: side === 'OWES_US' ? (isC ? 'إجمالي العملاء المدينين (عليهم لنا)' : 'إجمالي الموردين المدينين (عليهم لنا)') : side === 'WE_OWE' ? (isC ? 'إجمالي العملاء الدائنين (لهم علينا)' : 'إجمالي الموردين الدائنين (لهم علينا)') : 'إجمالي الأرصدة الصفرية' };
    }).filter((s) => s.items.length > 0);
    const sumAbs = (side: Side) => r2(items.filter((i) => i.c.side === side).reduce((a, i) => a + Math.abs(i.c.balance), 0));
    const debtors = sumAbs('OWES_US'), creditors = sumAbs('WE_OWE');
    return { currency, sections, debtors, creditors, net: r2(debtors - creditors), parties: items.length };
  });
}

export interface Card { key: string; label: string; value: string; tone: Tone | 'neutral' | 'net'; hint?: string }
export function summaryCards(kind: ReportKind, s: PartyBalancesSummary): Card[] {
  // الخادم: debtors = الجهة الرئيسية للنوع (العميل: مدين عليه، المورد: دائن علينا له)، creditors = الجهة المقابلة.
  const isC = kind === 'customers';
  const netWord = Math.abs(s.net) < 0.005 ? '' : s.net > 0 ? (isC ? 'مدين' : 'دائن') : (isC ? 'دائن' : 'مدين');
  const base: Card[] = [
    { key: 'parties', label: isC ? 'عدد العملاء' : 'عدد الموردين', value: String(s.parties), tone: 'neutral' },
    { key: 'debtors', label: isC ? 'إجمالي المستحق لنا على العملاء' : 'إجمالي المستحق للموردين علينا', value: nf(s.debtors), tone: isC ? 'debit' : 'credit' },
    { key: 'creditors', label: isC ? 'إجمالي المستحق للعملاء علينا' : 'إجمالي المستحق لنا على الموردين', value: nf(s.creditors), tone: isC ? 'credit' : 'debit' },
    { key: 'net', label: isC ? 'صافي أرصدة العملاء' : 'صافي أرصدة الموردين', value: `${nf(Math.abs(s.net))} ${netWord}`.trim(), tone: 'net' },
  ];
  if (kind !== 'customers') return base;
  const pn = Math.abs(s.potentialNet) < 0.005 ? '' : s.potentialNet > 0 ? 'مدين' : 'دائن';
  return [
    ...base,
    { key: 'pending', label: 'إجمالي شيكات قيد التحصيل', value: nf(s.pendingCheques), tone: 'pending' },
    { key: 'endorsed', label: 'إجمالي الشيكات المظهّرة للموردين', value: nf(s.endorsedCheques), tone: 'pending', hint: 'ضمن شيكات قيد التحصيل — لا تُجمع معها' },
    { key: 'overdue', label: 'إجمالي الشيكات المتأخرة', value: nf(s.overdueCheques), tone: 'danger', hint: 'ضمن شيكات قيد التحصيل' },
    { key: 'returned', label: 'إجمالي الشيكات المرتجعة', value: nf(s.returnedCheques), tone: 'danger' },
    { key: 'potential', label: 'صافي الرصيد في حال ارتجاع جميع الشيكات', value: `${nf(Math.abs(s.potentialNet))} ${pn}`.trim(), tone: 'net', hint: 'الصافي + شيكات قيد التحصيل' },
  ];
}

export const CHEQUE_FILTER_OPTIONS: Array<{ value: string; label: string; side?: 'debtors' | 'creditors'; cheque?: 'any' | 'inHand' | 'deposited' | 'endorsed' | 'dueToday' | 'overdue' | 'returned' }> = [
  { value: 'all', label: 'جميع العملاء' },
  { value: 'debtors', label: 'المدينون فقط', side: 'debtors' },
  { value: 'creditors', label: 'الدائنون فقط', side: 'creditors' },
  { value: 'unc', label: 'العملاء الذين لديهم شيكات قيد التحصيل', cheque: 'any' },
  { value: 'inHand', label: 'شيكات بحوزتنا', cheque: 'inHand' },
  { value: 'deposited', label: 'شيكات مودعة بالبنك', cheque: 'deposited' },
  { value: 'endorsed', label: 'شيكات مظهّرة للموردين', cheque: 'endorsed' },
  { value: 'dueToday', label: 'شيكات مستحقة اليوم', cheque: 'dueToday' },
  { value: 'overdue', label: 'شيكات متأخرة', cheque: 'overdue' },
  { value: 'returned', label: 'شيكات مرتجعة', cheque: 'returned' },
];

export const SUPPLIER_SCOPE_OPTIONS: Array<{ value: string; label: string; side?: 'debtors' | 'creditors' }> = [
  { value: 'all', label: 'جميع الموردين' },
  { value: 'creditors', label: 'الدائنون فقط (مستحق لهم)', side: 'creditors' },
  { value: 'debtors', label: 'المدينون فقط (مدفوع زيادة)', side: 'debtors' },
];

/** مصفوفة Excel: ترويسة + بطاقات + أقسام كل عملة. أرقام حقيقية، والاتجاه (مدين/دائن) بعمود مجاور للرصيد. */
export function buildExcelAoa(
  kind: ReportKind, groups: CurrencyGroup[], cols: ColDef[], summary: PartyBalancesSummary[],
  head: { title: string; company: string; date: string; filters: string; mode: ReportMode },
): unknown[][] {
  const aoa: unknown[][] = [[head.title], [`الشركة/الفرع: ${head.company}`], [`التاريخ: ${head.date}`], [`الفلاتر: ${head.filters}`], [`العرض: ${head.mode === 'detailed' ? 'تفصيلي' : 'مختصر'}`], []];
  for (const s of summary) {
    aoa.push([`ملخص ${s.currency}`]);
    for (const c of summaryCards(kind, s)) aoa.push([c.label, c.value]);
    aoa.push([]);
  }
  const headers = cols.flatMap((c) => (c.type === 'bal' ? [c.label, 'الاتجاه'] : c.type === 'signed' ? [c.label, 'اتجاه المحتمل'] : [c.label]));
  const row = (e: Entry, i: number) => cols.flatMap((c) => {
    if (c.type === 'serial') return [i + 1];
    if (c.type === 'bal') return [r2(Math.abs(e.c.balance)), sideWord(e.c.side)];
    if (c.type === 'signed') { const v = c.val!(e); return [r2(Math.abs(v)), Math.abs(v) < 0.005 ? '' : v > 0 ? 'مدين' : 'دائن']; }
    if (c.type === 'num') return [c.key === 'creditLimit' && !e.c.creditLimit ? '' : r2(c.val!(e))];
    return [c.str!(e)];
  });
  for (const g of groups) {
    aoa.push([`العملة: ${g.currency}`]);
    for (const sec of g.sections) {
      aoa.push([sec.band]); aoa.push(headers);
      sec.items.forEach((e, i) => aoa.push(row(e, i)));
      aoa.push(cols.flatMap((c, i) => {
        const t = sec.totals[c.key];
        if (i === 0) return [sec.subtotalLabel];
        if (c.type === 'bal') return [t ?? '', ''];
        if (c.type === 'signed') return [t ?? '', ''];
        return [t ?? ''];
      }));
      aoa.push([]);
    }
    aoa.push(['صافي الرصيد النهائي', g.currency, r2(Math.abs(g.net)), Math.abs(g.net) < 0.005 ? '' : g.net > 0 ? 'مدين' : 'دائن']);
    aoa.push([]);
  }
  return aoa;
}

export const filtersText = (parts: Array<[string, string | undefined | false]>): string =>
  parts.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(' — ') || 'بلا فلاتر';
