import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { insertAuditLog } from './auditLogService.js';
import { getAuditTrail } from './auditTrailService.js';
import { insertChildRoll, splitProportional, type RollRow } from './stockCutService.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { todayYmd } from '../utils/businessDate.js';

type Db = Pick<PoolClient, 'query'>;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const EPS = 0.0005;
const err = (message: string, code = 'VALIDATION') => Object.assign(new Error(message), { code });

export const RESULT_LABELS: Record<string, string> = {
  OK: 'سليم دون تعديل', OK_TRIMMED: 'سليم بعد إزالة الأجزاء المعيبة', SPLIT: 'تقسيم إلى أجزاء صالحة', SECOND_GRADE: 'درجة ثانية',
  DEFECTIVE: 'معيب بالكامل', REWORK: 'يحتاج إعادة معالجة أو مصنعية', PENDING_DECISION: 'بانتظار قرار الإدارة',
};
export const FATE_LABELS: Record<string, string> = {
  REMNANT: 'بواقي قماش قابلة للبيع', SECOND_GRADE: 'درجة ثانية', SCRAP_PENDING: 'تالف بانتظار الإعدام', REWORK: 'إعادة معالجة', PENDING_DECISION: 'بانتظار قرار الإدارة',
};
export const RESPONSIBLE_LABELS: Record<string, string> = {
  SUPPLIER: 'المورد', DYEHOUSE: 'المصبغة', FACTORY: 'المصنع', STOCK: 'المخزون', CUSTOMER: 'العميل', OTHER: 'جهة أخرى', UNSPECIFIED: 'غير محددة',
};
export const SOURCE_LABELS: Record<string, string> = {
  PURCHASE_INVOICE: 'فاتورة شراء', STOCK_INTAKE: 'إدخال مخزون', CUSTOMER_RETURN: 'مرتجع عميل', EXTERNAL_RECEIPT: 'استلام مصنعية خارجية',
  LEGACY_EXTERNAL: 'استلام مصنعية قديمة', ITEM_CREATION: 'إنشاء مادة جديدة', EXISTING_STOCK: 'مخزون موجود مسبقاً',
};
const DEFAULT_DEFECTS: Array<[string, string]> = [
  ['KNITTING', 'عيب حياكة'], ['DYEING', 'عيب صباغة'], ['FINISHING', 'عيب تجهيز'], ['TEAR', 'تمزق أو قطع'], ['STAIN', 'بقع أو اتساخ'], ['COLOR_DIFF', 'اختلاف لون'], ['OTHER', 'عيب آخر'],
];

const fateEnum = z.enum(['REMNANT', 'SECOND_GRADE', 'SCRAP_PENDING', 'REWORK', 'PENDING_DECISION']);
const responsibleEnum = z.enum(['SUPPLIER', 'DYEHOUSE', 'FACTORY', 'STOCK', 'CUSTOMER', 'OTHER', 'UNSPECIFIED']);

// ───────────────────────── أنواع العيوب ─────────────────────────
export async function listDefectTypes(db: Db, companyId: string, includeInactive = false) {
  const n = (await db.query('SELECT count(*)::int AS n FROM inspection_defect_types WHERE company_id=$1', [companyId])).rows[0].n;
  if (!n) {
    for (const [i, [code, name]] of DEFAULT_DEFECTS.entries()) {
      await db.query('INSERT INTO inspection_defect_types (company_id, code, name_ar, sort_order) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [companyId, code, name, (i + 1) * 10]);
    }
  }
  return (await db.query(
    `SELECT id, code, name_ar, is_active, sort_order FROM inspection_defect_types WHERE company_id=$1 AND ($2 OR is_active) ORDER BY sort_order, name_ar`, [companyId, includeInactive])).rows;
}
export async function saveDefectType(client: Db, companyId: string, userId: string | null, raw: unknown) {
  const d = z.object({ id: z.string().uuid().optional(), nameAr: z.string().trim().min(2).max(80), isActive: z.boolean().optional(), sortOrder: z.number().int().optional() }).strict().parse(raw);
  if (d.id) {
    const r = await client.query('UPDATE inspection_defect_types SET name_ar=$3, is_active=COALESCE($4,is_active), sort_order=COALESCE($5,sort_order) WHERE id=$1 AND company_id=$2 RETURNING id', [d.id, companyId, d.nameAr, d.isActive ?? null, d.sortOrder ?? null]);
    if (!r.rows.length) throw err('نوع العيب غير موجود', 'NOT_FOUND');
    await insertAuditLog(client as PoolClient, { companyId, userId, action: 'INSPECTION_RECEIPT_EDITED', entityType: 'inspection_settings', entityId: d.id, details: { text: `تعديل نوع العيب: ${d.nameAr}` } });
    return { id: d.id };
  }
  await listDefectTypes(client, companyId);
  const code = 'C' + Date.now().toString(36).toUpperCase();
  const r = await client.query('INSERT INTO inspection_defect_types (company_id, code, name_ar, sort_order) VALUES ($1,$2,$3,$4) RETURNING id', [companyId, code, d.nameAr, d.sortOrder ?? 200]);
  return { id: r.rows[0].id as string };
}

// ───────────────────────── مصدر التوب ─────────────────────────
export async function describeRollSource(db: Db, companyId: string, rollId: string): Promise<{ type: string; docNo: string | null; docId: string | null }> {
  const r = (await db.query(
    `SELECT fr.purchase_invoice_id, fr.purchase_invoice_no, fr.intake_operation_id, fr.opening_balance_id, io.action_type, io.order_no,
            (SELECT l.id FROM external_job_return_lines l WHERE l.company_id=fr.company_id AND l.result_roll_id=fr.id LIMIT 1) AS ext_line
       FROM fabric_rolls fr LEFT JOIN intake_operations io ON io.id=fr.intake_operation_id WHERE fr.id=$1 AND fr.company_id=$2`, [rollId, companyId])).rows[0];
  if (!r) throw err('التوب غير موجود', 'NOT_FOUND');
  if (r.ext_line) {
    const j = (await db.query(`SELECT j.id, j.job_no FROM external_job_return_lines l JOIN external_job_return_batches b ON b.id=l.batch_id JOIN external_jobs j ON j.id=b.job_id WHERE l.id=$1 LIMIT 1`, [r.ext_line]).catch(() => ({ rows: [] as Array<{ id: string; job_no: string }> }))).rows[0];
    const legacy = j ? /^LX/.test(j.job_no) : false;
    return { type: legacy ? 'LEGACY_EXTERNAL' : 'EXTERNAL_RECEIPT', docNo: j?.job_no ?? null, docId: j?.id ?? null };
  }
  if (r.intake_operation_id) {
    const t = r.action_type === 'RETURN' ? 'CUSTOMER_RETURN' : r.action_type === 'PURCHASE' ? 'PURCHASE_INVOICE' : 'STOCK_INTAKE';
    return { type: t, docNo: r.order_no, docId: r.intake_operation_id };
  }
  if (r.purchase_invoice_id) return { type: 'PURCHASE_INVOICE', docNo: r.purchase_invoice_no ?? null, docId: r.purchase_invoice_id };
  if (r.opening_balance_id) return { type: 'EXISTING_STOCK', docNo: null, docId: r.opening_balance_id };
  return { type: 'EXISTING_STOCK', docNo: null, docId: null };
}

// ───────────────────────── الإرسال إلى الفحص ─────────────────────────
export const sendSchema = z.object({
  movementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  reason: z.string().trim().max(300).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  requestKey: z.string().trim().min(8).max(80).optional().nullable(),
  /** مصدر الإرسالية إن كان معروفاً من الشاشة (مثلاً من استلام فاتورة شراء)؛ وإلا يُستنتج من كل توب. */
  rolls: z.array(z.string().uuid()).min(1).max(300),
}).strict();

export async function createInspectionDispatch(client: PoolClient, companyId: string, userId: string | null, raw: unknown, opts: { warehouseScope?: string[] | null } = {}) {
  const p = sendSchema.safeParse(raw);
  if (!p.success) throw Object.assign(new Error('بيانات الإرسال إلى الفحص غير صالحة'), { code: 'VALIDATION', details: p.error.flatten() });
  const d = p.data;
  const movementDate = d.movementDate || todayYmd();
  if (movementDate > todayYmd()) throw err('تاريخ الحركة لا يكون في المستقبل');
  if (new Set(d.rolls).size !== d.rolls.length) throw err('توب مكرر ضمن الإرسالية');
  if (d.requestKey) {
    const ex = (await client.query('SELECT id, dispatch_no FROM inspection_dispatches WHERE company_id=$1 AND request_key=$2', [companyId, d.requestKey])).rows[0];
    if (ex) return { id: ex.id as string, dispatchNo: ex.dispatch_no as string, duplicate: true };
  }
  const rolls = (await client.query(
    `SELECT id, barcode, status, length_m::float AS len, COALESCE(actual_weight_kg, calculated_weight_kg)::float AS kg, warehouse_id, location_id, inspection_hold_ref, entry_basis
       FROM fabric_rolls WHERE company_id=$1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`, [companyId, d.rolls])).rows;
  if (rolls.length !== d.rolls.length) throw err('بعض الأتواب غير موجودة', 'NOT_FOUND');
  for (const r of rolls) {
    if (opts.warehouseScope && !opts.warehouseScope.includes(String(r.warehouse_id).toLowerCase())) throw err(`التوب ${r.barcode}: مستودعه غير مخصّص لحسابك`);
    if (r.inspection_hold_ref) throw err(`التوب ${r.barcode}: تحت حجز فحص/جودة قائم (${r.inspection_hold_ref})`, 'INVALID_STOCK');
    if (r.status === 'RESERVED') throw err(`التوب ${r.barcode}: محجوز لعميل/مسودة — راجع الحجز أولاً (لا يُحرَّر تلقائياً)`, 'INVALID_STOCK');
    if (r.status !== 'AVAILABLE') throw err(`التوب ${r.barcode}: حالته ${r.status} وليس متاحاً للإرسال إلى الفحص`, 'INVALID_STOCK');
    if (!(r.len > EPS)) throw err(`التوب ${r.barcode}: لا يوجد رصيد`);
    const open = await client.query(`SELECT 1 FROM inspection_dispatch_lines WHERE roll_id=$1 AND line_status NOT IN ('RETURNED','CANCELLED') LIMIT 1`, [r.id]);
    if (open.rows.length) throw err(`التوب ${r.barcode}: موجود في إرسالية فحص مفتوحة`, 'INVALID_STOCK');
  }
  const dispatchNo = await generateSequentialDocumentNo(client, companyId, 'INSPECTION_DISPATCH');
  const disp = (await client.query<{ id: string }>(
    `INSERT INTO inspection_dispatches (company_id, dispatch_no, movement_date, reason, notes, request_key, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [companyId, dispatchNo, movementDate, d.reason ?? null, d.notes ?? null, d.requestKey ?? null, userId])).rows[0];
  const sources: Record<string, number> = {};
  for (const r of rolls) {
    const src = await describeRollSource(client, companyId, r.id);
    sources[SOURCE_LABELS[src.type] ?? src.type] = (sources[SOURCE_LABELS[src.type] ?? src.type] ?? 0) + 1;
    await client.query(
      `INSERT INTO inspection_dispatch_lines (dispatch_id, company_id, roll_id, barcode, source_type, source_doc_no, source_doc_id, length_sent_m, weight_sent_kg, warehouse_id, location_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [disp.id, companyId, r.id, r.barcode, src.type, src.docNo, src.docId, r.len, r.kg, r.warehouse_id, r.location_id]);
    await client.query('UPDATE fabric_rolls SET inspection_hold_ref=$3, inspection_hold_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2', [r.id, companyId, dispatchNo]);
    await client.query(
      `INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
       VALUES ($1,$2,'STATUS_CHANGE','AVAILABLE','AVAILABLE',0,'INSPECTION',$3,$4,$5,$6)`, [companyId, r.id, disp.id, dispatchNo, `إرسال إلى الفحص والجودة ${dispatchNo} — عهدة الفحص (غير متاح للبيع/الحجز/النقل)`, userId]);
  }
  const totalM = round3(rolls.reduce((a, r) => a + r.len, 0));
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_SENT', entityType: 'inspection_dispatch', entityId: disp.id,
    details: { dispatchNo, reason: d.reason ?? null, text: `${rolls.length} توب — ${totalM} م — المصدر: ${Object.entries(sources).map(([k, v]) => `${k} (${v})`).join('، ')} — تاريخ الحركة ${movementDate}` } });
  return { id: disp.id, dispatchNo, duplicate: false };
}

