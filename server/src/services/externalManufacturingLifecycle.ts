import { assertPeriodOpen } from './accountingPeriodLockService.js';
import { assertFreshVersion } from './realtimeSync.js';
import { assertMovementDateNotFuture, todayYmd } from '../utils/businessDate.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import type { PoolClient } from 'pg';
import {getMixedCostShares} from './mixedExternalCostService.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { generateBarcode, calcWeight, collectBarcodeConflicts, barcodeConflictError } from '../utils/rollHelpers.js';
import { findOrCreateColor } from './purchaseInvoiceService.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';
import { assertNoQualityHold } from './externalJobQualityHold.js';
import { createReturnedRoll } from './externalReturnRoll.js';
import { inheritGeneralCost } from './generalFabricCostService.js';
import { assertBranchPricingCurrency, assertNoServiceBilling, insertJobServices, jobServiceInput, listSupplierServices, normalizeJobServices, syncBillingLines } from './externalMfgService.js';
import {
  AUTO_RECEIPT_EXCESS_PREFIX,
  EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT,
  OVER_RECEIPT_REASON_CODES,
  computeOverReceiptPct,
  formatReceiptExcessReason,
  requiresPrivilegedOverReceiptRole,
  type OverReceiptConfirmation,
  type OverReceiptDetails,
} from '../utils/externalOverReceiptPolicy.js';

export { assertNoQualityHold };

type Db = Pick<PoolClient, 'query'>;
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
function failWithOverReceipt(
  message: string,
  code: 'OVER_RECEIPT' | 'OVER_RECEIPT_MISMATCH' | 'FORBIDDEN',
  overReceipt: OverReceiptDetails,
): never {
  throw Object.assign(new Error(message), { code, overReceipt });
}
const uuid = z.string().uuid();
const text = z.string().trim().min(1).max(2000);
const amount = z.coerce.number().finite().positive().max(999999999).refine(n => Math.abs(n * 1000 - Math.round(n * 1000)) < 0.0001, 'الدقة القصوى ثلاثة منازل');
const optionalAmount = amount.nullable().optional();
const milli = (n: unknown) => Math.round(Number(n || 0) * 1000);

export const overReceiptExcessSchema = z.object({
  confirmed: z.literal(true),
  amountM: amount,
  reasonCode: z.enum(OVER_RECEIPT_REASON_CODES),
  note: z.string().trim().max(1000).optional().nullable(),
}).strict().superRefine((val, ctx) => {
  if (val.reasonCode === 'OTHER' && !val.note?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'يلزم إدخال ملاحظة عند اختيار سبب «أخرى»',
      path: ['note'],
    });
  }
});

async function resolveUserRoleForOverReceipt(db: Db, companyId: string, userId: string, providedRole?: string): Promise<string> {
  if (providedRole) return providedRole;
  const row = (await db.query<{ role: string }>('SELECT role FROM users WHERE id=$1 AND company_id=$2', [userId, companyId])).rows[0];
  return row?.role ?? '';
}
/** ترتيب بنود الإرسال للتوزيع التلقائي: الأقدم ثم الباركود (رقمي) ثم المعرّف — ثابت وقابل للتوقع (كل البنود تُنشأ بمعاملة واحدة بوقت واحد). */
const byLineOrder = (x: { created_at: string | Date; sent_barcode?: string | null; id: string }, y: { created_at: string | Date; sent_barcode?: string | null; id: string }) =>
  new Date(x.created_at).getTime() - new Date(y.created_at).getTime()
  || String(x.sent_barcode ?? '').localeCompare(String(y.sent_barcode ?? ''), 'en', { numeric: true })
  || String(x.id).localeCompare(String(y.id));
