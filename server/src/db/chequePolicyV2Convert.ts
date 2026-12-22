/**
 * تحويل الشيكات إلى سياسة CHEQUE_POLICY_V2 — فرع مصر فقط (CHEQUE_POLICY_V2 / N-0224).
 *
 *   npx tsx server/src/db/chequePolicyV2Convert.ts              # فحص فقط (افتراضي): يقارن الإنتاج بالأرقام المعتمدة ويطبع التقرير
 *   npx tsx server/src/db/chequePolicyV2Convert.ts --apply      # تنفيذ في معاملة واحدة، يتراجع تلقائياً إن اختلف أي رقم
 *   npx tsx server/src/db/chequePolicyV2Convert.ts --rollback   # فحص التراجع (قيود عكسية، بلا حذف)
 *   npx tsx server/src/db/chequePolicyV2Convert.ts --rollback --apply
 *
 * ضمانات: شركة مصر بمعرّف حرفي فقط • يتوقف عند أي اختلاف عن الأرقام المعتمدة (حركة جديدة/رصيد مختلف) •
 * العملاء التسعة أصحاب الأرصدة الدائنة السابقة لا يُمسّون (يُتحقق أن أرصدتهم لم تتغير) • لا إعادة تصنيف لأرصدتهم •
 * لا حذف أي قيد: التراجع بقيود عكسية • منفّذ النظام userId=null مع سجل تدقيق يوثّق موافقة نبيل.
 */
import 'dotenv/config';
import pg from 'pg';
import { migrateChequesToPolicyV2 } from '../services/chequePolicyV2MigrationService.js';
import { ensureChequePolicyAccounts } from '../services/glCoaService.js';
import { insertAuditLog } from '../services/auditLogService.js';

const EGYPT = '523a8dde-e656-48fd-b968-7e8e7c5d7015';
const apply = process.argv.includes('--apply');
const rollback = process.argv.includes('--rollback');
const AUDIT_ACTION = 'CHEQUE_POLICY_V2_CONVERSION';

/** الأرقام المعتمدة (محاكاة 2026-12-22 على نسخة 12:20Z، بعد شيك SQ000014). أي اختلاف = توقف. */
const EXPECT = {
  cheques: 13, chequesTotal: 6850000, gl1104: 6850000, gl2195: -6850000,
  // balance = صافي ذمة العميل على 1120 قبل / بعد
  customers: [
    { id: '86d35945-2209-45b0-9afe-74f832fc21a6', name: 'مصنع هاجر', before: 974752.25, after: 874752.25 },
    { id: '11067a4c-7477-416e-b608-15260c95381a', name: 'تاون تيم', before: 1327990.5, after: 127990.5 },
    { id: 'f9474d50-752f-40ae-8bf5-d89e294bfb95', name: 'مصنع جوردو', before: 0, after: -5500000 },
    { id: 'bf3e370b-0ba9-4313-8c4e-2a96d65271ee', name: 'نيو اسد(جديد)', before: 1086475.39, after: 1036475.39 },
  ],
  advancesAfter: -5500000,
};
const r2 = (n: number) => Math.round(n * 100) / 100;

async function net(c: pg.PoolClient, keys: string[], customerId?: string) {
  const r = await c.query<{ n: string }>(
    `SELECT COALESCE(SUM(l.debit - l.credit),0) n FROM journal_lines l JOIN journal_entries je ON je.id=l.entry_id AND je.status='POSTED'
       JOIN gl_accounts g ON g.id=l.gl_account_id
      WHERE l.company_id=$1 AND g.system_key = ANY($2::text[])${customerId ? ' AND l.party_id=$3' : ''}`,
    customerId ? [EGYPT, keys, customerId] : [EGYPT, keys]);
  return r2(Number(r.rows[0].n));
}
async function legacyCredits(c: pg.PoolClient) {
  const r = await c.query<{ party_id: string; currency_code: string; n: string }>(
    `SELECT l.party_id, l.currency_code, SUM(l.debit - l.credit) n FROM journal_lines l JOIN journal_entries je ON je.id=l.entry_id AND je.status='POSTED'
       JOIN gl_accounts g ON g.id=l.gl_account_id AND g.system_key IN ('GL_AR','GL_CUSTOMER_ADVANCES')
      WHERE l.company_id=$1 AND l.party_type='CUSTOMER' GROUP BY 1,2 HAVING SUM(l.debit - l.credit) < -0.005 ORDER BY 1`, [EGYPT]);
  return new Map(r.rows.map((x) => [`${x.party_id}|${x.currency_code}`, r2(Number(x.n))]));
}
async function trial(c: pg.PoolClient) {
  const r = await c.query<{ d: string; k: string }>(`SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) k FROM journal_lines`);
  return { d: r2(Number(r.rows[0].d)), k: r2(Number(r.rows[0].k)) };
}
const problems: string[] = [];
const expectEq = (label: string, actual: number, expected: number) => { if (Math.abs(actual - expected) > 0.005) problems.push(`${label}: الفعلي ${actual} ≠ المعتمد ${expected}`); };