export async function voidInspectionDispatch(client: PoolClient, companyId: string, userId: string | null, id: string, reason: string) {
  if (reason.trim().length < 3) throw err('سبب الإلغاء مطلوب');
  const h = (await client.query('SELECT dispatch_no, status FROM inspection_dispatches WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId])).rows[0];
  if (!h) throw err('الإرسالية غير موجودة', 'NOT_FOUND');
  if (h.status === 'VOID') throw err('الإرسالية ملغاة مسبقاً', 'INVALID_STATE');
  const lines = (await client.query(`SELECT id, roll_id, barcode, line_status FROM inspection_dispatch_lines WHERE dispatch_id=$1`, [id])).rows;
  if (lines.some((l) => l.line_status !== 'SENT')) throw err('لا يمكن الإلغاء: بدأ قسم الفحص باستلام/فحص أتواب من هذه الإرسالية', 'INVALID_STATE');
  for (const l of lines) {
    await client.query(`UPDATE inspection_dispatch_lines SET line_status='CANCELLED' WHERE id=$1`, [l.id]);
    await client.query('UPDATE fabric_rolls SET inspection_hold_ref=NULL, inspection_hold_at=NULL, updated_at=now() WHERE id=$1 AND company_id=$2 AND inspection_hold_ref=$3', [l.roll_id, companyId, h.dispatch_no]);
    await client.query(`INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
      VALUES ($1,$2,'STATUS_CHANGE','AVAILABLE','AVAILABLE',0,'INSPECTION',$3,$4,$5,$6)`, [companyId, l.roll_id, id, h.dispatch_no, `إلغاء إرسالية الفحص ${h.dispatch_no}: عودة التوب للمخزون. السبب: ${reason}`, userId]);
  }
  await client.query(`UPDATE inspection_dispatches SET status='VOID', updated_at=now() WHERE id=$1`, [id]);
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_SEND_VOIDED', entityType: 'inspection_dispatch', entityId: id, details: { dispatchNo: h.dispatch_no, reason } });
}

// ───────────────────────── استلام قسم الفحص ─────────────────────────
export async function receiveInspectionLines(client: PoolClient, companyId: string, userId: string | null, dispatchId: string, raw: unknown) {
  const d = z.object({ all: z.boolean().optional(), lineIds: z.array(z.string().uuid()).optional(), barcodes: z.array(z.string().trim().min(1)).optional() }).strict().parse(raw);
  const h = (await client.query('SELECT dispatch_no, status FROM inspection_dispatches WHERE id=$1 AND company_id=$2 FOR UPDATE', [dispatchId, companyId])).rows[0];
  if (!h) throw err('الإرسالية غير موجودة', 'NOT_FOUND');
  if (h.status === 'VOID' || h.status === 'CLOSED') throw err('الإرسالية ملغاة أو مغلقة', 'INVALID_STATE');
  const lines = (await client.query(`SELECT id, barcode, line_status FROM inspection_dispatch_lines WHERE dispatch_id=$1 ORDER BY barcode`, [dispatchId])).rows;
  let pick = d.all ? lines : lines.filter((l) => d.lineIds?.includes(l.id) || d.barcodes?.some((b) => b.toUpperCase() === String(l.barcode).toUpperCase()));
  if (!pick.length) throw err('لم يُحدَّد أي توب من هذه الإرسالية (تحقق من الباركود)');
  const already = pick.filter((l) => l.line_status !== 'SENT');
  if (already.length && !d.all) throw err(`مستلم سابقاً: ${already.map((l) => l.barcode).join('، ')}`, 'INVALID_STATE');
  pick = pick.filter((l) => l.line_status === 'SENT');
  if (!pick.length) throw err('كل الأتواب مستلمة سابقاً', 'INVALID_STATE');
  await client.query(`UPDATE inspection_dispatch_lines SET line_status='RECEIVED', received_at=now(), received_by_user_id=$2 WHERE id = ANY($1::uuid[])`, [pick.map((l) => l.id), userId]);
  await client.query(`UPDATE inspection_dispatches SET status='IN_PROGRESS', updated_at=now() WHERE id=$1`, [dispatchId]);
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_RECEIVED', entityType: 'inspection_dispatch', entityId: dispatchId,
    details: { dispatchNo: h.dispatch_no, text: `استلام ${pick.length} توب: ${pick.map((l) => l.barcode).join('، ')}` } });
  return { received: pick.length };
}

// ───────────────────────── تسجيل نتيجة الفحص ─────────────────────────
export const resultSchema = z.object({
  resultCode: z.enum(['OK', 'OK_TRIMMED', 'SPLIT', 'SECOND_GRADE', 'DEFECTIVE', 'REWORK', 'PENDING_DECISION']),
  lengthAfterM: z.coerce.number().nonnegative().optional(),
  goodPieces: z.array(z.coerce.number().positive()).max(20).optional(),
  defectLengthM: z.coerce.number().nonnegative().optional(),
  weightAfterKg: z.coerce.number().positive().optional(),
  defectTypeId: z.string().uuid().optional().nullable(),
  responsible: responsibleEnum.optional(),
  defectFate: fateEnum.optional(),
  notes: z.string().trim().max(500).optional().nullable(),
}).strict();

type PlannedPiece = { kind: 'GOOD' | 'DEFECT'; length: number; fate: string | null; isOriginal: boolean };

/** يخطّط قطع نتيجة الفحص. دالة صِرفة قابلة للاختبار: تتحقق من مجموع الصالح+المعيب مقابل الطول الأصلي وتحسب الفرق. */
export function planInspectionResult(lengthM: number, d: z.infer<typeof resultSchema>): { pieces: PlannedPiece[]; varianceM: number; defectM: number; defectPct: number } {
  const L = round3(lengthM);
  const needFate = (m: string) => { if (!d.defectFate) throw err(`حدّد مصير الأمتار/القطعة المعيبة ${m}`); return d.defectFate; };
  let pieces: PlannedPiece[] = [];
  let defectM = 0;
  switch (d.resultCode) {
    case 'OK':
      pieces = [{ kind: 'GOOD', length: L, fate: null, isOriginal: true }];
      break;
    case 'OK_TRIMMED': {
      if (d.lengthAfterM === undefined) throw err('أدخل الطول بعد الفحص');
      const la = round3(d.lengthAfterM);
      if (la >= L - EPS) throw err('الطول بعد الفحص يجب أن يكون أقل من الطول المستلم (وإلا فالنتيجة «سليم دون تعديل»)');
      defectM = round3(d.defectLengthM ?? L - la);
      if (!(defectM > EPS)) throw err('أدخل الأمتار المعيبة المقصوصة');
      if (la <= EPS) {
        pieces = [{ kind: 'DEFECT', length: defectM, fate: needFate('المقصوصة'), isOriginal: true }];
      } else {
        pieces = [{ kind: 'GOOD', length: la, fate: null, isOriginal: true }, { kind: 'DEFECT', length: defectM, fate: needFate('المقصوصة'), isOriginal: false }];
      }
      break;
    }
    case 'SPLIT': {
      const good = (d.goodPieces ?? []).map(round3);
      if (good.length < 2) throw err('التقسيم يتطلب قطعتين صالحتين على الأقل');
      defectM = round3(d.defectLengthM ?? 0);
      pieces = good.map((g, i) => ({ kind: 'GOOD' as const, length: g, fate: null, isOriginal: i === 0 }));
      if (defectM > EPS) pieces.push({ kind: 'DEFECT', length: defectM, fate: needFate('المقصوصة'), isOriginal: false });
      break;
    }
    case 'SECOND_GRADE':
      pieces = [{ kind: 'DEFECT', length: L, fate: 'SECOND_GRADE', isOriginal: true }];
      break;
    case 'DEFECTIVE':
      defectM = L;
      pieces = [{ kind: 'DEFECT', length: L, fate: d.defectFate ?? 'PENDING_DECISION', isOriginal: true }];
      break;
    case 'REWORK':
      defectM = 0;
      pieces = [{ kind: 'DEFECT', length: L, fate: 'REWORK', isOriginal: true }];
      break;
    case 'PENDING_DECISION':
      pieces = [{ kind: 'DEFECT', length: L, fate: 'PENDING_DECISION', isOriginal: true }];
      break;
  }
  const sum = round3(pieces.reduce((a, p) => a + p.length, 0));
  if (sum > L + EPS) throw err(`مجموع الأجزاء (${sum} م) أكبر من الطول المستلم (${L} م)`);
  const varianceM = round3(L - sum);
  if (d.resultCode === 'DEFECTIVE') defectM = L;
  const defectPct = L > 0 ? Math.round((defectM / L) * 100000) / 1000 : 0;
  return { pieces, varianceM, defectM, defectPct };
}

const DISPOSITION_BY_FATE: Record<string, string> = { REMNANT: 'REMNANT', SECOND_GRADE: 'SECOND_GRADE', SCRAP_PENDING: 'SCRAP_PENDING', REWORK: 'REWORK', PENDING_DECISION: 'PENDING_DECISION' };

