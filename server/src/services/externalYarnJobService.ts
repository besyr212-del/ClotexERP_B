import { createHash, randomUUID } from 'node:crypto';
import { assertFreshVersion } from './realtimeSync.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { createReturnedRoll } from './externalReturnRoll.js';
import { assertSupplier, insertJobServices, listSupplierServices, normalizeJobServices } from './externalMfgService.js';
import { dispatchYarnTx, returnExternalYarnTx } from './yarnDomainService.js';

/**
 * مصنعية النسيج/الدائري: يُرسَل خيط من لوتات قائمة (مسار الخيوط الحالي نفسه) لجهة تصنيع، ويُستلم قماش ناتج
 * باسم/كود/لون مختلف. الاستلام على دفعات: لكل دفعة يُسجَّل الخيط المستهلك فعلاً والراجع والهدر (بلا نسبة ثابتة).
 * تكلفة القماش الناتج = قيمة الخيط المستهلك فقط (÷ كمية الناتج)؛ أجرة المصنعية تُضاف مرة واحدة لاحقاً عبر فاتورة
 * خدمات المصنعية الحالية (تحميل التكلفة) — فلا تُحتسب قيمة الخيط ولا الأجرة مرتين.
 */
type Db = PoolClient;
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const uuid = z.string().uuid();
const kgS = z.coerce.number().finite().min(0).max(99999999).refine((n) => Math.abs(n * 1000 - Math.round(n * 1000)) < 1e-6, 'الوزن بثلاث خانات عشرية كحد أقصى');
const amountS = z.coerce.number().finite().positive().max(99999999);

const createSchema = z.object({
  requestKey: uuid, supplierId: uuid, processKind: z.enum(['WEAVING', 'CIRCULAR', 'OTHER']).default('OTHER'),
  qtyUnit: z.enum(['M', 'KG']).default('M'), serviceIds: z.array(uuid).min(1).max(30),
  notes: z.string().trim().max(2000).optional(), customerOrderId: uuid.nullable().optional(),
  issues: z.array(z.object({ lotId: uuid, weightKg: kgS.refine((n) => n > 0, 'الوزن مطلوب') }).strict()).min(1).max(100),
}).strict();

