import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { todayYmd } from '../utils/businessDate.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

export const CONTACT_OUTCOMES = ['APPROVED', 'REJECTED', 'REVISION', 'NO_RESPONSE', 'INQUIRY', 'OTHER'] as const;
export const CONTACT_CHANNELS = ['PHONE', 'WHATSAPP', 'VISIT', 'EMAIL', 'OTHER'] as const;
const CLOSED = ['CONVERTED', 'ARCHIVED', 'REJECTED'];

async function lockSample(db: PoolClient, u: JwtPayload, id: string) {
  const s = (await db.query('SELECT id,status,follow_up_date::text AS follow_up_date,follow_up_user_id,converted_order_id FROM sample_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!s) return fail('العينة غير موجودة', 'NOT_FOUND');
  return s as { id: string; status: string; follow_up_date: string | null; follow_up_user_id: string | null; converted_order_id: string | null };
}

export async function listContacts(db: PoolClient, u: JwtPayload, sampleId: string) {
  return (await db.query(
    `SELECT c.id,c.kind,c.contacted_on::text AS "contactedOn",c.channel,c.outcome,c.note,c.previous_follow_up_date::text AS "previousFollowUpDate",c.next_follow_up_date::text AS "nextFollowUpDate",
            c.version_id AS "versionId",v.version_no AS "versionNo",c.order_id AS "orderId",o.order_no AS "orderNo",c.created_at AS "createdAt",
            COALESCE(cu.full_name,cu.username) AS "contactUserName",c.contact_user_id AS "contactUserId"
       FROM sample_contacts c LEFT JOIN users cu ON cu.id=c.contact_user_id LEFT JOIN sample_versions v ON v.id=c.version_id LEFT JOIN customer_orders o ON o.id=c.order_id
      WHERE c.company_id=$1 AND c.sample_id=$2 ORDER BY c.created_at DESC`, [u.companyId, sampleId])).rows;
}

export interface ContactInput { contactedOn?: string; channel?: string | null; outcome: string; note?: string | null; nextFollowUpDate?: string | null; contactUserId?: string | null; versionId?: string | null }

/** تسجيل تواصل مع العميل. النتيجة تُسجَّل فقط؛ تغيير حالة العينة/اعتماد الإصدار يبقى عبر مساراته (لا تكرار). */
export async function addContact(db: PoolClient, u: JwtPayload, sampleId: string, i: ContactInput) {
  const s = await lockSample(db, u, sampleId);
  if (CLOSED.includes(s.status) && i.outcome === 'NO_RESPONSE') fail('العينة مغلقة — لا يلزم موعد متابعة', 'CONFLICT');
  if (i.outcome === 'NO_RESPONSE' && !i.nextFollowUpDate) fail('حدد موعد المتابعة القادم لعميل لم يرد');
  if (i.contactedOn && i.contactedOn > todayYmd()) fail('تاريخ التواصل لا يكون بالمستقبل');
  if (i.nextFollowUpDate && i.nextFollowUpDate < (i.contactedOn ?? todayYmd())) fail('موعد المتابعة القادم قبل تاريخ التواصل');
  const contactUser = i.contactUserId ?? u.sub;
  if (!(await db.query('SELECT 1 FROM users WHERE id=$1 AND company_id=$2', [contactUser, u.companyId])).rows.length) fail('الموظف غير صالح');
  if (i.versionId && !(await db.query('SELECT 1 FROM sample_versions WHERE id=$1 AND sample_id=$2 AND company_id=$3', [i.versionId, sampleId, u.companyId])).rows.length) fail('الإصدار لا يتبع هذه العينة');
  const r = await db.query(
    `INSERT INTO sample_contacts(company_id,sample_id,kind,contacted_on,contact_user_id,channel,outcome,note,previous_follow_up_date,next_follow_up_date,version_id,order_id,created_by_user_id)
     VALUES($1,$2,'CONTACT',COALESCE($3::date,current_date),$4,$5,$6,$7,$8::date,$9::date,$10,$11,$12) RETURNING id`,
    [u.companyId, sampleId, i.contactedOn ?? null, contactUser, i.channel ?? null, i.outcome, i.note?.trim() || null, s.follow_up_date, i.nextFollowUpDate ?? null, i.versionId ?? null, s.converted_order_id, u.sub]);
  // الموعد القادم: يُحدَّث إن حُدّد؛ ونتيجة نهائية (موافقة/رفض) بلا موعد جديد تُنهي المتابعة المعلّقة
  const closing = ['APPROVED', 'REJECTED'].includes(i.outcome) && !i.nextFollowUpDate;
  if (i.nextFollowUpDate || closing) {
    await db.query('UPDATE sample_requests SET follow_up_date=$3::date,updated_by_user_id=$4,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2', [u.companyId, sampleId, i.nextFollowUpDate ?? null, u.sub]);
  }
  await db.query(`INSERT INTO sample_events(company_id,sample_id,event_type,note,details,user_id) VALUES($1,$2,'CONTACT',$3,$4::jsonb,$5)`,
    [u.companyId, sampleId, i.note?.trim() || null, JSON.stringify({ outcome: i.outcome, channel: i.channel ?? null, next: i.nextFollowUpDate ?? null }), u.sub]);
  return { id: r.rows[0].id as string };
}

/** إعادة جدولة المتابعة مع الاحتفاظ بالموعد السابق في السجل. السبب إلزامي. */
export async function rescheduleFollowUp(db: PoolClient, u: JwtPayload, sampleId: string, input: { nextFollowUpDate: string; reason: string }) {
  if (!input.reason?.trim()) fail('سبب إعادة الجدولة إلزامي');
  const s = await lockSample(db, u, sampleId);
  if (CLOSED.includes(s.status)) fail('العينة مغلقة', 'CONFLICT');
  if (input.nextFollowUpDate === s.follow_up_date) fail('الموعد الجديد مطابق للحالي', 'CONFLICT');
  const r = await db.query(
    `INSERT INTO sample_contacts(company_id,sample_id,kind,contact_user_id,note,previous_follow_up_date,next_follow_up_date,created_by_user_id)
     VALUES($1,$2,'RESCHEDULE',$3,$4,$5::date,$6::date,$3) RETURNING id`, [u.companyId, sampleId, u.sub, input.reason.trim(), s.follow_up_date, input.nextFollowUpDate]);
  await db.query('UPDATE sample_requests SET follow_up_date=$3::date,updated_by_user_id=$4,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2', [u.companyId, sampleId, input.nextFollowUpDate, u.sub]);
  await db.query(`INSERT INTO sample_events(company_id,sample_id,event_type,note,details,user_id) VALUES($1,$2,'FOLLOW_UP_RESCHEDULED',$3,$4::jsonb,$5)`,
    [u.companyId, sampleId, input.reason.trim(), JSON.stringify({ from: s.follow_up_date, to: input.nextFollowUpDate }), u.sub]);
  return { id: r.rows[0].id as string };
}