export async function recordInspectionResult(client: PoolClient, companyId: string, userId: string | null, lineId: string, raw: unknown) {
  const p = resultSchema.safeParse(raw);
  if (!p.success) throw Object.assign(new Error('بيانات نتيجة الفحص غير صالحة'), { code: 'VALIDATION', details: p.error.flatten() });
  const d = p.data;
  const line = (await client.query(
    `SELECT l.*, h.dispatch_no, h.status AS dispatch_status FROM inspection_dispatch_lines l JOIN inspection_dispatches h ON h.id=l.dispatch_id WHERE l.id=$1 AND l.company_id=$2 FOR UPDATE OF l`, [lineId, companyId])).rows[0];
  if (!line) throw err('بند الفحص غير موجود', 'NOT_FOUND');
  if (line.line_status === 'SENT') throw err(`التوب ${line.barcode}: لم يُستلم بعد في قسم الفحص — أكّد الاستلام أولاً`, 'INVALID_STATE');
  if (line.line_status !== 'RECEIVED') throw err(`التوب ${line.barcode}: سُجّلت له نتيجة سابقاً — استخدم «إلغاء النتيجة للتصحيح» قبل التعديل`, 'INVALID_STATE');
  const roll = (await client.query<RollRow>(
    `SELECT id, barcode, item_id, color_id, variant_id, supplier_id, warehouse_id, location_id, length_m, width_cm, gsm, calculated_weight_kg, actual_weight_kg, unit_cost, currency_code, batch_no,
            container_no, purchase_invoice_no, supplier_roll_ref, status, lot_no, entry_basis, purchase_invoice_id, purchase_invoice_line_id, intake_operation_id, import_batch_id, opening_balance_id, notes
       FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`, [line.roll_id, companyId])).rows[0];
  if (!roll) throw err('التوب غير موجود', 'NOT_FOUND');
  const L = round3(Number(roll.length_m));
  if (Math.abs(L - Number(line.length_sent_m)) > EPS) throw err(`التوب ${roll.barcode}: تغيّر طوله منذ الإرسال (${line.length_sent_m} ← ${L}) — راجع الحركات قبل تسجيل النتيجة`, 'INVALID_STATE');
  const needsSplitRoll = d.resultCode === 'OK_TRIMMED' || d.resultCode === 'SPLIT';
  if (needsSplitRoll && roll.entry_basis === 'WEIGHT') throw err(`التوب ${roll.barcode}: مُدخل بالوزن — لا يُقصّ/يُقسَّم بالفحص`);
  if (d.defectTypeId) {
    const t = await client.query('SELECT 1 FROM inspection_defect_types WHERE id=$1 AND company_id=$2 AND is_active', [d.defectTypeId, companyId]);
    if (!t.rows.length) throw err('نوع العيب غير موجود أو غير فعّال');
  }
  const plan = planInspectionResult(L, d);
  const hasDefect = plan.pieces.some((x) => x.kind === 'DEFECT' && d.resultCode !== 'SECOND_GRADE');
  if (hasDefect && !d.defectTypeId && !['PENDING_DECISION', 'REWORK'].includes(d.resultCode)) throw err('حدّد نوع العيب');
  const total = roll.actual_weight_kg !== null ? Number(roll.actual_weight_kg) : roll.calculated_weight_kg !== null ? Number(roll.calculated_weight_kg) : null;
  const lengths = plan.pieces.map((x) => x.length);
  let weights: Array<number | null>;
  if (d.weightAfterKg !== undefined && total !== null && plan.pieces.length === 2 && d.resultCode === 'OK_TRIMMED') weights = [round3(d.weightAfterKg), round3(total - d.weightAfterKg)];
  else if (d.weightAfterKg !== undefined && plan.pieces.length === 1) weights = [round3(d.weightAfterKg)];
  else weights = splitProportional(total, lengths);
  if (weights.some((w) => w !== null && w < 0)) throw err('الوزن بعد الفحص أكبر من الوزن الأصلي');
  const useActual = roll.actual_weight_kg !== null;
  const wActual = useActual ? weights : weights.map(() => null);
  const wCalc = !useActual && roll.calculated_weight_kg !== null ? weights : (roll.calculated_weight_kg !== null ? splitProportional(Number(roll.calculated_weight_kg), lengths) : weights.map(() => null));

  // تحديث التوب الأصلي (يحتفظ بباركوده) ثم إنشاء الأجزاء الإضافية بباركودات محجوزة الآن (قبل أي طباعة)
  const first = plan.pieces[0];
  const dispo = (pc: PlannedPiece) => (pc.kind === 'GOOD' ? 'GOOD' : DISPOSITION_BY_FATE[pc.fate ?? 'PENDING_DECISION']);
  const gradeOf = (disposition: string) =>
    disposition === 'SECOND_GRADE' ? 'SECOND_GRADE'
      : disposition === 'SCRAP_PENDING' || disposition === 'SCRAPPED' ? 'SCRAP'
        : disposition === 'REWORK' ? 'REWORK'
          : disposition === 'PENDING_DECISION' || disposition === 'DEFECTIVE' ? 'DEFECTIVE'
            : 'FIRST';
  const firstDispo = dispo(first);
  await client.query(
    `UPDATE fabric_rolls SET length_m=$3, actual_weight_kg=$4, calculated_weight_kg=$5, inspection_disposition=$6, quality_grade=$7, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [roll.id, companyId, first.length, wActual[0], wCalc[0], firstDispo, gradeOf(firstDispo)]);
  if (Math.abs(first.length - L) > EPS) {
    await client.query(`INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
      VALUES ($1,$2,'CUT','AVAILABLE','AVAILABLE',$3,'INSPECTION',$4,$5,$6,$7)`, [companyId, roll.id, round3(first.length - L), line.dispatch_id, line.dispatch_no, `فحص ${line.dispatch_no}: ${L} م ← ${first.length} م (${RESULT_LABELS[d.resultCode]})`, userId]);
  }
  await client.query(`INSERT INTO inspection_result_pieces (line_id, company_id, roll_id, barcode, seq, kind, is_original, length_m, weight_kg, fate) VALUES ($1,$2,$3,$4,1,$5,true,$6,$7,$8)`,
    [lineId, companyId, roll.id, roll.barcode, first.kind, first.length, wActual[0] ?? wCalc[0], first.fate]);
  const created: string[] = [];
  for (let i = 1; i < plan.pieces.length; i++) {
    const pc = plan.pieces[i];
    const child = await insertChildRoll(client, companyId, userId, roll, {
      length: pc.length, wActual: wActual[i], wCalc: wCalc[i], note: `قطعة ${pc.kind === 'GOOD' ? 'صالحة' : 'معيبة'} من فحص ${line.dispatch_no} للتوب ${roll.barcode}`,
      hold: line.dispatch_no, disposition: dispo(pc),
    });
    created.push(child.barcode);
    await client.query(`INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
      VALUES ($1,$2,'CUT',NULL,'AVAILABLE',$3,'INSPECTION',$4,$5,$6,$7)`, [companyId, child.id, pc.length, line.dispatch_id, line.dispatch_no, `قطعة من فحص ${line.dispatch_no} للتوب ${roll.barcode} بطول ${pc.length} م`, userId]);
    await client.query(`INSERT INTO inspection_result_pieces (line_id, company_id, roll_id, barcode, seq, kind, is_original, length_m, weight_kg, fate) VALUES ($1,$2,$3,$4,$5,$6,false,$7,$8,$9)`,
      [lineId, companyId, child.id, child.barcode, i + 1, pc.kind, pc.length, wActual[i] ?? wCalc[i], pc.fate]);
  }
  const goodM = round3(plan.pieces.filter((x) => x.kind === 'GOOD').reduce((a, b) => a + b.length, 0));
  const defectM = d.resultCode === 'SECOND_GRADE' ? 0 : round3(plan.pieces.filter((x) => x.kind === 'DEFECT' && d.resultCode !== 'REWORK' && d.resultCode !== 'PENDING_DECISION').reduce((a, b) => a + b.length, 0));
  const pct = L > 0 ? Math.round((defectM / L) * 100000) / 1000 : 0;
  const mainFate = plan.pieces.find((x) => x.kind === 'DEFECT')?.fate ?? null;
  await client.query(
    `UPDATE inspection_dispatch_lines SET line_status='INSPECTED', result_code=$2, length_after_m=$3, weight_after_kg=$4, defect_length_m=$5, defect_type_id=$6, responsible_party=$7, defect_fate=$8,
            variance_m=$9, defect_pct=$10, result_notes=$11, inspected_at=now(), inspected_by_user_id=$12 WHERE id=$1`,
    [lineId, d.resultCode, goodM, weights.filter((w) => w !== null).length ? round3(plan.pieces.reduce((a, pc, i) => a + (pc.kind === 'GOOD' ? Number(weights[i] ?? 0) : 0), 0)) : null,
      defectM, d.defectTypeId ?? null, d.responsible ?? null, mainFate, plan.varianceM, pct, d.notes ?? null, userId]);
  const typeName = d.defectTypeId ? (await client.query('SELECT name_ar FROM inspection_defect_types WHERE id=$1', [d.defectTypeId])).rows[0]?.name_ar : null;
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_RESULT_RECORDED', entityType: 'inspection_dispatch', entityId: line.dispatch_id,
    details: {
      dispatchNo: line.dispatch_no, reason: d.notes ?? null,
      text: `التوب ${roll.barcode}: ${RESULT_LABELS[d.resultCode]}${typeName ? ` — العيب: ${typeName}` : ''}${d.responsible ? ` — الجهة: ${RESPONSIBLE_LABELS[d.responsible]}` : ''}${created.length ? ` — باركودات جديدة: ${created.join('، ')}` : ''}`,
      before: { [`التوب ${roll.barcode} — الطول`]: `${L} م` },
      after: { [`التوب ${roll.barcode} — الطول`]: `${first.length} م${defectM ? ` (معيب ${defectM} م = ${pct}%)` : ''}`, ...(plan.varianceM > EPS ? { [`التوب ${roll.barcode} — فرق غير مفسَّر`]: `${plan.varianceM} م` } : {}) },
    } });
  return { lineId, barcode: roll.barcode, goodM, defectM, defectPct: pct, varianceM: plan.varianceM, newBarcodes: created };
}

/** إلغاء نتيجة مسجّلة للتصحيح (قبل إرسال المسودة للمخزون): يعيد الطول/الوزن الأصلي ويعطّل التوبات الفرعية (باركوداتها تبقى محجوزة). */
export async function resetInspectionResult(client: PoolClient, companyId: string, userId: string | null, lineId: string, reason: string) {
  if (reason.trim().length < 3) throw err('سبب الإلغاء مطلوب');
  const line = (await client.query(
    `SELECT l.*, h.dispatch_no FROM inspection_dispatch_lines l JOIN inspection_dispatches h ON h.id=l.dispatch_id WHERE l.id=$1 AND l.company_id=$2 FOR UPDATE OF l`, [lineId, companyId])).rows[0];
  if (!line) throw err('بند الفحص غير موجود', 'NOT_FOUND');
  if (!['INSPECTED', 'IN_RECEIPT'].includes(line.line_status)) throw err('لا توجد نتيجة قابلة للإلغاء', 'INVALID_STATE');
  if (line.line_status === 'IN_RECEIPT') {
    const rc = (await client.query(`SELECT r.id, r.status FROM inspection_receipt_lines rl JOIN inspection_receipts r ON r.id=rl.receipt_id WHERE rl.dispatch_line_id=$1 AND r.status <> 'VOID'`, [lineId])).rows[0];
    if (rc && !['DRAFT', 'RETURNED'].includes(rc.status)) throw err('البند ضمن إرسالية استلام مرسلة أو معتمدة — أعدها للتصحيح أولاً', 'INVALID_STATE');
    if (rc) await client.query('DELETE FROM inspection_receipt_lines WHERE receipt_id=$1 AND dispatch_line_id=$2', [rc.id, lineId]);
  }
  const pieces = (await client.query('SELECT * FROM inspection_result_pieces WHERE line_id=$1 AND NOT voided ORDER BY seq', [lineId])).rows;
  for (const pc of pieces) {
    if (pc.is_original) {
      await client.query(`UPDATE fabric_rolls SET length_m=$3, actual_weight_kg=CASE WHEN actual_weight_kg IS NULL THEN NULL ELSE $4::numeric END, calculated_weight_kg=CASE WHEN calculated_weight_kg IS NULL THEN NULL ELSE $4::numeric END, inspection_disposition=NULL, quality_grade='FIRST', updated_at=now() WHERE id=$1 AND company_id=$2`,
        [pc.roll_id, companyId, line.length_sent_m, line.weight_sent_kg]);
      if (Math.abs(Number(pc.length_m) - Number(line.length_sent_m)) > EPS) {
        await client.query(`INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
          VALUES ($1,$2,'ADJUSTMENT','AVAILABLE','AVAILABLE',$3,'INSPECTION',$4,$5,$6,$7)`, [companyId, pc.roll_id, round3(Number(line.length_sent_m) - Number(pc.length_m)), line.dispatch_id, line.dispatch_no, `إلغاء نتيجة فحص ${line.dispatch_no} للتصحيح: عودة الطول الأصلي. السبب: ${reason}`, userId]);
      }
    } else {
      await client.query(`UPDATE fabric_rolls SET length_m=0, status='INACTIVE', inspection_hold_ref=NULL, inspection_hold_at=NULL, inspection_disposition=NULL, notes=COALESCE(notes,'') || $3, updated_at=now() WHERE id=$1 AND company_id=$2`,
        [pc.roll_id, companyId, ` — أُلغي بإلغاء نتيجة الفحص ${line.dispatch_no}`]);
      await client.query(`INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
        VALUES ($1,$2,'ADJUSTMENT','AVAILABLE','INACTIVE',$3,'INSPECTION',$4,$5,$6,$7)`, [companyId, pc.roll_id, -Number(pc.length_m), line.dispatch_id, line.dispatch_no, `إلغاء نتيجة فحص ${line.dispatch_no}. السبب: ${reason}`, userId]);
    }
  }
  await client.query('UPDATE inspection_result_pieces SET voided=true WHERE line_id=$1', [lineId]);
  await client.query(`UPDATE inspection_dispatch_lines SET line_status='RECEIVED', result_code=NULL, length_after_m=NULL, weight_after_kg=NULL, defect_length_m=NULL, defect_type_id=NULL, responsible_party=NULL, defect_fate=NULL, variance_m=NULL, defect_pct=NULL, result_notes=NULL, inspected_at=NULL, inspected_by_user_id=NULL WHERE id=$1`, [lineId]);
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_RESULT_RESET', entityType: 'inspection_dispatch', entityId: line.dispatch_id, details: { dispatchNo: line.dispatch_no, reason, text: `التوب ${line.barcode}: أُلغيت النتيجة (${RESULT_LABELS[line.result_code] ?? ''}) وعاد الطول الأصلي ${line.length_sent_m} م` } });
}

// ───────────────────────── إرسالية الاستلام من الفحص ─────────────────────────
const receiptCreateSchema = z.object({
  dispatchId: z.string().uuid(), lineIds: z.array(z.string().uuid()).min(1).max(300),
  movementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(), notes: z.string().trim().max(1000).optional().nullable(),
  requestKey: z.string().trim().min(8).max(80).optional().nullable(),
}).strict();

export async function createInspectionReceipt(client: PoolClient, companyId: string, userId: string | null, raw: unknown) {
  const d = receiptCreateSchema.parse(raw);
  const movementDate = d.movementDate || todayYmd();
  if (movementDate > todayYmd()) throw err('تاريخ الحركة لا يكون في المستقبل');
  if (d.requestKey) {
    const ex = (await client.query('SELECT id, receipt_no FROM inspection_receipts WHERE company_id=$1 AND request_key=$2', [companyId, d.requestKey])).rows[0];
    if (ex) return { id: ex.id as string, receiptNo: ex.receipt_no as string, duplicate: true };
  }
  const h = (await client.query('SELECT dispatch_no, status FROM inspection_dispatches WHERE id=$1 AND company_id=$2 FOR UPDATE', [d.dispatchId, companyId])).rows[0];
  if (!h || h.status === 'VOID') throw err('إرسالية الإرسال غير موجودة أو ملغاة', 'NOT_FOUND');
  const lines = (await client.query(`SELECT id, barcode, line_status FROM inspection_dispatch_lines WHERE dispatch_id=$1 AND company_id=$2 AND id = ANY($3::uuid[]) FOR UPDATE`, [d.dispatchId, companyId, d.lineIds])).rows;
  if (lines.length !== d.lineIds.length) throw err('بعض البنود لا تتبع إرسالية الإرسال');
  const bad = lines.find((l) => l.line_status !== 'INSPECTED');
  if (bad) throw err(`التوب ${bad.barcode}: ${bad.line_status === 'IN_RECEIPT' ? 'ضمن إرسالية استلام أخرى' : bad.line_status === 'RETURNED' ? 'أُرجع سابقاً' : 'لم تُسجَّل نتيجة فحصه بعد'}`, 'INVALID_STATE');
  const receiptNo = await generateSequentialDocumentNo(client, companyId, 'INSPECTION_RECEIPT');
  const rc = (await client.query<{ id: string }>(`INSERT INTO inspection_receipts (company_id, receipt_no, dispatch_id, movement_date, notes, request_key, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [companyId, receiptNo, d.dispatchId, movementDate, d.notes ?? null, d.requestKey ?? null, userId])).rows[0];
  for (const l of lines) await client.query(`INSERT INTO inspection_receipt_lines (receipt_id, company_id, dispatch_line_id, warehouse_id, location_id) SELECT $1,$2,id,warehouse_id,location_id FROM inspection_dispatch_lines WHERE id=$3`, [rc.id, companyId, l.id]);
  await client.query(`UPDATE inspection_dispatch_lines SET line_status='IN_RECEIPT' WHERE id = ANY($1::uuid[])`, [d.lineIds]);
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_RECEIPT_CREATED', entityType: 'inspection_receipt', entityId: rc.id, details: { receiptNo, text: `مسودة قيد إعداد مسؤول الفحص — ${lines.length} توب من ${h.dispatch_no}: ${lines.map((l) => l.barcode).join('، ')}` } });
  return { id: rc.id, receiptNo, duplicate: false };
}