type SentLine = { sent_item_id?: string | null; item_id: string; sent_item_name?: string | null };
const sentItemOf = (sl: SentLine) => String(sl.sent_item_id ?? sl.item_id);
/** الخامة المرسلة ضمن المهمة الواحدة = اسمها: قد تكون مسجّلة بأكثر من كود، والمصبغة تردّها كلها كخامة واحدة. */
const sentFabricOf = (sl: SentLine) => {
  const name = String(sl.sent_item_name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  return name || sentItemOf(sl);
};
/** بنود الكود المختار أولاً؛ وإذا لم يكفِ متبقيها لكمية التوب تُضاف بنود الخامة نفسها المرسلة بكود آخر، فلا تُحسب زيادة وفي المهمة متبقٍ منها. */
const linesForItem = <T extends SentLine & { id: string }>(lines: T[], itemId: string, need: number, remaining: Map<string, number>): T[] => {
  const own = lines.filter((sl) => sentItemOf(sl) === itemId);
  if (!own.length || own.reduce((n, sl) => n + Math.max(0, remaining.get(sl.id) ?? 0), 0) >= need) return own;
  const fabric = sentFabricOf(own[0]);
  return [...own, ...lines.filter((sl) => sentItemOf(sl) !== itemId && sentFabricOf(sl) === fabric)];
};
const serviceInput = jobServiceInput;

// Keep only the outstanding physical quantity on the non-available source roll;
// immutable sent_* snapshots retain its original dispatch identity and quantities.
async function syncManufacturingSourceBalances(db: Db, companyId: string, userId: string, jobId: string) {
  const lines = (await db.query(`SELECT l.*,r.length_m,r.actual_weight_kg,r.width_cm,r.gsm,r.entry_basis,
    COALESCE((SELECT SUM(q.length_m) FROM external_job_return_allocations q WHERE q.source_line_id=l.id AND q.company_id=l.company_id),0) AS returned,
    COALESCE((SELECT SUM(s.amount_m) FROM external_job_settlements s WHERE s.source_line_id=l.id AND s.company_id=l.company_id AND s.kind='SHORTAGE'),0) AS shortage
    FROM external_job_lines l JOIN fabric_rolls r ON r.id=l.roll_id AND r.company_id=l.company_id
    WHERE l.job_id=$1 AND l.company_id=$2 AND l.line_status='SENT' AND r.status='AT_EXTERNAL_JOB' ORDER BY r.id FOR UPDATE OF r`, [jobId, companyId])).rows;
  for (const l of lines) {
    const length = Math.max(0, milli(l.sent_length_m) - milli(l.returned) - milli(l.shortage)) / 1000;
    const delta = (milli(length) - milli(l.length_m)) / 1000;
    if (!delta) continue;
    const byKg = l.entry_basis === 'WEIGHT';
    const weight = byKg ? length : (l.actual_weight_kg == null ? null : Number(l.length_m) > 0
      ? Math.round(Number(l.actual_weight_kg) * length / Number(l.length_m) * 1000) / 1000 : 0);
    const calcW = byKg ? null : calcWeight(length, l.width_cm == null ? null : Number(l.width_cm), l.gsm == null ? null : Number(l.gsm));
    await db.query(`UPDATE fabric_rolls SET length_m=$3,actual_weight_kg=$4,calculated_weight_kg=$5,updated_at=now() WHERE id=$1 AND company_id=$2`,
      [l.roll_id, companyId, length, weight, calcW]);
    await db.query(`INSERT INTO inventory_movements(company_id,roll_id,movement_type,old_status,new_status,length_delta_m,reference_type,reference_id,notes,created_by_user_id)
      VALUES($1,$2,'ADJUSTMENT','AT_EXTERNAL_JOB','AT_EXTERNAL_JOB',$3,'EXTERNAL_JOB_RETURN_BALANCE',$4,'تحديث المتبقي خارجياً بعد الاستلام أو التسوية',$5)`,
      [companyId, l.roll_id, delta, jobId, userId]);
  }
}

/**
 * تعديل أتواب استلام مصنعية (دفعة استلام جديدة) قبل انتهاء الاستلام المخزوني والإغلاق:
 * تعديل كمية توب، إزالة توب، أو إضافة توب — مع تحديث المستلَم والمتبقي (التوزيعات + رصيد الأتواب المرسلة) تلقائياً
 * دون تكرار حركات المخزون. يحرس: التوب متاح وسليم ولا حركات لاحقة عليه، المهمة غير مغلقة ولا منتهية مخزونياً.
 */
export async function editManufacturingReceiptRolls(db: Db, companyId: string, userId: string, o: {
  jobId: string; batchId: string; slipId: string; slipNo: string; warehouseId: string; reason: string;
  edits: Array<{ rollId: string; value: number }>;
  removeRollIds: string[];
  adds: Array<{ itemId?: string; colorId?: string | null; value: number; widthCm?: number | null; gsm?: number | null; lotNo?: string | null; notes?: string | null }>;
  excess?: OverReceiptConfirmation;
  userRole?: string;
}): Promise<Array<{ barcode: string; before: string; after: string }>> {
  uuid.parse(o.jobId);
  const job = (await db.query('SELECT * FROM external_jobs WHERE company_id=$1 AND id=$2 FOR UPDATE', [companyId, o.jobId])).rows[0];
  if (job) await assertFreshVersion(db, 'external_jobs', companyId, o.jobId, job.row_version);
  if (!job || job.document_status !== 'CONFIRMED') fail('المهمة غير موجودة أو غير مؤكدة', 'NOT_FOUND');
  // الاستلام القديم (LEGACY_RECEIPT): بلا أرصدة إرسال؛ يُعدَّل ما دامت الفوترة لم تبدأ. الجديد: قبل انتهاء الاستلام المخزوني.
  const legacy = job.job_kind === 'LEGACY_RECEIPT';
  if (!legacy && job.job_kind !== 'PROCESSING') fail('نوع المهمة لا يدعم تعديل الاستلام', 'INVALID_STATE');
  if (job.lifecycle_closed_at) fail('المهمة مغلقة؛ لا تعديل على أتواب الاستلام', 'INVALID_STATE');
  if (!legacy && job.inventory_completed_at) fail('انتهى الاستلام المخزوني لهذه المهمة؛ أعد فتحه (صلاحية المحاسب) ثم عدّل', 'INVALID_STATE');
  await assertNoServiceBilling(db, companyId, o.jobId);
  const kg = job.qty_unit === 'KG';
  const audit: Array<{ barcode: string; before: string; after: string }> = [];
  const unit = kg ? 'كغ' : 'م';
  const loadLine = async (rollId: string) => {
    const r = (await db.query(
      `SELECT rl.id AS return_line_id, rl.defective, rl.length_m AS rl_len, r.id AS roll_id, r.barcode, r.status, r.length_m, r.actual_weight_kg, r.width_cm, r.gsm
         FROM external_job_return_lines rl JOIN fabric_rolls r ON r.id=rl.result_roll_id AND r.company_id=rl.company_id
        WHERE rl.company_id=$1 AND rl.batch_id=$2 AND rl.result_roll_id=$3 FOR UPDATE OF r`, [companyId, o.batchId, rollId])).rows[0];
    if (!r) fail('التوب ليس ضمن استلام هذه الإرسالية', 'VALIDATION');
    if (r.status !== 'AVAILABLE' || r.defective) fail(`التوب ${r.barcode} حالته ${r.status}${r.defective ? ' (معيب)' : ''}؛ لا يُعدَّل إلا السليم المتاح`, 'INVALID_STATE');
    const later = Number((await db.query(
      `SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1 AND roll_id=$2 AND movement_type <> 'EXTERNAL_JOB_RETURNED'
          AND (reference_type IS DISTINCT FROM 'INTAKE_SLIP' OR reference_id::text IS DISTINCT FROM $3)`, [companyId, rollId, o.slipId])).rows[0].n);
    if (later > 0) fail(`التوب ${r.barcode} عليه حركات لاحقة؛ لا يُعدَّل من هنا`, 'INVALID_STATE');
    return r;
  };
  const remainingOf = async (sourceLineId: string) => {
    const r = (await db.query(
      `SELECT l.sent_length_m, l.line_status,
              COALESCE((SELECT SUM(a.length_m) FROM external_job_return_allocations a WHERE a.company_id=l.company_id AND a.source_line_id=l.id),0) AS received,
              COALESCE((SELECT SUM(CASE WHEN s.kind='SHORTAGE' THEN s.amount_m ELSE -s.amount_m END) FROM external_job_settlements s WHERE s.company_id=l.company_id AND s.source_line_id=l.id),0) AS settled
         FROM external_job_lines l WHERE l.id=$1 AND l.company_id=$2`, [sourceLineId, companyId])).rows[0];
    return milli(r.sent_length_m) - milli(r.received) - milli(r.settled);
  };
  const movement = async (rollId: string, oldStatus: string, newStatus: string, delta: number | null, note: string) => db.query(
    `INSERT INTO inventory_movements(company_id,roll_id,movement_type,old_status,new_status,length_delta_m,reference_type,reference_id,reference_no,notes,created_by_user_id)
     VALUES ($1,$2,'ADJUSTMENT',$3,$4,$5,'INTAKE_SLIP',$6,$7,$8,$9)`, [companyId, rollId, oldStatus, newStatus, delta, o.slipId, o.slipNo, `${note}. السبب: ${o.reason}`, userId]);

  if (legacy) {
    for (const e of o.edits) {
      const r = await loadLine(e.rollId);
      const oldVal = Number(r.length_m), delta = (milli(e.value) - milli(oldVal)) / 1000;
      if (!delta) continue;
      const weight = kg ? e.value : (r.actual_weight_kg == null ? null : r.actual_weight_kg);
      await db.query('UPDATE external_job_return_lines SET length_m=$3, weight_kg=$4 WHERE id=$1 AND company_id=$2', [r.return_line_id, companyId, e.value, kg ? e.value : weight]);
      await db.query(
        'UPDATE fabric_rolls SET length_m=$3, actual_weight_kg=$4, calculated_weight_kg=$5, updated_at=now() WHERE id=$1 AND company_id=$2',
        [r.roll_id, companyId, e.value, kg ? e.value : weight, kg ? null : calcWeight(e.value, r.width_cm == null ? null : Number(r.width_cm), r.gsm == null ? null : Number(r.gsm))]);
      await movement(r.roll_id, 'AVAILABLE', 'AVAILABLE', delta, `تعديل كمية استلام المصنعية: ${oldVal} ← ${e.value}`);
      audit.push({ barcode: r.barcode, before: `${oldVal} ${unit}`, after: `${e.value} ${unit}` });
    }
    for (const rollId of o.removeRollIds) {
      const r = await loadLine(rollId);
      await db.query('DELETE FROM external_job_return_line_services WHERE return_line_id=$1', [r.return_line_id]);
      await db.query('DELETE FROM external_job_return_allocations WHERE company_id=$1 AND return_line_id=$2', [companyId, r.return_line_id]);
      await db.query('DELETE FROM external_job_return_lines WHERE company_id=$1 AND id=$2', [companyId, r.return_line_id]);
      await db.query("UPDATE fabric_rolls SET status='INACTIVE', updated_at=now() WHERE id=$1 AND company_id=$2", [r.roll_id, companyId]);
      await movement(r.roll_id, 'AVAILABLE', 'INACTIVE', -Number(r.length_m), 'إزالة توب من استلام المصنعية');
      await db.query('DELETE FROM intake_dispatch_slip_lines WHERE slip_id=$1 AND fabric_roll_id=$2', [o.slipId, r.roll_id]);
      audit.push({ barcode: `${r.barcode}|إزالة من الإرسالية`, before: `${Number(r.length_m)} ${unit}`, after: 'أُزيل (عاد الرصيد للمتبقي)' });
    }
    if (o.adds.length) {
      const services = (await db.query('SELECT service_id FROM external_job_return_services WHERE batch_id=$1', [o.batchId])).rows.map((x) => x.service_id as string);
      for (const a of o.adds) {
        if (!a.itemId) fail('حدّد الخامة للتوب المضاف', 'VALIDATION');
        const made = await createReturnedRoll(db, { companyId, userId, jobId: o.jobId, jobNo: job.job_no, entryBasis: kg ? 'WEIGHT' : 'LENGTH', supplierId: job.supplier_id, batchId: o.batchId, warehouseId: o.warehouseId,
          itemId: a.itemId!, colorId: a.colorId ?? null, lotNo: a.lotNo ?? null, lengthM: a.value, widthCm: a.widthCm ?? null, gsm: a.gsm ?? null, unitCost: null, currency: null, defective: false, notes: a.notes ?? undefined, source: null });
        for (const sid of services) await db.query('INSERT INTO external_job_return_line_services(return_line_id,service_id) VALUES($1,$2)', [made.returnLineId, sid]);
        await db.query('INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES($1,$2)', [o.slipId, made.rollId]);
        audit.push({ barcode: `${made.barcode}|إضافة للإرسالية`, before: '—', after: `${a.value} ${unit}` });
      }
    }
    await syncBillingLines(db, companyId, { jobId: o.jobId });
    return audit;
  }

  // قفل كل سطور الإرسال وتحميل الأرصدة والزيادات قبل أي كتابة لضمان ذرية الفحص والتحقق
  const sourceLines = (await db.query(
    `SELECT l.*, r.item_id, r.unit_cost, r.currency_code, r.width_cm, r.gsm, r.status AS roll_status, i.name AS sent_item_name
       FROM external_job_lines l JOIN fabric_rolls r ON r.id=l.roll_id AND r.company_id=l.company_id
       JOIN fabric_items i ON i.id=COALESCE(l.sent_item_id,r.item_id) AND i.company_id=l.company_id
      WHERE l.job_id=$1 AND l.company_id=$2 ORDER BY r.id FOR UPDATE OF l,r`, [o.jobId, companyId])).rows;
  const receivedTotals = (await db.query(
    `SELECT l.id,
            COALESCE((SELECT SUM(a.length_m) FROM external_job_return_allocations a WHERE a.company_id=l.company_id AND a.source_line_id=l.id),0) AS received,
            COALESCE((SELECT SUM(CASE WHEN s.kind='SHORTAGE' THEN s.amount_m ELSE -s.amount_m END) FROM external_job_settlements s WHERE s.company_id=l.company_id AND s.source_line_id=l.id),0) AS settled,
            COALESCE((SELECT SUM(s.amount_m) FROM external_job_settlements s WHERE s.company_id=l.company_id AND s.source_line_id=l.id AND s.kind='EXCESS'),0) AS existing_excess,
            COALESCE((SELECT SUM(s.amount_m) FROM external_job_settlements s WHERE s.company_id=l.company_id AND s.source_line_id=l.id AND s.kind='EXCESS' AND s.reason LIKE $3),0) AS auto_excess
       FROM external_job_lines l WHERE l.company_id=$1 AND l.job_id=$2`,
    [companyId, o.jobId, `${AUTO_RECEIPT_EXCESS_PREFIX}%`])).rows;

  const fifo = [...sourceLines].sort(byLineOrder);
  const sourceById = new Map(sourceLines.map((sl) => [String(sl.id), sl]));
  const activeSourceLines = fifo.filter((sl) => sl.line_status === 'SENT' && sl.roll_status === 'AT_EXTERNAL_JOB');
  /** بنود الخامة نفسها، ونفس الأوردر وسطره أولاً: الكميات قابلة للتبادل بين بنود الخامة الواحدة وليس بين خامتين. */
  const sameItemLines = (lineId: string) => {
    const base = sourceById.get(lineId)!;
    const sameTarget = (sl: (typeof sourceLines)[number]) => (sl.customer_order_id ?? null) === (base.customer_order_id ?? null)
      && (sl.customer_order_line_id ?? null) === (base.customer_order_line_id ?? null);
    const lines = activeSourceLines.filter((sl) => sentFabricOf(sl) === sentFabricOf(base));
    return [...lines.filter(sameTarget), ...lines.filter((sl) => !sameTarget(sl))];
  };

  const remaining = new Map<string, number>();
  const receivedByLine = new Map<string, number>();
  const existingExcessByLine = new Map<string, number>();
  const autoExcessByLine = new Map<string, number>();
  let totalAutoExcessBeforeMilli = 0;
  for (const sl of sourceLines) {
    const t = receivedTotals.find((x) => x.id === sl.id);
    receivedByLine.set(sl.id, milli(t?.received));
    existingExcessByLine.set(sl.id, milli(t?.existing_excess));
    autoExcessByLine.set(sl.id, milli(t?.auto_excess));
    totalAutoExcessBeforeMilli += milli(t?.auto_excess);
    remaining.set(sl.id, sl.line_status === 'SENT' && sl.roll_status === 'AT_EXTERNAL_JOB' ? milli(sl.sent_length_m) - milli(t?.received) - milli(t?.settled) : 0);
  }

  // قفل وتحميل كل الأتواب المطلوب تعديلها أو إزالتها قبل المحاكاة
  type LoadedEdit = {
    input: { rollId: string; value: number };
    roll: Awaited<ReturnType<typeof loadLine>>;
    allocs: Array<{ id: string; source_line_id: string; length_m: string }>;
    oldVal: number;
    deltaMilli: number;
    /** التوزيع النهائي للتوب على بنود الإرسال بعد التعديل. */
    slices: Map<string, number>;
  };
  const loadedEdits: LoadedEdit[] = [];
  for (const e of o.edits) {
    const r = await loadLine(e.rollId);
    const allocs = (await db.query('SELECT id, source_line_id, length_m FROM external_job_return_allocations WHERE company_id=$1 AND return_line_id=$2 FOR UPDATE', [companyId, r.return_line_id])).rows;
    if (!allocs.length) fail('البند غير متاح للاستلام');
    allocs.sort((x, y) => fifo.findIndex((sl) => sl.id === x.source_line_id) - fifo.findIndex((sl) => sl.id === y.source_line_id));
    const oldVal = Number(r.length_m);
    const deltaMilli = milli(e.value) - milli(oldVal);
    if (!deltaMilli) continue;
    loadedEdits.push({ input: e, roll: r, allocs, oldVal, deltaMilli, slices: new Map(allocs.map((al) => [String(al.source_line_id), milli(al.length_m)])) });
  }
  type LoadedRemove = {
    roll: Awaited<ReturnType<typeof loadLine>>;
    allocs: Array<{ id: string; source_line_id: string; length_m: string }>;
  };
  const loadedRemoves: LoadedRemove[] = [];
  for (const rollId of o.removeRollIds) {
    const r = await loadLine(rollId);
    const allocs = (await db.query('SELECT id, source_line_id, length_m FROM external_job_return_allocations WHERE company_id=$1 AND return_line_id=$2 FOR UPDATE', [companyId, r.return_line_id])).rows;
    loadedRemoves.push({ roll: r, allocs });
  }

  // محاكاة كل التعديلات والإزالات والإضافات قبل أي كتابة لحساب الزيادة الفعلية بعد القفل
  const simRemaining = new Map<string, number>(remaining);
  const freedBySourceLine = new Map<string, number>();
  const plannedExcessBySourceLine = new Map<string, number>();
  const netDeltaByItem = new Map<string, number>();

  for (const rem of loadedRemoves) {
    for (const al of rem.allocs) {
      const m = milli(al.length_m);
      simRemaining.set(al.source_line_id, (simRemaining.get(al.source_line_id) ?? 0) + m);
      freedBySourceLine.set(al.source_line_id, (freedBySourceLine.get(al.source_line_id) ?? 0) + m);
      const sl = sourceById.get(String(al.source_line_id));
      if (sl) {
        const itId = sentFabricOf(sl);
        netDeltaByItem.set(itId, (netDeltaByItem.get(itId) ?? 0) - m);
      }
    }
  }
  for (const ed of loadedEdits) {
    if (ed.deltaMilli >= 0) continue;
    // يُنقَص أولاً من البنود التي تحمل زيادة استلام، ثم من آخر بند
    const order = [...ed.slices.keys()].reverse()
      .sort((x, y) => Number((autoExcessByLine.get(y) ?? 0) > 0) - Number((autoExcessByLine.get(x) ?? 0) > 0));
    let left = -ed.deltaMilli;
    for (const slId of order) {
      const take = Math.min(left, ed.slices.get(slId) ?? 0);
      if (take <= 0) continue;
      ed.slices.set(slId, (ed.slices.get(slId) ?? 0) - take);
      simRemaining.set(slId, (simRemaining.get(slId) ?? 0) + take);
      freedBySourceLine.set(slId, (freedBySourceLine.get(slId) ?? 0) + take);
      left -= take;
    }
    const itId = sentFabricOf(sourceById.get(order[0])!);
    netDeltaByItem.set(itId, (netDeltaByItem.get(itId) ?? 0) + ed.deltaMilli);
  }
  for (const ed of loadedEdits) {
    if (ed.deltaMilli <= 0) continue;
    const ownIds = [...ed.slices.keys()];
    const itId = sentFabricOf(sourceById.get(ownIds[0])!);
    netDeltaByItem.set(itId, (netDeltaByItem.get(itId) ?? 0) + ed.deltaMilli);
    // المتبقي من بنود التوب نفسه، ثم باقي بنود الخامة؛ وما زاد عن كل المتبقي هو الزيادة
    let left = ed.deltaMilli;
    for (const slId of new Set([...ownIds, ...sameItemLines(ownIds[0]).map((sl) => String(sl.id))])) {
      const take = Math.min(left, Math.max(0, simRemaining.get(slId) ?? 0));
      if (take <= 0) continue;
      ed.slices.set(slId, (ed.slices.get(slId) ?? 0) + take);
      simRemaining.set(slId, (simRemaining.get(slId) ?? 0) - take);
      left -= take;
    }
    if (left > 0) {
      const target = ownIds[ownIds.length - 1];
      ed.slices.set(target, (ed.slices.get(target) ?? 0) + left);
      plannedExcessBySourceLine.set(target, (plannedExcessBySourceLine.get(target) ?? 0) + left);
    }
  }

  type PlannedAdd = {
    input: (typeof o.adds)[number];
    slices: Array<{ line: (typeof sourceLines)[number]; milli: number }>;
  };
  const plannedAdds: PlannedAdd[] = [];
  for (const a of o.adds) {
    const need = milli(a.value);
    const eligible = a.itemId ? linesForItem(activeSourceLines, a.itemId, need, simRemaining) : activeSourceLines;
    if (!eligible.length) fail('البند غير متاح للاستلام');
    const openPool = eligible.filter((sl) => (simRemaining.get(sl.id) ?? 0) > 0);
    const openTotal = openPool.reduce((n, sl) => n + (simRemaining.get(sl.id) ?? 0), 0);
    const checkPool = openPool.length > 0 && need <= openTotal ? openPool : eligible;
    const distinctItems = new Set(checkPool.map(sentFabricOf));
    if (distinctItems.size > 1) fail('حدّد الخامة للتوب المضاف؛ في المهمة أكثر من خامة');
    const resolvedItemId = [...distinctItems][0];
    netDeltaByItem.set(resolvedItemId, (netDeltaByItem.get(resolvedItemId) ?? 0) + need);
    if (need > openTotal) {
      const shortfall = need - openTotal;
      const targetLine = eligible[eligible.length - 1];
      plannedExcessBySourceLine.set(targetLine.id, (plannedExcessBySourceLine.get(targetLine.id) ?? 0) + shortfall);
      simRemaining.set(targetLine.id, (simRemaining.get(targetLine.id) ?? 0) + shortfall);
    }
    const activePool = eligible.filter((sl) => (simRemaining.get(sl.id) ?? 0) > 0);
    const single = activePool.find((sl) => (simRemaining.get(sl.id) ?? 0) >= need);
    const slices: Array<{ line: (typeof sourceLines)[number]; milli: number }> = [];
    if (single) {
      slices.push({ line: single, milli: need });
      simRemaining.set(single.id, (simRemaining.get(single.id) ?? 0) - need);
    } else {
      let left = need;
      for (const sl of activePool) {
        const take = Math.min(left, simRemaining.get(sl.id) ?? 0);
        if (take > 0) {
          slices.push({ line: sl, milli: take });
          simRemaining.set(sl.id, (simRemaining.get(sl.id) ?? 0) - take);
          left -= take;
        }
        if (!left) break;
      }
    }
    plannedAdds.push({ input: a, slices });
  }

  const totalExcessMilli = [...plannedExcessBySourceLine.values()].reduce((n, v) => n + v, 0);
  if (totalExcessMilli > 0) {
    const affectedItemIds = new Set<string>();
    for (const [slId] of plannedExcessBySourceLine) {
      const sl = sourceById.get(slId);
      if (sl) affectedItemIds.add(sentFabricOf(sl));
    }
    let maxPct = 0;
    let totalSentAffectedMilli = 0;
    let totalPrevReceivedAffectedMilli = 0;
    let totalNetDeltaAffectedMilli = 0;
    let totalAllExcessAffectedMilli = 0;
    for (const itId of affectedItemIds) {
      const itemLines = sourceLines.filter((sl) => sl.line_status !== 'CANCELLED' && sentFabricOf(sl) === itId);
      const itemSentMilli = itemLines.reduce((n, sl) => n + milli(sl.sent_length_m), 0);
      const itemPrevReceivedMilli = itemLines.reduce((n, sl) => n + (receivedByLine.get(sl.id) ?? 0), 0);
      const itemExistingExcessMilli = itemLines.reduce((n, sl) => n + (existingExcessByLine.get(sl.id) ?? 0), 0);
      const itemNewExcessMilli = itemLines.reduce((n, sl) => n + (plannedExcessBySourceLine.get(sl.id) ?? 0), 0);
      const itemTotalExcessMilli = itemExistingExcessMilli + itemNewExcessMilli;
      const pct = computeOverReceiptPct(itemTotalExcessMilli / 1000, itemSentMilli / 1000);
      if (pct > maxPct) maxPct = pct;
      totalSentAffectedMilli += itemSentMilli;
      totalPrevReceivedAffectedMilli += itemPrevReceivedMilli;
      totalNetDeltaAffectedMilli += Math.max(0, netDeltaByItem.get(itId) ?? 0);
      totalAllExcessAffectedMilli += itemTotalExcessMilli;
    }
    const overReceipt: OverReceiptDetails = {
      sentM: totalSentAffectedMilli / 1000,
      previouslyReceivedM: totalPrevReceivedAffectedMilli / 1000,
      batchM: totalNetDeltaAffectedMilli / 1000,
      excessM: totalExcessMilli / 1000,
      totalExcessM: totalAllExcessAffectedMilli / 1000,
      excessPct: maxPct,
      maxWarehousePct: EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT,
      requiresPrivilegedApproval: requiresPrivilegedOverReceiptRole(maxPct),
      unit: kg ? 'KG' : 'METER',
    };
    if (!o.excess) {
      failWithOverReceipt(
        `الكمية تتجاوز المتبقي بزيادة ${overReceipt.excessM.toFixed(3)} ${unit} (${overReceipt.excessPct}%)؛ يلزم تأكيد الزيادة وسببها`,
        'OVER_RECEIPT',
        overReceipt,
      );
    }
    if (milli(o.excess.amountM) !== totalExcessMilli) {
      failWithOverReceipt(
        `تغيّرت كمية الزيادة الفعلية بعد التحديث (المؤكّد ${Number(o.excess.amountM).toFixed(3)} والفعلي ${overReceipt.excessM.toFixed(3)} ${unit})؛ حدّث البيانات وأعد التأكيد`,
        'OVER_RECEIPT_MISMATCH',
        overReceipt,
      );
    }
    if (overReceipt.requiresPrivilegedApproval) {
      const role = await resolveUserRoleForOverReceipt(db, companyId, userId, o.userRole);
      if (!['admin', 'accountant'].includes(role)) {
        failWithOverReceipt(
          `نسبة الزيادة (${overReceipt.excessPct}%) تتجاوز الحد المسموح للمستودع (${EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT}%)؛ يلزم اعتماد المدير أو المحاسب`,
          'FORBIDDEN',
          overReceipt,
        );
      }
    }
  } else if (o.excess) {
    fail(`لا توجد زيادة فعلية فوق المتبقي (تم إرسال تأكيد زيادة ${Number(o.excess.amountM).toFixed(3)} ${unit})؛ حدّث البيانات وأعد المحاولة`, 'OVER_RECEIPT_MISMATCH');
  }

  // ── تنفيذ الكتابات بعد نجاح كل الفحوصات والتأكيدات ──
  const setAllocation = async (returnLineId: string, sourceLineId: string, valueMilli: number) => {
    if (valueMilli <= 0) {
      await db.query('DELETE FROM external_job_return_allocations WHERE company_id=$1 AND return_line_id=$2 AND source_line_id=$3', [companyId, returnLineId, sourceLineId]);
      return;
    }
    await db.query(
      `INSERT INTO external_job_return_allocations(company_id,job_id,return_line_id,source_line_id,length_m) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (return_line_id, source_line_id) DO UPDATE SET length_m=EXCLUDED.length_m`,
      [companyId, o.jobId, returnLineId, sourceLineId, valueMilli / 1000]);
  };
  if (totalExcessMilli > 0 && o.excess) {
    const excessReason = formatReceiptExcessReason(o.excess.reasonCode, o.excess.note);
    for (const [sourceLineId, excessMilli] of plannedExcessBySourceLine) {
      await db.query(
        `INSERT INTO external_job_settlements(company_id,job_id,source_line_id,amount_m,reason,approved_by,kind,reason_category)
         VALUES($1,$2,$3,$4,$5,$6,'EXCESS','EXCESS')`,
        [companyId, o.jobId, sourceLineId, excessMilli / 1000, excessReason, userId],
      );
    }
    audit.push({
      barcode: 'تسوية زيادة تلقائية|زيادة عند التعديل',
      before: `${(totalAutoExcessBeforeMilli / 1000).toFixed(3)} ${unit}`,
      after: `${((totalAutoExcessBeforeMilli + totalExcessMilli) / 1000).toFixed(3)} ${unit} (${excessReason})`,
    });
    totalAutoExcessBeforeMilli += totalExcessMilli;
  }

  for (const rem of loadedRemoves) {
    const r = rem.roll;
    await db.query('DELETE FROM external_job_return_line_services WHERE return_line_id=$1', [r.return_line_id]);
    await db.query('DELETE FROM external_job_return_allocations WHERE company_id=$1 AND return_line_id=$2', [companyId, r.return_line_id]);
    await db.query('DELETE FROM external_job_return_lines WHERE company_id=$1 AND id=$2', [companyId, r.return_line_id]);
    await db.query("UPDATE fabric_rolls SET status='INACTIVE', updated_at=now() WHERE id=$1 AND company_id=$2", [r.roll_id, companyId]);
    await movement(r.roll_id, 'AVAILABLE', 'INACTIVE', -Number(r.length_m), 'إزالة توب من استلام المصنعية');
    await db.query('DELETE FROM intake_dispatch_slip_lines WHERE slip_id=$1 AND fabric_roll_id=$2', [o.slipId, r.roll_id]);
    audit.push({ barcode: `${r.barcode}|إزالة من الإرسالية`, before: `${Number(r.length_m)} ${unit}`, after: 'أُزيل (عاد الرصيد للمتبقي)' });
  }

  for (const ed of loadedEdits) {
    const r = ed.roll;
    const e = ed.input;
    const oldVal = ed.oldVal;
    const delta = ed.deltaMilli / 1000;
    for (const [sourceLineId, m] of ed.slices) await setAllocation(r.return_line_id, sourceLineId, m);
    const weight = kg ? e.value : (r.actual_weight_kg == null ? null : r.actual_weight_kg);
    await db.query('UPDATE external_job_return_lines SET length_m=$3, weight_kg=$4 WHERE id=$1 AND company_id=$2', [r.return_line_id, companyId, e.value, kg ? e.value : weight]);
    await db.query(
      'UPDATE fabric_rolls SET length_m=$3, actual_weight_kg=$4, calculated_weight_kg=$5, updated_at=now() WHERE id=$1 AND company_id=$2',
      [r.roll_id, companyId, e.value, kg ? e.value : weight, kg ? null : calcWeight(e.value, r.width_cm == null ? null : Number(r.width_cm), r.gsm == null ? null : Number(r.gsm))]);
    await movement(r.roll_id, 'AVAILABLE', 'AVAILABLE', delta, `تعديل كمية استلام المصنعية: ${oldVal} ← ${e.value}`);
    audit.push({ barcode: r.barcode, before: `${oldVal} ${unit}`, after: `${e.value} ${unit}` });
  }

  if (plannedAdds.length) {
    const services = (await db.query('SELECT service_id FROM external_job_return_services WHERE batch_id=$1', [o.batchId])).rows.map((x) => x.service_id as string);
    for (const pa of plannedAdds) {
      const a = pa.input;
      const slices = pa.slices;
      const source = slices[0].line;
      const lineCost = (sl: (typeof slices)[number]) => sl.line.sent_unit_cost ?? sl.line.unit_cost;
      const unitCost = lineCost(slices[0]);
      const made = await createReturnedRoll(db, { companyId, userId, jobId: o.jobId, jobNo: job.job_no, entryBasis: kg ? 'WEIGHT' : 'LENGTH', supplierId: job.supplier_id, batchId: o.batchId, warehouseId: o.warehouseId,
        itemId: a.itemId ?? source.sent_item_id ?? source.item_id, colorId: a.colorId ?? null, fallbackColorId: source.sent_color_id ?? null,
        lotNo: a.lotNo ?? null, lengthM: a.value, widthCm: a.widthCm ?? job.finished_width_cm ?? source.sent_width_cm ?? source.width_cm, gsm: a.gsm ?? job.finished_gsm ?? source.sent_gsm ?? source.gsm,
        unitCost, currency: source.sent_currency_code ?? source.currency_code, defective: false, notes: a.notes ?? undefined,
        source: { lineId: source.id, rollId: source.roll_id, barcode: source.sent_barcode } });
      await db.query('DELETE FROM external_job_return_allocations WHERE company_id=$1 AND return_line_id=$2', [companyId, made.returnLineId]);
      for (const sl of slices) await db.query('INSERT INTO external_job_return_allocations(company_id,job_id,return_line_id,source_line_id,length_m) VALUES($1,$2,$3,$4,$5)', [companyId, o.jobId, made.returnLineId, sl.line.id, sl.milli / 1000]);
      await inheritGeneralCost(db, companyId, made.rollId, slices.map((sl) => ({ rollId: String(sl.line.roll_id), qty: sl.milli })), false);
      for (const sid of services) await db.query('INSERT INTO external_job_return_line_services(return_line_id,service_id) VALUES($1,$2)', [made.returnLineId, sid]);
      await db.query('INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES($1,$2)', [o.slipId, made.rollId]);
      audit.push({ barcode: `${made.barcode}|إضافة للإرسالية`, before: '—', after: `${a.value} ${unit}` });
    }
  }

  // عند تنقيص أو إزالة توب: تُخفَّض زيادات الاستلام المسجّلة آلياً فقط بنفس المقدار حتى لا يبقى متبقٍ وهمي.
  // تسويات المحاسب اليدوية (بدون بادئة «زيادة عند الاستلام:») لا تُلمس أبداً.
  if (freedBySourceLine.size > 0) {
    let reducedAutoExcessMilli = 0;
    /** يخفّض زيادات الاستلام الآلية على بند (الأحدث أولاً) ويرجع ما خُفِّض فعلاً. */
    const reduceAutoExcess = async (sourceLineId: string, maxMilli: number) => {
      const autoRows = (await db.query<{ id: string; amount_m: string }>(
        `SELECT id, amount_m FROM external_job_settlements
          WHERE company_id=$1 AND job_id=$2 AND source_line_id=$3
            AND kind='EXCESS' AND reason LIKE $4
          ORDER BY approved_at DESC, id DESC FOR UPDATE`,
        [companyId, o.jobId, sourceLineId, `${AUTO_RECEIPT_EXCESS_PREFIX}%`])).rows;
      let left = maxMilli;
      for (const row of autoRows) {
        if (left <= 0) break;
        const take = Math.min(left, milli(row.amount_m));
        if (take === milli(row.amount_m)) await db.query('DELETE FROM external_job_settlements WHERE id=$1 AND company_id=$2', [row.id, companyId]);
        else await db.query('UPDATE external_job_settlements SET amount_m=$3 WHERE id=$1 AND company_id=$2', [row.id, companyId, (milli(row.amount_m) - take) / 1000]);
        left -= take;
      }
      return maxMilli - left;
    };
    for (const [sourceLineId, freedMilli] of freedBySourceLine) {
      let toReduce = Math.min(freedMilli, Math.max(0, await remainingOf(sourceLineId)));
      if (toReduce <= 0) continue;
      const own = await reduceAutoExcess(sourceLineId, toReduce);
      reducedAutoExcessMilli += own;
      toReduce -= own;
      // الزيادة قد تكون مسجّلة على بند آخر من نفس الخامة: يُنقل منه الاستلام الزائد إلى البند المفتوح وتُلغى الزيادة بنفس المقدار
      for (const donor of sameItemLines(sourceLineId)) {
        if (toReduce <= 0) break;
        if (donor.id === sourceLineId) continue;
        const donorAllocs = (await db.query<{ return_line_id: string; length_m: string }>(
          `SELECT a.return_line_id, a.length_m FROM external_job_return_allocations a
             JOIN external_job_return_lines rl ON rl.id=a.return_line_id AND rl.company_id=a.company_id
             JOIN external_job_return_batches b ON b.id=rl.batch_id AND b.company_id=rl.company_id
            WHERE a.company_id=$1 AND a.source_line_id=$2 ORDER BY b.received_at DESC, a.length_m DESC, a.id FOR UPDATE OF a`, [companyId, donor.id])).rows;
        const movable = donorAllocs.reduce((n, al) => n + milli(al.length_m), 0);
        const moved = await reduceAutoExcess(donor.id, Math.min(toReduce, movable));
        let left = moved;
        for (const al of donorAllocs) {
          if (left <= 0) break;
          const take = Math.min(left, milli(al.length_m));
          const onOpen = (await db.query('SELECT length_m FROM external_job_return_allocations WHERE company_id=$1 AND return_line_id=$2 AND source_line_id=$3', [companyId, al.return_line_id, sourceLineId])).rows[0];
          await setAllocation(al.return_line_id, donor.id, milli(al.length_m) - take);
          await setAllocation(al.return_line_id, sourceLineId, milli(onOpen?.length_m) + take);
          left -= take;
        }
        reducedAutoExcessMilli += moved;
        toReduce -= moved;
      }
    }
    if (reducedAutoExcessMilli > 0) {
      audit.push({
        barcode: 'تسوية زيادة تلقائية|تخفيض بعد التعديل',
        before: `${(totalAutoExcessBeforeMilli / 1000).toFixed(3)} ${unit}`,
        after: `${(Math.max(0, totalAutoExcessBeforeMilli - reducedAutoExcessMilli) / 1000).toFixed(3)} ${unit}`,
      });
    }
  }

  await syncManufacturingSourceBalances(db, companyId, userId, o.jobId);
  await syncBillingLines(db, companyId, { jobId: o.jobId });
  return audit;
}

export async function lockManufacturingJob(db: Db, companyId: string, jobId: string) {
  uuid.parse(jobId);
  const r = await db.query('SELECT * FROM external_jobs WHERE company_id=$1 AND id=$2 FOR UPDATE', [companyId, jobId]);
  const job = r.rows[0];
  if (!job) fail('المهمة غير موجودة', 'NOT_FOUND');
  await assertFreshVersion(db, 'external_jobs', companyId, jobId, job.row_version);
  if (job.job_kind !== 'PROCESSING' || job.document_status !== 'CONFIRMED') fail('يلزم مهمة مصنعية مؤكدة');
  return job;
}

/** المحاسب لا يسوّي ولا يسعّر قبل أن ينهي المخزن الاستلام (المهام ذات الاستلام القديم مستثناة). */
async function requireInventoryCompleted(db: Db, companyId: string, job: { id: string; inventory_completed_at?: string | null }) {
  if (job.inventory_completed_at) return;
  const legacy = await db.query('SELECT 1 FROM external_job_receipts WHERE company_id=$1 AND job_id=$2 LIMIT 1', [companyId, job.id]);
  if (legacy.rows.length) return;
  fail('أنهِ الاستلام المخزوني للمهمة أولاً؛ بعدها تنتقل للمحاسب للتسوية والتسعير');
}

/** زر «انتهت مخزونياً»: يقفل الاستلام ويسلّم المهمة للمحاسب. الفرق المتبقي (إن وُجد) يسوّيه المحاسب. */
export async function completeManufacturingInventory(db: Db, companyId: string, userId: string, jobId: string) {
  const job = await lockManufacturingJob(db, companyId, jobId);
  if (job.lifecycle_closed_at) fail('المهمة مغلقة');
  await assertNewReceiptMode(db, companyId, jobId);
  if (job.inventory_completed_at) return;
  await db.query('UPDATE external_jobs SET inventory_completed_at=now(),inventory_completed_by=$3,updated_at=now() WHERE id=$1 AND company_id=$2', [jobId, companyId, userId]);
}

/** إعادة فتح الاستلام (للمحاسب/المدير) ما دامت الفاتورة غير مرحّلة والمهمة غير مغلقة. */
export async function reopenManufacturingInventory(db: Db, companyId: string, _userId: string, jobId: string) {
  const job = await lockManufacturingJob(db, companyId, jobId);
  if (job.lifecycle_closed_at) fail('المهمة مغلقة');
  if (job.fee_posted_at) fail('تم ترحيل الفاتورة؛ لا يمكن إعادة فتح الاستلام');
  await db.query('UPDATE external_jobs SET inventory_completed_at=NULL,inventory_completed_by=NULL,updated_at=now() WHERE id=$1 AND company_id=$2', [jobId, companyId]);
}

export async function assertNoLifecycleReturns(db: Db, companyId: string, jobId: string) {
  const r = await db.query(`SELECT 1 FROM external_job_return_batches WHERE company_id=$1 AND job_id=$2
    UNION ALL SELECT 1 FROM external_job_settlements WHERE company_id=$1 AND job_id=$2 LIMIT 1`, [companyId, jobId]);
  if (r.rows.length) fail('بدأ استلام هذه المهمة على دفعات؛ استخدم مسار استلام المصنعية', 'INVALID_STATE');
}

export async function assertLegacyReceiptAllowed(db: Db, companyId: string, jobId: string) {
  await assertNoLifecycleReturns(db, companyId, jobId);
  if ((await db.query('SELECT 1 FROM external_job_services WHERE company_id=$1 AND job_id=$2 LIMIT 1', [companyId, jobId])).rows.length) fail('استخدم استلام المصنعية على دفعات لهذه المهمة', 'INVALID_STATE');
}

async function assertNewReceiptMode(db: Db, companyId: string, jobId: string) {
  const old = await db.query(`SELECT 1 FROM external_job_receipts WHERE company_id=$1 AND job_id=$2
    UNION ALL SELECT 1 FROM external_job_lines WHERE company_id=$1 AND job_id=$2 AND line_status='RECEIVED' LIMIT 1`, [companyId, jobId]);
  if (old.rows.length) fail('لهذه المهمة استلام بالنظام السابق؛ يلزم مراجعته وترحيله يدوياً قبل استخدام الدفعات', 'INVALID_STATE');
}

async function captureManufacturingSnapshots(db: Db, companyId: string, jobId: string) {
  await db.query(`UPDATE external_job_lines l SET sent_weight_kg=COALESCE(l.sent_weight_kg,r.actual_weight_kg,r.calculated_weight_kg),
    sent_unit_cost=COALESCE(l.sent_unit_cost,r.unit_cost), sent_currency_code=COALESCE(l.sent_currency_code,r.currency_code),
    sent_warehouse_id=COALESCE(l.sent_warehouse_id,r.warehouse_id),sent_item_id=COALESCE(l.sent_item_id,r.item_id),
    sent_width_cm=COALESCE(l.sent_width_cm,r.width_cm),sent_gsm=COALESCE(l.sent_gsm,r.gsm),sent_roll_no=COALESCE(l.sent_roll_no,r.roll_no)
    FROM fabric_rolls r WHERE l.job_id=$1 AND l.company_id=$2 AND r.id=l.roll_id AND r.company_id=l.company_id
    AND NOT EXISTS(SELECT 1 FROM external_job_return_batches b WHERE b.job_id=l.job_id AND b.company_id=l.company_id)
    AND NOT EXISTS(SELECT 1 FROM external_job_settlements s WHERE s.job_id=l.job_id AND s.company_id=l.company_id)`, [jobId, companyId]);
}

export async function initializeManufacturing(db: Db, companyId: string, jobId: string, raw: unknown) {
  const input = z.object({ services: z.array(serviceInput).max(30).optional(), previousJobId: uuid.nullable().optional() }).parse(raw);
  if (input.previousJobId) {
    const p = await db.query(`SELECT 1 FROM external_jobs WHERE id=$1 AND company_id=$2 AND job_kind='PROCESSING' AND document_status='CONFIRMED'`, [input.previousJobId, companyId]);
    if (!p.rows.length || input.previousJobId === jobId) fail('المهمة السابقة غير صالحة');
    const linked = await db.query(`SELECT 1 FROM external_job_lines l JOIN external_job_return_lines r ON r.result_roll_id=l.roll_id AND r.company_id=l.company_id
      WHERE l.job_id=$1 AND l.company_id=$2 AND r.job_id=$3 LIMIT 1`, [jobId, companyId, input.previousJobId]);
    if (!linked.rows.length) fail('يجب أن تتضمن المرحلة التالية رولة راجعة من المهمة السابقة');
    await db.query('UPDATE external_jobs SET previous_job_id=$3 WHERE id=$1 AND company_id=$2', [jobId, companyId, input.previousJobId]);
  }
  await captureManufacturingSnapshots(db, companyId, jobId);
  const jobRow = (await db.query('SELECT supplier_id,preparation_type_id,qty_unit FROM external_jobs WHERE id=$1 AND company_id=$2', [jobId, companyId])).rows[0];
  const defaultBasis = jobRow?.qty_unit === 'KG' ? ('KG' as const) : ('METER' as const);
  const list = input.services?.length ? await normalizeJobServices(db, companyId, jobRow.supplier_id, input.services)
    : (await db.query(`SELECT COALESCE(p.name,'مصنعية') AS name,
    (SELECT SUM(sent_length_m) FROM external_job_lines WHERE job_id=j.id AND company_id=j.company_id) AS quantity
    FROM external_jobs j LEFT JOIN external_job_preparation_types p ON p.id=j.preparation_type_id AND p.company_id=j.company_id
    WHERE j.id=$1 AND j.company_id=$2`, [jobId, companyId])).rows.map(s => ({ name: s.name as string, quantity: Number(s.quantity), basis: defaultBasis, scopeType: 'JOB' as const, serviceId: (jobRow.preparation_type_id as string | null) ?? null }));
  await insertJobServices(db, companyId, jobId, list);
}

export async function replaceManufacturingServices(db: Db, companyId: string, jobId: string, raw: unknown) {
  const input = z.object({ services: z.array(serviceInput).min(1).max(30) }).strict().parse(raw);
  const job = await lockManufacturingJob(db, companyId, jobId);
  if (job.fee_amount !== null || job.fee_posted_at || job.lifecycle_closed_at) fail('لا يمكن تغيير الخدمات بعد التسعير أو الإغلاق');
  await assertNoLifecycleReturns(db, companyId, jobId);
  await assertNewReceiptMode(db, companyId, jobId);
  const list = await normalizeJobServices(db, companyId, job.supplier_id, input.services);
  await db.query('DELETE FROM external_job_services WHERE job_id=$1 AND company_id=$2', [jobId, companyId]);
  await insertJobServices(db, companyId, jobId, list);
}

export async function assertLegacyPricing(db: Db, companyId: string, jobId: string) {
  await db.query('SELECT id FROM external_jobs WHERE company_id=$1 AND id=$2 FOR UPDATE', [companyId, jobId]);
  await assertNoServiceBilling(db, companyId, jobId);
  if ((await db.query('SELECT 1 FROM external_job_services WHERE company_id=$1 AND job_id=$2 LIMIT 1', [companyId, jobId])).rows.length) fail('استخدم تبويب تسعير خدمات المصنعية؛ الأجرة المتفق عليها مرتبطة به', 'INVALID_STATE');
}

export async function manufacturingOverview(db: Db, companyId: string, jobId: string) {
  uuid.parse(jobId);
  const job = (await db.query(`SELECT j.*,s.name AS supplier_name,p.name AS preparation_type_name,
    EXISTS(SELECT 1 FROM manufacturing_cost_closures c WHERE c.company_id=j.company_id AND c.work_order_id IN (SELECT l.work_order_id FROM manufacturing_external_links l WHERE l.company_id=j.company_id AND l.job_id=j.id UNION SELECT a.work_order_id FROM manufacturing_external_cost_shares a WHERE a.company_id=j.company_id AND a.job_id=j.id)) AS production_cost_closed FROM external_jobs j
    JOIN suppliers s ON s.id=j.supplier_id AND s.company_id=j.company_id
    LEFT JOIN external_job_preparation_types p ON p.id=j.preparation_type_id AND p.company_id=j.company_id
    WHERE j.id=$1 AND j.company_id=$2 AND j.job_kind='PROCESSING'`, [jobId, companyId])).rows[0];
  if (!job) fail('المهمة غير موجودة', 'NOT_FOUND');
  const lines = (await db.query(`SELECT l.*,r.barcode,COALESCE(l.sent_roll_no,r.roll_no) AS roll_no,r.item_id,r.color_id,
    r.entry_basis AS sent_entry_basis,
    COALESCE(l.sent_width_cm,r.width_cm) AS width_cm,COALESCE(l.sent_gsm,r.gsm) AS gsm,
    COALESCE(l.sent_weight_kg,r.actual_weight_kg,r.calculated_weight_kg) AS sent_weight_display,
    i.name AS item_name,i.internal_code,i.supplier_code,i.design_code,i.design_no,c.name_ar AS color_name,
    (SELECT o.order_no FROM customer_orders o WHERE o.company_id=l.company_id AND o.id=l.customer_order_id) AS customer_order_no,
    (SELECT ol.line_no FROM customer_order_lines ol WHERE ol.company_id=l.company_id AND ol.id=l.customer_order_line_id) AS customer_order_line_no,
    COALESCE((SELECT SUM(x.length_m) FROM external_job_return_allocations x WHERE x.source_line_id=l.id AND x.company_id=l.company_id),0) AS returned_m,
    COALESCE((SELECT SUM(x.amount_m) FROM external_job_settlements x WHERE x.source_line_id=l.id AND x.company_id=l.company_id AND x.kind='SHORTAGE'),0) AS shortage_m,
    COALESCE((SELECT SUM(x.amount_m) FROM external_job_settlements x WHERE x.source_line_id=l.id AND x.company_id=l.company_id AND x.kind='EXCESS'),0) AS excess_m
    FROM external_job_lines l JOIN fabric_rolls r ON r.id=l.roll_id AND r.company_id=l.company_id
    JOIN fabric_items i ON i.id=COALESCE(l.sent_item_id,r.item_id) AND i.company_id=l.company_id
    LEFT JOIN fabric_colors c ON c.id=l.sent_color_id AND c.company_id=l.company_id
    WHERE l.job_id=$1 AND l.company_id=$2 AND l.line_status<>'CANCELLED' ORDER BY l.id`, [jobId, companyId])).rows;
  const services = (await db.query('SELECT * FROM external_job_services WHERE job_id=$1 AND company_id=$2 ORDER BY id', [jobId, companyId])).rows;
  const batches = (await db.query(`SELECT b.*,COALESCE((SELECT jsonb_agg(jsonb_build_object('id',q.id,'source_line_id',q.source_line_id,
    'customer_order_id',q.customer_order_id,'customer_order_line_id',q.customer_order_line_id,'original_barcode',q.original_barcode,'barcode',r.barcode,'lot_no',NULLIF(r.lot_no,''),'length_m',q.length_m,'weight_kg',q.weight_kg,'defective',q.defective,
    'defect_reason',q.defect_reason,'responsible_party',q.responsible_party,'notes',q.notes,'resolution',q.resolution,
    'resolution_notes',q.resolution_notes,'resolved_at',q.resolved_at,'status',r.status,
    'item_name',ri.name,'internal_code',ri.internal_code,'supplier_code',ri.supplier_code,'result_color_name',rc.name_ar,'result_color_code',rc.color_code,'entry_basis',r.entry_basis,
    'current_length_m',r.length_m,'sale_id',sale.id,'sale_no',sale.invoice_no,'sale_status',sale.document_status))
    FROM external_job_return_lines q JOIN fabric_rolls r ON r.id=q.result_roll_id AND r.company_id=q.company_id
    LEFT JOIN fabric_items ri ON ri.id=r.item_id AND ri.company_id=r.company_id
    LEFT JOIN fabric_colors rc ON rc.id=r.color_id AND rc.company_id=r.company_id
    LEFT JOIN LATERAL (SELECT si.id,si.invoice_no,si.document_status FROM sales_invoice_lines sl
      JOIN sales_invoices si ON si.id=sl.invoice_id AND si.company_id=sl.company_id
      WHERE sl.company_id=r.company_id AND sl.fabric_roll_id=r.id AND si.document_status IN ('DRAFT','CONFIRMED')
      ORDER BY si.created_at DESC LIMIT 1) sale ON true
    WHERE q.batch_id=b.id AND q.company_id=b.company_id),'[]') AS lines,
    ARRAY(SELECT service_id FROM external_job_return_services WHERE batch_id=b.id) AS service_ids,
    (SELECT jsonb_build_object('id',s.id,'slip_no',s.slip_no) FROM intake_dispatch_slips s
      WHERE s.return_batch_id=b.id AND s.company_id=b.company_id ORDER BY s.created_at LIMIT 1) AS slip
    FROM external_job_return_batches b WHERE b.job_id=$1 AND b.company_id=$2 ORDER BY received_at`, [jobId, companyId])).rows;
  const settlements = (await db.query('SELECT * FROM external_job_settlements WHERE job_id=$1 AND company_id=$2 ORDER BY approved_at', [jobId, companyId])).rows;
  const legacy = (await db.query(`SELECT q.*,r.barcode AS result_roll_barcode,w.name AS destination_warehouse_name
    FROM external_job_receipts q LEFT JOIN fabric_rolls r ON r.id=q.result_roll_id AND r.company_id=q.company_id
    LEFT JOIN warehouses w ON w.id=q.destination_warehouse_id AND w.company_id=q.company_id
    WHERE q.job_id=$1 AND q.company_id=$2`, [jobId, companyId])).rows;
  const legacyMode = !!legacy.length || (!batches.length && !settlements.length && lines.some(l => l.line_status === 'RECEIVED'));
  // Read-only projection: never allocate a historic aggregate receipt to individual rolls.
  const displayLines = legacyMode && !legacy.length ? lines.map(l => ({ ...l,
    returned_m: l.line_status === 'RECEIVED' ? l.new_length_m ?? l.sent_length_m ?? '0' : '0',
  })) : lines;
  const billingLines = (await db.query(
    `SELECT bl.id, bl.job_service_id, COALESCE(js.name, 'خدمة') AS service_name,
            bl.pricing_unit, bl.accepted_qty, bl.received_qty, bl.unit_price, bl.total,
            bl.currency_code, bl.status, esi.invoice_no, esi.status AS invoice_status,
            esi.created_at AS invoice_created_at
       FROM external_service_billing_lines bl
       LEFT JOIN external_job_services js ON js.id = bl.job_service_id AND js.company_id = bl.company_id
       LEFT JOIN external_service_invoices esi ON esi.id = bl.invoice_id AND esi.company_id = bl.company_id
      WHERE bl.job_id = $1 AND bl.company_id = $2 AND bl.status <> 'EXCLUDED'
      ORDER BY bl.created_at ASC, bl.id ASC`,
    [jobId, companyId],
  )).rows;
  const postedLines = billingLines.filter((b) => b.status === 'INVOICED' && b.invoice_status === 'POSTED');
  const draftInvLines = billingLines.filter((b) => b.status === 'INVOICED' && b.invoice_status && b.invoice_status !== 'POSTED' && b.invoice_status !== 'VOIDED');
  const pricedLines = billingLines.filter((b) => b.status === 'PRICED');
  const billingStatus: 'POSTED' | 'INVOICED_DRAFT' | 'PRICED_PENDING' | 'UNPRICED' =
    postedLines.length > 0 || job.fee_posted_at
      ? 'POSTED'
      : draftInvLines.length > 0
        ? 'INVOICED_DRAFT'
        : pricedLines.length > 0 || job.fee_amount != null
          ? 'PRICED_PENDING'
          : 'UNPRICED';
  const sumTotal = (arr: Array<Record<string, unknown>>) => arr.reduce((s, x) => s + Number(x.total ?? 0), 0);
  const billedInvoiceNo = (postedLines[0]?.invoice_no ?? draftInvLines[0]?.invoice_no ?? null) as string | null;
  const billedFeeAmount = postedLines.length > 0
    ? sumTotal(postedLines)
    : draftInvLines.length > 0
      ? sumTotal(draftInvLines)
      : pricedLines.length > 0
        ? sumTotal(pricedLines)
        : (job.fee_amount != null ? Number(job.fee_amount) : null);
  const billedFeeCurrencyCode = (postedLines[0]?.currency_code ?? draftInvLines[0]?.currency_code ?? pricedLines[0]?.currency_code ?? job.fee_currency_code ?? null) as string | null;
  const billedFeePostedAt = (postedLines[0]?.invoice_created_at ?? job.fee_posted_at ?? null) as string | null;
  const enrichedJob = {
    ...job,
    billing_status: billingStatus,
    billed_invoice_no: billedInvoiceNo,
    billed_fee_amount: billedFeeAmount != null ? Number(billedFeeAmount.toFixed(2)) : null,
    billed_fee_currency_code: billedFeeCurrencyCode,
    billed_fee_posted_at: billedFeePostedAt,
  };
  return {
    job: enrichedJob,
    lines: displayLines,
    services,
    billingLines,
    batches,
    settlements,
    legacy,
    legacyMode,
    costShares: await getMixedCostShares(db, companyId, jobId),
    costAllocationTotalUsd: job.fee_amount == null || !Number(job.fee_exchange_rate_to_usd) ? null : Number(job.fee_amount) / Number(job.fee_exchange_rate_to_usd),
  };
}

const returnSchema = z.object({
  requestId: uuid, dyePaperNo: text, notes: text.optional(), movementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  attachments: z.array(z.string().max(1000).refine(v => /^https:\/\//i.test(v) || /^\/uploads\//.test(v), 'رابط مرفق غير صالح')).max(10).default([]),
  destinationWarehouseId: uuid, destinationLocationId: uuid.nullable().optional(),
  completedServiceIds: z.array(uuid).max(30).default([]),
  /** خدمات إضافية نُفّذت فعلاً ومعتمدة ضمن خدمات المورد (تُوثَّق كاختلاف عن الإرسالية). */
  extraServices: z.array(z.object({ serviceId: uuid, reason: text }).strict()).max(10).default([]),
  /** تأكيد صريح عند الاستلام بكمية أكبر من المتبقي. */
  excess: overReceiptExcessSchema.optional(),
  lines: z.array(z.object({ sourceLineId: uuid.optional(),
    /** الخدمات المنفذة على هذا التوب تحديداً (من خدمات الإرسالية)؛ بدونها يرث التوب خدمات الدفعة. */
    serviceIds: z.array(uuid).max(30).optional(), extraServiceIds: z.array(uuid).max(10).optional(), itemId: uuid.optional(),
    /** خامة/لون/فاريانت الرول الراجع من شجرة التصنيف؛ قد تختلف عن الخامة المرسلة (بوبلين ← شامريه). */
    resultItemId: uuid.optional(), resultVariantId: uuid.nullable().optional(),
    targetRef: z.object({ customerOrderId: uuid.nullable(), customerOrderLineId: uuid.nullable() }).strict().optional(),
    lengthM: amount, weightKg: optionalAmount, entryBasis: z.enum(['LENGTH', 'WEIGHT']).optional(),
    barcode: z.string().trim().min(1).max(200).optional(), lotNo: z.string().trim().max(120).nullable().optional(), colorId: uuid.nullable().optional(),
    colorName: z.string().trim().max(200).optional(), colorCode: z.string().trim().max(100).optional(),
    widthCm: optionalAmount, gsm: optionalAmount,
    defective: z.boolean().default(false), defectReason: z.enum(['DYE_HOUSE', 'INTERNAL_KNITTING', 'OTHER']).optional(),
    responsibleParty: text.optional(), notes: text.optional(),
  }).strict()).min(1).max(500),
}).strict();

export async function receiveManufacturingBatch(
  db: Db,
  companyId: string,
  userId: string,
  jobId: string,
  raw: unknown,
  opts?: { userRole?: string },
) {
  const input = returnSchema.parse(raw);
  if (new Set(input.completedServiceIds).size !== input.completedServiceIds.length) fail('تكرار الخدمة');
  const hash = createHash('sha256').update(JSON.stringify({ jobId, ...input })).digest('hex');
  // Serializes same-company request keys across jobs as well as same-job returns.
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [companyId + ':' + input.requestId]);
  const job = await lockManufacturingJob(db, companyId, jobId);
  const prior = (await db.query('SELECT id,request_hash FROM external_job_return_batches WHERE company_id=$1 AND request_id=$2', [companyId, input.requestId])).rows[0];
  if (prior) { if (prior.request_hash !== hash) fail('رقم الطلب مستخدم بمحتوى مختلف', 'DUPLICATE'); return { id: prior.id, duplicate: true }; }
  if (job.lifecycle_closed_at) fail('المهمة مغلقة');
  if (job.inventory_completed_at) fail('انتهى الاستلام المخزوني لهذه المهمة؛ أعد فتحه من المحاسب أولاً');
  await assertNewReceiptMode(db, companyId, jobId);
  await captureManufacturingSnapshots(db, companyId, jobId);
  const wh = await db.query('SELECT 1 FROM warehouses WHERE id=$1 AND company_id=$2 AND is_active=true FOR SHARE', [input.destinationWarehouseId, companyId]);
  if (!wh.rows.length) fail('المستودع غير صالح');
  if (input.destinationLocationId && !(await db.query('SELECT 1 FROM warehouse_locations WHERE id=$1 AND warehouse_id=$2 AND company_id=$3 AND is_active=true', [input.destinationLocationId, input.destinationWarehouseId, companyId])).rows.length) fail('موقع التخزين غير صالح');
  for (const id of [...input.completedServiceIds, ...input.lines.flatMap(l => l.serviceIds ?? [])]) if (!(await db.query('SELECT 1 FROM external_job_services WHERE id=$1 AND job_id=$2 AND company_id=$3', [id, jobId, companyId])).rows.length) fail('الخدمة ليست تابعة للمهمة');
  const kgJob = job.qty_unit === 'KG';
  for (const l of input.lines) {
    if (kgJob !== (l.entryBasis === 'WEIGHT')) fail(kgJob ? 'هذه المهمة بوحدة الكيلو: أدخل الأتواب الراجعة بالوزن (كغ)' : 'هذه المهمة بالأمتار: لا يمكن استلام أتواب بالوزن عليها');
  }
  const sourceLines = (await db.query(`SELECT l.*,r.item_id,r.unit_cost,r.currency_code,r.width_cm,r.gsm,r.status AS roll_status, i.name AS sent_item_name
    FROM external_job_lines l JOIN fabric_rolls r ON r.id=l.roll_id AND r.company_id=l.company_id
    JOIN fabric_items i ON i.id=COALESCE(l.sent_item_id,r.item_id) AND i.company_id=l.company_id
    WHERE l.job_id=$1 AND l.company_id=$2 ORDER BY r.id FOR UPDATE OF l,r`, [jobId, companyId])).rows;
  // الاستلام بمرجع الكمية الإجمالية (ملاحظة بشير): لا يختار المستخدم «البكرة المرسلة». يُوزَّع كل رول راجع تلقائياً
  // على بنود الإرسال بحدود المتبقي لكل بند: يُفضَّل بند واحد يتسع له، وإلا يُقسَّم بالتتابع (الأقدم أولاً).
  // sourceLineId اختياري لفرض بند بعينه، وitemId/targetRef اختياريان لحصر التوزيع بخامة أو بأوردر/سطر لون معيّن.
  const receivedTotals = (await db.query(`SELECT l.id,
    COALESCE((SELECT SUM(a.length_m) FROM external_job_return_allocations a WHERE a.company_id=l.company_id AND a.source_line_id=l.id),0) AS received,
    COALESCE((SELECT SUM(CASE WHEN s.kind='SHORTAGE' THEN s.amount_m ELSE -s.amount_m END) FROM external_job_settlements s WHERE s.company_id=l.company_id AND s.source_line_id=l.id),0) AS settled,
    COALESCE((SELECT SUM(s.amount_m) FROM external_job_settlements s WHERE s.company_id=l.company_id AND s.source_line_id=l.id AND s.kind='EXCESS'),0) AS existing_excess
    FROM external_job_lines l WHERE l.company_id=$1 AND l.job_id=$2`, [companyId, jobId])).rows;
  const remaining = new Map<string, number>();
  const receivedByLine = new Map<string, number>();
  const existingExcessByLine = new Map<string, number>();
  for (const sl of sourceLines) {
    const t = receivedTotals.find(x => x.id === sl.id);
    receivedByLine.set(sl.id, milli(t?.received));
    existingExcessByLine.set(sl.id, milli(t?.existing_excess));
    remaining.set(sl.id, sl.line_status === 'SENT' && sl.roll_status === 'AT_EXTERNAL_JOB' ? milli(sl.sent_length_m) - milli(t?.received) - milli(t?.settled) : 0);
  }
  const fifo = [...sourceLines].sort(byLineOrder);
  const activeSourceLines = fifo.filter(sl => sl.line_status === 'SENT' && sl.roll_status === 'AT_EXTERNAL_JOB');

  // محاكاة التوزيع قبل أي كتابة لاكتشاف أي زيادة فوق المتبقي وحساب الزيادة الفعلية بعد القفل.
  const simRemaining = new Map<string, number>(remaining);
  const plannedExcessBySourceLine = new Map<string, number>();
  const batchMilliByItem = new Map<string, number>();
  const filterPool = (
    base: typeof sourceLines,
    need: number,
    left: Map<string, number>,
    want: { sourceLineId?: string; itemId?: string; targetRef?: { customerOrderId: string | null; customerOrderLineId: string | null } },
  ) => {
    let pool = base;
    if (want.sourceLineId) pool = pool.filter(sl => sl.id === want.sourceLineId);
    if (want.targetRef) pool = pool.filter(sl => (sl.customer_order_id ?? null) === want.targetRef!.customerOrderId && (sl.customer_order_line_id ?? null) === want.targetRef!.customerOrderLineId);
    if (want.itemId) pool = linesForItem(pool, want.itemId, need, left);
    return pool;
  };
  for (const l of input.lines) {
    const need = milli(l.lengthM);
    const eligible = filterPool(activeSourceLines, need, simRemaining, l);
    if (!eligible.length) fail('البند غير متاح للاستلام');
    const openPool = eligible.filter(sl => (simRemaining.get(sl.id) ?? 0) > 0);
    const openTotal = openPool.reduce((n, sl) => n + (simRemaining.get(sl.id) ?? 0), 0);
    // إذا تعددت الخامات في المؤهلين نرفض فوراً حتى لا يُخلط بين خامتين
    const checkPool = openPool.length > 0 && need <= openTotal ? openPool : eligible;
    const distinctItems = new Set(checkPool.map(sentFabricOf));
    if (distinctItems.size > 1) fail('حدد الخامة للرول الراجع؛ في المهمة أكثر من خامة');
    const resolvedItemId = [...distinctItems][0];
    batchMilliByItem.set(resolvedItemId, (batchMilliByItem.get(resolvedItemId) ?? 0) + need);

    if (need > openTotal) {
      const shortfall = need - openTotal;
      // تسجّل الزيادة على بند إرسال من نفس الخامة (ونفس الأوردر إن حُدّد) حتى لو كان مستلماً بالكامل
      const targetLine = eligible[eligible.length - 1];
      plannedExcessBySourceLine.set(targetLine.id, (plannedExcessBySourceLine.get(targetLine.id) ?? 0) + shortfall);
      simRemaining.set(targetLine.id, (simRemaining.get(targetLine.id) ?? 0) + shortfall);
    }

    const activePool = eligible.filter(sl => (simRemaining.get(sl.id) ?? 0) > 0);
    const single = activePool.find(sl => (simRemaining.get(sl.id) ?? 0) >= need);
    if (single) {
      simRemaining.set(single.id, (simRemaining.get(single.id) ?? 0) - need);
    } else {
      let left = need;
      for (const sl of activePool) {
        const take = Math.min(left, simRemaining.get(sl.id) ?? 0);
        if (take > 0) { simRemaining.set(sl.id, (simRemaining.get(sl.id) ?? 0) - take); left -= take; }
        if (!left) break;
      }
    }
  }

  const totalExcessMilli = [...plannedExcessBySourceLine.values()].reduce((n, v) => n + v, 0);
  if (totalExcessMilli > 0) {
    const affectedItemIds = new Set<string>();
    for (const [slId] of plannedExcessBySourceLine) {
      const sl = sourceLines.find(x => x.id === slId);
      if (sl) affectedItemIds.add(sentFabricOf(sl));
    }
    let maxPct = 0;
    let totalSentAffectedMilli = 0;
    let totalPrevReceivedAffectedMilli = 0;
    let totalBatchAffectedMilli = 0;
    let totalAllExcessAffectedMilli = 0;
    for (const itId of affectedItemIds) {
      const itemLines = sourceLines.filter(sl => sl.line_status !== 'CANCELLED' && sentFabricOf(sl) === itId);
      const itemSentMilli = itemLines.reduce((n, sl) => n + milli(sl.sent_length_m), 0);
      const itemPrevReceivedMilli = itemLines.reduce((n, sl) => n + (receivedByLine.get(sl.id) ?? 0), 0);
      const itemExistingExcessMilli = itemLines.reduce((n, sl) => n + (existingExcessByLine.get(sl.id) ?? 0), 0);
      const itemNewExcessMilli = itemLines.reduce((n, sl) => n + (plannedExcessBySourceLine.get(sl.id) ?? 0), 0);
      const itemTotalExcessMilli = itemExistingExcessMilli + itemNewExcessMilli;
      const pct = computeOverReceiptPct(itemTotalExcessMilli / 1000, itemSentMilli / 1000);
      if (pct > maxPct) maxPct = pct;
      totalSentAffectedMilli += itemSentMilli;
      totalPrevReceivedAffectedMilli += itemPrevReceivedMilli;
      totalBatchAffectedMilli += batchMilliByItem.get(itId) ?? 0;
      totalAllExcessAffectedMilli += itemTotalExcessMilli;
    }
    const overReceipt: OverReceiptDetails = {
      sentM: totalSentAffectedMilli / 1000,
      previouslyReceivedM: totalPrevReceivedAffectedMilli / 1000,
      batchM: totalBatchAffectedMilli / 1000,
      excessM: totalExcessMilli / 1000,
      totalExcessM: totalAllExcessAffectedMilli / 1000,
      excessPct: maxPct,
      maxWarehousePct: EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT,
      requiresPrivilegedApproval: requiresPrivilegedOverReceiptRole(maxPct),
      unit: kgJob ? 'KG' : 'METER',
    };
    const unitLabel = kgJob ? 'كغ' : 'م';
    if (!input.excess) {
      failWithOverReceipt(
        `الكمية تتجاوز المتبقي بزيادة ${overReceipt.excessM.toFixed(3)} ${unitLabel} (${overReceipt.excessPct}%)؛ يلزم تأكيد الزيادة وسببها`,
        'OVER_RECEIPT',
        overReceipt,
      );
    }
    if (milli(input.excess.amountM) !== totalExcessMilli) {
      failWithOverReceipt(
        `تغيّرت كمية الزيادة الفعلية بعد التحديث (المؤكّد ${Number(input.excess.amountM).toFixed(3)} والفعلي ${overReceipt.excessM.toFixed(3)} ${unitLabel})؛ حدّث المهمة وأعد التأكيد`,
        'OVER_RECEIPT_MISMATCH',
        overReceipt,
      );
    }
    if (overReceipt.requiresPrivilegedApproval) {
      const role = await resolveUserRoleForOverReceipt(db, companyId, userId, opts?.userRole);
      if (!['admin', 'accountant'].includes(role)) {
        failWithOverReceipt(
          `نسبة الزيادة (${overReceipt.excessPct}%) تتجاوز الحد المسموح للمستودع (${EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT}%)؛ يلزم اعتماد المدير أو المحاسب`,
          'FORBIDDEN',
          overReceipt,
        );
      }
    }
  } else if (input.excess) {
    const unitLabel = kgJob ? 'كغ' : 'م';
    fail(`لا توجد زيادة فعلية فوق المتبقي (تم إرسال تأكيد زيادة ${Number(input.excess.amountM).toFixed(3)} ${unitLabel})؛ حدّث المهمة وأعد المحاولة`, 'OVER_RECEIPT_MISMATCH');
  }

  { const clash = await collectBarcodeConflicts(db, companyId, userId, input.lines.map((l) => l.barcode)); if (clash.length) throw barcodeConflictError(clash); }

  const extraMap = new Map<string, string>();
  if (input.extraServices.length) {
    const linked = await listSupplierServices(db, companyId, job.supplier_id, true);
    const sentTotal = Number((await db.query('SELECT COALESCE(SUM(sent_length_m),0) AS q FROM external_job_lines WHERE job_id=$1 AND company_id=$2', [jobId, companyId])).rows[0].q);
    for (const ex of input.extraServices) {
      const l = linked.find(x => x.service_id === ex.serviceId);
      if (!l) fail('الخدمة الإضافية غير معتمدة ضمن خدمات المورد');
      if ((await db.query('SELECT 1 FROM external_job_services WHERE job_id=$1 AND company_id=$2 AND service_id=$3', [jobId, companyId, ex.serviceId])).rows.length) fail('الخدمة ضمن خدمات الإرسالية أصلاً؛ اخترها من الخدمات المطلوبة');
      const [sid] = await insertJobServices(db, companyId, jobId, [{ serviceId: ex.serviceId, name: String(l!.name), quantity: sentTotal > 0 ? sentTotal : 1, basis: 'METER', scopeType: 'JOB' }], { addedAtReceipt: true, reason: ex.reason });
      extraMap.set(ex.serviceId, sid);
    }
  }
  const executedAll = new Set<string>(input.completedServiceIds);

  // تسجيل تسوية EXCESS بنفس المعاملة وبنفس كمية الزيادة فقط قبل التوزيع
  if (totalExcessMilli > 0 && input.excess) {
    const excessReason = formatReceiptExcessReason(input.excess.reasonCode, input.excess.note);
    for (const [sourceLineId, excessMilli] of plannedExcessBySourceLine) {
      await db.query(
        `INSERT INTO external_job_settlements(company_id,job_id,source_line_id,amount_m,reason,approved_by,kind,reason_category)
         VALUES($1,$2,$3,$4,$5,$6,'EXCESS','EXCESS')`,
        [companyId, jobId, sourceLineId, excessMilli / 1000, excessReason, userId],
      );
      remaining.set(sourceLineId, (remaining.get(sourceLineId) ?? 0) + excessMilli);
    }
  }

  type Slice = { line: (typeof sourceLines)[number]; milli: number };
  const allocate = (want: { sourceLineId?: string; itemId?: string; targetRef?: { customerOrderId: string | null; customerOrderLineId: string | null }; lengthM: number }): Slice[] => {
    const need = milli(want.lengthM);
    if (want.sourceLineId) {
      const only = sourceLines.find(sl => sl.id === want.sourceLineId);
      if (!only || (remaining.get(only.id) ?? 0) <= 0) fail('البند غير متاح للاستلام');
    }
    const pool = filterPool(activeSourceLines, need, remaining, want).filter(sl => (remaining.get(sl.id) ?? 0) > 0);
    if (new Set(pool.map(sentFabricOf)).size > 1) fail('حدد الخامة للرول الراجع؛ في المهمة أكثر من خامة');
    const total = pool.reduce((n, sl) => n + (remaining.get(sl.id) ?? 0), 0);
    if (!pool.length || need > total) fail('الكمية تتجاوز المتبقي؛ راجع التسويات المعتمدة');
    const single = pool.find(sl => (remaining.get(sl.id) ?? 0) >= need);
    const slices: Slice[] = [];
    if (single) slices.push({ line: single, milli: need });
    else {
      let left = need;
      for (const sl of pool) {
        const take = Math.min(left, remaining.get(sl.id) ?? 0);
        if (take > 0) { slices.push({ line: sl, milli: take }); left -= take; }
        if (!left) break;
      }
    }
    for (const sl of slices) remaining.set(sl.line.id, (remaining.get(sl.line.id) ?? 0) - sl.milli);
    return slices;
  };
  const batch = (await db.query(`INSERT INTO external_job_return_batches(company_id,job_id,request_id,request_hash,dye_paper_no,notes,attachments,received_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [companyId, jobId, input.requestId, hash, input.dyePaperNo, input.notes || null, JSON.stringify(input.attachments), userId])).rows[0];
  const newRollIds: string[] = [];
  for (const [lineIndex, l] of input.lines.entries()) {
    const slices = allocate(l);
    const source = slices[0].line;
    const width = l.widthCm ?? job.finished_width_cm ?? source.sent_width_cm ?? source.width_cm;
    const gsm = l.gsm ?? job.finished_gsm ?? source.sent_gsm ?? source.gsm;
    // رول يغطي أكثر من بند: تكلفة الوحدة متوسط مرجّح بالأمتار إن اتحدت العملة وتوفرت التكلفة، وإلا تكلفة البند الأساسي.
    const lineCost = (sl: Slice) => sl.line.sent_unit_cost ?? sl.line.unit_cost;
    const lineCcy = (sl: Slice) => String(sl.line.sent_currency_code ?? sl.line.currency_code);
    const averaged = slices.length > 1 && slices.every(sl => lineCost(sl) != null && lineCcy(sl) === lineCcy(slices[0]));
    const unitCost = averaged
      ? Math.round(slices.reduce((n, sl) => n + Number(lineCost(sl)) * sl.milli, 0) / slices.reduce((n, sl) => n + sl.milli, 0) * 10000) / 10000
      : lineCost(slices[0]);
    // التعريف الفعلي للتوب (باركود/جودة/لون/خامة/مستودع/حركة) بدالة واحدة مشتركة مع الاستلام المرحّل.
    // مهمة بوحدة الكيلو: كل الأتواب الراجعة بالوزن (lengthM هنا = كغ)، ومهمة الأمتار لا تقبل أتواب وزن — لا خلط بين الوحدتين
    const made = await createReturnedRoll(db, { lineNo: lineIndex + 1, companyId, userId, jobId, jobNo: job.job_no, entryBasis: kgJob ? 'WEIGHT' : 'LENGTH', supplierId: job.supplier_id, batchId: batch.id, warehouseId: input.destinationWarehouseId, locationId: input.destinationLocationId || null,
      itemId: l.resultItemId ?? l.itemId ?? source.sent_item_id ?? source.item_id, variantId: l.resultVariantId ?? null, colorId: l.colorId ?? null, colorName: l.colorName, colorCode: l.colorCode, fallbackColorId: source.sent_color_id,
      barcode: l.barcode, lotNo: l.lotNo ?? null, lengthM: l.lengthM, weightKg: l.weightKg ?? null, widthCm: width, gsm, unitCost, currency: source.sent_currency_code ?? source.currency_code,
      defective: l.defective, defectReason: l.defectReason, responsibleParty: l.responsibleParty, notes: l.notes, source: { lineId: source.id, rollId: source.roll_id, barcode: source.sent_barcode } });
    const roll = { id: made.rollId };
    newRollIds.push(roll.id);
    const returnLine = { id: made.returnLineId };
    // استبدال التوزيع الافتراضي 1:1 (يضيفه مشغّل القاعدة) بالتوزيع الفعلي على بنود الإرسال.
    await db.query('DELETE FROM external_job_return_allocations WHERE company_id=$1 AND return_line_id=$2', [companyId, returnLine.id]);
    for (const sl of slices) await db.query(`INSERT INTO external_job_return_allocations(company_id,job_id,return_line_id,source_line_id,length_m) VALUES($1,$2,$3,$4,$5)`,
      [companyId, jobId, returnLine.id, sl.line.id, sl.milli / 1000]);
    await inheritGeneralCost(db, companyId, roll.id, slices.map(sl => ({ rollId: String(sl.line.roll_id), qty: sl.milli })), averaged);
    // الخدمات المنفذة فعلاً على هذا التوب فقط (لا يُفترض تنفيذ كل الخدمات على كل الأتواب).
    const exec = new Set<string>([...(l.serviceIds ?? input.completedServiceIds), ...((l.extraServiceIds ?? []).map(c => extraMap.get(c)).filter((x): x is string => !!x))]);
    for (const sid of exec) { await db.query('INSERT INTO external_job_return_line_services(return_line_id,service_id) VALUES($1,$2)', [returnLine.id, sid]); executedAll.add(sid); }
  }
  for (const serviceId of executedAll) await db.query('INSERT INTO external_job_return_services(batch_id,service_id) VALUES($1,$2)', [batch.id, serviceId]);
  // إرسالية مخزون بالمستلم: تظهر الحركة في «إرساليات المخزون والشراء» (السعر يُضاف لاحقاً؛ لا قيد ولا فاتورة منها).
  assertMovementDateNotFuture(input.movementDate);
  await assertPeriodOpen(db, companyId, input.movementDate ?? todayYmd());
  const slipNo = await generateSequentialDocumentNo(db as PoolClient, companyId, 'INTAKE_DISPATCH_SLIP');
  const slip = (await db.query(`INSERT INTO intake_dispatch_slips(company_id,intake_operation_id,external_job_id,return_batch_id,slip_no,slip_type,warehouse_id,supplier_id,created_by_user_id,movement_date)
    VALUES($1,NULL,$2,$3,$4,'EXTERNAL',$5,$6,$7,COALESCE($8::date,CURRENT_DATE)) RETURNING id`, [companyId, jobId, batch.id, slipNo, input.destinationWarehouseId, job.supplier_id, userId, input.movementDate ?? null])).rows[0];
  for (const rollId of newRollIds) await db.query('INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES($1,$2)', [slip.id, rollId]);
  await syncManufacturingSourceBalances(db, companyId, userId, jobId);
  return { id: batch.id, duplicate: false, rollIds: newRollIds, excessM: totalExcessMilli / 1000 };
}

export async function settleManufacturingShortage(db: Db, companyId: string, userId: string, jobId: string, raw: unknown) {
  const parsedInput = z.object({ sourceLineId: uuid.optional(), amountM: amount, reason: text, kind: z.enum(['SHORTAGE','EXCESS']).optional(),
    reasonCategory: z.enum(['SHORTAGE','EXCESS','WASTE','SPOILAGE']).optional() }).strict().parse(raw);
  // السبب يحدد النوع: زيادة ← EXCESS، وأما نقص/هالك/خيسان فكلها نقص.
  const input = { ...parsedInput, kind: (parsedInput.reasonCategory ? (parsedInput.reasonCategory === 'EXCESS' ? 'EXCESS' : 'SHORTAGE') : parsedInput.kind ?? 'SHORTAGE') as 'SHORTAGE' | 'EXCESS' };
  const job = await lockManufacturingJob(db, companyId, jobId);
  if (job.lifecycle_closed_at) fail('المهمة مغلقة');
  await assertNewReceiptMode(db, companyId, jobId);
  await requireInventoryCompleted(db, companyId, job);
  await captureManufacturingSnapshots(db, companyId, jobId);
  const overview = await manufacturingOverview(db, companyId, jobId);
  const fifo = [...overview.lines].sort(byLineOrder);
  const diff = (l: { sent_length_m: string; excess_m: string; returned_m: string; shortage_m: string }) =>
    milli(l.sent_length_m) + milli(l.excess_m) - milli(l.returned_m) - milli(l.shortage_m);
  // التسوية بمرجع الكمية الإجمالية: بلا بند محدد يُوزَّع النقص تلقائياً على الفروق غير المحسومة (الأقدم أولاً)،
  // وتُسجَّل الزيادة على أول بند. يبقى sourceLineId اختيارياً لفرض بند بعينه.
  const rows: { lineId: string; amount: number }[] = [];
  if (input.sourceLineId) {
    const line = fifo.find(l => l.id === input.sourceLineId);
    if (!line || (input.kind === 'SHORTAGE' && milli(input.amountM) > diff(line))) fail('النقص يتجاوز الفرق غير المحسوم');
    rows.push({ lineId: line!.id, amount: milli(input.amountM) });
  } else if (input.kind === 'EXCESS') {
    if (!fifo.length) fail('البند غير متاح للاستلام');
    const distinctItems = new Set(fifo.map(l => String(l.sent_item_id ?? l.item_id)));
    if (distinctItems.size > 1) fail('اختر الخامة لتسجيل الزيادة؛ في المهمة أكثر من خامة', 'VALIDATION');
    rows.push({ lineId: fifo[0].id, amount: milli(input.amountM) });
  } else {
    let left = milli(input.amountM);
    for (const l of fifo) {
      const take = Math.min(left, Math.max(0, diff(l)));
      if (take > 0) { rows.push({ lineId: l.id, amount: take }); left -= take; }
      if (!left) break;
    }
    if (left > 0) fail('النقص يتجاوز الفرق غير المحسوم');
  }
  for (const r of rows) {
    await db.query(`INSERT INTO external_job_settlements(company_id,job_id,source_line_id,amount_m,reason,approved_by,kind,reason_category) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [companyId, jobId, r.lineId, r.amount / 1000, input.reason, userId, input.kind, input.reasonCategory ?? (input.kind === 'EXCESS' ? 'EXCESS' : 'SHORTAGE')]);
    // ربط بشاشة «تسوية إرساليات المصنعية»: النقص المعتمد هنا يُسجَّل كاعتماد نقص فلا يبقى فرقاً مفتوحاً هناك.
    if (input.kind === 'SHORTAGE') {
      const ln = (await db.query('SELECT sent_length_m,matched_length_m FROM external_job_lines WHERE id=$1 AND company_id=$2 FOR UPDATE', [r.lineId, companyId])).rows[0];
      const room = ln ? milli(ln.sent_length_m) - milli(ln.matched_length_m) : 0;
      const take = Math.min(r.amount, Math.max(0, room));
      if (take > 0) {
        await db.query(`INSERT INTO external_job_line_matches(company_id,external_job_line_id,match_type,matched_length_m,notes,created_by_user_id) VALUES($1,$2,'LIFECYCLE_SETTLEMENT',$3,$4,$5)`,
          [companyId, r.lineId, take / 1000, `تسوية مهمة ${job.job_no}: ${input.reasonCategory ?? 'SHORTAGE'} — ${input.reason}`, userId]);
        await db.query('UPDATE external_job_lines SET matched_length_m = matched_length_m + $2 WHERE id=$1', [r.lineId, take / 1000]);
      }
    }
  }
  await syncManufacturingSourceBalances(db, companyId, userId, jobId);
}

export async function resolveManufacturingDefect(db: Db, companyId: string, userId: string, jobId: string, raw: unknown) {
  const input = z.object({ returnLineId: uuid, decision: z.enum(['ACCEPT', 'REWORK', 'WRITE_OFF']), notes: text }).strict().parse(raw);
  await lockManufacturingJob(db, companyId, jobId);
  const hold = (await db.query(`SELECT q.*,r.status FROM external_job_return_lines q JOIN fabric_rolls r ON r.id=q.result_roll_id AND r.company_id=q.company_id
    WHERE q.id=$1 AND q.company_id=$2 AND q.job_id=$3 FOR UPDATE OF q,r`, [input.returnLineId, companyId, jobId])).rows[0];
  if (!hold || !hold.defective) fail('سجل العيب غير موجود');
  if (hold.resolution) fail('تم اعتماد قرار لهذا العيب مسبقاً');
  if (hold.status !== 'RESERVED') fail('حالة رولة الفحص تغيرت؛ يلزم مراجعة');
  await db.query(`UPDATE external_job_return_lines SET resolution=$3,resolved_by=$4,resolved_at=now(),resolution_notes=$5 WHERE id=$1 AND company_id=$2`, [hold.id, companyId, input.decision, userId, input.notes]);
  // REWORK remains DAMAGED until a linked, authorized processing dispatch claims it.
  const status = input.decision === 'ACCEPT' ? 'AVAILABLE' : input.decision === 'REWORK' ? 'DAMAGED' : 'INACTIVE';
  await db.query('UPDATE fabric_rolls SET status=$3,updated_at=now() WHERE id=$1 AND company_id=$2', [hold.result_roll_id, companyId, status]);
  await db.query(`INSERT INTO inventory_movements(company_id,roll_id,movement_type,old_status,new_status,reference_type,reference_id,notes,created_by_user_id)
    VALUES($1,$2,'STATUS_CHANGE','RESERVED',$3,'EXTERNAL_JOB',$4,$5,$6)`, [companyId, hold.result_roll_id, status, jobId, input.notes, userId]);
}

export async function priceManufacturingServices(db: Db, companyId: string, userId: string, jobId: string, raw: unknown) {
  const input = z.object({ lines: z.array(z.object({ serviceId: uuid, unitPrice: z.coerce.number().finite().nonnegative().max(99999999),
    currencyCode: z.string().trim().min(1).max(8), basis: z.enum(['METER', 'KG', 'FIXED']), approvedQuantity: amount })).min(1).max(30) }).strict().parse(raw);
  const job = await lockManufacturingJob(db, companyId, jobId);
  if (['FREE_REDO', 'REPLACEMENT'].includes(String(job.rework_kind ?? ''))) fail('هذه إعادة إرسال مجانية (خطأ/عيب المصبغة): لا تُسعَّر ولا تُحاسَب مصنعية جديدة');
  await assertNoServiceBilling(db, companyId, jobId);
  for (const l of input.lines) await assertBranchPricingCurrency(db, companyId, l.currencyCode);
  if (job.fee_posted_at) fail('تم ترحيل الفاتورة؛ لا يمكن تعديل الأسعار');
  await requireInventoryCompleted(db, companyId, job);
  const frozen = await db.query(`SELECT 1 FROM manufacturing_cost_closures c WHERE c.company_id=$1 AND c.work_order_id IN (SELECT l.work_order_id FROM manufacturing_external_links l WHERE l.company_id=$1 AND l.job_id=$2 UNION SELECT a.work_order_id FROM manufacturing_external_cost_shares a WHERE a.company_id=$1 AND a.job_id=$2) LIMIT 1`,[companyId,jobId]);
  if (frozen.rows.length) fail('تكلفة أمر الإنتاج معتمدة؛ لا يمكن تعديل أجرة المصنعية');
  const services = (await db.query('SELECT id FROM external_job_services WHERE job_id=$1 AND company_id=$2 ORDER BY id FOR UPDATE', [jobId, companyId])).rows;
  if (input.lines.length !== services.length || new Set(input.lines.map(l => l.serviceId)).size !== services.length || input.lines.some(l => !services.some(s => s.id === l.serviceId))) fail('يجب تسعير جميع الخدمات مرة واحدة');
  let totalUsd = 0;
  let ownTotal = 0;
  const feeCurrencies = new Set<string>();
  const feeRates = new Map<string, number>();
  for (const l of input.lines) {
    if (l.basis === 'FIXED' && l.approvedQuantity !== 1) fail('كمية المبلغ المقطوع يجب أن تكون واحداً');
    const currency = l.currencyCode.toUpperCase();
    if (!(await db.query('SELECT 1 FROM currencies WHERE code=$1', [currency])).rows.length) fail('العملة غير موجودة');
    const rawRate = currency === 'USD' ? 1 : await getExchangeRateToUsdTx(db as PoolClient, companyId, currency);
    if (!rawRate || rawRate <= 0) fail('سعر الصرف غير صالح');
    const rate = rawRate as number;
    const usd = Math.round(l.unitPrice * l.approvedQuantity / rate * 10000) / 10000;
    if (!Number.isFinite(usd) || usd > 9999999999.9999) fail('إجمالي الخدمة يتجاوز الحد المحاسبي المسموح');
    totalUsd += usd;
    ownTotal += l.unitPrice * l.approvedQuantity;
    feeCurrencies.add(currency);
    feeRates.set(currency, rate);
    await db.query(`UPDATE external_job_services SET unit_price=$3,currency_code=$4,basis=$5,approved_quantity=$6,total_usd=$7,priced_by=$8
      WHERE id=$1 AND company_id=$2`, [l.serviceId, companyId, l.unitPrice, currency, l.basis, l.approvedQuantity, usd, userId]);
  }
  if (totalUsd > 9999999999.99) fail('إجمالي أجرة المهمة يتجاوز الحد المحاسبي المسموح');
  // One pricing source: the existing fee header and existing GL posting consume this aggregate.
  await db.query('UPDATE manufacturing_external_cost_shares SET allocated_usd=NULL,approved_at=NULL,approved_by_user_id=NULL WHERE company_id=$1 AND job_id=$2',[companyId,jobId]);
  // عملة واحدة غير الدولار لكل الخدمات: الأجرة تبقى بعملتها (وسعرها المخزَّن يُستخدم فقط لاحتساب تكلفة التصنيع بالدولار)
  // ويُرحَّل قيدها بهذه العملة. أكثر من عملة: يبقى التجميع بالدولار كما كان.
  const onlyCurrency = feeCurrencies.size === 1 ? [...feeCurrencies][0] : null;
  if (onlyCurrency && onlyCurrency !== 'USD') {
    await db.query(`UPDATE external_jobs SET fee_amount=$3,fee_currency_code=$4,fee_exchange_rate_to_usd=$5,
      pricing_method=NULL,approved_quantity=NULL,unit_price=NULL,updated_at=now() WHERE id=$1 AND company_id=$2`, [jobId, companyId, Math.round(ownTotal * 100) / 100, onlyCurrency, feeRates.get(onlyCurrency)]);
    return;
  }
  await db.query(`UPDATE external_jobs SET fee_amount=$3,fee_currency_code='USD',fee_exchange_rate_to_usd=1,
    pricing_method=NULL,approved_quantity=NULL,unit_price=NULL,updated_at=now() WHERE id=$1 AND company_id=$2`, [jobId, companyId, Math.round(totalUsd * 100) / 100]);
}

export async function closeManufacturingJob(db: Db, companyId: string, jobId: string) {
  const job = await lockManufacturingJob(db, companyId, jobId);
  if (job.lifecycle_closed_at) return;
  await assertNewReceiptMode(db, companyId, jobId);
  await requireInventoryCompleted(db, companyId, job);
  const overview = await manufacturingOverview(db, companyId, jobId);
  if (!overview.lines.length || overview.lines.some(l => milli(l.sent_length_m) + milli(l.excess_m) !== milli(l.returned_m) + milli(l.shortage_m))) fail('لا يمكن الإغلاق مع وجود فرق غير محسوم');
  if (overview.batches.some(b => b.lines.some((l: { defective: boolean; resolution: string | null }) => l.defective && !l.resolution))) fail('توجد عيوب تنتظر قراراً');
  await db.query(`UPDATE external_job_lines SET line_status='RECEIVED',received_at=now() WHERE job_id=$1 AND company_id=$2 AND line_status='SENT'`, [jobId, companyId]);
  await db.query(`INSERT INTO inventory_movements(company_id,roll_id,movement_type,old_status,new_status,reference_type,reference_id,reference_no,notes)
    SELECT r.company_id,r.id,'STATUS_CHANGE','AT_EXTERNAL_JOB','INACTIVE','EXTERNAL_JOB',l.job_id,$3,'إغلاق السجل الأصلي بعد استلام الدفعات وحسم الفروقات'
    FROM external_job_lines l JOIN fabric_rolls r ON r.id=l.roll_id AND r.company_id=l.company_id
    WHERE l.job_id=$1 AND l.company_id=$2 AND r.status='AT_EXTERNAL_JOB'`, [jobId, companyId, job.job_no]);
  await db.query(`UPDATE fabric_rolls r SET status='INACTIVE',updated_at=now() FROM external_job_lines l
    WHERE l.job_id=$1 AND l.company_id=$2 AND r.id=l.roll_id AND r.company_id=l.company_id AND r.status='AT_EXTERNAL_JOB'`, [jobId, companyId]);
  await db.query('UPDATE external_jobs SET lifecycle_closed_at=now(),updated_at=now() WHERE id=$1 AND company_id=$2', [jobId, companyId]);
}

