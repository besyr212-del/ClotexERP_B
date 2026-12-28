/**
 * نموذج تقرير ذمم العملاء/الموردين المشترك بين الشاشة والطباعة وPDF وExcel (N-0225):
 * مصدر واحد للأعمدة والأقسام والإجماليات حتى تتطابق الأرقام بكل المخرجات.
 * الرصيد الدائن لا يُعدّ تعرضاً سالباً، والشيك يُحتسب مرة واحدة (الخادم يضمن ذلك).
 */
import type { CurrencyBalance, PartyBalanceRow, PartyBalancesSummary } from './api/partyBalancesApi';
import arTexts from '../locales/ar/partyBalances.json';

/** نصوص التقرير (نطاق الترجمة partyBalances)؛ بلا تمريرها يخرج التقرير بالعربية. */
export type ReportText = (key: string, vars?: Record<string, string | number>) => string;
export const arabicText: ReportText = (key, vars = {}) =>
  ((arTexts as Record<string, string>)[key] ?? key).replace(/{{(\w+)}}/g, (_, name: string) => String(vars[name] ?? ''));

export type ReportKind = 'customers' | 'suppliers';
export type ReportMode = 'compact' | 'detailed';
export type Side = 'OWES_US' | 'WE_OWE' | 'ZERO';
export interface Entry { r: PartyBalanceRow; c: CurrencyBalance }
export type Tone = 'pending' | 'danger' | 'debit' | 'credit' | '';

export const nf = (n: number): string => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const r2 = (n: number) => Math.round(n * 100) / 100;
/** مدين/دائن بمعنى واحد للعملاء والموردين: OWES_US = مدين، WE_OWE = دائن. */
export const sideWord = (side: Side, t: ReportText = arabicText): string => (side === 'OWES_US' ? t('debit') : side === 'WE_OWE' ? t('credit') : '');
/** اتجاه مبلغ موقّع: الموجب مدين والسالب دائن. */
export const signWord = (n: number, t: ReportText = arabicText): string => (Math.abs(n) < 0.005 ? '' : n > 0 ? t('debit') : t('credit'));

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

export function columnsFor(kind: ReportKind, t: ReportText = arabicText): ColDef[] {
  const all: Array<Omit<ColDef, 'label'>> = [
    { key: 'serial', type: 'serial' },
    { key: 'code', type: 'text', str: (e) => e.r.code ?? '' },
    { key: 'name', type: 'text', str: (e) => e.r.name },
    { key: 'balance', type: 'bal', sum: true, tone: 'debit', val: (e) => e.c.balance },
    { key: 'pending', type: 'num', sum: true, tone: 'pending', customerOnly: true, val: (e) => e.c.pendingCheques },
    { key: 'exposure', type: 'num', sum: true, customerOnly: true, val: (e) => e.c.exposure },
    { key: 'lastPaymentAmount', type: 'num', val: (e) => e.c.lastPaymentAmount },
    { key: 'lastPaymentDate', type: 'date', str: (e) => e.c.lastPaymentDate ?? '' },
    { key: 'totalDebit', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.totalDebit },
    { key: 'totalCredit', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.totalCredit },
    { key: 'endorsed', type: 'num', sum: true, tone: 'pending', detailedOnly: true, customerOnly: true, val: (e) => e.c.endorsedCheques },
    { key: 'overdue', type: 'num', sum: true, tone: 'danger', detailedOnly: true, customerOnly: true, val: (e) => e.c.overdueCheques },
    { key: 'returned', type: 'num', sum: true, tone: 'danger', detailedOnly: true, customerOnly: true, val: (e) => e.c.returnedCheques },
    { key: 'potential', type: 'signed', sum: true, detailedOnly: true, customerOnly: true, val: (e) => e.c.expectedBalance },
    { key: 'age0', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.aging.d0_30 },
    { key: 'age31', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.aging.d31_60 },
    { key: 'age61', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.aging.d61_90 },
    { key: 'age90', type: 'num', sum: true, detailedOnly: true, tone: 'danger', val: (e) => e.c.aging.d90plus },
    { key: 'ageUn', type: 'num', sum: true, detailedOnly: true, val: (e) => e.c.aging.unallocated },
    { key: 'creditLimit', type: 'num', detailedOnly: true, customerOnly: true, val: (e) => e.c.creditLimit ?? 0 },
    { key: 'owner', type: 'text', detailedOnly: true, str: (e) => e.r.profile?.ownerName ?? '' },
    { key: 'collectionDate', type: 'date', detailedOnly: true, str: (e) => e.r.profile?.expectedCollectionDate ?? '' },
    { key: 'notes', type: 'text', detailedOnly: true, str: (e) => e.r.lastNote ?? '' },
  ];
  const byKind = new Set(['code', 'name', 'collectionDate']);
  return all
    .filter((c) => kind === 'customers' || !c.customerOnly)
    .map((c) => ({ ...c, label: t(byKind.has(c.key) ? `col.${c.key}.${kind}` : `col.${c.key}`) }));
}

