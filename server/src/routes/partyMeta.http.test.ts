import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** مواقع متعددة للعملاء والموردين: إنشاء/ربط/موقع رئيسي/تحقق الرابط/صلاحيات الكتابة/ملخص القوائم. */
test('party meta: multi locations, primary handling, url validation, write permission', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'pm_' + randomUUID().replaceAll('-', '');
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
    const co = randomUUID(), adm = randomUUID(), keeper = randomUUID(), cust = randomUUID(), sup = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$3,'adm','x','admin',true),($2,$3,'keeper','x','warehouse',true)", [adm, keeper, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [sup, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (sub: string, role: string) => signAuthToken({ sub, companyId: co, username: 'u', role, permissions: [], isPlatformAdmin: false } as never);
    const call = (t: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${t}` }, payload: payload as never });
    const A = tok(adm, 'admin'), K = tok(keeper, 'warehouse');

    // مواقع: الأول رئيسي تلقائياً، تحقق الرابط، تبديل الرئيسي، حذف الرئيسي يرقّي غيره
    const maps = 'https://maps.app.goo.gl/abc123';
    assert.equal((await call(A, 'POST', `/api/suppliers/${sup}/locations`, { name: 'المصنع', mapsUrl: 'https://example.com/x' })).statusCode, 400, 'رابط غير جوجل');
    assert.equal((await call(A, 'POST', `/api/suppliers/${sup}/locations`, { name: '', mapsUrl: maps })).statusCode, 400, 'اسم مطلوب');
    const l1 = (await call(A, 'POST', `/api/suppliers/${sup}/locations`, { name: 'المصنع', mapsUrl: maps })).json().data;
    assert.equal(l1.is_primary, true);
    const l2 = (await call(A, 'POST', `/api/suppliers/${sup}/locations`, { name: 'المستودع', mapsUrl: 'https://www.google.com/maps?q=30.1,31.2' })).json().data;
    assert.equal(l2.is_primary, false);
    assert.equal((await call(A, 'PATCH', `/api/suppliers/${sup}/locations/${l2.id}`, { isPrimary: true })).statusCode, 200);
    let locs = (await call(K, 'GET', `/api/suppliers/${sup}/locations`)).json().data as Array<{ id: string; is_primary: boolean }>;
    assert.deepEqual(locs.map((l) => [l.id, l.is_primary]), [[l2.id, true], [l1.id, false]], 'رئيسي واحد فقط ويظهر أولاً');
    assert.equal((await call(K, 'PATCH', `/api/suppliers/${sup}/locations/${l1.id}`, { name: 'x' })).statusCode, 403);
    assert.equal((await call(A, 'PATCH', `/api/suppliers/${sup}/locations/${l2.id}`, { isActive: false })).statusCode, 200);
    locs = (await call(A, 'GET', `/api/suppliers/${sup}/locations`)).json().data;
    assert.deepEqual(locs.map((l) => [l.id, l.is_primary]), [[l1.id, true]], 'ترقية موقع آخر عند إلغاء الرئيسي');
    assert.equal((await q('SELECT count(*)::int n FROM party_locations WHERE party_id=$1', [sup]))[0].n, 2, 'الإلغاء منطقي لا حذف');

    // عميل: عزل الأنواع، وملخص القوائم
    assert.equal((await call(A, 'POST', `/api/customers/${cust}/locations`, { name: 'المعرض', mapsUrl: maps })).statusCode, 201);
    assert.equal(((await call(A, 'GET', `/api/customers/${sup}/locations`)).json().data as unknown[]).length, 0, 'معرّف مورد عبر مسار العملاء لا يعيد شيئاً');
    assert.equal((await call(A, 'POST', `/api/customers/${sup}/locations`, { name: 'x', mapsUrl: maps })).statusCode, 404, 'العميل غير موجود');
    const sum = (await call(K, 'GET', '/api/suppliers/meta/summary')).json().data as Record<string, { locationCount: number; primaryUrl: string }>;
    assert.equal(sum[sup].locationCount, 1); assert.equal(sum[sup].primaryUrl, maps);
    assert.ok(!JSON.stringify(sum).match(/balance|amount|price/i), 'لا بيانات مالية في الملخص');

    // ── ملف الطرف الموحّد: ملاحظات ومرفقات وسجل تعديلات، والسجل المالي مخفي عن غير المخوّل ──
    const acc = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'acc','x','accountant',true)", [acc, co]);
    const AC = tok(acc, 'accountant');
    for (const [kind, id, base] of [['suppliers', sup, '/api/suppliers'], ['customers', cust, '/api/customers']] as const) {
      assert.equal((await call(K, 'POST', `${base}/${id}/notes`, { text: 'ملاحظة' })).statusCode, 403, `${kind}: أمين المستودع لا يكتب ملاحظات`);
      assert.equal((await call(A, 'POST', `${base}/${id}/notes`, { text: '' })).statusCode, 400);
      assert.equal((await call(A, 'POST', `${base}/${id}/notes`, { text: 'يتصل قبل التسليم' })).statusCode, 201);
      assert.equal((await call(A, 'POST', `${base}/${id}/attachments`, { title: 'عقد', url: 'http://insecure.example/x.pdf' })).statusCode, 400, 'https فقط');
      assert.equal((await call(K, 'POST', `${base}/${id}/attachments`, { title: 'عقد', url: 'https://example.com/c.pdf' })).statusCode, 403);
      const att = (await call(A, 'POST', `${base}/${id}/attachments`, { title: 'عقد', url: 'https://example.com/c.pdf' }));
      assert.equal(att.statusCode, 201, att.body);
      // سجل مالي (دفعة بمبلغ) يُكتب على الطرف نفسه
      await q("INSERT INTO party_activity_logs (company_id, party_type, party_id, party_name, activity_type, description, amount, currency_code) VALUES ($1,$2,$3,'x','PAYMENT','سداد دفعة',500,'USD')", [co, kind === 'suppliers' ? 'SUPPLIER' : 'CUSTOMER', id]);
      const kx = (await call(K, 'GET', `${base}/${id}/profile-extras`)).json().data;
      assert.equal(kx.canWrite, false); assert.equal(kx.canSeeFinance, false);
      assert.equal(kx.attachments.length, 1);
      assert.equal(kx.history.some((h: { activity_type: string }) => h.activity_type === 'PAYMENT'), false, `${kind}: السجل المالي مخفي عن أمين المستودع`);
      assert.equal(JSON.stringify(kx).includes('500'), false, 'لا مبالغ لغير المخوّل');
      assert.equal(kx.history.some((h: { activity_type: string }) => h.activity_type === 'NOTE'), true);
      const ax = (await call(A, 'GET', `${base}/${id}/profile-extras`)).json().data;
      assert.equal(ax.canSeeFinance, true); assert.equal(ax.history.some((h: { activity_type: string; amount: number }) => h.activity_type === 'PAYMENT' && h.amount === 500), true);
      assert.equal((await call(K, 'POST', `${base}/${id}/attachments/${att.json().data.id}/remove`, {})).statusCode, 403);
      assert.equal((await call(AC, 'POST', `${base}/${id}/attachments/${att.json().data.id}/remove`, {})).statusCode, 200);
      assert.equal((await call(A, 'GET', `${base}/${id}/profile-extras`)).json().data.attachments.length, 0, 'الإزالة منطقية');
      assert.equal((await q('SELECT count(*)::int n FROM party_attachments WHERE party_id=$1', [id]))[0].n, 1, 'الأثر باقٍ في القاعدة');
    }
    // ── فصل المعلومات المالية: أمين المستودع يصل لبيانات التواصل والمواقع دون أي كشف أو رصيد أو سعر ──
    const probe = async (t: string, method: 'GET' | 'POST', path: string, payload?: unknown) => (await call(t, method, path, payload)).statusCode;
    const finPaths: Array<['GET' | 'POST', string]> = [
      ['GET', `/api/suppliers/${sup}/statement`], ['GET', `/api/suppliers/${sup}/statement-by-currency`], ['GET', `/api/suppliers/${sup}/service-invoice-details`],
      ['GET', '/api/party-balances/suppliers'], ['GET', '/api/party-balances/customers'],
      ['GET', `/api/customers/${cust}/statement`], ['GET', `/api/customers/${cust}/statement-by-currency`],
    ];
    // مستخدمون بصلاحيات مخصّصة: عرض الموردين/العملاء فقط، ومعهم صلاحية المالية بشكل مستقل
    const cuView = randomUUID(), cuFin = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$3,'cv','x','warehouse',true,'CUSTOM'),($2,$3,'cf','x','warehouse',true,'CUSTOM')", [cuView, cuFin, co]);
    for (const [u, codes] of [[cuView, ['p:suppliers.view', 'p:customers.view']], [cuFin, ['p:suppliers.view', 'p:suppliers.costView', 'p:suppliers.balances.view', 'p:customers.view', 'p:customers.finance.view', 'p:customers.costView', 'p:customers.balances.view']]] as const)
      for (const c of codes) await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [u, co, c]);
    const CV = tok(cuView, 'warehouse'), CF = tok(cuFin, 'warehouse');
    for (const [m, path] of finPaths) {
      assert.equal(await probe(K, m, path), 403, `أمين المستودع محجوب: ${path}`);
      assert.equal(await probe(CV, m, path), 403, `مستخدم مخصّص بلا مالية محجوب: ${path}`);
      assert.equal(await probe(AC, m, path), 200, `المحاسب يصل: ${path}`);
      assert.equal(await probe(CF, m, path), 200, `مستخدم مخصّص بصلاحية المالية يصل: ${path}`);
    }
    for (const t of [K, CV]) {
      assert.equal((await call(t, 'GET', `/api/suppliers/${sup}/locations`)).statusCode, 200, 'بيانات التواصل والمواقع متاحة');
      assert.equal((await call(t, 'GET', `/api/suppliers/${sup}/profile-extras`)).statusCode, 200);
    }
    const list = (await call(K, 'GET', '/api/suppliers')).json();
    assert.equal(JSON.stringify(list).match(/balance|opening_balance|total_purchases/i), null, 'قائمة الموردين لأمين المستودع بلا أي رصيد');
    const custList = (await call(K, 'GET', '/api/customers')).json();
    assert.equal(JSON.stringify(custList).match(/"finance"|previousBalance|ordersValue/i), null, 'قائمة العملاء لأمين المستودع بلا بيانات مالية');
    // سجل التعديل يسجّل الفروق: تعديل مورد وتعطيله
    assert.equal((await call(A, 'PUT', `/api/suppliers/${sup}`, { name: 'مورد', phone: '0100', address: 'عنوان جديد', country: '', notes: '', isProcessingParty: false, telegramEnabled: false })).statusCode, 200);
    await call(A, 'PATCH', `/api/suppliers/${sup}/toggle-status`, {});
    const hx = (await call(K, 'GET', `/api/suppliers/${sup}/profile-extras`)).json().data.history.map((h: { activity_type: string; description: string }) => h.activity_type + ':' + h.description);
    assert.equal(hx.some((x: string) => x.startsWith('UPDATED:') && x.includes('الهاتف') && x.includes('عنوان جديد')), true, 'الفرق مسجّل بالحقل');
    assert.equal(hx.some((x: string) => x.startsWith('DEACTIVATED')), true);
    await app.close();
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
