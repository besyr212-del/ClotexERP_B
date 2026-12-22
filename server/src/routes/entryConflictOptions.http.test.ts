import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('entry conflict options: structured detail, shade (permission-gated), drafts lifecycle', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'rr_' + randomUUID().replaceAll('-', '');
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
    const co = randomUUID(), user = randomUUID(), box = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','تركيا تجريبي',true,'TRY')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const wk = randomUUID(), ac = randomUUID(), nobody = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$4,'wk','x','warehouse',true,'موظف مخزن'),($2,$4,'ac','x','accountant',true,'محاسب'),($3,$4,'nb','x','viewer',true,'بلا صلاحيات')", [wk, ac, nobody, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, permissions: string[]) => signAuthToken({ sub: id, companyId: co, username: role, role, permissions, isPlatformAdmin: false });
    const T = { admin: token, wk: tok(wk, 'warehouse', ['inventory.view', 'inventory.manage']), ac: tok(ac, 'accountant', ['sales.view']), nb: tok(nobody, 'viewer', []) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });
    const adm = as('admin'), wkr = as('wk');
    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    const m = await cat(null, '', 'TOKYO'), d = await cat(m, '303', '');
    const l3 = await cat(d, '', 'بيج'); await cat(l3, 'V4', 'V4');
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'303','303','TOKYO','FINISHED') RETURNING id", [co]))[0].id as string;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    const bad = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'بيج','','V1',true) RETURNING id", [co]))[0].id as string;

    // 1) DETAIL منظَّم في خطأ الحارس
    await db.query('SAVEPOINT a');
    let detail: any = null; let msg = '';
    try { await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'7770001',$3,$4,$5,10,'AVAILABLE','LENGTH')", [randomUUID(), co, item, bad, wh]); }
    catch (e) { detail = JSON.parse((e as { detail: string }).detail); msg = (e as Error).message; }
    await db.query('ROLLBACK TO SAVEPOINT a');
    assert.match(msg, /^تعارض تصنيف/);
    assert.equal(detail.kind, 'TREE'); assert.equal(detail.itemId, item); assert.equal(detail.colorCode, 'v1'); assert.equal(detail.treeCodes, 'v4');

    // 2) إضافة درجة: المدير نعم، موظف بلا صلاحية تصنيف لا
    const payload = { itemId: item, colorName: 'بيج', colorCode: 'V1', reason: 'درجة فعلية من المورد' };
    assert.equal((await wkr('POST', '/api/entry-conflicts/shade', payload)).statusCode, 403);
    const ok = await adm('POST', '/api/entry-conflicts/shade', payload);
    assert.equal(ok.statusCode, 200); assert.equal(ok.json().data.added, true);
    // بعد تسجيل الدرجة يمرّ الإدخال (تجاوز الحارس صريح ومسجَّل)
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'7770002',$3,$4,$5,10,'AVAILABLE','LENGTH')", [randomUUID(), co, item, bad, wh]);

    // 3) مسودات: الموظف يحفظ مسودته، المدير يراها ويغلقها، الموظف لا يرى مسودات غيره
    const dr = await wkr('POST', '/api/entry-conflicts/drafts', { method: 'POST', path: '/api/inventory/rolls', body: { barcode: 'X1', lengthM: 12 }, message: msg, conflict: detail, note: 'صنف المورد' });
    assert.equal(dr.statusCode, 200);
    const bad2 = await wkr('POST', '/api/entry-conflicts/drafts', { method: 'POST', path: 'http://evil.example/x', body: {}, message: 'x' });
    assert.notEqual(bad2.statusCode, 200);
    const listAdm = (await adm('GET', '/api/entry-conflicts/drafts')).json();
    assert.equal(listAdm.data.length, 1); assert.deepEqual(listAdm.data[0].body, { barcode: 'X1', lengthM: 12 });
    assert.equal((await as('nb')('GET', '/api/entry-conflicts/drafts')).json().data?.length ?? 0, 0);
    assert.equal((await adm('POST', `/api/entry-conflicts/drafts/${dr.json().data.id}/status`, { status: 'RESOLVED', reason: 'تم التصحيح يدوياً' })).statusCode, 200);
    assert.equal((await adm('GET', '/api/entry-conflicts/drafts')).json().data.length, 0);

    // 4) استكمال مسودة: حجز حصري، تعديل المحتوى، ولا تنفيذ مزدوج
    const d2 = (await wkr('POST', '/api/entry-conflicts/drafts', { method: 'POST', path: '/api/inventory/rolls', body: { barcode: 'X2', lengthM: 5 }, message: msg, conflict: detail })).json().data.id as string;
    assert.equal((await as('nb')('POST', `/api/entry-conflicts/drafts/${d2}/claim`)).statusCode, 403);
    const c1 = await adm('POST', `/api/entry-conflicts/drafts/${d2}/claim`);
    assert.equal(c1.statusCode, 200); assert.equal(c1.json().data.attempts, 1);
    assert.equal((await adm('POST', `/api/entry-conflicts/drafts/${d2}/claim`)).statusCode, 409, 'second claim blocked while resubmitting');
    assert.equal((await wkr('POST', `/api/entry-conflicts/drafts/${d2}/claim`)).statusCode, 409);
    // فشل التنفيذ: تُحرَّر المسودة مع سبب الفشل وتعديل المدخلات
    assert.equal((await adm('POST', `/api/entry-conflicts/drafts/${d2}/release`, { error: 'لا يزال متعارضاً', body: { barcode: 'X2', lengthM: 5, colorId: 'fixed' } })).statusCode, 200);
    const again = (await adm('GET', '/api/entry-conflicts/drafts')).json().data.find((x: any) => x.id === d2);
    assert.equal(again.status, 'PENDING'); assert.equal(again.last_error, 'لا يزال متعارضاً'); assert.equal(again.body.colorId, 'fixed');
    // نجاح التنفيذ: تُغلق ولا يمكن حجزها ثانية
    assert.equal((await adm('POST', `/api/entry-conflicts/drafts/${d2}/claim`)).statusCode, 200);
    assert.equal((await wkr('POST', `/api/entry-conflicts/drafts/${d2}/release`, { resolved: true })).statusCode, 409, 'only the claimer may close');
    assert.equal((await adm('POST', `/api/entry-conflicts/drafts/${d2}/release`, { resolved: true })).statusCode, 200);
    assert.equal((await adm('POST', `/api/entry-conflicts/drafts/${d2}/claim`)).statusCode, 409, 'closed draft cannot be re-run');

    // N-0226: قرارات المسودات بسبب مسجَّل + صلاحيات مستقلة + سجل تدقيق
    const mk = async (n: string) => (await wkr('POST', '/api/entry-conflicts/drafts', { method: 'POST', path: '/api/inventory/rolls', body: { barcode: n }, message: msg, conflict: detail })).json().data.id as string;
    const d3 = await mk('X3'), d4 = await mk('X4'), d5 = await mk('X5');
    assert.equal((await adm('POST', `/api/entry-conflicts/drafts/${d3}/status`, { status: 'DISCARDED' })).statusCode, 400, 'رفض مسودة غيره يحتاج سبباً');
    assert.equal((await adm('POST', `/api/entry-conflicts/drafts/${d3}/status`, { status: 'DISCARDED', reason: 'بيانات غير صحيحة' })).statusCode, 200);
    assert.equal((await as('ac')('POST', `/api/entry-conflicts/drafts/${d4}/status`, { status: 'RESOLVED', reason: 'محاولة' })).statusCode, 403, 'المحاسب بلا صلاحية اعتماد التعارضات');
    assert.equal((await as('ac')('GET', '/api/entry-conflicts/drafts')).json().canReview, false);
    assert.equal((await as('ac')('POST', '/api/entry-conflicts/shade', payload)).statusCode, 403);
    assert.equal((await wkr('POST', `/api/entry-conflicts/drafts/${d4}/status`, { status: 'DISCARDED' })).statusCode, 200, 'صاحب المسودة يلغيها بلا سبب');
    assert.equal((await wkr('POST', `/api/entry-conflicts/drafts/${d4}/status`, { status: 'DISCARDED' })).statusCode, 404, 'لا تنفيذ/إغلاق مرتين');
    assert.equal((await wkr('GET', '/api/entry-conflicts/log')).statusCode, 403);
    const lg = (await adm('GET', '/api/entry-conflicts/log')).json().data as Array<{ action: string; details: { reason?: string } }>;
    for (const a of ['ENTRY_CONFLICT_SHADE_ADDED', 'ENTRY_CONFLICT_DRAFT_CREATED', 'ENTRY_CONFLICT_DRAFT_REJECTED', 'ENTRY_CONFLICT_DRAFT_APPROVED', 'ENTRY_CONFLICT_DRAFT_CLAIMED', 'ENTRY_CONFLICT_DRAFT_EXECUTED']) assert.ok(lg.some((x) => x.action === a), a);
    assert.equal(lg.find((x) => x.action === 'ENTRY_CONFLICT_DRAFT_REJECTED')?.details.reason, 'بيانات غير صحيحة');
    void d5;
    // مصفوفة الصلاحيات: كل مسار يُحكم بإجراء صريح
    const { resolveRoutePolicy } = await import('../services/permissionCatalog.js');
    const pol = (u: string, mth: string) => { const p = resolveRoutePolicy(u, mth); return p ? `${p.module.code}:${p.action}` : null; };
    assert.equal(pol('/api/entry-conflicts/drafts', 'GET'), 'inventory.entry_conflicts:view');
    assert.equal(pol('/api/entry-conflicts/drafts', 'POST'), 'inventory.entry_conflicts:create');
    assert.equal(pol('/api/entry-conflicts/shade', 'POST'), 'inventory.entry_conflicts:approve');
    assert.equal(pol('/api/entry-conflicts/drafts/x/release', 'POST'), 'inventory.entry_conflicts:edit');
    assert.equal(pol('/api/entry-conflicts/drafts/x/claim', 'POST'), 'inventory.entry_conflicts:edit');

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
