import { bootstrapTasks, perms } from './sampleFlowService.js';
import type { PoolClient } from 'pg';
import { listContacts } from './sampleContactService.js';
import type { JwtPayload } from '../middleware/auth.js';
import { generateCustomerOrderNo } from '../utils/documentNumbers.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

export const SOURCE_KINDS = ['CUSTOMER_PHYSICAL', 'VERBAL', 'INTERNAL', 'MODIFY_EXISTING', 'TRIAL_FOR_ORDER'] as const;
export const PURPOSES = ['TECH_ANALYSIS', 'FEASIBILITY', 'COSTING', 'QUOTE', 'TRIAL', 'NEW_DEVELOPMENT', 'MODIFY_SPEC'] as const;
export const STATUSES = ['DRAFT', 'REGISTERED', 'TECH_REVIEW', 'COSTING', 'QUOTED', 'TRIAL', 'QC', 'AWAITING_DECISION', 'APPROVED',
  'REVISION_REQUESTED', 'REJECTED', 'NO_RESPONSE', 'CONVERTED', 'ARCHIVED', 'COMPLETED'] as const;
export type SampleStatus = (typeof STATUSES)[number];
const STAGE_ORDER = ['REGISTERED', 'TECH_REVIEW', 'COSTING', 'QUOTED', 'TRIAL', 'QC', 'AWAITING_DECISION'];
const WORK_STAGES = ['TECH_REVIEW', 'COSTING', 'TRIAL', 'QC'];

/** المراحل الإلزامية تُشتق من الأغراض؛ لا تُفرض كل المراحل على كل عينة. */
export function requiredStagesFor(purposes: string[]): string[] {
  const out = new Set<string>();
  for (const p of purposes) {
    if (['TECH_ANALYSIS', 'FEASIBILITY', 'NEW_DEVELOPMENT', 'MODIFY_SPEC'].includes(p)) out.add('TECH_REVIEW');
    if (['COSTING', 'QUOTE'].includes(p)) out.add('COSTING');
    if (p === 'TRIAL') out.add('TRIAL');
  }
  return WORK_STAGES.filter((s) => out.has(s));
}

export const canSeeCost = (u: JwtPayload) => u.role === 'admin' || u.permissions.includes('samples.cost');
export const canSeeMargin = (u: JwtPayload) => u.role === 'admin' || u.permissions.includes('samples.margin');
export const canSeePrice = (u: JwtPayload) => u.role === 'admin' || u.permissions.includes('orders.price');

const event = (db: PoolClient, u: JwtPayload, sampleId: string, type: string, o: { from?: string; to?: string; note?: string | null; details?: unknown } = {}) =>
  db.query(`INSERT INTO sample_events(company_id,sample_id,event_type,from_status,to_status,note,details,user_id) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
    [u.companyId, sampleId, type, o.from ?? null, o.to ?? null, o.note ?? null, JSON.stringify(o.details ?? {}), u.sub]);

export interface SampleInput {
  sourceKind: string; customerId?: string | null; prospectName?: string | null; salesUserId?: string | null; followUpUserId?: string | null;
  purposes?: string[]; purposeNote?: string | null; materialName?: string; fabricItemId?: string | null; cartelaId?: string | null;
  description?: string | null; expectedDate?: string | null; storageLocation?: string | null; ownerName?: string | null; mustReturn?: boolean;
  colors?: Array<{ name: string; code?: string; qty?: number }>; spec?: Record<string, unknown>; attachments?: Array<{ url: string; name?: string }>;
  originOrderId?: string | null; originOrderLineId?: string | null; draft?: boolean;
}

async function assertRefs(db: PoolClient, company: string, i: SampleInput) {
  if (i.customerId && !(await db.query('SELECT 1 FROM customers WHERE company_id=$1 AND id=$2', [company, i.customerId])).rows.length) fail('العميل غير موجود');
  for (const [col, v] of [['fabric_items', i.fabricItemId], ['cartela_labels', i.cartelaId]] as const)
    if (v && !(await db.query(`SELECT 1 FROM ${col} WHERE company_id=$1 AND id=$2`, [company, v])).rows.length) fail('مرجع الخامة أو الكارتيلة غير موجود');
  for (const uid of [i.salesUserId, i.followUpUserId])
    if (uid && !(await db.query('SELECT 1 FROM users WHERE company_id=$1 AND id=$2', [company, uid])).rows.length) fail('المستخدم غير موجود في الشركة');
}

function assertRegistrable(i: { purposes: string[]; materialName?: string | null; description?: string | null; fabricItemId?: string | null; cartelaId?: string | null; colors?: unknown[]; spec?: Record<string, unknown> }) {
  if (!i.purposes.length) fail('حدد غرض العينة قبل التسجيل');
  const hasIdentity = !!(i.materialName?.trim() || i.description?.trim() || i.fabricItemId || i.cartelaId);
  if (!hasIdentity) fail('لا تُسجَّل عينة فارغة: أدخل اسم الخامة أو وصفها أو اربطها بخامة/كارتيلة');
}

const hasTechnicalContent = (v: { colors?: Array<{ name?: string; code?: string }>; spec?: Record<string, unknown>; attachments?: unknown[] }) =>
  (v.colors ?? []).some((c) => c.name?.trim() || c.code?.trim()) || Object.values(v.spec ?? {}).some((x) => x !== null && x !== undefined && String(x).trim() !== '') || (v.attachments ?? []).length > 0;

export async function createSample(db: PoolClient, u: JwtPayload, i: SampleInput) {
  if (!SOURCE_KINDS.includes(i.sourceKind as never)) fail('مصدر العينة غير صالح');
  const purposes = [...new Set(i.purposes ?? [])];
  if (purposes.some((p) => !PURPOSES.includes(p as never))) fail('غرض غير صالح');
  if (!i.customerId && !i.prospectName?.trim() && i.sourceKind !== 'INTERNAL') fail('حدد العميل أو اسم العميل المحتمل');
  await assertRefs(db, u.companyId, i);
  if (!i.draft) assertRegistrable({ ...i, purposes });
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext('SAMPLE_SEQ'))`, [u.companyId]);
  const seq = Number((await db.query('SELECT COALESCE(MAX(seq),0)+1 AS n FROM sample_requests WHERE company_id=$1', [u.companyId])).rows[0].n);
  const sampleNo = `SMP-${String(seq).padStart(5, '0')}`, barcode = `SMP${String(seq).padStart(6, '0')}`;
  const required = requiredStagesFor(purposes);
  const row = (await db.query(
    `INSERT INTO sample_requests(company_id,seq,sample_no,barcode,source_kind,customer_id,prospect_name,sales_user_id,follow_up_user_id,purposes,purpose_note,
       material_name,fabric_item_id,cartela_id,description,expected_date,storage_location,owner_name,must_return,return_status,required_stages,
       origin_order_id,origin_order_line_id,created_by_user_id,updated_by_user_id,status)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::date,$17,$18,$19,$20,$21,$22,$23,$24,$24,$25) RETURNING id`,
    [u.companyId, seq, sampleNo, barcode, i.sourceKind, i.customerId ?? null, i.prospectName?.trim() || null, i.salesUserId ?? null, i.followUpUserId ?? null,
      purposes, i.purposeNote ?? null, i.materialName?.trim() ?? '', i.fabricItemId ?? null, i.cartelaId ?? null, i.description ?? null, i.expectedDate ?? null,
      i.storageLocation ?? null, i.ownerName ?? null, !!i.mustReturn, i.mustReturn ? 'PENDING' : 'NA', required,
      i.originOrderId ?? null, i.originOrderLineId ?? null, u.sub, i.draft ? 'DRAFT' : 'REGISTERED'])).rows[0];
  await db.query(`INSERT INTO sample_versions(company_id,sample_id,version_no,colors,spec,attachments,created_by_user_id) VALUES($1,$2,1,$3::jsonb,$4::jsonb,$5::jsonb,$6)`,
    [u.companyId, row.id, JSON.stringify(i.colors ?? []), JSON.stringify(i.spec ?? {}), JSON.stringify(i.attachments ?? []), u.sub]);
  await event(db, u, row.id, 'CREATED', { to: i.draft ? 'DRAFT' : 'REGISTERED', details: { sampleNo, source: i.sourceKind, purposes, required } });
  if (!i.draft) await bootstrapTasks(db, u, row.id);
  return { id: row.id as string, sampleNo, barcode };
}

