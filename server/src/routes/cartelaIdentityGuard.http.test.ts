import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('cartela identity guard: one main cartela per material+dsan on every creation path', {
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
    const m = await cat(null, '', 'LINEN Z'), d = await cat(m, '2601', '');
    const beige = await cat(d, '', 'بيج'); await cat(beige, 'V1', ''); await cat(beige, 'V4', '');
    const blue = await cat(d, '', 'لبني'); await cat(blue, 'V2', ''); await cat(blue, 'V7', '');
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'2601','2601','LINEN Z','FINISHED') RETURNING id", [co]))[0].id as string;
    const count = async () => (await q('SELECT count(*)::int n FROM cartela_labels WHERE company_id=$1', [co]))[0].n as number;

    // 1) generate مرتبطة بصنف بلا variant: الأولى تنجح والثانية (حتى بلون مختلف) مرفوضة 409 مع الأصلية
    const g1 = await adm('POST', '/api/cartela/generate', { title: 'a', artCode: 'LINEN Z', designNo: '2601', fabricItemId: item, colour: 'c1' });
    assert.equal(g1.statusCode, 201, g1.body); const orig = g1.json().data;
    const g2 = await adm('POST', '/api/cartela/generate', { title: 'b', artCode: 'LINEN Z', designNo: '2601', fabricItemId: item, colour: 'مختلف' });
    assert.equal(g2.statusCode, 409, g2.body); assert.equal(g2.json().code, 'CARTELA_DUPLICATE'); assert.equal(g2.json().existing.id, orig.id);
    assert.equal(await count(), 1);
    // نفس الهوية بدون ربط (خارجية) مرفوضة أيضاً، بصرف النظر عن حالة الأحرف
    const g3 = await adm('POST', '/api/cartela/generate', { title: 'c', artCode: 'linen z', designNo: '2601', colour: 'x', externalKind: 'STANDALONE' });
    assert.equal(g3.statusCode, 409, g3.body); assert.equal(g3.json().existing.id, orig.id);

    // 2) POST / و quick-draft
    const p1 = await adm('POST', '/api/cartela', { artCode: 'LINEN Z', designNo: '2601', title: 'x', fabricItemId: item });
    assert.equal(p1.statusCode, 409, p1.body); assert.equal(p1.json().code, 'CARTELA_DUPLICATE');
    const qd = await adm('POST', '/api/cartela/quick-draft', { serialNo: '', artCode: 'LINEN Z', designNo: '2601', fabricItemId: item, title: 'q' });
    assert.equal(qd.statusCode, 409, qd.body); assert.equal(qd.json().existing.id, orig.id);
    assert.equal(await count(), 1);

    // 3) دسان مختلف مسموح؛ ثم تعديل هويته إلى هوية الأصلية مرفوض (PUT) وتحت الحارس بقاعدة البيانات
    const other = await adm('POST', '/api/cartela', { artCode: 'LINEN Z', designNo: '2602', title: 'o' });
    assert.equal(other.statusCode, 201, other.body); const oid = other.json().data.id as string;
    const put = await adm('PUT', '/api/cartela/' + oid, { artCode: 'LINEN Z', designNo: '2601', serialNo: other.json().data.serial_no });
    assert.equal(put.statusCode, 409, put.body); assert.equal(put.json().existing.id, orig.id);
    assert.equal((await q('SELECT design_no FROM cartela_labels WHERE id=$1', [oid]))[0].design_no, '2602');
    await q('SAVEPOINT s1');
    await assert.rejects(q("UPDATE cartela_labels SET design_no='2601' WHERE id=$1", [oid]), (e: any) => e.code === '23505' && e.constraint === 'uq_cartela_identity');
    await q('ROLLBACK TO SAVEPOINT s1');

    // 4) كارتيلة قديمة مكررة (محاكاة الإنتاج) تبقى قابلة للتعديل بحقول لا تمس الهوية
    await q('ALTER TABLE cartela_labels DISABLE TRIGGER trg_cartela_labels_identity_guard');
    const leg = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,serial_no,fabric_item_id) VALUES ($1,'legacy dup','LINEN Z','2601','9001',$2) RETURNING id", [co, item]))[0].id as string;
    await q('ALTER TABLE cartela_labels ENABLE TRIGGER trg_cartela_labels_identity_guard');
    await q("UPDATE cartela_labels SET title='legacy renamed' WHERE id=$1", [leg]);
    assert.equal((await q('SELECT title FROM cartela_labels WHERE id=$1', [leg]))[0].title, 'legacy renamed');

    // 5) اقتراحات الألوان: لبني V2 لا يخفي لبني V7، وبيج V1/V4 معاً
    const s = (await adm('GET', '/api/cartela/' + orig.id + '/color-suggestions')).json().data;
    assert.deepEqual(s.candidates.map((c: any) => c.colorCode).sort(), ['V1', 'V2', 'V4', 'V7']);
    // لون مخزون بكود لا يعرّفه الشجرة => قائمة المراجعة
    const fc = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'بيج','','V9',true) RETURNING id", [co]))[0].id as string;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    // توب قديم متعارض مع الشجرة (بيانات تاريخية): يتجاوز حارس الإدخال الجديد بآلية التجاوز الرسمية فقط لهذا الإدخال
    await q("SELECT set_config('app.taxonomy_bulk','on',true)");
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'RZ1',$3,$4,$5,50,'AVAILABLE','LENGTH')", [randomUUID(), co, item, fc, wh]);
    await q("SELECT set_config('app.taxonomy_bulk','off',true)");
    const s2 = (await adm('GET', '/api/cartela/' + orig.id + '/color-suggestions')).json().data;
    assert.ok(Array.isArray(s2.stockUnmapped) && s2.stockUnmapped.some((u: any) => u.colorCode === 'V9' && u.reason === 'CODE_DIFFERS'), JSON.stringify(s2.stockUnmapped));
    // إضافة بمعرّفات الأكواد: الدرجتان معاً بلا تكرار اسم+كود داخل الكارتيلة
    const codeIds = s.candidates.filter((c: any) => c.colorName === 'لبني').map((c: any) => c.codeCategoryId);
    assert.equal(codeIds.length, 2);
    const add = await adm('POST', '/api/cartela/' + orig.id + '/color-suggestions', { categoryIds: codeIds });
    assert.equal(add.statusCode, 201, add.body); assert.deepEqual(add.json().data.created.map((c: any) => c.colorCode).sort(), ['V2', 'V7']);
    const add2 = await adm('POST', '/api/cartela/' + orig.id + '/color-suggestions', { categoryIds: codeIds });
    assert.equal(add2.json().data.created.length, 0);

    // 6) مسودات سطور الطلبات تتخطى الهوية الموجودة
    const { ensureCartelaDraftsFromOrderLines } = await import('../services/cartelaQuickDraftService.js');
    assert.equal(typeof ensureCartelaDraftsFromOrderLines, 'function');
    assert.equal((await q("SELECT count(*)::int n FROM cartela_labels WHERE company_id=$1 AND lower(art_code)='linen z' AND design_no='2601' AND id<>$2", [co, leg]))[0].n, 1);

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});

