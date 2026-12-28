import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { todayYmd } from '../utils/businessDate.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const today = () => todayYmd();

const ev = (db: PoolClient, u: JwtPayload, sampleId: string, type: string, note?: string | null, details: unknown = {}) =>
  db.query(`INSERT INTO sample_events(company_id,sample_id,event_type,note,details,user_id) VALUES($1,$2,$3,$4,$5::jsonb,$6)`, [u.companyId, sampleId, type, note ?? null, JSON.stringify(details), u.sub]);

async function lock(db: PoolClient, u: JwtPayload, id: string) {
  const s = (await db.query('SELECT * FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  return s;
}

/* ───────── الترميز المرن ───────── */
export async function setCustomCode(db: PoolClient, u: JwtPayload, id: string, code: string | null) {
  const s = await lock(db, u, id);
  const c = code?.trim() || null;
  if (c && !/^[\p{L}\p{N}][\p{L}\p{N}\-_./ ]{0,38}$/u.test(c)) fail('رمز غير صالح (حروف وأرقام و - _ . / فقط، حتى 39 حرفاً)');
  if (c && (await db.query('SELECT 1 FROM sample_requests WHERE company_id=$1 AND lower(custom_code)=lower($2) AND id<>$3', [u.companyId, c, id])).rows.length) fail('الرمز مستخدم لعينة أخرى', 'CONFLICT');
  await db.query('UPDATE sample_requests SET custom_code=$3,updated_by_user_id=$4,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2', [u.companyId, id, c, u.sub]);
  await ev(db, u, id, 'UPDATED', 'تغيير الرمز المخصص', { from: s.custom_code, to: c });
}

/* ───────── التفرعات ───────── */
export interface BranchInput { name: string; baseVersionId?: string | null; colors?: Array<{ name: string; code?: string; qty?: number }>; spec?: Record<string, unknown>; notes?: string | null }

export async function listBranches(db: PoolClient, u: JwtPayload, sampleId: string) {
  return (await db.query('SELECT * FROM sample_branches WHERE company_id=$1 AND sample_id=$2 ORDER BY branch_no', [u.companyId, sampleId])).rows;
}

/** تفرع = اختلاف مرجعي (لون/تركيبة/مواصفة) من نفس العينة دون إصدار جديد؛ يُرمَّز تلقائياً SMP-00001-B1. */
export async function createBranch(db: PoolClient, u: JwtPayload, sampleId: string, i: BranchInput) {
  const s = await lock(db, u, sampleId);
  if (['ARCHIVED', 'DRAFT'].includes(s.status)) fail('لا تفرعات لعينة مؤرشفة أو مسودة', 'CONFLICT');
  if (!i.name?.trim()) fail('اسم التفرع إلزامي');
  if (i.baseVersionId && !(await db.query('SELECT 1 FROM sample_versions WHERE id=$1 AND sample_id=$2', [i.baseVersionId, sampleId])).rows.length) fail('الإصدار الأساسي لا يخص هذه العينة');
  for (const c of i.colors ?? []) if (!c.name?.trim() && !c.code?.trim()) fail('لون بلا اسم أو كود');
  const no = Number((await db.query('SELECT COALESCE(MAX(branch_no),0)+1 AS n FROM sample_branches WHERE sample_id=$1', [sampleId])).rows[0].n);
  const base = s.custom_code || s.sample_no;
  const code = `${base}-B${no}`;
  const row = (await db.query(
    `INSERT INTO sample_branches(company_id,sample_id,branch_no,code,name,base_version_id,colors,spec,notes,created_by_user_id) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10) RETURNING id`,
    [u.companyId, sampleId, no, code, i.name.trim(), i.baseVersionId ?? s.approved_version_id ?? null, JSON.stringify(i.colors ?? []), JSON.stringify(i.spec ?? {}), i.notes ?? null, u.sub])).rows[0];
  await ev(db, u, sampleId, 'BRANCH_CREATED', i.name.trim(), { code });
  return { id: row.id as string, code, branchNo: no };
}

export async function setBranchStatus(db: PoolClient, u: JwtPayload, sampleId: string, branchId: string, status: 'APPROVED' | 'DROPPED' | 'ACTIVE', canApprove: boolean) {
  await lock(db, u, sampleId);
  const b = (await db.query('SELECT * FROM sample_branches WHERE id=$1 AND sample_id=$2 AND company_id=$3 FOR UPDATE', [branchId, sampleId, u.companyId])).rows[0];
  if (!b) return fail('التفرع غير موجود', 'NOT_FOUND');
  if (status === 'APPROVED' && !canApprove) fail('اعتماد التفرع يحتاج صلاحية اعتماد', 'FORBIDDEN');
  if (status === 'APPROVED' && !(b.colors as unknown[]).length && !Object.keys(b.spec as object).length) fail('لا يُعتمد تفرع فارغ', 'CONFLICT');
  await db.query('UPDATE sample_branches SET status=$2,updated_at=clock_timestamp() WHERE id=$1', [branchId, status]);
  await ev(db, u, sampleId, 'BRANCH_STATUS', b.code, { from: b.status, to: status });
}

/* ───────── المهام ───────── */
export const TASK_STAGES = ['TECH_REVIEW', 'COSTING', 'PRICING', 'TRIAL', 'QC', 'CUSTOMER_FOLLOWUP', 'OTHER'] as const;
export const TASK_STATES = ['PENDING_RECEIPT', 'IN_PROGRESS', 'COMPLETED', 'NEEDS_REVISION', 'ON_HOLD', 'NOT_REQUIRED'] as const;
const NEEDS_NOTE = ['NEEDS_REVISION', 'ON_HOLD', 'NOT_REQUIRED'];

export async function createTask(db: PoolClient, u: JwtPayload, sampleId: string, i: { stage: string; title?: string; assigneeUserId?: string | null; dueDate?: string | null; note?: string | null }) {
  const s = await lock(db, u, sampleId);
  if (['ARCHIVED', 'DRAFT'].includes(s.status)) fail('لا مهام لعينة مؤرشفة أو مسودة', 'CONFLICT');
  if (!TASK_STAGES.includes(i.stage as never)) fail('مرحلة غير صالحة');
  if (i.assigneeUserId && !(await db.query('SELECT 1 FROM users WHERE company_id=$1 AND id=$2', [u.companyId, i.assigneeUserId])).rows.length) fail('المستخدم غير موجود');
  if (i.dueDate && i.dueDate < today()) fail('موعد المهمة في الماضي');
  const open = (await db.query(`SELECT 1 FROM sample_tasks WHERE sample_id=$1 AND stage=$2 AND state IN ('PENDING_RECEIPT','IN_PROGRESS','ON_HOLD','NEEDS_REVISION')`, [sampleId, i.stage])).rows.length;
  if (open) fail('توجد مهمة مفتوحة لنفس المرحلة (استخدم إعادة التعيين لتغيير المسؤول)', 'CONFLICT');
  const row = (await db.query(
    `INSERT INTO sample_tasks(company_id,sample_id,stage,title,assignee_user_id,due_date,note,created_by_user_id) VALUES($1,$2,$3,$4,$5,$6::date,$7,$8) RETURNING id`,
    [u.companyId, sampleId, i.stage, i.title?.trim() || i.stage, i.assigneeUserId ?? null, i.dueDate ?? null, i.note ?? null, u.sub])).rows[0];
  await ev(db, u, sampleId, 'TASK_CREATED', i.title ?? i.stage, { stage: i.stage, assignee: i.assigneeUserId ?? null });
  return { id: row.id as string };
}

/** تغيير حالة مهمة. إنجاز المهمة لا ينقل العينة بين مراحلها (النقل إجراء مستقل). */
export async function setTaskState(db: PoolClient, u: JwtPayload, sampleId: string, taskId: string, state: string, note: string | undefined, canApprove: boolean) {
  if (!TASK_STATES.includes(state as never)) fail('حالة مهمة غير صالحة');
  await lock(db, u, sampleId);
  const t = (await db.query('SELECT * FROM sample_tasks WHERE id=$1 AND sample_id=$2 AND company_id=$3 FOR UPDATE', [taskId, sampleId, u.companyId])).rows[0];
  if (!t) return fail('المهمة غير موجودة', 'NOT_FOUND');
  if (t.assignee_user_id && t.assignee_user_id !== u.sub && !canApprove) fail('المهمة مسندة لغيرك', 'FORBIDDEN');
  if (t.state === state) return;
  if (NEEDS_NOTE.includes(state) && !note?.trim()) fail('السبب إلزامي لهذه الحالة');
  if (state === 'PENDING_RECEIPT') fail('لا تعود المهمة إلى «بانتظار الاستلام»', 'CONFLICT');
  if (t.state === 'COMPLETED' && state !== 'NEEDS_REVISION') fail('المهمة مكتملة؛ تُعاد بطلب تعديل فقط', 'CONFLICT');
  await db.query(
    `UPDATE sample_tasks SET state=$2,note=COALESCE($3,note),received_at=CASE WHEN $2='IN_PROGRESS' AND received_at IS NULL THEN clock_timestamp() ELSE received_at END,
       completed_at=CASE WHEN $2='COMPLETED' THEN clock_timestamp() ELSE NULL END,updated_at=clock_timestamp() WHERE id=$1`, [taskId, state, note?.trim() || null]);
  await ev(db, u, sampleId, 'TASK_STATE', note ?? null, { stage: t.stage, from: t.state, to: state });
}

export async function listTasks(db: PoolClient, u: JwtPayload, sampleId: string) {
  return (await db.query(`SELECT t.*,COALESCE(a.full_name,a.username) AS assignee_name FROM sample_tasks t LEFT JOIN users a ON a.id=t.assignee_user_id WHERE t.company_id=$1 AND t.sample_id=$2 ORDER BY t.created_at`, [u.companyId, sampleId])).rows;
}

/** صندوق «مهامي»: كل مهام المستخدم المفتوحة عبر العينات. */
export async function myTasks(db: PoolClient, u: JwtPayload, opts: { all?: boolean } = {}) {
  return (await db.query(
    `SELECT t.id,t.sample_id,t.stage,t.title,t.state,t.due_date::text,t.note,s.sample_no,s.material_name,COALESCE(c.name,s.prospect_name) AS party_name,
            (t.due_date IS NOT NULL AND t.due_date < current_date AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS')) AS overdue
       FROM sample_tasks t JOIN sample_requests s ON s.id=t.sample_id LEFT JOIN customers c ON c.id=s.customer_id
      WHERE t.company_id=$1 AND t.assignee_user_id=$2 AND ($3 OR t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD'))
      ORDER BY (t.state='PENDING_RECEIPT') DESC,t.due_date NULLS LAST,t.created_at`, [u.companyId, u.sub, !!opts.all])).rows;
}

/* ───────── التقارير ───────── */
export async function sampleReport(db: PoolClient, u: JwtPayload) {
  const q = async (sql: string) => (await db.query(sql, [u.companyId])).rows;
  const byStatus = await q(`SELECT status,count(*)::int AS n FROM sample_requests WHERE company_id=$1 GROUP BY status ORDER BY n DESC`);
  const kpi = (await q(`SELECT count(*) FILTER (WHERE status NOT IN ('CONVERTED','ARCHIVED','REJECTED','DRAFT'))::int AS open_count,
      count(*) FILTER (WHERE follow_up_date < current_date AND status NOT IN ('CONVERTED','ARCHIVED','REJECTED','APPROVED'))::int AS overdue_followup,
      count(*) FILTER (WHERE status IN ('APPROVED','CONVERTED'))::int AS approved_count,
      count(*) FILTER (WHERE status='CONVERTED')::int AS converted_count,
      count(*) FILTER (WHERE status='REJECTED')::int AS rejected_count,
      count(*) FILTER (WHERE status IN ('APPROVED') AND NOT EXISTS (SELECT 1 FROM customer_order_line_tracking t WHERE t.sample_id=sample_requests.id))::int AS approved_not_converted,
      count(*)::int AS total FROM sample_requests WHERE company_id=$1`))[0];
  const avgDays = (await q(`SELECT ROUND(AVG(EXTRACT(EPOCH FROM (e.created_at - s.created_at))/86400)::numeric,1)::float AS d FROM sample_requests s
      JOIN LATERAL (SELECT min(created_at) AS created_at FROM sample_events WHERE sample_id=s.id AND event_type='DECISION' AND to_status='APPROVED') e ON e.created_at IS NOT NULL WHERE s.company_id=$1`))[0]?.d ?? null;
  const tasks = await q(`SELECT state,count(*)::int AS n FROM sample_tasks WHERE company_id=$1 GROUP BY state`);
  const overdueTasks = Number((await q(`SELECT count(*)::int AS n FROM sample_tasks WHERE company_id=$1 AND due_date < current_date AND state IN ('PENDING_RECEIPT','IN_PROGRESS')`))[0].n);
  return { byStatus, kpi: { ...kpi, avgDaysToApproval: avgDays, conversionRate: kpi.approved_count ? Math.round((kpi.converted_count / kpi.approved_count) * 100) : 0 }, tasks, overdueTasks };
}
