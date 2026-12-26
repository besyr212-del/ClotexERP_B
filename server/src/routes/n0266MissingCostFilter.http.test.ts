import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('N-0266 missingCost filter and missingCostCount enforce canSeeInventoryCost strictly', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'n0266_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const companyId = randomUUID();
    const adminId = randomUUID();
    const viewerId = randomUUID();
    const whUserId = randomUUID();
    const whId = randomUUID();
    const itemId = randomUUID();

    await q("INSERT INTO companies(id,code,name,base_currency_code,default_currency_code,is_active) VALUES ($1,'TR-T','تركيا','USD','USD',true)", [companyId]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adminId, companyId]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'vwr','x','viewer',true)", [viewerId, companyId]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'whu','x','warehouse',true)", [whUserId, companyId]);
    await q("INSERT INTO warehouses(id,company_id,code,name,is_active) VALUES ($1,$2,'W1','الرئيسي',true)", [whId, companyId]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'COTTON','C1',true)", [itemId, companyId]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, companyId, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);

    await q(
      `INSERT INTO fabric_rolls(id,company_id,warehouse_id,item_id,barcode,length_m,unit_cost,currency_code,status,entry_basis) VALUES
       ($1,$4,$5,$6,'R-COST-OK',60,4.50,'USD','AVAILABLE','LENGTH'),
       ($2,$4,$5,$6,'R-COST-NULL',45,NULL,'USD','AVAILABLE','LENGTH'),
       ($3,$4,$5,$6,'R-COST-ZERO',30,0,'USD','AVAILABLE','LENGTH')`,
      [randomUUID(), randomUUID(), randomUUID(), companyId, whId, itemId],
    );

    const { signAuthToken } = await import('../middleware/auth.js');
    const adminToken = signAuthToken({ sub: adminId, companyId, username: 'adm', role: 'admin', permissions: [] });
    const viewerToken = signAuthToken({ sub: viewerId, companyId, username: 'vwr', role: 'viewer', permissions: [] });
    const whToken = signAuthToken({
      sub: whUserId,
      companyId,
      username: 'whu',
      role: 'warehouse',
      permissions: [],
      customPerms: true,
      matrix: ['p:inventory.rolls.view'],
    });

    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    // 1. Admin unfiltered: gets all 3 rolls + missingCostCount = 2
    const admAll = await app.inject({ method: 'GET', url: '/api/inventory/rolls?onlyAvailable=true', headers: { authorization: `Bearer ${adminToken}` } });
    assert.equal(admAll.statusCode, 200, admAll.body);
    const admAllJson = admAll.json();
    assert.equal(admAllJson.total, 3);
    assert.equal(admAllJson.missingCostCount, 2);

    // 2. Admin missingCost=true: gets only NULL and ZERO cost rolls, count still 2
    const admMiss = await app.inject({ method: 'GET', url: '/api/inventory/rolls?onlyAvailable=true&missingCost=true', headers: { authorization: `Bearer ${adminToken}` } });
    assert.equal(admMiss.statusCode, 200, admMiss.body);
    const admMissJson = admMiss.json();
    assert.equal(admMissJson.total, 2);
    assert.equal(admMissJson.missingCostCount, 2);
    const barcodes = admMissJson.data.map((r: { barcode: string }) => r.barcode).sort();
    assert.deepEqual(barcodes, ['R-COST-NULL', 'R-COST-ZERO']);

    // 3. Viewer unfiltered: sees 3 rolls, unit_cost redacted, NO missingCostCount field
    const vwrAll = await app.inject({ method: 'GET', url: '/api/inventory/rolls?onlyAvailable=true', headers: { authorization: `Bearer ${viewerToken}` } });
    assert.equal(vwrAll.statusCode, 200, vwrAll.body);
    const vwrAllJson = vwrAll.json();
    assert.equal(vwrAllJson.total, 3);
    assert.equal('missingCostCount' in vwrAllJson, false, 'viewer must not receive missingCostCount');
    for (const r of vwrAllJson.data) {
      assert.equal(r.unit_cost, null, 'viewer must have unit_cost redacted');
    }

    // 4. Viewer & warehouse-only custom user calling missingCost=true -> 403 FORBIDDEN (no inference oracle)
    const vwrMiss = await app.inject({ method: 'GET', url: '/api/inventory/rolls?onlyAvailable=true&missingCost=true', headers: { authorization: `Bearer ${viewerToken}` } });
    assert.equal(vwrMiss.statusCode, 403, vwrMiss.body);
    const whMiss = await app.inject({ method: 'GET', url: '/api/inventory/rolls?onlyAvailable=true&missingCost=true', headers: { authorization: `Bearer ${whToken}` } });
    assert.equal(whMiss.statusCode, 403, whMiss.body);

    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