async function lockReceipt(client: PoolClient, companyId: string, id: string, allowed: string[]) {
  const r = (await client.query('SELECT * FROM inspection_receipts WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId])).rows[0];
  if (!r) throw err('إرسالية الاستلام غير موجودة', 'NOT_FOUND');
  if (!allowed.includes(r.status)) throw err(`حالة الإرسالية (${receiptStatusLabel(r.status)}) لا تسمح بهذا الإجراء`, 'INVALID_STATE');
  return r;
}
export const receiptStatusLabel = (s: string) => ({ DRAFT: 'مسودة قيد إعداد مسؤول الفحص', SUBMITTED: 'مرسلة إلى المخزون بانتظار الاعتماد', RETURNED: 'معادة للتصحيح', APPROVED: 'معتمدة', VOID: 'ملغاة' } as Record<string, string>)[s] ?? s;

export async function editInspectionReceipt(client: PoolClient, companyId: string, userId: string | null, id: string, raw: unknown, opts: { canChangeDate: boolean }) {
  const d = z.object({ movementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), notes: z.string().trim().max(1000).optional().nullable(),
    addLineIds: z.array(z.string().uuid()).optional(), removeLineIds: z.array(z.string().uuid()).optional() }).strict().parse(raw);
  const r = await lockReceipt(client, companyId, id, ['DRAFT', 'RETURNED']);
  const before: Record<string, unknown> = {}, after: Record<string, unknown> = {};
  if (d.movementDate && d.movementDate !== String(r.movement_date).slice(0, 10)) {
    if (!opts.canChangeDate) throw err('لا تملك صلاحية تعديل تاريخ الحركة');
    if (d.movementDate > todayYmd()) throw err('تاريخ الحركة لا يكون في المستقبل');
    before['تاريخ الحركة'] = String(r.movement_date).slice(0, 10); after['تاريخ الحركة'] = d.movementDate;
    await client.query('UPDATE inspection_receipts SET movement_date=$2, updated_at=now() WHERE id=$1', [id, d.movementDate]);
  }
  if (d.notes !== undefined && (d.notes ?? null) !== (r.notes ?? null)) { before['الملاحظات'] = r.notes; after['الملاحظات'] = d.notes; await client.query('UPDATE inspection_receipts SET notes=$2, updated_at=now() WHERE id=$1', [id, d.notes ?? null]); }
  const added: string[] = [], removed: string[] = [];
  for (const lid of d.addLineIds ?? []) {
    const l = (await client.query('SELECT id, barcode, line_status FROM inspection_dispatch_lines WHERE id=$1 AND company_id=$2 AND dispatch_id=$3 FOR UPDATE', [lid, companyId, r.dispatch_id])).rows[0];
    if (!l || l.line_status !== 'INSPECTED') throw err(`التوب ${l?.barcode ?? ''}: لا يصلح للإضافة (لا نتيجة أو ضمن إرسالية أخرى)`, 'INVALID_STATE');
    await client.query(`INSERT INTO inspection_receipt_lines (receipt_id, company_id, dispatch_line_id, warehouse_id, location_id) SELECT $1,$2,id,warehouse_id,location_id FROM inspection_dispatch_lines WHERE id=$3`, [id, companyId, lid]);
    await client.query(`UPDATE inspection_dispatch_lines SET line_status='IN_RECEIPT' WHERE id=$1`, [lid]);
    added.push(l.barcode);
  }
  for (const lid of d.removeLineIds ?? []) {
    const l = (await client.query(`SELECT l.id, l.barcode FROM inspection_dispatch_lines l JOIN inspection_receipt_lines rl ON rl.dispatch_line_id=l.id AND rl.receipt_id=$2 WHERE l.id=$1 FOR UPDATE OF l`, [lid, id])).rows[0];
    if (!l) throw err('البند ليس ضمن هذه الإرسالية');
    await client.query('DELETE FROM inspection_receipt_lines WHERE receipt_id=$1 AND dispatch_line_id=$2', [id, lid]);
    await client.query(`UPDATE inspection_dispatch_lines SET line_status='INSPECTED' WHERE id=$1`, [lid]);
    removed.push(l.barcode);
  }
  if (added.length) after['الأتواب المضافة'] = added.join('، ');
  if (removed.length) after['الأتواب المستبعدة'] = removed.join('، ');
  if (!Object.keys(after).length) throw err('لا توجد تغييرات');
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_RECEIPT_EDITED', entityType: 'inspection_receipt', entityId: id, details: { receiptNo: r.receipt_no, before, after } });
  return { changed: Object.keys(after).length };
}

export async function submitInspectionReceipt(client: PoolClient, companyId: string, userId: string | null, id: string) {
  const r = await lockReceipt(client, companyId, id, ['DRAFT', 'RETURNED']);
  const n = (await client.query('SELECT count(*)::int AS n FROM inspection_receipt_lines WHERE receipt_id=$1', [id])).rows[0].n;
  if (!n) throw err('الإرسالية بلا أتواب');
  await client.query(`UPDATE inspection_receipts SET status='SUBMITTED', submitted_by_user_id=$2, submitted_at=now(), return_reason=NULL, updated_at=now() WHERE id=$1`, [id, userId]);
  await client.query('UPDATE inspection_receipt_lines SET verified_at=NULL WHERE receipt_id=$1', [id]);
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_RECEIPT_SUBMITTED', entityType: 'inspection_receipt', entityId: id, details: { receiptNo: r.receipt_no, text: `أُرسلت ${n} توب إلى مسؤول مخزون الجاهز بانتظار الاعتماد` } });
}

export async function returnInspectionReceipt(client: PoolClient, companyId: string, userId: string | null, id: string, reason: string) {
  if (reason.trim().length < 3) throw err('سبب الإعادة مطلوب');
  const r = await lockReceipt(client, companyId, id, ['SUBMITTED']);
  await client.query(`UPDATE inspection_receipts SET status='RETURNED', return_reason=$2, returned_by_user_id=$3, returned_at=now(), updated_at=now() WHERE id=$1`, [id, reason, userId]);
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_RECEIPT_RETURNED', entityType: 'inspection_receipt', entityId: id, details: { receiptNo: r.receipt_no, reason } });
}

/** التحقق الفعلي بمسح الباركودات (توب أصلي أو أي توب ناتج) قبل الاعتماد. */
export async function verifyInspectionReceiptBarcodes(client: PoolClient, companyId: string, userId: string | null, id: string, barcodes: string[]) {
  const r = await lockReceipt(client, companyId, id, ['SUBMITTED']);
  const up = barcodes.map((b) => b.trim().toUpperCase()).filter(Boolean);
  const lines = (await client.query(
    `SELECT rl.id AS rl_id, l.barcode AS orig, array_agg(upper(p.barcode)) FILTER (WHERE NOT p.voided) AS codes
       FROM inspection_receipt_lines rl JOIN inspection_dispatch_lines l ON l.id=rl.dispatch_line_id LEFT JOIN inspection_result_pieces p ON p.line_id=l.id WHERE rl.receipt_id=$1 GROUP BY rl.id, l.barcode`, [id])).rows;
  const verified: string[] = [], unknown: string[] = [];
  for (const b of up) {
    const hit = lines.find((x) => (x.codes ?? []).includes(b) || String(x.orig).toUpperCase() === b);
    if (!hit) { unknown.push(b); continue; }
    await client.query('UPDATE inspection_receipt_lines SET verified_at=COALESCE(verified_at, now()) WHERE id=$1', [hit.rl_id]);
    verified.push(b);
  }
  if (verified.length) await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_RECEIPT_VERIFIED', entityType: 'inspection_receipt', entityId: id, details: { receiptNo: r.receipt_no, text: `تحقق بالمسح: ${verified.join('، ')}` } });
  const remaining = (await client.query('SELECT count(*)::int AS n FROM inspection_receipt_lines WHERE receipt_id=$1 AND verified_at IS NULL', [id])).rows[0].n;
  return { verified, unknown, remaining };
}

export const approveSchema = z.object({
  placements: z.array(z.object({ lineId: z.string().uuid(), warehouseId: z.string().uuid(), locationId: z.string().uuid().optional().nullable() }).strict()).optional(),
  skipVerification: z.boolean().optional(),
}).strict();

const RELEASE_FATES = new Set(['REMNANT', 'SECOND_GRADE']);

export async function approveInspectionReceipt(client: PoolClient, companyId: string, userId: string | null, id: string, raw: unknown) {
  const d = approveSchema.parse(raw ?? {});
  const r = await lockReceipt(client, companyId, id, ['SUBMITTED']);
  const rls = (await client.query(
    `SELECT rl.id AS rl_id, rl.verified_at, rl.warehouse_id AS rl_wh, rl.location_id AS rl_loc, l.id AS line_id, l.barcode, l.dispatch_id FROM inspection_receipt_lines rl
       JOIN inspection_dispatch_lines l ON l.id=rl.dispatch_line_id WHERE rl.receipt_id=$1 FOR UPDATE OF l`, [id])).rows;
  if (!rls.length) throw err('الإرسالية بلا أتواب');
  if (!d.skipVerification) {
    const un = rls.filter((x) => !x.verified_at);
    if (un.length) throw err(`لم يُتحقق بالمسح من: ${un.map((x) => x.barcode).join('، ')} — امسح الباركودات أو اعتمد بالتجاوز الصريح`);
  }
  const disp = (await client.query('SELECT dispatch_no FROM inspection_dispatches WHERE id=$1', [r.dispatch_id])).rows[0];
  let releasedGood = 0, releasedOther = 0, held = 0;
  for (const x of rls) {
    const place = d.placements?.find((p) => p.lineId === x.line_id);
    const wh = place?.warehouseId ?? x.rl_wh, loc = place ? (place.locationId ?? null) : x.rl_loc;
    if (place) {
      const ok = await client.query('SELECT 1 FROM warehouses WHERE id=$1 AND company_id=$2', [place.warehouseId, companyId]);
      if (!ok.rows.length) throw err('المستودع غير موجود');
    }
    const pieces = (await client.query('SELECT * FROM inspection_result_pieces WHERE line_id=$1 AND NOT voided ORDER BY seq', [x.line_id])).rows;
    for (const pc of pieces) {
      const rel = pc.kind === 'GOOD' || RELEASE_FATES.has(pc.fate);
      const cur = (await client.query('SELECT warehouse_id, location_id FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE', [pc.roll_id, companyId])).rows[0];
      const moved = wh && (cur.warehouse_id !== wh || (cur.location_id ?? null) !== (loc ?? null));
      if (rel) {
        await client.query(`UPDATE fabric_rolls SET inspection_hold_ref=NULL, inspection_hold_at=NULL, warehouse_id=COALESCE($3,warehouse_id), location_id=CASE WHEN $3::uuid IS NULL THEN location_id ELSE $4::uuid END,
          inspection_disposition=CASE WHEN $5 THEN 'GOOD' ELSE inspection_disposition END, updated_at=now() WHERE id=$1 AND company_id=$2`, [pc.roll_id, companyId, wh, loc, pc.kind === 'GOOD']);
        await client.query(`INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
          VALUES ($1,$2,$3,'AVAILABLE','AVAILABLE',0,'INSPECTION',$4,$5,$6,$7)`, [companyId, pc.roll_id, moved ? 'LOCATION_MOVE' : 'STATUS_CHANGE', id, r.receipt_no, `اعتماد الاستلام من الفحص ${r.receipt_no}: متاح للبيع${pc.kind === 'GOOD' ? '' : ` (${FATE_LABELS[pc.fate] ?? ''})`}`, userId]);
        if (pc.kind === 'GOOD') releasedGood++; else releasedOther++;
      } else {
        // معيب/إعادة معالجة/بانتظار قرار: يبقى بحجز الجودة وخارج المخزون الصالح للبيع
        await client.query(`UPDATE fabric_rolls SET inspection_hold_ref=$3, inspection_hold_at=COALESCE(inspection_hold_at, now()), updated_at=now() WHERE id=$1 AND company_id=$2`, [pc.roll_id, companyId, r.receipt_no]);
        held++;
      }
    }
    await client.query(`UPDATE inspection_dispatch_lines SET line_status='RETURNED' WHERE id=$1`, [x.line_id]);
  }
  await client.query(`UPDATE inspection_receipts SET status='APPROVED', approved_by_user_id=$2, approved_at=now(), updated_at=now() WHERE id=$1`, [id, userId]);
  const open = (await client.query(`SELECT count(*)::int AS n FROM inspection_dispatch_lines WHERE dispatch_id=$1 AND line_status NOT IN ('RETURNED','CANCELLED')`, [r.dispatch_id])).rows[0].n;
  await client.query(`UPDATE inspection_dispatches SET status=$2, updated_at=now() WHERE id=$1`, [r.dispatch_id, open ? 'IN_PROGRESS' : 'CLOSED']);
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_RECEIPT_APPROVED', entityType: 'inspection_receipt', entityId: id,
    details: { receiptNo: r.receipt_no, text: `اعتماد ${rls.length} توب من ${disp.dispatch_no}: ${releasedGood} صالح متاح للبيع${releasedOther ? `، ${releasedOther} (بواقي/درجة ثانية) متاح` : ''}${held ? `، ${held} بقي تحت حجز الجودة` : ''}${d.skipVerification ? ' — بتجاوز التحقق بالمسح' : ''}` } });
  return { approved: rls.length, releasedGood, releasedOther, held };
}

