import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
test('claim own reservation', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
  const db = new pg.Client({ connectionString: process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL }); await db.connect();
  try {
    await db.query('BEGIN'); const schema = 'bc_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`); await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { reserveNextBarcode, claimBarcodeIfFree } = await import('./rollHelpers.js');
    const co = randomUUID(), u = randomUUID();
    await db.query("INSERT INTO companies(id,code,name) VALUES ($1,'E','x')", [co]);
    const b1 = await reserveNextBarcode(db as never, co, u);
    const b2 = await reserveNextBarcode(db as never, co, u);
    console.log('reserved', b1, b2);
    console.log('own claim b1', await claimBarcodeIfFree(db as never, co, b1, u), 'b2', await claimBarcodeIfFree(db as never, co, b2, u));
    console.log('other user claim b1', await claimBarcodeIfFree(db as never, co, b1, randomUUID()));
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
