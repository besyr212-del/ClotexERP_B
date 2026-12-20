import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** ألوان الكارتيلات المرتبطة بخامة: تعارض مع الشجرة يُرفض على كل المسارات (خادم + قاعدة بيانات)، والمكرر يُرفض، والاستثناءات الصريحة تعمل. */
test('cartela colours: tree conflict rejected on create/edit paths (409 CLASSIFICATION_CONFLICT), duplicates rejected, explicit shade/bulk exceptions work', {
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
    const co = randomUUID(), user = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','تجريبي',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const adm = (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    const m = await cat(null, '', 'TOKYO'), d = await cat(m, '303', '');
    const beige = await cat(d, '', 'بيج'); await cat(beige, 'V4', '');
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'303','303','TOKYO','FINISHED') RETURNING id", [co]))[0].id as string;

    const cr = await adm('POST', '/api/cartela/generate', { title: 'TOKYO 303', artCode: 'TOKYO', designNo: '303', fabricItemId: item, colour: 'تجربة' });
    assert.equal(cr.statusCode, 201, cr.body);
    const cid = cr.json().data.id as string;
    assert.ok((await q('SELECT fabric_item_id FROM cartela_labels WHERE id=$1', [cid]))[0].fabric_item_id, 'الكارتيلة مرتبطة بالخامة');
    const colors0 = Number((await q('SELECT count(*)::int n FROM cartela_label_colors WHERE cartela_label_id=$1', [cid]))[0].n);
    const colors = async () => Number((await q('SELECT count(*)::int n FROM cartela_label_colors WHERE cartela_label_id=$1', [cid]))[0].n) - colors0;

    // إضافة لون بكود يخالف الشجرة ← 409 + رمز التعارض + تفاصيل منظَّمة، ولا صف
    const bad = await adm('POST', `/api/cartela/${cid}/colors`, { colorCode: 'V1', nameAr: 'بيج' });
    assert.equal(bad.statusCode, 409, bad.body); assert.equal(bad.json().code, 'CLASSIFICATION_CONFLICT'); assert.equal(bad.json().conflict.kind, 'TREE');
    assert.equal(await colors(), 0);
    // بالكود المعتمد ← 201
    const good = await adm('POST', `/api/cartela/${cid}/colors`, { colorCode: 'V4', nameAr: 'بيج' });
    assert.equal(good.statusCode, 201, good.body);
    assert.equal(await colors(), 1);
    // تكرار نفس الكود على نفس الكارتيلة ← 409 DUPLICATE (وليس تعارض تصنيف) ولا صف ثانٍ
    const dup = await adm('POST', `/api/cartela/${cid}/colors`, { colorCode: 'V4', nameAr: 'بيج' });
    assert.equal(dup.statusCode, 409); assert.equal(dup.json().code, 'DUPLICATE'); assert.equal(await colors(), 1);
    // تعديل اللون إلى كود يخالف الشجرة ← 409 ويبقى الكود الأصلي
    const swId = good.json().data.id as string;
    const put = await adm('PUT', `/api/cartela/color-swatches/${swId}`, { colorCode: 'V1', nameAr: 'بيج' });
    assert.equal(put.statusCode, 409, put.body); assert.equal(put.json().code, 'CLASSIFICATION_CONFLICT');
    assert.equal((await q('SELECT color_code FROM cartela_label_colors WHERE id=$1', [swId]))[0].color_code.toLowerCase(), 'v4');
    // قرار درجة صريح ثم إعادة المحاولة ← يُقبل
    const sh = await adm('POST', '/api/entry-conflicts/shade', { itemId: item, colorName: 'بيج', colorCode: 'V1', reason: 'درجة موثّقة' });
    assert.equal(sh.statusCode, 200, sh.body);
    const again = await adm('POST', `/api/cartela/${cid}/colors`, { colorCode: 'V1', nameAr: 'بيج' });
    assert.equal(again.statusCode, 201, again.body);
    // طبقة قاعدة البيانات مباشرة: كود غير معتمد بلا درجة ← مرفوض؛ وآلية التجاوز الرسمية (مزامنة الشجرة) تعمل
    await db.query('SAVEPOINT s1');
    await assert.rejects(() => q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,sort_order) VALUES ($1,$2,9,'V9','B9','بيج','',9)", [co, cid]), /تعارض تصنيف/);
    await db.query('ROLLBACK TO SAVEPOINT s1');
    await q("SELECT set_config('app.taxonomy_bulk','on',true)");
    await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,sort_order) VALUES ($1,$2,9,'V9','B9','بيج','',9)", [co, cid]);
    await q("SELECT set_config('app.taxonomy_bulk','off',true)");
    // كارتيلة خارجية غير مرتبطة بخامة: بياناتها التجارية تبقى حرة
    const ex = await adm('POST', '/api/cartela', { artCode: 'EXT', designNo: '1', title: 'خارجية' });
    assert.equal(ex.statusCode, 201, ex.body);
    const exOk = await adm('POST', `/api/cartela/${ex.json().data.id}/colors`, { colorCode: 'ZZ1', nameAr: 'بيج' });
    assert.equal(exOk.statusCode, 201, exOk.body);

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
