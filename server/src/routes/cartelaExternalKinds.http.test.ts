import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('two kinds of external cartelas: TREE linked explicitly, STANDALONE untouched, explicit conversion preserves identity', {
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

    const adm = as('admin');
    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    const m = await cat(null, '', 'SATIN K'), d = await cat(m, '300000', '');
    const red = await cat(d, '', 'احمر'); await cat(red, 'V1', '');
    const blue = await cat(d, '', 'ازرق'); await cat(blue, 'V2', '');
    let gn = 0;
    const gen = (extra: Record<string, unknown>) => adm('POST', '/api/cartela/generate', { title: 't', artCode: 'SATIN K', designNo: '300000', colour: 'c' + (++gn), ...extra });

    // 1) مستقلة: لا ربط حتى مع تطابق تام، ولا اقتراحات، وتُرفض عمليات الربط
    const st = await gen({ externalKind: 'STANDALONE' }); assert.equal(st.statusCode, 201, st.body);
    const stId = st.json().data.id as string; assert.equal(st.json().data.external_kind, 'STANDALONE');
    assert.equal((await q('SELECT fabric_item_id FROM cartela_labels WHERE id=$1', [stId]))[0].fabric_item_id, null);
    assert.equal((await adm('GET', `/api/cartela/${stId}/color-suggestions`)).json().data.standalone, true);
    assert.equal((await adm('POST', `/api/cartela/${stId}/link-tree`, {})).statusCode, 400);
    assert.equal((await adm('POST', `/api/cartela/${stId}/tree-colors`, { name: 'اخضر', code: 'V9' })).statusCode, 400);
    assert.equal((await q("SELECT count(*)::int n FROM fabric_categories WHERE name='اخضر'"))[0].n, 0, 'لا تعريفات جديدة بالشجرة');
    const ls = (await adm('GET', '/api/cartela/link-suggestions')).json().data as any[];
    assert.ok(!ls.some((r) => r.cartela_id === stId), 'المستقلة خارج اقتراحات الربط');
    // تعديل الشجرة لا يمسّها
    await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order) VALUES ($1,$2,1,'V1',$3,'احمر',1)", [co, stId, `${st.json().data.serial_no}-V1`]);
    await adm('PUT', `/api/fabric/categories/${red}`, { name: 'احمر غامق', code: '', parent_id: d });
    assert.equal((await q('SELECT name_ar FROM cartela_label_colors WHERE cartela_label_id=$1', [stId]))[0].name_ar, 'احمر');

        // كارتيلة رئيسية واحدة لكل خامة+دسان: الثانية مرفوضة ما دامت المستقلة بالهوية نفسها
    const dupG = await gen({ externalKind: 'TREE', treeLevel2Id: d }); assert.equal(dupG.statusCode, 409, dupG.body); assert.equal(dupG.json().code, 'CARTELA_DUPLICATE'); assert.equal(dupG.json().existing.id, stId);
    await q("UPDATE cartela_labels SET design_no='OLD-300000' WHERE id=$1", [stId]);
// 2) مرتبطة بالشجرة عند الإنشاء: تُربط صراحةً وتجلب الألوان بلا مخزون
    const tr = await gen({ externalKind: 'TREE', treeLevel2Id: d }); assert.equal(tr.statusCode, 201, tr.body);
    const trId = tr.json().data.id as string;
    assert.ok((await q('SELECT fabric_item_id FROM cartela_labels WHERE id=$1', [trId]))[0].fabric_item_id);
    assert.equal((await q('SELECT external_kind FROM cartela_labels WHERE id=$1', [trId]))[0].external_kind, 'TREE');
    assert.equal((await adm('GET', `/api/cartela/${trId}/color-suggestions`)).json().data.candidates.length, 2);
    // TREE بلا تطابق: تُرفض ولا تُنشأ
    const cnt = (await q('SELECT count(*)::int n FROM cartela_labels'))[0].n;
    const none = await gen({ externalKind: 'TREE', artCode: 'NOPE', designNo: '1' }); assert.equal(none.statusCode, 400, none.body);
    assert.equal((await q('SELECT count(*)::int n FROM cartela_labels'))[0].n, cnt);

    // 3) قديمة (بلا نوع) وتطابق تام: لا تُربط تلقائياً بالإنشاء ولا بالتعديل
    // (التكرار القديم موجود بالإنتاج؛ يُحاكى بتعطيل الحارس داخل معاملة الاختبار لأن الإنشاء الجديد صار مرفوضاً)
    await q('ALTER TABLE cartela_labels DISABLE TRIGGER trg_cartela_labels_identity_guard');
    const legacyRes = await adm('POST', '/api/cartela', { artCode: 'SATIN K', designNo: '300000', title: 'old', colour: 'cOld' });
    assert.equal(legacyRes.statusCode, 409, 'الإنشاء العادي مرفوض بالتكرار تطبيقياً قبل الحارس');
    await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,serial_no) VALUES ($1,'old','SATIN K','300000','9990')", [co]);
    await q('ALTER TABLE cartela_labels ENABLE TRIGGER trg_cartela_labels_identity_guard');
    const legacy = { id: (await q("SELECT id FROM cartela_labels WHERE serial_no='9990'"))[0].id as string };
    assert.equal((await q('SELECT fabric_item_id,external_kind FROM cartela_labels WHERE id=$1', [legacy.id]))[0].fabric_item_id, null);

    // 4) التحويل الصريح: معاينة ثم تأكيد؛ الرقم/الباركود/الكود/الاسم/الترتيب لا تتغير
    await q('ALTER TABLE cartela_labels DISABLE TRIGGER trg_cartela_labels_identity_guard');
    const lg = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,serial_no,external_kind) VALUES ($1,'L','SATIN K','300000','9991','STANDALONE') RETURNING *", [co]))[0];
    await q('ALTER TABLE cartela_labels ENABLE TRIGGER trg_cartela_labels_identity_guard');
    for (const [no, code, nm] of [[1, 'V2', 'ازرق'], [2, 'V1', 'احمر'], [3, 'V5', 'اصفر']] as const)
      await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order) VALUES ($1,$2,$3,$4,$5,$6,$3)", [co, lg.id, no, code, `${lg.serial_no}-${code}`, nm]);
    const snap = async () => (await q('SELECT color_no,color_code,barcode_code,name_ar,sort_order FROM cartela_label_colors WHERE cartela_label_id=$1 ORDER BY color_no', [lg.id]));
    const before = await snap(), serialBefore = lg.serial_no;
    const pv = (await adm('GET', `/api/cartela/${lg.id}/convert-to-tree/preview`)).json().data;
    assert.equal(pv.treeMatched, true);
    assert.deepEqual(pv.colours.map((c: any) => c.status), ['MATCHED', 'NAME_DIFFERS', 'NOT_IN_TREE']);
    assert.equal((await q('SELECT fabric_item_id FROM cartela_labels WHERE id=$1', [lg.id]))[0].fabric_item_id, null, 'المعاينة لا تغيّر شيئاً');
    assert.equal((await adm('POST', `/api/cartela/${lg.id}/convert-to-tree`, {})).statusCode, 400, 'بلا تأكيد صريح');
    const cv = await adm('POST', `/api/cartela/${lg.id}/convert-to-tree`, { confirm: true }); assert.equal(cv.statusCode, 200, cv.body);
    const row = (await q('SELECT serial_no,external_kind,fabric_item_id FROM cartela_labels WHERE id=$1', [lg.id]))[0];
    assert.equal(row.serial_no, serialBefore); assert.equal(row.external_kind, 'TREE'); assert.ok(row.fabric_item_id);
    assert.deepEqual(await snap(), before, 'الأكواد والأسماء والباركودات والترتيب ثابتة');
    assert.equal((await q('SELECT count(*)::int n FROM cartela_label_colors WHERE cartela_label_id=$1 AND fabric_color_id IS NOT NULL', [lg.id]))[0].n, 1, 'ربط اللون المطابق تماماً فقط');
    assert.equal((await q("SELECT count(*)::int n FROM audit_logs WHERE action='CARTELA_CONVERTED_TO_TREE'"))[0].n, 1);
    assert.equal((await adm('POST', `/api/cartela/${lg.id}/convert-to-tree`, { confirm: true })).statusCode, 409, 'لا تحويل مزدوج');

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
