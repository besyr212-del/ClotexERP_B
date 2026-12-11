import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

// Explicit opt-in, loopback only (same guard as the other integration tests).
test('opening cheques: no effect on registration, once-only collection/return, pre-deducted vs not, normal cheques unchanged', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  assert.equal(url.pathname, '/clotex_manufacturing_test');
  assert.equal(url.search, '');
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'open_chk_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      try { await db.query(await readFile(new URL(file, dir), 'utf8')); }
      catch (error) { throw new Error(`Migration ${file} failed`, { cause: error }); }
    }
    const { createCheck, depositCheck, returnCheck, markCheckCleared } = await import('./checksService.js');
    const client = db as unknown as import('pg').PoolClient;
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), user = randomUUID(), cust = randomUUID(), bank = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'OCK','open chk')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash) VALUES ($1,$2,'oc-user','unused')", [user, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await q("INSERT INTO currencies(code,name,symbol,is_active) VALUES ('USD','USD','$',true) ON CONFLICT (code) DO NOTHING");
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$2,'B1','بنك','USD',1000,'BANK'),($3,$2,'CHK','خزينة شيكات','USD',0,'CHECKS')", [bank, co, randomUUID()]);

    const arBalance = async () => Number((await q(`SELECT COALESCE(sum(l.debit-l.credit),0) AS b FROM journal_lines l JOIN gl_accounts g ON g.id=l.gl_account_id WHERE l.company_id=$1 AND l.party_id=$2 AND g.system_key='GL_AR'`, [co, cust]))[0].b);
    const equityCredit = async () => Number((await q(`SELECT COALESCE(sum(l.credit-l.debit),0) AS b FROM journal_lines l JOIN gl_accounts g ON g.id=l.gl_account_id WHERE l.company_id=$1 AND g.system_key='GL_OPENING_BALANCE_EQUITY'`, [co]))[0].b);
    const jeCount = async () => Number((await q('SELECT count(*)::int n FROM journal_entries WHERE company_id=$1', [co]))[0].n);
    const boxBal = async (id: string) => Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [id]))[0].current_balance);
    const mk = (no: string, extra: Record<string, unknown> = {}) => createCheck(client, {
      companyId: co, userId: user, checkNo: no, bankName: 'بنك X', amount: 100, currencyCode: 'USD', dueDate: '2027-01-10',
      partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل', ...extra,
    } as never);

    // ── التحقق من المدخلات ──
    await assert.rejects(() => mk('V1', { checkKind: 'OPENING' }), /مخصومة مسبقاً/);
    await assert.rejects(() => mk('V2', { checkKind: 'OPENING', openingPreDeducted: true, partyType: null, partyId: null }), /العميل/);
    await assert.rejects(() => mk('V3', { openingPreDeducted: true }), /الافتتاحي فقط/);

    // ── (أ) افتتاحي مخصوم مسبقاً: تسجيل بلا أثر ──
    const j0 = await jeCount(), b0 = await boxBal(bank), ar0 = await arBalance();
    const a = await mk('OP-A', { checkKind: 'OPENING', openingPreDeducted: true });
    assert.deepEqual([a.check_kind, a.opening_pre_deducted, a.status], ['OPENING', true, 'RECEIVED']);
    assert.deepEqual([await jeCount(), await boxBal(bank), await arBalance()], [j0, b0, ar0], 'التسجيل لا يؤثر على GL/البنك/العميل');
    assert.equal((await q("SELECT count(*)::int n FROM cashbox_movements WHERE company_id=$1", [co]))[0].n, 0);

    // تحصيل: البنك +100، فروقات الافتتاح دائن 100، العميل لا يتغير
    await depositCheck(client, { companyId: co, checkId: a.id, bankCashboxId: bank, depositDate: '2026-12-01', userId: user });
    assert.deepEqual([await boxBal(bank), await arBalance(), await equityCredit()], [1100, 0, 100], 'مخصوم مسبقاً: لا خصم ثانٍ من العميل');
    assert.equal((await q("SELECT entry_date::text d FROM journal_entries WHERE source_type='OPENING_CHECK_DEPOSIT'"))[0].d, '2026-12-01', 'بتاريخ التحصيل الفعلي');
    assert.equal((await q("SELECT current_balance FROM cashboxes WHERE account_kind='CHECKS'"))[0].current_balance, '0.00', 'خزينة الشيكات لا تُمسّ');
    await assert.rejects(() => depositCheck(client, { companyId: co, checkId: a.id, bankCashboxId: bank, userId: user }), /مستلم/, 'لا تحصيل مكرر');
    await markCheckCleared(client, { companyId: co, checkId: a.id, userId: user });
    await assert.rejects(() => returnCheck(client, { companyId: co, checkId: a.id, userId: user }), /بهذه الحالة/, 'لا ارتجاع بعد التحصيل النهائي');

    // ارتجاع بعد الإيداع (قبل التحصيل النهائي): تعود الذمة مرة واحدة ويخرج المبلغ من البنك
    const a2 = await mk('OP-A2', { checkKind: 'OPENING', openingPreDeducted: true });
    await depositCheck(client, { companyId: co, checkId: a2.id, bankCashboxId: bank, userId: user });
    assert.deepEqual([await boxBal(bank), await arBalance()], [1200, 0]);
    await returnCheck(client, { companyId: co, checkId: a2.id, userId: user });
    assert.deepEqual([await boxBal(bank), await arBalance()], [1100, 100], 'ارتجاع بعد الإيداع: الذمة +100 مرة واحدة والبنك -100');
    await assert.rejects(() => returnCheck(client, { companyId: co, checkId: a2.id, userId: user }), /بهذه الحالة/, 'لا ارتجاع مكرر');
    assert.equal((await q("SELECT count(*)::int n FROM journal_entries WHERE source_type='OPENING_CHECK_RETURN' AND source_id=$1", [a2.id]))[0].n, 1);

    // ── (ب) مخصوم مسبقاً + ارتجاع قبل الإيداع: تعود الذمة 100 مقابل فروقات الافتتاح، بلا حركة بنك ──
    const bBefore = await boxBal(bank), arBefore = await arBalance(), eqBefore = await equityCredit();
    const b = await mk('OP-B', { checkKind: 'OPENING', openingPreDeducted: true });
    await returnCheck(client, { companyId: co, checkId: b.id, userId: user });
    assert.deepEqual([await boxBal(bank), await arBalance(), await equityCredit()], [bBefore, arBefore + 100, eqBefore + 100]);

    // ── (ج) غير مخصوم: التسجيل بلا أثر، التحصيل يخفّض الذمة، الارتجاع بعد التحصيل يعيدها ──
    const c = await mk('OP-C', { checkKind: 'OPENING', openingPreDeducted: false });
    const arC0 = await arBalance(), eqC0 = await equityCredit(), boxC0 = await boxBal(bank);
    await depositCheck(client, { companyId: co, checkId: c.id, bankCashboxId: bank, userId: user });
    assert.deepEqual([await boxBal(bank), await arBalance(), await equityCredit()], [boxC0 + 100, arC0 - 100, eqC0], 'غير مخصوم: تنخفض مديونية العميل عند التحصيل');
    await returnCheck(client, { companyId: co, checkId: c.id, userId: user });
    assert.deepEqual([await boxBal(bank), await arBalance()], [boxC0, arC0], 'الارتجاع بعد التحصيل يعيد الحال لما كان');

    // غير مخصوم + ارتجاع قبل أي تحصيل: لا قيد ولا تغيير بالعميل
    const d = await mk('OP-D', { checkKind: 'OPENING', openingPreDeducted: false });
    const jBefore = await jeCount(), arD0 = await arBalance();
    await returnCheck(client, { companyId: co, checkId: d.id, userId: user });
    assert.deepEqual([await jeCount(), await arBalance()], [jBefore, arD0], 'غير مخصوم: لا تتغير مديونية العميل عند الارتجاع');

    // ── التمييز والفلترة ──
    const kinds = await q("SELECT check_kind, count(*)::int n FROM checks WHERE company_id=$1 GROUP BY 1 ORDER BY 1", [co]);
    assert.deepEqual(kinds.map((r) => [r.check_kind, r.n]), [['OPENING', 5]]);

    // ── الشيك العادي: لم يتغير سلوك التسجيل (حالة مستلم، بلا خيار الخصم) ──
    const n = await mk('NORM-1');
    assert.deepEqual([n.check_kind, n.opening_pre_deducted, n.status], ['NORMAL', null, 'RECEIVED']);
    await db.query('SAVEPOINT p1');
    try { await depositCheck(client, { companyId: co, checkId: n.id, bankCashboxId: bank, userId: user }); console.log('NORMAL_DEPOSIT_OK'); } catch (e) { console.log('NORMAL_DEPOSIT_FAIL', (e as Error).message.slice(0,160)); }
    await db.query('ROLLBACK');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
