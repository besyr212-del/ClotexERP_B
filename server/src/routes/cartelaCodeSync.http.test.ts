import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('tree colour-code edit reaches only the cartelas of the same material+dsan (linked only; unlinked externals untouched), id and barcodes of others untouched', {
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
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,$3,$4) RETURNING id', [co, parent, code, name]))[0].id as string;
    const mk = async (mat: string, dsan: string, colour: string, code: string) => {
      const l1 = await cat(null, '', mat), l2 = await cat(l1, dsan, ''), l3 = await cat(l2, '', colour), l4 = await cat(l3, code, '');
      return { l4 };
    };
    const A = await mk('MAT A', '265000', 'احمر', 'V1');
    const B = await mk('MAT B', '270000', 'احمر', 'V1');
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name) VALUES ($1,'265000','265000','MAT A') RETURNING id", [co]))[0].id as string;
    const linked = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,serial_no,fabric_item_id) VALUES ($1,'a','MAT A','265000','0001',$2) RETURNING id", [co, item]))[0].id as string;
    // تكرار قديم (خارجية بهوية المرتبطة نفسها) موجود فعلياً بالإنتاج: نُنشئه بتعطيل حارس الهوية داخل معاملة الاختبار فقط
    await q('ALTER TABLE cartela_labels DISABLE TRIGGER trg_cartela_labels_identity_guard');
    const external = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,serial_no) VALUES ($1,'e','MAT A','265000','0002') RETURNING id", [co]))[0].id as string;
    await q('ALTER TABLE cartela_labels ENABLE TRIGGER trg_cartela_labels_identity_guard');
    const otherMat = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,serial_no) VALUES ($1,'b','MAT B','270000','0003') RETURNING id", [co]))[0].id as string;
    for (const [c, s] of [[linked, '0001'], [external, '0002'], [otherMat, '0003']]) await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order) VALUES ($1,$2,1,'V1',$3,'احمر',1)", [co, c, `${s}-V1`]);
    const code = async (id: string) => (await q('SELECT color_code,barcode_code FROM cartela_label_colors WHERE cartela_label_id=$1', [id]))[0];

    const put = await adm('PUT', `/api/fabric/categories/${A.l4}`, { code: 'V9', name: '', parent_id: (await q('SELECT parent_id FROM fabric_categories WHERE id=$1', [A.l4]))[0].parent_id });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal((await code(linked)).color_code, 'V9', 'المرتبطة بالخامة نفسها تتبع الشجرة');
    assert.equal((await code(external)).color_code, 'V1', 'الخارجية غير المرتبطة (مستقلة/قديمة) لا تتأثر بتعديل الشجرة');
    assert.equal((await code(otherMat)).color_code, 'V1', 'كارتيلة خامة أخرى بالكود نفسه لا تُمَس');
    assert.equal((await code(otherMat)).barcode_code, '0003-V1');
    // تعديل اسم اللون بالشجرة: ينعكس على ألوان كارتيلات الخامة+الدسان نفسهما فقط، والكود والباركود ثابتان
    const l3A = (await q('SELECT parent_id FROM fabric_categories WHERE id=$1', [A.l4]))[0].parent_id as string;
    const l2A = (await q('SELECT parent_id FROM fabric_categories WHERE id=$1', [l3A]))[0].parent_id as string;
    await q("UPDATE fabric_categories SET code='V9' WHERE id=$1", [A.l4]);
    const nameOf = async (id: string) => (await q('SELECT name_ar FROM cartela_label_colors WHERE cartela_label_id=$1', [id]))[0].name_ar;
    const barBefore = (await code(linked)).barcode_code;
    const rn = await adm('PUT', `/api/fabric/categories/${l3A}`, { name: 'احمر غامق', code: '', parent_id: l2A });
    assert.equal(rn.statusCode, 200, rn.body);
    assert.equal(await nameOf(linked), 'احمر غامق'); assert.equal(await nameOf(external), 'احمر', 'الخارجية غير المرتبطة لا يتغير اسمها');
    assert.equal(await nameOf(otherMat), 'احمر', 'خامة أخرى بالاسم نفسه لا تُمَس');
    assert.equal((await code(linked)).barcode_code, barBefore, 'الباركود لا يتغير بتعديل الاسم');
    void B;
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
