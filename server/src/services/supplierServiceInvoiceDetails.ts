import { getPool } from '../db/pool.js';

export type ServiceInvoiceLineDetail = {
  lineId: string; jobNo: string; dyePaperNo: string | null; receivedAt: string | null;
  fabricId: string | null; fabricName: string | null; designCode: string | null; internalCode: string | null;
  colors: string; colorCodes: string; service: string; pricingUnit: string;
  rolls: number; qty: number; unitPrice: number; total: number; currency: string | null;
  physicalRolls: number; physicalMeters: number; physicalKg: number;
};
export type ServiceInvoiceDetail = {
  invoiceId: string; invoiceNo: string; supplierInvoiceNo: string; supplierInvoiceDate: string; currency: string;
  entryNo: string | null; subtotal: number; discountAmount: number; taxAmount: number; total: number; status: string;
  revisionNo: number;
  /** تسويات بتاريخ بعد نهاية الفترة: لا تُحتسب في إجمالي الفاتورة المعروض لهذه الفترة (قيمتها الموقَّعة). */
  laterAdjustments: number;
  /** قيود التسوية (موجب = زيادة على المورد). */
  adjustments: Array<{ revisionNo: number; entryNo: string | null; entryDate: string | null; amount: number; reason: string }>;
  lines: ServiceInvoiceLineDetail[];
};

const ROLL_SCOPE = `rl.company_id=b.company_id AND rl.job_id=b.job_id AND (b.batch_id IS NULL OR rl.batch_id=b.batch_id) AND (b.fabric_item_id IS NULL OR fr.item_id=b.fabric_item_id)`;
const ROLL_FROM = `external_job_return_lines rl JOIN fabric_rolls fr ON fr.id=rl.result_roll_id AND fr.company_id=rl.company_id`;

/**
 * تفاصيل فواتير الخدمات المصنعية المرحّلة لمورد (للقراءة فقط) لعرضها داخل كشف المورد. الرابط بسطر الكشف:
 * entryNo = رقم قيد EXTERNAL_JOB_FEE الذي معرّف مصدره = معرّف الفاتورة. الأتواب/الأمتار «الفيزيائية» تُحسب لكل بند
 * على حدة ويُجمَّع منها مرة واحدة لكل (خامة، دفعة) في الواجهة، فلا تتضاعف بتعدد الخدمات على الأتواب نفسها.
 */
