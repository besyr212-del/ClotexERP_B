import type { PoolClient } from 'pg';
import * as XLSX from 'xlsx';
import type { JwtPayload } from '../middleware/auth.js';
import { ev, perms } from './sampleFlowService.js';
import { updateVersion } from './sampleService.js';
import { todayYmd } from '../utils/businessDate.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const isAdm = (u: JwtPayload) => u.role === 'admin';
const like = (s: string) => `%${s.trim().replace(/[%_\\]/g, '')}%`;

export interface LibraryFilter { q?: string; customerId?: string; status?: string; from?: string; to?: string; limit?: number }

/**
 * مكتبة العينات: بحث متقدم في كل العينات (رقم/خامة/كود/عميل/حالة/فترة). السعر المعتمد يظهر فقط لمن يملك صلاحية السعر؛
 * التكلفة والهامش لا يظهران هنا إطلاقاً (مكانهما مساحة التكلفة).
 */
export async function libraryList(db: PoolClient, u: JwtPayload, f: LibraryFilter) {
  const p: unknown[] = [u.companyId]; const w = ['s.company_id=$1'];
  const add = (sql: string, v: unknown) => { p.push(v); w.push(sql.replace('?', `$${p.length}`)); };
  if (f.q?.trim()) {
    p.push(like(f.q)); const n = p.length;
    w.push(`(s.sample_no ILIKE $${n} OR s.material_name ILIKE $${n} OR COALESCE(s.custom_code,'') ILIKE $${n} OR COALESCE(c.name,s.prospect_name,'') ILIKE $${n} OR v.spec::text ILIKE $${n})`);
  }
  if (f.customerId) add('s.customer_id=?', f.customerId);
  if (f.status) add('s.status=?', f.status);
  if (f.from) add('s.created_at::date >= ?::date', f.from);
  if (f.to) add('s.created_at::date <= ?::date', f.to);
  const showPrice = perms.priceView(u) || perms.costWorkspace(u) || isAdm(u);
  const rows = (await db.query(
    `SELECT s.id, s.sample_no, s.material_name, s.custom_code, s.status, s.created_at, COALESCE(c.name,s.prospect_name) AS customer_name,
            v.version_no, jsonb_array_length(v.colors) AS colors_count,
            (SELECT st.sell_price FROM sample_pricing_studies st WHERE st.sample_id=s.id AND st.state='APPROVED' ORDER BY st.study_no DESC LIMIT 1) AS approved_price,
            (SELECT st.sell_currency FROM sample_pricing_studies st WHERE st.sample_id=s.id AND st.state='APPROVED' ORDER BY st.study_no DESC LIMIT 1) AS approved_currency
       FROM sample_requests s
       LEFT JOIN customers c ON c.id=s.customer_id
       LEFT JOIN LATERAL (SELECT * FROM sample_versions x WHERE x.sample_id=s.id ORDER BY x.version_no DESC LIMIT 1) v ON true
      WHERE ${w.join(' AND ')} AND s.status <> 'DRAFT'
      ORDER BY s.created_at DESC LIMIT ${Math.min(Math.max(Number(f.limit) || 100, 1), 300)}`, p)).rows;
  return rows.map((r) => (showPrice ? r : { ...r, approved_price: null, approved_currency: null }));
}

/**
 * إعادة استخدام دراسة فنية سابقة: تنسخ المواصفات (spec) من عينة مصدر إلى أحدث إصدار مفتوح (بلا قرار) من العينة الهدف.
 * المصدر لا يُعدَّل أبداً، ولا تُنسخ التكلفة ولا الأسعار ولا المرفقات. الحدث يُسجَّل على العينتين.
 */
export async function reuseTechnicalSpec(db: PoolClient, u: JwtPayload, targetId: string, sourceId: string) {
  if (!(perms.techApprove(u) || isAdm(u))) fail('إعادة استخدام الدراسة الفنية للمكتب الفني فقط', 'FORBIDDEN');
  if (targetId === sourceId) fail('لا يمكن النسخ من العينة نفسها');
  const src = (await db.query(`SELECT s.sample_no, v.spec FROM sample_requests s JOIN LATERAL (SELECT spec FROM sample_versions x WHERE x.sample_id=s.id ORDER BY x.version_no DESC LIMIT 1) v ON true WHERE s.company_id=$1 AND s.id=$2`, [u.companyId, sourceId])).rows[0];
  if (!src) return fail('عينة المصدر غير موجودة', 'NOT_FOUND');
  const tgt = (await db.query(`SELECT s.sample_no, v.id AS version_id FROM sample_requests s JOIN LATERAL (SELECT id FROM sample_versions x WHERE x.sample_id=s.id ORDER BY x.version_no DESC LIMIT 1) v ON true WHERE s.company_id=$1 AND s.id=$2`, [u.companyId, targetId])).rows[0];
  if (!tgt) return fail('العينة الهدف غير موجودة', 'NOT_FOUND');
  await updateVersion(db, u, targetId, tgt.version_id, { spec: src.spec ?? {} });
  await ev(db, u, targetId, 'SPEC_REUSED', `نُسخت المواصفات الفنية من ${src.sample_no}`, { sourceSampleId: sourceId, sourceSampleNo: src.sample_no });
  await ev(db, u, sourceId, 'SPEC_REUSED_BY', `استُخدمت مواصفاتها في ${tgt.sample_no}`, { targetSampleId: targetId, targetSampleNo: tgt.sample_no });
  return { copiedFrom: src.sample_no as string };
}

