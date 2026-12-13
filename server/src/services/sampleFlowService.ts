import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { effectivePermissionsForUser } from './userPermissionService.js';

/**
 * انتقال العمل بين الأقسام: إنهاء المهمة وإنشاء التالية وتحديث حالة العينة والإشعار — بإجراء واحد وفي معاملة واحدة.
 * المسار يُشتق من أغراض العينة (required_stages) ولا يُفرض تسلسل ثابت: دراسة فنية فقط تنتهي بلا تسعير ولا تجربة.
 * الترتيب المعتمد عند اجتماع التجربة والتسعير: الفني ← التنفيذ (التجربة) ← التكلفة والتسعير ← متابعة العميل.
 */
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

export const OPEN_TASK_STATES = ['PENDING_RECEIPT', 'IN_PROGRESS', 'NEEDS_REVISION', 'ON_HOLD'] as const;
export const STAGE_STATUS: Record<string, string> = { TECH_REVIEW: 'TECH_REVIEW', TRIAL: 'TRIAL', COSTING: 'COSTING' };
export const STAGE_LABEL: Record<string, string> = {
  TECH_REVIEW: 'الدراسة الفنية', COSTING: 'التكلفة والتسعير', PRICING: 'التسعير', TRIAL: 'التجربة والتنفيذ', QC: 'الفحص', CUSTOMER_FOLLOWUP: 'متابعة العميل', OTHER: 'أخرى',
};
const STAGE_DEPT: Record<string, string> = { TECH_REVIEW: 'TECH_OFFICE', COSTING: 'GENERAL_MANAGER', TRIAL: 'EXECUTION', CUSTOMER_FOLLOWUP: 'MURASH' };

const has = (u: JwtPayload, code: string) => u.role === 'admin' || u.permissions.includes(code);
export const perms = {
  techApprove: (u: JwtPayload) => has(u, 'samples.tech_approve'),
  execute: (u: JwtPayload) => has(u, 'samples.execute'),
  costEdit: (u: JwtPayload) => has(u, 'samples.cost_edit'),
  costApprove: (u: JwtPayload) => has(u, 'samples.cost_approve'),
  costView: (u: JwtPayload) => has(u, 'samples.cost'),
  priceView: (u: JwtPayload) => has(u, 'orders.price'),
  history: (u: JwtPayload) => has(u, 'samples.history'),
  margin: (u: JwtPayload) => has(u, 'samples.margin'),
  /** مساحة التكلفة والتسعير تُفتح لمن له أي صلاحية تكلفة */
  costWorkspace: (u: JwtPayload) => ['samples.cost', 'samples.cost_edit', 'samples.cost_approve'].some((c) => has(u, c)),
};

