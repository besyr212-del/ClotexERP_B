import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('C-097: منع إنشاء مصروف تشغيلي جديد من خزينة الشيكات (CHECKS) بلا أي أثر، مع بقاء النقدية والبنك والمحفظة وإلغاء المصروف التاريخي شغّالة', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c097_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });

    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    const co = randomUUID(), adm = randomUUID();
    const checksId = randomUUID(), cashId = randomUUID(), bankId = randomUUID(), walletId = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','فرع تركيا',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q(
      `INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind,is_active)
       VALUES ($1,$5,'CHK','خزينة الشيكات','USD',5000,'CHECKS',true),
              ($2,$5,'C1','صندوق نقدي','USD',500,'CASH',true),
              ($3,$5,'B1','بنك تجريبي','USD',500,'BANK',true),
              ($4,$5,'W1','محفظة إلكترونية','USD',500,'WALLET',true)`,
      [checksId, cashId, bankId, walletId, co],
    );
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C097' } as never);
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const headers = { authorization: `Bearer ${token}` };

    const raw = (method: 'GET' | 'POST', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers, ...(payload !== undefined ? { payload: payload as never } : {}) });
    const call = async (method: 'GET' | 'POST', path: string, payload?: unknown) => {
      const r = await raw(method, path, payload);
      assert.ok(r.statusCode >= 200 && r.statusCode < 300, `${method} ${path} (${r.statusCode}): ${r.body}`);
      return r.json().data;
    };

    const cats = (await call('GET', '/api/expenses/categories')) as Array<{ id: string; gl_account_id: string }>;
    const catId = cats[0].id;
    const catGlId = (await q('SELECT gl_account_id FROM expense_categories WHERE id=$1', [catId]))[0].gl_account_id as string;

    // 1) محاولة صرف مصروف تشغيلي من خزينة الشيكات (CHECKS): رفض 400 برسالة واضحة وبلا أي أثر في القاعدة أو الأرصدة أو ترقيم السندات
    const badRes = await raw('POST', '/api/expenses', {
      expenseDate: '2026-12-28',
      categoryId: catId,
      cashboxId: checksId,
      amount: 120,
      currencyCode: 'USD',
      description: 'محاولة مصروف من خزينة الشيكات',
    });
    assert.equal(badRes.statusCode, 400, badRes.body);
    assert.match(String(badRes.json().message), /خزينة الشيكات/);
    assert.equal((await q('SELECT count(*)::int AS n FROM operating_expenses WHERE company_id=$1', [co]))[0].n, 0);
    assert.equal((await q('SELECT count(*)::int AS n FROM cashbox_movements WHERE company_id=$1', [co]))[0].n, 0);
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [checksId]))[0].current_balance), 5000);

    // 2) الصناديق المسموحة (CASH, BANK, WALLET) تعمل كما هي (وأول رقم متسلسل يبدأ من EX000001 دون استهلاك رقم فاشل)
    const expCash = await call('POST', '/api/expenses', {
      expenseDate: '2026-12-28',
      categoryId: catId,
      cashboxId: cashId,
      amount: 50,
      currencyCode: 'USD',
      description: 'مصروف نقدي',
    });
    assert.equal(expCash.expense_no, 'EX000001');
    const expBank = await call('POST', '/api/expenses', {
      expenseDate: '2026-12-28',
      categoryId: catId,
      cashboxId: bankId,
      amount: 60,
      currencyCode: 'USD',
      description: 'مصروف بنكي',
    });
    assert.equal(expBank.expense_no, 'EX000002');
    const expWallet = await call('POST', '/api/expenses', {
      expenseDate: '2026-12-28',
      categoryId: catId,
      cashboxId: walletId,
      amount: 70,
      currencyCode: 'USD',
      description: 'مصروف محفظة',
    });
    assert.equal(expWallet.expense_no, 'EX000003');
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [cashId]))[0].current_balance), 450);
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [bankId]))[0].current_balance), 440);
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [walletId]))[0].current_balance), 430);

    // 3) مصروف تاريخي قديم كان محفوظاً على خزينة الشيكات قبل هذا المنع: إلغاؤه يبقى مسموحاً ويعيد الرصيد ويعكس قيده
    const histExpId = randomUUID(), histMovId = randomUUID(), histJeId = randomUUID();
    const gl1104 = (await q("SELECT id FROM gl_accounts WHERE company_id=$1 AND code='1104'", [co]))[0].id as string;
    await q(`UPDATE cashboxes SET current_balance = 4900 WHERE id=$1`, [checksId]);
    await q(
      `INSERT INTO cashbox_movements (id, company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code, exchange_rate_to_usd, amount_usd, balance_after, source_type, source_id, source_no, description)
       VALUES ($1,$2,$3,'MOV-HIST-97','PAYMENT','OUT',100,'USD',1,100,4900,'OPERATING_EXPENSE',$4,'EX-OLD-97','مصروف تاريخي')`,
      [histMovId, co, checksId, histExpId],
    );
    await q(
      `INSERT INTO journal_entries (id, company_id, entry_no, entry_date, description, source_type, source_id, status)
       VALUES ($1,$2,'JE-HIST-97','2026-12-01','مصروف تاريخي','OPERATING_EXPENSE',$3,'POSTED')`,
      [histJeId, co, histExpId],
    );
    await q(
      `INSERT INTO journal_lines (entry_id, company_id, line_no, gl_account_id, debit, credit, currency_code, cashbox_id)
       VALUES ($1,$2,1,$3,100,0,'USD',NULL),
              ($1,$2,2,$4,0,100,'USD',$5)`,
      [histJeId, co, catGlId, gl1104, checksId],
    );
    await q(
      `INSERT INTO operating_expenses (id, company_id, expense_no, expense_date, category_id, cashbox_id, amount, currency_code, exchange_rate_to_usd, amount_usd, description, status, journal_entry_id, cashbox_movement_id)
       VALUES ($1,$2,'EX-OLD-97','2026-12-01',$3,$4,100,'USD',1,100,'مصروف تاريخي','CONFIRMED',$5,$6)`,
      [histExpId, co, catId, checksId, histJeId, histMovId],
    );

    const cancelled = await call('POST', `/api/expenses/${histExpId}/cancel`, { reason: 'إلغاء مصروف تاريخي خاطئ من الشيكات' });
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [checksId]))[0].current_balance), 5000);
    const gl1104Net = (await q(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::float AS net
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id AND je.status='POSTED'
        WHERE jl.company_id=$1 AND jl.gl_account_id=$2`,
      [co, gl1104],
    ))[0].net;
    assert.equal(gl1104Net, 0);
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
