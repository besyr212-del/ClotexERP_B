import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** الوصول السريع الشخصي: حفظ/ترتيب/تثبيت/تجميع، عزل المستخدمين، رفض المسارات الخارجية، الاستعادة، وصول المقيَّد لاختصاراته. */
test('quick access: per-user persistence, isolation, validation, reset', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'qa_' + randomUUID().replaceAll('-', '');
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
    const co = randomUUID(), u1 = randomUUID(), u2 = randomUUID(), lim = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$4,'u1','x','accountant',true,'ROLE'),($2,$4,'u2','x','warehouse',true,'ROLE'),($3,$4,'lim','x','viewer',true,'CUSTOM')", [u1, u2, lim, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (sub: string, role: string) => signAuthToken({ sub, companyId: co, username: 'u', role, permissions: [], isPlatformAdmin: false } as never);
    const call = (t: string, method: 'GET' | 'PUT' | 'POST', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${t}` }, payload: payload as never });
    const A = tok(u1, 'accountant'), B = tok(u2, 'warehouse'), L = tok(lim, 'viewer');

    // بلا حفظ: غير مُهيَّأ → الواجهة تعرض الافتراضي
    assert.deepEqual((await call(A, 'GET', '/api/quick-access')).json().data, { initialized: false, items: [] });
    // حفظ مع ترتيب وتثبيت وتجميع وفلتر في الاستعلام
    const items = [
      { labelKey: 'nav:invoices.sales', path: '/invoices/sales', icon: 'cart', pinned: false, group: 'يومي' },
      { label: 'مسودات بانتظار التسعير', path: '/invoices/sales?workflowState=PROCESSING', icon: 'file', pinned: true, group: 'يومي' },
      { label: 'الأتواب', path: '/inventory', pinned: false },
    ];
    const put = await call(A, 'PUT', '/api/quick-access', { items });
    assert.equal(put.statusCode, 200, put.body);
    const got = (await call(A, 'GET', '/api/quick-access')).json().data;
    assert.equal(got.initialized, true);
    assert.deepEqual(got.items.map((i: { path: string }) => i.path), items.map((i) => i.path), 'الترتيب محفوظ');
    assert.equal(got.items[1].pinned, true); assert.equal(got.items[1].group, 'يومي'); assert.equal(got.items[0].labelKey, 'nav:invoices.sales');
    assert.match(got.items[1].path, /workflowState=PROCESSING/, 'اختصار مرتبط بفلتر');
    // إعادة الترتيب = استبدال كامل
    await call(A, 'PUT', '/api/quick-access', { items: [items[2], items[0]] });
    assert.deepEqual((await call(A, 'GET', '/api/quick-access')).json().data.items.map((i: { path: string }) => i.path), ['/inventory', '/invoices/sales']);
    // عزل المستخدمين
    assert.deepEqual((await call(B, 'GET', '/api/quick-access')).json().data, { initialized: false, items: [] });
    await call(B, 'PUT', '/api/quick-access', { items: [{ label: 'x', path: '/customers' }] });
    assert.equal((await call(A, 'GET', '/api/quick-access')).json().data.items.length, 2, 'لا تأثير على مستخدم آخر');
    // حساب مقيَّد بلا صلاحيات يدير اختصاراته الشخصية (لا مالية؛ الفتح محكوم بالصلاحيات عند العرض)
    assert.equal((await call(L, 'PUT', '/api/quick-access', { items: [{ label: 'a', path: '/' }] })).statusCode, 200);
    // رفض المسارات الخارجية/الخطرة وبيانات غير صالحة
    for (const bad of ['https://evil.com', '//evil.com', 'javascript:alert(1)', '/api/users', '/login', '/a\\b', 'relative']) {
      assert.equal((await call(A, 'PUT', '/api/quick-access', { items: [{ label: 'x', path: bad }] })).statusCode, 400, bad);
    }
    assert.equal((await call(A, 'PUT', '/api/quick-access', { items: [{ path: '/customers' }] })).statusCode, 400, 'اسم مطلوب');
    assert.equal((await call(A, 'PUT', '/api/quick-access', { items: Array.from({ length: 61 }, () => ({ label: 'x', path: '/' })) })).statusCode, 400, 'حد أقصى 60');
    assert.equal((await call(A, 'GET', '/api/quick-access')).json().data.items.length, 2, 'الفشل لا يمسح المحفوظ');
    // ترحيل من التخزين المحلي القديم يُسجَّل مصدره
    await call(B, 'PUT', '/api/quick-access', { items: [{ label: 'y', path: '/orders' }], source: 'LOCAL_MIGRATION' });
    assert.equal((await q('SELECT source FROM user_quick_access_prefs WHERE user_id=$1', [u2]))[0].source, 'LOCAL_MIGRATION');
    // استعادة الافتراضي
    assert.equal((await call(A, 'POST', '/api/quick-access/reset')).statusCode, 200);
    assert.deepEqual((await call(A, 'GET', '/api/quick-access')).json().data, { initialized: false, items: [] });
    assert.equal((await call(B, 'GET', '/api/quick-access')).json().data.items.length, 1, 'الاستعادة تخص صاحبها فقط');
    // بلا مصادقة
    assert.equal((await app.inject({ method: 'GET', url: '/api/quick-access' })).statusCode, 401);
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