export interface ProfitFilter { from?: string; to?: string; customerId?: string }

/** ربحية العينات المسعّرة (آخر دراسة معتمدة لكل عينة): لمن يملك صلاحية الهامش فقط؛ المبالغ مجمّعة حسب العملة بلا خلط. */
export async function profitabilityReport(db: PoolClient, u: JwtPayload, f: ProfitFilter) {
  if (!(perms.margin(u) || isAdm(u))) fail('تقرير الربحية يتطلب صلاحية عرض الهامش', 'FORBIDDEN');
  const p: unknown[] = [u.companyId];
  const w = ['st.company_id=$1', "st.state='APPROVED'", 'st.study_no=(SELECT max(x.study_no) FROM sample_pricing_studies x WHERE x.sample_id=st.sample_id AND x.state=\'APPROVED\')'];
  const add = (sql: string, v: unknown) => { p.push(v); w.push(sql.replace('?', `$${p.length}`)); };
  if (f.from) add('st.approved_at::date >= ?::date', f.from);
  if (f.to) add('st.approved_at::date <= ?::date', f.to);
  if (f.customerId) add('s.customer_id=?', f.customerId);
  const rows = (await db.query(
    `SELECT s.id AS sample_id, s.sample_no, s.material_name, COALESCE(c.name,s.prospect_name) AS customer_name, s.status,
            st.cost_basis, st.cost_amount, st.cost_currency, st.sell_price, st.sell_currency, st.profit_amount, st.effective_margin_pct, st.effective_markup_pct, st.approved_at
       FROM sample_pricing_studies st JOIN sample_requests s ON s.id=st.sample_id LEFT JOIN customers c ON c.id=s.customer_id
      WHERE ${w.join(' AND ')} ORDER BY st.approved_at DESC NULLS LAST LIMIT 500`, p)).rows;
  const byCur = new Map<string, { currency: string; samples: number; sell: number; profit: number }>();
  for (const r of rows) {
    const k = r.sell_currency ?? '—'; const e = byCur.get(k) ?? { currency: k, samples: 0, sell: 0, profit: 0 };
    e.samples += 1; e.sell += Number(r.sell_price ?? 0); e.profit += Number(r.profit_amount ?? 0); byCur.set(k, e);
  }
  const totals = [...byCur.values()].map((e) => ({ ...e, marginPct: e.sell > 0 ? Math.round((e.profit / e.sell) * 1000) / 10 : null }));
  return { rows, totals };
}

export async function profitabilityXlsx(db: PoolClient, u: JwtPayload, f: ProfitFilter): Promise<{ buffer: Buffer; fileName: string }> {
  const r = await profitabilityReport(db, u, f);
  const wb = XLSX.utils.book_new();
  const head = ['العينة', 'الخامة', 'العميل', 'أساس التكلفة', 'التكلفة', 'عملة التكلفة', 'سعر البيع', 'عملة البيع', 'الربح', 'الهامش %', 'تاريخ الاعتماد'];
  const data = r.rows.map((x) => [x.sample_no, x.material_name, x.customer_name, x.cost_basis === 'RAW' ? 'خام' : 'نهائي', Number(x.cost_amount ?? 0), x.cost_currency, Number(x.sell_price ?? 0), x.sell_currency, Number(x.profit_amount ?? 0), x.effective_margin_pct == null ? null : Number(x.effective_margin_pct), x.approved_at ? new Date(x.approved_at).toISOString().slice(0, 10) : '']);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([head, ...data]), 'الربحية');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['العملة', 'عدد العينات', 'إجمالي البيع', 'إجمالي الربح', 'الهامش %'], ...r.totals.map((t) => [t.currency, t.samples, t.sell, t.profit, t.marginPct])]), 'الإجماليات');
  return { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, fileName: `samples-profitability-${todayYmd()}.xlsx` };
}