// ───────────────────────── قرارات الإدارة على الأجزاء المعيبة ─────────────────────────
export async function decideInspectionPiece(client: PoolClient, companyId: string, userId: string | null, pieceId: string, raw: unknown) {
  const d = z.object({ fate: fateEnum, reason: z.string().trim().min(3).max(500) }).strict().parse(raw);
  const pc = (await client.query(`SELECT p.*, l.line_status, l.barcode AS orig FROM inspection_result_pieces p JOIN inspection_dispatch_lines l ON l.id=p.line_id WHERE p.id=$1 AND p.company_id=$2 FOR UPDATE OF p`, [pieceId, companyId])).rows[0];
  if (!pc || pc.voided) throw err('الجزء غير موجود', 'NOT_FOUND');
  if (pc.kind !== 'DEFECT') throw err('القرار للأجزاء المعيبة فقط');
  if (pc.line_status !== 'RETURNED') throw err('لا يُتخذ قرار قبل اعتماد إرسالية الاستلام', 'INVALID_STATE');
  const roll = (await client.query('SELECT status, inspection_hold_ref FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE', [pc.roll_id, companyId])).rows[0];
  if (roll.status === 'DAMAGED' || pc.scrap_approved_at) throw err('الجزء معدوم مسبقاً', 'INVALID_STATE');
  const rel = RELEASE_FATES.has(d.fate);
  const grade =
    d.fate === 'SECOND_GRADE' ? 'SECOND_GRADE'
      : d.fate === 'SCRAP_PENDING' ? 'SCRAP'
        : d.fate === 'REWORK' ? 'REWORK'
          : d.fate === 'PENDING_DECISION' ? 'DEFECTIVE'
            : 'FIRST';
  await client.query('UPDATE inspection_result_pieces SET fate=$2 WHERE id=$1', [pieceId, d.fate]);
  await client.query(`UPDATE fabric_rolls SET inspection_disposition=$3, quality_grade=$5, inspection_hold_ref=CASE WHEN $4 THEN NULL ELSE COALESCE(inspection_hold_ref,'قرار الإدارة') END, inspection_hold_at=CASE WHEN $4 THEN NULL ELSE COALESCE(inspection_hold_at, now()) END, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [pc.roll_id, companyId, DISPOSITION_BY_FATE[d.fate], rel, grade]);
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_PIECE_DECIDED', entityType: 'inspection_dispatch', entityId: (await client.query('SELECT dispatch_id FROM inspection_dispatch_lines WHERE id=$1', [pc.line_id])).rows[0].dispatch_id,
    details: { reason: d.reason, before: { [`الجزء ${pc.barcode}`]: FATE_LABELS[pc.fate] ?? pc.fate }, after: { [`الجزء ${pc.barcode}`]: FATE_LABELS[d.fate] } } });
}

/** اعتماد إعدام جزء تالف: حركة مخزنية DAMAGE واضحة فقط — لا قيد محاسبي ولا تحميل مورد/مصبغة تلقائياً. */
export async function approveInspectionScrap(client: PoolClient, companyId: string, userId: string | null, pieceId: string, reason: string) {
  if (reason.trim().length < 3) throw err('سبب الإعدام مطلوب');
  const pc = (await client.query(`SELECT p.*, l.line_status, l.dispatch_id FROM inspection_result_pieces p JOIN inspection_dispatch_lines l ON l.id=p.line_id WHERE p.id=$1 AND p.company_id=$2 FOR UPDATE OF p`, [pieceId, companyId])).rows[0];
  if (!pc || pc.voided) throw err('الجزء غير موجود', 'NOT_FOUND');
  if (pc.fate !== 'SCRAP_PENDING') throw err('الجزء ليس بحالة «تالف بانتظار الإعدام»', 'INVALID_STATE');
  if (pc.line_status !== 'RETURNED') throw err('لا يُعتمد الإعدام قبل اعتماد إرسالية الاستلام', 'INVALID_STATE');
  if (pc.scrap_approved_at) throw err('الإعدام معتمد مسبقاً', 'INVALID_STATE');
  const roll = (await client.query('SELECT status, length_m::float AS len FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE', [pc.roll_id, companyId])).rows[0];
  if (roll.status !== 'AVAILABLE') throw err(`حالة التوب ${pc.barcode} (${roll.status}) لا تسمح بالإعدام`, 'INVALID_STATE');
  await client.query(`UPDATE fabric_rolls SET status='DAMAGED', inspection_disposition='SCRAPPED', quality_grade='SCRAP', inspection_hold_ref=NULL, inspection_hold_at=NULL, updated_at=now() WHERE id=$1 AND company_id=$2`, [pc.roll_id, companyId]);
  await client.query(`INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
    VALUES ($1,$2,'DAMAGE','AVAILABLE','DAMAGED',0,'INSPECTION',$3,$4,$5,$6)`, [companyId, pc.roll_id, pc.line_id, pc.barcode, `اعتماد إعدام تالف ${roll.len} م — لا قيد محاسبي تلقائي. السبب: ${reason}`, userId]);
  await client.query('UPDATE inspection_result_pieces SET scrap_approved_by=$2, scrap_approved_at=now() WHERE id=$1', [pieceId, userId]);
  await insertAuditLog(client, { companyId, userId, action: 'INSPECTION_SCRAP_APPROVED', entityType: 'inspection_dispatch', entityId: pc.dispatch_id, details: { reason, text: `الجزء ${pc.barcode} (${roll.len} م) أُعدم مخزنياً` } });
}

// ───────────────────────── الستيكرات ─────────────────────────
export async function recordStickerPrint(client: Db, companyId: string, userId: string | null, rollIds: string[], ctx: { contextType: string; contextId: string; auditEntityType: string; auditEntityId: string }) {
  const rolls = (await client.query(`SELECT id, barcode, length_m::float AS len, COALESCE(actual_weight_kg, calculated_weight_kg)::float AS kg FROM fabric_rolls WHERE company_id=$1 AND id = ANY($2::uuid[])`, [companyId, rollIds])).rows;
  let reprints = 0;
  for (const r of rolls) {
    const prev = await client.query('SELECT 1 FROM roll_sticker_prints WHERE roll_id=$1 LIMIT 1', [r.id]);
    const re = prev.rows.length > 0; if (re) reprints++;
    await client.query('INSERT INTO roll_sticker_prints (company_id, roll_id, barcode, printed_length_m, printed_weight_kg, context_type, context_id, reprint, printed_by_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [companyId, r.id, r.barcode, r.len, r.kg, ctx.contextType, ctx.contextId, re, userId]);
  }
  await insertAuditLog(client as PoolClient, { companyId, userId, action: reprints === rolls.length && rolls.length ? 'STICKER_REPRINTED' : 'STICKER_PRINTED', entityType: ctx.auditEntityType, entityId: ctx.auditEntityId,
    details: { text: `${rolls.length} ستيكر: ${rolls.map((r) => r.barcode).join('، ')}${reprints ? ` (إعادة طباعة ${reprints}) — بالباركودات نفسها` : ''}` } });
  return { printed: rolls.length, reprints };
}

/** أتواب تغيّر طولها/وزنها بعد آخر طباعة ستيكر ⇒ تنبيه «أعد الطباعة». */
export async function staleStickers(db: Db, companyId: string, rollIds: string[]) {
  const r = await db.query(
    `SELECT fr.id, fr.barcode, fr.length_m::float AS len, COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg)::float AS kg, lp.printed_length_m::float AS plen, lp.printed_weight_kg::float AS pkg
       FROM fabric_rolls fr JOIN LATERAL (SELECT printed_length_m, printed_weight_kg FROM roll_sticker_prints WHERE roll_id=fr.id ORDER BY printed_at DESC LIMIT 1) lp ON true
      WHERE fr.company_id=$1 AND fr.id = ANY($2::uuid[])`, [companyId, rollIds]);
  return r.rows.filter((x) => Math.abs((x.len ?? 0) - (x.plen ?? 0)) > EPS || Math.abs((x.kg ?? 0) - (x.pkg ?? 0)) > EPS).map((x) => ({ rollId: x.id, barcode: x.barcode, lengthNow: x.len, lengthPrinted: x.plen }));
}

// ───────────────────────── القراءة ─────────────────────────
const LINE_SELECT = `
  l.id, l.roll_id, l.barcode, l.source_type, l.source_doc_no, l.line_status, l.length_sent_m::float AS length_sent_m, l.weight_sent_kg::float AS weight_sent_kg,
  l.received_at, l.result_code, l.length_after_m::float AS length_after_m, l.weight_after_kg::float AS weight_after_kg, l.defect_length_m::float AS defect_length_m,
  l.defect_pct::float AS defect_pct, l.variance_m::float AS variance_m, l.responsible_party, l.defect_fate, l.result_notes, l.defect_type_id, dt.name_ar AS defect_type_name,
  fi.name AS item_name, fi.internal_code AS item_code, fc.name_ar AS color_name, fc.color_code, fr.width_cm::float AS width_cm, fr.gsm::float AS gsm, fr.lot_no, CASE WHEN fr.entry_basis='WEIGHT' THEN 'kg' ELSE 'meter' END AS unit,
  w.name AS warehouse_name, COALESCE(NULLIF(btrim(ru.full_name),''), ru.username) AS received_by_name, COALESCE(NULLIF(btrim(iu.full_name),''), iu.username) AS inspected_by_name`;
const LINE_FROM = `
  FROM inspection_dispatch_lines l JOIN fabric_rolls fr ON fr.id=l.roll_id JOIN fabric_items fi ON fi.id=fr.item_id LEFT JOIN fabric_colors fc ON fc.id=fr.color_id
  LEFT JOIN warehouses w ON w.id=l.warehouse_id LEFT JOIN inspection_defect_types dt ON dt.id=l.defect_type_id
  LEFT JOIN users ru ON ru.id=l.received_by_user_id LEFT JOIN users iu ON iu.id=l.inspected_by_user_id`;

/** مجموع كمية بوحدتها: توب الوزن يُخزَّن كيلوه في أعمدة الطول، فلا يُجمع مع الأمتار. */
const sumByUnit = <L extends { unit: string }>(lines: L[], unit: 'meter' | 'kg', f: (l: L) => number) => round3(lines.reduce((a, l) => a + (l.unit === unit ? f(l) || 0 : 0), 0));

async function loadPieces(db: Db, lineIds: string[]) {
  if (!lineIds.length) return new Map<string, Array<Record<string, unknown>>>();
  const r = await db.query(`SELECT id, line_id, roll_id, barcode, seq, kind, is_original, length_m::float AS length_m, weight_kg::float AS weight_kg, fate, scrap_approved_at FROM inspection_result_pieces WHERE line_id = ANY($1::uuid[]) AND NOT voided ORDER BY seq`, [lineIds]);
  const m = new Map<string, Array<Record<string, unknown>>>();
  for (const p of r.rows) { const a = m.get(p.line_id) ?? []; a.push(p); m.set(p.line_id, a); }
  return m;
}

export async function getInspectionDispatch(db: Db, companyId: string, id: string, opts: { showCost?: boolean } = {}) {
  const h = (await db.query(
    `SELECT d.id, d.dispatch_no, d.movement_date::text AS movement_date, d.status, d.reason, d.notes, d.created_at, COALESCE(NULLIF(btrim(u.full_name),''), u.username) AS created_by_name
       FROM inspection_dispatches d LEFT JOIN users u ON u.id=d.created_by_user_id WHERE d.id=$1 AND d.company_id=$2`, [id, companyId])).rows[0];
  if (!h) throw err('إرسالية الفحص غير موجودة', 'NOT_FOUND');
  const lines = (await db.query(`SELECT ${LINE_SELECT} ${LINE_FROM} WHERE l.dispatch_id=$1 ORDER BY l.barcode`, [id])).rows;
  const pcs = await loadPieces(db, lines.map((l) => l.id));
  const receipts = (await db.query(`SELECT r.id, r.receipt_no, r.status FROM inspection_receipts r WHERE r.dispatch_id=$1 AND r.status<>'VOID' ORDER BY r.created_at`, [id])).rows;
  const full = lines.map((l) => ({ ...l, pieces: pcs.get(l.id) ?? [] }));
  const m = (f: (l: typeof full[number]) => number) => sumByUnit(full, 'meter', f), kg = (f: (l: typeof full[number]) => number) => sumByUnit(full, 'kg', f);
  return { ...h, lines: full, receipts, totals: {
    rolls: full.length, weightSentKg: round3(full.reduce((a, l) => a + (l.weight_sent_kg || 0), 0)),
    lengthSentM: m((l) => l.length_sent_m), lengthGoodM: m((l) => l.length_after_m), defectM: m((l) => l.defect_length_m),
    kgSent: kg((l) => l.length_sent_m), kgGood: kg((l) => l.length_after_m), kgDefect: kg((l) => l.defect_length_m),
  } };
}

export async function listInspectionDispatches(db: Db, companyId: string, o: { status?: string; search?: string; limit?: number; sort?: string } = {}) {
  const s = (o.search ?? '').trim();
  return (await db.query(
    `SELECT d.id, d.dispatch_no, d.movement_date::text AS movement_date, d.status, d.reason, d.created_at, COALESCE(NULLIF(btrim(u.full_name),''), u.username) AS created_by_name,
            (SELECT count(*)::int FROM inspection_dispatch_lines l WHERE l.dispatch_id=d.id) AS rolls,
            (SELECT count(*)::int FROM inspection_dispatch_lines l WHERE l.dispatch_id=d.id AND l.line_status='SENT') AS awaiting_receive,
            (SELECT count(*)::int FROM inspection_dispatch_lines l WHERE l.dispatch_id=d.id AND l.line_status='RECEIVED') AS in_inspection,
            (SELECT count(*)::int FROM inspection_dispatch_lines l WHERE l.dispatch_id=d.id AND l.line_status IN ('INSPECTED','IN_RECEIPT')) AS awaiting_return,
            (SELECT count(*)::int FROM inspection_dispatch_lines l WHERE l.dispatch_id=d.id AND l.line_status='RETURNED') AS returned,
            (SELECT COALESCE(sum(length_sent_m),0)::float FROM inspection_dispatch_lines l WHERE l.dispatch_id=d.id) AS total_m
       FROM inspection_dispatches d LEFT JOIN users u ON u.id=d.created_by_user_id
      WHERE d.company_id=$1 AND ($2::text IS NULL OR d.status=$2) AND ($3='' OR d.dispatch_no ILIKE '%'||$3||'%' OR EXISTS (SELECT 1 FROM inspection_dispatch_lines l WHERE l.dispatch_id=d.id AND l.barcode ILIKE '%'||$3||'%'))
      ORDER BY d.movement_date ${o.sort === 'asc' ? 'ASC' : 'DESC'}, d.created_at ${o.sort === 'asc' ? 'ASC' : 'DESC'} LIMIT $4`, [companyId, o.status ?? null, s, Math.min(o.limit ?? 100, 500)])).rows;
}

export async function getInspectionReceipt(db: Db, companyId: string, id: string) {
  const h = (await db.query(
    `SELECT r.id, r.receipt_no, r.dispatch_id, d.dispatch_no, r.movement_date::text AS movement_date, r.status, r.notes, r.return_reason, r.created_at, r.submitted_at, r.approved_at, r.returned_at,
            COALESCE(NULLIF(btrim(cu.full_name),''), cu.username) AS created_by_name, COALESCE(NULLIF(btrim(au.full_name),''), au.username) AS approved_by_name
       FROM inspection_receipts r JOIN inspection_dispatches d ON d.id=r.dispatch_id LEFT JOIN users cu ON cu.id=r.created_by_user_id LEFT JOIN users au ON au.id=r.approved_by_user_id
      WHERE r.id=$1 AND r.company_id=$2`, [id, companyId])).rows[0];
  if (!h) throw err('إرسالية الاستلام غير موجودة', 'NOT_FOUND');
  const lines = (await db.query(`SELECT ${LINE_SELECT}, rl.verified_at, rl.warehouse_id AS target_warehouse_id, rl.location_id AS target_location_id ${LINE_FROM} JOIN inspection_receipt_lines rl ON rl.dispatch_line_id=l.id WHERE rl.receipt_id=$1 ORDER BY l.barcode`, [id])).rows;
  const pcs = await loadPieces(db, lines.map((l) => l.id));
  const full = lines.map((l) => ({ ...l, pieces: pcs.get(l.id) ?? [] }));
  const m = (f: (l: typeof full[number]) => number) => sumByUnit(full, 'meter', f), kg = (f: (l: typeof full[number]) => number) => sumByUnit(full, 'kg', f);
  return { ...h, statusLabel: receiptStatusLabel(h.status), lines: full, totals: {
    rolls: full.length, lengthSentM: m((l) => l.length_sent_m), lengthGoodM: m((l) => l.length_after_m), defectM: m((l) => l.defect_length_m), varianceM: m((l) => l.variance_m),
    kgSent: kg((l) => l.length_sent_m), kgGood: kg((l) => l.length_after_m), kgDefect: kg((l) => l.defect_length_m), kgVariance: kg((l) => l.variance_m),
  } };
}

export async function listInspectionReceipts(db: Db, companyId: string, o: { status?: string; limit?: number; sort?: string } = {}) {
  return (await db.query(
    `SELECT r.id, r.receipt_no, d.dispatch_no, r.movement_date::text AS movement_date, r.status, r.return_reason, r.created_at, r.submitted_at,
            COALESCE(NULLIF(btrim(u.full_name),''), u.username) AS created_by_name, (SELECT count(*)::int FROM inspection_receipt_lines x WHERE x.receipt_id=r.id) AS rolls
       FROM inspection_receipts r JOIN inspection_dispatches d ON d.id=r.dispatch_id LEFT JOIN users u ON u.id=r.created_by_user_id
      WHERE r.company_id=$1 AND ($2::text IS NULL OR r.status=$2) AND r.status<>'VOID' ORDER BY r.movement_date ${o.sort === 'asc' ? 'ASC' : 'DESC'}, r.created_at ${o.sort === 'asc' ? 'ASC' : 'DESC'} LIMIT $3`, [companyId, o.status ?? null, Math.min(o.limit ?? 100, 500)])).rows;
}

/** سجل عمليات إرسالية فحص/استلام: يدمج أحداث الإرسالية والاستلام والستيكرات، مرتّباً زمنياً بقيم قبل/بعد مفهومة. */
export async function getInspectionHistory(db: Db, companyId: string, kind: 'dispatch' | 'receipt', id: string) {
  let dispatchId = id; let receiptId: string | null = null; let created: { at: string; by: string | null; label: string; text: string } | null = null;
  if (kind === 'receipt') {
    const r = (await db.query(`SELECT r.dispatch_id, r.id, r.created_at, r.receipt_no, COALESCE(NULLIF(btrim(u.full_name),''), u.username) AS by FROM inspection_receipts r LEFT JOIN users u ON u.id=r.created_by_user_id WHERE r.id=$1 AND r.company_id=$2`, [id, companyId])).rows[0];
    if (!r) throw err('إرسالية الاستلام غير موجودة', 'NOT_FOUND');
    dispatchId = r.dispatch_id; receiptId = r.id; created = { at: new Date(r.created_at).toISOString(), by: r.by, label: 'إنشاء إرسالية الاستلام من الفحص', text: r.receipt_no };
  } else {
    const r = (await db.query(`SELECT d.created_at, d.dispatch_no, d.movement_date::text AS md, COALESCE(NULLIF(btrim(u.full_name),''), u.username) AS by FROM inspection_dispatches d LEFT JOIN users u ON u.id=d.created_by_user_id WHERE d.id=$1 AND d.company_id=$2`, [id, companyId])).rows[0];
    if (!r) throw err('إرسالية الفحص غير موجودة', 'NOT_FOUND');
    created = { at: new Date(r.created_at).toISOString(), by: r.by, label: 'إنشاء إرسالية الإرسال إلى الفحص', text: `تاريخ الحركة: ${r.md}` };
  }
  const refs = [{ type: 'inspection_dispatch', id: dispatchId }, ...(receiptId ? [{ type: 'inspection_receipt', id: receiptId }] : [])];
  const trail = await getAuditTrail(db as Pool, companyId, refs);
  const rows = [
    { id: 'created', at: created.at, label: created.label, userName: created.by, reason: null as string | null, summary: created.text, changes: [] as Array<{ label: string; before: string; after: string }> },
    ...trail.filter((t) => !(kind === 'receipt' && t.action === 'INSPECTION_RECEIPT_CREATED')).map((t) => ({ id: t.id, at: t.at, label: t.label, userName: t.userName, reason: t.reason, summary: t.summary, changes: t.changes.map((c) => ({ label: c.label, before: c.before, after: c.after })) })),
  ];
  return rows.sort((a, b) => a.at.localeCompare(b.at));
}

// ───────────────────────── تتبّع عهدة التوب والتقارير ─────────────────────────
export const CUSTODY_LABELS: Record<string, string> = {
  IN_STOCK: 'موجود بالمخزون', SENT_AWAITING_RECEIVE: 'مرسل إلى الفحص بانتظار الاستلام', IN_INSPECTION: 'مستلم في قسم الفحص (قيد الفحص)', INSPECTED: 'انتهى فحصه',
  AWAITING_RETURN: 'بانتظار إرجاعه (مسودة استلام)', RECEIPT_PENDING_APPROVAL: 'إرسالية استلام بانتظار الاعتماد', APPROVED_IN_STOCK: 'معتمد بالمخزون',
  DEFECT_PENDING_DECISION: 'معيب بانتظار القرار', NEEDS_REWORK: 'يحتاج إعادة معالجة', SCRAPPED: 'معدوم (تالف)',
};
export async function trackRoll(db: Db, companyId: string, barcode: string) {
  const roll = (await db.query(`SELECT fr.id, fr.barcode, fr.status, fr.length_m::float AS len, CASE WHEN fr.entry_basis='WEIGHT' THEN 'kg' ELSE 'meter' END AS unit, fr.inspection_hold_ref, fr.inspection_disposition, fi.name AS item_name, fc.name_ar AS color_name, w.name AS warehouse_name
      FROM fabric_rolls fr JOIN fabric_items fi ON fi.id=fr.item_id LEFT JOIN fabric_colors fc ON fc.id=fr.color_id LEFT JOIN warehouses w ON w.id=fr.warehouse_id WHERE fr.company_id=$1 AND upper(btrim(fr.barcode))=upper(btrim($2))`, [companyId, barcode])).rows[0];
  if (!roll) throw err('الباركود غير موجود', 'NOT_FOUND');
  const lines = (await db.query(
    `SELECT l.id, l.line_status, l.result_code, d.id AS dispatch_id, d.dispatch_no, d.movement_date::text AS movement_date, r.id AS receipt_id, r.receipt_no, r.status AS receipt_status,
            (SELECT p.fate FROM inspection_result_pieces p WHERE p.line_id=l.id AND p.roll_id=$2 AND NOT p.voided LIMIT 1) AS fate
       FROM inspection_dispatch_lines l JOIN inspection_dispatches d ON d.id=l.dispatch_id
       LEFT JOIN inspection_receipt_lines rl ON rl.dispatch_line_id=l.id LEFT JOIN inspection_receipts r ON r.id=rl.receipt_id AND r.status<>'VOID'
      WHERE l.company_id=$1 AND (l.roll_id=$2 OR EXISTS (SELECT 1 FROM inspection_result_pieces p WHERE p.line_id=l.id AND p.roll_id=$2)) ORDER BY l.created_at DESC`, [companyId, roll.id])).rows;
  const open = lines[0];
  let state = 'IN_STOCK';
  if (roll.inspection_disposition === 'SCRAPPED') state = 'SCRAPPED';
  else if (open && open.line_status === 'SENT') state = 'SENT_AWAITING_RECEIVE';
  else if (open && open.line_status === 'RECEIVED') state = 'IN_INSPECTION';
  else if (open && open.line_status === 'INSPECTED') state = 'INSPECTED';
  else if (open && open.line_status === 'IN_RECEIPT') state = open.receipt_status === 'SUBMITTED' ? 'RECEIPT_PENDING_APPROVAL' : 'AWAITING_RETURN';
  else if (open && open.line_status === 'RETURNED') state = roll.inspection_disposition === 'REWORK' ? 'NEEDS_REWORK' : roll.inspection_hold_ref ? 'DEFECT_PENDING_DECISION' : 'APPROVED_IN_STOCK';
  const movements = (await db.query(`SELECT movement_type, length_delta_m::float AS delta, reference_type, reference_no, notes, created_at FROM inventory_movements WHERE company_id=$1 AND roll_id=$2 ORDER BY created_at`, [companyId, roll.id])).rows;
  const stock = (await db.query(`SELECT d.id, d.dispatch_no FROM stock_cut_lines l JOIN stock_cut_dispatches d ON d.id=l.dispatch_id WHERE l.company_id=$1 AND l.piece_roll_id=$2`, [companyId, roll.id])).rows;
  return { roll, state, stateLabel: CUSTODY_LABELS[state], inspections: lines, stockCuts: stock, movements };
}

export async function inspectionReport(db: Db, companyId: string, f: { from?: string; to?: string; itemId?: string; colorId?: string; sourceType?: string; supplierId?: string; defectTypeId?: string; responsible?: string; warehouseId?: string; inspectorId?: string }) {
  const params: unknown[] = [companyId]; const where: string[] = ["l.company_id=$1", "l.line_status <> 'CANCELLED'", "d.status <> 'VOID'"];
  const add = (cond: string, v: unknown) => { params.push(v); where.push(cond.replace('?', `$${params.length}`)); };
  if (f.from) add('d.movement_date >= ?', f.from); if (f.to) add('d.movement_date <= ?', f.to);
  if (f.itemId) add('fr.item_id = ?', f.itemId); if (f.colorId) add('fr.color_id = ?', f.colorId); if (f.sourceType) add('l.source_type = ?', f.sourceType);
  if (f.supplierId) add('fr.supplier_id = ?', f.supplierId); if (f.defectTypeId) add('l.defect_type_id = ?', f.defectTypeId); if (f.responsible) add('l.responsible_party = ?', f.responsible);
  if (f.warehouseId) add('l.warehouse_id = ?', f.warehouseId); if (f.inspectorId) add('l.inspected_by_user_id = ?', f.inspectorId);
  const base = `FROM inspection_dispatch_lines l JOIN inspection_dispatches d ON d.id=l.dispatch_id JOIN fabric_rolls fr ON fr.id=l.roll_id WHERE ${where.join(' AND ')}`;
  // أعمدة الطول تحمل كيلو أتواب الوزن: كل مجموع يُحسب للأمتار وحدها وللكيلو وحده
  const M = "fr.entry_basis IS DISTINCT FROM 'WEIGHT'", K = "fr.entry_basis = 'WEIGHT'";
  const total = (col: string, basis: string, cond = 'true') => `COALESCE(sum(l.${col}) FILTER (WHERE ${basis} AND ${cond}),0)::float`;
  const pct = (basis: string) => `COALESCE(round((sum(l.defect_length_m) FILTER (WHERE ${basis}) / NULLIF(sum(l.length_sent_m) FILTER (WHERE ${basis} AND l.result_code IS NOT NULL),0) * 100)::numeric, 2),0)::float`;
  const totals = (await db.query(
    `SELECT count(*)::int AS rolls_sent, ${total('length_sent_m', M)} AS meters_sent, COALESCE(sum(l.weight_sent_kg),0)::float AS kg_sent,
            count(*) FILTER (WHERE l.line_status IN ('INSPECTED','IN_RECEIPT','RETURNED'))::int AS rolls_inspected,
            count(*) FILTER (WHERE l.line_status <> 'RETURNED')::int AS rolls_not_returned,
            ${total('length_after_m', M, 'l.result_code IS NOT NULL')} AS good_meters, ${total('length_after_m', K, 'l.result_code IS NOT NULL')} AS good_kg,
            ${total('defect_length_m', M)} AS defect_meters, ${total('defect_length_m', K)} AS defect_kg,
            ${total('variance_m', M)} AS variance_meters, ${total('variance_m', K)} AS variance_kg,
            ${total('length_sent_m', M, "l.result_code='SECOND_GRADE'")} AS second_grade_meters, ${total('length_sent_m', K, "l.result_code='SECOND_GRADE'")} AS second_grade_kg,
            ${total('length_sent_m', M, "l.result_code='REWORK'")} AS rework_meters, ${total('length_sent_m', K, "l.result_code='REWORK'")} AS rework_kg,
            count(*) FILTER (WHERE l.line_status='RETURNED' AND EXISTS (SELECT 1 FROM inspection_result_pieces p WHERE p.line_id=l.id AND p.kind='DEFECT' AND NOT p.voided AND p.fate='PENDING_DECISION'))::int AS defective_pending_decision,
            ${pct(M)} AS defect_pct, ${pct(K)} AS defect_pct_kg
       ${base}`, params)).rows[0];
  const split = (col: string) => `count(*)::int AS rolls, ${total(col, M)} AS meters, ${total(col, K)} AS kg`;
  const byDefect = (await db.query(`SELECT COALESCE(dt.name_ar,'غير محدد') AS name, ${split('defect_length_m')} ${base.replace('WHERE', 'LEFT JOIN inspection_defect_types dt ON dt.id=l.defect_type_id WHERE')} AND l.defect_length_m > 0 GROUP BY 1 ORDER BY 3 DESC, 4 DESC`, params)).rows;
  const byResp = (await db.query(`SELECT COALESCE(l.responsible_party,'UNSPECIFIED') AS code, ${split('defect_length_m')} ${base} AND l.defect_length_m > 0 GROUP BY 1 ORDER BY 3 DESC, 4 DESC`, params)).rows.map((x) => ({ ...x, name: RESPONSIBLE_LABELS[x.code] ?? x.code }));
  const bySource = (await db.query(`SELECT l.source_type AS code, ${split('length_sent_m')} ${base} GROUP BY 1 ORDER BY 3 DESC, 4 DESC`, params)).rows.map((x) => ({ ...x, name: SOURCE_LABELS[x.code] ?? x.code }));
  const pendingReceipts = (await db.query(`SELECT count(*)::int AS n FROM inspection_receipts WHERE company_id=$1 AND status='SUBMITTED'`, [companyId])).rows[0].n;
  return { totals: { ...totals, receipts_pending_approval: pendingReceipts }, byDefect, byResponsible: byResp, bySource };
}

/** أجزاء معيبة بعد اعتماد الاستلام تنتظر قرار الإدارة أو اعتماد الإعدام. */
export async function listPendingDefectPieces(db: Db, companyId: string) {
  return (await db.query(
    `SELECT p.id, p.barcode, p.length_m::float AS length_m, p.fate, d.dispatch_no, l.barcode AS original_barcode, dt.name_ar AS defect_type, l.responsible_party, CASE WHEN fr.entry_basis='WEIGHT' THEN 'kg' ELSE 'meter' END AS unit,
            fi.name AS item_name, fc.name_ar AS color_name
       FROM inspection_result_pieces p JOIN inspection_dispatch_lines l ON l.id=p.line_id JOIN inspection_dispatches d ON d.id=l.dispatch_id JOIN fabric_rolls fr ON fr.id=p.roll_id
       JOIN fabric_items fi ON fi.id=fr.item_id LEFT JOIN fabric_colors fc ON fc.id=fr.color_id LEFT JOIN inspection_defect_types dt ON dt.id=l.defect_type_id
      WHERE p.company_id=$1 AND NOT p.voided AND p.kind='DEFECT' AND l.line_status='RETURNED' AND p.scrap_approved_at IS NULL AND p.fate IN ('SCRAP_PENDING','REWORK','PENDING_DECISION') AND fr.status <> 'DAMAGED'
      ORDER BY d.created_at DESC, p.seq`, [companyId])).rows.map((x) => ({ ...x, responsible_name: x.responsible_party ? RESPONSIBLE_LABELS[x.responsible_party] : null, fate_label: FATE_LABELS[x.fate] }));
}
