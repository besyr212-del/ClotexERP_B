import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { closeFollowUp, ev, lockSample, perms, reopenStageFromDecision, returnToTech } from './sampleFlowService.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

export const WORKSPACES = ['overview', 'orders', 'murash', 'registry', 'tech', 'costing', 'execution', 'library', 'reports'] as const;
export type Workspace = (typeof WORKSPACES)[number];

/** الدخول لكل مساحة: صلاحيات مستقلة؛ المساحات العامة تتبع صلاحية العملاء الحالية. */
export function canEnter(u: JwtPayload, ws: Workspace): boolean {
  if (u.role === 'admin') return true;
  const base = u.permissions.includes('customers.view');
  switch (ws) {
    case 'tech': return perms.techApprove(u) || u.permissions.includes('samples.tech_view');
    case 'costing': return perms.costWorkspace(u);
    case 'execution': return perms.execute(u);
    default: return base || perms.techApprove(u) || perms.costWorkspace(u) || perms.execute(u);
  }
}

export interface QueueFilter { workspace: 'tech' | 'costing' | 'execution' | 'murash'; state?: string; assigneeUserId?: string; priority?: string; overdue?: boolean; customerId?: string; q?: string; dueFrom?: string; dueTo?: string; mine?: boolean; limit?: number; offset?: number }
const STAGES_OF: Record<QueueFilter['workspace'], string[]> = { tech: ['TECH_REVIEW'], costing: ['COSTING', 'PRICING'], execution: ['TRIAL', 'QC'], murash: ['CUSTOMER_FOLLOWUP'] };

export async function workspaceQueue(db: PoolClient, u: JwtPayload, f: QueueFilter) {
  if (!canEnter(u, f.workspace)) fail('لا تملك صلاحية هذه المساحة', 'FORBIDDEN');
  const p: unknown[] = [u.companyId, STAGES_OF[f.workspace]]; const w = ['t.company_id=$1', 't.stage = ANY($2::text[])'];
  const add = (sql: string, v: unknown) => { p.push(v); w.push(sql.replace('?', `$${p.length}`)); };
  if (f.state) add('t.state=?', f.state); else w.push(`t.state <> 'COMPLETED'`);
  if (f.assigneeUserId) add('t.assignee_user_id=?', f.assigneeUserId);
  if (f.mine) add('t.assignee_user_id=?', u.sub);
  if (f.priority) add('COALESCE(t.priority,s.priority)=?', f.priority);
  if (f.customerId) add('s.customer_id=?', f.customerId);
  if (f.overdue) w.push(`t.due_date < current_date AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION')`);
  if (f.dueFrom) add('t.due_date >= ?::date', f.dueFrom);
  if (f.dueTo) add('t.due_date <= ?::date', f.dueTo);
  if (f.q?.trim()) {
    p.push(`%${f.q.trim().replace(/[%_]/g, '')}%`); const n = p.length;
    w.push(`(s.sample_no ILIKE $${n} OR s.material_name ILIKE $${n} OR COALESCE(s.custom_code,'') ILIKE $${n} OR COALESCE(c.name,s.prospect_name,'') ILIKE $${n})`);
  }
  const where = w.join(' AND ');
  const rows = (await db.query(
    `SELECT t.id AS "taskId",t.stage,t.state,t.title,t.due_date::text AS "dueDate",t.assignee_user_id AS "assigneeUserId",au.full_name AS "assigneeName",t.note,t.return_reason AS "returnReason",
            COALESCE(t.priority,s.priority) AS priority,(t.due_date < current_date AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION')) AS overdue,
            s.id AS "sampleId",s.sample_no AS "sampleNo",s.material_name AS "materialName",s.custom_code AS "customCode",s.status,COALESCE(c.name,s.prospect_name) AS customer,t.created_at::text AS "createdAt"
       FROM sample_tasks t JOIN sample_requests s ON s.id=t.sample_id LEFT JOIN customers c ON c.id=s.customer_id LEFT JOIN users au ON au.id=t.assignee_user_id
      WHERE ${where} ORDER BY (CASE COALESCE(t.priority,s.priority) WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'NORMAL' THEN 2 ELSE 3 END), t.due_date NULLS LAST, t.created_at LIMIT ${Math.min(f.limit ?? 100, 500)} OFFSET ${f.offset ?? 0}`, p)).rows;
  return rows;
}