async function main() {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['cheque_policy_v2_conversion']);

    if (rollback) {
      const a = await c.query<{ details: { entryIds?: string[] } | string }>(
        `SELECT details FROM audit_logs WHERE company_id=$1 AND action=$2 ORDER BY created_at DESC LIMIT 1`, [EGYPT, AUDIT_ACTION]);
      if (!a.rows.length) throw new Error('لا سجل تحويل للتراجع عنه');
      const det = typeof a.rows[0].details === 'string' ? JSON.parse(a.rows[0].details) : a.rows[0].details;
      const ids: string[] = det.entryIds ?? [];
      console.log(`قيود التحويل المسجّلة: ${ids.length}`);
      let n = 0;
      for (const id of ids) {
        const ex = await c.query(`SELECT id FROM journal_entries WHERE reversed_entry_id=$1`, [id]);
        if (ex.rows.length) continue;
        n++;
        if (!apply) continue;
        const o = (await c.query<{ id: string; source_id: string; description: string | null }>(`SELECT id, source_id, description FROM journal_entries WHERE id=$1 AND company_id=$2`, [id, EGYPT])).rows[0];
        if (!o) throw new Error('قيد غير موجود ' + id);
        const e = await c.query<{ id: string }>(
          `INSERT INTO journal_entries (company_id, entry_no, entry_date, description, source_type, source_id, status, reversed_entry_id, created_by_user_id)
           VALUES ($1, 'JE-RB-' || substr(md5(random()::text),1,10), CURRENT_DATE, $2, 'VOUCHER_REVERSAL', $3, 'POSTED', $4, NULL) RETURNING id`,
          [EGYPT, 'تراجع عن تحويل سياسة الشيكات — ' + (o.description ?? ''), o.source_id, o.id]);
        await c.query(
          `INSERT INTO journal_lines (company_id, entry_id, line_no, gl_account_id, cashbox_id, party_type, party_id, description, debit, credit, currency_code)
           SELECT company_id, $2, line_no, gl_account_id, cashbox_id, party_type, party_id, description, credit, debit, currency_code FROM journal_lines WHERE entry_id=$1`, [o.id, e.rows[0].id]);
      }
      console.log(apply ? `عُكس ${n} قيداً` : `سيُعكس ${n} قيداً (فحص فقط)`);
      if (apply) { await insertAuditLog(c, { companyId: EGYPT, userId: null, action: AUDIT_ACTION + '_ROLLBACK', entityType: 'company', entityId: EGYPT, details: { reversed: n } } as never); await c.query('COMMIT'); } else await c.query('ROLLBACK');
      return;
    }

    // ===== الفحص قبل التنفيذ =====
    const ch = await c.query<{ n: string; s: string; st: string }>(
      `SELECT count(*) n, COALESCE(sum(amount),0) s, string_agg(DISTINCT status,',') st FROM checks WHERE company_id=$1`, [EGYPT]);
    expectEq('عدد الشيكات', Number(ch.rows[0].n), EXPECT.cheques);
    expectEq('إجمالي الشيكات', Number(ch.rows[0].s), EXPECT.chequesTotal);
    if (ch.rows[0].st !== 'RECEIVED') problems.push('حالات الشيكات ليست كلها RECEIVED: ' + ch.rows[0].st);
    expectEq('حساب 1104', await net(c, ['GL_CHECKS_RECEIVABLE']), EXPECT.gl1104);
    expectEq('حساب 2195', await net(c, ['GL_CHECKS_PENDING_CUSTOMER', 'GL_CHECKS_PENDING']), EXPECT.gl2195);
    for (const u of EXPECT.customers) expectEq('رصيد ' + u.name + ' قبل', await net(c, ['GL_AR', 'GL_CUSTOMER_ADVANCES'], u.id), u.before);
    const already = await c.query(`SELECT 1 FROM journal_entries WHERE company_id=$1 AND source_type='CHEQUE_POLICY_V2_MIGRATION' LIMIT 1`, [EGYPT]);
    if (already.rows.length) problems.push('التحويل نُفّذ سابقاً (قيود CHEQUE_POLICY_V2_MIGRATION موجودة) — لا تكرار');
    const legacyBefore = await legacyCredits(c);
    const tb0 = await trial(c);
    if (tb0.d !== tb0.k) problems.push(`الميزان غير متوازن قبل التنفيذ: ${tb0.d} ≠ ${tb0.k}`);
    const other = await c.query(`SELECT count(*) n FROM checks WHERE company_id <> $1`, [EGYPT]);
    if (Number(other.rows[0].n) !== 0) problems.push('توجد شيكات في شركات أخرى — خارج النطاق المعتمد');
    console.log('--- فحص ما قبل التنفيذ:', problems.length ? 'اختلافات!' : 'مطابق للمحاكاة المعتمدة');
    for (const p of problems) console.log('  ✗', p);
    if (problems.length) { await c.query('ROLLBACK'); console.log('توقّف: لا تنفيذ. أرسل الفروقات للمالك.'); process.exitCode = 2; return; }

    await ensureChequePolicyAccounts(c as never, EGYPT);
    const rep = await migrateChequesToPolicyV2(c as never, { companyId: EGYPT, dryRun: !apply, userId: null, asOf: new Date().toISOString().slice(0, 10) });
    console.log(`${apply ? 'نُفّذ' : 'فحص'}: ${apply ? rep.appliedEntries : rep.rows.filter((x) => !x.alreadyMigrated).length} قيد ترحيل`);
    if (!apply) { await c.query('ROLLBACK'); console.log('(فحص فقط — لم يُكتب شيء). للتنفيذ: --apply'); return; }

    // ===== التحقق بعد التنفيذ داخل نفس المعاملة (يتراجع تلقائياً عند أي اختلاف) =====
    for (const u of EXPECT.customers) expectEq('رصيد ' + u.name + ' بعد', await net(c, ['GL_AR', 'GL_CUSTOMER_ADVANCES'], u.id), u.after);
    expectEq('حساب 1104 بعد', await net(c, ['GL_CHECKS_RECEIVABLE']), EXPECT.gl1104);
    expectEq('حساب 2195 بعد', await net(c, ['GL_CHECKS_PENDING_CUSTOMER', 'GL_CHECKS_PENDING']), 0);
    expectEq('حساب 2196 بعد', await net(c, ['GL_CUSTOMER_ADVANCES']), EXPECT.advancesAfter);
    const legacyAfter = await legacyCredits(c);
    for (const [k, v] of legacyBefore) { if (k.startsWith('f9474d50')) continue; if (legacyAfter.get(k) !== v) problems.push(`رصيد دائن سابق تغيّر: ${k} ${v} → ${legacyAfter.get(k)}`); }
    const tb1 = await trial(c);
    if (tb1.d !== tb1.k) problems.push(`الميزان غير متوازن بعد التنفيذ: ${tb1.d} ≠ ${tb1.k}`);
    const dup = await c.query(`SELECT source_id FROM journal_entries WHERE company_id=$1 AND source_type='CHEQUE_POLICY_V2_MIGRATION' GROUP BY 1 HAVING count(*)>1`, [EGYPT]);
    if (dup.rows.length) problems.push('قيود مكررة');
    const entries = await c.query<{ id: string }>(
      `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type IN ('CHEQUE_POLICY_V2_MIGRATION','CUSTOMER_ADVANCE_RECLASS') AND created_at >= now() - interval '5 minutes' ORDER BY created_at`, [EGYPT]);
    if (problems.length) { await c.query('ROLLBACK'); console.log('تراجع تلقائي:'); for (const p of problems) console.log('  ✗', p); process.exitCode = 3; return; }
    await insertAuditLog(c, { companyId: EGYPT, userId: null, action: AUDIT_ACTION, entityType: 'company', entityId: EGYPT,
      details: { approvedBy: 'نبيل (المالك) — موافقة 2026-12-23 بعد اعتماد المحاسب', cheques: EXPECT.cheques, entryIds: entries.rows.map((x) => x.id), trialBalance: tb1 } } as never);
    await c.query('COMMIT');
    console.log('تم التنفيذ بنجاح. قيود:', entries.rows.length, '| الميزان:', JSON.stringify(tb1));
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    console.error('خطأ — تراجع كامل:', e instanceof Error ? e.message : e);
    process.exitCode = 1;
  } finally { c.release(); await pool.end(); }
}
void main();
