import { insertAuditLog } from './auditLogService.js';
import { getAuditTrail } from './auditTrailService.js';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { createPurchaseInvoice, confirmPurchaseInvoice } from './purchaseInvoiceService.js';
import { assertPeriodOpen } from './accountingPeriodLockService.js';
import { todayYmd, assertMovementDateNotFuture } from '../utils/businessDate.js';
import { commercialItemCode, commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { generateBarcode, calcWeight } from '../utils/rollHelpers.js';
import { resolveEntryStage, StageMismatchError } from '../utils/fabricStageResolve.js';
import { resolveCompanyDefaultCurrency } from '../utils/defaultCurrency.js';
import { MOVEMENT_LABELS, REACTIVATE_BLOCKING_MOVEMENTS, scanDynamicFkRefs } from './rollBulkStatusService.js';
import { assertWarehouseAllowed, type WarehouseScope } from './warehouseAccess.js';
import { consumedLengthSql, receivedLengthSql, receivedWeightSql, unitChangedAfterConsumptionSql } from './rollReceivedQuantity.js';

export type IntakeDispatchSlipRow = {
  id: string;
  company_id: string;
  intake_operation_id: string | null;
  external_job_id?: string | null;
  slip_no: string;
  slip_type: 'STOCK' | 'PURCHASE' | 'EXTERNAL' | 'ITEM_CREATION' | 'RETURN';
  warehouse_id: string;
  supplier_id: string | null;
  purchase_invoice_id: string | null;
  created_at: string;
  updated_at: string;
  movement_date?: string;
  warehouse_name?: string;
  supplier_name?: string;
  order_no?: string;
  purchase_invoice_no?: string | null;
  operation_status?: 'DRAFT' | 'COMPLETED' | 'VOID';
  line_count?: number;
  priced_line_count?: number;
};

export type IntakeDispatchSlipLineRow = {
  id: string;
  slip_id: string;
  fabric_roll_id: string;
  unit_price: string | null;
  line_total: string | null;
  price_basis?: 'METER' | 'KG';
  weight_kg?: string | null;
  entry_basis?: 'LENGTH' | 'WEIGHT';
  barcode: string;
  length_m: string;
  item_name: string;
  color_name_ar: string | null;
  color_code?: string | null;
  lot_no?: string | null;
  width_cm?: string | null;
  gsm?: string | null;
  /** الخدمات المنفَّذة على هذا التوب (استلام مصنعية). */
  services?: string | null;
  /** كود الخامة التجاري (بلا المعرّف التقني). */
  item_code?: string | null;
  /** كمية التسعير اليدوية (م أو كغ بحسب أساس التسعير)؛ NULL = الفعلي. */
  billable_qty?: string | null;
  /** الكمية المستلَمة من المورد: لا تنقص بالقص أو البيع بعد الإدخال، وعليها يُحسب السعر. */
  received_length_m?: string | null;
  received_weight_kg?: string | null;
};

/**
 * إرساليات المرتجعات: كل مرتجع مؤكد (أو أُلغي بعد تأكيده) يظهر هنا كإرسالية نوعها RETURN لمتابعته بمكان واحد مع الشراء والمخزون.
 * قراءة فقط من return_invoices (لا جدول ولا ترحيل): المعرّف = معرّف المرتجع، والحالة تتبع حالته (ملغى ← VOID).
 */
const RETURN_SLIP_SELECT = `
  SELECT r.id, r.company_id, r.return_no AS slip_no, r.return_type, r.status AS return_status,
         COALESCE(r.posted_at, r.created_at) AS created_at, r.updated_at,
         r.return_date::text AS movement_date,
         r.customer_id, r.supplier_id, COALESCE(c.name, s.name) AS party_name,
         COALESCE(osi.invoice_no, opi.invoice_no, NULLIF(r.original_invoice_no, ''), '—') AS ref_no,
         (SELECT fr.warehouse_id FROM return_invoice_lines l JOIN fabric_rolls fr ON fr.id = l.fabric_roll_id
           WHERE l.return_invoice_id = r.id ORDER BY l.id LIMIT 1) AS roll_warehouse_id,
         (SELECT w.name FROM return_invoice_lines l JOIN fabric_rolls fr ON fr.id = l.fabric_roll_id JOIN warehouses w ON w.id = fr.warehouse_id
           WHERE l.return_invoice_id = r.id ORDER BY l.id LIMIT 1) AS roll_warehouse_name,
         (SELECT count(*) FROM return_invoice_lines l WHERE l.return_invoice_id = r.id) AS line_count
  FROM return_invoices r
  LEFT JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
  LEFT JOIN suppliers s ON s.id = r.supplier_id AND s.company_id = r.company_id
  LEFT JOIN sales_invoices osi ON osi.id = r.original_sales_invoice_id AND osi.company_id = r.company_id
  LEFT JOIN purchase_invoices opi ON opi.id = r.original_purchase_invoice_id AND opi.company_id = r.company_id
  WHERE r.company_id = $1 AND r.posted_at IS NOT NULL AND r.status IN ('CONFIRMED', 'CANCELLED')`;

function mapReturnSlip(r: Record<string, unknown>): IntakeDispatchSlipRow {
  const lineCount = Number(r.line_count ?? 0);
  const label = r.return_type === 'PURCHASE_RETURN' ? 'مرتجع مشتريات' : 'مرتجع مبيعات';
  return {
    id: String(r.id), company_id: String(r.company_id), intake_operation_id: null,
    slip_no: String(r.slip_no), slip_type: 'RETURN',
    warehouse_id: String(r.roll_warehouse_id ?? ''), supplier_id: (r.supplier_id as string | null) ?? null,
    purchase_invoice_id: null, created_at: new Date(String(r.created_at)).toISOString(), updated_at: new Date(String(r.updated_at)).toISOString(),
    movement_date: String(r.movement_date),
    warehouse_name: String(r.roll_warehouse_name ?? '—'), supplier_name: String(r.party_name ?? '—'),
    order_no: `${label} — ${String(r.ref_no ?? '—')}`,
    operation_status: r.return_status === 'CANCELLED' ? 'VOID' : 'COMPLETED',
    line_count: lineCount, priced_line_count: lineCount,
  };
}

export async function listReturnSlips(pool: Pool, companyId: string): Promise<IntakeDispatchSlipRow[]> {
  const res = await pool.query(`${RETURN_SLIP_SELECT} ORDER BY r.return_date DESC, COALESCE(r.posted_at, r.created_at) DESC`, [companyId]);
  return res.rows.map(mapReturnSlip);
}

export async function getReturnSlipWithLines(
  pool: Pool,
  companyId: string,
  id: string,
  opts: { showPrices: boolean },
): Promise<{ slip: IntakeDispatchSlipRow; lines: IntakeDispatchSlipLineRow[] } | null> {
  const head = await pool.query(`${RETURN_SLIP_SELECT} AND r.id = $2`, [companyId, id]);
  if (!head.rows.length) return null;
  const lines = await pool.query(
    `SELECT l.id, l.return_invoice_id AS slip_id, COALESCE(l.fabric_roll_id::text, '') AS fabric_roll_id,
            l.unit_price, l.line_total, l.quantity, l.unit,
            COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg) AS roll_weight_kg, fr.entry_basis,
            COALESCE(fr.barcode, '') AS barcode, COALESCE(fi.name, l.description) AS item_name, fc.name_ar AS color_name_ar
     FROM return_invoice_lines l
     LEFT JOIN fabric_rolls fr ON fr.id = l.fabric_roll_id AND fr.company_id = l.company_id
     LEFT JOIN fabric_items fi ON fi.id = COALESCE(fr.item_id, l.fabric_item_id) AND fi.company_id = l.company_id
     LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
     WHERE l.return_invoice_id = $1 AND l.company_id = $2
     ORDER BY fr.barcode NULLS LAST, l.id`,
    [id, companyId],
  );
  return {
    slip: mapReturnSlip(head.rows[0]),
    lines: lines.rows.map((l): IntakeDispatchSlipLineRow => {
      const qty = Number(l.quantity) || 0;
      const kg = l.unit === 'kg';
      return {
        id: String(l.id), slip_id: String(l.slip_id), fabric_roll_id: String(l.fabric_roll_id),
        unit_price: opts.showPrices ? (l.unit_price == null ? null : String(l.unit_price)) : null,
        line_total: opts.showPrices ? (l.line_total == null ? null : String(l.line_total)) : null,
        price_basis: kg ? 'KG' : 'METER',
        weight_kg: kg ? String(qty) : (l.roll_weight_kg == null ? null : String(l.roll_weight_kg)),
        entry_basis: (l.entry_basis as 'LENGTH' | 'WEIGHT' | null) ?? (kg ? 'WEIGHT' : 'LENGTH'),
        barcode: String(l.barcode), length_m: String(kg ? 0 : l.unit === 'yard' ? Number((qty * 0.9144).toFixed(3)) : qty),
        item_name: String(l.item_name ?? ''), color_name_ar: (l.color_name_ar as string | null) ?? null,
      };
    }),
  };
}

export async function listDispatchSlips(pool: Pool, companyId: string): Promise<IntakeDispatchSlipRow[]> {
  const res = await pool.query<IntakeDispatchSlipRow>(
    `SELECT s.*, w.name AS warehouse_name, sup.name AS supplier_name, COALESCE(io.order_no, 'مصنعية ' || ej.job_no, 'إنشاء مادة') AS order_no,
            COALESCE(io.status, 'COMPLETED') AS operation_status,
            pi.invoice_no AS purchase_invoice_no,
            (SELECT count(*) FROM intake_dispatch_slip_lines l WHERE l.slip_id = s.id) AS line_count,
            (SELECT count(*) FROM intake_dispatch_slip_lines l WHERE l.slip_id = s.id AND l.unit_price IS NOT NULL) AS priced_line_count
     FROM intake_dispatch_slips s
     JOIN warehouses w ON w.id = s.warehouse_id
     LEFT JOIN suppliers sup ON sup.id = s.supplier_id
     LEFT JOIN intake_operations io ON io.id = s.intake_operation_id
     LEFT JOIN external_jobs ej ON ej.id = s.external_job_id
     LEFT JOIN purchase_invoices pi ON pi.id = s.purchase_invoice_id
     WHERE s.company_id = $1
     ORDER BY s.created_at DESC`,
    [companyId],
  );
  return res.rows;
}

export interface SlipLastPrice { itemName: string; colorName: string | null; level: 1 | 2; unitPrice: number; basis: 'METER' | 'KG'; slipNo: string; date: string }
/** آخر سعر مسعّر لنفس المورد: مستوى 1 = نفس الخامة/الدسان + اللون، مستوى 2 = نفس الخامة/الدسان. اقتراح فقط، لا يُطبَّق تلقائياً. */
export async function findSlipLastPrices(pool: Pool, companyId: string, slipId: string, supplierId: string | null): Promise<SlipLastPrice[]> {
  if (!supplierId) return [];
  const cur = (await pool.query<{ item_id: string; color_id: string | null; item_name: string; color_name: string | null }>(
    `SELECT DISTINCT fr.item_id, fr.color_id, fi.name AS item_name, fc.name_ar AS color_name
       FROM intake_dispatch_slip_lines l JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id JOIN fabric_items fi ON fi.id=fr.item_id LEFT JOIN fabric_colors fc ON fc.id=fr.color_id
      WHERE l.slip_id=$1`, [slipId])).rows;
  if (!cur.length) return [];
  const prev = (await pool.query<{ item_id: string; color_id: string | null; unit_price: string; price_basis: 'METER' | 'KG'; slip_no: string; d: string }>(
    `SELECT fr.item_id, fr.color_id, l.unit_price::text, l.price_basis, s.slip_no, s.created_at::date::text AS d
       FROM intake_dispatch_slip_lines l JOIN intake_dispatch_slips s ON s.id=l.slip_id JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id
      WHERE s.company_id=$1 AND s.supplier_id=$2 AND s.id<>$3 AND l.unit_price IS NOT NULL AND fr.item_id = ANY($4::uuid[])
      ORDER BY s.created_at DESC, l.id DESC LIMIT 500`, [companyId, supplierId, slipId, [...new Set(cur.map((c) => c.item_id))]])).rows;
  const out: SlipLastPrice[] = [];
  for (const c of cur) {
    const l1 = c.color_id ? prev.find((p) => p.item_id === c.item_id && p.color_id === c.color_id) : undefined;
    const l2 = prev.find((p) => p.item_id === c.item_id);
    const hit = l1 ?? l2; if (!hit) continue;
    out.push({ itemName: c.item_name, colorName: l1 ? c.color_name : null, level: l1 ? 1 : 2, unitPrice: Number(hit.unit_price), basis: hit.price_basis, slipNo: hit.slip_no, date: hit.d });
  }
  const seen = new Set<string>();
  return out.filter((o) => { const k = `${o.itemName}|${o.colorName ?? ''}|${o.level}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

export async function getDispatchSlipWithLines(
  pool: Pool,
  companyId: string,
  id: string,
): Promise<{ slip: IntakeDispatchSlipRow; lines: IntakeDispatchSlipLineRow[]; suggestedPrices?: Array<{ pricingUnit: 'METER' | 'KG'; unitPrice: number; currency: string; services: string[] }>; lastPrices?: SlipLastPrice[] } | null> {
  const slipRes = await pool.query<IntakeDispatchSlipRow>(
    `SELECT s.*, w.name AS warehouse_name, sup.name AS supplier_name, COALESCE(io.order_no, 'مصنعية ' || ej.job_no, 'إنشاء مادة') AS order_no,
            COALESCE(io.status, 'COMPLETED') AS operation_status,
            pi.invoice_no AS purchase_invoice_no
     FROM intake_dispatch_slips s
     JOIN warehouses w ON w.id = s.warehouse_id
     LEFT JOIN suppliers sup ON sup.id = s.supplier_id
     LEFT JOIN intake_operations io ON io.id = s.intake_operation_id
     LEFT JOIN external_jobs ej ON ej.id = s.external_job_id
     LEFT JOIN purchase_invoices pi ON pi.id = s.purchase_invoice_id
     WHERE s.id = $1 AND s.company_id = $2`,
    [id, companyId],
  );
  const slip = slipRes.rows[0];
  if (!slip) return null;

  const linesRes = await pool.query<IntakeDispatchSlipLineRow>(
    `SELECT l.id, l.slip_id, l.fabric_roll_id, l.unit_price, l.line_total, l.price_basis, l.billable_qty,
            ${commercialItemCodeSql('fi')} AS item_code,
            COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg) AS weight_kg, fr.actual_weight_kg, fr.entry_basis,
            ${receivedLengthSql('fr')}::text AS received_length_m, ${receivedWeightSql('fr')}::text AS received_weight_kg,
            fr.barcode, fr.length_m, fi.name AS item_name, fc.name_ar AS color_name_ar, fc.color_code AS color_code,
            NULLIF(COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END), '') AS lot_no,
            fr.width_cm, fr.gsm, fr.item_id, fr.color_id,
            (SELECT string_agg(DISTINCT js.name, '، ') FROM external_job_return_lines rl
               JOIN external_job_return_line_services rls ON rls.return_line_id = rl.id
               JOIN external_job_services js ON js.id = rls.service_id
              WHERE rl.result_roll_id = fr.id) AS services
     FROM intake_dispatch_slip_lines l
     JOIN fabric_rolls fr ON fr.id = l.fabric_roll_id
     JOIN fabric_items fi ON fi.id = fr.item_id
     LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
     WHERE l.slip_id = $1
     ORDER BY fr.barcode`,
    [id],
  );
  return { slip, lines: linesRes.rows, suggestedPrices: await suggestSlipPrices(pool, companyId, slip.supplier_id, id), lastPrices: await findSlipLastPrices(pool, companyId, id, slip.supplier_id) };
}

export interface SlipPriceSuggestion { itemName: string; pricingUnit: 'METER' | 'KG'; unitPrice: number; currency: string; services: string[]; itemSpecific: boolean }

/** سعر مقترح لكل خامة = مجموع أسعار الخدمات المنفَّذة على أتوابها عند هذه المصبغة: السعر الخاص بالخامة إن وُجد وإلا العام للخدمة (للاقتراح فقط؛ يُعدَّل يدوياً). */
async function suggestSlipPrices(pool: Pool, companyId: string, supplierId: string | null, slipId: string): Promise<SlipPriceSuggestion[]> {
  if (!supplierId) return [];
  const svc = await pool.query<{ item_id: string; item_name: string; service_id: string; name: string }>(
    `SELECT DISTINCT fr.item_id, fi.name AS item_name, js.service_id, js.name FROM intake_dispatch_slip_lines l
       JOIN fabric_rolls fr ON fr.id = l.fabric_roll_id
       JOIN fabric_items fi ON fi.id = fr.item_id
       JOIN external_job_return_lines rl ON rl.result_roll_id = l.fabric_roll_id
       JOIN external_job_return_line_services rls ON rls.return_line_id = rl.id
       JOIN external_job_services js ON js.id = rls.service_id
      WHERE l.slip_id=$1 AND js.service_id IS NOT NULL`, [slipId]);
  const out = new Map<string, SlipPriceSuggestion>();
  for (const sv of svc.rows) {
    const pr = (await pool.query<{ unit_price: string; currency_code: string; pricing_unit: string; fabric_item_id: string | null }>(
      `SELECT unit_price::text, currency_code, pricing_unit, fabric_item_id FROM supplier_service_prices
        WHERE company_id=$1 AND supplier_id=$2 AND service_id=$3 AND (fabric_item_id IS NULL OR fabric_item_id=$4) AND effective_from <= current_date
        ORDER BY (fabric_item_id IS NOT NULL) DESC, effective_from DESC, created_at DESC LIMIT 1`, [companyId, supplierId, sv.service_id, sv.item_id])).rows[0];
    if (pr && pr.pricing_unit === 'TOOTH') {
      // سعر السن × عدد السن (للإرسالية والخامة) = مصنعية المتر
      const tc = (await pool.query<{ n: string }>(`SELECT t.tooth_count::text AS n FROM external_job_tooth_counts t JOIN intake_dispatch_slips s ON s.external_job_id=t.job_id WHERE s.id=$1 AND t.fabric_item_id=$2`, [slipId, sv.item_id])).rows[0];
      if (!tc) continue;
      pr.unit_price = String(Math.round(Number(tc.n) * Number(pr.unit_price) * 10000) / 10000); pr.pricing_unit = 'METER';
    }
    if (!pr || (pr.pricing_unit !== 'METER' && pr.pricing_unit !== 'KG')) continue;
    const k = `${sv.item_name}|${pr.pricing_unit}|${pr.currency_code}`;
    const cur = out.get(k) ?? { itemName: sv.item_name, pricingUnit: pr.pricing_unit as 'METER' | 'KG', unitPrice: 0, currency: pr.currency_code, services: [], itemSpecific: false };
    cur.unitPrice = Math.round((cur.unitPrice + Number(pr.unit_price)) * 10000) / 10000; cur.services.push(sv.name);
    if (pr.fabric_item_id) cur.itemSpecific = true;
    out.set(k, cur);
  }
  return [...out.values()];
}

const priceLinesSchema = z.object({
  lines: z.array(z.object({
    lineId: z.string().uuid(),
    unitPrice: z.number().min(0),
    /** METER: السعر للمتر (الافتراضي)؛ KG: السعر للكيلو والإجمالي = السعر × وزن التوب. */
    basis: z.enum(['METER', 'KG']).optional(),
    /** كمية التسعير اليدوية (المتر/الكيلو الناتج بعد المصنعية)؛ null = العودة للفعلي. غيابها = إبقاء القيمة السابقة. */
    billableQty: z.number().min(0).nullable().optional(),
  })).min(1),
});

const mixedUnitsError = (barcode: string) => Object.assign(
  new Error(`التوب ${barcode} غُيّرت وحدته بعد أن قُصّ أو بيع منه، فلا تُعرف كميته المستلَمة. تراجع عن تغيير الوحدة أولاً`), { code: 'INVALID_STATE' });

export async function updateDispatchSlipLinePrices(
  pool: Pool,
  companyId: string,
  slipId: string,
  raw: unknown,
): Promise<void> {
  const parsed = priceLinesSchema.safeParse(raw);
  if (!parsed.success) throw Object.assign(new Error('بيانات غير صالحة'), { code: 'VALIDATION', issues: parsed.error.issues });

  const slipCheck = await pool.query<{ posted: boolean; void: boolean }>(
    `SELECT s.purchase_invoice_id IS NOT NULL AS posted, COALESCE(o.status='VOID', false) AS void
       FROM intake_dispatch_slips s LEFT JOIN intake_operations o ON o.id=s.intake_operation_id WHERE s.id=$1 AND s.company_id=$2`, [slipId, companyId]);
  if (!slipCheck.rows.length) throw Object.assign(new Error('الإرسالية غير موجودة'), { code: 'NOT_FOUND' });
  if (slipCheck.rows[0].posted) throw Object.assign(new Error('الإرسالية مُرحَّلة لفاتورة شراء: عدّل السعر من الفاتورة'), { code: 'INVALID_STATE' });
  if (slipCheck.rows[0].void) throw Object.assign(new Error('الإرسالية ملغاة، فلا تُسعَّر'), { code: 'INVALID_STATE' });

  // الفحص لكل الأسطر قبل أول حفظ، حتى لا يُحفظ بعضها ويُرفض بعضها
  const rolls = new Map((await pool.query<{ id: string; kg: string | null; entry_basis: string; billable_qty: string | null; barcode: string; mixed_units: boolean }>(
    `SELECT l.id, ${receivedWeightSql('fr')}::text AS kg, fr.entry_basis, l.billable_qty::text, fr.barcode, ${unitChangedAfterConsumptionSql('fr')} AS mixed_units
       FROM intake_dispatch_slip_lines l JOIN fabric_rolls fr ON fr.id = l.fabric_roll_id WHERE l.slip_id = $1`,
    [slipId],
  )).rows.map((r) => [r.id, r]));
  for (const line of parsed.data.lines) {
    const roll = rolls.get(line.lineId);
    if (!roll) continue;
    const basis = line.basis ?? 'METER';
    if (roll.mixed_units) throw mixedUnitsError(roll.barcode);
    if (basis === 'KG' && !(Number(roll.kg) > 0)) throw Object.assign(new Error('التسعير بالكيلو يتطلب وزناً مسجلاً لكل توب'), { code: 'VALIDATION' });
    // توب الكيلو يحفظ كيلوغراماته في length_m: لا تُحسب كأنها أمتار
    if (basis === 'METER' && roll.entry_basis === 'WEIGHT' && (line.billableQty === undefined ? roll.billable_qty : line.billableQty) == null) {
      throw Object.assign(new Error('توب مُدخل بالوزن بلا أمتار: سعّره بالكيلو أو اكتب الكمية المحسوبة بالمتر'), { code: 'VALIDATION' });
    }
  }

  for (const line of parsed.data.lines) {
    const basis = line.basis ?? 'METER';
    await pool.query(
      `UPDATE intake_dispatch_slip_lines l
       SET unit_price = $1, price_basis = $4,
           billable_qty = CASE WHEN $5::boolean THEN $6::numeric ELSE l.billable_qty END,
           line_total = ROUND($1 * COALESCE(CASE WHEN $5::boolean THEN $6::numeric ELSE l.billable_qty END,
                                            CASE WHEN $4 = 'KG' THEN ${receivedWeightSql('fr')} ELSE ${receivedLengthSql('fr')} END), 2),
           updated_at = now()
       FROM fabric_rolls fr
       WHERE l.id = $2 AND l.slip_id = $3 AND fr.id = l.fabric_roll_id`,
      [line.unitPrice, line.lineId, slipId, basis, line.billableQty !== undefined, line.billableQty ?? null],
    );
  }
}

const VOID_STATUS_LABELS: Record<string, string> = {
  RESERVED: 'محجوز', SOLD: 'مباع', DAMAGED: 'تالف', TRANSFERRED: 'محوّل', AT_EXTERNAL_JOB: 'قيد المصنعية الخارجية',
};
/** ارتباطات لا تعني أن التوب استُعمل: سطر الإرسالية نفسها ومسح الجرد. */
const VOID_IGNORED_REFS = new Set(['intake_dispatch_slip_lines', 'stocktake_scans']);
const VOID_LISTED_ROLLS = 30;

export interface VoidIntakeSlipResult { slipNo: string; reason: string; rollCount: number; meters: number; kg: number; barcodes: string[] }

/**
 * إلغاء إرسالية إدخال (C-041): كل أتوابها تخرج من المخزون (INACTIVE بحركة ADJUSTMENT مرجعها الإرسالية، كإزالة توب من الإرسالية)
 * ثم تُعلَّم العملية ملغاة. لا حذف لأي توب أو سطر أو حركة. إن استُعمل أي توب بعد الإدخال (بيع/حجز/قص/نقل…) يُرفض الإلغاء كله.
 * يعمل داخل معاملة المستدعي. الإرساليات التي أُلغيت قبل هذا السلوك لا تُمس (تُرفض كملغاة مسبقاً).
 */
export async function voidIntakeDispatchSlip(
  client: PoolClient,
  companyId: string,
  slipId: string,
  input: { userId: string; reason: unknown; warehouseScope?: WarehouseScope },
): Promise<VoidIntakeSlipResult> {
  const fail = (m: string, code = 'INVALID_STATE'): never => { throw Object.assign(new Error(m), { code }); };
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 3) fail('سبب إلغاء الإرسالية إلزامي (3 أحرف على الأقل)', 'VALIDATION');
  if (reason.length > 500) fail('سبب إلغاء الإرسالية طويل جداً', 'VALIDATION');

  const slip = (await client.query<{ intake_operation_id: string | null; purchase_invoice_id: string | null; slip_no: string; warehouse_id: string; movement_date: string }>(
    `SELECT intake_operation_id, purchase_invoice_id, slip_no, warehouse_id, movement_date::text AS movement_date
       FROM intake_dispatch_slips WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [slipId, companyId],
  )).rows[0];
  if (!slip) throw Object.assign(new Error('الإرسالية غير موجودة'), { code: 'NOT_FOUND' });
  if (slip.purchase_invoice_id) fail('تم ترحيل هذه الإرسالية لفاتورة شراء حقيقية — ألغِ الفاتورة من قسم المشتريات إن لزم');
  const opId = slip.intake_operation_id;
  if (!opId) fail('إرسالية مصنعية: لا تُلغى من هنا؛ تُدار من مهمة المصنعية');

  const op = (await client.query<{ status: string; result_sales_invoice_id: string | null }>(
    `SELECT status, result_sales_invoice_id FROM intake_operations WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [opId, companyId],
  )).rows[0];
  if (!op) throw Object.assign(new Error('عملية الإدخال غير موجودة'), { code: 'NOT_FOUND' });
  if (op.status === 'VOID') fail('الإرسالية ملغاة مسبقاً');

  const pricedCheck = await client.query(
    `SELECT 1 FROM intake_dispatch_slip_lines WHERE slip_id=$1 AND unit_price IS NOT NULL LIMIT 1`,
    [slipId],
  );
  if (pricedCheck.rows.length) fail('بدأ تسعير أسطر هذه الإرسالية — لا يمكن إلغاؤها بعد بدء التسعير');
  if (op.result_sales_invoice_id) fail('نتجت عن هذا الإدخال فاتورة بيع — لا يمكن إلغاء الإرسالية');
  await assertPeriodOpen(client, companyId, slip.movement_date);
  assertWarehouseAllowed(input.warehouseScope, slip.warehouse_id);

  // أتواب الإرسالية + كل توب أنشأته عملية الإدخال نفسها (ومنها ما أُزيل من الإرسالية سابقاً)
  const rolls = (await client.query<{ id: string; barcode: string; status: string; entry_basis: string; length_m: string; kg: string | null; warehouse_id: string | null }>(
    `SELECT id, barcode, status, entry_basis, length_m::text AS length_m, COALESCE(actual_weight_kg, calculated_weight_kg)::text AS kg, warehouse_id
       FROM fabric_rolls
      WHERE company_id=$1
        AND (intake_operation_id=$2 OR id IN (SELECT fabric_roll_id FROM intake_dispatch_slip_lines WHERE slip_id=$3))
      ORDER BY id FOR UPDATE`,
    [companyId, opId, slipId],
  )).rows;
  const ids = rolls.map((r) => r.id);
  const later = new Map<string, Set<string>>();
  for (const m of (await client.query<{ roll_id: string; movement_type: string }>(
    `SELECT DISTINCT roll_id, movement_type FROM inventory_movements
      WHERE company_id=$1 AND roll_id = ANY($2::uuid[]) AND movement_type NOT IN ('MANUAL_CREATE','EXTERNAL_JOB_RETURNED')
        AND NOT (COALESCE(reference_type,'')='INTAKE_SLIP' AND reference_id::text=$3)
        AND NOT (COALESCE(reference_type,'')='INTAKE_OPERATION' AND reference_id::text=$4)
      ORDER BY roll_id, movement_type`,
    [companyId, ids, slipId, opId],
  )).rows) later.set(m.roll_id, (later.get(m.roll_id) ?? new Set<string>()).add(m.movement_type));
  const refs = await scanDynamicFkRefs(client, ids, VOID_IGNORED_REFS);

  const blocked: string[] = [];
  for (const r of rolls) {
    const inactive = r.status === 'INACTIVE';
    // توب معطَّل أصلاً خارج المخزون: يمنع الإلغاء فقط إن استُهلك فعلاً (قص/بيع…)
    const moves = [...(later.get(r.id) ?? [])].filter((m) => !inactive || REACTIVATE_BLOCKING_MOVEMENTS.has(m));
    const why = !inactive && r.status !== 'AVAILABLE' ? [`حالته «${VOID_STATUS_LABELS[r.status] ?? r.status}»`]
      : [...(moves.length ? [`عليه حركات تشغيلية: ${moves.map((m) => MOVEMENT_LABELS[m] ?? m).join('، ')}`] : []), ...(refs.get(r.id) ?? [])];
    if (why.length) blocked.push(`${r.barcode} (${why.join('؛ ')})`);
  }
  if (blocked.length) {
    blocked.sort();
    const more = blocked.length - VOID_LISTED_ROLLS;
    fail(`لا يمكن إلغاء الإرسالية ${slip.slip_no}، أتواب منها استُعملت بعد الإدخال: ${blocked.slice(0, VOID_LISTED_ROLLS).join(' | ')}${more > 0 ? ` | وغيرها: ${more}` : ''}`);
  }

  const out = rolls.filter((r) => r.status === 'AVAILABLE');
  for (const r of out) assertWarehouseAllowed(input.warehouseScope, r.warehouse_id);
  const outIds = out.map((r) => r.id);
  await client.query(`UPDATE fabric_rolls SET status='INACTIVE', updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[])`, [companyId, outIds]);
  await client.query(
    `INSERT INTO inventory_movements(company_id, roll_id, movement_type, old_status, new_status, reference_type, reference_id, reference_no, notes, created_by_user_id)
     SELECT $1, x, 'ADJUSTMENT', 'AVAILABLE', 'INACTIVE', 'INTAKE_SLIP', $3, $4, $5, $6 FROM unnest($2::uuid[]) AS x`,
    [companyId, outIds, slipId, slip.slip_no, `إلغاء إرسالية الإدخال. السبب: ${reason}`, input.userId]);
  await client.query(`UPDATE intake_operations SET status='VOID', updated_at=now() WHERE id=$1 AND company_id=$2`, [opId, companyId]);

  const total = (weight: boolean) => Math.round(out.filter((r) => (r.entry_basis === 'WEIGHT') === weight)
    .reduce((n, r) => n + Number(weight ? r.kg ?? r.length_m : r.length_m), 0) * 1000) / 1000;
  return { slipNo: slip.slip_no, reason, rollCount: out.length, meters: total(false), kg: total(true), barcodes: out.map((r) => r.barcode).sort() };
}

type SlipInvoiceSourceLine = {
  id: string;
  fabric_roll_id: string;
  barcode: string;
  unit_price: string | null;
  line_total: string | null;
  price_basis: string | null;
  billable_qty: string | null;
  entry_basis: string;
  consumed?: number;
  mixed_units?: boolean;
  /** المستلَم لا الباقي: ما قُصّ أو بيع قبل الترحيل يبقى مستحقاً للمورد. */
  length_m: string;
  weight_kg: string | null;
  item_id: string;
  item_name: string;
  internal_code?: string | null;
  supplier_code?: string | null;
  warehouse_id: string;
};

/**
 * أسطر فاتورة الشراء من أسطر الإرسالية. كمية السطر هي كمية التوب الفعلية دائماً (المرتجع وتعديل الفاتورة يعتمدان عليها)،
 * وما حُسب عليه السعر (كيلو توب طويل، أو كمية مكتوبة) يُكتب بملاحظة السطر ويُشتق سعر الوحدة من إجمالي السطر.
 * سعر الوحدة بأربع خانات قد يزيد قروشاً على الإجمالي، فتُطرح الزيادة خصماً ليبقى صافي الفاتورة = مجموع الإرسالية.
 */
export function slipInvoiceAmounts(rows: SlipInvoiceSourceLine[]) {
  const cents = (n: number) => Math.round(n * 100) / 100;
  const lines = rows.map((l) => {
    const quantity = Number(l.length_m);
    const price = Number(l.unit_price);
    const byKg = l.price_basis === 'KG';
    const billed = Number(l.billable_qty ?? (byKg ? l.weight_kg : l.length_m));
    const net = Number(l.line_total ?? cents(price * billed));
    if (net > 0 && !(quantity > 0)) {
      throw Object.assign(new Error(`التوب ${l.barcode} كميته صفر في المخزون، فلا يمكن ترحيل سعره لفاتورة`), { code: 'VALIDATION' });
    }
    const asPriced = cents(quantity * price) === net;
    const isKgRoll = l.entry_basis === 'WEIGHT';
    const designCode = commercialItemCode(l.internal_code ?? null, l.supplier_code ?? null);
    const noteMeta = asPriced && byKg === isKgRoll ? {} : { note: `${billed} ${byKg ? 'كغ' : 'م'} × ${price}` };
    return {
      fabricRollId: l.fabric_roll_id,
      fabricItemId: l.item_id,
      warehouseId: l.warehouse_id,
      description: l.item_name,
      quantity,
      unit: isKgRoll ? 'kg' as const : 'meter' as const,
      ...(isKgRoll ? { commodityType: 'FABRIC' as const, materialKind: 'FABRIC' as const } : {}),
      unitPrice: asPriced ? price : quantity > 0 ? Math.ceil((net / quantity) * 10000 - 1e-6) / 10000 : 0,
      lineTotal: net,
      // الوصف اسم الخامة فقط (تعديل الفاتورة يقرأ الخامة منه)، وتفصيل التسعير ملاحظة على السطر
      metadata: { ...(designCode ? { designCode } : {}), ...noteMeta },
    };
  });
  const totalAmount = cents(lines.reduce((sum, l) => sum + l.lineTotal, 0));
  const subtotal = cents(lines.reduce((sum, l) => sum + cents(l.quantity * l.unitPrice), 0));
  return { lines, subtotal, discountTotal: cents(subtotal - totalAmount), totalAmount };
}

/**
 * يُرحِّل إرسالية "شراء" مُسعَّرة بالكامل إلى فاتورة شراء حقيقية (مؤكَّدة
 * فوراً، نفس نمط فاتورة البيع التلقائية لإجراء "مخزون" بـ
 * finalizeIntakeOperation) — إرسالية الشراء وحدها ليست سجلاً محاسبياً ولا
 * تظهر بكشف حساب المورّد، فهذا هو ما يجعلها كذلك فعلياً.
 *
 * الأتواب التي أُنشئت بعملية الإدخال موجودة فعلاً بـfabric_rolls (ومُسجَّلة
 * بحركة مخزون MANUAL_CREATE منذ لحظة إدخالها) — يُمرَّر fabricRollId جاهزاً
 * لكل سطر فيتخطّى confirmPurchaseInvoice مسار إنشاء توب جديد، و
 * skipStockMovement:true يمنع تكرار تسجيل حركة استلام لنفس التوب.
 */
export async function createPurchaseInvoiceFromDispatchSlip(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  slipId: string,
): Promise<{ id: string; invoiceNo: string }> {
  const slipRow = await client.query<{
    id: string;
    company_id: string;
    slip_no: string;
    slip_type: string;
    supplier_id: string;
    warehouse_id: string;
    purchase_invoice_id: string | null;
    intake_operation_id: string;
  }>(
    `SELECT id, company_id, slip_no, slip_type, supplier_id, warehouse_id, purchase_invoice_id, intake_operation_id
       FROM intake_dispatch_slips WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [slipId, companyId],
  );
  if (!slipRow.rows.length) throw Object.assign(new Error('الإرسالية غير موجودة'), { code: 'NOT_FOUND' });
  const slip = slipRow.rows[0];
  if (slip.slip_type !== 'PURCHASE') {
    throw Object.assign(new Error('هذا الترحيل متاح فقط لإرساليات الشراء'), { code: 'VALIDATION' });
  }
  if (slip.purchase_invoice_id) {
    throw Object.assign(new Error('تم ترحيل هذه الإرسالية مسبقاً لفاتورة شراء'), { code: 'INVALID_STATE' });
  }

  const opRow = await client.query<{ status: string }>(
    `SELECT status FROM intake_operations WHERE id=$1 AND company_id=$2`,
    [slip.intake_operation_id, companyId],
  );
  if (opRow.rows[0]?.status === 'VOID') {
    throw Object.assign(new Error('عملية الإدخال ملغاة — لا يمكن ترحيلها لفاتورة شراء'), { code: 'INVALID_STATE' });
  }

  const linesRes = await client.query<SlipInvoiceSourceLine>(
    `SELECT l.id, l.fabric_roll_id, l.unit_price, l.line_total, l.price_basis, l.billable_qty, ${consumedLengthSql('fr')}::float AS consumed, ${unitChangedAfterConsumptionSql('fr')} AS mixed_units,
            fr.entry_basis, ${receivedLengthSql('fr')}::text AS length_m, fr.barcode, ${receivedWeightSql('fr')}::text AS weight_kg,
            fr.item_id, fi.name AS item_name, fi.internal_code, fi.supplier_code, fr.warehouse_id
       FROM intake_dispatch_slip_lines l
       JOIN fabric_rolls fr ON fr.id = l.fabric_roll_id
       JOIN fabric_items fi ON fi.id = fr.item_id
      WHERE l.slip_id = $1
      ORDER BY fr.barcode`,
    [slipId],
  );
  if (!linesRes.rows.length) {
    throw Object.assign(new Error('الإرسالية بلا أسطر'), { code: 'VALIDATION' });
  }
  const unpriced = linesRes.rows.some((l) => l.unit_price == null);
  if (unpriced) {
    throw Object.assign(new Error('سعّري كل أسطر الإرسالية أولاً قبل الترحيل لفاتورة شراء'), { code: 'VALIDATION' });
  }

  // تسعير قديم حُسبت فيه الكيلوغرامات أمتاراً: لا يُرحَّل مبلغه الخاطئ لفاتورة
  if (linesRes.rows.some((l) => l.price_basis !== 'KG' && l.entry_basis === 'WEIGHT' && l.billable_qty == null && Number(l.unit_price) > 0)) {
    throw Object.assign(new Error('في الإرسالية أتواب مُدخلة بالوزن ومسعّرة بالمتر: أعد تسعيرها بالكيلو أو اكتب الكمية المحسوبة بالمتر'), { code: 'VALIDATION' });
  }

  const mixed = linesRes.rows.find((l) => l.mixed_units);
  if (mixed) throw mixedUnitsError(mixed.barcode);
  // سُعّر قبل C-118 بعد قص منه: مبلغه المحفوظ على الباقي، فيُعاد حسابه على المستلَم. ما كُتبت كميته يدوياً أو لم يخرج منه شيء يبقى كما حُفظ
  const sourceLines = linesRes.rows.map((l) => {
    const received = l.price_basis === 'KG' ? l.weight_kg : l.length_m;
    return Number(l.consumed) >= 0.0005 && l.billable_qty == null && received != null
      ? { ...l, line_total: String(Math.round(Number(l.unit_price) * Number(received) * 100) / 100) } : l;
  });

  const { lines, subtotal, discountTotal, totalAmount } = slipInvoiceAmounts(sourceLines);
  const currencyCode = await resolveCompanyDefaultCurrency(client, companyId);

  const created = await createPurchaseInvoice(client, companyId, userId, {
    invoiceNo: 'AUTO',
    invoiceDate: todayYmd(),
    supplierId: slip.supplier_id,
    warehouseId: slip.warehouse_id,
    currencyCode,
    subtotal,
    discountTotal,
    taxTotal: 0,
    totalAmount,
    paidAmount: 0,
    remainingAmount: totalAmount,
    notes: `مُرحَّلة تلقائياً من إرسالية شراء رقم ${slip.slip_no}`,
    lines,
    confirm: false,
  });

  await confirmPurchaseInvoice(client, companyId, userId, created.id, { skipStockMovement: true });

  await client.query(`UPDATE intake_dispatch_slips SET purchase_invoice_id=$1, updated_at=now() WHERE id=$2`, [
    created.id,
    slipId,
  ]);

  return created;
}

