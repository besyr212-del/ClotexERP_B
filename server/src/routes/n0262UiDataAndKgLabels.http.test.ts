import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { getPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { listRollCuts } from '../services/rollCutService.js';
import '../app.js';
import { directMfgRoutes } from './directMfgRoutes.js';
import { sampleRoutes } from './sampleRoutes.js';
import { managementRoutes } from './managementRoutes.js';

describe('N-0262 — UI Data Shapes, Drawers & KG Labels (W2-13, KG-03, KG-04)', () => {
  const pool = getPool();
  const suffix = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const colorId = crypto.randomUUID();
  let app: ReturnType<typeof Fastify>;
  let authHeader = '';

  before(async () => {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N262-${suffix}`, `N0262 Co ${suffix}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'Admin N0262', 'x', 'admin', true)`,
      [userId, companyId, `admin_n262_${suffix}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, is_active, fabric_stage)
       VALUES ($1, $2, $3, 'WH N262', true, 'FINISHED')`,
      [whId, companyId, `WH262-${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, name, fabric_stage, unit, is_active)
       VALUES ($1, $2, $3, $4, 'FINISHED', 'kg', true)`,
      [itemId, companyId, `ITM262-${suffix}`, `Item N262 ${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active)
       VALUES ($1, $2, 'أزرق', $3, true)`,
      [colorId, companyId, `C262-${suffix}`],
    );

    const token = signAuthToken({
      sub: userId,
      companyId,
      username: `admin_n262_${suffix}`,
      role: 'admin',
      permissions: [],
    });
    authHeader = `Bearer ${token}`;

    app = Fastify();
    await app.register(directMfgRoutes, { prefix: '/api/direct-mfg' });
    await app.register(sampleRoutes, { prefix: '/api/samples' });
    await app.register(managementRoutes, { prefix: '/api/management' });
    await app.ready();
  });

  after(async () => {
    await app.close();
    try {
      await pool.query('DELETE FROM companies WHERE id = $1', [companyId]);
    } catch { /* best effort */ }
    await pool.end();
  });

  test('W2-13: GET /api/direct-mfg list id opens GET /api/direct-mfg/:id with complete fields', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/direct-mfg',
      headers: { authorization: authHeader },
      payload: {
        prospectName: 'Prospect N262',
        materialName: 'Mat N262',
        totalQty: 100,
        unitType: 'meter',
        colors: [{ name: 'أزرق', qty: 40 }],
        needsTech: true,
        needsFinishing: true,
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/direct-mfg',
      headers: { authorization: authHeader },
    });
    assert.equal(listRes.statusCode, 200, listRes.body);
    const listData = listRes.json().data as Array<{ id: string; orderNo: string }>;
    assert.ok(listData.length >= 1, 'Expected at least 1 direct-mfg row');
    const rowId = listData[0].id;
    assert.ok(rowId, 'List row must have id');

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/direct-mfg/${rowId}`,
      headers: { authorization: authHeader },
    });
    assert.equal(detailRes.statusCode, 200, detailRes.body);
    const detail = detailRes.json().data;
    assert.equal(detail.order.id, rowId);
    assert.ok(detail.order.orderNo, 'orderNo must exist');
    assert.ok(Array.isArray(detail.order.route), 'route must be array');
    assert.ok(Array.isArray(detail.order.colors), 'colors must be array');
    assert.ok(Array.isArray(detail.events), 'events must be array');
  });

  test('W2-13: GET /api/samples list id opens GET /api/samples/:id with complete fields', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/samples',
      headers: { authorization: authHeader },
      payload: {
        sourceKind: 'CUSTOMER_PHYSICAL',
        prospectName: 'Sample Prospect N262',
        materialName: 'Sample Mat N262',
        purposes: [],
        colors: [],
        draft: true,
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/samples',
      headers: { authorization: authHeader },
    });
    assert.equal(listRes.statusCode, 200, listRes.body);
    const rows = listRes.json().data.rows as Array<{ id: string; sample_no: string }>;
    assert.ok(rows.length >= 1, 'Expected at least 1 sample row');
    const sampleId = rows[0].id;
    assert.ok(sampleId, 'Sample row must have id');

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/samples/${sampleId}`,
      headers: { authorization: authHeader },
    });
    assert.equal(detailRes.statusCode, 200, detailRes.body);
    const detail = detailRes.json().data;
    assert.equal(detail.sample.id, sampleId);
    assert.ok(Array.isArray(detail.versions), 'versions must be array');
    assert.ok(Array.isArray(detail.events), 'events must be array');
    assert.ok(Array.isArray(detail.branches), 'branches must be array');
    assert.ok(Array.isArray(detail.tasks), 'tasks must be array');
    assert.ok(Array.isArray(detail.orders), 'orders must be array');
  });

  test('W2-13: GET /api/management endpoints return 200 OK with expected Dashboard.tsx shapes', async () => {
    const ov = await app.inject({
      method: 'GET',
      url: '/api/management/overview?period=month',
      headers: { authorization: authHeader },
    });
    assert.equal(ov.statusCode, 200, ov.body);
    const branch = ov.json().data.branches[0];
    assert.ok(branch?.metrics, 'overview must include branches[0].metrics');
    assert.ok(Array.isArray(branch.metrics.balances?.customers), 'balances.customers must be array');
    assert.ok(Array.isArray(branch.metrics.balances?.suppliers), 'balances.suppliers must be array');
    assert.ok(branch.metrics.sales?.quantity?.current, 'sales.quantity.current must exist');

    const an = await app.inject({
      method: 'GET',
      url: '/api/management/analytics?period=month',
      headers: { authorization: authHeader },
    });
    assert.equal(an.statusCode, 200, an.body);
    const li = await app.inject({
      method: 'GET',
      url: '/api/management/liquidity',
      headers: { authorization: authHeader },
    });
    assert.equal(li.statusCode, 200, li.body);
    const al = await app.inject({
      method: 'GET',
      url: '/api/management/alerts?status=ACTIVE',
      headers: { authorization: authHeader },
    });
    assert.equal(al.statusCode, 200, al.body);
    const de = await app.inject({
      method: 'GET',
      url: '/api/management/decisions',
      headers: { authorization: authHeader },
    });
    assert.equal(de.statusCode, 200, de.body);
  });

  test('KG-03: listRollCuts returns entry_basis=WEIGHT and unit=kg for weight rolls', async () => {
    const origId = crypto.randomUUID();
    const cutId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, color_id, warehouse_id, length_m, actual_weight_kg, unit_cost, currency_code, status, entry_basis)
       VALUES
         ($1, $3, $4, $5, $6, $7, 6, 6, 3, 'USD', 'AVAILABLE', 'WEIGHT'),
         ($2, $3, $8, $5, $6, $7, 1, 1, 3, 'USD', 'SOLD', 'WEIGHT')`,
      [origId, cutId, companyId, `WORIG-${suffix}`, itemId, colorId, whId, `WCUT-${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_roll_cuts (company_id, original_roll_id, cut_piece_roll_id, original_barcode, cut_barcode, cut_length_m, original_length_before_m, original_length_after_m, pricing_status)
       VALUES ($1, $2, $3, $4, $5, 1, 7, 6, 'PENDING')`,
      [companyId, origId, cutId, `WORIG-${suffix}`, `WCUT-${suffix}`],
    );
    const client = await pool.connect();
    try {
      const cuts = await listRollCuts(client, companyId, { search: `WCUT-${suffix}` });
      assert.equal(cuts.length, 1);
      assert.equal(cuts[0].entry_basis, 'WEIGHT');
      assert.equal(cuts[0].unit, 'kg');
    } finally {
      client.release();
    }
  });
});
