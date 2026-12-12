import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('stage flows: same name+dsan raw/finished (import, no-code entry, later code, legacy receipt result, stage lists)', {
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
    const { ensureFabricCategoryChainFromImport } = await import('../utils/purchaseImportMaterialCodes.js');
    const { findOrCreateColor } = await import('../services/purchaseInvoiceService.js');
    const { createExternalJobReceipt } = await import('../services/externalJobReceiptService.js');
    const cnt = async (sql: string, p: unknown[] = []) => Number((await q(sql, p))[0].n);
    const nd = (extra: Record<string, unknown> = {}) => ({ materialName: 'IMPORT MAT', internalMaterialCode: '700', supplierMaterialCode: '700', colorName: 'ازرق', colorCode: '', ...extra }) as never;

    // ١) استيراد Excel لخامة خام وجاهزة بالاسم والدسان نفسيهما
    const c1 = await ensureFabricCategoryChainFromImport(fakeClient as never, co, nd(), '700', 'FINISHED');
    const c2 = await ensureFabricCategoryChainFromImport(fakeClient as never, co, nd(), '700', 'RAW');
    assert.ok(c1 > 0 && c2 > 0, 'كل مرحلة تنشئ تصنيفاتها');
    assert.equal(await ensureFabricCategoryChainFromImport(fakeClient as never, co, nd(), '700', 'FINISHED'), 0, 'إعادة الاستيراد لا تكرر (جاهز)');
    assert.equal(await ensureFabricCategoryChainFromImport(fakeClient as never, co, nd(), '700', 'RAW'), 0, 'إعادة الاستيراد لا تكرر (خام)');
    assert.equal(await cnt("SELECT count(*) n FROM fabric_categories WHERE company_id=$1 AND parent_id IS NULL AND name='IMPORT MAT'", [co]), 1, 'جذر واحد');
    assert.equal(await cnt("SELECT count(*) n FROM fabric_categories WHERE company_id=$1 AND name='700' AND fabric_stage='RAW'", [co]), 1);
    assert.equal(await cnt("SELECT count(*) n FROM fabric_categories WHERE company_id=$1 AND name='700' AND fabric_stage='FINISHED'", [co]), 1);
    const treeIds = async (stage: string) => { const r = JSON.parse((await adm('GET', `/api/fabric/categories/tree?stage=${stage}`)).body).data as any[]; const find = (n: any[]): any[] => n.flatMap((x) => [x, ...find(x.children ?? [])]); return find(r).filter((x) => x.name === '700'); };
    assert.equal((await treeIds('RAW')).length, 1, 'الخام يرى الدسان مرة واحدة');
    assert.equal((await treeIds('FINISHED')).length, 1, 'الجاهز يرى الدسان مرة واحدة');
    assert.equal(await cnt('SELECT count(*) n FROM fabric_colors WHERE company_id=$1', [co]), 0, 'الاستيراد للشجرة لا ينشئ ألواناً');

    // ٢) إدخال خام بلا كود (وكود 0) وجاهز بلا كود: لون واحد بلا تكرار، ولا نسخ للاسم كوداً
    const itRaw = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'700-RAW','700','IMPORT MAT','RAW') RETURNING id", [co]))[0].id as string;
    const itFin = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'700','700','IMPORT MAT','FINISHED') RETURNING id", [co]))[0].id as string;
    const kham = await findOrCreateColor(fakeClient as never, co, 'خام', '', itRaw);
    assert.equal(await findOrCreateColor(fakeClient as never, co, 'خام', '0', itRaw), kham, 'كود 0 = بلا كود (لون واحد)');
    assert.equal(await findOrCreateColor(fakeClient as never, co, 'خام', 'خام', itRaw), kham, 'اسم الخام لا يصير كوداً');
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [kham]))[0].color_code, null, 'لا كود وهمي');
    const blue = await findOrCreateColor(fakeClient as never, co, 'ازرق', '', itFin);
    assert.equal(await findOrCreateColor(fakeClient as never, co, 'ازرق', '', itFin), blue, 'جاهز بلا كود: لون واحد');

    // ٣) إضافة كود تجاري لاحقاً للون غير مستعمل: يُكمَّل نفسه دون لون مكرر؛ وكود ثانٍ مختلف مرفوض بعد الاستعمال
    const before = await cnt('SELECT count(*) n FROM fabric_colors WHERE company_id=$1', [co]);
    assert.equal(await findOrCreateColor(fakeClient as never, co, 'ازرق', 'V4', itFin), blue, 'ربط الكود لاحقاً على اللون نفسه');
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [blue]))[0].color_code, 'V4');
    assert.equal(await cnt('SELECT count(*) n FROM fabric_colors WHERE company_id=$1', [co]), before, 'لا لون مكرر');
    const whF = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'WF','جاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    const whR = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'WR','خام','RAW') RETURNING id", [co]))[0].id as string;
    const roll = async (bc: string, item: string, color: string | null, wh: string, st = 'AVAILABLE') => (await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,40,$7,'LENGTH') RETURNING id", [randomUUID(), co, bc, item, color, wh, st]))[0].id as string;
    await roll('F1', itFin, blue, whF);
    await assert.rejects(findOrCreateColor(fakeClient as never, co, 'ازرق', 'V9', itFin), /تعارض|كود/, 'كود ثانٍ مرفوض');

    // ٤) استلام مصنعية قديمة بخامة/دسان/لون ناتجة مختلفة (من الخام إلى الجاهز) مع ثبات الأمتار والأتواب المرسلة
    const sup = (await q("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S1','مصبغة') RETURNING id", [co]))[0].id as string;
    const rawRoll = await roll('RAW1', itRaw, kham, whR);
    const prep = (await q("INSERT INTO external_job_preparation_types(company_id,name) VALUES ($1,'صباغة') RETURNING id", [co]))[0].id as string;
    const job = (await q("INSERT INTO external_jobs(company_id,job_no,supplier_id,sent_date,document_status,job_kind,fabric_stage,preparation_type_id,source_warehouse_id,supplier_order_no) VALUES ($1,'J-1',$2,current_date,'CONFIRMED','PROCESSING','RAW',$3,$4,1) RETURNING id", [co, sup, prep, whR]))[0].id as string;
    await q("INSERT INTO external_job_lines(job_id,company_id,roll_id,sent_length_m) VALUES ($1,$2,$3,40)", [job, co, rawRoll]);
    await q("UPDATE fabric_rolls SET status='AT_EXTERNAL_JOB' WHERE id=$1", [rawRoll]);
    const rollsBefore = await cnt('SELECT count(*) n FROM fabric_rolls WHERE company_id=$1', [co]);
    const res = await createExternalJobReceipt(fakeClient as never, co, user, job, { returnedLengthM: 38, destinationWarehouseId: whF, resultMaterialName: 'IMPORT MAT', resultDsan: '700', resultColorName: 'ازرق', resultColorCode: 'V4' });
    const out = (await q('SELECT item_id,color_id,length_m::float len FROM fabric_rolls WHERE id=$1', [res.receipt.result_roll_id]))[0];
    assert.equal(out.item_id, itFin, 'الخامة الناتجة جاهزة (مرحلة المستودع الوجهة)');
    assert.equal(out.color_id, blue, 'اللون الناتج هو اللون نفسه بلا تكرار');
    assert.equal(out.len, 38);
    assert.equal(await cnt('SELECT count(*) n FROM fabric_rolls WHERE company_id=$1', [co]), rollsBefore + 1, 'توب راجع واحد فقط');
    assert.equal((await q('SELECT status, length_m::float len, item_id FROM fabric_rolls WHERE id=$1', [rawRoll]))[0].len, 40, 'التوب المُرسَل لم يتغير طوله');
    assert.equal(await cnt('SELECT count(*) n FROM fabric_colors WHERE company_id=$1', [co]), before, 'لا ألوان مكررة بعد الاستلام');

    // ٥) فلاتر المرحلة في قوائم الخامات والمخزون
    const itemsOf = async (stage: string) => (JSON.parse((await adm('GET', `/api/fabric/items?stage=${stage}&pageSize=100`)).body).data as any[]).filter((i) => i.name === 'IMPORT MAT');
    const rawItems = await itemsOf('RAW'), finItems = await itemsOf('FINISHED'), allItems = JSON.parse((await adm('GET', '/api/fabric/items?pageSize=100')).body).data.filter((i: any) => i.name === 'IMPORT MAT');
    assert.equal(rawItems.length, 1); assert.equal(rawItems[0].id, itRaw);
    assert.equal(finItems.length, 1); assert.equal(finItems[0].id, itFin);
    assert.equal(allItems.length, 2, 'الكل يعرض الاثنين');
    assert.equal(rawItems[0].internal_code, '700-RAW', 'لا تغيير تلقائي لأكواد الدسان');
    const rollsOf = async (qs: string) => (JSON.parse((await adm('GET', `/api/inventory/rolls?${qs}&pageSize=100`)).body).data as any[]);
    const rr = await rollsOf('stage=RAW'), rf = await rollsOf('stage=FINISHED'), ra = await rollsOf('');
    assert.ok(rr.length && rr.every((r) => r.item_fabric_stage === 'RAW'));
    assert.ok(rf.length && rf.every((r) => r.item_fabric_stage === 'FINISHED'));
    assert.equal(ra.length, rr.length + rf.length, 'الكل = خام + جاهز');
    await app.close();
  } finally { await db.end(); }
});