export async function createYarnJob(db: Db, companyId: string, userId: string, raw: unknown) {
  const input = createSchema.parse(raw);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${companyId}:yarnjob:${input.requestKey}`]);
  const prior = (await db.query('SELECT r.job_id, j.job_no FROM external_yarn_job_requests r JOIN external_jobs j ON j.id=r.job_id WHERE r.company_id=$1 AND r.request_key=$2', [companyId, input.requestKey])).rows[0];
  if (prior) return { jobId: prior.job_id as string, jobNo: prior.job_no as string, duplicate: true };
  const sup = await assertSupplier(db, companyId, input.supplierId);
  if (!sup.is_active) fail('المورد غير نشط');
  const linked = await listSupplierServices(db, companyId, input.supplierId, true);
  for (const id of input.serviceIds) if (!linked.some((l) => l.service_id === id)) fail('الخدمة غير مرتبطة بالمورد أو موقوفة');
  const jobNo = await generateSequentialDocumentNo(db, companyId, 'YARN_EXTERNAL_JOB');
  const totalKg = Math.round(input.issues.reduce((n, i) => n + i.weightKg, 0) * 1000) / 1000;
  const job = (await db.query(
    `INSERT INTO external_jobs (company_id, job_no, supplier_id, sent_date, notes, document_status, job_kind, preparation_type_id, created_by_user_id, qty_unit, process_kind)
     VALUES ($1,$2,$3,current_date,$4,'CONFIRMED','YARN_JOB',$5,$6,$7,$8) RETURNING id`,
    [companyId, jobNo, input.supplierId, input.notes || null, input.serviceIds[0], userId, input.qtyUnit, input.processKind])).rows[0];
  const svcRows = await normalizeJobServices(db, companyId, input.supplierId, input.serviceIds.map((serviceId) => ({ serviceId, quantity: totalKg, basis: (input.qtyUnit === 'KG' ? 'KG' : 'METER') as 'KG' | 'METER', scopeType: 'JOB' as const })), { yarnJob: true });
  await insertJobServices(db, companyId, job.id, svcRows);
  const dispatchIds: string[] = [];
  for (const i of input.issues) {
    const d = await dispatchYarnTx(db, companyId, userId, {
      requestKey: randomUUID(), lotId: i.lotId, supplierId: input.supplierId, weightKg: i.weightKg,
      customerOrderId: input.customerOrderId ?? null, notes: `إرسال خيط للمصنعية ${jobNo}`,
    }, job.id);
    dispatchIds.push(d.id as string);
  }
  await db.query('INSERT INTO external_yarn_job_requests(company_id, request_key, job_id) VALUES ($1,$2,$3)', [companyId, input.requestKey, job.id]);
  return { jobId: job.id as string, jobNo, duplicate: false, dispatchIds };
}

const receiveSchema = z.object({
  requestId: uuid, supplierReceiptNo: z.string().trim().min(1).max(100), notes: z.string().trim().max(2000).optional(),
  destinationWarehouseId: uuid, destinationLocationId: uuid.nullable().optional(),
  yarn: z.array(z.object({ dispatchId: uuid, consumedKg: kgS, returnedKg: kgS.default(0), wasteKg: kgS.default(0) }).strict()).max(100).default([]),
  lines: z.array(z.object({
    itemId: uuid, variantId: uuid.nullable().optional(), lengthM: amountS, weightKg: amountS.nullable().optional(), barcode: z.string().trim().min(1).max(200).optional(), lotNo: z.string().trim().max(120).nullable().optional(),
    entryBasis: z.enum(['LENGTH', 'WEIGHT']).default('LENGTH'), colorId: uuid.nullable().optional(), colorName: z.string().trim().max(200).optional(), colorCode: z.string().trim().max(100).optional(),
    widthCm: amountS.nullable().optional(), gsm: amountS.nullable().optional(), defective: z.boolean().default(false), defectReason: z.enum(['DYE_HOUSE', 'INTERNAL_KNITTING', 'OTHER']).optional(),
    responsibleParty: z.string().trim().max(2000).optional(), notes: z.string().trim().max(2000).optional(),
  }).strict()).max(500).default([]),
}).strict();

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** استلام دفعة: خيط مستهلك/راجع/هدر + قماش ناتج. تُحسب التكلفة من الخيط المستهلك وتُوزَّع بالتساوي على وحدة الناتج. */
export async function receiveYarnJob(db: Db, companyId: string, userId: string, jobId: string, raw: unknown) {
  const input = receiveSchema.parse(raw);
  if (!input.yarn.length && !input.lines.length) fail('أدخل خيطاً مستهلكاً/راجعاً أو قماشاً ناتجاً');
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${companyId}:${input.requestId}`]);
  const prior = (await db.query('SELECT id, request_hash FROM external_job_return_batches WHERE company_id=$1 AND request_id=$2', [companyId, input.requestId])).rows[0];
  if (prior) {
    if (prior.request_hash !== hash) fail('رقم الطلب مستخدم بمحتوى مختلف', 'DUPLICATE');
    return { batchId: prior.id as string, duplicate: true, rollIds: [] as string[] };
  }
  const job = (await db.query('SELECT * FROM external_jobs WHERE id=$1 AND company_id=$2 FOR UPDATE', [jobId, companyId])).rows[0];
  if (!job || job.job_kind !== 'YARN_JOB') fail('مهمة النسيج غير موجودة', 'NOT_FOUND');
  await assertFreshVersion(db, 'external_jobs', companyId, jobId, job.row_version);
  if (job.document_status !== 'CONFIRMED') fail('المهمة غير مؤكدة');
  if (job.fee_posted_at) fail('تم ترحيل أجرة المهمة؛ لا استلام جديد');
  const wh = await db.query('SELECT 1 FROM warehouses WHERE id=$1 AND company_id=$2 AND is_active=true', [input.destinationWarehouseId, companyId]);
  if (!wh.rows.length) fail('المستودع غير صالح');
  const kgJob = job.qty_unit === 'KG';
  if (input.lines.some((l) => (l.entryBasis === 'WEIGHT') !== kgJob)) fail(kgJob ? 'هذه المهمة بوحدة الكيلو: أدخل الأتواب الراجعة بالوزن' : 'هذه المهمة بالأمتار: لا يمكن إدخال أتواب بالوزن');

  const batch = (await db.query(
    `INSERT INTO external_job_return_batches (company_id, job_id, request_id, request_hash, dye_paper_no, notes, attachments, received_by) VALUES ($1,$2,$3,$4,$5,$6,'[]',$7) RETURNING id`,
    [companyId, jobId, input.requestId, hash, input.supplierReceiptNo, input.notes || null, userId])).rows[0];

  // 1) الخيط: المستهلك يُسجَّل، والراجع والهدر عبر مسار الخيوط الحالي نفسه (لوت راجع / فاقد معتمد)
  let costTotal = 0; let costCcy: string | null = null; let costKnown = true;
  const seen = new Set<string>();
  for (const y of input.yarn) {
    if (seen.has(y.dispatchId)) fail('تكرار إرسالية الخيط'); seen.add(y.dispatchId);
    const d = (await db.query('SELECT * FROM yarn_external_dispatches WHERE id=$1 AND company_id=$2 AND external_job_id=$3 FOR UPDATE', [y.dispatchId, companyId, jobId])).rows[0];
    if (!d) fail('إرسالية الخيط ليست ضمن هذه المهمة', 'NOT_FOUND');
    const remaining = Math.round(Number(d.dispatched_kg) * 1000) - Math.round(Number(d.returned_kg) * 1000) - Math.round(Number(d.shortage_kg) * 1000) - Math.round(Number(d.consumed_kg) * 1000);
    if (Math.round(y.consumedKg * 1000) + Math.round(y.returnedKg * 1000) + Math.round(y.wasteKg * 1000) > remaining) fail('المستهلك والراجع والهدر يتجاوزون رصيد الخيط لدى المصنّع');
    const lot = (await db.query('SELECT unit_cost, currency_code FROM yarn_lots WHERE id=$1 AND company_id=$2', [d.source_lot_id, companyId])).rows[0];
    const unitCost = lot?.unit_cost == null ? null : Number(lot.unit_cost);
    const ccy = lot?.currency_code ? String(lot.currency_code) : null;
    // خيط يملكه عميل لا يدخل تكلفة الشركة؛ وإلا يلزم كلفة اللوت لحساب تكلفة الناتج بدقة
    const owned = d.owner_type === 'COMPANY';
    let yarnCost = 0;
    // الهدر الطبيعي المعتمد جزء من تكلفة الإنتاج: يُحمَّل على الناتج مع المستهلك فلا يضيع من التكلفة
    const costKg = y.consumedKg + y.wasteKg;
    if (costKg > 0 && owned) {
      if (unitCost == null || !ccy) costKnown = false;
      else { if (costCcy && costCcy !== ccy) fail('لوتات الخيط المستهلكة بعملات مختلفة؛ استلم كل عملة بدفعة مستقلة'); costCcy = ccy; yarnCost = Math.round(costKg * unitCost * 10000) / 10000; costTotal += yarnCost; }
    }
    if (y.consumedKg > 0) await db.query('UPDATE yarn_external_dispatches SET consumed_kg=consumed_kg+$3 WHERE id=$1 AND company_id=$2', [d.id, companyId, y.consumedKg]);
    let returnedAt = 0;
    if (y.returnedKg > 0 || y.wasteKg > 0) {
      await returnExternalYarnTx(db, companyId, userId, d.id, {
        requestKey: randomUUID(), returnedKg: y.returnedKg, shortageKg: y.wasteKg, approvedShortage: y.wasteKg > 0,
        warehouseId: input.destinationWarehouseId, locationId: input.destinationLocationId ?? null,
        notes: `استلام مهمة ${job.job_no}: خيط راجع/هدر`,
      } as never);
      returnedAt = 1;
    }
    void returnedAt;
    await db.query(
      `INSERT INTO external_job_yarn_receipts(company_id, job_id, batch_id, dispatch_id, consumed_kg, returned_kg, waste_kg, yarn_unit_cost, yarn_cost_total, cost_currency)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [companyId, jobId, batch.id, d.id, y.consumedKg, y.returnedKg, y.wasteKg, owned ? unitCost : null, yarnCost, owned ? ccy : null]);
  }

  // 2) القماش الناتج: تكلفة الوحدة = قيمة الخيط المستهلك ÷ كمية الناتج (متر أو كيلو) — يُسجَّل فقط إن توفرت كلفة الخيط
  const totalQty = input.lines.reduce((n, l) => n + l.lengthM, 0);
  // كلفة الخيط المستهلك سابقاً ولم تُحمَّل على ناتج (استهلاك سُجّل قبل الناتج) تُرحَّل لأول دفعة فيها ناتج
  const prev = (await db.query(
    `SELECT COALESCE(sum(r.yarn_cost_total),0)::float AS c, max(r.cost_currency) AS ccy FROM external_job_yarn_receipts r WHERE r.job_id=$1 AND r.company_id=$2 AND r.batch_id<>$3`, [jobId, companyId, batch.id])).rows[0];
  const alloc = (await db.query(`SELECT COALESCE(sum(yarn_cost_allocated),0)::float AS c, max(yarn_cost_currency) AS ccy FROM external_job_return_batches WHERE job_id=$1 AND company_id=$2 AND id<>$3`, [jobId, companyId, batch.id])).rows[0];
  const carry = Math.max(0, Math.round((Number(prev.c) - Number(alloc.c)) * 10000) / 10000);
  if (input.lines.length && carry > 0) {
    const cc = (prev.ccy as string | null) ?? (alloc.ccy as string | null);
    if (cc && costCcy && cc !== costCcy) fail('عملة كلفة الخيط المرحَّلة تختلف عن عملة هذه الدفعة');
    costCcy = costCcy ?? cc; costTotal += carry;
  }
  const unitCost = input.lines.length && costKnown && costCcy && totalQty > 0 && costTotal > 0 ? Math.round((costTotal / totalQty) * 10000) / 10000 : null;
  if (unitCost != null) await db.query('UPDATE external_job_return_batches SET yarn_cost_allocated=$2, yarn_cost_currency=$3 WHERE id=$1', [batch.id, Math.round(costTotal * 10000) / 10000, costCcy]);
  const jobServices = (await db.query('SELECT id FROM external_job_services WHERE job_id=$1 AND company_id=$2 ORDER BY id', [jobId, companyId])).rows.map((r) => r.id as string);
  const newRollIds: string[] = [];
  for (const [lineIndex, l] of input.lines.entries()) {
    const made = await createReturnedRoll(db, { lineNo: lineIndex + 1,
      companyId, userId, jobId, jobNo: job.job_no, supplierId: job.supplier_id, batchId: batch.id, warehouseId: input.destinationWarehouseId, locationId: input.destinationLocationId || null,
      itemId: l.itemId, variantId: l.variantId ?? null, colorId: l.colorId ?? null, colorName: l.colorName, colorCode: l.colorCode, barcode: l.barcode, lotNo: l.lotNo ?? null,
      entryBasis: l.entryBasis, lengthM: l.lengthM, weightKg: l.weightKg ?? null, widthCm: l.widthCm ?? null, gsm: l.gsm ?? null,
      unitCost, currency: unitCost == null ? null : costCcy, defective: l.defective, defectReason: l.defectReason, responsibleParty: l.responsibleParty, notes: l.notes, source: null,
    });
    newRollIds.push(made.rollId);
    for (const js of jobServices) await db.query('INSERT INTO external_job_return_line_services (return_line_id, service_id) VALUES ($1,$2)', [made.returnLineId, js]);
  }
  for (const js of jobServices) await db.query('INSERT INTO external_job_return_services (batch_id, service_id) VALUES ($1,$2)', [batch.id, js]);
  if (newRollIds.length) {
    const slipNo = await generateSequentialDocumentNo(db, companyId, 'INTAKE_DISPATCH_SLIP');
    const slip = (await db.query(
      `INSERT INTO intake_dispatch_slips (company_id,intake_operation_id,external_job_id,return_batch_id,slip_no,slip_type,warehouse_id,supplier_id,created_by_user_id) VALUES ($1,NULL,$2,$3,$4,'EXTERNAL',$5,$6,$7) RETURNING id`,
      [companyId, jobId, batch.id, slipNo, input.destinationWarehouseId, job.supplier_id, userId])).rows[0];
    for (const rid of newRollIds) await db.query('INSERT INTO intake_dispatch_slip_lines (slip_id, fabric_roll_id) VALUES ($1,$2)', [slip.id, rid]);
  }
  // الاستلام المخزني يُعدّ منتهياً بأول دفعة فتظهر خدماته للمحاسب للتسعير (الفوترة لكل دفعة)
  await db.query('UPDATE external_jobs SET inventory_completed_at=COALESCE(inventory_completed_at, now()), inventory_completed_by=COALESCE(inventory_completed_by,$3), updated_at=now() WHERE id=$1 AND company_id=$2', [jobId, companyId, userId]);
  return { batchId: batch.id as string, duplicate: false, rollIds: newRollIds, yarnCost: r3(costTotal), costCurrency: costCcy, unitCost };
}

/** ملخص المهمة: الخيط المُرسَل/المستهلك/الراجع/الهدر/المتبقي لكل لوت، ودفعات الاستلام. */
export async function getYarnJob(db: Pick<PoolClient, 'query'>, companyId: string, jobId: string) {
  const job = (await db.query(`SELECT j.id, j.job_no, j.supplier_id, s.name AS supplier_name, j.process_kind, j.qty_unit, j.sent_date::text AS sent_date, j.notes FROM external_jobs j JOIN suppliers s ON s.id=j.supplier_id WHERE j.id=$1 AND j.company_id=$2 AND j.job_kind='YARN_JOB'`, [jobId, companyId])).rows[0];
  if (!job) fail('المهمة غير موجودة', 'NOT_FOUND');
  const dispatches = (await db.query(
    `SELECT d.id, y.barcode, y.lot_no, i.name AS item_name, d.owner_type, d.dispatched_kg::float AS dispatched_kg, d.consumed_kg::float AS consumed_kg, d.returned_kg::float AS returned_kg, d.shortage_kg::float AS waste_kg,
            (d.dispatched_kg-d.consumed_kg-d.returned_kg-d.shortage_kg)::float AS remaining_kg
       FROM yarn_external_dispatches d JOIN yarn_lots y ON y.id=d.source_lot_id JOIN fabric_items i ON i.id=y.item_id WHERE d.company_id=$1 AND d.external_job_id=$2 ORDER BY d.created_at`, [companyId, jobId])).rows;
  const batches = (await db.query(
    `SELECT b.id, b.dye_paper_no, b.received_at::text AS received_at, (SELECT count(*)::int FROM external_job_return_lines q WHERE q.batch_id=b.id) AS rolls,
            (SELECT COALESCE(sum(q.length_m),0)::float FROM external_job_return_lines q WHERE q.batch_id=b.id) AS qty,
            (SELECT COALESCE(sum(r.yarn_cost_total),0)::float FROM external_job_yarn_receipts r WHERE r.batch_id=b.id) AS yarn_cost,
            (SELECT max(r.cost_currency) FROM external_job_yarn_receipts r WHERE r.batch_id=b.id) AS cost_currency
       FROM external_job_return_batches b WHERE b.company_id=$1 AND b.job_id=$2 ORDER BY b.received_at`, [companyId, jobId])).rows;
  return { job, dispatches, batches };
}
export async function listYarnJobs(db: Pick<PoolClient, 'query'>, companyId: string) {
  return (await db.query(
    `SELECT j.id, j.job_no, s.name AS supplier_name, j.process_kind, j.qty_unit, j.sent_date::text AS sent_date,
            COALESCE((SELECT sum(d.dispatched_kg-d.consumed_kg-d.returned_kg-d.shortage_kg) FROM yarn_external_dispatches d WHERE d.external_job_id=j.id),0)::float AS remaining_kg
       FROM external_jobs j JOIN suppliers s ON s.id=j.supplier_id WHERE j.company_id=$1 AND j.job_kind='YARN_JOB' AND j.document_status='CONFIRMED' ORDER BY j.created_at DESC LIMIT 200`, [companyId])).rows;
}
