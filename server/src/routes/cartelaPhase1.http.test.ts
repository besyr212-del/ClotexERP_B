import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('cartela routes: exact link matching, taxonomy color source, historical refs kept, serial/barcodes stable', {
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
    const item = async (name: string, code: string) => (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,$2,$3,$4,'FINISHED') RETURNING id", [co, `IMP-${name.replaceAll(' ', '-')}-${code}`, code, name]))[0].id as string;
    const color = async (n: string, c: string, active = true) => (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,$4) RETURNING id", [co, n, c, active]))[0].id as string;
    const variant = async (it: string, cl: string, vc: string, active = true) => (await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,$4,$5) RETURNING id", [co, it, cl, vc, active]))[0].id as string;
    const items: Record<string, string> = {};
    for (const c of ['265000', '265001', '265002', '265003', '265004']) items[c] = await item('SHIRT GABARDEEN', c);
    const blue = await color('ازرق', 'V1'), blk = await color('اسود', 'V1000', false), gray = await color('رمادي', 'V2');
    await variant(items['265002'], blue, 'S-V1'); await variant(items['265002'], gray, 'S-V2');
    await variant(items['265002'], blk, 'S-V1000', false);
    await variant(items['265001'], gray, 'T-V2'); // دسان آخر بنفس الاسم

    // 1) كارتيلة خارجية غير مرتبطة: لا اقتراح بالاسم وحده
    const ext = (await adm('POST', '/api/cartela', { artCode: 'SHIRT GABARDEEN', designNo: 'IMP-SHIRT-GABARDEEN-265002', title: 'x' })).json().data;
    assert.equal(ext.design_no ?? ext.designNo, '265002', 'تنظيف كود الدسان عند الحفظ');
    const sug = (await adm('GET', '/api/cartela/link-suggestions')).json().data as Array<{ cartela_id: string; item_id: string; internal_code: string }>;
    const mine = sug.filter((s) => s.cartela_id === ext.id);
    assert.equal(mine.length, 1, 'اقتراح واحد فقط');
    assert.equal(mine[0].item_id, items['265002']);
    assert.equal(mine[0].internal_code, '265002', 'كود تجاري لا IMP-');
    // لا اقتراح إن لم يوجد دسان مطابق
    const none = (await adm('POST', '/api/cartela', { artCode: 'SHIRT GABARDEEN', designNo: '999999' })).json().data;
    assert.equal(sug.filter((s) => s.cartela_id === none.id).length, 0);

    // 2) خادمياً: ربط بخامة هويتها تختلف عن الدسان مرفوض
    const bad = await adm('POST', '/api/cartela/generate', { artCode: 'SHIRT GABARDEEN', designNo: '265002', fabricItemId: items['265001'] });
    assert.equal(bad.statusCode, 409); assert.equal(bad.json().code, 'ITEM_IDENTITY_MISMATCH');
    const badLink = await adm('PUT', `/api/cartela/${none.id}`, { artCode: 'SHIRT GABARDEEN', designNo: '999999', fabricItemId: items['265003'], serialNo: none.serial_no });
    assert.equal(badLink.statusCode, 409);

        // كارتيلة رئيسية واحدة لكل خامة+دسان: الكارتيلة الخارجية القديمة تمنع الإنشاء الثاني
    const dupTry = await adm('POST', '/api/cartela/generate', { artCode: 'SHIRT GABARDEEN', designNo: '265002', fabricItemId: items['265002'] });
    assert.equal(dupTry.statusCode, 409); assert.equal(dupTry.json().code, 'CARTELA_DUPLICATE'); assert.equal(dupTry.json().existing.id, ext.id);
    await q("UPDATE cartela_labels SET design_no='OLD-265002' WHERE id=$1", [ext.id]);
// 3) ربط صحيح بدسان بلا مخزون أصلاً
    const ok = await adm('POST', '/api/cartela/generate', { artCode: 'SHIRT GABARDEEN', designNo: '265002', fabricItemId: items['265002'] });
    assert.equal(ok.statusCode, 201);
    const cart = ok.json().data; const serial = cart.serial_no ?? cart.serialNo;
    // 4) الألوان من الشجرة: فعّالة فقط ولو بلا مخزون؛ المعطّل (V1000) مستبعد
    const opts = (await adm('GET', `/api/cartela/${cart.id}/colors/catalog-options`)).json().data as Array<{ id: string; name_ar: string; color_code: string }>;
    assert.deepEqual(opts.map((o) => o.color_code).sort(), ['V1', 'V2']);
    assert.ok(!opts.some((o) => o.color_code === 'V1000'));
    // 5) إضافة لون: الاسم والكود من الشجرة لا من الواجهة
    const added = await adm('POST', `/api/cartela/${cart.id}/colors`, { colorCode: 'ZZ9', nameAr: 'اسم مزوَّر', fabricColorId: blue });
    assert.equal(added.statusCode, 201);
    const row = added.json().data;
    assert.equal(row.colorCode ?? row.color_code, 'V1'); assert.equal(row.nameAr ?? row.name_ar, 'ازرق');
    // لون غير فعّال بالشجرة مرفوض
    const rej = await adm('POST', `/api/cartela/${cart.id}/colors`, { colorCode: 'V1000', nameAr: 'اسود', fabricColorId: blk });
    assert.equal(rej.statusCode, 400);
    // 6) مرجع تاريخي: لون معطّل سبق حفظه بكارتيلة يبقى ظاهراً في الفهرس ومستبعداً من الاقتراحات
    await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,9,'V1000',$3,'اسود','',$4,9)", [co, cart.id, `${serial}-V1000`, blk]);
    const idx = (await adm('GET', '/api/cartela/colors-index')).json().data as Array<{ color_code: string; dsan_code?: string; barcode_code: string }>;
    const hist = idx.find((x) => x.color_code === 'V1000');
    assert.ok(hist, 'المرجع التاريخي باقٍ'); assert.equal(hist!.dsan_code, '265002');
    assert.ok(idx.every((x) => x.dsan_code === undefined || !/IMP-/.test(x.dsan_code)));
    const opts2 = (await adm('GET', `/api/cartela/${cart.id}/colors/catalog-options`)).json().data as Array<{ color_code: string }>;
    assert.ok(!opts2.some((o) => o.color_code === 'V1000'));
    // 7) الرقم التسلسلي وباركودات الألوان ثابتة
    const after = (await q('SELECT serial_no FROM cartela_labels WHERE id=$1', [cart.id]))[0].serial_no;
    assert.equal(after, serial);
    assert.equal((await q("SELECT barcode_code FROM cartela_label_colors WHERE cartela_label_id=$1 AND color_code='V1000'", [cart.id]))[0].barcode_code, `${serial}-V1000`);
    // 8) الشجرة التشغيلية: لا معطّل ولا أكواد تقنية ولا أبناؤهما؛ includeInactive للإدارة فقط
    const cat = async (parent: string | null, name: string, active = true) => (await q("INSERT INTO fabric_categories(company_id,parent_id,code,name,is_active) VALUES ($1,$2,$3,$3,$4) RETURNING id", [co, parent, name, active]))[0].id as string;
    const m1 = await cat(null, 'MATX'); const dOk = await cat(m1, '1111'), dImp = await cat(m1, 'IMP-MATX-2222'), dOff = await cat(m1, '3333', false);
    await cat(dOk, 'ازرق'); await cat(dImp, 'ازرق'); await cat(dOff, 'ازرق');
    const names = async (qs: string) => ((await adm('GET', `/api/fabric/categories${qs}`)).json().data as Array<{ name: string; id: string }>).filter((x) => [dOk, dImp, dOff].includes(x.id) || x.name === 'ازرق').length;
    assert.equal(await names(''), 2, 'العقدة الصالحة وابنها فقط');
    assert.equal(await names('?includeInactive=1'), 6);
    const tree = (await adm('GET', '/api/fabric/categories/tree')).json().data as Array<{ name: string; children: Array<{ name: string }> }>;
    assert.deepEqual(tree.find((x) => x.name === 'MATX')!.children.map((c) => c.name), ['1111']);
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