export async function getSupplierServiceInvoiceDetails(
  companyId: string, supplierId: string, f: { fromDate?: string; toDate?: string },
): Promise<ServiceInvoiceDetail[]> {
  const pool = getPool();
  const params: unknown[] = [companyId, supplierId];
  let cond = '';
  if (f.fromDate) { params.push(f.fromDate); cond += ` AND i.supplier_invoice_date >= $${params.length}`; }
  if (f.toDate) { params.push(f.toDate); cond += ` AND i.supplier_invoice_date <= $${params.length}`; }
  const inv = (await pool.query(
    `SELECT i.id, i.invoice_no, i.supplier_invoice_no, i.supplier_invoice_date::text AS sdate, i.currency_code, i.total::float AS total,
            COALESCE(i.subtotal, i.total)::float AS subtotal, COALESCE(i.discount_amount,0)::float AS discount_amount, COALESCE(i.tax_amount,0)::float AS tax_amount, i.status, COALESCE(i.revision_no,0)::int AS revision_no,
            (SELECT je.entry_no FROM journal_entries je WHERE je.company_id=i.company_id AND je.source_type='EXTERNAL_JOB_FEE' AND je.source_id=i.id ORDER BY je.created_at LIMIT 1) AS entry_no
       FROM external_service_invoices i WHERE i.company_id=$1 AND i.supplier_id=$2 AND i.status='POSTED'${cond} ORDER BY i.supplier_invoice_date, i.invoice_no`, params)).rows;
  if (!inv.length) return [];
  const ids = inv.map((r) => r.id as string);
  const lines = (await pool.query(
    `SELECT b.id, b.invoice_id, j.job_no, b.job_id, b.batch_id, b.fabric_item_id, bt.dye_paper_no, bt.received_at::text AS received_at,
            fi.name AS fabric_name, fi.design_code, fi.internal_code, js.name AS service, b.pricing_unit, b.rolls,
            b.billable_qty::float AS qty, COALESCE(b.unit_price,0)::float AS unit_price, COALESCE(b.total,0)::float AS total, b.currency_code,
            COALESCE((SELECT string_agg(DISTINCT fc.name_ar, '، ') FROM ${ROLL_FROM} LEFT JOIN fabric_colors fc ON fc.id=fr.color_id WHERE ${ROLL_SCOPE}), '') AS colors,
            COALESCE((SELECT string_agg(DISTINCT fc.color_code, '، ') FROM ${ROLL_FROM} LEFT JOIN fabric_colors fc ON fc.id=fr.color_id WHERE ${ROLL_SCOPE}), '') AS color_codes,
            (SELECT count(*)::int FROM ${ROLL_FROM} WHERE ${ROLL_SCOPE}) AS p_rolls,
            (SELECT COALESCE(sum(rl.length_m),0)::float FROM ${ROLL_FROM} WHERE ${ROLL_SCOPE}) AS p_m,
            (SELECT COALESCE(sum(rl.weight_kg),0)::float FROM ${ROLL_FROM} WHERE ${ROLL_SCOPE}) AS p_kg
       FROM external_service_billing_lines b
       JOIN external_jobs j ON j.id=b.job_id AND j.company_id=b.company_id
       JOIN external_job_services js ON js.id=b.job_service_id
       LEFT JOIN external_job_return_batches bt ON bt.id=b.batch_id
       LEFT JOIN fabric_items fi ON fi.id=b.fabric_item_id
      WHERE b.company_id=$1 AND b.invoice_id = ANY($2::uuid[]) AND b.invoice_excluded_at IS NULL ORDER BY j.job_no, fi.name, js.name`, [companyId, ids])).rows;
  // بنود مباشرة/مضافة بالتعديل تظهر كسطور خدمة بلا أتواب فعلية
  const extra = (await pool.query(
    `SELECT d.invoice_id, d.id, p.name AS service, d.pricing_unit, d.quantity::float AS qty, d.unit_price::float AS unit_price, d.total::float AS total FROM external_service_direct_lines d JOIN external_job_preparation_types p ON p.id=d.service_id WHERE d.company_id=$1 AND d.invoice_id = ANY($2::uuid[]) AND d.cancelled_at IS NULL
     UNION ALL
     SELECT e.invoice_id, e.id, p.name, e.pricing_unit, e.quantity::float, e.unit_price::float, e.total::float FROM external_service_invoice_extra_lines e JOIN external_job_preparation_types p ON p.id=e.service_id WHERE e.company_id=$1 AND e.invoice_id = ANY($2::uuid[]) AND e.cancelled_at IS NULL`, [companyId, ids])).rows;
  const revs = (await pool.query(
    `SELECT r.invoice_id, r.revision_no, r.reason, je.entry_no, je.entry_date::text AS entry_date, COALESCE((SELECT sum(jl.credit - jl.debit) FROM journal_lines jl WHERE jl.entry_id=je.id AND jl.party_type='SUPPLIER'),0)::float AS amount
       FROM external_service_invoice_revisions r LEFT JOIN journal_entries je ON je.id=r.entry_id WHERE r.company_id=$1 AND r.invoice_id = ANY($2::uuid[]) ORDER BY r.revision_no`, [companyId, ids])).rows;
  const later = (id: string) => f.toDate ? Math.round(revs.filter((x) => x.invoice_id === id && x.entry_date && x.entry_date > f.toDate!).reduce((n, x) => n + Number(x.amount), 0) * 100) / 100 : 0;
  return inv.map((r) => ({
    invoiceId: r.id, invoiceNo: r.invoice_no, supplierInvoiceNo: r.supplier_invoice_no, supplierInvoiceDate: r.sdate, currency: r.currency_code,
    entryNo: r.entry_no ?? null, revisionNo: r.revision_no,
    laterAdjustments: later(r.id),
    adjustments: revs.filter((x) => x.invoice_id === r.id).map((x) => ({ revisionNo: x.revision_no, entryNo: x.entry_no ?? null, entryDate: x.entry_date ?? null, amount: x.amount, reason: x.reason })), subtotal: Math.round((r.subtotal - later(r.id)) * 100) / 100, discountAmount: r.discount_amount, taxAmount: r.tax_amount, total: Math.round((r.total - later(r.id)) * 100) / 100, status: r.status,
    lines: [...lines.filter((l) => l.invoice_id === r.id).map((l) => ({
      lineId: l.id, jobNo: l.job_no, dyePaperNo: l.dye_paper_no ?? null, receivedAt: l.received_at ?? null,
      fabricId: l.fabric_item_id ?? null, fabricName: l.fabric_name ?? null, designCode: l.design_code ?? null, internalCode: l.internal_code ?? null,
      colors: l.colors, colorCodes: l.color_codes, service: l.service, pricingUnit: l.pricing_unit, rolls: Number(l.rolls) || 0,
      qty: l.qty, unitPrice: l.unit_price, total: l.total, currency: l.currency_code ?? r.currency_code,
      physicalRolls: l.p_rolls, physicalMeters: l.p_m, physicalKg: l.p_kg,
    })), ...extra.filter((x) => x.invoice_id === r.id).map((x) => ({
      lineId: x.id, jobNo: '', dyePaperNo: null, receivedAt: null, fabricId: null, fabricName: null, designCode: null, internalCode: null,
      colors: '', colorCodes: '', service: x.service, pricingUnit: x.pricing_unit, rolls: 0, qty: x.qty, unitPrice: x.unit_price, total: x.total, currency: r.currency_code,
      physicalRolls: 0, physicalMeters: 0, physicalKg: 0,
    }))],
  }));
}