/** ملخص مؤشرات مع تفصيل حقيقي: كل مؤشر يعيد العدد وقائمة تفصيله. */
export const KPI_DEFS: Record<string, { label: string; from: string; where: string }> = {
  awaiting_tech: { label: 'بانتظار المكتب الفني', from: 'sample_tasks t', where: `t.stage='TECH_REVIEW' AND t.state IN ('PENDING_RECEIPT','NEEDS_REVISION')` },
  tech_late: { label: 'دراسات فنية متأخرة', from: 'sample_tasks t', where: `t.stage='TECH_REVIEW' AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION') AND t.due_date < current_date` },
  awaiting_pricing: { label: 'بانتظار التسعير', from: 'sample_tasks t', where: `t.stage IN ('COSTING','PRICING') AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION')` },
  awaiting_trial: { label: 'بانتظار التجربة', from: 'sample_tasks t', where: `t.stage='TRIAL' AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION')` },
  awaiting_decision: { label: 'بانتظار قرار العميل', from: 'sample_tasks t', where: `t.stage='CUSTOMER_FOLLOWUP' AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS')` },
  late_tasks: { label: 'مهام متأخرة', from: 'sample_tasks t', where: `t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION') AND t.due_date < current_date` },
};

export async function overview(db: PoolClient, u: JwtPayload) {
  if (!canEnter(u, 'overview')) fail('لا تملك صلاحية المساحة', 'FORBIDDEN');
  const kpis: Array<{ key: string; label: string; count: number }> = [];
  for (const [key, d] of Object.entries(KPI_DEFS)) {
    if (key === 'awaiting_pricing' && !perms.costWorkspace(u) && u.role !== 'admin') continue;
    const n = Number((await db.query(`SELECT COUNT(*) AS n FROM ${d.from} WHERE t.company_id=$1 AND ${d.where}`, [u.companyId])).rows[0].n);
    kpis.push({ key, label: d.label, count: n });
  }
  const unpriced = u.role === 'admin' || perms.costWorkspace(u) ? Number((await db.query(
    `SELECT COUNT(*) AS n FROM sample_requests s WHERE s.company_id=$1 AND 'COSTING' = ANY(s.required_stages) AND s.status NOT IN ('DRAFT','ARCHIVED','CONVERTED','REJECTED','COMPLETED') AND NOT EXISTS (SELECT 1 FROM sample_pricing_studies x WHERE x.sample_id=s.id AND x.state='APPROVED')`, [u.companyId])).rows[0].n) : null;
  if (unpriced !== null) kpis.push({ key: 'unapproved_prices', label: 'أسعار غير معتمدة', count: unpriced });
  const approvedNotConverted = Number((await db.query(`SELECT COUNT(*) AS n FROM sample_requests WHERE company_id=$1 AND status='APPROVED' AND converted_order_id IS NULL`, [u.companyId])).rows[0].n);
  kpis.push({ key: 'approved_not_converted', label: 'معتمدة ولم تتحول لطلبية', count: approvedNotConverted });
  return { kpis };
}

export async function kpiDrill(db: PoolClient, u: JwtPayload, key: string) {
  if (!canEnter(u, 'overview')) fail('لا تملك صلاحية المساحة', 'FORBIDDEN');
  if (key === 'unapproved_prices') {
    if (!(perms.costWorkspace(u) || u.role === 'admin')) fail('لا تملك صلاحية', 'FORBIDDEN');
    return (await db.query(`SELECT s.id AS "sampleId",s.sample_no AS "sampleNo",s.material_name AS "materialName",s.status,COALESCE(c.name,s.prospect_name) AS customer,s.created_at::text AS "createdAt"
      FROM sample_requests s LEFT JOIN customers c ON c.id=s.customer_id WHERE s.company_id=$1 AND 'COSTING'=ANY(s.required_stages) AND s.status NOT IN ('DRAFT','ARCHIVED','CONVERTED','REJECTED','COMPLETED')
      AND NOT EXISTS (SELECT 1 FROM sample_pricing_studies x WHERE x.sample_id=s.id AND x.state='APPROVED') ORDER BY s.created_at LIMIT 300`, [u.companyId])).rows;
  }
  if (key === 'approved_not_converted') {
    return (await db.query(`SELECT s.id AS "sampleId",s.sample_no AS "sampleNo",s.material_name AS "materialName",s.status,COALESCE(c.name,s.prospect_name) AS customer,s.updated_at::text AS "createdAt"
      FROM sample_requests s LEFT JOIN customers c ON c.id=s.customer_id WHERE s.company_id=$1 AND s.status='APPROVED' AND s.converted_order_id IS NULL ORDER BY s.updated_at LIMIT 300`, [u.companyId])).rows;
  }
  const d = KPI_DEFS[key]; if (!d) return fail('مؤشر غير معروف');
  return (await db.query(
    `SELECT t.id AS "taskId",t.stage,t.state,t.due_date::text AS "dueDate",au.full_name AS "assigneeName",s.id AS "sampleId",s.sample_no AS "sampleNo",s.material_name AS "materialName",COALESCE(c.name,s.prospect_name) AS customer,
            (t.due_date < current_date) AS overdue
       FROM sample_tasks t JOIN sample_requests s ON s.id=t.sample_id LEFT JOIN customers c ON c.id=s.customer_id LEFT JOIN users au ON au.id=t.assignee_user_id
      WHERE t.company_id=$1 AND ${d.where} ORDER BY t.due_date NULLS LAST, t.created_at LIMIT 300`, [u.companyId])).rows;
}