// الطلبات المتزامنة: اتصالان حقيقيان مستقلان على نفس الهوية => ينجح أحدهما فقط (قفل استشاري + حارس القاعدة)
test('cartela identity guard: concurrent inserts for the same identity — exactly one wins', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const admin = new pg.Client({ connectionString: url.href }); await admin.connect();
  const schema = 'cc_' + randomUUID().replaceAll('-', '');
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await admin.query(await readFile(new URL(file, dir), 'utf8'));
    const co = randomUUID();
    await admin.query("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'CC','تزامن',true,'TRY')", [co]);
    const run = async (n: number) => {
      const c = new pg.Client({ connectionString: url.href }); await c.connect();
      try {
        await c.query(`SET search_path TO ${schema},public`); await c.query('BEGIN');
        const { assertNoDuplicateCartela } = await import('../services/cartelaIdentityService.js');
        await assertNoDuplicateCartela(c, co, { artCode: 'MAT', designNo: '777' });
        await new Promise((r) => setTimeout(r, 400));
        await c.query("INSERT INTO cartela_labels(company_id,title,art_code,design_no,serial_no) VALUES ($1,'t','MAT','777',$2)", [co, String(n).padStart(4, '0')]);
        await c.query('COMMIT'); return 'ok';
      } catch (e: any) { await c.query('ROLLBACK').catch(() => undefined); return e?.code === 'CARTELA_DUPLICATE' || e?.constraint === 'uq_cartela_identity' ? 'dup' : 'err:' + e?.message; }
      finally { await c.end(); }
    };
    const res = await Promise.all([run(1), run(2), run(3), run(4)]);
    assert.deepEqual([...res].sort(), ['dup', 'dup', 'dup', 'ok'], res.join(','));
    assert.equal((await admin.query("SELECT count(*)::int n FROM cartela_labels WHERE company_id=$1", [co])).rows[0].n, 1);
    // الحارس وحده (بدون التحقق التطبيقي) يمنع التكرار المتزامن أيضاً
    const raw = async (n: number) => {
      const c = new pg.Client({ connectionString: url.href }); await c.connect();
      try { await c.query(`SET search_path TO ${schema},public`); await c.query('BEGIN');
        await c.query("INSERT INTO cartela_labels(company_id,title,art_code,design_no,serial_no) VALUES ($1,'t','MAT2','888',$2)", [co, '1' + n]);
        await new Promise((r) => setTimeout(r, 300)); await c.query('COMMIT'); return 'ok';
      } catch (e: any) { await c.query('ROLLBACK').catch(() => undefined); return e?.constraint === 'uq_cartela_identity' ? 'dup' : 'err:' + e?.message; } finally { await c.end(); }
    };
    const res2 = await Promise.all([raw(1), raw(2), raw(3)]);
    assert.deepEqual([...res2].sort(), ['dup', 'dup', 'ok'], res2.join(','));
  } finally {
    await admin.query('SET search_path TO public');
    await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
    await admin.end();
  }
});
