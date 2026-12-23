import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('N-0233: atomic bulk roll deactivate/reactivate, eligibility guards, audit log, permissions & 3-branch isolation', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'n0233_' + randomUUID().replaceAll('-', '');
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
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');

    // 3 branches: Egypt, Turkey, Syria
    const eg = randomUUID(), tr = randomUUID(), sy = randomUUID();
    const egAdmin = randomUUID(), egViewer = randomUUID(), egLimited = randomUUID(), trAdmin = randomUUID(), syAdmin = randomUUID();
    for (const [cid, code, name, uid, uname] of [
      [eg, 'EG', 'مصر', egAdmin, 'eg_adm'],
      [tr, 'TR', 'تركيا', trAdmin, 'tr_adm'],
      [sy, 'SY', 'سوريا', syAdmin, 'sy_adm'],
    ] as const) {
      await q('INSERT INTO companies(id,code,name,is_active) VALUES ($1,$2,$3,true)', [cid, code, name]);
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,$3,'x','admin',true)", [uid, cid, uname]);
      await setCompanyActivationStatus(fakeClient as never, cid, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    }

    const whRaw = randomUUID(), whOther = randomUUID(), trWh = randomUUID(), syWh = randomUUID();
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'WRAW','مستودع الخام'),($3,$2,'WOTH','مستودع ثانوي')", [whRaw, eg, whOther]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'TW','مستودع تركيا')", [trWh, tr]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'SW','مستودع سوريا')", [syWh, sy]);

    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,'eg_view','x','viewer',true,'CUSTOM')", [egViewer, eg]);
    await q("INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,'p:inventory.rolls.view')", [egViewer, eg]);

    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,'eg_lim','x','operator',true,'CUSTOM')", [egLimited, eg]);
    await q('INSERT INTO user_warehouses(user_id,warehouse_id,company_id) VALUES ($1,$2,$3)', [egLimited, whRaw, eg]);
    for (const c of ['p:inventory.rolls.view', 'p:inventory.rolls.edit']) {
      await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [egLimited, eg, c]);
    }

    // Opening import batch (simulating 21 TWILL SLUP / PLAIN RAW rolls = 1,451 m, isolated local test!)
    const batchId = randomUUID();
    await q("INSERT INTO purchase_import_batches(id,company_id,warehouse_id,file_name,status) VALUES ($1,$2,$3,'opening.xlsx','CONFIRMED')", [batchId, eg, whRaw]);

    const itemTarget = randomUUID(), itemSecond = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'PLAIN-TEST','PLAIN','TWILL TEST','RAW',true)", [itemTarget, eg]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'PLAIN-2ND','PLAIN','TWILL TEST 2ND','RAW',true)", [itemSecond, eg]);

    const lengths = [80, 40, 90, 101, 75, 81, 60, 66, 75, 43, 55, 35, 80, 60, 85, 85, 79, 75, 39, 75, 72];
    assert.equal(lengths.reduce((a, b) => a + b, 0), 1451);
    const targetIds: string[] = [];
    for (let i = 0; i < lengths.length; i++) {
      const rid = randomUUID();
      const bc = String(1140 + i).padStart(7, '0');
      targetIds.push(rid);
      await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis,import_batch_id) VALUES ($1,$2,$3,$4,$5,$6,'AVAILABLE','LENGTH',$7)", [rid, eg, bc, itemTarget, whRaw, lengths[i], batchId]);
      await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,to_warehouse_id,reference_type,reference_no,length_delta_m) VALUES ($1,$2,'OPENING',$3,'STOCK_IMPORT',$4,$5)", [eg, rid, whRaw, batchId, lengths[i]]);
      await q("INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,status,created_roll_id) VALUES ($1,$2,$3,'{}'::jsonb,'IMPORTED',$4)", [eg, batchId, i + 1, rid]);
    }
    const secondRoll = randomUUID();
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'0009999',$3,$4,25,'AVAILABLE','LENGTH')", [secondRoll, eg, itemSecond, whRaw]);

    // Blocked roll fixtures
    const itemBlocked = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'BLK-1','BLK-1','خامة مرتبطة','RAW',true)", [itemBlocked, eg]);
    const rReserved = randomUUID(), rSaleMov = randomUUID(), rCost = randomUUID(), rSalesLine = randomUUID(), rOtherWh = randomUUID();
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'BLK-RES',$3,$4,50,'RESERVED','LENGTH')", [rReserved, eg, itemBlocked, whRaw]);
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'BLK-MOV',$3,$4,50,'AVAILABLE','LENGTH')", [rSaleMov, eg, itemBlocked, whRaw]);
    await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,from_warehouse_id,reference_type,length_delta_m) VALUES ($1,$2,'SALE',$3,'SALES_INVOICE',-10)", [eg, rSaleMov, whRaw]);
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis,unit_cost) VALUES ($1,$2,'BLK-COST',$3,$4,50,'AVAILABLE','LENGTH',12.5)", [rCost, eg, itemBlocked, whRaw]);
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'BLK-SL',$3,$4,50,'AVAILABLE','LENGTH')", [rSalesLine, eg, itemBlocked, whRaw]);
    const cust = randomUUID(), inv = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل تجريبي')", [cust, eg]);
    await q("INSERT INTO sales_invoices(id,company_id,invoice_no,customer_id,invoice_date,document_status,currency_code,subtotal,total_amount,remaining_amount) VALUES ($1,$2,'INV-B1',$3,current_date,'DRAFT','EGP',0,0,0)", [inv, eg, cust]);
    await q("INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,fabric_roll_id,quantity,unit) VALUES ($1,$2,1,$3,10,'meter')", [eg, inv, rSalesLine]);
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'OTH-WH',$3,$4,30,'AVAILABLE','LENGTH')", [rOtherWh, eg, itemBlocked, whOther]);

    // Turkey & Syria rolls
    const trItem = randomUUID(), trRoll = randomUUID(), syItem = randomUUID(), syRoll = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'TR-1','PLAIN','TWILL TEST','RAW',true)", [trItem, tr]);
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'TR-0001',$3,$4,40,'AVAILABLE','LENGTH')", [trRoll, tr, trItem, trWh]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'SY-1','PLAIN','TWILL TEST','RAW',true)", [syItem, sy]);
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'SY-0001',$3,$4,60,'AVAILABLE','LENGTH')", [syRoll, sy, syItem, syWh]);

    const egTok = signAuthToken({ sub: egAdmin, companyId: eg, username: 'eg_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const egViewTok = signAuthToken({ sub: egViewer, companyId: eg, username: 'eg_view', role: 'viewer', permissions: [], isPlatformAdmin: false });
    const egLimTok = signAuthToken({ sub: egLimited, companyId: eg, username: 'eg_lim', role: 'operator', permissions: [], isPlatformAdmin: false });
    const trTok = signAuthToken({ sub: trAdmin, companyId: tr, username: 'tr_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const syTok = signAuthToken({ sub: syAdmin, companyId: sy, username: 'sy_adm', role: 'admin', permissions: [], isPlatformAdmin: false });

    const app = await buildApp();
    try {
      const jeBefore = (await q('SELECT COUNT(*)::int AS c FROM journal_entries'))[0].c;

      // 1) Preview 21 opening-import rolls
      const prevRes = await app.inject({
        method: 'POST', url: '/api/inventory/rolls/bulk-status/preview',
        headers: { authorization: `Bearer ${egTok}` },
        payload: { rollIds: targetIds, action: 'DEACTIVATE' },
      });
      assert.equal(prevRes.statusCode, 200);
      const prev = prevRes.json().data;
      assert.equal(prev.canExecuteAll, true);
      assert.equal(prev.summary.eligibleCount, 21);
      assert.equal(prev.summary.openingImportCount, 21);
      assert.equal(prev.summary.totalMeters, 1451);

      // 2) Viewer forbidden (403)
      const viewDeny = await app.inject({
        method: 'POST', url: '/api/inventory/rolls/bulk-status',
        headers: { authorization: `Bearer ${egViewTok}` },
        payload: { rollIds: [targetIds[0]], action: 'DEACTIVATE', reason: 'محاولة غير مصرحة' },
      });
      assert.equal(viewDeny.statusCode, 403);

      // 3) Warehouse-restricted user forbidden on other warehouse roll (403)
      const whDeny = await app.inject({
        method: 'POST', url: '/api/inventory/rolls/bulk-status',
        headers: { authorization: `Bearer ${egLimTok}` },
        payload: { rollIds: [targetIds[0], rOtherWh], action: 'DEACTIVATE', reason: 'اختبار مستودع غير مصرح' },
      });
      assert.equal(whDeny.statusCode, 403);
      assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [targetIds[0]]))[0].status, 'AVAILABLE', 'must rollback when unauthorized roll included');

      // 4) Mandatory reason required (400)
      const badReason = await app.inject({
        method: 'POST', url: '/api/inventory/rolls/bulk-status',
        headers: { authorization: `Bearer ${egTok}` },
        payload: { rollIds: targetIds, action: 'DEACTIVATE', reason: 'لا' },
      });
      assert.equal(badReason.statusCode, 400);

      // 5) Atomic block when ANY roll is reserved / has sale movement / unit_cost / sales_invoice_lines
      for (const badId of [rReserved, rSaleMov, rCost, rSalesLine]) {
        const blk = await app.inject({
          method: 'POST', url: '/api/inventory/rolls/bulk-status',
          headers: { authorization: `Bearer ${egTok}` },
          payload: { rollIds: [targetIds[0], badId], action: 'DEACTIVATE', reason: 'اختبار منع الذرية' },
        });
        assert.equal(blk.statusCode, 409, `expected 409 for blocked roll ${badId}`);
        assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [targetIds[0]]))[0].status, 'AVAILABLE', 'clean roll must remain untouched on rollback');
      }

      // 6) Cross-company isolation (EG cannot touch TR roll)
      const crossCo = await app.inject({
        method: 'POST', url: '/api/inventory/rolls/bulk-status',
        headers: { authorization: `Bearer ${egTok}` },
        payload: { rollIds: [targetIds[0], trRoll], action: 'DEACTIVATE', reason: 'اختبار عزل الشركات' },
      });
      assert.equal(crossCo.statusCode, 404);
      assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [trRoll]))[0].status, 'AVAILABLE');

      // 7) Execute full atomic DEACTIVATE of 21 rolls (1,451 m)
      const applyRes = await app.inject({
        method: 'POST', url: '/api/inventory/rolls/bulk-status',
        headers: { authorization: `Bearer ${egTok}` },
        payload: { rollIds: targetIds, action: 'DEACTIVATE', reason: 'تصحيح الرصيد الافتتاحي بعد الجرد' },
      });
      assert.equal(applyRes.statusCode, 200);
      const applied = applyRes.json().data;
      assert.equal(applied.updatedCount, 21);
      assert.equal(applied.totalMeters, 1451);
      assert.equal((await q("SELECT COUNT(*)::int AS c FROM fabric_rolls WHERE item_id=$1 AND status='INACTIVE'", [itemTarget]))[0].c, 21);
      assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [secondRoll]))[0].status, 'AVAILABLE', '2nd quality roll must remain untouched');
      assert.equal((await q("SELECT COUNT(*)::int AS c FROM purchase_import_rows WHERE batch_id=$1 AND created_roll_id=ANY($2::uuid[])", [batchId, targetIds]))[0].c, 21, 'import history preserved');
      assert.equal((await q("SELECT COUNT(*)::int AS c FROM inventory_movements WHERE roll_id=ANY($1::uuid[]) AND movement_type='OPENING'", [targetIds]))[0].c, 21, 'opening movements preserved');
      assert.equal((await q("SELECT COUNT(*)::int AS c FROM inventory_movements WHERE roll_id=ANY($1::uuid[]) AND movement_type='STATUS_CHANGE' AND reference_id=$2", [targetIds, applied.batchId]))[0].c, 21);
      assert.equal((await q("SELECT COUNT(*)::int AS c FROM audit_logs WHERE company_id=$1 AND action='ROLLS_BULK_DEACTIVATED' AND entity_id=$2", [eg, applied.batchId]))[0].c, 1);
      assert.equal((await q('SELECT COUNT(*)::int AS c FROM journal_entries'))[0].c, jeBefore, 'zero GL entries created');

      // 8) N-0232 search sees TWILL TEST as OUT_OF_STOCK after deactivation!
      const s232 = (await app.inject({
        method: 'GET', url: '/api/inventory/rolls/taxonomy-search-status?search=TWILL%20TEST&scope=available',
        headers: { authorization: `Bearer ${egTok}` },
      })).json().data;
      assert.equal(s232.items.find((x: any) => x.itemId === itemTarget).status, 'OUT_OF_STOCK');

      // 9) Reactivate conflict tests: ~VOID~ archived barcode, zero length, and inactive item all block reactivation!
      const voidRoll = randomUUID(), zeroRoll = randomUUID();
      await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'0001140~VOID~1',$3,$4,10,'INACTIVE','LENGTH'),($5,$2,'0001199',$3,$4,0,'INACTIVE','LENGTH')", [voidRoll, eg, itemSecond, whRaw, zeroRoll]);
      const reactVoid = await app.inject({
        method: 'POST', url: '/api/inventory/rolls/bulk-status',
        headers: { authorization: `Bearer ${egTok}` },
        payload: { rollIds: [voidRoll], action: 'REACTIVATE', reason: 'اختبار باركود مؤرشف' },
      });
      assert.equal(reactVoid.statusCode, 409);
      const reactZero = await app.inject({
        method: 'POST', url: '/api/inventory/rolls/bulk-status',
        headers: { authorization: `Bearer ${egTok}` },
        payload: { rollIds: [zeroRoll], action: 'REACTIVATE', reason: 'اختبار طول صفري' },
      });
      assert.equal(reactZero.statusCode, 409);
      // Mix clean + blocked on reactivate -> atomic rollback!
      const reactMixed = await app.inject({
        method: 'POST', url: '/api/inventory/rolls/bulk-status',
        headers: { authorization: `Bearer ${egTok}` },
        payload: { rollIds: [targetIds[0], voidRoll], action: 'REACTIVATE', reason: 'اختبار منع الذرية عند إعادة التفعيل' },
      });
      assert.equal(reactMixed.statusCode, 409);
      assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [targetIds[0]]))[0].status, 'INACTIVE');

      // 10) Reactivate all 21 rolls atomically!
      const reactRes = await app.inject({
        method: 'POST', url: '/api/inventory/rolls/bulk-status',
        headers: { authorization: `Bearer ${egTok}` },
        payload: { rollIds: targetIds, action: 'REACTIVATE', reason: 'إعادة تفعيل بعد المراجعة' },
      });
      assert.equal(reactRes.statusCode, 200);
      assert.equal(reactRes.json().data.updatedCount, 21);
      assert.equal((await q("SELECT COUNT(*)::int AS c FROM fabric_rolls WHERE item_id=$1 AND status='AVAILABLE'", [itemTarget]))[0].c, 21);

      // 11) Audit endpoint returns both operations & isolates branches/warehouses
      const auditEg = (await app.inject({ method: 'GET', url: '/api/inventory/rolls/bulk-status/audit', headers: { authorization: `Bearer ${egTok}` } })).json().data;
      assert.equal(auditEg.length, 2);
      const auditTr = (await app.inject({ method: 'GET', url: '/api/inventory/rolls/bulk-status/audit', headers: { authorization: `Bearer ${trTok}` } })).json().data;
      assert.equal(auditTr.length, 0);

      // 12) Turkey & Syria work independently
      assert.equal((await app.inject({ method: 'POST', url: '/api/inventory/rolls/bulk-status', headers: { authorization: `Bearer ${trTok}` }, payload: { rollIds: [trRoll], action: 'DEACTIVATE', reason: 'تصحيح فرع تركيا' } })).statusCode, 200);
      assert.equal((await app.inject({ method: 'POST', url: '/api/inventory/rolls/bulk-status', headers: { authorization: `Bearer ${syTok}` }, payload: { rollIds: [syRoll], action: 'DEACTIVATE', reason: 'تصحيح فرع سوريا' } })).statusCode, 200);
      assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [trRoll]))[0].status, 'INACTIVE');
      assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [syRoll]))[0].status, 'INACTIVE');
    } finally {
      await app.close();
    }
  } finally {
    await db.query('ROLLBACK').catch(() => {});
    await db.end();
  }
});