export const ev = (db: PoolClient, u: JwtPayload, sampleId: string, type: string, note?: string | null, details: unknown = {}, from?: string, to?: string) =>
  db.query(`INSERT INTO sample_events(company_id,sample_id,event_type,from_status,to_status,note,details,user_id) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
    [u.companyId, sampleId, type, from ?? null, to ?? null, note ?? null, JSON.stringify(details), u.sub]);

/* ───────── الإشعارات (صندوق الإشعارات الموحد app_notification_*) ───────── */
export async function usersWithAnyPermission(db: PoolClient, companyId: string, codes: string[]): Promise<string[]> {
  const users = (await db.query<{ id: string; role: string; perm_mode: string | null }>('SELECT id, role, perm_mode FROM users WHERE company_id=$1 AND is_active=true', [companyId])).rows;
  const out: string[] = [];
  for (const x of users) {
    if (x.role === 'admin') { out.push(x.id); continue; }
    const eff = await effectivePermissionsForUser(db as never, x);
    if (codes.some((c) => eff.permissions.includes(c))) out.push(x.id);
  }
  return out;
}

export interface SampleNotice { source?: 'sample' | 'direct_mfg'; key: string; sampleId: string; kind: string; title: string; detail?: string; href: string; userIds: string[]; taskId?: string | null }
/** إشعار واحد لكل (مفتاح) مهما تكرر الطلب؛ المستلمون يُضافون دون تكرار. */
export async function notifySample(db: PoolClient, companyId: string, n: SampleNotice) {
  const ids = [...new Set(n.userIds)].filter(Boolean);
  if (!ids.length) return;
  const row = (await db.query(
    `INSERT INTO app_notification_events(company_id,source,entity_id,event_kind,dedupe_key,payload) VALUES($1,$6,$2,$3,$4,$5::jsonb)
     ON CONFLICT(company_id,dedupe_key) DO UPDATE SET dedupe_key=EXCLUDED.dedupe_key RETURNING id`,
    [companyId, n.sampleId, n.kind, n.key, JSON.stringify({ title: n.title, detail: n.detail ?? '', href: n.href, taskId: n.taskId ?? null }), n.source ?? 'sample'])).rows[0];
  for (const uid of ids) await db.query(
    `INSERT INTO app_notification_recipients(company_id,notification_id,user_id) VALUES($1,$2,$3) ON CONFLICT(company_id,notification_id,user_id) DO NOTHING`, [companyId, row.id, uid]);
}
/** إنجاز المهمة يُنهي إشعاراتها (القراءة وحدها لا تُنجز المهمة). */
const resolveTaskNotices = (db: PoolClient, companyId: string, taskId: string) =>
  db.query(`UPDATE app_notification_events SET resolved_at=clock_timestamp() WHERE company_id=$1 AND source='sample' AND resolved_at IS NULL AND payload->>'taskId'=$2`, [companyId, taskId]);

export async function listSampleInbox(db: PoolClient, u: JwtPayload, unreadOnly = false) {
  const base = `FROM app_notification_events n JOIN app_notification_recipients r ON r.company_id=n.company_id AND r.notification_id=n.id
    WHERE r.company_id=$1 AND r.user_id=$2 AND r.revoked_at IS NULL AND n.resolved_at IS NULL AND n.source IN ('sample','direct_mfg','order_request')`;
  const c = (await db.query<{ unread: number; total: number }>(`SELECT COUNT(*) FILTER(WHERE r.read_at IS NULL)::int AS unread, COUNT(*)::int AS total ${base}`, [u.companyId, u.sub])).rows[0];
  const rows = (await db.query(`SELECT n.id,n.entity_id AS "sampleId",n.event_kind AS kind,n.payload,n.created_at::text AS "createdAt",r.read_at::text AS "readAt" ${base} AND ($3::boolean=false OR r.read_at IS NULL) ORDER BY n.created_at DESC LIMIT 50`, [u.companyId, u.sub, unreadOnly])).rows;
  return { items: rows, unread: c.unread, total: c.total };
}
export async function markSampleNoticeRead(db: PoolClient, u: JwtPayload, id: string, read: boolean) {
  const r = await db.query(`UPDATE app_notification_recipients SET read_at=CASE WHEN $4::boolean THEN COALESCE(read_at,clock_timestamp()) ELSE NULL END WHERE company_id=$1 AND user_id=$2 AND notification_id=$3 AND revoked_at IS NULL RETURNING notification_id`, [u.companyId, u.sub, id, read]);
  return r.rows.length > 0;
}

/** إشعارات زمنية (تأخر مهمة، حلول موعد متابعة): تُنشأ مرة واحدة لكل حدث عبر مفتاح فريد، وتُستدعى عند فتح الصندوق. */
export async function scanSampleNotices(db: PoolClient, u: JwtPayload) {
  const late = (await db.query(
    `SELECT t.id,t.title,t.stage,t.due_date::text AS due,t.assignee_user_id,t.sample_id,s.sample_no FROM sample_tasks t JOIN sample_requests s ON s.id=t.sample_id
      WHERE t.company_id=$1 AND t.due_date < current_date AND t.state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION') LIMIT 200`, [u.companyId])).rows;
  for (const t of late) {
    const to = t.assignee_user_id ? [t.assignee_user_id as string] : await stageRecipients(db, u.companyId, t.stage);
    await notifySample(db, u.companyId, { key: `sample:task_late:${t.id}:${t.due}`, sampleId: t.sample_id, taskId: t.id, kind: 'TASK_LATE', title: `تأخر مهمة — ${t.sample_no}`, detail: `${STAGE_LABEL[t.stage] ?? t.stage} · الموعد ${t.due}`, href: `/samples?id=${t.sample_id}`, userIds: to });
  }
  const due = (await db.query(
    `SELECT s.id,s.sample_no,s.follow_up_date::text AS due,s.follow_up_user_id,s.created_by_user_id FROM sample_requests s
      WHERE s.company_id=$1 AND s.follow_up_date <= current_date AND s.status NOT IN ('CONVERTED','ARCHIVED','REJECTED','COMPLETED','DRAFT') LIMIT 200`, [u.companyId])).rows;
  for (const s of due) await notifySample(db, u.companyId, { key: `sample:followup_due:${s.id}:${s.due}`, sampleId: s.id, kind: 'FOLLOWUP_DUE', title: `حان موعد متابعة العميل — ${s.sample_no}`, detail: `الموعد ${s.due}`, href: `/samples?id=${s.id}`, userIds: [s.follow_up_user_id ?? s.created_by_user_id] });
}

