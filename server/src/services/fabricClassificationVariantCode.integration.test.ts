import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('classification resolve: a taken variant code never aborts the save', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'vc_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { resolveFabricClassificationWithClient } = await import('./fabricClassificationService.js');
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'V','v')", [co]);
    const node = async (parent: string | null, name: string, code: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,name,code) VALUES ($1,$2,$3,$4) RETURNING id', [co, parent, name, code]))[0].id as string;
    const l1 = await node(null, 'LA PERLA', 'LA PERLA'), l2 = await node(l1, '271154', '271154');
    const resolve = async (color: string) => {
      const l3 = await node(l2, color, color), l4 = await node(l3, 'V1', 'V1');
      const input = { companyId: co, level1CategoryId: l1, level2CategoryId: l2, level3CategoryId: l3, level4CategoryId: l4, widthCm: 150, gsm: 150, stage: 'FINISHED' as const };
      const first = await resolveFabricClassificationWithClient(db as never, input);
      assert.equal((await resolveFabricClassificationWithClient(db as never, input)).variantId, first.variantId, 'same choice reuses the variant');
      return first;
    };
    // ثلاثة ألوان بنفس كود اللون والعرض والوزن: لكل لون فاريانت مستقل بكود مختلف
    const made = [await resolve('بيج'), await resolve('بيج+كحلي'), await resolve('زيتي')];
    assert.equal(new Set(made.map((m) => m.itemId)).size, 1);
    const rows = await q('SELECT id, color_id, variant_code FROM fabric_item_variants WHERE company_id=$1', [co]);
    assert.equal(rows.length, 3);
    assert.equal(new Set(rows.map((r) => r.variant_code)).size, 3);
    for (const m of made) assert.equal(rows.find((r) => r.id === m.variantId)?.color_id, m.colorId);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
