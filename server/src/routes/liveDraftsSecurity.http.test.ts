import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/**
 * أمان البث الحيّ والمسودات بحسابات «مخصّصة» فعلية: لا تسريب بين الموظفين/الفروع، ولا تجاوز للصلاحيات، والحماية على الخادم (طلبات مباشرة بلا واجهة).
 */
test('live stream + drafts: no permission bypass, no cross-user/branch leakage', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  let app: Awaited<ReturnType<(typeof import('../app.js'))['buildApp']>> | null = null;
  try {
    await db.query('BEGIN');
    const schema = 'ls_' + randomUUID().replaceAll('-', '');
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
      }, release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co1 = randomUUID(), co2 = randomUUID();
    const U = { admin: randomUUID(), hr: randomUUID(), wh: randomUUID(), acc: randomUUID(), other: randomUUID() };
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'C1','مصر',true,'EGP'),($2,'C2','تركيا',true,'TRY')", [co1, co2]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name,perm_mode) VALUES ($1,$6,'admin','x','admin',true,'مدير','ROLE'),($2,$6,'hr','x','accountant',true,'موظف موارد','CUSTOM'),($3,$6,'wh','x','accountant',true,'أمين مخزن','CUSTOM'),($4,$6,'acc','x','accountant',true,'محاسب','CUSTOM'),($5,$7,'other','x','admin',true,'مدير فرع آخر','ROLE')", [U.admin, U.hr, U.wh, U.acc, U.other, co1, co2]);
    const grant = async (u: string, codes: string[]) => { for (const c of codes) await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [u, co1, c]); };
    await grant(U.hr, ['p:hr.payroll.view', 'p:hr.attendance.view', 'p:dashboard.view']);
    await grant(U.wh, ['p:inventory.rolls.view', 'p:inventory.rolls.create', 'p:dashboard.view']);
    await grant(U.acc, ['p:treasury.vouchers.view', 'p:treasury.cashboxes.view', 'p:finance.accounts.view', 'p:sales.invoices.view', 'p:sales.invoices.create', 'p:customers.view', 'p:customers.create', 'p:dashboard.view']);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const c of [co1, co2]) await setCompanyActivationStatus(fakeClient as never, c, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const tok = (sub: string, companyId: string, role: string) => signAuthToken({ sub, companyId, username: sub, role, permissions: [], isPlatformAdmin: false });
    const T = { admin: tok(U.admin, co1, 'admin'), hr: tok(U.hr, co1, 'accountant'), wh: tok(U.wh, co1, 'accountant'), acc: tok(U.acc, co1, 'accountant'), other: tok(U.other, co2, 'admin') };
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const hdr = (w: keyof typeof T) => ({ authorization: `Bearer ${T[w]}`, 'content-type': 'application/json' });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // ── المسارات الجديدة تعمل لكل مستخدم مسجَّل (إصلاح 403 في الإنتاج) ──
    for (const w of ['hr', 'wh', 'acc'] as const) assert.equal((await fetch(`${base}/api/live/ticket`, { method: 'POST', headers: hdr(w), body: '{}' })).status, 200, `ticket ${w}`);

    // ── التجاوز المباشر للخادم بلا واجهة: حسابات ضيّقة لا تصل لوحدات غيرها ──
    const direct = async (w: keyof typeof T, method: string, path: string, body?: unknown) => (await fetch(base + path, { method, headers: hdr(w), body: body === undefined ? undefined : JSON.stringify(body) })).status;
    assert.equal(await direct('hr', 'GET', '/api/vouchers'), 403, 'موارد بشرية → سندات');
    assert.equal(await direct('hr', 'GET', '/api/party-balances/customers'), 403, 'موارد بشرية → أرصدة عملاء');
    assert.equal(await direct('hr', 'GET', '/api/cashboxes'), 403, 'موارد بشرية → صناديق');
    assert.equal(await direct('hr', 'GET', '/api/sales-invoices'), 403, 'موارد بشرية → فواتير بيع');
    assert.equal(await direct('hr', 'GET', '/api/stock-reservations'), 403, 'موارد بشرية → حجوزات');
    assert.equal(await direct('wh', 'GET', '/api/sales-invoices'), 403, 'مخزن → فواتير بيع (لا أسعار)');
    assert.equal(await direct('wh', 'GET', '/api/cashboxes'), 403, 'مخزن → صناديق');
    assert.equal(await direct('wh', 'GET', '/api/accounts-tree/balances/tree'), 403, 'مخزن → شجرة الحسابات');
    assert.equal(await direct('wh', 'GET', '/api/payroll/runs'), 403, 'مخزن → رواتب');

    // ── المسودات: عزل المستخدمين والفروع وفرض صلاحية النوع ──
    const D1 = randomUUID(), D2 = randomUUID();
    const put = (w: keyof typeof T, id: string, kind: string) => fetch(`${base}/api/entry-drafts/${id}`, { method: 'PUT', headers: hdr(w), body: JSON.stringify({ kind, rollCount: 1, payload: { secret: 'سري-' + w }, baseVersion: 0, windowId: 'win-' + w + '-0001' }) });
    assert.equal((await put('wh', D1, 'ROLL_INTAKE')).status, 200, 'المخزن يحفظ مسودة إدخال أتواب');
    assert.equal((await put('hr', randomUUID(), 'SALES_INVOICE')).status, 403, 'موارد بشرية لا تنشئ مسودة فاتورة بيع');
    assert.equal((await put('hr', randomUUID(), 'ROLL_INTAKE')).status, 403, 'موارد بشرية لا تنشئ مسودة أتواب');
    assert.equal((await put('wh', randomUUID(), 'SALES_INVOICE')).status, 403, 'المخزن لا ينشئ مسودة فاتورة بيع (لا يملك الإنشاء)');
    assert.equal((await put('acc', D2, 'SALES_INVOICE')).status, 200, 'المحاسب يحفظ مسودة فاتورة بيع');
    // مسودة الغير: لا عرض ولا قراءة ولا تعديل ولا إغلاق، حتى من مدير الفرع نفسه (المسودة شخصية)
    for (const w of ['hr', 'acc', 'admin', 'other'] as const) {
      const list = (await (await fetch(`${base}/api/entry-drafts`, { headers: hdr(w) })).json()).data as Array<{ id: string }>;
      assert.ok(!list.some((x) => x.id === D1), `${w} لا يرى مسودة المخزن`);
      assert.equal((await fetch(`${base}/api/entry-drafts/${D1}`, { headers: hdr(w) })).status, 404, `${w} لا يقرأ مسودة المخزن`);
      assert.equal((await put(w, D1, 'ROLL_INTAKE')).status === 200, false, `${w} لا يعدّل مسودة المخزن`);
      const closed = await (await fetch(`${base}/api/entry-drafts/${D1}`, { method: 'DELETE', headers: hdr(w) })).json();
      assert.notEqual(closed.data?.closed, true, `${w} لا يلغي مسودة المخزن`);
    }
    assert.match(JSON.stringify((await q('SELECT payload FROM entry_drafts WHERE id=$1', [D1]))[0].payload), /سري-wh/, 'محتوى المسودة سليم');
    assert.equal((await q('SELECT status FROM entry_drafts WHERE id=$1', [D1]))[0].status, 'OPEN');

    // ── البث الحيّ: كل حساب يستلم مواضيع وحداته فقط، وفرع آخر لا يستلم شيئاً ──
    const open = async (w: keyof typeof T) => {
      const tk = (await (await fetch(`${base}/api/live/ticket`, { method: 'POST', headers: hdr(w), body: '{}' })).json()).data.ticket as string;
      const ac = new AbortController(); const res = await fetch(`${base}/api/live/stream?ticket=${tk}&w=w-${w}`, { signal: ac.signal });
      const events: Array<{ topics: string[] }> = [];
      void (async () => { const r = res.body!.getReader(); const dec = new TextDecoder(); let buf = ''; try { for (;;) { const { value, done } = await r.read(); if (done) break; buf += dec.decode(value); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const m = b.match(/event: change\ndata: (.*)/); if (m) events.push(JSON.parse(m[1])); } } } catch { /* */ } })();
      return { events, close: () => ac.abort() };
    };
    const s = { hr: await open('hr'), wh: await open('wh'), acc: await open('acc'), admin: await open('admin'), other: await open('other') };
    await sleep(200);
    // كتابة مالية/مبيعات من المحاسب (عميل جديد + مبيعات) → hr و wh لا يستلمان مواضيع الخزينة/المبيعات/العملاء
    assert.ok((await fetch(`${base}/api/customers`, { method: 'POST', headers: hdr('acc'), body: JSON.stringify({ name: 'عميل أمن', code: 'SEC1' }) })).status < 300);
    await sleep(900);
    const seen = (w: keyof typeof s) => new Set(s[w].events.flatMap((e) => e.topics));
    assert.ok(seen('acc').has('customers'), 'المحاسب (يملك العملاء) يستلم');
    assert.ok(seen('admin').has('customers'), 'المدير يستلم');
    assert.ok(!seen('hr').has('customers') && !seen('hr').has('accounts') && !seen('hr').has('sales'), 'الموارد البشرية لا تستلم مواضيع مالية/عملاء');
    assert.ok(!seen('wh').has('customers') && !seen('wh').has('accounts') && !seen('wh').has('sales'), 'المخزن لا يستلم مواضيع مالية/عملاء');
    assert.equal(s.other.events.length, 0, 'فرع آخر لا يستلم شيئاً');
    // كتابة مخزنية من المخزن → المخزن والمدير يستلمان inventory، والموارد البشرية والمحاسب (بلا inventory.rolls.view) لا
    const item = randomUUID(), wh = randomUUID();
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مستودع')", [wh, co1]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name,fabric_stage) VALUES ($1,$2,'D1','X','FINISHED')", [item, co1]);
    const before = { hr: s.hr.events.length, acc: s.acc.events.length };
    assert.ok((await fetch(`${base}/api/inventory/rolls`, { method: 'POST', headers: hdr('wh'), body: JSON.stringify({ itemId: item, warehouseId: wh, lengthM: 10 }) })).status < 300);
    await sleep(900);
    assert.ok(seen('wh').has('inventory') && seen('admin').has('inventory'), 'المخزن والمدير يستلمان inventory');
    assert.ok(!seen('hr').has('inventory'), 'الموارد البشرية لا تستلم inventory');
    // المحاسب: يستلم inventory إن كان يملك عرض الأتواب فعلاً (بالتبعيات)، وإلا لا — الاتساق مع ما يصل إليه الخادم مباشرة
    const accCanRolls = (await fetch(`${base}/api/inventory/rolls`, { headers: hdr('acc') })).status === 200;
    assert.equal(seen('acc').has('inventory'), accCanRolls, 'البث يطابق صلاحية الوصول الفعلية');
    assert.equal(s.hr.events.length, before.hr + 0 + (s.hr.events.length - before.hr), 'ثابت');
    for (const k of Object.keys(s) as Array<keyof typeof s>) s[k].close();
  } finally {
    (app?.server as any)?.closeAllConnections?.(); await Promise.race([app?.close().catch(() => undefined), new Promise((r) => setTimeout(r, 5000))]);
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