/* ───────── قرارات العميل ───────── */
export const DECISIONS = ['AWAITING_SEND', 'SENT', 'AWAITING_DECISION', 'SAMPLE_APPROVED', 'PRICE_APPROVED', 'REVISION_REQUESTED', 'SAMPLE_REJECTED', 'PRICE_REJECTED', 'NO_RESPONSE', 'ORDER_CONFIRMED', 'TRIAL_REQUESTED'] as const;
export async function recordDecision(db: PoolClient, u: JwtPayload, sampleId: string, i: { decision: (typeof DECISIONS)[number]; branchId?: string | null; note?: string | null; nextFollowUp?: string | null }) {
  const s = await lockSample(db, u, sampleId);
  if (['DRAFT', 'ARCHIVED', 'CONVERTED'].includes(s.status)) fail('العينة مسودة أو مغلقة', 'CONFLICT');
  if (['REVISION_REQUESTED', 'SAMPLE_REJECTED', 'PRICE_REJECTED', 'TRIAL_REQUESTED'].includes(i.decision) && !i.note?.trim()) fail('اذكر سبب القرار');
  // منع التكرار اللحظي (ضغط مزدوج): نفس القرار والملاحظة خلال ثوانٍ
  const dup = (await db.query(`SELECT id FROM sample_customer_decisions WHERE sample_id=$1 AND decision=$2 AND COALESCE(note,'')=COALESCE($3,'') AND COALESCE(branch_id,'00000000-0000-0000-0000-000000000000'::uuid)=COALESCE($4::uuid,'00000000-0000-0000-0000-000000000000'::uuid) AND created_at > clock_timestamp() - interval '15 seconds'`, [sampleId, i.decision, i.note ?? null, i.branchId ?? null])).rows[0];
  if (dup) return { id: dup.id as string, duplicate: true };
  const r = (await db.query(`INSERT INTO sample_customer_decisions(company_id,sample_id,branch_id,decision,note,next_follow_up,user_id) VALUES($1,$2,$3,$4,$5,$6::date,$7) RETURNING id`, [u.companyId, sampleId, i.branchId ?? null, i.decision, i.note ?? null, i.nextFollowUp ?? null, u.sub])).rows[0];
  if (i.nextFollowUp) await db.query('UPDATE sample_requests SET follow_up_date=$3::date WHERE company_id=$1 AND id=$2', [u.companyId, sampleId, i.nextFollowUp]);
  await ev(db, u, sampleId, 'CUSTOMER_DECISION', i.note ?? null, { decision: i.decision, branchId: i.branchId ?? null });
  // لا عدم رد = رفض، ولا إنشاء طلبية تلقائي
  if (i.decision === 'NO_RESPONSE' && ['QUOTED', 'AWAITING_DECISION', 'TRIAL', 'COSTING'].includes(s.status)) await db.query(`UPDATE sample_requests SET status='NO_RESPONSE',updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`, [u.companyId, sampleId]);
  if (i.decision === 'REVISION_REQUESTED') await returnToTech(db, u, sampleId, i.note!.trim(), 'CUSTOMER_FOLLOWUP');
  // أثر تشغيلي لكل قرار (ليس مجرد حركة في السجل)
  if (i.decision === 'PRICE_REJECTED') await reopenStageFromDecision(db, u, sampleId, 'COSTING', `العميل طلب تعديل السعر: ${i.note!.trim()}`);
  if (i.decision === 'TRIAL_REQUESTED') await reopenStageFromDecision(db, u, sampleId, 'TRIAL', `العميل طلب تجربة: ${i.note!.trim()}`);
  if (i.decision === 'SAMPLE_REJECTED') {
    await closeFollowUp(db, u, sampleId, `رفض العميل العينة: ${i.note!.trim()}`);
    if (!['APPROVED', 'CONVERTED', 'ARCHIVED'].includes(s.status)) await db.query(`UPDATE sample_requests SET status='REJECTED',reject_reason=$3,updated_by_user_id=$4,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`, [u.companyId, sampleId, i.note!.trim(), u.sub]);
  }
  if (i.decision === 'ORDER_CONFIRMED' && s.status === 'APPROVED') await closeFollowUp(db, u, sampleId, 'العميل أكد الشراء — العينة جاهزة للتحويل إلى طلبية');
  return { id: r.id as string, duplicate: false };
}
export async function listDecisions(db: PoolClient, u: JwtPayload, sampleId: string) {
  return (await db.query(`SELECT d.id,d.decision,d.note,d.next_follow_up::text AS "nextFollowUp",d.branch_id AS "branchId",d.created_at::text AS "createdAt",us.full_name AS "userName" FROM sample_customer_decisions d LEFT JOIN users us ON us.id=d.user_id WHERE d.company_id=$1 AND d.sample_id=$2 ORDER BY d.created_at DESC`, [u.companyId, sampleId])).rows;
}

