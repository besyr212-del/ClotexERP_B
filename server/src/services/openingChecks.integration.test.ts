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

    // ── دورة الشيك العادي (ترحيل 234): الأثر على كشف العميل والبنك وحساب 1104 قبل/بعد كل مرحلة ──
    const { postVoucherToGl } = await import('./glPostingService.js');
    const chkBoxId = (await q("SELECT id FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS'", [co]))[0].id as string;
    const chkBox = async () => Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [chkBoxId]))[0].current_balance);
    const gl1104 = async () => Number((await q(`SELECT COALESCE(sum(l.debit-l.credit),0) AS b FROM journal_lines l JOIN gl_accounts g ON g.id=l.gl_account_id WHERE l.company_id=$1 AND g.code='1104'`, [co]))[0].b);
    const glBank = async () => Number((await q(`SELECT COALESCE(sum(l.debit-l.credit),0) AS b FROM journal_lines l WHERE l.company_id=$1 AND l.cashbox_id=$2`, [co, bank]))[0].b);
    const snap = async () => ({ ar: await arBalance(), g: await gl1104(), gb: await glBank(), bb: await boxBal(bank), cb: await chkBox(), je: await jeCount() });
    // شيك مستلم بسند قبض (تُخصم قيمته من العميل عند الاستلام: مدين 1104 / دائن ذمم)
    let vseq = 0;
    const voucherCheck = async (no: string) => {
      const vid = randomUUID(), vl = randomUUID();
      await q("INSERT INTO vouchers(id,company_id,voucher_no,voucher_type,party_type,party_id,party_name,amount,currency_code,payment_method,status) VALUES ($1,$2,$3,'RECEIPT','CUSTOMER',$4,'عميل',100,'USD','OTHER','CONFIRMED')", [vid, co, `V-${no}-${++vseq}`, cust]);
      await q("INSERT INTO voucher_lines(id,company_id,voucher_id,cashbox_id,payment_method,amount,currency_code) VALUES ($1,$2,$3,$4,'CHECK',100,'USD')", [vl, co, vid, chkBoxId]);
      await postVoucherToGl(client, { companyId: co, voucherId: vid, voucherNo: `V-${no}`, voucherDate: '2026-12-01', voucherType: 'RECEIPT', cashboxLines: [{ cashboxId: chkBoxId, amountUsd: 100 }], currencyCode: 'USD', partyType: 'CUSTOMER', partyId: cust, description: null, userId: user });
      await q('UPDATE cashboxes SET current_balance=current_balance+100 WHERE id=$1', [chkBoxId]);
      return mk(no, { sourceVoucherLineId: vl });
    };

    // (أ) شيك بسند (السياسة المعتمدة): الاستلام والإيداع بلا أثر على الذمة؛ التحصيل الفعلي ينقل 1104→البنك ويخفّض الذمة
    const base = await snap();
    const va = await voucherCheck('NV-A');
    const rcv = await snap();
    assert.deepEqual([rcv.ar, rcv.g, rcv.cb], [base.ar - 100, base.g + 100, base.cb + 100], 'CHEQUE_POLICY_V2 الاستلام بسند: الذمة -100 فوراً و1104 +100');
    await depositCheck(client, { companyId: co, checkId: va.id, bankCashboxId: bank, depositDate: '2026-12-02', userId: user });
    assert.deepEqual(await snap(), rcv, 'إيداع شيك بسند: لا أثر محاسبي ولا حركة صندوق (تحت التحصيل)');
    await assert.rejects(() => depositCheck(client, { companyId: co, checkId: va.id, bankCashboxId: bank, userId: user }), /مستلم/, 'لا إيداع مكرر');
    await markCheckCleared(client, { companyId: co, checkId: va.id, userId: user });
    const dep = await snap();
    assert.deepEqual([dep.ar, dep.g, dep.cb, dep.bb, dep.gb], [rcv.ar, base.g, base.cb, rcv.bb + 100, rcv.gb + 100], 'التحصيل: نقل 1104→البنك بلا أي أثر ثانٍ على الذمة');
    await assert.rejects(() => markCheckCleared(client, { companyId: co, checkId: va.id, userId: user }), /مودَع/, 'لا تحصيل مكرر');

    // مودَع ولم يُحصَّل ثم ارتدّ: الذمة لا تتأثر (لم تتأثر أصلاً)، يخرج الشيك من 1104/خزينة الشيكات، لا يمس البنك
    const va2 = await voucherCheck('NV-A2');
    await depositCheck(client, { companyId: co, checkId: va2.id, bankCashboxId: bank, userId: user });
    const d2 = await snap();
    await returnCheck(client, { companyId: co, checkId: va2.id, userId: user });
    const r2 = await snap();
    assert.deepEqual([r2.ar, r2.bb, r2.gb, r2.g, r2.cb], [d2.ar + 100, d2.bb, d2.gb, d2.g - 100, d2.cb - 100], 'ارتجاع شيك بسند بعد الإيداع وقبل التحصيل: تعود الذمة +100، والبنك لا يتأثر');
    await assert.rejects(() => returnCheck(client, { companyId: co, checkId: va2.id, userId: user }), /بهذه الحالة/, 'لا ارتجاع مكرر');

    // (ب) شيك بسند ارتدّ قبل الإيداع: تعود الذمة ويخرج من 1104 وخزينة الشيكات
    const bq0 = await snap();
    const vb = await voucherCheck('NV-B');
    await returnCheck(client, { companyId: co, checkId: vb.id, userId: user });
    const b1 = await snap();
    assert.deepEqual([b1.ar, b1.g, b1.cb, b1.bb], [bq0.ar, bq0.g, bq0.cb, bq0.bb], 'ارتجاع بسند قبل الإيداع: كل شيء يعود لما كان');

    // (ج) شيك مسجَّل مباشرة (لم تُخصم قيمته): التسجيل والإيداع بلا أثر؛ التحصيل الفعلي وحده يخفّض الذمة ويزيد البنك
    const c0 = await snap();
    const nc = await mk('NORM-C');
    assert.deepEqual(await snap(), c0, 'تسجيل شيك بلا سند: لا أثر');
    await depositCheck(client, { companyId: co, checkId: nc.id, bankCashboxId: bank, depositDate: '2026-12-03', userId: user });
    assert.deepEqual(await snap(), c0, 'إيداع شيك بلا سند: لا أثر على العميل ولا البنك (تحت التحصيل)');
    await markCheckCleared(client, { companyId: co, checkId: nc.id, userId: user });
    const c1 = await snap();
    assert.deepEqual([c1.ar, c1.g, c1.cb, c1.bb, c1.gb], [c0.ar - 100, c0.g, c0.cb, c0.bb + 100, c0.gb + 100], 'تحصيل شيك بلا سند: الذمة -100 والبنك +100، و1104 وخزينة الشيكات بلا مساس');
    // ارتداد بعد التحصيل النهائي: تعود الذمة ويخرج المبلغ من البنك، ولا ارتداد ثانٍ
    await returnCheck(client, { companyId: co, checkId: nc.id, userId: user });
    const c2 = await snap();
    assert.deepEqual([c2.ar, c2.bb, c2.gb, c2.g, c2.cb], [c1.ar + 100, c1.bb - 100, c1.gb - 100, c1.g, c1.cb], 'ارتداد بعد التحصيل: الذمة +100 والبنك -100');
    await assert.rejects(() => returnCheck(client, { companyId: co, checkId: nc.id, userId: user }), /بهذه الحالة/, 'لا ارتداد ثانٍ');
    // شيك بلا سند مودَع ثم ارتدّ قبل التحصيل: لا أثر إطلاقاً
    const ne = await mk('NORM-E');
    const e0 = await snap();
    await depositCheck(client, { companyId: co, checkId: ne.id, bankCashboxId: bank, userId: user });
    await returnCheck(client, { companyId: co, checkId: ne.id, userId: user });
    assert.deepEqual(await snap(), e0, 'مودَع ثم مرتجع قبل التحصيل (بلا سند): لا أثر');

    // (د) شيك بلا سند ارتدّ قبل الإيداع: لا قيد ولا حركة ولا زيادة مديونية
    const d0 = await snap();
    const nd = await mk('NORM-D');
    await returnCheck(client, { companyId: co, checkId: nd.id, userId: user });
    assert.deepEqual(await snap(), d0, 'ارتجاع قبل التحصيل لشيك لم تُخصم قيمته: لا يزيد مديونية العميل ولا أي أثر');
    assert.equal((await q("SELECT count(*)::int n FROM journal_entries WHERE source_type IN ('CHECK_DEPOSIT','CHECK_RETURN') AND source_id=$1", [nc.id]))[0].n, 2);
    await db.query('ROLLBACK');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