async function stageRecipients(db: PoolClient, companyId: string, stage: string): Promise<string[]> {
  if (stage === 'COSTING' || stage === 'PRICING') return usersWithAnyPermission(db, companyId, ['samples.cost_edit', 'samples.cost_approve']);
  if (stage === 'TECH_REVIEW') return usersWithAnyPermission(db, companyId, ['samples.tech_approve']);
  if (stage === 'TRIAL') return usersWithAnyPermission(db, companyId, ['samples.execute']);
  return [];
}

/* ───────── المهام ───────── */
export async function lockSample(db: PoolClient, u: JwtPayload, id: string) {
  const s = (await db.query('SELECT * FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  return s;
}

export interface EnsureTask { stage: string; title?: string; assigneeUserId?: string | null; dueDate?: string | null; note?: string | null; branchId?: string | null; versionId?: string | null; sourceTaskId?: string | null; priority?: string }
/** مهمة مفتوحة واحدة لكل (عينة، مرحلة، تفرع): إن وُجدت مفتوحة تُعاد (وتُفعَّل إن كانت معلّقة) ولا تتكرر. */
export async function ensureTask(db: PoolClient, u: JwtPayload, sample: { id: string; sample_no: string; priority?: string }, t: EnsureTask) {
  const open = (await db.query(
    `SELECT id,state FROM sample_tasks WHERE sample_id=$1 AND stage=$2 AND COALESCE(branch_id,'00000000-0000-0000-0000-000000000000'::uuid)=COALESCE($3::uuid,'00000000-0000-0000-0000-000000000000'::uuid)
        AND state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD') FOR UPDATE`, [sample.id, t.stage, t.branchId ?? null])).rows[0];
  if (open) {
    if (open.state === 'ON_HOLD') await db.query(`UPDATE sample_tasks SET state='PENDING_RECEIPT',note=COALESCE($2,note),updated_at=clock_timestamp() WHERE id=$1`, [open.id, t.note ?? null]);
    return { id: open.id as string, created: false };
  }
  const row = (await db.query(
    `INSERT INTO sample_tasks(company_id,sample_id,stage,title,assignee_user_id,due_date,note,branch_id,version_id,priority,department,source_task_id,created_by_user_id)
     VALUES($1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING id`,
    [u.companyId, sample.id, t.stage, t.title?.trim() || STAGE_LABEL[t.stage] || t.stage, t.assigneeUserId ?? null, t.dueDate ?? null, t.note ?? null, t.branchId ?? null, t.versionId ?? null,
      t.priority ?? sample.priority ?? 'NORMAL', STAGE_DEPT[t.stage] ?? null, t.sourceTaskId ?? null, u.sub])).rows[0];
  if (!row) { const ex = (await db.query(`SELECT id FROM sample_tasks WHERE sample_id=$1 AND stage=$2 AND state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD') LIMIT 1`, [sample.id, t.stage])).rows[0]; return { id: ex.id as string, created: false }; }
  await ev(db, u, sample.id, 'TASK_CREATED', t.title ?? STAGE_LABEL[t.stage], { stage: t.stage, assignee: t.assigneeUserId ?? null, auto: true });
  return { id: row.id as string, created: true };
}

async function setStatus(db: PoolClient, u: JwtPayload, s: { id: string; status: string }, status: string, note?: string) {
  if (s.status === status) return;
  await db.query(`UPDATE sample_requests SET status=$3,updated_by_user_id=$4,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`, [u.companyId, s.id, status, u.sub]);
  await ev(db, u, s.id, 'STATUS', note ?? 'انتقال تلقائي بإنهاء المهمة', {}, s.status, status);
  s.status = status;
}

async function openStageTask(db: PoolClient, u: JwtPayload, s: any, stage: string, extra: Partial<EnsureTask> = {}) {
  const t = await ensureTask(db, u, s, { stage, ...extra });
  if (STAGE_STATUS[stage] && !['APPROVED', 'CONVERTED', 'ARCHIVED'].includes(s.status)) await setStatus(db, u, s, STAGE_STATUS[stage]);
  const recipients = t.created || extra.note ? await stageRecipients(db, u.companyId, stage) : [];
  const kind = stage === 'COSTING' ? 'SAMPLE_FOR_PRICING' : stage === 'TECH_REVIEW' ? 'TECH_STUDY_ARRIVED' : stage === 'TRIAL' ? 'TRIAL_REQUESTED' : 'TASK_ASSIGNED';
  const title = stage === 'COSTING' ? `عينة للتسعير — ${s.sample_no}` : stage === 'TECH_REVIEW' ? `دراسة فنية جديدة — ${s.sample_no}` : stage === 'TRIAL' ? `طلب تجربة جديدة — ${s.sample_no}` : `مهمة جديدة — ${s.sample_no}`;
  await notifySample(db, u.companyId, { key: `sample:${kind}:${t.id}${extra.note ? ':' + Buffer.from(extra.note).toString('hex').slice(0, 24) : ''}`, sampleId: s.id, taskId: t.id, kind, title, detail: extra.note ?? s.material_name ?? '', href: `/samples/work/${stage === 'COSTING' ? 'costing' : stage === 'TRIAL' ? 'execution' : 'tech'}?open=${s.id}`, userIds: [...recipients, ...(extra.assigneeUserId ? [extra.assigneeUserId] : [])] });
  return t;
}


export const DEFAULT_STAGE_ORDER = ['TECH_REVIEW', 'TRIAL', 'COSTING'];
/** ترتيب المراحل ليس إجبارياً: الافتراضي فني ← تجربة ← تسعير، ويمكن تغييره لكل عينة (مثلاً تسعير قبل التجربة). */
export function orderedStages(s: { stage_order?: string[] | null; required_stages?: string[] }): string[] {
  const req: string[] = s.required_stages ?? [];
  const base = (s.stage_order?.length ? s.stage_order : DEFAULT_STAGE_ORDER).filter((x) => req.includes(x));
  return [...base, ...DEFAULT_STAGE_ORDER.filter((x) => req.includes(x) && !base.includes(x))];
}
export const costingApproved = async (db: PoolClient, sampleId: string) => !!(await db.query(`SELECT 1 FROM sample_pricing_studies WHERE sample_id=$1 AND state='APPROVED' LIMIT 1`, [sampleId])).rows.length;
export function nextPendingStage(s: any, exclude: string | null, priced: boolean): string | null {
  const done: string[] = s.done_stages ?? []; const skipped: string[] = s.skipped_stages ?? [];
  return orderedStages(s).find((st) => st !== exclude && !done.includes(st) && !skipped.includes(st) && !(st === 'COSTING' && priced)) ?? null;
}

export async function setStageOrder(db: PoolClient, u: JwtPayload, sampleId: string, order: string[]) {
  const s = await lockSample(db, u, sampleId);
  if (['CONVERTED', 'ARCHIVED', 'COMPLETED'].includes(s.status)) fail('العينة مغلقة', 'CONFLICT');
  const req: string[] = s.required_stages ?? [];
  if (new Set(order).size !== order.length || order.some((x) => !req.includes(x)) || req.some((x) => !order.includes(x))) fail('ترتيب المراحل يجب أن يضم المراحل المطلوبة للعينة فقط وبدون تكرار');
  await db.query('UPDATE sample_requests SET stage_order=$3 WHERE company_id=$1 AND id=$2', [u.companyId, sampleId, order]);
  await ev(db, u, sampleId, 'STAGE_ORDER_SET', null, { from: orderedStages(s), to: order });
  return { order };
}

/** عند تسجيل العينة: أول مهمة حسب الغرض. لا تبقى عينة مسجلة بلا إجراء تالٍ. */
export async function bootstrapTasks(db: PoolClient, u: JwtPayload, sampleId: string) {
  const s = await lockSample(db, u, sampleId);
  const req: string[] = s.required_stages ?? [];
  const latest = (await db.query('SELECT id FROM sample_versions WHERE sample_id=$1 ORDER BY version_no DESC LIMIT 1', [sampleId])).rows[0];
  const first = nextPendingStage(s, null, (await costingApproved(db, s.id)));
  if (!first) return { created: null };
  const t = await openStageTask(db, u, s, first, { versionId: latest?.id ?? null, dueDate: s.expected_date ? new Date(s.expected_date).toISOString().slice(0, 10) : null });
  return { created: first, taskId: t.id };
}

/* ───────── اكتمال الدراسة الفنية بحسب غرض العينة ───────── */
const hasVal = (x: unknown) => x !== null && x !== undefined && String(x).trim() !== '' && !(Array.isArray(x) && !x.length);
export function techMissing(purposes: string[], spec: Record<string, unknown>, ctx: { materialName?: string | null; description?: string | null }): string[] {
  const m: string[] = [];
  if (!ctx.materialName?.trim() && !ctx.description?.trim()) m.push('اسم الخامة أو وصفها');
  const any = (...keys: string[]) => keys.some((k) => hasVal(spec[k]));
  const need = (label: string, ...keys: string[]) => { if (!any(...keys)) m.push(label); };
  const core = purposes.some((p) => ['NEW_DEVELOPMENT', 'TRIAL', 'COSTING', 'QUOTE'].includes(p));
  if (!any('weave', 'fabric_type', 'composition', 'warp', 'weft', 'warp_yarn', 'weft_yarn', 'pattern')) m.push('مواصفة فنية واحدة على الأقل (نوع الخامة/الحياكة أو التركيبة أو خيوط السدى/اللحمة)');
  if (purposes.includes('FEASIBILITY')) need('العرض أو الوزن (للجدوى)', 'width_final', 'width_raw', 'gsm', 'gsm_raw', 'weight_final_m');
  if (core) {
    need('نوع الخامة أو الحياكة', 'weave', 'fabric_type');
    need('التركيبة', 'composition');
    need('عرض القماش (النهائي أو الخام)', 'width_final', 'width_raw');
    need('الوزن / GSM', 'gsm', 'gsm_raw', 'weight_final_m', 'weight_raw_m');
  }
  if (purposes.some((p) => ['NEW_DEVELOPMENT', 'TRIAL'].includes(p))) need('خيوط السدى أو اللحمة', 'warp', 'weft', 'warp_yarn', 'weft_yarn');
  return m;
}

/* ───────── إنهاء المهمة والإرسال للقسم التالي (إجراء واحد ذري) ───────── */
export const TRIAL_RESULTS = ['SUCCESS', 'NEEDS_CHANGES', 'FAILED'] as const;
const QA_OF = { SUCCESS: 'PASS', NEEDS_CHANGES: 'CONDITIONAL', FAILED: 'FAIL' } as const;
export interface CompleteInput { note?: string | null; result?: (typeof TRIAL_RESULTS)[number]; startedAt?: string | null; actualDate?: string | null; actualQty?: number | null; actualUnit?: string | null; actualSpecNote?: string | null }
export async function completeTask(db: PoolClient, u: JwtPayload, sampleId: string, taskId: string, input: CompleteInput = {}) {
  const s = await lockSample(db, u, sampleId);
  const t = (await db.query('SELECT * FROM sample_tasks WHERE id=$1 AND sample_id=$2 AND company_id=$3 FOR UPDATE', [taskId, sampleId, u.companyId])).rows[0];
  if (!t) return fail('المهمة غير موجودة', 'NOT_FOUND');
  // إعادة الإرسال/الضغط المتكرر: لا مهام ولا إشعارات إضافية
  if (t.state === 'COMPLETED') return { duplicate: true, stage: t.stage, next: [], sampleStatus: s.status };
  if (s.status === 'DRAFT') fail('العينة مسودة؛ سجّلها أولاً', 'CONFLICT');
  if (['CONVERTED', 'ARCHIVED'].includes(s.status)) fail('العينة مغلقة', 'CONFLICT');
  if (t.stage === 'COSTING' || t.stage === 'PRICING') fail('تُنهى مهمة التكلفة والتسعير باعتماد التكلفة وسعر البيع من شاشة «التكلفة والتسعير»', 'CONFLICT');
  const isOwner = t.assignee_user_id === u.sub;
  const allowed = isOwner || (t.stage === 'TECH_REVIEW' && perms.techApprove(u)) || (t.stage === 'TRIAL' && perms.execute(u)) || (!['TECH_REVIEW', 'TRIAL'].includes(t.stage) && has(u, 'samples.tech_approve'));
  if (!allowed) fail('لا تملك صلاحية إنهاء هذه المهمة', 'FORBIDDEN');
  const ver = (await db.query('SELECT * FROM sample_versions WHERE sample_id=$1 ORDER BY version_no DESC LIMIT 1', [sampleId])).rows[0];
  if (t.stage === 'TECH_REVIEW') {
    const missing = techMissing(s.purposes ?? [], (ver?.spec ?? {}) as Record<string, unknown>, { materialName: s.material_name, description: s.description });
    if (missing.length) fail(`الدراسة الفنية ناقصة بحسب غرض العينة: ${missing.join('، ')}`, 'CONFLICT');
  }
  if (t.stage === 'TRIAL') {
    const trialResult = input.result; if (!trialResult) return fail('سجّل نتيجة التجربة (ناجحة / تحتاج تعديلاً / غير ناجحة) قبل الإنهاء', 'CONFLICT');
    if (trialResult !== 'SUCCESS' && !input.note?.trim()) fail('اكتب ملاحظات التنفيذ لسبب التعديل أو الفشل', 'CONFLICT');
    if (ver) {
      await db.query(`UPDATE sample_versions SET qa_result=$2,qa_notes=$3,executed_at=COALESCE($4::date,executed_at,current_date),
          spec=jsonb_set(COALESCE(spec,'{}'::jsonb),'{trial}',$5::jsonb,true),updated_at=clock_timestamp() WHERE id=$1`,
        [ver.id, QA_OF[trialResult], input.note ?? null, input.actualDate ?? null, JSON.stringify({ result: input.result, startedAt: input.startedAt ?? null, actualDate: input.actualDate ?? null, actualQty: input.actualQty ?? null, actualUnit: input.actualUnit ?? null, actualSpecNote: input.actualSpecNote ?? null })]);
    }
  }
  await db.query(`UPDATE sample_tasks SET state='COMPLETED',completed_at=clock_timestamp(),completed_by_user_id=$2,completion_note=$3,received_at=COALESCE(received_at,clock_timestamp()),updated_at=clock_timestamp() WHERE id=$1`, [taskId, u.sub, input.note?.trim() || null]);
  await resolveTaskNotices(db, u.companyId, taskId);
  const done = new Set<string>(s.done_stages ?? []);
  if (['TECH_REVIEW', 'TRIAL', 'QC'].includes(t.stage)) done.add(t.stage);
  await db.query('UPDATE sample_requests SET done_stages=$3 WHERE company_id=$1 AND id=$2', [u.companyId, sampleId, [...done]]);
  s.done_stages = [...done];
  await ev(db, u, sampleId, 'TASK_COMPLETED', input.note ?? null, { stage: t.stage });
  // تجربة تحتاج تعديلاً: تعود إلى المكتب الفني (ولا تُحتسب التجربة منجزة)، ولا تنتقل لمرحلة تالية
  if (t.stage === 'TRIAL' && input.result === 'NEEDS_CHANGES') {
    const r = await returnToTech(db, u, sampleId, input.note ?? 'التجربة تحتاج تعديلاً', 'TRIAL');
    const redone = (s.done_stages ?? []).filter((x: string) => x !== 'TRIAL');
    await db.query('UPDATE sample_requests SET done_stages=$3 WHERE company_id=$1 AND id=$2', [u.companyId, sampleId, redone]);
    return { ...(r as object), returnedToTech: true, sampleStatus: s.status };
  }
  return advance(db, u, s, t.stage, { branchId: t.branch_id, versionId: ver?.id });
}

/** القسم التالي بحسب الأغراض المطلوبة وما أُنجز. */
export async function advance(db: PoolClient, u: JwtPayload, s: any, fromStage: string, ctx: { branchId?: string | null; versionId?: string | null } = {}) {
  const req: string[] = s.required_stages ?? [];
  const next: Array<{ stage: string; taskId: string }> = [];
  const nextStage = nextPendingStage(s, fromStage, await costingApproved(db, s.id));
  if (nextStage) {
    const t = await openStageTask(db, u, s, nextStage, { versionId: ctx.versionId ?? null, branchId: ctx.branchId ?? null });
    next.push({ stage: nextStage, taskId: t.id });
    return { duplicate: false, stage: fromStage, next, sampleStatus: s.status };
  }
  // انتهت الأقسام المطلوبة
  const customerFacing = req.includes('COSTING') || req.includes('TRIAL') || (s.purposes ?? []).includes('QUOTE');
  if (!customerFacing) {
    await setStatus(db, u, s, 'COMPLETED', 'اكتملت الدراسة الفنية — لا يتطلب غرض العينة تسعيراً أو تجربة');
    await notifySample(db, u.companyId, { key: `sample:tech_done:${s.id}:${Date.now() - (Date.now() % 1000)}`, sampleId: s.id, kind: 'TECH_STUDY_DONE', title: `اكتملت الدراسة الفنية — ${s.sample_no}`, detail: s.material_name ?? '', href: `/samples?id=${s.id}`, userIds: [s.follow_up_user_id ?? s.created_by_user_id] });
    return { duplicate: false, stage: fromStage, next, sampleStatus: s.status };
  }
  await setStatus(db, u, s, fromStage === 'COSTING' ? 'QUOTED' : 'AWAITING_DECISION');
  const follow = s.follow_up_user_id ?? s.sales_user_id ?? s.created_by_user_id;
  const t = await ensureTask(db, u, s, { stage: 'CUSTOMER_FOLLOWUP', assigneeUserId: follow, versionId: ctx.versionId ?? null, branchId: ctx.branchId ?? null, title: fromStage === 'COSTING' ? 'إرسال السعر المعتمد ومتابعة قرار العميل' : 'متابعة قرار العميل' });
  next.push({ stage: 'CUSTOMER_FOLLOWUP', taskId: t.id });
  await notifySample(db, u.companyId, { key: `sample:followup_task:${t.id}`, sampleId: s.id, taskId: t.id, kind: fromStage === 'COSTING' ? 'PRICE_APPROVED' : 'DECISION_NEEDED', title: fromStage === 'COSTING' ? `اعتُمد سعر البيع — ${s.sample_no}` : `قرار مطلوب من العميل — ${s.sample_no}`, detail: s.material_name ?? '', href: `/samples/work/murash?id=${s.id}`, userIds: [follow], });
  return { duplicate: false, stage: fromStage, next, sampleStatus: s.status };
}

/** إرجاع للتعديل: إلى المكتب الفني (من التكلفة/التنفيذ) بسبب إلزامي؛ لا تعديل صامت للمواصفات المعتمدة. */
export async function returnToTech(db: PoolClient, u: JwtPayload, sampleId: string, reason: string, fromStage: 'COSTING' | 'TRIAL' | 'CUSTOMER_FOLLOWUP') {
  if (!reason?.trim()) fail('سبب الإرجاع إلزامي');
  const s = await lockSample(db, u, sampleId);
  if (['CONVERTED', 'ARCHIVED', 'DRAFT'].includes(s.status)) fail('العينة مغلقة أو مسودة', 'CONFLICT');
  const cur = (await db.query(`SELECT id FROM sample_tasks WHERE sample_id=$1 AND stage=$2 AND state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION') FOR UPDATE`, [sampleId, fromStage])).rows[0];
  if (cur) { await db.query(`UPDATE sample_tasks SET state='ON_HOLD',note=$2,return_reason=$2,updated_at=clock_timestamp() WHERE id=$1`, [cur.id, `أُعيدت للمكتب الفني: ${reason.trim()}`]); await resolveTaskNotices(db, u.companyId, cur.id); }
  // لا مهمة فنية سابقة مكتملة تُفتح من جديد بل تُنشأ مهمة تعديل جديدة بنفس القاعدة (واحدة مفتوحة)
  const done = (s.done_stages ?? []).filter((x: string) => x !== 'TECH_REVIEW');
  await db.query('UPDATE sample_requests SET done_stages=$3 WHERE company_id=$1 AND id=$2', [u.companyId, sampleId, done]); s.done_stages = done;
  const latest = (await db.query('SELECT id FROM sample_versions WHERE sample_id=$1 ORDER BY version_no DESC LIMIT 1', [sampleId])).rows[0];
  const t = await openStageTask(db, u, s, 'TECH_REVIEW', { note: reason.trim(), versionId: latest?.id ?? null, sourceTaskId: cur?.id ?? null });
  await db.query(`UPDATE sample_tasks SET state='NEEDS_REVISION',return_reason=$2,updated_at=clock_timestamp() WHERE id=$1 AND state='PENDING_RECEIPT'`, [t.id, reason.trim()]);
  await ev(db, u, sampleId, 'RETURNED_TO_TECH', reason.trim(), { from: fromStage });
  return { taskId: t.id };
}

/** إعادة تعيين مهمة بسبب مسجل (صلاحية الاعتماد). */
export async function reassignTask(db: PoolClient, u: JwtPayload, sampleId: string, taskId: string, toUserId: string | null, reason: string) {
  if (!reason?.trim()) fail('سبب إعادة التعيين إلزامي');
  if (!(u.role === 'admin' || perms.techApprove(u) || perms.costApprove(u))) fail('لا تملك صلاحية إعادة التعيين', 'FORBIDDEN');
  const s = await lockSample(db, u, sampleId);
  const t = (await db.query('SELECT * FROM sample_tasks WHERE id=$1 AND sample_id=$2 AND company_id=$3 FOR UPDATE', [taskId, sampleId, u.companyId])).rows[0];
  if (!t) return fail('المهمة غير موجودة', 'NOT_FOUND');
  if (t.state === 'COMPLETED') fail('المهمة مكتملة', 'CONFLICT');
  if (toUserId && !(await db.query('SELECT 1 FROM users WHERE company_id=$1 AND id=$2 AND is_active', [u.companyId, toUserId])).rows.length) fail('المستخدم غير موجود');
  await db.query('UPDATE sample_tasks SET assignee_user_id=$2,updated_at=clock_timestamp() WHERE id=$1', [taskId, toUserId]);
  await ev(db, u, sampleId, 'TASK_REASSIGNED', reason.trim(), { stage: t.stage, from: t.assignee_user_id, to: toUserId });
  if (toUserId) await notifySample(db, u.companyId, { key: `sample:assigned:${taskId}:${toUserId}`, sampleId, taskId, kind: 'TASK_ASSIGNED', title: `أُسندت إليك مهمة — ${s.sample_no}`, detail: STAGE_LABEL[t.stage] ?? t.stage, href: `/samples?id=${sampleId}`, userIds: [toUserId] });
}

/**
 * أثر قرار العميل التشغيلي: إعادة فتح مرحلة (تسعير/تجربة) بمهمة واحدة وإيقاف متابعة المرش مؤقتاً حتى تعود النتيجة.
 * لا إنشاء أوامر إنتاج أو حركات مخزنية أو مالية.
 */
export async function reopenStageFromDecision(db: PoolClient, u: JwtPayload, sampleId: string, stage: 'COSTING' | 'TRIAL', reason: string) {
  const s = await lockSample(db, u, sampleId);
  const done = (s.done_stages ?? []).filter((x: string) => x !== stage);
  await db.query('UPDATE sample_requests SET done_stages=$3 WHERE company_id=$1 AND id=$2', [u.companyId, sampleId, done]); s.done_stages = done;
  const latest = (await db.query('SELECT id FROM sample_versions WHERE sample_id=$1 ORDER BY version_no DESC LIMIT 1', [sampleId])).rows[0];
  const t = await openStageTask(db, u, s, stage, { note: reason.trim(), versionId: latest?.id ?? null });
  await db.query(`UPDATE sample_tasks SET state='ON_HOLD',note=$2,updated_at=clock_timestamp() WHERE sample_id=$1 AND stage='CUSTOMER_FOLLOWUP' AND state IN ('PENDING_RECEIPT','IN_PROGRESS')`, [sampleId, `بانتظار ${stage === 'COSTING' ? 'إعادة التسعير' : 'التجربة'}: ${reason.trim()}`]);
  await ev(db, u, sampleId, 'DECISION_REOPENED_STAGE', reason.trim(), { stage, taskId: t.id });
  return t;
}

/** إنهاء متابعة المرش (رفض نهائي أو تأكيد شراء): تُغلق مهمة المتابعة المفتوحة فلا تبقى عينة بلا إجراء. */
export async function closeFollowUp(db: PoolClient, u: JwtPayload, sampleId: string, note: string) {
  const r = await db.query(`UPDATE sample_tasks SET state='COMPLETED',completed_at=clock_timestamp(),completed_by_user_id=$2,completion_note=$3,updated_at=clock_timestamp()
      WHERE sample_id=$1 AND stage='CUSTOMER_FOLLOWUP' AND state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD')`, [sampleId, u.sub, note]);
  if (r.rowCount) await ev(db, u, sampleId, 'FOLLOWUP_CLOSED', note, {});
  return r.rowCount ?? 0;
}
