import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../app.js';
import { resetPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@127.0.0.1:55483/clotex_manufacturing_test';

async function canConnectDb(url: string): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2500 });
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

test('N-0254: viewer write guard, cost redaction, warehouse dashboard scoping, custom one-time edit grant, supervisor guards, and Excel preview integrity', async (t) => {
  if (!(await canConnectDb(TEST_DB_URL))) {
    t.skip(`Test PostgreSQL not reachable at ${TEST_DB_URL}`);
    return;
  }

  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.ACTIVATION_REQUIRE_ACTIVE = 'false';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'n0254-test-jwt-secret';
  await resetPool();

  const pool = new pg.Pool({ connectionString: TEST_DB_URL, max: 2 });
  const companyId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const viewerId = crypto.randomUUID();
  const customId = crypto.randomUUID();
  const blockedId = crypto.randomUUID();
  const whAId = crypto.randomUUID();
  const whBId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const rollAId = crypto.randomUUID();
  const rollBId = crypto.randomUUID();
  const tag = crypto.randomBytes(4).toString('hex');

  const app = await buildApp();

  try {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1,$2,$3,'USD','USD',true)`,
      [companyId, `N254-${tag}`, `N0254 Co ${tag}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, perm_mode, is_active, blocked_at)
       VALUES ($1,$5,$6,'Admin','x','admin','ROLE',true,NULL),
              ($2,$5,$7,'Viewer','x','viewer','ROLE',true,NULL),
              ($3,$5,$8,'Custom','x','inventory','CUSTOM',true,NULL),
              ($4,$5,$9,'Blocked','x','manager','ROLE',true,now())`,
      [adminId, viewerId, customId, blockedId, companyId, `adm_${tag}`, `vw_${tag}`, `cst_${tag}`, `blk_${tag}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, type, fabric_stage, is_active)
       VALUES ($1,$3,$4,'WH A','FINISHED','FINISHED',true),
              ($2,$3,$5,'WH B','FINISHED','FINISHED',true)`,
      [whAId, whBId, companyId, `WHA-${tag}`, `WHB-${tag}`],
    );
    // Restrict viewer & custom strictly to whA
    await pool.query(
      `INSERT INTO user_warehouses (user_id, company_id, warehouse_id) VALUES ($1,$3,$4), ($2,$3,$4)`,
      [viewerId, customId, companyId, whAId],
    );
    // Grant custom user ONLY inventory.rolls.view (0 financial units)
    await pool.query(
      `INSERT INTO user_permission_grants (user_id, company_id, permission_code)
       VALUES ($1,$2,'p:inventory.rolls.view')`,
      [customId, companyId],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, supplier_code, name, unit, fabric_stage, is_active)
       VALUES ($1,$2,$3,'D254','Poplin 254','meter','FINISHED',true)`,
      [itemId, companyId, `IT-${tag}`],
    );
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, warehouse_id, length_m, unit_cost, currency_code, status, entry_basis)
       VALUES ($1,$4,$5,$3,$6,10,73.5,'TRY','AVAILABLE','LENGTH'),
              ($2,$4,$7,$3,$8,25,50.0,'USD','AVAILABLE','LENGTH')`,
      [rollAId, rollBId, itemId, companyId, `RA-${tag}`, whAId, `RB-${tag}`, whBId],
    );
    await pool.query(
      `INSERT INTO cashboxes (company_id, code, name, currency_code, opening_balance, current_balance, account_kind, is_active)
       VALUES ($1,$2,'Secret Vault','USD',99999,99999,'CASH',true)`,
      [companyId, `CB-${tag}`],
    );

    const adminHeaders = { authorization: `Bearer ${signAuthToken({ sub: adminId, companyId, username: `adm_${tag}`, role: 'admin', permissions: [] })}` };
    const viewerHeaders = { authorization: `Bearer ${signAuthToken({ sub: viewerId, companyId, username: `vw_${tag}`, role: 'viewer', permissions: [] })}` };
    const customHeaders = { authorization: `Bearer ${signAuthToken({ sub: customId, companyId, username: `cst_${tag}`, role: 'inventory', permissions: [] })}` };

    // 1) Viewer (ROLE mode) write guards -> 403
    const vwPut = await app.inject({
      method: 'PUT',
      url: `/api/inventory/rolls/${rollAId}`,
      headers: viewerHeaders,
      payload: { notes: 'hacked by viewer' },
    });
    assert.equal(vwPut.statusCode, 403, vwPut.body);

    const vwPo = await app.inject({
      method: 'POST',
      url: '/api/purchase-invoices',
      headers: viewerHeaders,
      payload: {},
    });
    assert.equal(vwPo.statusCode, 403, vwPo.body);

    const vwVoucher = await app.inject({
      method: 'POST',
      url: '/api/vouchers',
      headers: viewerHeaders,
      payload: {},
    });
    assert.equal(vwVoucher.statusCode, 403, vwVoucher.body);

    // 2) Viewer cost redaction & dashboard warehouse/finance isolation
    const vwRoll = await app.inject({ method: 'GET', url: `/api/inventory/rolls/${rollAId}`, headers: viewerHeaders });
    assert.equal(vwRoll.statusCode, 200, vwRoll.body);
    assert.equal(vwRoll.json().data.unit_cost, null);

    const vwList = await app.inject({ method: 'GET', url: '/api/inventory/rolls', headers: viewerHeaders });
    assert.equal(vwList.statusCode, 200, vwList.body);
    assert.equal(vwList.json().data.length, 1);
    assert.equal(vwList.json().data[0].unit_cost, null);

    const vwDash = await app.inject({ method: 'GET', url: '/api/reports/dashboard-summary', headers: viewerHeaders });
    assert.equal(vwDash.statusCode, 200, vwDash.body);
    const dashData = vwDash.json().data;
    assert.equal(dashData.warehouses_count, 1);
    assert.equal(dashData.active_fabric_rolls_count, 1);
    assert.equal(Number(dashData.total_roll_length_m), 10);
    assert.equal(dashData.total_cash_by_currency, undefined);
    assert.equal(dashData.cashboxes_count, undefined);
    assert.equal(dashData.vouchers_count, undefined);

    // 3) CUSTOM user (rolls.view only): cost redacted, write blocked, then one-time edit grant works ONCE
    const cstRoll = await app.inject({ method: 'GET', url: `/api/inventory/rolls/${rollAId}`, headers: customHeaders });
    assert.equal(cstRoll.statusCode, 200, cstRoll.body);
    assert.equal(cstRoll.json().data.unit_cost, null);

    const cstPutDenied = await app.inject({
      method: 'PUT',
      url: `/api/inventory/rolls/${rollAId}`,
      headers: customHeaders,
      payload: { notes: 'should fail' },
    });
    assert.equal(cstPutDenied.statusCode, 403, cstPutDenied.body);

    const grantId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO edit_requests (id, company_id, requested_by, entity_type, entity_id, entity_label, reason, status, decided_by, decided_at)
       VALUES ($1,$2,$3,'CUSTOMER',$4,'Roll A','one-time test','APPROVED',$5,now())`,
      [grantId, companyId, customId, rollAId, adminId],
    );
    const cstPutOnce = await app.inject({
      method: 'PUT',
      url: `/api/inventory/rolls/${rollAId}`,
      headers: { ...customHeaders, 'x-edit-request': grantId },
      payload: { notes: 'approved once' },
    });
    assert.equal(cstPutOnce.statusCode, 200, cstPutOnce.body);

    const cstPutTwice = await app.inject({
      method: 'PUT',
      url: `/api/inventory/rolls/${rollAId}`,
      headers: { ...customHeaders, 'x-edit-request': grantId },
      payload: { notes: 'should fail second time' },
    });
    assert.equal(cstPutTwice.statusCode, 403, cstPutTwice.body);

    // 4) Supervisor assignment guards (QA19-02)
    const supBlocked = await app.inject({
      method: 'PUT',
      url: `/api/edit-requests/supervisors/${customId}`,
      headers: adminHeaders,
      payload: { supervisorId: blockedId },
    });
    assert.equal(supBlocked.statusCode, 400, supBlocked.body);

    const supViewer = await app.inject({
      method: 'PUT',
      url: `/api/edit-requests/supervisors/${customId}`,
      headers: adminHeaders,
      payload: { supervisorId: viewerId },
    });
    assert.equal(supViewer.statusCode, 400, supViewer.body);

    const supAboveAdmin = await app.inject({
      method: 'PUT',
      url: `/api/edit-requests/supervisors/${adminId}`,
      headers: adminHeaders,
      payload: { supervisorId: customId },
    });
    assert.equal(supAboveAdmin.statusCode, 400, supAboveAdmin.body);

    // 5) Excel import preview: duplicate barcode + negative row (-1m) + unit price 2.15 (N249-07)
    const supId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name, is_active) VALUES ($1,$2,$3,'N254 Sup',true)`,
      [supId, companyId, `SUP-${tag}`],
    );
    const prev = await app.inject({
      method: 'POST',
      url: '/api/purchases/import/preview',
      headers: adminHeaders,
      payload: {
        supplierId: supId,
        warehouseId: whAId,
        fileName: 'n254-test.xlsx',
        invoiceDate: '2026-12-25',
        importMode: 'MATCH_ONLY',
        currencyCode: 'USD',
        headers: ['barcode', 'length_m', 'unit_cost', 'material_name', 'material_code'],
        rows: [
          [`DUP-${tag}`, 7.25, 2.15, 'Poplin 254', `IT-${tag}`],
          [`DUP-${tag}`, 9.75, 2.15, 'Poplin 254', `IT-${tag}`],
          [`NEG-${tag}`, -1, 2.15, 'Poplin 254', `IT-${tag}`],
        ],
      },
    });
    assert.equal(prev.statusCode, 201, prev.body);
    const pd = prev.json().data;
    assert.ok(pd.duplicateBarcodeCount >= 1, `expected duplicate barcode detected, got ${pd.duplicateBarcodeCount}`);
    assert.equal(pd.negativeRowCount, 1);
    assert.equal(pd.totalLengthM, 7.25);
    assert.equal(pd.subtotalAmount, 15.59);
  } finally {
    await app.close().catch(() => undefined);
    await pool.query('DELETE FROM companies WHERE id=$1', [companyId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    await resetPool();
  }
});