/**
 * إرسالية «إنشاء مادة جديدة»: بعد إضافة الأتواب كإنشاء ينتهي المسار بإرسالية قابلة للطباعة بالأتواب المضافة.
 * لا مورد ولا فاتورة؛ التسعير يُضاف لاحقاً. تُرفض أتواب غير موجودة/من فرع آخر.
 */
export async function createItemCreationSlip(
  client: PoolClient,
  input: { companyId: string; userId: string | null; rollIds: string[]; movementDate?: string | null },
): Promise<{ id: string; slipNo: string; lineCount: number }> {
  assertMovementDateNotFuture(input.movementDate);
  await assertPeriodOpen(client, input.companyId, input.movementDate ?? todayYmd());
  const ids = [...new Set(input.rollIds)];
  if (!ids.length) throw Object.assign(new Error('لا أتواب للإرسالية'), { code: 'VALIDATION' });
  if (ids.length > 1000) throw Object.assign(new Error('عدد الأتواب كبير'), { code: 'VALIDATION' });
  const rolls = await client.query<{ id: string; warehouse_id: string }>(
    `SELECT id, warehouse_id FROM fabric_rolls WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY created_at`,
    [input.companyId, ids],
  );
  if (rolls.rows.length !== ids.length) throw Object.assign(new Error('بعض الأتواب غير موجودة'), { code: 'NOT_FOUND' });
  const warehouseId = rolls.rows[0].warehouse_id;
  const slipNo = await generateSequentialDocumentNo(client, input.companyId, 'INTAKE_DISPATCH_SLIP');
  const slip = await client.query<{ id: string }>(
    `INSERT INTO intake_dispatch_slips (company_id, intake_operation_id, slip_no, slip_type, warehouse_id, supplier_id, created_by_user_id, movement_date)
     VALUES ($1, NULL, $2, 'ITEM_CREATION', $3, NULL, $4, COALESCE($5::date, CURRENT_DATE)) RETURNING id`,
    [input.companyId, slipNo, warehouseId, input.userId, input.movementDate ?? null],
  );
  for (const r of rolls.rows) {
    await client.query('INSERT INTO intake_dispatch_slip_lines (slip_id, fabric_roll_id) VALUES ($1, $2)', [slip.rows[0].id, r.id]);
  }
  return { id: slip.rows[0].id, slipNo, lineCount: rolls.rows.length };
}

