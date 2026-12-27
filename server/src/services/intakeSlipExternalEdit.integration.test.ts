import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('external receipt slip: edit/remove/add received rolls keeps received/remaining in sync, with guards', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'ext_edit_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    const { createProcessingExternalJob } = await import('./externalJobService.js');
    const { receiveManufacturingBatch, manufacturingOverview } = await import('./externalManufacturingLifecycle.js');
    const { editIntakeDispatchSlip } = await import('./intakeDispatchSlipService.js');
    const client = db as unknown as import('pg').PoolClient;
    const pool = { connect: async () => ({ query: (s: string, p?: unknown[]) => (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s.trim()) ? Promise.resolve({ rows: [] }) : db.query(s, p)), release() {} }) } as unknown as import('pg').Pool;
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const company = randomUUID(), user = randomUUID(), supplier = randomUUID(), prep = randomUUID(), wh = randomUUID(), whOut = randomUUID(), itemA = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'XE','x')", [company]);
    await q("INSERT INTO users(id,company_id,username,password_hash) VALUES ($1,$2,'xe-user','unused')", [user, company]);
    await q("INSERT INTO suppliers(id,company_id,code,name,is_processing_party) VALUES ($1,$2,'DYE','Dye house',true)", [supplier, company]);
    await q("INSERT INTO external_job_preparation_types(id,company_id,name) VALUES ($1,$2,'Dyeing')", [prep, company]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$2,'RAW','Raw','RAW'),($3,$2,'OUT','Out',NULL)", [wh, company, whOut]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'ITEM-A','A')", [itemA, company]);
    await q("INSERT INTO currencies(code,name,symbol,is_active) VALUES ('USD','USD','$',true) ON CONFLICT (code) DO NOTHING");
    const roll = async (bc: string) => (await q(
      `INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,unit_cost,currency_code,status) VALUES ($1,$2,$3,$4,100,5,'USD','AVAILABLE') RETURNING id`, [company, bc, itemA, wh]))[0].id as string;
    const sources = [await roll('S1'), await roll('S2')];
    const job = await createProcessingExternalJob(client, company, user, { supplierId: supplier, fabricStage: 'RAW', preparationTypeId: prep, sourceWarehouseId: wh, rollIds: sources });
    await receiveManufacturingBatch(client, company, user, job.id, { requestId: randomUUID(), dyePaperNo: 'DP-1', destinationWarehouseId: whOut, completedServiceIds: [], attachments: [], lines: [{ lengthM: 60 }, { lengthM: 30 }] });
    const slip = (await q("SELECT id FROM intake_dispatch_slips WHERE external_job_id=$1 AND slip_type='EXTERNAL'", [job.id]))[0].id as string;
    const lines = await q(`SELECT l.id, fr.id AS roll_id, fr.length_m::float len, fr.barcode FROM intake_dispatch_slip_lines l JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id WHERE l.slip_id=$1 ORDER BY fr.length_m DESC`, [slip]);
    assert.deepEqual(lines.map((l) => l.len), [60, 30]);
    const srcLeft = async (bc: string) => Number((await q('SELECT length_m FROM fabric_rolls WHERE company_id=$1 AND barcode=$2', [company, bc]))[0].length_m);
    const returned = async () => Number((await q('SELECT COALESCE(SUM(length_m),0) n FROM external_job_return_allocations WHERE job_id=$1', [job.id]))[0].n);
    assert.equal(await returned(), 90);
    assert.equal(await srcLeft('S1'), 10);

    // تعديل كمية: تتجاوز كل المتبقي من الخامة (110) → مرفوض؛ ضمن المتبقي → يُحدَّث المستلَم والمتبقي
    await assert.rejects(editIntakeDispatchSlip(pool, company, user, slip, { rolls: [{ lineId: lines[1].id, lengthM: 141 }], reason: 'اختبار' }), /المتبقي/);
    await editIntakeDispatchSlip(pool, company, user, slip, { rolls: [{ lineId: lines[1].id, lengthM: 40 }], reason: 'تصحيح الكمية' });
    assert.equal(await returned(), 100);
    assert.equal(await srcLeft('S1'), 0, 'المتبقي على الرول المرسل يتبع المستلَم');
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [lines[1].roll_id]))[0].l, 40);
    assert.equal((await q('SELECT length_m::float l FROM external_job_return_lines WHERE result_roll_id=$1', [lines[1].roll_id]))[0].l, 40);

    // إزالة توب: يعود الرصيد للمتبقي ويُعطَّل التوب ويُحذف سطره
    await editIntakeDispatchSlip(pool, company, user, slip, { removeLineIds: [lines[0].id], reason: 'أُدخل بالخطأ' });
    assert.equal(await returned(), 40);
    assert.equal(await srcLeft('S1'), 60);
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [lines[0].roll_id]))[0].status, 'INACTIVE');
    assert.equal((await q('SELECT count(*)::int n FROM external_job_return_lines WHERE result_roll_id=$1', [lines[0].roll_id]))[0].n, 0);
    assert.equal((await q('SELECT count(*)::int n FROM intake_dispatch_slip_lines WHERE slip_id=$1', [slip]))[0].n, 1);

    // إضافة توب: باركود جديد، يُخصم من المتبقي، يظهر بالإرسالية
    await assert.rejects(editIntakeDispatchSlip(pool, company, user, slip, { addRolls: [{ itemId: itemA, lengthM: 500 }], reason: 'اختبار' }), /المتبقي/);
    await editIntakeDispatchSlip(pool, company, user, slip, { addRolls: [{ itemId: itemA, lengthM: 25 }], reason: 'توب ناقص' });
    assert.equal(await returned(), 65);
    assert.equal(await srcLeft('S1'), 35);
    assert.equal((await q('SELECT count(*)::int n FROM intake_dispatch_slip_lines WHERE slip_id=$1', [slip]))[0].n, 2);
    const ov = await manufacturingOverview(client, company, job.id);
    assert.equal(Number(ov.lines.find((l: { sent_barcode: string }) => l.sent_barcode === 'S1').returned_m), 65);

    // لا تكرار لحركات الإدخال: حركة إنشاء واحدة لكل توب راجع
    assert.equal((await q("SELECT count(*)::int n FROM inventory_movements WHERE movement_type='EXTERNAL_JOB_RETURNED'"))[0].n, 3);

    // بعد انتهاء الاستلام المخزوني أو إغلاق المهمة: مرفوض
    await q('UPDATE external_jobs SET inventory_completed_at=now() WHERE id=$1', [job.id]);
    await assert.rejects(editIntakeDispatchSlip(pool, company, user, slip, { addRolls: [{ itemId: itemA, lengthM: 5 }], reason: 'اختبار' }), /انتهى الاستلام/);
    // تغيير المستودع/الخامة غير مدعوم لاستلام المصنعية
    await assert.rejects(editIntakeDispatchSlip(pool, company, user, slip, { warehouseId: wh, reason: 'اختبار' }), /لا يُعدَّل/);

    // ───── الاستلام القديم (LEGACY_RECEIPT): بلا أرصدة إرسال؛ تعديل كمية/إزالة/إضافة ما دامت الفوترة لم تبدأ
    const { createLegacyReceipt } = await import('./externalMfgService.js');
    await q('INSERT INTO external_mfg_settings(company_id, legacy_receipt_enabled, updated_by) VALUES ($1,true,$2)', [company, user]);
    await q('INSERT INTO supplier_external_services(company_id, supplier_id, service_id, is_active, added_by) VALUES ($1,$2,$3,true,$4)', [company, supplier, prep, user]);
    const lg = await createLegacyReceipt(client, company, user, {
      requestId: randomUUID(), supplierId: supplier, serviceIds: [prep], supplierReceiptNo: 'R-1', destinationWarehouseId: whOut,
      lines: [{ itemId: itemA, lengthM: 50 }, { itemId: itemA, lengthM: 30 }],
    });
    const lslip = (await q("SELECT id FROM intake_dispatch_slips WHERE external_job_id=$1", [lg.jobId]))[0].id as string;
    const ll = await q('SELECT l.id, fr.id AS roll_id, fr.length_m::float len FROM intake_dispatch_slip_lines l JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id WHERE l.slip_id=$1 ORDER BY fr.length_m DESC', [lslip]);
    assert.deepEqual(ll.map((x) => x.len), [50, 30]);
    await editIntakeDispatchSlip(pool, company, user, lslip, { rolls: [{ lineId: ll[0].id, lengthM: 55 }], reason: 'تصحيح كمية قديمة' });
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [ll[0].roll_id]))[0].l, 55);
    assert.equal((await q('SELECT length_m::float l FROM external_job_return_lines WHERE result_roll_id=$1', [ll[0].roll_id]))[0].l, 55);
    await editIntakeDispatchSlip(pool, company, user, lslip, { removeLineIds: [ll[1].id], addRolls: [{ itemId: itemA, lengthM: 20 }], reason: 'استبدال توب' });
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [ll[1].roll_id]))[0].status, 'INACTIVE');
    assert.equal((await q('SELECT count(*)::int n FROM intake_dispatch_slip_lines WHERE slip_id=$1', [lslip]))[0].n, 2);
    // بعد بدء الفوترة: مرفوض
    await q("UPDATE external_service_billing_lines SET status='PRICED' WHERE job_id=$1", [lg.jobId]);
    const billed = Number((await q("SELECT count(*)::int n FROM external_service_billing_lines WHERE job_id=$1 AND status='PRICED'", [lg.jobId]))[0].n);
    if (billed > 0) await assert.rejects(editIntakeDispatchSlip(pool, company, user, lslip, { rolls: [{ lineId: ll[0].id, lengthM: 56 }], reason: 'اختبار' }), /فوترة/);
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
