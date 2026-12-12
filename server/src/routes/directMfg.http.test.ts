import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('direct manufacturing: route per material, stages, hold/cancel/return with reasons, independent permissions, notifications, no stock/finance/production side effects', {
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
    const wk = randomUUID(), ac = randomUUID(), nobody = randomUUID(), tech = randomUUID(), gm = randomUUID(), exe = randomUUID();
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, permissions: string[]) => signAuthToken({ sub: id, companyId: co, username: role, role, permissions, isPlatformAdmin: false });
    const mkT = (id: string, role: string, perms: string[]) => tok(id, role, perms);
    const U = { sales: randomUUID(), tech: randomUUID(), exe: randomUUID(), wh: randomUUID(), gm: randomUUID(), view: randomUUID() };
    const T = { admin: token, sales: mkT(U.sales, 'dm_sales', ['directmfg.register', 'customers.view']), tech: mkT(U.tech, 'dm_tech', ['directmfg.tech']), exe: mkT(U.exe, 'dm_exec', ['directmfg.progress']),
      wh: mkT(U.wh, 'dm_wh', ['directmfg.receive']), gm: mkT(U.gm, 'dm_gm', ['directmfg.manage']), view: mkT(U.view, 'dm_view', ['directmfg.view']) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });
    // أدوار حقيقية في قاعدة الاختبار: المستلمون يُحسبون من صلاحيات الدور المخزنة لا من الرمز
    const grant = async (role: string, codes: string[]) => {
      const r = (await q('INSERT INTO roles(code,name) VALUES ($1,$1) RETURNING id', [role]))[0].id;
      for (const c of codes) await q("INSERT INTO permissions(code,name,category) VALUES ($1,$1,'samples') ON CONFLICT (code) DO NOTHING", [c]), await q('INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE code=$2', [r, c]);
    };

    for (const [k, id] of Object.entries(U)) await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$2,$3,'x',$4,true,$3)", [id, co, 'u_' + k, 'dm_' + k]);
    await grant('dm_sales', ['directmfg.register']); await grant('dm_tech', ['directmfg.tech']); await grant('dm_exec', ['directmfg.progress']);
    await grant('dm_wh', ['directmfg.receive']); await grant('dm_gm', ['directmfg.manage']); await grant('dm_view', ['directmfg.view']);
    const cust = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل أ')", [cust, co]);
    const sales = as('sales'), techU = as('tech'), exeU = as('exe'), whU = as('wh'), gmU = as('gm'), viewU = as('view'), adm = as('admin');
    const D = '/api/direct-mfg';
    const side = async () => JSON.stringify(await Promise.all(['fabric_rolls', 'inventory_roll_reservations', 'journal_entries', 'journal_lines', 'vouchers', 'manufacturing_work_orders', 'yarn_lots', 'purchase_invoices', 'sales_invoices'].map(async (t) => [t, (await q(`SELECT count(*)::int n FROM ${t}`))[0].n])));
    const before = await side();
    const st = async (id: string) => (await q('SELECT status FROM direct_mfg_orders WHERE id=$1', [id]))[0].status as string;
    const mk = async (b: object, who = sales) => who('POST', D, { customerId: cust, materialName: 'خامة جديدة', totalQty: 10000, ...b });

    // التسجيل: لا عينة ولا كارتيلة ولا كود خامة سابق؛ المسار يُحدَّد لكل خامة
    assert.equal((await mk({}, techU)).statusCode, 403, 'الفني لا يسجل');
    assert.equal((await mk({}, viewU)).statusCode, 403, 'العرض فقط لا يسجل');
    assert.equal((await mk({ totalQty: 0 })).statusCode, 400);
    assert.equal((await mk({ colors: [{ name: 'اسود', qty: 6000 }, { name: 'بني', qty: 5000 }] })).statusCode, 400, 'مجموع الألوان يتجاوز الإجمالي');
    const full = (await mk({ needsTech: true, needsFinishing: true, colors: [{ name: 'اسود', qty: 3000 }, { name: 'بني', qty: 2000 }] })).json().data;
    const lite = (await mk({})).json().data;
    assert.match(full.orderNo, /^DM-\d{5}$/);
    const routeOf = async (id: string) => (await q('SELECT route FROM direct_mfg_orders WHERE id=$1', [id]))[0].route as string[];
    assert.deepEqual(await routeOf(full.id), ['AWAITING_TECH', 'AWAITING_MFG', 'WEAVING', 'AWAITING_FINISHING', 'FINISHING', 'AWAITING_QC_RECEIPT', 'READY_IN_STOCK']);
    assert.deepEqual(await routeOf(lite.id), ['AWAITING_MFG', 'WEAVING', 'AWAITING_QC_RECEIPT', 'READY_IN_STOCK'], 'ليست كل المراحل إلزامية');
    assert.equal((await mk({ route: ['WEAVING', 'AWAITING_MFG', 'READY_IN_STOCK'] })).statusCode, 400, 'ترتيب المراحل خاطئ');
    assert.equal((await mk({ route: ['AWAITING_MFG', 'WEAVING'] })).statusCode, 400, 'يجب أن ينتهي بالمخزون');
    const custom = (await mk({ route: ['AWAITING_MFG', 'AWAITING_QC_RECEIPT', 'READY_IN_STOCK'] })).json().data;
    assert.equal(await st(custom.id), 'AWAITING_MFG');
    // المنتج الكمي غير الموزع ظاهر برمجياً
    assert.equal((await q("SELECT count(*)::int n FROM fabric_colors WHERE name_ar IN ('اسود','بني')"))[0].n, 0, 'لا ألوان في شجرة التصنيفات');
    const det = (await viewU('GET', `${D}/${full.id}`)).json().data;
    assert.equal(det.order.undistributedQty, 5000); assert.equal(det.order.distributedQty, 5000);

    // الإشعارات: الفني فقط يستلم عند بانتظار الدراسة
    const notifTo = async (id: string) => (await q("SELECT r.user_id FROM app_notification_events e JOIN app_notification_recipients r ON r.notification_id=e.id WHERE e.entity_id=$1 AND e.source='direct_mfg' ORDER BY e.created_at", [id])).map((x: { user_id: string }) => x.user_id);
    const nt = await notifTo(full.id);
    assert.ok(nt.includes(U.tech)); for (const x of [U.sales, U.exe, U.wh, U.view]) assert.ok(!nt.includes(x), 'لا إشعار لغير المعني');

    // المواصفات والانتقال: كل جهة في مرحلتها فقط
    assert.equal((await techU('POST', `${D}/${full.id}/advance`, { from: 'AWAITING_TECH' })).statusCode, 409, 'بلا مواصفات');
    assert.equal((await sales('PUT', `${D}/${full.id}/spec`, { spec: { gsm: 180 } })).statusCode, 403);
    assert.equal((await techU('PUT', `${D}/${full.id}/spec`, { spec: { gsm: 180, width: 150 } })).statusCode, 200);
    assert.equal((await exeU('POST', `${D}/${full.id}/advance`, { from: 'AWAITING_TECH' })).statusCode, 403, 'التنفيذ لا يتجاوز الدراسة');
    assert.equal((await techU('POST', `${D}/${full.id}/advance`, { from: 'AWAITING_TECH' })).statusCode, 200);
    const again = (await techU('POST', `${D}/${full.id}/advance`, { from: 'AWAITING_TECH' })).json().data;
    assert.equal(again.duplicate, true, 'الضغط المتكرر لا يقفز'); assert.equal(await st(full.id), 'AWAITING_MFG');
    assert.equal((await techU('POST', `${D}/${full.id}/advance`, { from: 'AWAITING_MFG' })).statusCode, 403, 'الفني لا يحرك التنفيذ');
    assert.equal((await exeU('PUT', `${D}/${full.id}/progress`, { expectedReadyDate: '2030-02-01' })).statusCode, 200);
    for (const from of ['AWAITING_MFG', 'WEAVING', 'AWAITING_FINISHING', 'FINISHING']) assert.equal((await exeU('POST', `${D}/${full.id}/advance`, { from })).statusCode, 200, from);
    assert.equal(await st(full.id), 'AWAITING_QC_RECEIPT');
    assert.equal((await exeU('POST', `${D}/${full.id}/advance`, { from: 'AWAITING_QC_RECEIPT' })).statusCode, 403, 'الاستلام الفعلي للمخزن');
    assert.equal((await sales('POST', `${D}/${full.id}/advance`, { from: 'AWAITING_QC_RECEIPT' })).statusCode, 403);
    assert.equal((await whU('POST', `${D}/${full.id}/advance`, { from: 'AWAITING_QC_RECEIPT' })).statusCode, 200);
    assert.equal(await st(full.id), 'READY_IN_STOCK');
    assert.ok((await q('SELECT receipt_confirmed_at FROM direct_mfg_orders WHERE id=$1', [full.id]))[0].receipt_confirmed_at);
    assert.equal((await gmU('POST', `${D}/${full.id}/cancel`, { reason: 'x' })).statusCode, 409, 'الجاهزة لا تلغى');

    // التعليق والإلغاء والإرجاع بأسباب إلزامية
    assert.equal((await exeU('POST', `${D}/${lite.id}/hold`, { reason: '' })).statusCode, 400);
    assert.equal((await exeU('POST', `${D}/${lite.id}/hold`, { reason: 'بانتظار الخيوط' })).statusCode, 200);
    assert.equal(await st(lite.id), 'ON_HOLD');
    assert.equal((await exeU('POST', `${D}/${lite.id}/advance`, { from: 'ON_HOLD' })).statusCode, 409);
    assert.equal((await exeU('POST', `${D}/${lite.id}/resume`)).statusCode, 200);
    assert.equal(await st(lite.id), 'AWAITING_MFG', 'يعود لمرحلته السابقة');
    assert.equal((await exeU('POST', `${D}/${lite.id}/return`, { reason: '' })).statusCode, 400);
    assert.equal((await exeU('POST', `${D}/${lite.id}/return`, { reason: 'المواصفات ناقصة' })).statusCode, 200);
    assert.equal(await st(lite.id), 'RETURNED_FOR_EDIT');
    assert.equal((await techU('POST', `${D}/${lite.id}/resubmit`, {})).statusCode, 403, 'إعادة الإرسال للمبيعات');
    assert.equal((await sales('POST', `${D}/${lite.id}/resubmit`, { description: 'مُعدّل' })).statusCode, 200);
    assert.equal(await st(lite.id), 'AWAITING_MFG');
    assert.equal((await exeU('POST', `${D}/${lite.id}/cancel`, { reason: 'x' })).statusCode, 403, 'الإلغاء للمبيعات/المدير');
    assert.equal((await sales('POST', `${D}/${lite.id}/cancel`, { reason: '' })).statusCode, 400);
    assert.equal((await sales('POST', `${D}/${lite.id}/cancel`, { reason: 'العميل ألغى' })).statusCode, 200);
    assert.equal(await st(lite.id), 'CANCELLED');
    const evs = (await q("SELECT event_type,note FROM direct_mfg_events WHERE order_id=$1 ORDER BY created_at", [lite.id])).map((e: { event_type: string }) => e.event_type);
    assert.deepEqual(evs, ['CREATED', 'HELD', 'RESUMED', 'RETURNED', 'RESUBMITTED', 'CANCELLED']);

    // التدخل وإعادة التعيين للمدير العام فقط
    assert.equal((await exeU('POST', `${D}/${custom.id}/reassign`, { mfgUserId: U.exe, reason: 'x' })).statusCode, 403);
    assert.equal((await gmU('POST', `${D}/${custom.id}/reassign`, { mfgUserId: U.exe, reason: 'توزيع العمل' })).statusCode, 200);
    assert.equal((await gmU('POST', `${D}/${custom.id}/advance`, { from: 'AWAITING_MFG' })).statusCode, 200, 'المدير يتدخل');

    // العرض فقط يرى ولا يغيّر
    assert.equal((await viewU('GET', D)).statusCode, 200);
    assert.equal((await viewU('POST', `${D}/${custom.id}/advance`, { from: 'AWAITING_QC_RECEIPT' })).statusCode, 403);
    assert.equal((await as('sales')('GET', `${D}/kpis`)).statusCode, 200);
    // بلا صلاحية directmfg إطلاقاً
    const nbId = randomUUID(); await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$2,'u_nb','x','viewer',true,'nb')", [nbId, co]);
    const nobodyTok = tok(nbId, 'viewer', []);
    assert.equal((await app.inject({ method: 'GET', url: D, headers: { authorization: `Bearer ${nobodyTok}` } })).statusCode, 403);

    // لا أوامر إنتاج ولا خصم خيوط ولا حركات مخزنية أو مالية من حالات التتبع
    assert.equal(await side(), before);
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