const editSlipSchema = z.object({
  supplierId: z.string().uuid().nullable().optional(),
  movementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** نقل كل أتواب الإرسالية لمستودع/موقع آخر (قبل الترحيل فقط). */
  warehouseId: z.string().uuid().optional(),
  locationId: z.string().uuid().nullable().optional(),
  /** أتواب جديدة تُضاف للإرسالية بباركود جديد. */
  addRolls: z.array(z.object({
    itemId: z.string().uuid(),
    colorId: z.string().uuid().nullable().optional(),
    /** تعريف الصنف (خامة+دسان+لون+كود) كما حلّته شجرة التصنيفات؛ يُتحقق أنه يتبع الخامة نفسها. */
    variantId: z.string().uuid().nullable().optional(),
    lengthM: z.number().positive().max(100000).optional(),
    weightKg: z.number().positive().max(100000).optional(),
    widthCm: z.number().positive().max(1000).nullable().optional(),
    gsm: z.number().positive().max(5000).nullable().optional(),
    lotNo: z.string().trim().max(60).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  }).strict()).max(200).default([]),
  /** أتواب أُضيفت بالخطأ: تُزال من الإرسالية ويُعطَّل التوب (يبقى باركوده محجوزاً بالسجل). */
  removeLineIds: z.array(z.string().uuid()).max(500).default([]),
  rolls: z.array(z.object({
    lineId: z.string().uuid(),
    itemId: z.string().uuid().optional(),
    colorId: z.string().uuid().nullable().optional(),
    lengthM: z.number().positive().max(100000).optional(),
    weightKg: z.number().positive().max(100000).optional(),
    /** الوزن الفعلي لتوب مُدخل بالمتر (معلومة وزن لا كمية؛ والكمية تبقى الطول). */
    actualWeightKg: z.number().positive().max(100000).optional(),
    widthCm: z.number().positive().max(1000).nullable().optional(),
    gsm: z.number().positive().max(5000).nullable().optional(),
    lotNo: z.string().trim().max(60).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  }).strict()).max(500).default([]),
  reason: z.string().trim().min(3).max(500),
  excess: z.object({
    confirmed: z.literal(true),
    amountM: z.coerce.number().finite().positive().max(999999999).refine((n) => Math.abs(n * 1000 - Math.round(n * 1000)) < 0.0001, 'الدقة القصوى ثلاثة منازل'),
    reasonCode: z.enum(['STRETCH', 'MEASURE', 'SENT_DIFF', 'OTHER']),
    note: z.string().trim().max(1000).optional().nullable(),
  }).strict().superRefine((val, ctx) => {
    if (val.reasonCode === 'OTHER' && !val.note?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'يلزم إدخال ملاحظة عند اختيار سبب «أخرى»',
        path: ['note'],
      });
    }
  }).optional(),
}).strict();

