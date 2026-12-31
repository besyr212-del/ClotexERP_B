import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** تحديث حيّ (SSE) + مسودات الإدخال على الخادم: تزامن النوافذ، عدم استبدال نسخة أحدث، عزل المستخدمين والشركات. */
test('realtime stream + server drafts', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  let app: Awaited<ReturnType<(typeof import('../app.js'))['buildApp']>> | null = null;
  try {
    await db.query('BEGIN');
    const schema = 'rt_' + randomUUID().replaceAll('-', '');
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
    const co1 = randomUUID(), co2 = randomUUID(), uA = randomUUID(), uB = randomUUID(), uC = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'C1','مصر',true,'EGP'),($2,'C2','تركيا',true,'TRY')", [co1, co2]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$4,'a','x','admin',true,'أحمد'),($2,$4,'b','x','admin',true,'باسل'),($3,$5,'c','x','admin',true,'جابر')", [uA, uB, uC, co1, co2]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const c of [co1, co2]) await setCompanyActivationStatus(fakeClient as never, c, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const tok = (sub: string, companyId: string) => signAuthToken({ sub, companyId, username: sub, role: 'admin', permissions: [], isPlatformAdmin: false });
    const T = { a: tok(uA, co1), b: tok(uB, co1), c: tok(uC, co2) };
    const { buildApp } = await import('../app.js');
    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const hdr = (who: keyof typeof T, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${T[who]}`, 'content-type': 'application/json', ...extra });

    // ── SSE: تذكرة أحادية الاستعمال، ثم بثّ المواضيع لنوافذ الشركة نفسها فقط ──
    const open = async (who: keyof typeof T, windowId: string) => {
      const tk = (await (await fetch(`${base}/api/live/ticket`, { method: 'POST', headers: hdr(who), body: '{}' })).json()).data.ticket as string;
      const ac = new AbortController();
      const res = await fetch(`${base}/api/live/stream?ticket=${tk}&w=${windowId}`, { signal: ac.signal });
      assert.equal(res.status, 200);
      const events: Array<{ topics: string[]; sources: string[] }> = [];
      void (async () => {
        const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = '';
        try { for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const blk = buf.slice(0, i); buf = buf.slice(i + 2); const m = blk.match(/event: change\ndata: (.*)/); if (m) events.push(JSON.parse(m[1])); } } } catch { /* abort */ }
      })();
      return { events, close: () => ac.abort(), ticket: tk };
    };
    const w1 = await open('a', 'win-A1'), w2 = await open('b', 'win-B1'), w3 = await open('c', 'win-C1');
    assert.equal((await fetch(`${base}/api/live/stream?ticket=${w1.ticket}&w=x`)).status, 401, 'التذكرة تُستعمل مرة واحدة');
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await sleep(150);
    const cust = await fetch(`${base}/api/customers`, { method: 'POST', headers: hdr('a', { 'x-window-id': 'win-A1' }), body: JSON.stringify({ name: 'عميل بث', code: 'LV1' }) });
    assert.ok(cust.status < 300, 'كتابة ناجحة: ' + cust.status);
    await sleep(900);
    assert.ok(w2.events.some((e) => e.topics.includes('customers')), 'نافذة موظف آخر بالشركة نفسها استلمت التغيير');
    assert.ok(w1.events.some((e) => e.sources.includes('win-A1')), 'النافذة المُنفّذة تعرف أنها المصدر (فلا تُعيد على نفسها)');
    assert.equal(w3.events.length, 0, 'شركة/فرع آخر لا يستلم شيئاً (عزل الفروع)');
    assert.ok(w2.events.every((e) => !JSON.stringify(e).includes('LV1') && !JSON.stringify(e).includes('عميل بث')), 'الحدث مواضيع فقط بلا بيانات');
    const n = w2.events.length;
    for (let i = 0; i < 5; i++) void fetch(`${base}/api/customers`, { method: 'POST', headers: hdr('a'), body: JSON.stringify({ name: 'بث ' + i, code: 'LVX' + i }) });
    await sleep(1200);
    assert.ok(w2.events.length - n <= 2, `5 كتابات متقاربة تُدمج برسالة/اثنتين لا 5 (جاء ${w2.events.length - n})`);
    w1.close(); w2.close(); w3.close();

    // ── منع الحفظ فوق تعديل أحدث: بيانات العميل والمورد (UPDATE شرطي ذرّي) ──
    for (const [kind, table] of [['customers', 'customers'], ['suppliers', 'suppliers']] as const) {
      const created = await (await fetch(`${base}/api/${kind}`, { method: 'POST', headers: hdr('a'), body: JSON.stringify({ name: 'قديم ' + kind, code: 'V' + kind.slice(0, 3).toUpperCase() }) })).json();
      const cid = (created.data ?? created).id as string; assert.ok(cid, 'أُنشئ ' + kind);
      const g0 = await fetch(`${base}/api/${kind}/${cid}`, { headers: hdr('b') }); const v0 = g0.headers.get('x-row-version'); assert.ok(v0, 'ترويسة النسخة عند القراءة');
      const body = (n: string) => JSON.stringify({ name: n, phone: '', address: '', notes: '', country: '', email: '', isProcessingParty: false, telegramEnabled: false });
      const e1 = await fetch(`${base}/api/${kind}/${cid}`, { method: 'PUT', headers: hdr('a', { 'x-expected-version': v0! }), body: body('عدّله أحمد') }); assert.equal(e1.status, 200, kind + ' أول تعديل ' + (await e1.clone().text()));
      const e2 = await fetch(`${base}/api/${kind}/${cid}`, { method: 'PUT', headers: hdr('b', { 'x-expected-version': v0! }), body: body('عدّله باسل بنسخة قديمة') });
      const j2 = await e2.json(); assert.equal(e2.status, 409, kind + ' تعديل بنسخة قديمة'); assert.equal(j2.code, 'STALE_DOCUMENT'); assert.match(j2.message, /أحمد/, 'اسم من عدّل');
      assert.equal((await q(`SELECT name FROM ${table} WHERE id=$1`, [cid]))[0].name, 'عدّله أحمد', 'لم يُستبدل بالنسخة القديمة');
      const v1 = (await fetch(`${base}/api/${kind}/${cid}`, { headers: hdr('b') })).headers.get('x-row-version');
      assert.equal((await fetch(`${base}/api/${kind}/${cid}`, { method: 'PUT', headers: hdr('b', { 'x-expected-version': v1! }), body: body('بالنسخة الحديثة') })).status, 200);
    }

    // ── مسودات الخادم ──
    const D = randomUUID(); const put = (who: keyof typeof T, body: Record<string, unknown>, id = D) => fetch(`${base}/api/entry-drafts/${id}`, { method: 'PUT', headers: hdr(who), body: JSON.stringify({ kind: 'LEGACY_RECEIPT', rollCount: 3, payload: { draftRolls: [1, 2, 3], dyePaper: 'X-1' }, ...body }) });
    let r = await put('a', { baseVersion: 0, windowId: 'win-A-1111' }); assert.equal(r.status, 200); assert.equal((await r.json()).data.version, 1);
    r = await put('a', { baseVersion: 1, windowId: 'win-A-1111', rollCount: 5, payload: { draftRolls: [1, 2, 3, 4, 5], dyePaper: 'X-1' } }); assert.equal((await r.json()).data.version, 2);
    // نافذة ثانية بالحساب نفسه: لا تُحرَّر المسودة من نافذتين
    r = await put('a', { baseVersion: 2, windowId: 'win-A-2222' }); assert.equal(r.status, 409); assert.equal((await r.json()).code, 'DRAFT_OPEN_ELSEWHERE');
    // استلام صريح للتحرير ثم نسخة قديمة لا تستبدل الأحدث
    r = await put('a', { baseVersion: 2, windowId: 'win-A-2222', force: true, rollCount: 6 }); assert.equal(r.status, 200);
    r = await put('a', { baseVersion: 1, windowId: 'win-A-2222' }); const stale = await r.json(); assert.equal(r.status, 409); assert.equal(stale.code, 'DRAFT_STALE'); assert.equal(stale.serverVersion, 3);
    assert.equal((await q('SELECT roll_count FROM entry_drafts WHERE id=$1', [D]))[0].roll_count, 6, 'النسخة الأحدث لم تُستبدل بأقدم');
    // مستخدم آخر لا يرى ولا يعدّل مسودة غيره
    assert.equal((await put('b', { baseVersion: 0, windowId: 'win-B-3333' })).status, 403);
    assert.equal((await (await fetch(`${base}/api/entry-drafts`, { headers: hdr('b') })).json()).data.length, 0);
    assert.equal((await fetch(`${base}/api/entry-drafts/${D}`, { headers: hdr('b') })).status, 404);
    // القائمة والاستعادة من «جهاز آخر» (توكن/نافذة جديدة)، ثم الإنهاء
    const list = (await (await fetch(`${base}/api/entry-drafts?kind=LEGACY_RECEIPT`, { headers: hdr('a') })).json()).data;
    assert.equal(list.length, 1); assert.equal(list[0].rollCount, 6);
    const got = (await (await fetch(`${base}/api/entry-drafts/${D}`, { headers: hdr('a') })).json()).data; assert.equal(got.payload.dyePaper, 'X-1');
    assert.equal((await fetch(`${base}/api/entry-drafts/${D}/complete`, { method: 'POST', headers: hdr('a'), body: '{}' })).status, 200);
    assert.equal((await put('a', { baseVersion: 3, windowId: 'win-A-2222' })).status, 409, 'لا تحرير بعد الاكتمال');
    assert.equal((await (await fetch(`${base}/api/entry-drafts`, { headers: hdr('a') })).json()).data.length, 0);
    assert.equal((await q("SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1", [co1]))[0].n, 0, 'المسودة لا تمسّ المخزون');
    assert.equal((await q("SELECT count(*)::int n FROM journal_entries WHERE company_id=$1", [co1]))[0].n, 0, 'ولا المحاسبة');

    // إيقاف الخادم ونافذة ما زالت متصلة بالبث: يُغلق فوراً ولا ينتظر المتصفح
    await open('a', 'win-A9'); await sleep(100);
    const closed = await Promise.race([app.close().then(() => true), sleep(4000).then(() => false)]);
    assert.equal(closed, true, 'الإيقاف لا يعلق على اتصال بث مفتوح');
  } finally {
    await app?.close().catch(() => undefined);
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