const stripFinance = (v: Record<string, any>, u: JwtPayload) => {
  const out = { ...v };
  if (!canSeeCost(u)) { delete out.cost_amount; delete out.cost_currency; }
  if (!canSeePrice(u)) { delete out.price_amount; delete out.price_currency; }
  return out;
};

export interface SampleFilters { q?: string; status?: string; customerId?: string; followUpUserId?: string; source?: string; openOnly?: boolean; overdueFollowUp?: boolean; limit?: number; offset?: number }

export async function listSamples(db: PoolClient, u: JwtPayload, f: SampleFilters) {
  const p: unknown[] = [u.companyId]; const w = ['s.company_id=$1'];
  const add = (sql: string, v: unknown) => { p.push(v); w.push(sql.replaceAll('?', `$${p.length}`)); };
  if (f.status) add('s.status=?', f.status);
  if (f.customerId) add('s.customer_id=?', f.customerId);
  if (f.followUpUserId) add('s.follow_up_user_id=?', f.followUpUserId);
  if (f.source) add('s.source_kind=?', f.source);
  if (f.openOnly) w.push(`s.status NOT IN ('CONVERTED','ARCHIVED','REJECTED','COMPLETED')`);
  if (f.overdueFollowUp) w.push(`s.follow_up_date < current_date AND s.status NOT IN ('CONVERTED','ARCHIVED','REJECTED','APPROVED','COMPLETED')`);
  if (f.q?.trim()) {
    p.push(`%${f.q.trim()}%`); const n = `$${p.length}`;
    w.push(`(s.sample_no ILIKE ${n} OR s.barcode ILIKE ${n} OR s.material_name ILIKE ${n} OR s.prospect_name ILIKE ${n} OR c.name ILIKE ${n} OR s.storage_location ILIKE ${n}
      OR s.description ILIKE ${n} OR EXISTS(SELECT 1 FROM sample_versions v WHERE v.sample_id=s.id AND (v.colors::text ILIKE ${n} OR v.spec::text ILIKE ${n}))
      OR EXISTS(SELECT 1 FROM cartela_labels cl WHERE cl.id=s.cartela_id AND (cl.serial_no ILIKE ${n} OR cl.art_code ILIKE ${n})))`);
  }
  const limit = Math.min(Math.max(f.limit ?? 100, 1), 500), offset = Math.max(f.offset ?? 0, 0);
  const rows = (await db.query(
    `SELECT s.id,s.sample_no,s.barcode,s.source_kind,s.status,s.purposes,s.material_name,s.expected_date::text,s.follow_up_date::text,s.storage_location,
            s.customer_id,COALESCE(c.name,s.prospect_name) AS party_name,s.follow_up_user_id,COALESCE(fu.full_name,fu.username) AS follow_up_name,
            s.created_at,s.updated_at,(s.follow_up_date < current_date AND s.status NOT IN ('CONVERTED','ARCHIVED','REJECTED','APPROVED','COMPLETED')) AS follow_up_overdue,s.required_stages,s.done_stages,s.skipped_stages,s.must_return,s.return_status,s.converted_order_id,
            (SELECT MAX(version_no) FROM sample_versions v WHERE v.sample_id=s.id) AS current_version,
            (SELECT version_no FROM sample_versions v WHERE v.id=s.approved_version_id) AS approved_version,
            COUNT(*) OVER()::int AS total_rows
       FROM sample_requests s LEFT JOIN customers c ON c.id=s.customer_id LEFT JOIN users fu ON fu.id=s.follow_up_user_id
      WHERE ${w.join(' AND ')} ORDER BY s.created_at DESC LIMIT ${limit} OFFSET ${offset}`, p)).rows;
  return { rows: rows.map(({ total_rows, ...r }) => r), total: rows[0]?.total_rows ?? 0 };
}

