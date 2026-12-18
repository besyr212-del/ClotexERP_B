import type { ServiceInvoiceDetail, ServiceInvoiceLineDetail } from './api/partyStatementsApi';

/**
 * منطق واحد لتفاصيل المصنعيات داخل كشف المورد، تستعمله الشاشة والطباعة وPDF وExcel والمشاركة (واتساب/تيليغرام)
 * حتى لا تختلف الأرقام بين المخرجات. الأتواب والأمتار «الفعلية» تُحسب مرة واحدة لكل (استلام، مرجع مصبغة، خامة)
 * عبر كل الفواتير، فلا تتضاعف بتعدد الخدمات على الأتواب نفسها.
 */
export type StatementViewMode = 'current' | 'detail';

export const pricingUnitLabel = (u: string) => (u === 'METER' ? 'م' : u === 'KG' ? 'كغ' : u === 'ROLL' ? 'توب' : '');
const physKey = (l: ServiceInvoiceLineDetail) => `${l.jobNo}|${l.dyePaperNo ?? ''}|${l.fabricId ?? ''}`;
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const distinct = (xs: Array<string | null | undefined>) => Array.from(new Set(xs.map((x) => (x ?? '').trim()).filter(Boolean)));

export type ServiceInvoiceSummaryRow = {
  invoice: ServiceInvoiceDetail;
  /** أتواب/أمتار فعلية تُنسب لهذه الفاتورة (ما لم تُحتسب في فاتورة سابقة). */
  rolls: number; meters: number; kg: number;
  fabrics: string[]; designs: string[]; receipts: string[]; papers: string[];
  singlePrice: number | null;
};

export type ServiceStatementSummary = {
  rows: ServiceInvoiceSummaryRow[];
  invoiceCount: number; rolls: number; meters: number; kg: number;
  subtotal: number; discount: number; tax: number; net: number; currency: string;
};

/** ترتيب الفواتير زمنياً ثم احتساب الأتواب/الأمتار الفعلية مرة واحدة عبر الكشف كله. */
export function summarizeServiceInvoices(invoices: ServiceInvoiceDetail[]): ServiceStatementSummary {
  const sorted = [...invoices].sort((a, b) => (a.supplierInvoiceDate + a.invoiceNo).localeCompare(b.supplierInvoiceDate + b.invoiceNo));
  const seen = new Set<string>();
  const rows: ServiceInvoiceSummaryRow[] = [];
  let rolls = 0, meters = 0, kg = 0, subtotal = 0, discount = 0, tax = 0, net = 0;
  for (const iv of sorted) {
    let rr = 0, mm = 0, kk = 0;
    for (const l of iv.lines) {
      const k = physKey(l);
      if (seen.has(k)) continue;
      seen.add(k); rr += l.physicalRolls; mm += l.physicalMeters; kk += l.physicalKg;
    }
    const prices = distinct(iv.lines.map((l) => String(l.unitPrice)));
    rows.push({
      invoice: iv, rolls: rr, meters: r2(mm), kg: r2(kk),
      fabrics: distinct(iv.lines.map((l) => l.fabricName)), designs: distinct(iv.lines.map((l) => l.designCode || l.internalCode)),
      receipts: distinct(iv.lines.map((l) => l.jobNo)), papers: distinct(iv.lines.map((l) => l.dyePaperNo)),
      singlePrice: prices.length === 1 ? Number(prices[0]) : null,
    });
    rolls += rr; meters += mm; kg += kk; subtotal += iv.subtotal; discount += iv.discountAmount; tax += iv.taxAmount; net += iv.total;
  }
  return { rows, invoiceCount: sorted.length, rolls, meters: r2(meters), kg: r2(kg), subtotal: r2(subtotal), discount: r2(discount), tax: r2(tax), net: r2(net), currency: sorted[0]?.currency ?? '' };
}