/** أعمدة العرض: الوضع يحدد الأساس، وإن حفظ المستخدم اختياره يُحترم (يُتجاهل ما لا ينتمي للنوع). */
export function visibleColumns(kind: ReportKind, mode: ReportMode, saved?: string[] | null, t: ReportText = arabicText): ColDef[] {
  const cols = columnsFor(kind, t);
  const pick = saved && saved.length ? saved : cols.filter((c) => mode === 'detailed' || !c.detailedOnly).map((c) => c.key);
  const set = new Set(pick);
  const out = cols.filter((c) => c.key === 'serial' || c.key === 'name' || set.has(c.key));
  return out;
}

export function cellText(col: ColDef, e: Entry, serial: number, t: ReportText = arabicText): string {
  switch (col.type) {
    case 'serial': return String(serial);
    case 'bal': return e.c.side === 'ZERO' ? nf(0) : `${nf(Math.abs(e.c.balance))} ${sideWord(e.c.side, t)}`;
    case 'signed': { const v = col.val!(e); return Math.abs(v) < 0.005 ? nf(0) : `${nf(Math.abs(v))} ${signWord(v, t)}`; }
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
  t: ReportText = arabicText,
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
  const sideKey = (s: Side) => (s === 'ZERO' ? s : `${kind}.${s}`);
  return [...byCcy.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([currency, items]) => {
    const sections = order.map((side) => {
      const list = items.filter((i) => i.c.side === side).sort(cmp);
      return { side, band: t(`band.${sideKey(side)}`), items: list, totals: sectionTotals(cols, list), subtotalLabel: t(`subtotal.${sideKey(side)}`) };
    }).filter((s) => s.items.length > 0);
    const sumAbs = (side: Side) => r2(items.filter((i) => i.c.side === side).reduce((a, i) => a + Math.abs(i.c.balance), 0));
    const debtors = sumAbs('OWES_US'), creditors = sumAbs('WE_OWE');
    return { currency, sections, debtors, creditors, net: r2(debtors - creditors), parties: items.length };
  });
}

export interface Card { key: string; label: string; value: string; tone: Tone | 'neutral' | 'net'; hint?: string }
export function summaryCards(kind: ReportKind, s: PartyBalancesSummary, t: ReportText = arabicText): Card[] {
  // الخادم: debtors = الجهة الرئيسية للنوع (العميل: مدين عليه، المورد: دائن علينا له)، creditors = الجهة المقابلة.
  const isC = kind === 'customers';
  const base: Card[] = [
    { key: 'parties', label: t(`card.${kind}.parties`), value: String(s.parties), tone: 'neutral' },
    { key: 'debtors', label: t(`card.${kind}.debtors`), value: nf(s.debtors), tone: isC ? 'debit' : 'credit' },
    { key: 'creditors', label: t(`card.${kind}.creditors`), value: nf(s.creditors), tone: isC ? 'credit' : 'debit' },
    { key: 'net', label: t(`card.${kind}.net`), value: `${nf(Math.abs(s.net))} ${signWord(isC ? s.net : -s.net, t)}`.trim(), tone: 'net' },
  ];
  if (!isC) return base;
  return [
    ...base,
    { key: 'pending', label: t('card.pending'), value: nf(s.pendingCheques), tone: 'pending' },
    { key: 'endorsed', label: t('card.endorsed'), value: nf(s.endorsedCheques), tone: 'pending', hint: t('hint.endorsed') },
    { key: 'overdue', label: t('card.overdue'), value: nf(s.overdueCheques), tone: 'danger', hint: t('hint.overdue') },
    { key: 'returned', label: t('card.returned'), value: nf(s.returnedCheques), tone: 'danger' },
    { key: 'potential', label: t('card.potential'), value: `${nf(Math.abs(s.potentialNet))} ${signWord(s.potentialNet, t)}`.trim(), tone: 'net', hint: t('hint.potential') },
  ];
}

/** خيارات النطاق؛ نص كل خيار scope.<value>. */
export const CHEQUE_FILTER_OPTIONS: Array<{ value: string; side?: 'debtors' | 'creditors'; cheque?: 'any' | 'inHand' | 'deposited' | 'endorsed' | 'dueToday' | 'overdue' | 'returned' }> = [
  { value: 'all' },
  { value: 'debtors', side: 'debtors' },
  { value: 'creditors', side: 'creditors' },
  { value: 'unc', cheque: 'any' },
  { value: 'inHand', cheque: 'inHand' },
  { value: 'deposited', cheque: 'deposited' },
  { value: 'endorsed', cheque: 'endorsed' },
  { value: 'dueToday', cheque: 'dueToday' },
  { value: 'overdue', cheque: 'overdue' },
  { value: 'returned', cheque: 'returned' },
];

export const SUPPLIER_SCOPE_OPTIONS: Array<{ value: string; side?: 'debtors' | 'creditors' }> = [
  { value: 'all' },
  { value: 'creditors', side: 'creditors' },
  { value: 'debtors', side: 'debtors' },
];

/** مصفوفة Excel: ترويسة + بطاقات + أقسام كل عملة. أرقام حقيقية، والاتجاه (مدين/دائن) بعمود مجاور للرصيد. */
export function buildExcelAoa(
  kind: ReportKind, groups: CurrencyGroup[], cols: ColDef[], summary: PartyBalancesSummary[],
  head: { title: string; company: string; date: string; filters: string; mode: ReportMode },
  t: ReportText = arabicText,
): unknown[][] {
  const aoa: unknown[][] = [[head.title], [t('excel.company', { value: head.company })], [t('excel.date', { value: head.date })], [t('excel.filters', { value: head.filters })], [t('excel.mode', { value: t(head.mode === 'detailed' ? 'settings.detailed' : 'excel.compact') })], []];
  for (const s of summary) {
    aoa.push([t('excel.summary', { currency: s.currency })]);
    for (const c of summaryCards(kind, s, t)) aoa.push([c.label, c.value]);
    aoa.push([]);
  }
  const headers = cols.flatMap((c) => (c.type === 'bal' ? [c.label, t('excel.side')] : c.type === 'signed' ? [c.label, t('excel.potentialSide')] : [c.label]));
  const row = (e: Entry, i: number) => cols.flatMap((c) => {
    if (c.type === 'serial') return [i + 1];
    if (c.type === 'bal') return [r2(Math.abs(e.c.balance)), sideWord(e.c.side, t)];
    if (c.type === 'signed') { const v = c.val!(e); return [r2(Math.abs(v)), signWord(v, t)]; }
    if (c.type === 'num') return [c.key === 'creditLimit' && !e.c.creditLimit ? '' : r2(c.val!(e))];
    return [c.str!(e)];
  });
  for (const g of groups) {
    aoa.push([t('currencyLine', { currency: g.currency })]);
    for (const sec of g.sections) {
      aoa.push([sec.band]); aoa.push(headers);
      sec.items.forEach((e, i) => aoa.push(row(e, i)));
      aoa.push(cols.flatMap((c, i) => {
        const total = sec.totals[c.key];
        if (i === 0) return [sec.subtotalLabel];
        if (c.type === 'bal' || c.type === 'signed') return [total ?? '', ''];
        return [total ?? ''];
      }));
      aoa.push([]);
    }
    aoa.push([t('netFinal'), g.currency, r2(Math.abs(g.net)), signWord(g.net, t)]);
    aoa.push([]);
  }
  return aoa;
}

export const filtersText = (parts: Array<[string, string | undefined | false]>, t: ReportText = arabicText): string =>
  parts.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(' — ') || t('filter.none');