/** «أين العينة الآن»: لكل عينة مفتوحة المرحلة الحالية، المسؤول عن المهمة المفتوحة، حامل العهدة (مستخدم/قسم)، المكان، ومنذ متى. بلا أي بيانات مالية. */
export async function whereabouts(db: PoolClient, u: JwtPayload, q: { search?: string; limit?: number } = {}) {
  if (!canEnter(u, 'overview')) fail('لا تملك صلاحية المساحة', 'FORBIDDEN');
  const lim = Math.min(Math.max(q.limit ?? 200, 1), 500);
  const p: unknown[] = [u.companyId];
  let extra = '';
  if (q.search?.trim()) { p.push(`%${q.search.trim()}%`); extra = ` AND (s.sample_no ILIKE $2 OR s.material_name ILIKE $2 OR c.name ILIKE $2 OR s.storage_location ILIKE $2)`; }
  const rows = (await db.query(
    `SELECT s.id, s.sample_no, s.material_name, s.status, c.name AS customer_name, s.storage_location, s.holder_department,
            COALESCE(hu.full_name, hu.username) AS holder_name,
            (SELECT MAX(m.created_at) FROM sample_custody_moves m WHERE m.sample_id=s.id) AS custody_at,
            s.updated_at,
            (SELECT t.stage FROM sample_tasks t WHERE t.sample_id=s.id AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD') ORDER BY t.created_at LIMIT 1) AS open_stage,
            (SELECT t.state FROM sample_tasks t WHERE t.sample_id=s.id AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD') ORDER BY t.created_at LIMIT 1) AS open_state,
            (SELECT COALESCE(au.full_name, au.username) FROM sample_tasks t LEFT JOIN users au ON au.id=t.assignee_user_id WHERE t.sample_id=s.id AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD') ORDER BY t.created_at LIMIT 1) AS assignee_name
       FROM sample_requests s
       LEFT JOIN customers c ON c.id=s.customer_id
       LEFT JOIN users hu ON hu.id=s.holder_user_id
      WHERE s.company_id=$1 AND s.status NOT IN ('DRAFT','ARCHIVED','CONVERTED','REJECTED','COMPLETED')${extra}
      ORDER BY s.updated_at DESC
      LIMIT ${lim}`, p)).rows;
  const now = Date.now();
  return rows.map((r) => {
    const since = r.custody_at ?? r.updated_at;
    return {
      sampleId: r.id, sampleNo: r.sample_no, materialName: r.material_name, status: r.status, customer: r.customer_name,
      stage: r.open_stage, taskState: r.open_state, assigneeName: r.assignee_name,
      holderName: r.holder_name, holderDepartment: r.holder_department, location: r.storage_location,
      since, daysSince: Math.max(0, Math.floor((now - new Date(since).getTime()) / 86400000)),
    };
  });
}
