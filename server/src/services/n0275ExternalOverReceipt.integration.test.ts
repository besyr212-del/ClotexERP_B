import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

const SKIP = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

async function setupIsolatedSchema(pool: pg.Pool, prefix: string) {
  const schema = `${prefix}_${randomUUID().replaceAll('-', '')}`;
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await client.query(await readFile(new URL(file, dir), 'utf8'));
    }
  } finally {
    client.release();
  }
  return schema;
}

function makeSchemaPool(baseUrl: string, schema: string): pg.Pool {
  const p = new pg.Pool({
    connectionString: baseUrl,
    max: 6,
    connectionTimeoutMillis: 5000,
    options: `-c search_path=${schema},public`,
  });
  return p;
}

test('n-0275: external over-receipt, receipt edits, manual excess, billing SENT cap, concurrency & tenant isolation', {
  skip: SKIP,
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');

  const adminPool = new pg.Pool({ connectionString: url.href, max: 2, connectionTimeoutMillis: 5000 });
  const schema = await setupIsolatedSchema(adminPool, 'n0275_over');
  const pool = makeSchemaPool(url.href, schema);

  try {
    const { createProcessingExternalJob } = await import('./externalJobService.js');
    const {
      receiveManufacturingBatch,
      manufacturingOverview,
      completeManufacturingInventory,
      settleManufacturingShortage,
      closeManufacturingJob,
    } = await import('./externalManufacturingLifecycle.js');
    const { editIntakeDispatchSlip } = await import('./intakeDispatchSlipService.js');
    const {
      syncBillingLines,
      supplierExternalSummary,
      externalMfgIndicators,
    } = await import('./externalMfgService.js');

    const withTx = async <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const res = await fn(c);
        await c.query('COMMIT');
        return res;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
    };

    const companyA = randomUUID();
    const companyB = randomUUID();
    const whUser = randomUUID();
    const accUser = randomUUID();
    const userB = randomUUID();
    const supplierA = randomUUID();
    const prepDye = randomUUID();
    const whRaw = randomUUID();
    const whOut = randomUUID();
    const itemA = randomUUID();
    const itemB = randomUUID();
    const itemKg = randomUUID();

    await withTx(async (c) => {
      await c.query("INSERT INTO currencies(code,name,symbol,is_active) VALUES ('USD','USD','$',true) ON CONFLICT (code) DO NOTHING");
      await c.query("INSERT INTO companies(id,code,name) VALUES ($1,'CO_A','Branch A'),($2,'CO_B','Branch B')", [companyA, companyB]);
      await c.query(
        `INSERT INTO users(id,company_id,username,password_hash,role) VALUES
          ($1,$4,'wh-a','unused','warehouse'),
          ($2,$4,'acc-a','unused','accountant'),
          ($3,$5,'wh-b','unused','admin')`,
        [whUser, accUser, userB, companyA, companyB],
      );
      await c.query("INSERT INTO suppliers(id,company_id,code,name,is_processing_party) VALUES ($1,$2,'SUP-A','Dye House A',true)", [supplierA, companyA]);
      await c.query("INSERT INTO external_job_preparation_types(id,company_id,name) VALUES ($1,$2,'صباغة')", [prepDye, companyA]);
      await c.query("INSERT INTO supplier_external_services(company_id,supplier_id,service_id,is_active,added_by) VALUES ($1,$2,$3,true,$4)", [companyA, supplierA, prepDye, accUser]);
      await c.query("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$2,'RAW','Raw','RAW'),($3,$2,'OUT','Out',NULL)", [whRaw, companyA, whOut]);
      await c.query(
        `INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES
          ($1,$4,'FAB-A','خامة أ'),
          ($2,$4,'FAB-B','خامة ب'),
          ($3,$4,'FAB-KG','خامة كيلو')`,
        [itemA, itemB, itemKg, companyA],
      );
    });

    let seq = 0;
    const makeRoll = async (c: pg.PoolClient, itemId: string, qty: number, basis: 'LENGTH' | 'WEIGHT' = 'LENGTH') => {
      seq += 1;
      const bc = `SRC-${seq}`;
      return (await c.query(
        `INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,entry_basis,unit_cost,currency_code,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,4.5,'USD','AVAILABLE') RETURNING id`,
        [companyA, bc, itemId, whRaw, qty, basis === 'WEIGHT' ? qty : null, basis],
      )).rows[0].id as string;
    };

    // ─── 1) Sent 300, received 310: unconfirmed rejected (0 writes), confirmed succeeds, EXCESS=10, remaining=0, inventory-complete & close succeed ───
    const job1 = await withTx(async (c) => {
      const r1 = await makeRoll(c, itemA, 300);
      return createProcessingExternalJob(c, companyA, whUser, {
        supplierId: supplierA, fabricStage: 'RAW', preparationTypeId: prepDye, sourceWarehouseId: whRaw, rollIds: [r1],
      });
    });

    await assert.rejects(
      () => withTx((c) => receiveManufacturingBatch(c, companyA, whUser, job1.id, {
        requestId: randomUUID(), dyePaperNo: 'DP-1', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
        lines: [{ lengthM: 310 }],
      }, { userRole: 'warehouse' })),
      (err: { code?: string; overReceipt?: { sentM: number; excessM: number; excessPct: number; maxWarehousePct: number; requiresPrivilegedApproval: boolean } }) => {
        assert.equal(err.code, 'OVER_RECEIPT');
        assert.equal(err.overReceipt?.sentM, 300);
        assert.equal(err.overReceipt?.excessM, 10);
        assert.equal(err.overReceipt?.excessPct, 3.33);
        assert.equal(err.overReceipt?.maxWarehousePct, 10);
        assert.equal(err.overReceipt?.requiresPrivilegedApproval, false);
        return true;
      },
    );
    // Verify 0 writes on unconfirmed rejection
    const zeroCheck = (await pool.query(
      `SELECT (SELECT count(*)::int FROM external_job_return_batches WHERE job_id=$1) AS batches,
              (SELECT count(*)::int FROM external_job_settlements WHERE job_id=$1) AS settlements`,
      [job1.id],
    )).rows[0];
    assert.deepEqual(zeroCheck, { batches: 0, settlements: 0 });

    // Confirm with exact excess=10
    const reqId1 = randomUUID();
    const res1 = await withTx((c) => receiveManufacturingBatch(c, companyA, whUser, job1.id, {
      requestId: reqId1, dyePaperNo: 'DP-1', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      excess: { confirmed: true, amountM: 10, reasonCode: 'STRETCH' },
      lines: [{ lengthM: 310 }],
    }, { userRole: 'warehouse' }));
    assert.equal(res1.duplicate, false);

    // Same requestId twice does NOT duplicate EXCESS
    const res1Dup = await withTx((c) => receiveManufacturingBatch(c, companyA, whUser, job1.id, {
      requestId: reqId1, dyePaperNo: 'DP-1', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      excess: { confirmed: true, amountM: 10, reasonCode: 'STRETCH' },
      lines: [{ lengthM: 310 }],
    }, { userRole: 'warehouse' }));
    assert.equal(res1Dup.duplicate, true);

    const ov1 = await withTx((c) => manufacturingOverview(c, companyA, job1.id));
    assert.equal(ov1.settlements.length, 1);
    assert.equal(ov1.settlements[0].kind, 'EXCESS');
    assert.equal(Number(ov1.settlements[0].amount_m), 10);
    assert.match(String(ov1.settlements[0].reason), /^زيادة عند الاستلام:/);
    assert.equal(Number(ov1.lines[0].returned_m), 310);
    assert.equal(Number(ov1.lines[0].excess_m), 10);
    assert.equal(Number(ov1.lines[0].sent_length_m) + Number(ov1.lines[0].excess_m) - Number(ov1.lines[0].returned_m), 0);

    // Billing check BEFORE closing: SENT = 300, RECEIVED = 310, ACCEPTED = 310
    await withTx(async (c) => {
      const svcId = (await c.query('SELECT id FROM external_job_services WHERE job_id=$1 AND company_id=$2 LIMIT 1', [job1.id, companyA])).rows[0].id;
      await c.query('INSERT INTO external_job_return_services(batch_id,service_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [res1.id, svcId]);
      await syncBillingLines(c, companyA, { jobId: job1.id });
    });
    const bill1 = (await pool.query(
      'SELECT sent_qty::float AS sent, received_qty::float AS recv, accepted_qty::float AS acc FROM external_service_billing_lines WHERE company_id=$1 AND job_id=$2',
      [companyA, job1.id],
    )).rows;
    assert.equal(bill1.length, 1);
    assert.deepEqual(bill1[0], { sent: 300, recv: 310, acc: 310 });

    // Inventory complete + close succeed
    await withTx((c) => completeManufacturingInventory(c, companyA, whUser, job1.id));
    await withTx((c) => closeManufacturingJob(c, companyA, job1.id));
    const closedRow = (await pool.query('SELECT lifecycle_closed_at FROM external_jobs WHERE id=$1', [job1.id])).rows[0];
    assert.ok(closedRow.lifecycle_closed_at);

    // ─── 2) Fully received job + extra roll, and 2-batch cumulative >10% role gate ───
    const job2 = await withTx(async (c) => {
      const r = await makeRoll(c, itemA, 100);
      return createProcessingExternalJob(c, companyA, whUser, {
        supplierId: supplierA, fabricStage: 'RAW', preparationTypeId: prepDye, sourceWarehouseId: whRaw, rollIds: [r],
      });
    });
    // Batch 1: receive full 100m (normal)
    const b2a = await withTx((c) => receiveManufacturingBatch(c, companyA, whUser, job2.id, {
      requestId: randomUUID(), dyePaperNo: 'DP-2A', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      lines: [{ lengthM: 100 }],
    }, { userRole: 'warehouse' }));
    // Batch 2: extra roll 6m on already fully received job (6% <= 10%) -> warehouse succeeds
    const b2b = await withTx((c) => receiveManufacturingBatch(c, companyA, whUser, job2.id, {
      requestId: randomUUID(), dyePaperNo: 'DP-2B', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      excess: { confirmed: true, amountM: 6, reasonCode: 'MEASURE' },
      lines: [{ lengthM: 6 }],
    }, { userRole: 'warehouse' }));
    // Batch 3: another 6m -> cumulative excess = 12% > 10% -> warehouse rejected (FORBIDDEN), accountant succeeds!
    await assert.rejects(
      () => withTx((c) => receiveManufacturingBatch(c, companyA, whUser, job2.id, {
        requestId: randomUUID(), dyePaperNo: 'DP-2C', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
        excess: { confirmed: true, amountM: 6, reasonCode: 'SENT_DIFF' },
        lines: [{ lengthM: 6 }],
      }, { userRole: 'warehouse' })),
      (err: { code?: string; overReceipt?: { excessPct: number; requiresPrivilegedApproval: boolean } }) => {
        assert.equal(err.code, 'FORBIDDEN');
        assert.equal(err.overReceipt?.excessPct, 12);
        assert.equal(err.overReceipt?.requiresPrivilegedApproval, true);
        return true;
      },
    );
    const b2c = await withTx((c) => receiveManufacturingBatch(c, companyA, accUser, job2.id, {
      requestId: randomUUID(), dyePaperNo: 'DP-2C', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      excess: { confirmed: true, amountM: 6, reasonCode: 'OTHER', note: 'موافقة المحاسب على الزيادة' },
      lines: [{ lengthM: 6 }],
    }, { userRole: 'accountant' }));

    // Multi-batch billing cap: Batch 1 sent=100, Batch 2 sent=0, Batch 3 sent=0 -> sum SENT = 100, sum RECEIVED = 112
    await withTx(async (c) => {
      const svcId = (await c.query('SELECT id FROM external_job_services WHERE job_id=$1 AND company_id=$2 LIMIT 1', [job2.id, companyA])).rows[0].id;
      for (const bid of [b2a.id, b2b.id, b2c.id]) {
        await c.query('INSERT INTO external_job_return_services(batch_id,service_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [bid, svcId]);
      }
      await syncBillingLines(c, companyA, { jobId: job2.id });
    });
    const bill2 = (await pool.query(
      'SELECT batch_id, sent_qty::float AS sent, received_qty::float AS recv FROM external_service_billing_lines WHERE company_id=$1 AND job_id=$2',
      [companyA, job2.id],
    )).rows;
    assert.equal(bill2.reduce((s, r) => s + r.sent, 0), 100);
    assert.equal(bill2.reduce((s, r) => s + r.recv, 0), 112);

    // Mark Batch 1 PRICED and verify syncBillingLines does NOT alter PRICED line
    await pool.query("UPDATE external_service_billing_lines SET status='PRICED', unit_price=2, billable_qty=99, total=198 WHERE company_id=$1 AND job_id=$2 AND batch_id=$3", [companyA, job2.id, b2a.id]);
    await withTx((c) => syncBillingLines(c, companyA, { jobId: job2.id }));
    const pricedRow = (await pool.query('SELECT status, billable_qty::float AS bq, total::float AS tot FROM external_service_billing_lines WHERE company_id=$1 AND job_id=$2 AND batch_id=$3', [companyA, job2.id, b2a.id])).rows[0];
    assert.deepEqual(pricedRow, { status: 'PRICED', bq: 99, tot: 198 });

    // ─── 3) KG job over-receipt stays KG ───
    const jobKg = await withTx(async (c) => {
      const r = await makeRoll(c, itemKg, 200, 'WEIGHT');
      return createProcessingExternalJob(c, companyA, whUser, {
        supplierId: supplierA, fabricStage: 'RAW', preparationTypeId: prepDye, sourceWarehouseId: whRaw, rollIds: [r],
      });
    });
    await assert.rejects(
      () => withTx((c) => receiveManufacturingBatch(c, companyA, whUser, jobKg.id, {
        requestId: randomUUID(), dyePaperNo: 'DP-KG', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
        lines: [{ lengthM: 210, weightKg: 210, entryBasis: 'WEIGHT' }],
      }, { userRole: 'warehouse' })),
      (err: { code?: string; overReceipt?: { unit: string; excessM: number } }) => {
        assert.equal(err.code, 'OVER_RECEIPT');
        assert.equal(err.overReceipt?.unit, 'KG');
        assert.equal(err.overReceipt?.excessM, 10);
        return true;
      },
    );
    const kgRes = await withTx((c) => receiveManufacturingBatch(c, companyA, whUser, jobKg.id, {
      requestId: randomUUID(), dyePaperNo: 'DP-KG', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      excess: { confirmed: true, amountM: 10, reasonCode: 'MEASURE' },
      lines: [{ lengthM: 210, weightKg: 210, entryBasis: 'WEIGHT' }],
    }, { userRole: 'warehouse' }));
    const kgRoll = (await pool.query('SELECT entry_basis, length_m::float AS l, actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [kgRes.rollIds![0]])).rows[0];
    assert.deepEqual(kgRoll, { entry_basis: 'WEIGHT', l: 210, w: 210 });

    // ─── 4) Two materials: excess on 2nd material (no cross-material mixing), manual EXCESS requires sourceLineId, remaining reports accurate ───
    const jobTwo = await withTx(async (c) => {
      const rA = await makeRoll(c, itemA, 200);
      const rB = await makeRoll(c, itemB, 100);
      return createProcessingExternalJob(c, companyA, whUser, {
        supplierId: supplierA, fabricStage: 'RAW', preparationTypeId: prepDye, sourceWarehouseId: whRaw, rollIds: [rA, rB],
      });
    });
    // Receive 150 of A (50 remaining on A) + 108 of B (8 excess on B = 8% of B, must NOT steal from A's 50 remaining!)
    await assert.rejects(
      () => withTx((c) => receiveManufacturingBatch(c, companyA, whUser, jobTwo.id, {
        requestId: randomUUID(), dyePaperNo: 'DP-2M', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
        lines: [{ itemId: itemA, lengthM: 150 }, { itemId: itemB, lengthM: 108 }],
      }, { userRole: 'warehouse' })),
      (err: { code?: string; overReceipt?: { sentM: number; excessM: number; excessPct: number } }) => {
        assert.equal(err.code, 'OVER_RECEIPT');
        assert.equal(err.overReceipt?.sentM, 100);
        assert.equal(err.overReceipt?.excessM, 8);
        assert.equal(err.overReceipt?.excessPct, 8);
        return true;
      },
    );
    await withTx((c) => receiveManufacturingBatch(c, companyA, whUser, jobTwo.id, {
      requestId: randomUUID(), dyePaperNo: 'DP-2M', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      excess: { confirmed: true, amountM: 8, reasonCode: 'STRETCH' },
      lines: [{ itemId: itemA, lengthM: 150 }, { itemId: itemB, lengthM: 108 }],
    }, { userRole: 'warehouse' }));
    const ovTwo = await withTx((c) => manufacturingOverview(c, companyA, jobTwo.id));
    const lineA = ovTwo.lines.find((l: { sent_item_id: string }) => l.sent_item_id === itemA);
    const lineB = ovTwo.lines.find((l: { sent_item_id: string }) => l.sent_item_id === itemB);
    assert.equal(Number(lineA.excess_m), 0);
    assert.equal(Number(lineA.returned_m), 150);
    assert.equal(Number(lineB.excess_m), 8);
    assert.equal(Number(lineB.returned_m), 108);

    // supplierExternalSummary & externalMfgIndicators: remaining for jobTwo must be 50 (not 42 and not negative!)
    const supSummary = await withTx((c) => supplierExternalSummary(c, companyA, supplierA, { financial: false }));
    const sumJobTwo = (supSummary.jobs as Array<{ id: string; remaining_m: number; excess_m: number }>).find((j) => j.id === jobTwo.id);
    assert.equal(sumJobTwo?.remaining_m, 50);
    assert.equal(sumJobTwo?.excess_m, 8);
    const ind = await withTx((c) => externalMfgIndicators(c, companyA, false));
    const supInd = (ind.goodsBySupplier as Array<{ supplier_id: string; remaining_m: number }>).find((g) => g.supplier_id === supplierA);
    assert.ok(supInd && supInd.remaining_m >= 50);

    // n-0313 (EJ0000023): الخامة نفسها مرسلة بكودين (694 + 566 = 1260): استلام 1113 على أحدهما ليس زيادة
    const itemA2 = randomUUID();
    await pool.query("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'FAB-A2',' خامة  أ')", [itemA2, companyA]);
    const jobCodes = await withTx(async (c) => {
      const rolls = [await makeRoll(c, itemA, 347), await makeRoll(c, itemA, 347), await makeRoll(c, itemA2, 283), await makeRoll(c, itemA2, 283), await makeRoll(c, itemB, 500)];
      return createProcessingExternalJob(c, companyA, whUser, {
        supplierId: supplierA, fabricStage: 'RAW', preparationTypeId: prepDye, sourceWarehouseId: whRaw, rollIds: rolls,
      });
    });
    const codesRes = await withTx((c) => receiveManufacturingBatch(c, companyA, whUser, jobCodes.id, {
      requestId: randomUUID(), dyePaperNo: 'DP-CODES', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      lines: [300, 300, 300, 213].map((lengthM) => ({ itemId: itemA, lengthM })),
    }, { userRole: 'warehouse' }));
    assert.equal(codesRes.excessM, 0);
    const codesOv = await withTx((c) => manufacturingOverview(c, companyA, jobCodes.id));
    const returnedOf = (id: string) => codesOv.lines.filter((l: { sent_item_id: string }) => l.sent_item_id === id).reduce((n: number, l: { returned_m: string }) => n + Number(l.returned_m), 0);
    assert.deepEqual([returnedOf(itemA), returnedOf(itemA2), returnedOf(itemB)], [694, 419, 0]);
    assert.equal(codesOv.settlements.length, 0);
    const resultItems = (await pool.query('SELECT DISTINCT item_id FROM fabric_rolls WHERE id = ANY($1)', [codesRes.rollIds])).rows;
    assert.deepEqual(resultItems, [{ item_id: itemA }]);
    // ما فوق مجموع الكودين زيادة، ونسبتها من مجموعهما (1260) لا من كود واحد
    await assert.rejects(
      () => withTx((c) => receiveManufacturingBatch(c, companyA, whUser, jobCodes.id, {
        requestId: randomUUID(), dyePaperNo: 'DP-CODES-2', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
        lines: [{ itemId: itemA, lengthM: 160 }],
      }, { userRole: 'warehouse' })),
      (err: { code?: string; overReceipt?: { sentM: number; previouslyReceivedM: number; excessM: number; excessPct: number } }) => {
        assert.equal(err.code, 'OVER_RECEIPT');
        assert.deepEqual([err.overReceipt?.sentM, err.overReceipt?.previouslyReceivedM, err.overReceipt?.excessM, err.overReceipt?.excessPct], [1260, 1113, 13, 1.03]);
        return true;
      },
    );

    // Manual EXCESS on 2-material job without sourceLineId rejected, with sourceLineId succeeds
    await withTx((c) => completeManufacturingInventory(c, companyA, whUser, jobTwo.id));
    await assert.rejects(
      () => withTx((c) => settleManufacturingShortage(c, companyA, accUser, jobTwo.id, {
        reasonCategory: 'EXCESS', amountM: 2, reason: 'تسوية يدوية',
      })),
      /أكثر من خامة/,
    );
    await withTx((c) => settleManufacturingShortage(c, companyA, accUser, jobTwo.id, {
      sourceLineId: lineB.id, reasonCategory: 'EXCESS', amountM: 2, reason: 'تسوية يدوية على الخامة الثانية',
    }));

    // ─── 5) Two concurrent requests do NOT exceed what was confirmed ───
    const jobConc = await withTx(async (c) => {
      const r = await makeRoll(c, itemA, 300);
      return createProcessingExternalJob(c, companyA, whUser, {
        supplierId: supplierA, fabricStage: 'RAW', preparationTypeId: prepDye, sourceWarehouseId: whRaw, rollIds: [r],
      });
    });
    const runConcurrentReceive = () => withTx((c) => receiveManufacturingBatch(c, companyA, whUser, jobConc.id, {
      requestId: randomUUID(), dyePaperNo: 'DP-CONC', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      excess: { confirmed: true, amountM: 10, reasonCode: 'STRETCH' },
      lines: [{ lengthM: 310 }],
    }, { userRole: 'warehouse' }));
    const settled = await Promise.allSettled([runConcurrentReceive(), runConcurrentReceive()]);
    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal((rejected[0].reason as { code?: string }).code, 'OVER_RECEIPT_MISMATCH');
    const ovConc = await withTx((c) => manufacturingOverview(c, companyA, jobConc.id));
    assert.equal(Number(ovConc.lines[0].returned_m), 310);
    assert.equal(Number(ovConc.lines[0].excess_m), 10);

    // ─── 6) Edit & remove roll after excess: increase requires confirm + 10% limit, decrease/remove reduces ONLY auto-excess (never manual accountant excess) ───
    const jobEdit = await withTx(async (c) => {
      const r = await makeRoll(c, itemA, 100);
      return createProcessingExternalJob(c, companyA, whUser, {
        supplierId: supplierA, fabricStage: 'RAW', preparationTypeId: prepDye, sourceWarehouseId: whRaw, rollIds: [r],
      });
    });
    await withTx((c) => receiveManufacturingBatch(c, companyA, whUser, jobEdit.id, {
      requestId: randomUUID(), dyePaperNo: 'DP-ED', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      excess: { confirmed: true, amountM: 6, reasonCode: 'STRETCH' },
      lines: [{ lengthM: 60 }, { lengthM: 46 }],
    }, { userRole: 'warehouse' }));
    const editSlipId = (await pool.query("SELECT id FROM intake_dispatch_slips WHERE external_job_id=$1 AND slip_type='EXTERNAL'", [jobEdit.id])).rows[0].id as string;
    const editLines = (await pool.query(
      'SELECT l.id, fr.id AS roll_id, fr.length_m::float AS len FROM intake_dispatch_slip_lines l JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id WHERE l.slip_id=$1 ORDER BY fr.length_m DESC',
      [editSlipId],
    )).rows;
    assert.deepEqual(editLines.map((x) => x.len), [60, 46]);

    // Increase roll 46 -> 52 (+6 -> total excess 12% > 10%): unconfirmed -> OVER_RECEIPT; warehouse -> FORBIDDEN; accountant -> succeeds!
    await assert.rejects(
      () => editIntakeDispatchSlip(pool, companyA, whUser, editSlipId, { rolls: [{ lineId: editLines[1].id, lengthM: 52 }], reason: 'زيادة بالقياس' }, { userRole: 'warehouse' }),
      (err: { code?: string }) => err.code === 'OVER_RECEIPT',
    );
    await assert.rejects(
      () => editIntakeDispatchSlip(pool, companyA, whUser, editSlipId, {
        rolls: [{ lineId: editLines[1].id, lengthM: 52 }], reason: 'زيادة بالقياس',
        excess: { confirmed: true, amountM: 6, reasonCode: 'MEASURE' },
      }, { userRole: 'warehouse' }),
      (err: { code?: string }) => err.code === 'FORBIDDEN',
    );
    await editIntakeDispatchSlip(pool, companyA, accUser, editSlipId, {
      rolls: [{ lineId: editLines[1].id, lengthM: 52 }], reason: 'زيادة معتمدة من المحاسب',
      excess: { confirmed: true, amountM: 6, reasonCode: 'MEASURE' },
    }, { userRole: 'accountant' });
    let ovEd = await withTx((c) => manufacturingOverview(c, companyA, jobEdit.id));
    assert.equal(Number(ovEd.lines[0].returned_m), 112);
    assert.equal(Number(ovEd.lines[0].excess_m), 12);

    // Insert a manual accountant EXCESS of 4m on the same source line (must NOT be touched by roll reductions!)
    await pool.query(
      `INSERT INTO external_job_settlements(company_id,job_id,source_line_id,amount_m,reason,approved_by,kind,reason_category)
       VALUES($1,$2,$3,4,'تسوية يدوية من المحاسب',$4,'EXCESS','EXCESS')`,
      [companyA, jobEdit.id, ovEd.lines[0].id, accUser],
    );

    // Decrease roll 52 -> 44 (-8m): auto-excess drops from 12 to 4 (manual 4m untouched!)
    await editIntakeDispatchSlip(pool, companyA, whUser, editSlipId, {
      rolls: [{ lineId: editLines[1].id, lengthM: 44 }], reason: 'تصحيح الطول',
    }, { userRole: 'warehouse' });
    ovEd = await withTx((c) => manufacturingOverview(c, companyA, jobEdit.id));
    assert.equal(Number(ovEd.lines[0].returned_m), 104);
    assert.equal(Number(ovEd.lines[0].excess_m), 8, 'auto-excess reduced 12->4, manual 4 untouched => total 8');

    // Remove roll 44m: remaining 4m auto-excess deleted, manual 4m STILL untouched!
    await editIntakeDispatchSlip(pool, companyA, whUser, editSlipId, {
      removeLineIds: [editLines[1].id], reason: 'حذف توب خاطئ',
    }, { userRole: 'warehouse' });
    ovEd = await withTx((c) => manufacturingOverview(c, companyA, jobEdit.id));
    assert.equal(Number(ovEd.lines[0].returned_m), 60);
    assert.equal(Number(ovEd.lines[0].excess_m), 4, 'only manual accountant EXCESS remains');
    assert.equal(ovEd.settlements.length, 1);
    assert.equal(ovEd.settlements[0].reason, 'تسوية يدوية من المحاسب');

    // Audit log captured excess changes
    const auditRows = (await pool.query("SELECT details FROM audit_logs WHERE company_id=$1 AND entity_id=$2 AND action='INTAKE_SLIP_EDITED'", [companyA, editSlipId])).rows;
    assert.ok(auditRows.length >= 3);
    assert.ok(auditRows.some((r) => JSON.stringify(r.details).includes('تسوية زيادة تلقائية')));

    // ─── 6b) Several sent rolls: excess sits on one sent line while edited rolls belong to others — no phantom remaining, no remove/re-add ───
    const multiJob = async (sent: number[], lines: Array<{ lengthM: number }>, excessM?: number) => {
      const j = await withTx(async (c) => {
        const rollIds: string[] = [];
        for (const m of sent) rollIds.push(await makeRoll(c, itemA, m));
        return createProcessingExternalJob(c, companyA, whUser, {
          supplierId: supplierA, fabricStage: 'RAW', preparationTypeId: prepDye, sourceWarehouseId: whRaw, rollIds,
        });
      });
      await withTx((c) => receiveManufacturingBatch(c, companyA, whUser, j.id, {
        requestId: randomUUID(), dyePaperNo: 'DP-MULTI', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
        ...(excessM ? { excess: { confirmed: true, amountM: excessM, reasonCode: 'STRETCH' } } : {}), lines,
      }, { userRole: 'warehouse' }));
      const slip = (await pool.query('SELECT id FROM intake_dispatch_slips WHERE external_job_id=$1', [j.id])).rows[0].id as string;
      const rolls = (await pool.query(
        `SELECT l.id, fr.id AS roll_id, fr.barcode, fr.length_m::float AS len FROM intake_dispatch_slip_lines l JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id
          WHERE l.slip_id=$1 ORDER BY fr.barcode`, [slip])).rows as Array<{ id: string; roll_id: string; barcode: string; len: number }>;
      return { id: j.id, slip, rolls };
    };
    const balance = async (jobId: string) => {
      const ov = await withTx((c) => manufacturingOverview(c, companyA, jobId));
      const lines = ov.lines.map((l: Record<string, unknown>) => ({
        rem: Number(l.sent_length_m) + Number(l.excess_m) - Number(l.returned_m) - Number(l.shortage_m), excess: Number(l.excess_m), returned: Number(l.returned_m),
      })) as Array<{ rem: number; excess: number; returned: number }>;
      assert.ok(lines.every((l) => l.rem > -0.0005), 'no sent line goes negative');
      const drift = (await pool.query(
        `SELECT count(*)::int AS n FROM external_job_return_lines q JOIN fabric_rolls r ON r.id=q.result_roll_id
          WHERE q.job_id=$1 AND (q.length_m<>r.length_m OR q.length_m<>(SELECT COALESCE(SUM(a.length_m),0) FROM external_job_return_allocations a WHERE a.return_line_id=q.id))`, [jobId])).rows[0].n;
      assert.equal(drift, 0, 'allocations match every returned roll');
      const sum = (k: 'rem' | 'excess' | 'returned') => Math.round(lines.reduce((n, l) => n + l[k], 0) * 1000) / 1000;
      return { returned: sum('returned'), remaining: sum('rem'), excess: sum('excess') };
    };
    const editRoll = (slipId: string, body: Record<string, unknown>) =>
      editIntakeDispatchSlip(pool, companyA, whUser, slipId, { reason: 'تصحيح القياس', ...body }, { userRole: 'warehouse' });

    // Excess 10 on the third sent line; shortening a roll of another line cancels the excess, then the job closes with no settlement
    const mA = await multiJob([100, 100, 100], [{ lengthM: 100 }, { lengthM: 100 }, { lengthM: 110 }], 10);
    await editRoll(mA.slip, { rolls: [{ lineId: mA.rolls[0].id, lengthM: 90 }] });
    assert.deepEqual(await balance(mA.id), { returned: 300, remaining: 0, excess: 0 });
    await withTx((c) => completeManufacturingInventory(c, companyA, whUser, mA.id));
    await withTx((c) => closeManufacturingJob(c, companyA, mA.id));

    // Every roll came back 3 m longer: rolls split over two sent lines stay editable with the same barcode
    const mB = await multiJob([100, 100, 100], [{ lengthM: 103 }, { lengthM: 103 }, { lengthM: 103 }], 9);
    await editRoll(mB.slip, { rolls: [{ lineId: mB.rolls[1].id, lengthM: 100 }] });
    assert.deepEqual(await balance(mB.id), { returned: 306, remaining: 0, excess: 6 });
    assert.deepEqual((await pool.query('SELECT barcode, length_m::float AS len FROM fabric_rolls WHERE id=$1', [mB.rolls[1].roll_id])).rows[0], { barcode: mB.rolls[1].barcode, len: 100 });
    await editRoll(mB.slip, { rolls: [{ lineId: mB.rolls[2].id, lengthM: 104 }], excess: { confirmed: true, amountM: 1, reasonCode: 'MEASURE' } });
    assert.deepEqual(await balance(mB.id), { returned: 307, remaining: 0, excess: 7 });
    await editRoll(mB.slip, { removeLineIds: [mB.rolls[0].id] });
    assert.deepEqual(await balance(mB.id), { returned: 204, remaining: 96, excess: 0 });

    // Growing a roll within what is still outside on another sent line of the same material is not an excess
    const mC = await multiJob([100, 100], [{ lengthM: 100 }, { lengthM: 95 }]);
    await editRoll(mC.slip, { rolls: [{ lineId: mC.rolls[0].id, lengthM: 103 }] });
    assert.deepEqual(await balance(mC.id), { returned: 198, remaining: 2, excess: 0 });
    await assert.rejects(editRoll(mC.slip, { rolls: [{ lineId: mC.rolls[0].id, lengthM: 110 }] }), (err: { code?: string; overReceipt?: { excessM: number } }) => {
      assert.equal(err.code, 'OVER_RECEIPT');
      assert.equal(err.overReceipt?.excessM, 5);
      return true;
    });

    // ─── 7) Cross-tenant isolation: Branch B cannot access Branch A's job ───
    await assert.rejects(
      () => withTx((c) => manufacturingOverview(c, companyB, job1.id)),
      (err: { code?: string }) => err.code === 'NOT_FOUND',
    );
    await assert.rejects(
      () => withTx((c) => receiveManufacturingBatch(c, companyB, userB, jobTwo.id, {
        requestId: randomUUID(), dyePaperNo: 'DP-X', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
        lines: [{ lengthM: 10 }],
      }, { userRole: 'admin' })),
      (err: { code?: string }) => err.code === 'NOT_FOUND',
    );

    // ─── 8) Normal receipt & shortage receipt completely unchanged ───
    const jobShort = await withTx(async (c) => {
      const r = await makeRoll(c, itemA, 100);
      return createProcessingExternalJob(c, companyA, whUser, {
        supplierId: supplierA, fabricStage: 'RAW', preparationTypeId: prepDye, sourceWarehouseId: whRaw, rollIds: [r],
      });
    });
    await withTx((c) => receiveManufacturingBatch(c, companyA, whUser, jobShort.id, {
      requestId: randomUUID(), dyePaperNo: 'DP-SH', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [],
      lines: [{ lengthM: 80 }],
    }, { userRole: 'warehouse' }));
    await withTx((c) => completeManufacturingInventory(c, companyA, whUser, jobShort.id));
    await withTx((c) => settleManufacturingShortage(c, companyA, accUser, jobShort.id, {
      reasonCategory: 'SHORTAGE', amountM: 20, reason: 'نقص طبيعي',
    }));
    await withTx((c) => closeManufacturingJob(c, companyA, jobShort.id));
    const ovShort = await withTx((c) => manufacturingOverview(c, companyA, jobShort.id));
    assert.ok(ovShort.job.lifecycle_closed_at);
    assert.equal(Number(ovShort.lines[0].shortage_m), 20);
  } finally {
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await adminPool.end();
  }
});
