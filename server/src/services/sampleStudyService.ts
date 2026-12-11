import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { computePricing, type PricingMethod } from './sampleStudyMath.js';
import { advance, ev, lockSample, perms, returnToTech, notifySample, usersWithAnyPermission } from './sampleFlowService.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const isAdm = (u: JwtPayload) => u.role === 'admin';

export interface StudyInput {
  versionId?: string | null; branchId?: string | null;
  costBasis?: 'RAW' | 'FINISHED'; costAmount?: number | null; costCurrency?: string | null; sellCurrency?: string | null; fxRate?: number | null;
  method?: PricingMethod; markupPct?: number | null; marginPct?: number | null; sellPrice?: number | null; notes?: string | null; belowCostConfirmed?: boolean;
}

/** أعمدة الدراسة المرئية لهذا المستخدم: التكلفة لمن يملك صلاحيتها، والهامش وحده، وسعر البيع. */
export function shapeStudy(r: Record<string, any>, u: JwtPayload) {
  const costSide = perms.costWorkspace(u) || isAdm(u);
  const out: Record<string, any> = { id: r.id, studyNo: r.study_no, state: r.state, versionId: r.version_id, branchId: r.branch_id, costBasis: r.cost_basis, approvedAt: r.approved_at, createdAt: r.created_at };
  if (costSide && (perms.costView(u) || perms.costEdit(u) || perms.costApprove(u) || isAdm(u))) Object.assign(out, { costAmount: r.cost_amount, costCurrency: r.cost_currency, fxRate: r.fx_rate, method: r.pricing_method, notes: r.notes, repriceReason: r.reprice_reason, returnNote: r.return_note, belowCostConfirmed: r.below_cost_confirmed, previousStudyId: r.previous_study_id });
  if (perms.priceView(u) || costSide) Object.assign(out, { sellPrice: r.sell_price, sellCurrency: r.sell_currency });
  if (perms.margin(u)) Object.assign(out, { markupPct: r.markup_pct, marginPct: r.margin_pct, profitAmount: r.profit_amount, effectiveMarkupPct: r.effective_markup_pct, effectiveMarginPct: r.effective_margin_pct });
  return out;
}

