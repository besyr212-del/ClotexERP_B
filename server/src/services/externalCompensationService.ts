import type { PoolClient } from 'pg';
import { z } from 'zod';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { postExternalCompensationToGl, reverseExternalCompensationGl } from './glPostingService.js';
import { todayYmd } from '../utils/businessDate.js';

/**
 * تعويض مصبغة عن قماش تالف (كلياً أو جزئياً): تُقترح القيمة يدوياً (بقيمة التكلفة أو بقيمة متفق عليها) ولا يُحتسب شيء تلقائياً.
 * بعد اعتماد المحاسب/المدير يُرحَّل قيد يخصم القيمة من ذمة المصبغة. لا يمسّ مخزون الأتواب ولا تكلفتها ولا حالتها.
 */
type Db = PoolClient;
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const uuid = z.string().uuid();
const round4 = (n: number) => Math.round(n * 10000) / 10000;

/** أتواب الإرسالية: المُرسَلة عليها والراجعة منها (الناتجة). */
async function jobRolls(db: Pick<PoolClient, 'query'>, companyId: string, jobId: string) {
  return (await db.query(
    `SELECT r.id, r.barcode, COALESCE(l.sent_length_m, r.length_m)::float AS length_m, COALESCE(l.sent_unit_cost, r.unit_cost)::float AS unit_cost,
            COALESCE(l.sent_currency_code, r.currency_code) AS currency_code, r.status, i.name AS item_name, c.name_ar AS color_name,
            (CASE WHEN l.id IS NOT NULL THEN 'SENT' ELSE 'RETURNED' END) AS origin
       FROM fabric_rolls r JOIN fabric_items i ON i.id=r.item_id LEFT JOIN fabric_colors c ON c.id=r.color_id
       LEFT JOIN external_job_lines l ON l.job_id=$2 AND l.company_id=r.company_id AND l.roll_id=r.id
      WHERE r.company_id=$1 AND (l.id IS NOT NULL
                              OR r.id IN (SELECT result_roll_id FROM external_job_return_lines WHERE job_id=$2 AND company_id=$1 AND result_roll_id IS NOT NULL))
      ORDER BY r.barcode`, [companyId, jobId])).rows;
}

/** اقتراح قيمة (للعرض فقط): مجموع تكلفة الأتواب المحددة بعملة واحدة؛ المستخدم هو من يدخل المبلغ النهائي. */
export async function suggestCompensation(db: Pick<PoolClient, 'query'>, companyId: string, jobId: string, rollIds: string[]) {
  const rolls = (await jobRolls(db, companyId, jobId)).filter((r) => rollIds.includes(r.id));
  const byCcy = new Map<string, number>(); let unknown = 0;
  for (const r of rolls) { if (r.unit_cost == null || !r.currency_code) { unknown += 1; continue; } byCcy.set(r.currency_code, round4((byCcy.get(r.currency_code) ?? 0) + r.unit_cost * r.length_m)); }
  return { rolls, byCurrency: [...byCcy.entries()].map(([currency, amount]) => ({ currency, amount })), rollsWithoutCost: unknown };
}
export async function getJobRollsForCompensation(db: Pick<PoolClient, 'query'>, companyId: string, jobId: string) {
  return jobRolls(db, companyId, jobId);
}
export async function lookupJobByNo(db: Pick<PoolClient, 'query'>, companyId: string, jobNo: string) {
  const j = (await db.query(`SELECT j.id, j.job_no, j.supplier_id, s.name AS supplier_name, j.job_kind, j.rework_kind FROM external_jobs j JOIN suppliers s ON s.id=j.supplier_id WHERE j.company_id=$1 AND j.job_no=$2`, [companyId, jobNo.trim()])).rows[0];
  if (!j) fail('الإرسالية غير موجودة', 'NOT_FOUND');
  return j;
}

const createSchema = z.object({
  jobId: uuid, rollIds: z.array(uuid).min(1).max(500),
  basis: z.enum(['COST', 'AGREED']), coverage: z.enum(['FULL', 'PARTIAL']),
  amount: z.coerce.number().finite().positive().max(999999999), currencyCode: z.string().trim().min(2).max(8),
  reason: z.string().trim().min(3).max(2000),
}).strict();

