import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('C-088: المصروف التشغيلي يقيّد الدائن على حساب الأستاذ الموافق لنوع الصندوق (بنك 1102 / محفظة 1103 / نقدية 1101) ويعكس القديم كما كُتب', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const schema = 'c088_' + randomUUID().replaceAll('-', '');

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
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    const co = randomUUID(), adm = randomUUID();
    const cashId = randomUUID(), bankId = randomUUID(), walletId = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'SY','فرع تجريبي',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q(
      `INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind,is_active)
       VALUES ($1,$4,'C1','صندوق نقدي','USD',500,'CASH',true),
              ($2,$4,'B1','بنك تجريبي','USD',500,'BANK',true),
              ($3,$4,'W1','محفظة إلكترونية','USD',500,'WALLET',true)`,
      [cashId, bankId, walletId, co],
    );
    await setCompanyActivationStatus(pool as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C088' } as never);
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const headers = { authorization: `Bearer ${token}` };

    const call = async (method: 'GET' | 'POST', path: string, payload?: unknown) => {
      const r = await app.inject({ method, url: path, headers, ...(payload !== undefined ? { payload: payload as never } : {}) });
      assert.ok(r.statusCode >= 200 && r.statusCode < 300, `${method} ${path} (${r.statusCode}): ${r.body}`);
      return r.json().data;
    };

    const cats = (await call('GET', '/api/expenses/categories')) as Array<{ id: string; code: string }>;
    const catId = cats[0].id;

    const creditLineOf = async (expenseId: string) => {
      const rows = await q(
        `SELECT ga.code, jl.credit::float AS cr, jl.cashbox_id
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id
           JOIN gl_accounts ga ON ga.id = jl.gl_account_id
          WHERE je.company_id=$1 AND je.source_type='OPERATING_EXPENSE' AND je.source_id=$2 AND jl.credit > 0`,
        [co, expenseId],
      );
      assert.equal(rows.length, 1);
      return rows[0];
    };

    const glNet = async (code: string) => {
      const r = await q(
        `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::float AS net
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id AND je.status='POSTED'
           JOIN gl_accounts ga ON ga.id = jl.gl_account_id
          WHERE jl.company_id=$1 AND ga.code=$2`,
        [co, code],
      );
      return Math.round(Number(r[0]?.net ?? 0) * 100) / 100;
    };

    // 1) مصروف من البنك (50 USD): الدائن على 1102، ثم الإلغاء يعكس 1102 إلى صفر
    const expBank = await call('POST', '/api/expenses', {
      expenseDate: '2026-12-27',
      categoryId: catId,
      cashboxId: bankId,
      amount: 50,
      currencyCode: 'USD',
      description: 'مصروف بنكي',
    });
    const bankCr = await creditLineOf(expBank.id);
    assert.equal(bankCr.code, '1102');
    assert.equal(bankCr.cr, 50);
    assert.equal(bankCr.cashbox_id, bankId);
    assert.equal(await glNet('1102'), -50);
    assert.equal(await glNet('1101'), 0);

    await call('POST', `/api/expenses/${expBank.id}/cancel`, { reason: 'اختبار إلغاء مصروف بنكي' });
    assert.equal(await glNet('1102'), 0);
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [bankId]))[0].current_balance), 500);

    // 2) مصروف من المحفظة (30 USD): الدائن على 1103
    const expWallet = await call('POST', '/api/expenses', {
      expenseDate: '2026-12-27',
      categoryId: catId,
      cashboxId: walletId,
      amount: 30,
      currencyCode: 'USD',
      description: 'مصروف محفظة',
    });
    const walletCr = await creditLineOf(expWallet.id);
    assert.equal(walletCr.code, '1103');
    assert.equal(walletCr.cr, 30);
    assert.equal(walletCr.cashbox_id, walletId);
    await call('POST', `/api/expenses/${expWallet.id}/cancel`, { reason: 'اختبار إلغاء مصروف محفظة' });
    assert.equal(await glNet('1103'), 0);

    // 3) مصروف نقدي (25 USD): الدائن على 1101 كما كان
    const expCash = await call('POST', '/api/expenses', {
      expenseDate: '2026-12-27',
      categoryId: catId,
      cashboxId: cashId,
      amount: 25,
      currencyCode: 'USD',
      description: 'مصروف نقدي',
    });
    const cashCr = await creditLineOf(expCash.id);
    assert.equal(cashCr.code, '1101');
    assert.equal(cashCr.cr, 25);
    assert.equal(cashCr.cashbox_id, cashId);
    await call('POST', `/api/expenses/${expCash.id}/cancel`, { reason: 'اختبار إلغاء مصروف نقدي' });
    assert.equal(await glNet('1101'), 0);

    // 4) مصروف قديم من البنك كان مقيداً على 1101 قبل C-088: إلغاؤه يعكس القيد القديم على 1101 دون كسر التوازن
    const expLegacy = await call('POST', '/api/expenses', {
      expenseDate: '2026-12-27',
      categoryId: catId,
      cashboxId: bankId,
      amount: 40,
      currencyCode: 'USD',
      description: 'مصروف بنكي قديم',
    });
    const cash1101Id = (await q("SELECT id FROM gl_accounts WHERE company_id=$1 AND code='1101'", [co]))[0].id as string;
    await q(
      `UPDATE journal_lines SET gl_account_id=$1
        WHERE entry_id = (SELECT id FROM journal_entries WHERE company_id=$2 AND source_type='OPERATING_EXPENSE' AND source_id=$3)
          AND credit > 0`,
      [cash1101Id, co, expLegacy.id],
    );
    assert.equal(await glNet('1101'), -40);
    assert.equal(await glNet('1102'), 0);

    await call('POST', `/api/expenses/${expLegacy.id}/cancel`, { reason: 'إلغاء مصروف قديم' });
    assert.equal(await glNet('1101'), 0, 'القيد القديم على 1101 عُكس كما كُتب');
    assert.equal(await glNet('1102'), 0, 'لم ينشأ اختلال على 1102');
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [bankId]))[0].current_balance), 500);
  } finally {
    setPoolOverrideForTests(null);
    await pool.end();
  }
});