export async function listStudies(db: PoolClient, u: JwtPayload, sampleId: string) {
  const s = (await db.query('SELECT id FROM sample_requests WHERE company_id=$1 AND id=$2', [u.companyId, sampleId])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  const rows = (await db.query('SELECT * FROM sample_pricing_studies WHERE company_id=$1 AND sample_id=$2 ORDER BY study_no DESC', [u.companyId, sampleId])).rows;
  const costSide = perms.costWorkspace(u);
  if (!costSide) {
    // المبيعات/المرش: السعر المعتمد الأحدث فقط
    if (!perms.priceView(u)) return [];
    const a = rows.find((r) => r.state === 'APPROVED');
    return a ? [shapeStudy(a, u)] : [];
  }
  const visible = perms.history(u) ? rows : rows.filter((r, i) => i === 0 || r.state === 'APPROVED').slice(0, 2);
  return visible.map((r) => shapeStudy(r, u));
}

async function targetVersion(db: PoolClient, s: any, versionId?: string | null) {
  const vid = versionId ?? s.approved_version_id ?? (await db.query('SELECT id FROM sample_versions WHERE sample_id=$1 ORDER BY version_no DESC LIMIT 1', [s.id])).rows[0]?.id;
  if (!vid) return fail('لا توجد نسخة للعينة');
  if (!(await db.query('SELECT 1 FROM sample_versions WHERE id=$1 AND sample_id=$2', [vid, s.id])).rows.length) fail('النسخة لا تخص هذه العينة');
  return vid as string;
}

const checkMethodPerm = (u: JwtPayload, method?: string) => {
  if (method && method !== 'MANUAL' && !(perms.margin(u) || isAdm(u))) fail('طريقة الربح بالنسبة تتطلب صلاحية عرض الهامش؛ استخدم السعر اليدوي', 'FORBIDDEN');
};

/** حفظ مسودة دراسة (تُنشأ إن لم توجد مسودة مفتوحة لنفس النسخة/التفرع). حفظ التكرار لا ينتج دراسات مكررة. */
export async function saveDraftStudy(db: PoolClient, u: JwtPayload, sampleId: string, input: StudyInput, studyId?: string | null) {
  if (!(perms.costEdit(u) || isAdm(u))) fail('لا تملك صلاحية إدخال التكلفة والتسعير', 'FORBIDDEN');
  checkMethodPerm(u, input.method);
  const s = await lockSample(db, u, sampleId);
  if (['DRAFT', 'CONVERTED', 'ARCHIVED'].includes(s.status)) fail('العينة مسودة أو مغلقة', 'CONFLICT');
  const vid = await targetVersion(db, s, input.versionId);
  let st = studyId ? (await db.query('SELECT * FROM sample_pricing_studies WHERE id=$1 AND sample_id=$2 AND company_id=$3 FOR UPDATE', [studyId, sampleId, u.companyId])).rows[0] : null;
  if (studyId && !st) fail('الدراسة غير موجودة', 'NOT_FOUND');
  if (!st) st = (await db.query(`SELECT * FROM sample_pricing_studies WHERE sample_id=$1 AND version_id=$2 AND COALESCE(branch_id,'00000000-0000-0000-0000-000000000000'::uuid)=COALESCE($3::uuid,'00000000-0000-0000-0000-000000000000'::uuid) AND state='DRAFT' FOR UPDATE`, [sampleId, vid, input.branchId ?? null])).rows[0];
  if (st && st.state === 'APPROVED') fail('الدراسة المعتمدة لا تُعدَّل؛ أنشئ إعادة تسعير', 'CONFLICT');
  const f = { costBasis: input.costBasis ?? st?.cost_basis ?? 'FINISHED', costAmount: input.costAmount !== undefined ? input.costAmount : st?.cost_amount ?? null, costCurrency: input.costCurrency ?? st?.cost_currency ?? null,
    sellCurrency: input.sellCurrency ?? st?.sell_currency ?? null, fxRate: input.fxRate !== undefined ? input.fxRate : st?.fx_rate ?? null, method: (input.method ?? st?.pricing_method ?? 'MARKUP') as PricingMethod,
    markupPct: input.markupPct !== undefined ? input.markupPct : st?.markup_pct ?? null, marginPct: input.marginPct !== undefined ? input.marginPct : st?.margin_pct ?? null, sellPrice: input.sellPrice !== undefined ? input.sellPrice : st?.sell_price ?? null,
    notes: input.notes !== undefined ? input.notes : st?.notes ?? null };
  if (f.costAmount !== null && Number(f.costAmount) < 0) fail('التكلفة لا يمكن أن تكون سالبة');
  // الحساب الحي للمسودة: إن اكتملت المدخلات تُحسب القيم المشتقة، وإلا تُحفظ المسودة كما هي دون افتراض صفر
  let calc: ReturnType<typeof computePricing> | null = null;
  try { calc = computePricing({ costAmount: f.costAmount, costCurrency: f.costCurrency, sellCurrency: f.sellCurrency, fxRate: f.fxRate, method: f.method, markupPct: f.markupPct, marginPct: f.marginPct, sellPrice: f.sellPrice }); } catch (e) { if ((e as { code?: string }).code !== 'VALIDATION') throw e; calc = null; }
  const vals = [f.costBasis, f.costAmount, f.costCurrency, f.sellCurrency, f.fxRate, f.method, f.markupPct, f.marginPct, calc ? calc.sellPrice : f.sellPrice, calc?.profitAmount ?? null, calc?.effectiveMarkupPct ?? null, calc?.effectiveMarginPct ?? null, f.notes];
  if (st) {
    await db.query(`UPDATE sample_pricing_studies SET cost_basis=$2,cost_amount=$3,cost_currency=$4,sell_currency=$5,fx_rate=$6,pricing_method=$7,markup_pct=$8,margin_pct=$9,sell_price=$10,profit_amount=$11,effective_markup_pct=$12,effective_margin_pct=$13,notes=$14,state='DRAFT',updated_at=clock_timestamp() WHERE id=$1`, [st.id, ...vals]);
    await ev(db, u, sampleId, 'STUDY_SAVED', null, { studyNo: st.study_no, old: { cost: st.cost_amount, sell: st.sell_price }, new: { cost: f.costAmount, sell: calc ? calc.sellPrice : f.sellPrice } });
    return { id: st.id as string, studyNo: st.study_no as number, calc };
  }
  const no = Number((await db.query('SELECT COALESCE(MAX(study_no),0)+1 AS n FROM sample_pricing_studies WHERE sample_id=$1', [sampleId])).rows[0].n);
  const row = (await db.query(`INSERT INTO sample_pricing_studies(company_id,sample_id,version_id,branch_id,study_no,cost_basis,cost_amount,cost_currency,sell_currency,fx_rate,pricing_method,markup_pct,margin_pct,sell_price,profit_amount,effective_markup_pct,effective_margin_pct,notes,created_by_user_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`, [u.companyId, sampleId, vid, input.branchId ?? null, no, ...vals, u.sub])).rows[0];
  await ev(db, u, sampleId, 'STUDY_CREATED', null, { studyNo: no });
  return { id: row.id as string, studyNo: no, calc };
}

/** اعتماد التكلفة وسعر البيع وإرسالهما: إجراء واحد ذري ومتكرر الأمان. */
export async function approveStudy(db: PoolClient, u: JwtPayload, sampleId: string, studyId: string, input: StudyInput = {}) {
  if (!(perms.costApprove(u) || isAdm(u))) fail('لا تملك صلاحية اعتماد التكلفة والسعر', 'FORBIDDEN');
  const s = await lockSample(db, u, sampleId);
  const cur = (await db.query('SELECT * FROM sample_pricing_studies WHERE id=$1 AND sample_id=$2 AND company_id=$3 FOR UPDATE', [studyId, sampleId, u.companyId])).rows[0];
  if (!cur) return fail('الدراسة غير موجودة', 'NOT_FOUND');
  if (cur.state === 'APPROVED') return { duplicate: true, studyId };
  if (['DRAFT', 'CONVERTED', 'ARCHIVED'].includes(s.status)) fail('العينة مسودة أو مغلقة', 'CONFLICT');
  if (Object.keys(input).some((k) => !['belowCostConfirmed'].includes(k) && (input as any)[k] !== undefined)) await saveDraftStudy(db, u, sampleId, input, studyId);
  const st = (await db.query('SELECT * FROM sample_pricing_studies WHERE id=$1 FOR UPDATE', [studyId])).rows[0];
  checkMethodPerm(u, st.pricing_method);
  const calc = computePricing({ costAmount: st.cost_amount === null ? null : Number(st.cost_amount), costCurrency: st.cost_currency, sellCurrency: st.sell_currency, fxRate: st.fx_rate === null ? null : Number(st.fx_rate), method: st.pricing_method, markupPct: st.markup_pct === null ? null : Number(st.markup_pct), marginPct: st.margin_pct === null ? null : Number(st.margin_pct), sellPrice: st.sell_price === null ? null : Number(st.sell_price) });
  const confirmed = input.belowCostConfirmed === true || st.below_cost_confirmed;
  if (calc.belowCost && !confirmed) fail('سعر البيع أقل من التكلفة؛ أكّد الاعتماد صراحةً للمتابعة', 'CONFLICT');
  await db.query(`UPDATE sample_pricing_studies SET state='APPROVED',sell_price=$2,profit_amount=$3,effective_markup_pct=$4,effective_margin_pct=$5,below_cost_confirmed=$6,approved_by_user_id=$7,approved_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,
    [studyId, calc.sellPrice, calc.profitAmount, calc.effectiveMarkupPct, calc.effectiveMarginPct, confirmed || calc.belowCost, u.sub]);
  // نسخ التكلفة والسعر المعتمدين إلى النسخة (الطلبيات والفواتير السابقة لا تتأثر)
  await db.query('UPDATE sample_versions SET cost_amount=$2,cost_currency=$3,price_amount=$4,price_currency=$5 WHERE id=$1', [st.version_id, st.cost_amount, st.cost_currency, calc.sellPrice, st.sell_currency]);
  const task = (await db.query(`SELECT id FROM sample_tasks WHERE sample_id=$1 AND stage IN ('COSTING','PRICING') AND state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD') FOR UPDATE`, [sampleId])).rows;
  for (const t of task) {
    await db.query(`UPDATE sample_tasks SET state='COMPLETED',completed_at=clock_timestamp(),completed_by_user_id=$2,updated_at=clock_timestamp() WHERE id=$1`, [t.id, u.sub]);
    await db.query(`UPDATE app_notification_events SET resolved_at=clock_timestamp() WHERE company_id=$1 AND source='sample' AND resolved_at IS NULL AND payload->>'taskId'=$2`, [u.companyId, t.id]);
  }
  const done = new Set<string>(s.done_stages ?? []); done.add('COSTING');
  await db.query('UPDATE sample_requests SET done_stages=$3 WHERE company_id=$1 AND id=$2', [u.companyId, sampleId, [...done]]); s.done_stages = [...done];
  await ev(db, u, sampleId, 'STUDY_APPROVED', null, { studyNo: st.study_no, sell: calc.sellPrice, currency: st.sell_currency, belowCost: calc.belowCost });
  const res = await advance(db, u, s, 'COSTING', { versionId: st.version_id, branchId: st.branch_id });
  return { duplicate: false, studyId, calc, next: res.next };
}

/** إرجاع للمكتب الفني بدلاً من تعديل المواصفات من المدير العام. */
export async function returnStudyToTech(db: PoolClient, u: JwtPayload, sampleId: string, reason: string) {
  if (!(perms.costEdit(u) || perms.costApprove(u) || isAdm(u))) fail('لا تملك صلاحية الإرجاع', 'FORBIDDEN');
  const r = await returnToTech(db, u, sampleId, reason, 'COSTING');
  await db.query(`UPDATE sample_pricing_studies SET state='RETURNED',return_note=$2,returned_by_user_id=$3,returned_at=clock_timestamp(),updated_at=clock_timestamp() WHERE sample_id=$1 AND state='DRAFT'`, [sampleId, reason.trim(), u.sub]);
  return r;
}

/** إعادة تسعير بلا نسخة جديدة: دراسة جديدة مرتبطة بالسابقة بسبب مسجل؛ المعتمدة القديمة تبقى. */
export async function repriceStudy(db: PoolClient, u: JwtPayload, sampleId: string, fromStudyId: string, reason: string) {
  if (!reason?.trim()) fail('سبب إعادة التسعير إلزامي');
  if (!(perms.costEdit(u) || isAdm(u))) fail('لا تملك صلاحية التسعير', 'FORBIDDEN');
  const s = await lockSample(db, u, sampleId);
  const old = (await db.query('SELECT * FROM sample_pricing_studies WHERE id=$1 AND sample_id=$2 AND company_id=$3', [fromStudyId, sampleId, u.companyId])).rows[0];
  if (!old) return fail('الدراسة غير موجودة', 'NOT_FOUND');
  const open = (await db.query(`SELECT id FROM sample_pricing_studies WHERE sample_id=$1 AND state='DRAFT' AND version_id=$2`, [sampleId, old.version_id])).rows[0];
  if (open) return { id: open.id as string, duplicate: true };
  const no = Number((await db.query('SELECT COALESCE(MAX(study_no),0)+1 AS n FROM sample_pricing_studies WHERE sample_id=$1', [sampleId])).rows[0].n);
  const row = (await db.query(`INSERT INTO sample_pricing_studies(company_id,sample_id,version_id,branch_id,study_no,cost_basis,cost_amount,cost_currency,sell_currency,fx_rate,pricing_method,markup_pct,margin_pct,sell_price,notes,reprice_reason,previous_study_id,created_by_user_id)
    SELECT company_id,sample_id,version_id,branch_id,$2,cost_basis,cost_amount,cost_currency,sell_currency,fx_rate,pricing_method,markup_pct,margin_pct,sell_price,notes,$3,id,$4 FROM sample_pricing_studies WHERE id=$1 RETURNING id`, [fromStudyId, no, reason.trim(), u.sub])).rows[0];
  await ev(db, u, sampleId, 'REPRICE_STARTED', reason.trim(), { fromStudy: old.study_no, studyNo: no });
  const recip = await usersWithAnyPermission(db, u.companyId, ['samples.cost_approve']);
  await notifySample(db, u.companyId, { key: `sample:reprice:${row.id}`, sampleId, kind: 'SAMPLE_FOR_PRICING', title: `إعادة تسعير — ${s.sample_no}`, detail: reason.trim(), href: `/samples/work/costing?open=${sampleId}`, userIds: recip });
  return { id: row.id as string, duplicate: false };
}