export async function proposeCompensation(db: Db, companyId: string, userId: string, raw: unknown) {
  const i = createSchema.parse(raw);
  const job = (await db.query('SELECT id, supplier_id, job_kind FROM external_jobs WHERE id=$1 AND company_id=$2', [i.jobId, companyId])).rows[0];
  if (!job) fail('الإرسالية غير موجودة', 'NOT_FOUND');
  if (!(await db.query('SELECT 1 FROM currencies WHERE code=$1', [i.currencyCode.toUpperCase()])).rows.length) fail('العملة غير موجودة');
  const rolls = await jobRolls(db, companyId, i.jobId);
  const chosen = [...new Set(i.rollIds)];
  for (const id of chosen) if (!rolls.some((r) => r.id === id)) fail('أحد الأتواب ليس ضمن هذه الإرسالية');
  const compNo = await generateSequentialDocumentNo(db, companyId, 'EXTERNAL_COMPENSATION');
  const c = (await db.query(
    `INSERT INTO external_job_compensations(company_id, comp_no, supplier_id, job_id, basis, coverage, amount, currency_code, reason, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [companyId, compNo, job.supplier_id, i.jobId, i.basis, i.coverage, i.amount, i.currencyCode.toUpperCase(), i.reason, userId])).rows[0];
  for (const id of chosen) {
    const r = rolls.find((x) => x.id === id)!;
    await db.query('INSERT INTO external_job_compensation_rolls(compensation_id, roll_id, cost_snapshot, cost_currency) VALUES ($1,$2,$3,$4)',
      [c.id, id, r.unit_cost == null ? null : round4(r.unit_cost * r.length_m), r.currency_code ?? null]);
  }
  return { id: c.id as string, compNo };
}

async function lockComp(db: Db, companyId: string, id: string) {
  const c = (await db.query('SELECT * FROM external_job_compensations WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId])).rows[0];
  if (!c) fail('التعويض غير موجود', 'NOT_FOUND');
  return c as { id: string; comp_no: string; supplier_id: string; status: string; amount: string; currency_code: string };
}

/** الاعتماد (محاسب/مدير): يرحّل قيد خصم من ذمة المصبغة. */
export const DISPOSITIONS = ['KEEP', 'QUALITY_HOLD', 'REWORK', 'SCRAP'] as const;
export type Disposition = typeof DISPOSITIONS[number];
const DISP_NOTE: Record<Disposition, string> = { KEEP: 'إبقاء التوب', QUALITY_HOLD: 'حجز للفحص', REWORK: 'مخصص لإعادة التصنيع', SCRAP: 'إتلاف' };

/** أتواب التعويض ومصيرها الحالي. */
export async function listCompensationRolls(db: Pick<PoolClient, 'query'>, companyId: string, id: string) {
  return (await db.query(
    `SELECT r.roll_id AS id, fr.barcode, fr.status, fr.inspection_hold_ref, r.disposition, r.cost_snapshot::float AS cost, r.cost_currency
       FROM external_job_compensation_rolls r JOIN fabric_rolls fr ON fr.id=r.roll_id JOIN external_job_compensations c ON c.id=r.compensation_id
      WHERE r.compensation_id=$1 AND c.company_id=$2 ORDER BY fr.barcode`, [id, companyId])).rows;
}

/**
 * اعتماد التعويض: القيد المحاسبي مستقل عن مصير الأتواب. مصير كل توب يختاره المعتمِد صراحةً (الافتراضي إبقاء = لا تغيير).
 * الإتلاف يُخرج التوب من المتاح (INACTIVE) بحركة DAMAGE؛ الحجز يمنع البيع/الصرف/النقل؛ إعادة التصنيع تسجّل القرار وتُبقي التوب متاحاً للإرسال.
 */
export async function approveCompensation(db: Db, companyId: string, userId: string, id: string, note?: string, dispositions: Record<string, Disposition> = {}) {
  const c = await lockComp(db, companyId, id);
  if (c.status !== 'PROPOSED') fail('التعويض ليس بانتظار الاعتماد', 'INVALID_STATE');
  const rolls = await listCompensationRolls(db, companyId, id);
  const known = new Set(rolls.map((r) => r.id as string));
  for (const [rid, d] of Object.entries(dispositions)) { if (!known.has(rid)) fail('توب غير ضمن هذا التعويض'); if (!DISPOSITIONS.includes(d)) fail('مصير غير معروف'); }
  for (const r of rolls) {
    const d: Disposition = dispositions[r.id] ?? 'KEEP';
    if (d !== 'KEEP' && !['AVAILABLE', 'DAMAGED'].includes(r.status)) fail(`التوب ${r.barcode} حالته ${r.status}؛ لا يمكن تحديد مصيره (يلزم أن يكون متاحاً أو تالفاً)`, 'INVALID_STATE');
    await db.query(`UPDATE external_job_compensation_rolls SET disposition=$3, disposition_applied_at=now() WHERE compensation_id=$1 AND roll_id=$2`, [id, r.id, d]);
    if (d === 'KEEP') continue;
    const target = d === 'SCRAP' ? 'INACTIVE' : r.status;
    await db.query(`UPDATE fabric_rolls SET status=$3, inspection_hold_ref=CASE WHEN $4='QUALITY_HOLD' THEN $5 ELSE inspection_hold_ref END, inspection_hold_at=CASE WHEN $4='QUALITY_HOLD' THEN now() ELSE inspection_hold_at END, updated_at=now() WHERE id=$1 AND company_id=$2`, [r.id, companyId, target, d, c.comp_no]);
    await db.query(`INSERT INTO inventory_movements(company_id, roll_id, movement_type, old_status, new_status, reference_type, reference_id, reference_no, notes, created_by_user_id)
                    VALUES ($1,$2,$3,$4,$5,'EXTERNAL_COMPENSATION',$6,$7,$8,$9)`, [companyId, r.id, d === 'SCRAP' ? 'DAMAGE' : 'STATUS_CHANGE', r.status, target, id, c.comp_no, `تعويض ${c.comp_no}: ${DISP_NOTE[d]}`, userId]);
  }
  await postExternalCompensationToGl(db, { companyId, compensationId: c.id, compNo: c.comp_no, entryDate: todayYmd(), supplierId: c.supplier_id, amount: Number(c.amount), currencyCode: c.currency_code, userId });
  await db.query(`UPDATE external_job_compensations SET status='APPROVED', decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1 AND company_id=$2`, [id, companyId, userId, note?.trim() || null]);
}
/** فك حجز الفحص الذي وضعه هذا التعويض (قرار الفحص: يعود التوب متاحاً للبيع/الصرف). */
export async function releaseCompensationHold(db: Db, companyId: string, userId: string, id: string, note: string) {
  const c = await lockComp(db, companyId, id);
  if (!note?.trim()) fail('سبب فك الحجز مطلوب');
  const r = await db.query(`UPDATE fabric_rolls SET inspection_hold_ref=NULL, inspection_hold_at=NULL, updated_at=now() WHERE company_id=$1 AND inspection_hold_ref=$2 RETURNING id, status`, [companyId, c.comp_no]);
  for (const x of r.rows) await db.query(`INSERT INTO inventory_movements(company_id, roll_id, movement_type, old_status, new_status, reference_type, reference_id, reference_no, notes, created_by_user_id) VALUES ($1,$2,'STATUS_CHANGE',$3,$3,'EXTERNAL_COMPENSATION',$4,$5,$6,$7)`, [companyId, x.id, x.status, id, c.comp_no, `فك حجز الفحص: ${note.trim()}`, userId]);
  return r.rows.length;
}
export async function rejectCompensation(db: Db, companyId: string, userId: string, id: string, note: string) {
  const c = await lockComp(db, companyId, id);
  if (c.status !== 'PROPOSED') fail('التعويض ليس بانتظار الاعتماد', 'INVALID_STATE');
  if (!note?.trim()) fail('سبب الرفض مطلوب');
  await db.query(`UPDATE external_job_compensations SET status='REJECTED', decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1 AND company_id=$2`, [id, companyId, userId, note.trim()]);
}
/** إلغاء: المقترح يُلغى مباشرة، والمعتمد يُعكَس قيده (يعود المبلغ لذمة المصبغة). */
export async function cancelCompensation(db: Db, companyId: string, userId: string, id: string, note: string) {
  const c = await lockComp(db, companyId, id);
  if (c.status !== 'PROPOSED' && c.status !== 'APPROVED') fail('لا يمكن إلغاء هذا التعويض', 'INVALID_STATE');
  if (!note?.trim()) fail('سبب الإلغاء مطلوب');
  if (c.status === 'APPROVED') await reverseExternalCompensationGl(db, { companyId, compensationId: c.id, compNo: c.comp_no, userId });
  await db.query(`UPDATE external_job_compensations SET status='CANCELLED', decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1 AND company_id=$2`, [id, companyId, userId, note.trim()]);
}

export async function listCompensations(db: Pick<PoolClient, 'query'>, companyId: string, f: { supplierId?: string | null; jobId?: string | null; status?: string | null } = {}) {
  return (await db.query(
    `SELECT c.id, c.comp_no, c.status, c.basis, c.coverage, c.amount::float AS amount, c.currency_code, c.reason, c.created_at::text AS created_at, c.decided_at::text AS decided_at, c.decision_note,
            s.name AS supplier_name, j.job_no, COALESCE(u.full_name,u.username) AS created_by_name,
            (SELECT count(*)::int FROM external_job_compensation_rolls r WHERE r.compensation_id=c.id) AS rolls,
            (SELECT string_agg(fr.barcode, '، ' ORDER BY fr.barcode) FROM external_job_compensation_rolls r JOIN fabric_rolls fr ON fr.id=r.roll_id WHERE r.compensation_id=c.id) AS barcodes
       FROM external_job_compensations c JOIN suppliers s ON s.id=c.supplier_id JOIN external_jobs j ON j.id=c.job_id LEFT JOIN users u ON u.id=c.created_by
      WHERE c.company_id=$1 AND ($2::uuid IS NULL OR c.supplier_id=$2) AND ($3::uuid IS NULL OR c.job_id=$3) AND ($4::text IS NULL OR c.status=$4)
      ORDER BY c.created_at DESC LIMIT 300`, [companyId, f.supplierId ?? null, f.jobId ?? null, f.status ?? null])).rows;
}
