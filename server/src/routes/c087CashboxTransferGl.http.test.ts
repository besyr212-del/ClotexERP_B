import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('C-087: مناقلة الصناديق ترحّل قيداً متوازناً عند اختلاف حساب الأستاذ وتعكسه عند الإلغاء مع احترام قفل الفترة وسياسة العملة', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const schema = 'c087_' + randomUUID().replaceAll('-', '');

  const setupClient = new pg.Client({ connectionString: url.href });
  await setupClient.connect();
  try {
    await setupClient.query(`CREATE SCHEMA ${schema}`);
    await setupClient.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await setupClient.query(await readFile(new URL(file, dir), 'utf8'));
    }
  } finally {
    await setupClient.end();
  }

  const pool = new pg.Pool({
    connectionString: url.href,
    max: 4,
    options: `-c search_path=${schema},public`,
  });
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  setPoolOverrideForTests(pool as never);

  try {
    const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { setPeriodLock } = await import('../services/accountingPeriodLockService.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    // فرع تركيا (USD) + فرع مصر (EGP)
    const coTr = randomUUID(), admTr = randomUUID();
    const coEg = randomUUID(), admEg = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','تركيا',true,'USD'),($2,'EG','مصر',true,'EGP')", [coTr, coEg]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$3,'admtr','x','admin',true),($2,$4,'admeg','x','admin',true)", [admTr, admEg, coTr, coEg]);
    await setCompanyActivationStatus(pool as never, coTr, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C087T' } as never);
    await setCompanyActivationStatus(pool as never, coEg, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C087E' } as never);

    const tokTr = signAuthToken({ sub: admTr, companyId: coTr, username: 'admtr', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokEg = signAuthToken({ sub: admEg, companyId: coEg, username: 'admeg', role: 'admin', permissions: [], isPlatformAdmin: false });

    const raw = (token: string, method: 'GET' | 'POST', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
    const call = async (token: string, method: 'GET' | 'POST', path: string, payload?: unknown) => {
      const r = await raw(token, method, path, payload);
      assert.ok(r.statusCode >= 200 && r.statusCode < 300, `${method} ${path} (${r.statusCode}): ${r.body}`);
      return r.json().data;
    };

    const cashUsd1 = randomUUID(), cashUsd2 = randomUUID(), bankUsd = randomUUID(), walletUsd = randomUUID();
    const cashTry = randomUUID(), bankTry = randomUUID();
    await q(
      `INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind,is_active)
       VALUES ($1,$7,'CU1','صندوق دولار 1','USD',500,'CASH',true),
              ($2,$7,'CU2','صندوق دولار 2','USD',200,'CASH',true),
              ($3,$7,'BU1','بنك دولار','USD',1000,'BANK',true),
              ($4,$7,'WU1','محفظة دولار','USD',100,'WALLET',true),
              ($5,$7,'CT1','صندوق ليرة','TRY',2000,'CASH',true),
              ($6,$7,'BT1','بنك ليرة','TRY',500,'BANK',true)`,
      [cashUsd1, cashUsd2, bankUsd, walletUsd, cashTry, bankTry, coTr],
    );
    await q(
      "INSERT INTO exchange_rates(company_id,currency_code,currency_name_ar,exchange_rate_to_usd,is_active) VALUES ($1,'TRY','ليرة تركية',40,true)",
      [coTr],
    );

    const cashEgp = randomUUID(), bankEgp = randomUUID();
    await q(
      `INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind,is_active)
       VALUES ($1,$3,'CE1','صندوق جنيه','EGP',5000,'CASH',true),
              ($2,$3,'BE1','بنك جنيه','EGP',1000,'BANK',true)`,
      [cashEgp, bankEgp, coEg],
    );
    // حتى مع وجود سعر صرف للعرض في مصر (50)، السياسة تمنع تحويل الجنيه إلى دولار في الأستاذ
    await q(
      "INSERT INTO exchange_rates(company_id,currency_code,currency_name_ar,exchange_rate_to_usd,is_active) VALUES ($1,'EGP','جنيه مصري',50,true)",
      [coEg],
    );

    const getBal = async (id: string) => Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [id]))[0].current_balance);

    // 1) نقدية (1101) -> بنك (1102) بمبلغ 50 USD: قيد متوازن مع cashbox_id وتاريخ المناقلة، ثم إلغاء يعكسه تماماً
    const tr1 = await call(tokTr, 'POST', '/api/cashbox-transfers', {
      transferDate: '2026-12-26',
      fromCashboxId: cashUsd1,
      toCashboxId: bankUsd,
      amount: 50,
      currencyCode: 'USD',
    });
    await call(tokTr, 'POST', `/api/cashbox-transfers/${tr1.id}/confirm`);
    assert.equal(await getBal(cashUsd1), 450);
    assert.equal(await getBal(bankUsd), 1050);

    const gl1 = await q(
      `SELECT je.entry_date::text AS entry_date, ga.code, jl.debit::float AS dr, jl.credit::float AS cr,
              jl.currency_code, jl.cashbox_id
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='CASHBOX_TRANSFER' AND je.source_id=$2
        ORDER BY ga.code ASC`,
      [coTr, tr1.id],
    );
    assert.equal(gl1.length, 2);
    assert.equal(gl1[0].code, '1101');
    assert.equal(gl1[0].cr, 50);
    assert.equal(gl1[0].cashbox_id, cashUsd1);
    assert.equal(gl1[0].currency_code, 'USD');
    assert.equal(gl1[0].entry_date, '2026-12-26');
    assert.equal(gl1[1].code, '1102');
    assert.equal(gl1[1].dr, 50);
    assert.equal(gl1[1].cashbox_id, bankUsd);

    await call(tokTr, 'POST', `/api/cashbox-transfers/${tr1.id}/void`);
    assert.equal(await getBal(cashUsd1), 500);
    assert.equal(await getBal(bankUsd), 1000);
    const net1 = await q(
      `SELECT ga.code, SUM(jl.debit - jl.credit)::float AS net
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_id=$2
        GROUP BY ga.code ORDER BY ga.code`,
      [coTr, tr1.id],
    );
    assert.deepEqual(net1.map((r) => [r.code, r.net]), [['1101', 0], ['1102', 0]]);

    // 2) نقدية -> نقدية (نفس حساب الأستاذ 1101): لا ينشأ أي قيد عند التأكيد ولا عند الإلغاء
    const trSame = await call(tokTr, 'POST', '/api/cashbox-transfers', {
      transferDate: '2026-12-26',
      fromCashboxId: cashUsd1,
      toCashboxId: cashUsd2,
      amount: 30,
      currencyCode: 'USD',
    });
    await call(tokTr, 'POST', `/api/cashbox-transfers/${trSame.id}/confirm`);
    assert.equal(
      (await q('SELECT COUNT(*)::int AS c FROM journal_entries WHERE company_id=$1 AND source_id=$2', [coTr, trSame.id]))[0].c,
      0,
      'مناقلة بين صندوقين على نفس حساب الأستاذ لا تنشئ قيداً',
    );
    await call(tokTr, 'POST', `/api/cashbox-transfers/${trSame.id}/void`);
    assert.equal(
      (await q('SELECT COUNT(*)::int AS c FROM journal_entries WHERE company_id=$1 AND source_id=$2', [coTr, trSame.id]))[0].c,
      0,
    );

    // 3) تأكيد مزدوج بالتوازي: قيد واحد وحركة واحدة فقط
    const trRace = await call(tokTr, 'POST', '/api/cashbox-transfers', {
      transferDate: '2026-12-26',
      fromCashboxId: cashUsd1,
      toCashboxId: walletUsd,
      amount: 40,
      currencyCode: 'USD',
    });
    const [rA, rB] = await Promise.all([
      raw(tokTr, 'POST', `/api/cashbox-transfers/${trRace.id}/confirm`),
      raw(tokTr, 'POST', `/api/cashbox-transfers/${trRace.id}/confirm`),
    ]);
    const statuses = [rA.statusCode, rB.statusCode].sort();
    assert.deepEqual(statuses, [200, 400], `rA=${rA.body} rB=${rB.body}`);
    assert.equal(await getBal(cashUsd1), 460);
    assert.equal(await getBal(walletUsd), 140);
    assert.equal(
      (await q("SELECT COUNT(*)::int AS c FROM journal_entries WHERE company_id=$1 AND source_type='CASHBOX_TRANSFER' AND source_id=$2", [coTr, trRace.id]))[0].c,
      1,
    );

    // 4) فترة محاسبية مقفلة: يُرفض التأكيد (409) ولا تتحرك الصناديق ولا تنشأ حركة صندوق
    const trLocked = await call(tokTr, 'POST', '/api/cashbox-transfers', {
      transferDate: '2026-11-15',
      fromCashboxId: cashUsd1,
      toCashboxId: bankUsd,
      amount: 25,
      currencyCode: 'USD',
    });
    await setPeriodLock(pool, coTr, admTr, { lockedThrough: '2026-11-30', reason: 'إقفال شهر 11' });
    const resLocked = await raw(tokTr, 'POST', `/api/cashbox-transfers/${trLocked.id}/confirm`);
    assert.equal(resLocked.statusCode, 409, resLocked.body);
    assert.equal(await getBal(cashUsd1), 460, 'لم يتحرك الصندوق المصدر عند قفل الفترة');
    assert.equal(await getBal(bankUsd), 1000, 'لم يتحرك البنك عند قفل الفترة');
    assert.equal(
      (await q('SELECT COUNT(*)::int AS c FROM cashbox_movements WHERE company_id=$1 AND source_id=$2', [coTr, trLocked.id]))[0].c,
      0,
    );

    // 5) عملة EGP في فرع مصر (nativeLedgerPolicy => يُرحّل 500 EGP بالجنيه دون تحويل للدولار) + عملة TRY في تركيا (محوّلة وبلا تحويل)
    const trEgp = await call(tokEg, 'POST', '/api/cashbox-transfers', {
      transferDate: '2026-12-26',
      fromCashboxId: cashEgp,
      toCashboxId: bankEgp,
      amount: 500,
      currencyCode: 'EGP',
    });
    await call(tokEg, 'POST', `/api/cashbox-transfers/${trEgp.id}/confirm`);
    const glEgp = await q(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr, jl.currency_code
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='CASHBOX_TRANSFER' AND je.source_id=$2
        ORDER BY ga.code`,
      [coEg, trEgp.id],
    );
    assert.deepEqual(glEgp.map((x) => [x.code, x.dr, x.cr, x.currency_code]), [
      ['1101', 0, 500, 'EGP'],
      ['1102', 500, 0, 'EGP'],
    ]);

    const trTryConv = await call(tokTr, 'POST', '/api/cashbox-transfers', {
      transferDate: '2026-12-26',
      fromCashboxId: cashTry,
      toCashboxId: bankTry,
      amount: 400,
      currencyCode: 'TRY',
    });
    await call(tokTr, 'POST', `/api/cashbox-transfers/${trTryConv.id}/confirm`);
    const glTryConv = await q(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr, jl.currency_code
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='CASHBOX_TRANSFER' AND je.source_id=$2
        ORDER BY ga.code`,
      [coTr, trTryConv.id],
    );
    assert.deepEqual(glTryConv.map((x) => [x.code, x.dr, x.cr, x.currency_code]), [
      ['1101', 0, 10, 'USD'],
      ['1102', 10, 0, 'USD'],
    ]);

    const trTryNative = await call(tokTr, 'POST', '/api/cashbox-transfers', {
      transferDate: '2026-12-26',
      fromCashboxId: cashTry,
      toCashboxId: bankTry,
      amount: 400,
      currencyCode: 'TRY',
      convertToUsd: false,
    });
    await call(tokTr, 'POST', `/api/cashbox-transfers/${trTryNative.id}/confirm`);
    const glTryNative = await q(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr, jl.currency_code
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='CASHBOX_TRANSFER' AND je.source_id=$2
        ORDER BY ga.code`,
      [coTr, trTryNative.id],
    );
    assert.deepEqual(glTryNative.map((x) => [x.code, x.dr, x.cr, x.currency_code]), [
      ['1101', 0, 400, 'TRY'],
      ['1102', 400, 0, 'TRY'],
    ]);

    // 6) مناقلة قديمة مؤكدة قبل التحديث (بلا قيد في الأستاذ): تُلغى بسلاسة بلا إنشاء قيد عكسي
    const legacyId = randomUUID();
    await q(
      `INSERT INTO cashbox_transfers (id, company_id, transfer_no, transfer_date, from_cashbox_id, to_cashbox_id, amount, currency_code, exchange_rate_to_usd, amount_usd, status, confirmed_at)
       VALUES ($1,$2,'TRF-LEGACY','2026-12-26',$3,$4,20,'USD',1,20,'CONFIRMED',now())`,
      [legacyId, coTr, cashUsd1, bankUsd],
    );
    await q('UPDATE cashboxes SET current_balance = current_balance - 20 WHERE id=$1', [cashUsd1]);
    await q('UPDATE cashboxes SET current_balance = current_balance + 20 WHERE id=$1', [bankUsd]);
    await call(tokTr, 'POST', `/api/cashbox-transfers/${legacyId}/void`);
    assert.equal(await getBal(cashUsd1), 460);
    assert.equal(await getBal(bankUsd), 1000);
    assert.equal(
      (await q('SELECT COUNT(*)::int AS c FROM journal_entries WHERE company_id=$1 AND source_id=$2', [coTr, legacyId]))[0].c,
      0,
      'إلغاء مناقلة قديمة بلا قيد لا ينشئ قيداً عكسياً',
    );
  } finally {
    setPoolOverrideForTests(null);
    await pool.end();
  }
});