export async function getSample(db: PoolClient, u: JwtPayload, id: string) {
  const s = (await db.query(
    `SELECT s.*,COALESCE(c.name,s.prospect_name) AS party_name,COALESCE(fu.full_name,fu.username) AS follow_up_name,COALESCE(hu.full_name,hu.username) AS holder_name,
            o.order_no AS converted_order_no
       FROM sample_requests s LEFT JOIN customers c ON c.id=s.customer_id LEFT JOIN users fu ON fu.id=s.follow_up_user_id
       LEFT JOIN users hu ON hu.id=s.holder_user_id LEFT JOIN customer_orders o ON o.id=s.converted_order_id
      WHERE s.company_id=$1 AND s.id=$2`, [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  const versions = (await db.query('SELECT * FROM sample_versions WHERE sample_id=$1 ORDER BY version_no', [id])).rows.map((v) => {
    // الهامش صلاحية مستقلة تتطلب أيضاً رؤية التكلفة والسعر؛ يُحسب بالخادم فقط ولا يُرسل لغير المخوّل
    const margin = canSeeMargin(u) && canSeeCost(u) && canSeePrice(u) && v.cost_amount != null && v.price_amount != null && Number(v.price_amount) > 0 && (v.cost_currency ?? v.price_currency) === (v.price_currency ?? v.cost_currency)
      ? { margin_amount: Math.round((Number(v.price_amount) - Number(v.cost_amount)) * 100) / 100, margin_pct: Math.round(((Number(v.price_amount) - Number(v.cost_amount)) / Number(v.price_amount)) * 1000) / 10 } : {};
    return { ...stripFinance(v, u), ...margin };
  });
  const FINANCE_EVENTS = ['STUDY_SAVED', 'STUDY_CREATED', 'STUDY_APPROVED', 'REPRICE_STARTED'];
  const seesFinance = canSeeCost(u) || perms.costWorkspace(u);
  // أحداث التكلفة والتسعير تحمل أرقاماً: تُحجب تفاصيلها عن غير المخوّلين بالتكلفة (الفني، المبيعات، المخزن)
  const events = (await db.query(`SELECT e.*,COALESCE(us.full_name,us.username) AS user_name FROM sample_events e LEFT JOIN users us ON us.id=e.user_id WHERE e.sample_id=$1 ORDER BY e.created_at DESC`, [id])).rows
    .map((e) => (FINANCE_EVENTS.includes(e.event_type) && !seesFinance ? { ...e, details: {}, note: null } : e));
  const custody = (await db.query(`SELECT m.*,COALESCE(us.full_name,us.username) AS to_user_name FROM sample_custody_moves m LEFT JOIN users us ON us.id=m.to_user_id WHERE m.sample_id=$1 ORDER BY m.created_at DESC`, [id])).rows;
  const contacts = await listContacts(db, u, id);
  const branches = (await db.query('SELECT * FROM sample_branches WHERE sample_id=$1 ORDER BY branch_no', [id])).rows;
  const tasks = (await db.query(`SELECT t.*,COALESCE(a.full_name,a.username) AS assignee_name FROM sample_tasks t LEFT JOIN users a ON a.id=t.assignee_user_id WHERE t.sample_id=$1 ORDER BY t.created_at`, [id])).rows;
  const orders = (await db.query(`SELECT DISTINCT o.id,o.order_no FROM customer_order_line_tracking t JOIN customer_orders o ON o.id=t.order_id WHERE t.sample_id=$1`, [id])).rows;
  return { sample: s, versions, events, custody, contacts, branches, tasks, orders, canSeeCost: canSeeCost(u), canSeePrice: canSeePrice(u), canSeeMargin: canSeeMargin(u) };
}

export async function updateSample(db: PoolClient, u: JwtPayload, id: string, patch: Partial<SampleInput> & { followUpDate?: string | null }) {
  const s = (await db.query('SELECT * FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  if (['CONVERTED', 'ARCHIVED'].includes(s.status)) fail('العينة مغلقة؛ أعد فتحها أولاً', 'CONFLICT');
  await assertRefs(db, u.companyId, patch as SampleInput);
  let purposes: string[] = s.purposes;
  if (patch.purposes) {
    purposes = [...new Set(patch.purposes)];
    if (purposes.some((x) => !PURPOSES.includes(x as never))) fail('غرض غير صالح');
  }
  const required = requiredStagesFor(purposes);
  const pick = <T,>(v: T | undefined, old: T) => (v === undefined ? old : v);
  await db.query(
    `UPDATE sample_requests SET purposes=$3,required_stages=$4,purpose_note=$5,material_name=$6,fabric_item_id=$7,cartela_id=$8,description=$9,expected_date=$10::date,
        storage_location=$11,owner_name=$12,follow_up_user_id=$13,sales_user_id=$14,follow_up_date=$15::date,must_return=$16,
        return_status=CASE WHEN $16 AND return_status='NA' THEN 'PENDING' WHEN NOT $16 THEN 'NA' ELSE return_status END,
        customer_id=$17,prospect_name=$18,updated_by_user_id=$19,updated_at=clock_timestamp()
      WHERE company_id=$1 AND id=$2`,
    [u.companyId, id, purposes, required, pick(patch.purposeNote, s.purpose_note), pick(patch.materialName, s.material_name), pick(patch.fabricItemId, s.fabric_item_id),
      pick(patch.cartelaId, s.cartela_id), pick(patch.description, s.description), pick(patch.expectedDate, s.expected_date ? new Date(s.expected_date).toISOString().slice(0, 10) : null),
      pick(patch.storageLocation, s.storage_location), pick(patch.ownerName, s.owner_name), pick(patch.followUpUserId, s.follow_up_user_id), pick(patch.salesUserId, s.sales_user_id),
      pick(patch.followUpDate, s.follow_up_date ? new Date(s.follow_up_date).toISOString().slice(0, 10) : null), pick(patch.mustReturn, s.must_return),
      pick(patch.customerId, s.customer_id), pick(patch.prospectName, s.prospect_name), u.sub]);
  await event(db, u, id, 'UPDATED', { details: { fields: Object.keys(patch) } });
}

/** تسجيل وإرسال: ينقل المسودة إلى «مسجلة» بعد التحقق من اكتمال الحد الأدنى من البيانات. */
export async function submitSample(db: PoolClient, u: JwtPayload, id: string) {
  const s = (await db.query('SELECT * FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  if (s.status !== 'DRAFT') fail('العينة ليست مسودة', 'CONFLICT');
  if (!s.customer_id && !s.prospect_name && s.source_kind !== 'INTERNAL') fail('حدد العميل أو اسم العميل المحتمل');
  assertRegistrable({ purposes: s.purposes, materialName: s.material_name, description: s.description, fabricItemId: s.fabric_item_id, cartelaId: s.cartela_id });
  await db.query(`UPDATE sample_requests SET status='REGISTERED',updated_by_user_id=$3,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`, [u.companyId, id, u.sub]);
  await event(db, u, id, 'STATUS', { from: 'DRAFT', to: 'REGISTERED', note: 'تسجيل وإرسال' });
  await bootstrapTasks(db, u, id);
}

/** إعادة فتح عينة معتمدة: بصلاحية الاعتماد وبسبب مسجّل فقط؛ تعود إلى انتظار القرار ولا تُمحى النسخة المعتمدة. */
export async function reopenSample(db: PoolClient, u: JwtPayload, id: string, reason: string, canApprove: boolean) {
  if (!canApprove) fail('إعادة فتح عينة معتمدة تحتاج صلاحية خاصة', 'FORBIDDEN');
  if (!reason?.trim()) fail('سبب إعادة الفتح إلزامي');
  const s = (await db.query('SELECT * FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  if (!['APPROVED', 'CONVERTED'].includes(s.status)) fail('العينة غير معتمدة', 'CONFLICT');
  await db.query(`UPDATE sample_requests SET status='AWAITING_DECISION',updated_by_user_id=$3,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`, [u.companyId, id, u.sub]);
  await db.query(`UPDATE sample_versions SET customer_decision='PENDING',updated_at=clock_timestamp() WHERE id=$1`, [s.approved_version_id]);
  await event(db, u, id, 'REOPENED', { from: s.status, to: 'AWAITING_DECISION', note: reason.trim() });
}

const STAGE_AR: Record<string, string> = {
  TECH_REVIEW: 'الدراسة الفنية',
  COSTING: 'التسعير والتكلفة',
  TRIAL: 'التجربة / العينة',
  PRODUCTION: 'الإنتاج',
  QA: 'فحص الجودة',
  CUSTOMER_APPROVAL: 'اعتماد العميل',
};

function gate(s: { required_stages: string[]; done_stages: string[]; skipped_stages: string[] }, stages: string[]) {
  const missing = stages.filter((x) => s.required_stages.includes(x) && !s.done_stages.includes(x) && !s.skipped_stages.includes(x));
  if (missing.length) {
    const labels = missing.map((m) => STAGE_AR[m] ?? m);
    fail(`مراحل إلزامية لم تكتمل: ${labels.join('، ')} — انتقل إلى تبويب المرحلة لإكمالها`, 'CONFLICT');
  }
}

/** نقل العينة بين المراحل. الاعتماد والرفض والتحويل لطلبية لها مسارات مستقلة بصلاحية أعلى. */
export async function transitionSample(db: PoolClient, u: JwtPayload, id: string, input: { status: string; note?: string; skip?: string[]; followUpDate?: string | null }, canApprove: boolean) {
  if (!STATUSES.includes(input.status as never)) fail('حالة غير صالحة');
  if (['APPROVED', 'REJECTED', 'CONVERTED'].includes(input.status)) fail('الاعتماد والرفض يتمان من قرار الإصدار، والتحويل من زر «تحويل إلى طلبية»');
  const s = (await db.query('SELECT * FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  if (s.status === 'CONVERTED') fail('العينة محوّلة لطلبية ولا تتحرك', 'CONFLICT');
  if (s.status === 'APPROVED') fail('العينة معتمدة؛ لا يمكن تغيير مرحلتها. أنشئ إصداراً جديداً أو أعد فتحها بصلاحية وسبب', 'CONFLICT');
  if (s.status === 'DRAFT') fail('العينة مسودة؛ سجّلها وأرسلها أولاً', 'CONFLICT');
  if (s.status === input.status) return;
  if (input.skip?.length) {
    if (!canApprove) fail('تخطي مرحلة إلزامية يحتاج صلاحية اعتماد', 'FORBIDDEN');
    if (!input.note?.trim()) fail('سبب التخطي إلزامي');
    for (const x of input.skip) if (!s.required_stages.includes(x)) fail('المرحلة المتخطاة غير إلزامية لهذه العينة');
  }
  const skipped = [...new Set([...s.skipped_stages, ...(input.skip ?? [])])];
  const toIdx = STAGE_ORDER.indexOf(input.status), fromIdx = STAGE_ORDER.indexOf(s.status);
  // الانتقال بين المراحل لا يعني إنجازها: الإنجاز يُسجَّل فقط عبر إنهاء المهمة/اعتماد التسعير من مساحة القسم (أو تخطٍّ صريح بسبب)
  const done = new Set<string>(s.done_stages);
  void toIdx; void fromIdx;
  const state = { required_stages: s.required_stages, done_stages: [...done], skipped_stages: skipped };
  if (input.status === 'QUOTED') gate(state, ['COSTING']);
  if (input.status === 'AWAITING_DECISION') gate(state, WORK_STAGES);
  if (input.status === 'NO_RESPONSE' && !(input.followUpDate ?? s.follow_up_date)) fail('حدد موعد متابعة لعميل لم يرد');
  await db.query(`UPDATE sample_requests SET status=$3,done_stages=$4,skipped_stages=$5,follow_up_date=COALESCE($6::date,follow_up_date),updated_by_user_id=$7,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`,
    [u.companyId, id, input.status, [...done], skipped, input.followUpDate ?? null, u.sub]);
  await event(db, u, id, 'STATUS', { from: s.status, to: input.status, note: input.note, details: { skipped: input.skip ?? [] } });
}

export async function createVersion(db: PoolClient, u: JwtPayload, id: string, reason: string) {
  if (!reason?.trim()) fail('سبب التعديل إلزامي');
  const s = (await db.query('SELECT * FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  if (['CONVERTED', 'ARCHIVED'].includes(s.status)) fail('العينة مغلقة', 'CONFLICT');
  const last = (await db.query('SELECT * FROM sample_versions WHERE sample_id=$1 ORDER BY version_no DESC LIMIT 1', [id])).rows[0];
  const no = last.version_no + 1;
  const v = (await db.query(`INSERT INTO sample_versions(company_id,sample_id,version_no,reason,colors,spec,attachments,created_by_user_id) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8) RETURNING id`,
    [u.companyId, id, no, reason.trim(), JSON.stringify(last.colors), JSON.stringify(last.spec), JSON.stringify(last.attachments), u.sub])).rows[0];
  // إصدار جديد = دورة عمل جديدة للمراحل الإلزامية؛ الإصدار المعتمد السابق يبقى مرجعاً إلى أن يُعتمد الجديد
  await db.query(`UPDATE sample_requests SET status='TECH_REVIEW',done_stages='{}',skipped_stages='{}',updated_by_user_id=$3,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`, [u.companyId, id, u.sub]);
  await event(db, u, id, 'VERSION_CREATED', { from: s.status, to: 'TECH_REVIEW', note: reason.trim(), details: { versionNo: no } });
  return { id: v.id as string, versionNo: no };
}

export interface VersionPatch {
  colors?: Array<{ name: string; code?: string; qty?: number }>; spec?: Record<string, unknown>; attachments?: Array<{ url: string; name?: string }>;
  qaResult?: 'PASS' | 'FAIL' | 'CONDITIONAL' | null; qaNotes?: string | null; executedAt?: string | null;
  costAmount?: number | null; costCurrency?: string | null; priceAmount?: number | null; priceCurrency?: string | null;
}

export const COUNT_SYSTEMS = ['Ne', 'Nm', 'DENIER', 'TEX', 'DTEX'] as const;
/** جداول الخيوط في الملف الفني: السدى واللحمة منفصلان، ولكل صف نظام نمرة معلن (لا خلط بين Ne وNm وDenier وTex). */
function assertYarnTables(spec: Record<string, unknown> | undefined) {
  for (const key of ['warp', 'weft']) {
    const rows = spec?.[key];
    if (rows === undefined) continue;
    if (!Array.isArray(rows) || rows.length > 20) fail(`جدول ${key === 'warp' ? 'السدى' : 'اللحمة'} غير صالح`);
    for (const r of rows as Array<Record<string, unknown>>) {
      if (!r || typeof r !== 'object') fail('صف خيط غير صالح');
      if (!COUNT_SYSTEMS.includes(r.countSystem as never)) fail('نظام النمرة غير صالح (Ne / Nm / Denier / Tex / dTex)');
      const c = Number(r.count);
      if (!Number.isFinite(c) || c <= 0) fail('نمرة الخيط يجب أن تكون رقماً موجباً');
      if (r.pct !== undefined && r.pct !== null && (!Number.isFinite(Number(r.pct)) || Number(r.pct) < 0 || Number(r.pct) > 100)) fail('نسبة التركيبة يجب أن تكون بين 0 و100');
      if (r.plies !== undefined && r.plies !== null && (!Number.isInteger(Number(r.plies)) || Number(r.plies) < 1 || Number(r.plies) > 20)) fail('عدد الطيات رقم صحيح من 1 إلى 20');
      if (r.perRepeat !== undefined && r.perRepeat !== null && (!Number.isFinite(Number(r.perRepeat)) || Number(r.perRepeat) < 0)) fail('عدد الخيوط/الضربات في الراپور لا يكون سالباً');
      if (r.form !== undefined && !['SINGLE', 'FINAL'].includes(String(r.form))) fail('نوع النمرة: مفردة أو نهائية');
    }
    const sum = (rows as Array<Record<string, unknown>>).reduce((a, r) => a + (Number(r.pct) > 0 ? Number(r.pct) : 0), 0);
    if (sum > 100.0001) fail(`مجموع نسب التركيبة في ${key === 'warp' ? 'السدى' : 'اللحمة'} يتجاوز 100%`);
  }
}

function assertFinishingServices(spec: Record<string, unknown> | undefined) {
  const rows = spec?.finishing_services;
  if (rows === undefined) return;
  if (!Array.isArray(rows) || rows.length > 30) fail('قائمة خدمات التجهيز غير صالحة');
  for (const r of rows as Array<Record<string, unknown>>) if (!r || typeof r !== 'object' || !String(r.service ?? '').trim()) fail('خدمة تجهيز بلا اسم');
}

export async function updateVersion(db: PoolClient, u: JwtPayload, id: string, versionId: string, p: VersionPatch) {
  const s = (await db.query('SELECT status FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  if (['CONVERTED', 'ARCHIVED', 'DRAFT'].includes(s.status)) fail('العينة مغلقة أو مسودة', 'CONFLICT');
  const v = (await db.query('SELECT * FROM sample_versions WHERE company_id=$1 AND sample_id=$2 AND id=$3 FOR UPDATE', [u.companyId, id, versionId])).rows[0];
  if (!v) return fail('الإصدار غير موجود', 'NOT_FOUND');
  const latest = Number((await db.query('SELECT MAX(version_no) AS n FROM sample_versions WHERE sample_id=$1', [id])).rows[0].n);
  if (v.version_no !== latest) fail('الإصدارات السابقة محفوظة للقراءة فقط؛ أنشئ إصداراً جديداً', 'CONFLICT');
  if (v.customer_decision !== 'PENDING') fail('صدر قرار على هذا الإصدار؛ أنشئ إصداراً جديداً', 'CONFLICT');
  if ((p.costAmount !== undefined || p.costCurrency !== undefined) && !canSeeCost(u)) fail('لا تملك صلاحية التكلفة', 'FORBIDDEN');
  if ((p.priceAmount !== undefined || p.priceCurrency !== undefined) && !canSeePrice(u)) fail('لا تملك صلاحية التسعير', 'FORBIDDEN');
  for (const n of [p.costAmount, p.priceAmount]) if (n != null && (!Number.isFinite(n) || n < 0)) fail('مبلغ غير صالح');
  for (const c of p.colors ?? []) if (!c.name?.trim() && !c.code?.trim()) fail('لون بلا اسم أو كود');
  assertYarnTables(p.spec); assertFinishingServices(p.spec);
  const pick = <T,>(x: T | undefined, old: T) => (x === undefined ? old : x);
  await db.query(
    `UPDATE sample_versions SET colors=$3::jsonb,spec=$4::jsonb,attachments=$5::jsonb,qa_result=$6,qa_notes=$7,executed_at=$8::date,
        cost_amount=$9,cost_currency=$10,price_amount=$11,price_currency=$12,updated_at=clock_timestamp() WHERE id=$1 AND company_id=$2`,
    [versionId, u.companyId, JSON.stringify(pick(p.colors, v.colors)), JSON.stringify(pick(p.spec, v.spec)), JSON.stringify(pick(p.attachments, v.attachments)),
      pick(p.qaResult, v.qa_result), pick(p.qaNotes, v.qa_notes), pick(p.executedAt, v.executed_at ? new Date(v.executed_at).toISOString().slice(0, 10) : null),
      pick(p.costAmount, v.cost_amount), pick(p.costCurrency, v.cost_currency), pick(p.priceAmount, v.price_amount), pick(p.priceCurrency, v.price_currency)]);
  await event(db, u, id, 'VERSION_UPDATED', { details: { versionNo: v.version_no, fields: Object.keys(p).filter((k) => !/cost|price/i.test(k)) } });
}

/** قرار العميل/الإدارة على إصدار: اعتماد (بعد اكتمال المراحل الإلزامية)، رفض بسبب، أو طلب تعديل. */
export async function decideVersion(db: PoolClient, u: JwtPayload, id: string, versionId: string, input: { decision: 'APPROVED' | 'REJECTED' | 'REVISION'; note?: string }) {
  const s = (await db.query('SELECT * FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  if (['CONVERTED', 'ARCHIVED'].includes(s.status)) fail('العينة مغلقة', 'CONFLICT');
  const v = (await db.query('SELECT * FROM sample_versions WHERE company_id=$1 AND sample_id=$2 AND id=$3 FOR UPDATE', [u.companyId, id, versionId])).rows[0];
  if (!v) return fail('الإصدار غير موجود', 'NOT_FOUND');
  const latest = Number((await db.query('SELECT MAX(version_no) AS n FROM sample_versions WHERE sample_id=$1', [id])).rows[0].n);
  if (v.version_no !== latest) fail('القرار يُسجَّل على أحدث إصدار', 'CONFLICT');
  if (v.customer_decision !== 'PENDING') fail('صدر قرار سابق على هذا الإصدار', 'CONFLICT');
  if (input.decision !== 'APPROVED' && !input.note?.trim()) fail('السبب إلزامي للرفض أو طلب التعديل');
  let status: string;
  if (input.decision === 'APPROVED') {
    gate(s, WORK_STAGES);
    if (!hasTechnicalContent(v) || !(s.material_name?.trim() || s.fabric_item_id || s.cartela_id)) fail('لا يمكن اعتماد عينة بلا بيانات فنية (ألوان أو مواصفات أو مرفقات واسم خامة)', 'CONFLICT');
    // نتيجة التجربة تُسجَّل عند إنهاء مهمة التنفيذ؛ لا تُفرض مرحلة جودة مستقلة إلا لعينة طُلبت لها QC صراحةً
    if (s.required_stages.includes('QC') && v.qa_result !== 'PASS' && v.qa_result !== 'CONDITIONAL') fail('هذه العينة تتطلب تسجيل نتيجة فحص قبل الاعتماد', 'CONFLICT');
    if (s.required_stages.includes('TRIAL') && v.qa_result === 'FAIL') fail('نتيجة التجربة «غير ناجحة»؛ سجّل تجربة جديدة أو أعد الدراسة قبل الاعتماد', 'CONFLICT');
    status = 'APPROVED';
  } else status = input.decision === 'REJECTED' ? 'REJECTED' : 'REVISION_REQUESTED';
  await db.query(`UPDATE sample_versions SET customer_decision=$3,decision_note=$4,updated_at=clock_timestamp() WHERE id=$1 AND company_id=$2`, [versionId, u.companyId, input.decision, input.note ?? null]);
  await db.query(`UPDATE sample_requests SET status=$3,approved_version_id=CASE WHEN $3='APPROVED' THEN $4::uuid ELSE approved_version_id END,reject_reason=CASE WHEN $3='REJECTED' THEN $5 ELSE reject_reason END,updated_by_user_id=$6,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`,
    [u.companyId, id, status, versionId, input.note ?? null, u.sub]);
  if (status === 'APPROVED' && s.origin_order_line_id) await db.query('UPDATE customer_order_line_tracking SET awaiting_sample_id=NULL,updated_at=clock_timestamp() WHERE awaiting_sample_id=$1', [id]);
  await event(db, u, id, 'DECISION', { from: s.status, to: status, note: input.note, details: { versionNo: v.version_no, decision: input.decision } });
}

export async function moveCustody(db: PoolClient, u: JwtPayload, id: string, input: { toUserId?: string | null; toDepartment?: string | null; toLocation?: string | null; note?: string | null; returned?: boolean }) {
  const s = (await db.query('SELECT * FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  if (input.toUserId && !(await db.query('SELECT 1 FROM users WHERE company_id=$1 AND id=$2', [u.companyId, input.toUserId])).rows.length) fail('المستخدم غير موجود');
  if (input.returned && !s.must_return) fail('العينة غير مطلوب إعادتها');
  await db.query(`INSERT INTO sample_custody_moves(company_id,sample_id,to_user_id,to_department,to_location,note,user_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [u.companyId, id, input.toUserId ?? null, input.toDepartment ?? null, input.toLocation ?? null, input.note ?? null, u.sub]);
  await db.query(`UPDATE sample_requests SET holder_user_id=COALESCE($3,holder_user_id),holder_department=COALESCE($4,holder_department),storage_location=COALESCE($5,storage_location),
      received_at=clock_timestamp(),return_status=CASE WHEN $6 THEN 'RETURNED' ELSE return_status END,updated_by_user_id=$7,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`,
    [u.companyId, id, input.toUserId ?? null, input.toDepartment ?? null, input.toLocation ?? null, !!input.returned, u.sub]);
  await event(db, u, id, input.returned ? 'RETURNED_TO_CUSTOMER' : 'CUSTODY', { note: input.note, details: input });
}

/** تحويل العينة المعتمدة إلى طلبية (مسودة) بلا إعادة إدخال: العميل والخامة والألوان والمواصفات المرجعية. لا حجز ولا مخزون. */
export async function convertToOrder(db: PoolClient, u: JwtPayload, id: string, input: { items?: Array<{ colorIndex: number; qty: number }>; expectedDate?: string | null; idempotencyKey?: string; notes?: string | null; partial?: boolean }) {
  const s = (await db.query('SELECT * FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  if (input.idempotencyKey) {
    const prev = (await db.query(`SELECT k.order_id,o.order_no FROM sample_conversion_keys k JOIN customer_orders o ON o.id=k.order_id WHERE k.sample_id=$1 AND k.idempotency_key=$2`, [id, input.idempotencyKey])).rows[0];
    if (prev) return { orderId: prev.order_id as string, orderNo: prev.order_no as string, duplicate: true };
  }
  if (!['APPROVED', 'CONVERTED'].includes(s.status) || !s.approved_version_id) fail('لا تُحوَّل إلا عينة معتمدة', 'CONFLICT');
  if (!s.customer_id) fail('حدد عميلاً مسجلاً للعينة قبل التحويل إلى طلبية', 'CONFLICT');
  const v = (await db.query('SELECT * FROM sample_versions WHERE id=$1', [s.approved_version_id])).rows[0];
  const colors = v.colors as Array<{ name: string; code?: string; qty?: number }>;
  const chosen = (input.items?.length ? input.items : colors.map((c, colorIndex) => ({ colorIndex, qty: Number(c.qty ?? 0) })))
    .filter((x) => x.qty > 0);
  if (!chosen.length) fail('حدد كمية واحدة على الأقل');
  for (const x of chosen) if (!colors[x.colorIndex]) fail('لون غير موجود في الإصدار المعتمد');
  const item = s.fabric_item_id ? (await db.query('SELECT internal_code,name FROM fabric_items WHERE id=$1', [s.fabric_item_id])).rows[0] : null;
  const orderNo = await generateCustomerOrderNo(db, u.companyId);
  const order = (await db.query(
    `INSERT INTO customer_orders(company_id,order_no,order_date,customer_id,currency_code,status,notes,expected_date,created_by_user_id,updated_by_user_id,follow_up_user_id,follow_up_user_name)
     VALUES($1,$2,current_date,$3,$4,'draft',$5,$6::date,$7,$7,$8,(SELECT COALESCE(full_name,username) FROM users WHERE id=$8)) RETURNING id`,
    [u.companyId, orderNo, s.customer_id, (canSeePrice(u) && v.price_currency) || 'USD', `من العينة ${s.sample_no} (إصدار ${v.version_no})${input.partial ? ' — تنفيذ جزئي' : ''}${input.notes?.trim() ? ` — ${input.notes.trim()}` : ''}`, input.expectedDate ?? null, u.sub, s.follow_up_user_id])).rows[0];
  let lineNo = 0;
  for (const x of chosen) {
    const c = colors[x.colorIndex]; lineNo += 1;
    const line = (await db.query(
      `INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,dsam_number,roll_no,color_code,color_name,length,price,unit_type,reference_barcode,note,width_cm,gsm)
       VALUES($1,$2,$3,$4,$5,'',$6,$7,$8,$9,'meter',$10,$11,$12,$13) RETURNING id`,
      [u.companyId, order.id, lineNo, s.material_name || item?.name || '', item?.internal_code ?? '', c.code ?? '', c.name ?? '', x.qty,
        canSeePrice(u) ? Number(v.price_amount ?? 0) : 0, s.barcode, `عينة ${s.sample_no} V${v.version_no}`,
        Number((v.spec as Record<string, unknown>).width_final ?? 0) || 0, Number((v.spec as Record<string, unknown>).gsm ?? 0) || 0])).rows[0];
    await db.query(`INSERT INTO customer_order_line_tracking(line_id,company_id,order_id,sample_id,sample_version_no,updated_by_user_id) VALUES($1,$2,$3,$4,$5,$6)`,
      [line.id, u.companyId, order.id, id, v.version_no, u.sub]);
  }
  await db.query(`UPDATE sample_requests SET status='CONVERTED',converted_order_id=$3,updated_by_user_id=$4,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`, [u.companyId, id, order.id, u.sub]);
  if (input.idempotencyKey) await db.query(`INSERT INTO sample_conversion_keys(company_id,sample_id,idempotency_key,order_id) VALUES($1,$2,$3,$4)`, [u.companyId, id, input.idempotencyKey, order.id]);
  await event(db, u, id, 'CONVERTED', { from: s.status, to: 'CONVERTED', details: { orderId: order.id, orderNo, lines: chosen.length } });
  return { orderId: order.id as string, orderNo, duplicate: false };
}

/** طلب عينة تجريبية من بند طلبية تصنيع مباشر: ملف عينة مرتبط بالبند دون إعادة إدخال، والكمية تنتظر الاعتماد. */
export async function requestTrialFromOrderLine(db: PoolClient, u: JwtPayload, lineId: string, note?: string) {
  const l = (await db.query(`SELECT l.*,o.customer_id,o.id AS oid FROM customer_order_lines l JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id WHERE l.company_id=$1 AND l.id=$2`, [u.companyId, lineId])).rows[0];
  if (!l) return fail('البند غير موجود', 'NOT_FOUND');
  const t = (await db.query('SELECT awaiting_sample_id FROM customer_order_line_tracking WHERE line_id=$1 FOR UPDATE', [lineId])).rows[0];
  if (t?.awaiting_sample_id) fail('يوجد طلب عينة تجريبية قائم لهذا البند', 'CONFLICT');
  const made = await createSample(db, u, {
    sourceKind: 'TRIAL_FOR_ORDER', customerId: l.customer_id, purposes: ['TRIAL'], materialName: l.material_name, description: note ?? null,
    colors: [{ name: l.color_name, code: l.color_code, qty: Number(l.length) }], spec: { width_final: Number(l.width_cm) || undefined, gsm: Number(l.gsm) || undefined },
    originOrderId: l.oid, originOrderLineId: lineId,
  });
  await db.query(`INSERT INTO customer_order_line_tracking(line_id,company_id,order_id,awaiting_sample_id,updated_by_user_id) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT (line_id) DO UPDATE SET awaiting_sample_id=$4,updated_by_user_id=$5,updated_at=clock_timestamp()`, [lineId, u.companyId, l.oid, made.id, u.sub]);
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'TRIAL_SAMPLE_REQUESTED','customer_order',$3,$4::jsonb)`,
    [u.companyId, u.sub, l.oid, JSON.stringify({ lineId, sampleId: made.id, sampleNo: made.sampleNo })]);
  return made;
}
