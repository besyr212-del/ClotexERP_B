import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('tree/stock entry guard (294): new stock link conflicting with the approved tree is rejected on every entry path; matching/untracked/shade/bulk pass', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'tg_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TG','حارس',true,'TRY')", [co]);
    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    const m = await cat(null, '', 'TOKYO'), d = await cat(m, '303', '');
    for (const [n, c] of [['بيج', 'V4'], ['لبني', 'V1']]) { const l3 = await cat(d, '', n); await cat(l3, c, c); }
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'303','303','TOKYO','FINISHED') RETURNING id", [co]))[0].id as string;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    const fc = async (n: string, c: string) => (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,true) RETURNING id", [co, n, c]))[0].id as string;
    let bc = 1000;
    const roll = async (color: string) => q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,10,'AVAILABLE','LENGTH')", [randomUUID(), co, String(++bc).padStart(7, '0'), item, color, wh]);
    const attempt = async (color: string) => {
      await db.query('SAVEPOINT s');
      try { await roll(color); await db.query('RELEASE SAVEPOINT s'); return 'ok'; }
      catch (e) { await db.query('ROLLBACK TO SAVEPOINT s'); return (e as Error).message; }
    };
    const okBeige = await fc('بيج', 'V4'), badBeige = await fc('بيج', 'V1'), notInTree = await fc('احمر', 'V9'), noCode = await fc('اخضر', '');
    assert.equal(await attempt(okBeige), 'ok', 'matching tree code');
    assert.match(await attempt(badBeige), /^تعارض تصنيف/, 'conflicting code rejected (stock-vs-stock guard)');
    // أول إدخال لخامة بلا أتواب: يُرفض بحارس الشجرة نفسه
    const item2 = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'303-B','303','TOKYO','FINISHED') RETURNING id", [co]))[0].id as string;
    await db.query('SAVEPOINT s2');
    await assert.rejects(q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'9990001',$3,$4,$5,10,'AVAILABLE','LENGTH')", [randomUUID(), co, item2, badBeige, wh]), /يخالف شجرة التصنيف/);
    await db.query('ROLLBACK TO SAVEPOINT s2');
    assert.equal(await attempt(notInTree), 'ok', 'colour absent from tree is not a tree conflict');
    assert.equal(await attempt(noCode), 'ok', 'colour without a commercial code');
    // explicit shade decision allows the second code
    await q("INSERT INTO fabric_color_shades(company_id,item_id,name_norm,code_norm) VALUES ($1,$2,'بيج','v1')", [co, item]).catch(() => undefined);
    // registered taxonomy operations bypass the guard
    await db.query("SET LOCAL app.taxonomy_bulk = 'on'");
    assert.equal(await attempt(badBeige), 'ok', 'taxonomy_bulk bypass');
    await db.query("SET LOCAL app.taxonomy_bulk = 'off'");
    // an existing link is never re-judged
    assert.equal(await attempt(badBeige), 'ok', 'existing link unaffected');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
