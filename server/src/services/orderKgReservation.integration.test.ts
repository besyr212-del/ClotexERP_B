import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('أوردر بالكيلو: يُحجز له توب الوزن فقط، وسطر المتر لتوب المتر فقط، ومجموع كل وحدة منفصل', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'ok_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    const client = db as unknown as import('pg').PoolClient;
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const { reserveRoll } = await import('./rollReservationService.js');
    const { orderInventoryWorkflow } = await import('./customerOrderWorkflowService.js');
    const co = randomUUID(), user = randomUUID(), cust = randomUUID(), wh = randomUUID(), item = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'OK','ok')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role) VALUES ($1,$2,'u','x','admin')", [user, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$2,'W1','جاهز','FINISHED')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'I1','قماش')", [item, co]);
    const kgItem = randomUUID(); // توب الوزن لخامة بالكيلو (وحدة الحجز من تعريف الخامة)
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name,unit) VALUES ($1,$2,'I2','قماش كيلو','kg')", [kgItem, co]);
    const mk = async (bc: string, len: number, basis: string) => (await q(
      "INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,unit_cost,currency_code,status,entry_basis) VALUES ($1,$2,$3,$4,$5,4,'USD','AVAILABLE',$6) RETURNING id",
      [co, bc, basis === 'WEIGHT' ? kgItem : item, wh, len, basis]))[0].id as string;
    const kg = await mk('K1', 50, 'WEIGHT'), m = await mk('M1', 80, 'LENGTH');
    const order = (await q("INSERT INTO customer_orders(company_id,order_no,customer_id,status) VALUES ($1,'O1',$2,'pending_supply') RETURNING id", [co, cust]))[0].id as string;
    const line = async (no: number, len: number, unit: string) => (await q(
      "INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,length,unit_type) VALUES ($1,$2,$3,$6,$4,$5) RETURNING id", [co, order, no, len, unit, unit === 'kg' ? 'قماش كيلو' : 'قماش']))[0].id as string;
    const lKg = await line(1, 30, 'kg'), lM = await line(2, 60, 'meter');
    const own = (id: string) => ({ type: 'CUSTOMER_ORDER_LINE' as const, id, number: 'O1' });
    await assert.rejects(reserveRoll(client, co, user, m, own(lKg)), /بالكيلو/);
    await assert.rejects(reserveRoll(client, co, user, kg, own(lM)), /يُباع بالكيلو/);
    await reserveRoll(client, co, user, kg, own(lKg)); await reserveRoll(client, co, user, m, own(lM));
    const wf = await orderInventoryWorkflow(client, co, order);
    const a = wf.lines.find((x: { id: string }) => x.id === lKg)!, b = wf.lines.find((x: { id: string }) => x.id === lM)!;
    assert.deepEqual([a.unit, a.reservedMeters, a.rolls.length], ['kg', 50, 1]);
    assert.deepEqual([b.unit, b.reservedMeters, b.rolls.length], ['meter', 80, 1]);

    // توب مُدخل بالطول لخامة بالكيلو: لا يُحجز بلا وزن، وبعد تسجيل وزنه يُحجز لسطر الكيلو بكيلوغراماته (لا بأمتاره)
    const lenKg = async (bc: string, len: number, w: number | null) => (await q(
      "INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,4,'USD','AVAILABLE','LENGTH') RETURNING id",
      [co, bc, kgItem, wh, len, w]))[0].id as string;
    const kNoW = await lenKg('KL0', 40, null), kW = await lenKg('KL1', 40, 8.5);
    const lKg2 = await line(3, 100, 'kg');
    const own2 = own(lKg2);
    await assert.rejects(reserveRoll(client, co, user, kNoW, own2), /وزن التوب KL0 غير مسجّل/);
    await assert.rejects(reserveRoll(client, co, user, kW, own(lM)), /يُباع بالكيلو/);
    await reserveRoll(client, co, user, kW, own2);
    await q("UPDATE fabric_rolls SET actual_weight_kg=6 WHERE id=$1", [kNoW]);
    await reserveRoll(client, co, user, kNoW, own2);
    const wf2 = await orderInventoryWorkflow(client, co, order);
    const c = wf2.lines.find((x: { id: string }) => x.id === lKg2)!;
    assert.deepEqual([c.unit, c.reservedMeters, c.rolls.length], ['kg', 14.5, 3], 'الكيلوغرامات المحجوزة = أوزان التوبين لا أطوالهما (80 م)');
    assert.equal(wf2.lines.find((x: { id: string }) => x.id === lM)!.reservedMeters, 80, 'سطر المتر لا يتأثر');
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