/**
 * تعديل إرسالية إدخال مخزون/شراء قبل ترحيلها فقط (لم تُرحَّل لفاتورة، ليست ملغاة، لا بيع نتج عنها).
 * يعدّل المورد وأطوال/أوزان الأتواب (الأتواب المُدخلة بالوزن تُعدَّل بالوزن)، ويُسجَّل كل تغيير بحركة ADJUSTMENT،
 * وتُعاد حسابات الأسطر المسعّرة. بعد الترحيل لا تعديل: الإلغاء وعكس الأثر هما المتاحان.
 */
export async function editIntakeDispatchSlip(pool: Pool, companyId: string, userId: string, slipId: string, raw: unknown, opts: { canChangeDate?: boolean; /** تعديل غير مالي بعد الترحيل/الاعتماد: بإذن معتمد أو صلاحية اعتماد */ allowPosted?: boolean; userRole?: string } = {}) {
  const d = editSlipSchema.parse(raw);
  const bad = (m: string, code = 'INVALID_STATE'): never => { throw Object.assign(new Error(m), { code }); };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const s = (await client.query(
      `SELECT s.id, s.slip_no, s.slip_type, s.supplier_id, s.return_batch_id, s.warehouse_id AS slip_warehouse_id, s.movement_date::text AS movement_date, s.purchase_invoice_id, s.external_job_id, s.intake_operation_id, io.status AS op_status, io.result_sales_invoice_id
         FROM intake_dispatch_slips s LEFT JOIN intake_operations io ON io.id=s.intake_operation_id WHERE s.id=$1 AND s.company_id=$2 FOR UPDATE OF s`, [slipId, companyId])).rows[0];
    if (!s) return bad('الإرسالية غير موجودة', 'NOT_FOUND');
    if (!['STOCK', 'PURCHASE', 'ITEM_CREATION', 'EXTERNAL'].includes(s.slip_type)) bad('هذا النوع لا يُعدَّل من هنا');
    // إرساليات بلا عملية إدخال (استلام خارجي/إنشاء مادة): تاريخ الحركة وخصائص الأتواب فقط؛ المورد والكميات لها مساراتها
    // إنشاء مادة: لا عملية إدخال خلفه، لكنه يقبل التعديل الهيكلي؛ المصنعية الخارجية تُعدَّل من مسارها الخاص (ما يخص الاستلام الجديد أدناه)
    const itemCreation = s.slip_type === 'ITEM_CREATION' && !s.external_job_id;
    // استلام مصنعية بالدفعات الجديدة: يقبل تعديل الكميات وإضافة/إزالة أتواب مع مزامنة المستلَم/المتبقي؛ الاستلام القديم يبقى محدوداً
    const extBatch = !!s.external_job_id && !!s.return_batch_id;
    const limited = !!s.external_job_id || (!s.intake_operation_id && !itemCreation);
    const extEdits: Array<{ rollId: string; value: number }> = [];
    const posted = !!s.purchase_invoice_id || !!s.result_sales_invoice_id;
    if (s.purchase_invoice_id && !opts.allowPosted) bad('رُحِّلت لفاتورة شراء؛ لا تعديل بعد الترحيل إلا بإذن تعديل معتمد من المسؤول (تاريخ وبيانات الأتواب فقط)');
    if (s.op_status === 'VOID') bad('الإرسالية ملغاة');
    if (s.result_sales_invoice_id && !opts.allowPosted) bad('نتج عنها بيع؛ لا تعديل بعد الاعتماد إلا بإذن تعديل معتمد من المسؤول (تاريخ وبيانات الأتواب فقط)');
    await assertPeriodOpen(client, companyId, s.movement_date);
    if (d.movementDate !== undefined) await assertPeriodOpen(client, companyId, d.movementDate);
    const changes: string[] = [];
    const audit: Array<{ field: string; before: unknown; after: unknown }> = [];
    const rollAudit: Array<{ barcode: string; before: string; after: string }> = [];
    if (d.movementDate !== undefined && d.movementDate !== s.movement_date) {
      if (!opts.canChangeDate) bad('لا تملك صلاحية تعديل تاريخ الحركة', 'VALIDATION');
      if (d.movementDate > todayYmd()) bad('تاريخ الحركة لا يكون في المستقبل', 'VALIDATION');
      await client.query('UPDATE intake_dispatch_slips SET movement_date=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [slipId, companyId, d.movementDate]);
      audit.push({ field: 'movementDate', before: s.movement_date, after: d.movementDate });
      changes.push('تغيير تاريخ الحركة');
    }
    if (itemCreation && d.supplierId !== undefined && (d.supplierId ?? null) !== (s.supplier_id ?? null)) bad('إرسالية إنشاء مادة بلا مورد', 'VALIDATION');
    if (limited && d.supplierId !== undefined && d.supplierId !== s.supplier_id) bad('المورد لا يُعدَّل من هنا لهذا النوع من الإرساليات', 'VALIDATION');
    if (d.supplierId !== undefined && d.supplierId !== s.supplier_id) {
      const names = (await client.query<{ id: string; name: string }>('SELECT id, name FROM suppliers WHERE company_id=$1 AND id = ANY($2::uuid[])', [companyId, [s.supplier_id, d.supplierId].filter(Boolean)])).rows;
      const nm = (id: string | null) => names.find((n) => n.id === id)?.name ?? null;
      audit.push({ field: 'supplier', before: nm(s.supplier_id), after: nm(d.supplierId ?? null) });
      if (d.supplierId) { if (!(await client.query('SELECT 1 FROM suppliers WHERE id=$1 AND company_id=$2', [d.supplierId, companyId])).rows.length) bad('المورد غير موجود', 'VALIDATION'); }
      else if (s.slip_type === 'PURCHASE') bad('إرسالية الشراء تتطلب مورداً', 'VALIDATION');
      await client.query('UPDATE intake_dispatch_slips SET supplier_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [slipId, companyId, d.supplierId]);
      await client.query('UPDATE intake_operations SET supplier_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [s.intake_operation_id, companyId, d.supplierId]);
      changes.push('تغيير المورد');
    }
    const structural = d.addRolls.length > 0 || d.removeLineIds.length > 0 || d.warehouseId !== undefined || d.rolls.some((r) => r.itemId !== undefined || r.colorId !== undefined);
    if (posted && (structural || (d.supplierId !== undefined && (d.supplierId ?? null) !== (s.supplier_id ?? null)))) bad('بعد الترحيل يُسمح بتعديل تاريخ الحركة وبيانات الأتواب (العرض/GSM/اللوط/الملاحظات) فقط؛ الكميات والمورد والخامة والمستودع وإضافة/إزالة الأتواب تتطلب عكس الأثر', 'VALIDATION');
    if (extBatch && (d.warehouseId !== undefined || d.rolls.some((r) => r.itemId !== undefined))) bad('لا يُعدَّل مستودع أو خامة استلام المصنعية من هنا', 'VALIDATION');
    if (limited && structural && !extBatch) bad('هذا النوع من الإرساليات لا يقبل إضافة/إزالة أتواب أو تغيير الخامة/اللون/المستودع من هنا', 'VALIDATION');
    const opMeta = s.intake_operation_id
      ? (await client.query<{ warehouse_id: string; order_no: string }>('SELECT warehouse_id, order_no FROM intake_operations WHERE id=$1 AND company_id=$2 FOR UPDATE', [s.intake_operation_id, companyId])).rows[0]
      : undefined;
    let curWarehouseId: string | null = opMeta?.warehouse_id ?? (await client.query<{ warehouse_id: string }>('SELECT warehouse_id FROM intake_dispatch_slips WHERE id=$1', [slipId])).rows[0]?.warehouse_id ?? null;
    /** حركات لاحقة (نقل/قص/بيع/حجز/فحص…) تمنع التعديل؛ حركة الإنشاء وتعديلات هذه الإرسالية نفسها مسموحة. */
    const assertNoLaterMovements = async (rollId: string, barcode: string) => {
      const n = (await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM inventory_movements
          WHERE company_id=$1 AND roll_id=$2 AND movement_type NOT IN ('MANUAL_CREATE','EXTERNAL_JOB_RETURNED') AND (reference_type IS DISTINCT FROM 'INTAKE_SLIP' OR reference_id::text IS DISTINCT FROM $3)`,
        [companyId, rollId, slipId])).rows[0].n;
      if (n > 0) bad(`التوب ${barcode} عليه حركات لاحقة (نقل/قص/بيع/فحص…)؛ لا يُعدَّل من هنا`);
    };
    /** قُصّ منه أو بيع أو أُتلف: الباقي ليس الكمية المستلَمة، فتعديله يزيد المخزون أو ينقصه بلا أصل (C-117). */
    const assertQuantityIntact = (l: { barcode: string; consumed: number }) => {
      if (Number(l.consumed) >= 0.0005) bad(`التوب ${l.barcode} خرج منه ${Number(l.consumed)} بعد الإدخال (قص أو بيع أو إتلاف)؛ لا تُعدَّل كميته من هنا`);
    };
    const checkStage = async (itemStage: string | null, warehouseId: string | null) => {
      try { await resolveEntryStage(client, companyId, { warehouseId, requested: itemStage, confirmMismatch: false }); }
      catch (e) { if (e instanceof StageMismatchError) bad(e.message, 'VALIDATION'); throw e; }
    };
    const removing = new Set(d.removeLineIds);
    if (d.rolls.some((r) => removing.has(r.lineId))) bad('لا يمكن تعديل وإزالة نفس التوب في الطلب نفسه', 'VALIDATION');

    if (d.warehouseId !== undefined && (d.warehouseId !== curWarehouseId || d.locationId !== undefined)) {
      const wh = (await client.query<{ name: string; is_active: boolean }>('SELECT name, is_active FROM warehouses WHERE id=$1 AND company_id=$2', [d.warehouseId, companyId])).rows[0];
      if (!wh) bad('المستودع غير موجود', 'VALIDATION');
      if (!wh.is_active) bad('المستودع غير نشط', 'VALIDATION');
      if (d.locationId && !(await client.query('SELECT 1 FROM warehouse_locations WHERE id=$1 AND warehouse_id=$2 AND company_id=$3', [d.locationId, d.warehouseId, companyId])).rows.length) bad('الموقع لا يتبع هذا المستودع', 'VALIDATION');
      const oldName = curWarehouseId ? (await client.query<{ name: string }>('SELECT name FROM warehouses WHERE id=$1', [curWarehouseId])).rows[0]?.name ?? null : null;
      const all = (await client.query<{ roll_id: string; barcode: string; status: string; item_stage: string | null; warehouse_id: string | null }>(
        `SELECT fr.id AS roll_id, fr.barcode, fr.status, fi.fabric_stage AS item_stage, fr.warehouse_id
           FROM intake_dispatch_slip_lines l JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id LEFT JOIN fabric_items fi ON fi.id=fr.item_id
          WHERE l.slip_id=$1 FOR UPDATE OF fr`, [slipId])).rows;
      for (const x of all) {
        if (x.status !== 'AVAILABLE') bad(`التوب ${x.barcode} حالته ${x.status}؛ لا يمكن نقل الإرسالية`);
        await assertNoLaterMovements(x.roll_id, x.barcode);
        await checkStage(x.item_stage, d.warehouseId);
      }
      for (const x of all) {
        await client.query('UPDATE fabric_rolls SET warehouse_id=$3, location_id=$4, updated_at=now() WHERE id=$1 AND company_id=$2', [x.roll_id, companyId, d.warehouseId, d.locationId ?? null]);
        await client.query(
          `INSERT INTO inventory_movements(company_id, roll_id, movement_type, from_warehouse_id, to_warehouse_id, to_location_id, old_status, new_status, reference_type, reference_id, reference_no, notes, created_by_user_id)
           VALUES ($1,$2,'ADJUSTMENT',$3,$4,$5,'AVAILABLE','AVAILABLE','INTAKE_SLIP',$6,$7,$8,$9)`,
          [companyId, x.roll_id, x.warehouse_id, d.warehouseId, d.locationId ?? null, slipId, s.slip_no, `تعديل قبل الترحيل (المستودع): ${oldName ?? '—'} ← ${wh.name}. السبب: ${d.reason}`, userId]);
      }
      await client.query('UPDATE intake_dispatch_slips SET warehouse_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [slipId, companyId, d.warehouseId]);
      await client.query('UPDATE intake_operations SET warehouse_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [s.intake_operation_id, companyId, d.warehouseId]);
      audit.push({ field: 'warehouse', before: oldName, after: wh.name });
      curWarehouseId = d.warehouseId;
      changes.push('تغيير المستودع');
    }

    const repriceLine = async (lineId: string, unitPrice: unknown) => {
      if (unitPrice == null) return;
      await client.query(
        `UPDATE intake_dispatch_slip_lines l SET line_total=ROUND(l.unit_price * COALESCE(l.billable_qty, CASE WHEN l.price_basis='KG' THEN COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg) ELSE fr.length_m END), 2), updated_at=now()
           FROM fabric_rolls fr WHERE l.id=$1 AND fr.id=l.fabric_roll_id`, [lineId]);
    };
    for (const r of d.rolls) {
      const l = (await client.query(
        `SELECT l.id, l.unit_price, l.price_basis, fr.item_id, fr.color_id, l.billable_qty, fr.width_cm::float AS width_cm, fr.gsm::float AS gsm, fr.lot_no, fr.notes AS roll_notes, fr.id AS roll_id, fr.barcode, fr.status, fr.entry_basis, fr.length_m::float AS len, fr.actual_weight_kg::float AS actual_kg, COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg)::float AS kg, ${consumedLengthSql('fr')}::float AS consumed
           FROM intake_dispatch_slip_lines l JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id WHERE l.id=$1 AND l.slip_id=$2 FOR UPDATE OF fr`, [r.lineId, slipId])).rows[0];
      if (!l) bad('بند غير ضمن الإرسالية', 'VALIDATION');
      if (l.status !== 'AVAILABLE' && !posted) bad(`التوب ${l.barcode} حالته ${l.status}؛ لا يُعدَّل إلا المتاح`);
      if (posted && ((r.lengthM !== undefined && Math.abs(r.lengthM - Number(l.len)) >= 0.0005) || (r.weightKg !== undefined && Math.abs(r.weightKg - Number(l.kg)) >= 0.0005))) bad('الكميات لا تُعدَّل بعد الترحيل', 'VALIDATION');
      if ((r.itemId !== undefined && r.itemId !== l.item_id) || (r.colorId !== undefined && (r.colorId ?? null) !== (l.color_id ?? null))) {
        await assertNoLaterMovements(l.roll_id, l.barcode);
        const newItemId = r.itemId ?? l.item_id;
        const newColorId = r.colorId === undefined ? l.color_id : r.colorId;
        const item = (await client.query<{ id: string; name: string; fabric_stage: string | null }>('SELECT id, name, fabric_stage FROM fabric_items WHERE id=$1 AND company_id=$2', [newItemId, companyId])).rows[0];
        if (!item) bad('الخامة غير موجودة', 'VALIDATION');
        if (newColorId && !(await client.query('SELECT 1 FROM fabric_colors WHERE id=$1 AND (company_id=$2 OR company_id IS NULL)', [newColorId, companyId])).rows.length) bad('اللون غير موجود', 'VALIDATION');
        await checkStage(item.fabric_stage, curWarehouseId);
        const nameOf = async (itemId: string | null, colorId: string | null) => {
          const it = itemId ? (await client.query<{ name: string }>('SELECT name FROM fabric_items WHERE id=$1', [itemId])).rows[0]?.name : null;
          const co = colorId ? (await client.query<{ n: string }>("SELECT COALESCE(NULLIF(name_ar,''), color_code) AS n FROM fabric_colors WHERE id=$1", [colorId])).rows[0]?.n : null;
          return `${it ?? '—'} / ${co ?? 'بلا لون'}`;
        };
        const beforeName = await nameOf(l.item_id, l.color_id), afterName = await nameOf(newItemId, newColorId ?? null);
        await client.query('UPDATE fabric_rolls SET item_id=$3, color_id=$4, updated_at=now() WHERE id=$1 AND company_id=$2', [l.roll_id, companyId, newItemId, newColorId ?? null]);
        await client.query(
          `INSERT INTO inventory_movements(company_id, roll_id, movement_type, old_status, new_status, reference_type, reference_id, reference_no, notes, created_by_user_id)
           VALUES ($1,$2,'ADJUSTMENT','AVAILABLE','AVAILABLE','INTAKE_SLIP',$3,$4,$5,$6)`,
          [companyId, l.roll_id, slipId, s.slip_no, `تعديل قبل الترحيل (الخامة/اللون): ${beforeName} ← ${afterName}. السبب: ${d.reason}`, userId]);
        changes.push(`${l.barcode} الخامة/اللون`);
        rollAudit.push({ barcode: `${l.barcode}|الخامة/اللون`, before: beforeName, after: afterName });
      }
      const byWeight = l.entry_basis === 'WEIGHT';
      if (byWeight ? r.lengthM !== undefined : r.weightKg !== undefined) bad(`التوب ${l.barcode} مُدخل ${byWeight ? 'بالوزن' : 'بالمتر'}؛ عدّل ${byWeight ? 'الوزن' : 'الطول'} فقط`, 'VALIDATION');
      // خصائص لا تمسّ الكمية (عرض/GSM/لوط/ملاحظات): تُسجَّل بالسجل بالقيمة السابقة والجديدة، بلا حركة مخزون
      const attrs: Array<{ col: string; label: string; before: unknown; after: unknown; changed: boolean }> = [
        { col: 'width_cm', label: 'العرض (سم)', before: l.width_cm, after: r.widthCm, changed: r.widthCm !== undefined && (r.widthCm ?? null) !== (l.width_cm ?? null) },
        { col: 'gsm', label: 'GSM', before: l.gsm, after: r.gsm, changed: r.gsm !== undefined && (r.gsm ?? null) !== (l.gsm ?? null) },
        { col: 'lot_no', label: 'اللوط', before: l.lot_no, after: r.lotNo === undefined ? undefined : (r.lotNo || null), changed: r.lotNo !== undefined && ((r.lotNo || null) ?? null) !== (l.lot_no ?? null) },
        { col: 'notes', label: 'ملاحظات التوب', before: l.roll_notes, after: r.notes === undefined ? undefined : (r.notes || null), changed: r.notes !== undefined && ((r.notes || null) ?? null) !== (l.roll_notes ?? null) },
      ];
      for (const a of attrs.filter((x) => x.changed)) {
        await client.query(`UPDATE fabric_rolls SET ${a.col}=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [l.roll_id, companyId, a.after ?? null]);
        changes.push(`${l.barcode} ${a.label}`);
        rollAudit.push({ barcode: `${l.barcode}|${a.label}`, before: String(a.before ?? '—'), after: String(a.after ?? '—') });
      }
      if (r.actualWeightKg !== undefined && byWeight) bad(`التوب ${l.barcode} مُدخل بالوزن؛ عدّل الوزن فقط`, 'VALIDATION');
      if (r.actualWeightKg !== undefined && Math.abs(r.actualWeightKg - Number(l.actual_kg ?? 0)) >= 0.0005) {
        if (posted) bad('الكميات لا تُعدَّل بعد الترحيل', 'VALIDATION');
        if (limited) bad('كمية هذا النوع من الإرساليات لا تُعدَّل من هنا', 'VALIDATION');
        assertQuantityIntact(l);
        await client.query('UPDATE fabric_rolls SET actual_weight_kg=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [l.roll_id, companyId, r.actualWeightKg]);
        await client.query(
          `INSERT INTO inventory_movements(company_id, roll_id, movement_type, old_status, new_status, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id)
           VALUES ($1,$2,'ADJUSTMENT','AVAILABLE','AVAILABLE',$3,'INTAKE_SLIP',$4,$5,$6,$7)`,
          [companyId, l.roll_id, Math.round((r.actualWeightKg - Number(l.kg ?? 0)) * 1000) / 1000, slipId, s.slip_no, `تعديل قبل الترحيل (الوزن الفعلي): ${l.actual_kg ?? '—'} ← ${r.actualWeightKg}. السبب: ${d.reason}`, userId]);
        await repriceLine(r.lineId, l.unit_price);
        changes.push(`${l.barcode} الوزن الفعلي`);
        rollAudit.push({ barcode: `${l.barcode}|الوزن الفعلي`, before: l.actual_kg == null ? '—' : `${l.actual_kg} كغ`, after: `${r.actualWeightKg} كغ` });
      }
      const newVal = byWeight ? r.weightKg : r.lengthM; if (newVal === undefined) continue;
      if (extBatch && Math.abs(newVal - Number(byWeight ? l.kg : l.len)) >= 0.0005) { extEdits.push({ rollId: l.roll_id, value: newVal }); continue; }
      if (limited && Math.abs(newVal - Number(byWeight ? l.kg : l.len)) >= 0.0005) bad('كمية هذا النوع من الإرساليات لا تُعدَّل من هنا', 'VALIDATION');
      const oldVal = byWeight ? l.kg : l.len;
      if (Math.abs(newVal - Number(oldVal)) < 0.0005) continue;
      assertQuantityIntact(l);
      // توب الكيلو: رصيده المتاح للبيع والقص محفوظ في length_m، فيتبع الوزن
      if (byWeight) await client.query('UPDATE fabric_rolls SET actual_weight_kg=$3, length_m=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [l.roll_id, companyId, newVal]);
      else await client.query('UPDATE fabric_rolls SET length_m=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [l.roll_id, companyId, newVal]);
      await client.query(
        `INSERT INTO inventory_movements(company_id, roll_id, movement_type, old_status, new_status, reference_type, reference_id, reference_no, notes, created_by_user_id)
         VALUES ($1,$2,'ADJUSTMENT','AVAILABLE','AVAILABLE','INTAKE_SLIP',$3,$4,$5,$6)`,
        [companyId, l.roll_id, slipId, s.slip_no, `تعديل قبل الترحيل (${byWeight ? 'الوزن' : 'الطول'}): ${oldVal} ← ${newVal}. السبب: ${d.reason}`, userId]);
      await repriceLine(r.lineId, l.unit_price);
      changes.push(`${l.barcode}: ${oldVal}←${newVal}`);
      rollAudit.push({ barcode: l.barcode, before: `${oldVal} ${byWeight ? 'كغ' : 'م'}`, after: `${newVal} ${byWeight ? 'كغ' : 'م'}` });
      if (l.unit_price != null) audit.push({ field: 'lineTotal', before: `التوب ${l.barcode} (قبل)`, after: `أُعيد حساب الإجمالي` });
    }
    if (extBatch && (extEdits.length || removing.size || d.addRolls.length)) {
      const removeRollIds: string[] = [];
      for (const lineId of removing) {
        const r = (await client.query<{ roll_id: string }>('SELECT fabric_roll_id AS roll_id FROM intake_dispatch_slip_lines WHERE id=$1 AND slip_id=$2', [lineId, slipId])).rows[0];
        if (!r) bad('بند غير ضمن الإرسالية', 'VALIDATION');
        removeRollIds.push(r.roll_id);
      }
      const { editManufacturingReceiptRolls } = await import('./externalManufacturingLifecycle.js');
      const extAudit = await editManufacturingReceiptRolls(client, companyId, userId, {
        jobId: s.external_job_id, batchId: s.return_batch_id, slipId, slipNo: s.slip_no, warehouseId: s.slip_warehouse_id, reason: d.reason,
        edits: extEdits, removeRollIds,
        adds: d.addRolls.map((a) => ({ itemId: a.itemId, colorId: a.colorId ?? null, value: (a.weightKg ?? a.lengthM) as number, widthCm: a.widthCm ?? null, gsm: a.gsm ?? null, lotNo: a.lotNo || null, notes: a.notes || null })),
        excess: d.excess,
        userRole: opts.userRole,
      });
      for (const a of extAudit) { rollAudit.push(a.barcode.includes('|') ? a : { ...a }); changes.push(`${a.barcode.split('|')[0]} ${a.barcode.includes('|') ? a.barcode.split('|')[1] : 'تعديل الكمية'}`); }
    } else
    for (const lineId of removing) {
      const l = (await client.query<{ id: string; roll_id: string; barcode: string; status: string }>(
        `SELECT l.id, fr.id AS roll_id, fr.barcode, fr.status FROM intake_dispatch_slip_lines l JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id
          WHERE l.id=$1 AND l.slip_id=$2 FOR UPDATE OF fr`, [lineId, slipId])).rows[0];
      if (!l) bad('بند غير ضمن الإرسالية', 'VALIDATION');
      if (l.status !== 'AVAILABLE') bad(`التوب ${l.barcode} حالته ${l.status}؛ لا يُزال إلا المتاح`);
      await assertNoLaterMovements(l.roll_id, l.barcode);
      await client.query("UPDATE fabric_rolls SET status='INACTIVE', updated_at=now() WHERE id=$1 AND company_id=$2", [l.roll_id, companyId]);
      await client.query(
        `INSERT INTO inventory_movements(company_id, roll_id, movement_type, old_status, new_status, reference_type, reference_id, reference_no, notes, created_by_user_id)
         VALUES ($1,$2,'ADJUSTMENT','AVAILABLE','INACTIVE','INTAKE_SLIP',$3,$4,$5,$6)`,
        [companyId, l.roll_id, slipId, s.slip_no, `إزالة من الإرسالية قبل الترحيل. السبب: ${d.reason}`, userId]);
      await client.query('DELETE FROM intake_dispatch_slip_lines WHERE id=$1 AND slip_id=$2', [l.id, slipId]);
      changes.push(`إزالة ${l.barcode}`);
      rollAudit.push({ barcode: `${l.barcode}|إزالة من الإرسالية`, before: 'ضمن الإرسالية', after: 'أُزيل' });
    }
    if (d.addRolls.length && !extBatch) {
      const supplierNow = d.supplierId !== undefined ? d.supplierId : s.supplier_id;
      const loc = (await client.query<{ location_id: string | null }>(
        `SELECT fr.location_id FROM intake_dispatch_slip_lines l JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id WHERE l.slip_id=$1 ORDER BY l.id LIMIT 1`, [slipId])).rows[0]?.location_id ?? null;
      for (const a of d.addRolls) {
        if ((a.lengthM === undefined) === (a.weightKg === undefined)) bad('حدّد الطول أو الوزن للتوب الجديد (أحدهما فقط)', 'VALIDATION');
        const item = (await client.query<{ fabric_stage: string | null; name: string }>('SELECT fabric_stage, name FROM fabric_items WHERE id=$1 AND company_id=$2', [a.itemId, companyId])).rows[0];
        if (!item) bad('الخامة غير موجودة', 'VALIDATION');
        if (a.colorId && !(await client.query('SELECT 1 FROM fabric_colors WHERE id=$1 AND (company_id=$2 OR company_id IS NULL)', [a.colorId, companyId])).rows.length) bad('اللون غير موجود', 'VALIDATION');
        if (a.variantId && !(await client.query('SELECT 1 FROM fabric_item_variants WHERE id=$1 AND item_id=$2 AND company_id=$3', [a.variantId, a.itemId, companyId])).rows.length) bad('تعريف الصنف لا يتبع الخامة المختارة', 'VALIDATION');
        await checkStage(item.fabric_stage, curWarehouseId);
        const byWeight = a.weightKg !== undefined;
        const lengthM = byWeight ? a.weightKg! : a.lengthM!;
        const barcode = await generateBarcode(client, companyId);
        const calc = byWeight ? null : calcWeight(lengthM, a.widthCm ?? null, a.gsm ?? null);
        const ins = (await client.query<{ id: string }>(
          `INSERT INTO fabric_rolls (company_id, barcode, item_id, color_id, supplier_id, warehouse_id, location_id, length_m, width_cm, gsm,
              calculated_weight_kg, actual_weight_kg, lot_no, notes, created_by_user_id, intake_operation_id, entry_basis, variant_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
          [companyId, barcode, a.itemId, a.colorId ?? null, supplierNow ?? null, curWarehouseId, loc, lengthM, a.widthCm ?? null, a.gsm ?? null,
            calc, byWeight ? a.weightKg : null, a.lotNo || null, a.notes || null, userId, s.intake_operation_id, byWeight ? 'WEIGHT' : 'LENGTH', a.variantId ?? null])).rows[0];
        await client.query(
          `INSERT INTO inventory_movements(company_id, roll_id, movement_type, to_warehouse_id, to_location_id, new_status, notes, created_by_user_id, reference_type, reference_id, reference_no)
           VALUES ($1,$2,'MANUAL_CREATE',$3,$4,'AVAILABLE',$5,$6,'INTAKE_OPERATION',$7,$8)`,
          [companyId, ins.id, curWarehouseId, loc, `أُضيف لإرسالية ${s.slip_no} قبل الترحيل. السبب: ${d.reason}`, userId, s.intake_operation_id, opMeta?.order_no ?? null]);
        await client.query('INSERT INTO intake_dispatch_slip_lines (slip_id, fabric_roll_id) VALUES ($1,$2)', [slipId, ins.id]);
        changes.push(`إضافة ${barcode}`);
        rollAudit.push({ barcode: `${barcode}|إضافة للإرسالية`, before: '—', after: `${item.name} — ${lengthM} ${byWeight ? 'كغ' : 'م'}` });
      }
    }
    if (!changes.length) bad('لا توجد تغييرات', 'VALIDATION');
    const before: Record<string, unknown> = {}, after: Record<string, unknown> = {};
    for (const a of audit.filter((x) => x.field !== 'lineTotal')) { before[a.field] = a.before; after[a.field] = a.after; }
    for (const r of rollAudit) { before[`roll:${r.barcode}`] = r.before; after[`roll:${r.barcode}`] = r.after; }
    await insertAuditLog(client, { companyId, userId, action: 'INTAKE_SLIP_EDITED', entityType: 'intake_slip', entityId: slipId, details: { slipNo: s.slip_no, reason: d.reason, before, after, priceRecalculated: audit.some((x) => x.field === 'lineTotal') } });
    await client.query('COMMIT');
    return { changed: changes.length, changes };
  } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; } finally { client.release(); }
}

/** سجل العمليات لإرسالية: الإنشاء + كل حدث مسجّل (تعديل/إلغاء/ترحيل) بتفاصيله المفهومة، مرتّباً زمنياً. الأسعار تُخفى لمن لا يملك صلاحية مالية. */
export async function getSlipHistory(pool: Pool, companyId: string, slipId: string, opts: { showPrices: boolean }) {
  const slip = (await pool.query(
    `SELECT s.id, s.slip_no, s.created_at, s.movement_date::text AS movement_date, COALESCE(NULLIF(btrim(u.full_name),''), u.username) AS creator
       FROM intake_dispatch_slips s LEFT JOIN users u ON u.id = s.created_by_user_id WHERE s.id=$1 AND s.company_id=$2`, [slipId, companyId])).rows[0];
  if (!slip) throw Object.assign(new Error('الإرسالية غير موجودة'), { code: 'NOT_FOUND' });
  const trail = await getAuditTrail(pool, companyId, [{ type: 'intake_slip', id: slipId }]);
  const entries = [
    { id: 'created', at: new Date(slip.created_at).toISOString(), label: 'إنشاء الإرسالية', userName: slip.creator ?? null, reason: null as string | null, summary: `تاريخ الحركة: ${slip.movement_date}`, changes: [] as Array<{ label: string; before: string; after: string }> },
    ...trail.map((t) => ({ id: t.id, at: t.at, label: t.label, userName: t.userName, reason: t.reason, summary: t.summary,
      changes: t.changes.filter((c) => opts.showPrices || !/price|total|amount|cost/i.test(c.field)).map((c) => ({ label: c.label, before: c.before, after: c.after })) })),
  ];
  return entries.sort((a, b) => a.at.localeCompare(b.at));
}
