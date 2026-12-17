import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** الأرصدة الافتتاحية: عميل/مورد/صندوق/GL/مخزون — قيود حقيقية، بلا تكرار، تصحيح بالصلاحية، وميزان مراجعة متوازن. */
test('opening balances: journal-linked, no duplicates, statements/balances/trial balance agree, correction needs permission', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'ob_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), adm = randomUUID(), cust = randomUUID(), sup = randomUUID(), wh = randomUUID(), item = randomUUID(), plain = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,'plain','x','accountant',true,'CUSTOM')", [plain, co]);
    for (const c of ['p:finance.ledger.view', 'p:finance.ledger.create']) {
      await q('INSERT INTO user_permission_grants(user_id, company_id, permission_code, granted_by) VALUES ($1,$2,$3,$4)', [plain, co, c, adm]);
    }
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','زبون')", [cust, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [sup, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','مستودع')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'F1','قماش')", [item, co]);
    await q("INSERT INTO currencies(code,name) VALUES ('TRY','ليرة') ON CONFLICT DO NOTHING");
    for (let i = 1; i <= 2; i++) {
      await q(`INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,unit_cost,currency_code,status) VALUES ($1,$2,$3,$4,100,2.5,'USD','AVAILABLE')`, [co, `B${i}`, item, wh]);
    }
    await q(`INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,'B3',$2,$3,50,'AVAILABLE')`, [co, item, wh]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const plainTok = signAuthToken({ sub: plain, companyId: co, username: 'plain', role: 'accountant', permissions: [], isPlatformAdmin: false });
    const call = (method: 'GET' | 'POST', path: string, token: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const OB = '/api/finance/opening-balances';

    // عميل: عليه 1000 USD و500 TRY (عملتان مستقلتان)
    const c1 = await call('POST', OB, tok, { kind: 'CUSTOMER', subjectId: cust, currencyCode: 'USD', amount: 1000, side: 'DEBIT', asOfDate: '2026-01-01' });
    assert.equal(c1.statusCode, 201, c1.body);
    const c2 = await call('POST', OB, tok, { kind: 'CUSTOMER', subjectId: cust, currencyCode: 'TRY', amount: 500, side: 'DEBIT', asOfDate: '2026-01-01' });
    assert.equal(c2.statusCode, 201, c2.body);
    // تكرار نفس العميل/العملة مرفوض
    const dup = await call('POST', OB, tok, { kind: 'CUSTOMER', subjectId: cust, currencyCode: 'USD', amount: 1, side: 'DEBIT', asOfDate: '2026-01-01' });
    assert.equal(dup.statusCode, 409, dup.body);
    // مورد: له علينا 700 USD
    const s1 = await call('POST', OB, tok, { kind: 'SUPPLIER', subjectId: sup, currencyCode: 'USD', amount: 700, side: 'CREDIT', asOfDate: '2026-01-01' });
    assert.equal(s1.statusCode, 201, s1.body);

    // كشف حساب المورد والأرصدة يقرآن القيد
    const { getPartyBalances } = await import('../services/partyBalancesService.js');
    const sb = await getPartyBalances(await (await import('../db/pool.js')).getPool() as never, co, 'SUPPLIER', {} as never);
    const supRow = sb.rows.find((r: { id: string }) => r.id === sup);
    assert.equal(supRow?.currencies.find((c: { currency: string }) => c.currency === 'USD')?.balance, 700);
    const cb = await getPartyBalances(await (await import('../db/pool.js')).getPool() as never, co, 'CUSTOMER', {} as never);
    const custRow = cb.rows.find((r: { id: string }) => r.id === cust);
    assert.equal(custRow?.currencies.find((c: { currency: string }) => c.currency === 'TRY')?.balance, 500);

    // صندوق: إنشاؤه برصيد افتتاحي يُنشئ قيد GL مرة واحدة
    const cbx = await call('POST', '/api/cashboxes', tok, { code: 'CB1', name: 'صندوق', currencyCode: 'USD', openingBalance: 300, accountKind: 'CASH' });
    assert.equal(cbx.statusCode, 201, cbx.body);
    const cbId = JSON.parse(cbx.body).data.id as string;
    const dupCb = await call('POST', OB, tok, { kind: 'CASHBOX', subjectId: cbId, currencyCode: 'USD', amount: 300, side: 'DEBIT', asOfDate: '2026-01-01' });
    assert.equal(dupCb.statusCode, 409, dupCb.body);

    // مخزون: رولان بتكلفة (2×100×2.5=500) والثالث بلا تكلفة يُتخطّى؛ مرة ثانية لا تكرر القيمة
    const inv1 = await call('POST', `${OB}/inventory`, tok, { warehouseId: wh, asOfDate: '2026-01-01' });
    assert.equal(inv1.statusCode, 201, inv1.body);
    const invData = JSON.parse(inv1.body).data;
    assert.equal(invData.entries[0].amount, 500);
    assert.equal(invData.skippedWithoutCost, 1);
    const inv2 = await call('POST', `${OB}/inventory`, tok, { warehouseId: wh, asOfDate: '2026-01-01' });
    assert.equal(JSON.parse(inv2.body).data.entries.length, 0);

    // ميزان المراجعة متوازن لكل عملة
    const tb = JSON.parse((await call('GET', `${OB}/trial-balance`, tok)).body).data;
    assert.ok(tb.totals.length >= 2);
    for (const t of tb.totals) assert.equal(t.balanced, true, JSON.stringify(t));

    // التصحيح: غير المعتمِد مرفوض، المدير ينجح، والقيد العكسي يُصفّر ثم القيمة الجديدة تحلّ
    const forbidden = await call('POST', `${OB}/${JSON.parse(c1.body).data.id}/void`, plainTok, { reason: 'خطأ' });
    assert.equal(forbidden.statusCode, 403, forbidden.body);
    const fix = await call('POST', OB, tok, { kind: 'CUSTOMER', subjectId: cust, currencyCode: 'USD', amount: 1200, side: 'DEBIT', asOfDate: '2026-01-01', replaceId: JSON.parse(c1.body).data.id, replaceReason: 'تصحيح المبلغ' });
    assert.equal(fix.statusCode, 201, fix.body);
    const cb2 = await getPartyBalances(await (await import('../db/pool.js')).getPool() as never, co, 'CUSTOMER', {} as never);
    assert.equal(cb2.rows.find((r: { id: string }) => r.id === cust)?.currencies.find((c: { currency: string }) => c.currency === 'USD')?.balance, 1200);
    assert.equal(Number((await q(`SELECT count(*)::int AS n FROM opening_balances WHERE company_id=$1 AND status='ACTIVE' AND subject_id=$2 AND currency_code='USD'`, [co, cust]))[0].n), 1);
    assert.ok(Number((await q(`SELECT count(*)::int AS n FROM audit_logs WHERE company_id=$1 AND action='OPENING_BALANCE_VOIDED'`, [co]))[0].n) >= 1);

    // إلغاء مخزون يحرّر العلامات فيمكن إعادة التقييم
    const invId = invData.entries[0].id as string;
    assert.equal((await call('POST', `${OB}/${invId}/void`, tok, { reason: 'إعادة تقييم' })).statusCode, 200);
    assert.equal(JSON.parse((await call('POST', `${OB}/inventory`, tok, { warehouseId: wh, asOfDate: '2026-01-01' })).body).data.entries[0].amount, 500);
    // ───── استيراد أرصدة افتتاحية لزبائن من Excel (اسم + رصيد) بلا سندات أو حركات ─────
    const IMP = `${OB}/customers-import`;
    await q("INSERT INTO currencies(code,name) VALUES ('EGP','جنيه') ON CONFLICT DO NOTHING");
    await q("INSERT INTO customers(company_id,code,name) VALUES ($1,'C9','ح/ جومو')", [co]);
    const rowsIn = [
      { name: 'ح/ جومو', amount: 1440, side: 'DEBIT' },            // موجود
      { name: 'ح/  طارق   الغرب ', amount: 1400, side: 'DEBIT' },   // جديد (مسافات زائدة)
      { name: 'ح / ناصر تكس', amount: 3295, side: 'DEBIT' },        // جديد
      { name: 'ح/ طارق الغرب', amount: 5, side: 'DEBIT' },          // مكرر بالملف
      { name: 'ح/ صفر', amount: 0, side: 'DEBIT' },                 // صفر
      { name: 'زبون له رصيد', amount: 10, side: 'CREDIT' },         // سيصير مكرراً بالسجل (سنُنشئه أدناه)
    ];
    const jBefore = Number((await q('SELECT count(*)::int AS n FROM journal_entries WHERE company_id=$1', [co]))[0].n);
    const vBefore = Number((await q('SELECT count(*)::int AS n FROM vouchers WHERE company_id=$1', [co]))[0].n);
    const pre = await call('POST', IMP, tok, { currencyCode: 'EGP', asOfDate: '2026-11-26', createMissing: true, dryRun: true, rows: rowsIn });
    assert.equal(pre.statusCode, 200, pre.body);
    const preData = pre.json().data;
    assert.equal(preData.applied, false);
    const st = (n: number) => preData.lines.find((l: { index: number }) => l.index === n).status;
    assert.deepEqual([st(1), st(2), st(3), st(4), st(5)], ['READY', 'CREATE', 'CREATE', 'SKIP_DUPLICATE_IN_FILE', 'SKIP_ZERO']);
    assert.equal(Number((await q('SELECT count(*)::int AS n FROM journal_entries WHERE company_id=$1', [co]))[0].n), jBefore, 'المعاينة لا تكتب شيئاً');
    assert.equal(Number((await q("SELECT count(*)::int AS n FROM customers WHERE company_id=$1 AND name LIKE '%ناصر%'", [co]))[0].n), 0, 'المعاينة لا تُنشئ زبائن');

    // تنفيذ حقيقي
    const run = await call('POST', IMP, tok, { currencyCode: 'EGP', asOfDate: '2026-11-26', createMissing: true, dryRun: false, fileName: 'عملاء.xlsx', rows: rowsIn.slice(0, 5) });
    assert.equal(run.statusCode, 200, run.body);
    assert.equal(run.json().data.totals.ready + run.json().data.totals.toCreate, 3);
    assert.equal(run.json().data.totals.debit, 1440 + 1400 + 3295);
    assert.equal(Number((await q('SELECT count(*)::int AS n FROM journal_entries WHERE company_id=$1', [co]))[0].n), jBefore + 3, 'قيد افتتاحي واحد لكل زبون');
    assert.equal(Number((await q('SELECT count(*)::int AS n FROM vouchers WHERE company_id=$1', [co]))[0].n), vBefore, 'لا سندات ولا حركات');
    assert.equal(Number((await q("SELECT count(*)::int AS n FROM customers WHERE company_id=$1 AND name='ح/ طارق الغرب'", [co]))[0].n), 1, 'الاسم المنظَّف أُنشئ مرة واحدة');
    const { getPartyBalances: gpb } = await import('../services/partyBalancesService.js');
    const bal = await gpb(await (await import('../db/pool.js')).getPool() as never, co, 'CUSTOMER', {} as never);
    const tarek = bal.rows.find((r: { name: string }) => r.name === 'ح/ طارق الغرب');
    assert.equal(tarek?.currencies.find((c: { currency: string }) => c.currency === 'EGP')?.balance, 1400, 'الرصيد يظهر بالأرصدة وكشف الحساب');

    // إعادة الاستيراد نفسه: كل الأسطر تُتخطى (رصيد افتتاحي فعّال) ولا تكرار
    const again = await call('POST', IMP, tok, { currencyCode: 'EGP', asOfDate: '2026-11-26', createMissing: true, dryRun: false, rows: rowsIn.slice(0, 3) });
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json().data.lines.map((l: { status: string }) => l.status), ['SKIP_HAS_OPENING', 'SKIP_HAS_OPENING', 'SKIP_HAS_OPENING']);
    assert.equal(Number((await q('SELECT count(*)::int AS n FROM journal_entries WHERE company_id=$1', [co]))[0].n), jBefore + 3, 'لا قيود مكررة');
    // بلا إنشاء زبائن: غير الموجود يُتخطى
    const noCreate = await call('POST', IMP, tok, { currencyCode: 'EGP', asOfDate: '2026-11-26', createMissing: false, dryRun: true, rows: [{ name: 'زبون غير موجود', amount: 5, side: 'DEBIT' }] });
    assert.equal(noCreate.json().data.lines[0].status, 'SKIP_NOT_FOUND');
    { const { isTotalsRowName } = await import('../services/openingBalanceService.js');
      for (const n of ['الاجمالى', 'الإجمالي', 'إجمالي', 'المجموع', 'مجموع كلي', 'الصافي', 'صافي', 'الاجمالي العام', 'Total', 'Grand Total', 'Net']) assert.equal(isTotalsRowName(n), true, n);
      for (const n of ['مصنع قدسي للغزول', 'مجموعة النور', 'شركة الإجماليات التجارية', 'صافيناز', 'Netex']) assert.equal(isTotalsRowName(n), false, n); }
    // مستخدم بلا صلاحية إنشاء زبائن: لا يُنشئ
    const noPerm = await call('POST', IMP, plainTok, { currencyCode: 'EGP', asOfDate: '2026-11-26', createMissing: true, dryRun: true, rows: [{ name: 'زبون جديد تماماً', amount: 5, side: 'DEBIT' }] });
    assert.equal(noPerm.json().data.lines[0].status, 'SKIP_NO_CREATE_PERMISSION');

    // ── استيراد موردين: نفس المنطق، رصيد دائن (نحن مدينون له) يظهر بأرصدة الموردين بالعملة الأصلية ──
    const SIMP = `${OB}/suppliers-import`;
    const sRows = [{ name: 'مورد الصباغة', amount: 700, side: 'CREDIT' }, { name: 'مورد الصباغة', amount: 5, side: 'CREDIT' }, { name: 'مورد آخر', amount: 90, side: 'DEBIT' }];
    const sDry = await call('POST', SIMP, tok, { currencyCode: 'EGP', asOfDate: '2026-12-05', createMissing: true, dryRun: true, rows: sRows });
    assert.equal(sDry.statusCode, 200, sDry.body);
    assert.deepEqual(sDry.json().data.lines.map((l: { status: string }) => l.status), ['CREATE', 'SKIP_DUPLICATE_IN_FILE', 'CREATE']);
    assert.equal(Number((await q("SELECT count(*)::int AS n FROM suppliers WHERE company_id=$1 AND name='مورد الصباغة'", [co]))[0].n), 0, 'المعاينة لا تكتب');
    const sApply = await call('POST', SIMP, tok, { currencyCode: 'EGP', asOfDate: '2026-12-05', createMissing: true, dryRun: false, rows: sRows });
    assert.equal(sApply.statusCode, 200, sApply.body);
    assert.equal(Number((await q("SELECT count(*)::int AS n FROM suppliers WHERE company_id=$1 AND name='مورد الصباغة'", [co]))[0].n), 1);
    const sOb = await q("SELECT kind, side, amount::float a, currency_code FROM opening_balances WHERE company_id=$1 AND kind='SUPPLIER' AND currency_code='EGP' AND as_of_date='2026-12-05' ORDER BY amount DESC", [co]);
    assert.deepEqual(sOb.map((r: { kind: string; side: string; a: number; currency_code: string }) => [r.kind, r.side, r.a, r.currency_code]), [['SUPPLIER', 'CREDIT', 700, 'EGP'], ['SUPPLIER', 'DEBIT', 90, 'EGP']]);
    const sBal = await gpb(await (await import('../db/pool.js')).getPool() as never, co, 'SUPPLIER', {} as never);
    assert.equal(sBal.rows.find((r: { name: string }) => r.name === 'مورد الصباغة')?.currencies.find((c: { currency: string }) => c.currency === 'EGP')?.balance, 700, 'رصيد المورد بالجنيه كما أُدخل');
    const sAgain = await call('POST', SIMP, tok, { currencyCode: 'EGP', asOfDate: '2026-12-05', createMissing: true, dryRun: false, rows: sRows.slice(0, 1) });
    assert.deepEqual(sAgain.json().data.lines.map((l: { status: string }) => l.status), ['SKIP_HAS_OPENING'], 'إعادة الاستيراد لا تكرر');
    // موردون تقنيون من استيراد كشف العميل (LEGACY-SUP-…) لا يظهرون بقائمة الموردين، ويظهرون مع includeSystem=1
    await q("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'LEGACY-SUP-TEST1','عميل - مشتريات قديمة'),($1,'SUP-REAL1','مورد حقيقي للقائمة')", [co]);
    const sList = (await call('GET', '/api/suppliers?pageSize=100', tok)).json().data as Array<{ code: string }>;
    assert.ok(!sList.some((x) => x.code.startsWith('LEGACY-SUP-')), 'التقنيون مخفيون');
    assert.ok(sList.some((x) => x.code === 'SUP-REAL1'), 'الحقيقيون ظاهرون');
    const sAll = (await call('GET', '/api/suppliers?pageSize=100&includeSystem=1', tok)).json().data as Array<{ code: string }>;
    assert.ok(sAll.some((x) => x.code === 'LEGACY-SUP-TEST1'));
    const sNoPerm = await call('POST', SIMP, plainTok, { currencyCode: 'EGP', asOfDate: '2026-12-05', createMissing: true, dryRun: true, rows: [{ name: 'مورد جديد تماماً', amount: 5, side: 'CREDIT' }] });
    assert.equal(sNoPerm.json().data.lines[0].status, 'SKIP_NO_CREATE_PERMISSION');

    await app.close();
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