export type ServiceDetailGroup = {
  key: string; fabric: string; design: string; colors: string; rolls: number; meters: number;
  services: Array<{ service: string; qty: number; total: number; unit: string; currency: string }>;
};

/** تجميع حسب الخامة/الدسان/اللون ثم الخدمة (العرض التفصيلي). */
export function buildServiceDetailGroups(invoices: ServiceInvoiceDetail[]): ServiceDetailGroup[] {
  const groups = new Map<string, ServiceDetailGroup & { seen: Set<string>; svc: Map<string, ServiceDetailGroup['services'][number]> }>();
  const seenGlobal = new Set<string>();
  for (const iv of [...invoices].sort((a, b) => (a.supplierInvoiceDate + a.invoiceNo).localeCompare(b.supplierInvoiceDate + b.invoiceNo))) {
    for (const l of iv.lines) {
      const key = [l.fabricId ?? '', l.designCode ?? '', l.colors].join('|');
      let g = groups.get(key);
      if (!g) { g = { key, fabric: l.fabricName ?? '—', design: l.designCode || l.internalCode || '', colors: l.colors, rolls: 0, meters: 0, services: [], seen: new Set(), svc: new Map() }; groups.set(key, g); }
      const pk = physKey(l);
      if (!seenGlobal.has(pk)) { seenGlobal.add(pk); g.rolls += l.physicalRolls; g.meters += l.physicalMeters; }
      const sk = `${l.service}|${l.currency ?? ''}|${l.pricingUnit}`;
      const sv = g.svc.get(sk) ?? { service: l.service, qty: 0, total: 0, unit: pricingUnitLabel(l.pricingUnit), currency: l.currency ?? iv.currency };
      sv.qty += l.qty; sv.total += l.total; g.svc.set(sk, sv);
    }
  }
  return Array.from(groups.values()).map(({ seen: _s, svc, ...g }) => ({ ...g, meters: r2(g.meters), services: Array.from(svc.values()) }));
}

/** نص مختصر لواتساب: ملخص المصنعيات (+ التفصيل بالوضع التفصيلي). */
export function serviceSummaryWhatsAppLines(sum: ServiceStatementSummary, mode: StatementViewMode, groups: ServiceDetailGroup[]): string[] {
  if (!sum.invoiceCount) return [];
  const f = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const out = [
    `🧵 المصنعيات: ${sum.invoiceCount} فاتورة`,
    `الأتواب الفعلية: ${sum.rolls.toLocaleString('en-US')} — الأمتار الفعلية: ${sum.meters.toLocaleString('en-US')}`,
    `إجمالي المصنعيات: ${f(sum.subtotal)} ${sum.currency}`,
    ...(sum.discount > 0 ? [`الحسم: ${f(sum.discount)} ${sum.currency}`] : []),
    ...(sum.tax > 0 ? [`الضريبة: ${f(sum.tax)} ${sum.currency}`] : []),
    ...(sum.discount > 0 || sum.tax > 0 ? [`صافي المصنعيات: ${f(sum.net)} ${sum.currency}`] : []),
  ];
  for (const r of sum.rows) out.push(`• ${r.invoice.invoiceNo} (${r.invoice.supplierInvoiceDate}) — مرجع: ${r.invoice.supplierInvoiceNo} — ${f(r.invoice.total)} ${r.invoice.currency}`);
  if (mode === 'detail') {
    out.push('', 'تفصيل حسب الخامة/اللون/الخدمة:');
    for (const g of groups) {
      out.push(`▪ ${g.fabric}${g.design ? ` (${g.design})` : ''}${g.colors ? ` — ${g.colors}` : ''}: ${g.rolls} توب / ${g.meters.toLocaleString('en-US')} م`);
      for (const s of g.services) out.push(`   - ${s.service}: ${s.qty.toLocaleString('en-US')} ${s.unit} = ${f(s.total)} ${s.currency}`);
    }
  }
  return out;
}
