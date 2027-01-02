import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

const SKIP = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

async function runAllMigrations(client: pg.Client): Promise<void> {
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
    await client.query(await readFile(new URL(file, dir), 'utf8'));
  }
}

test('C-083: منع إلغاء فاتورة شراء قُصّ من توبها أو تحركت إحدى قطعه المخزنية، مع بقاء تسعير الفاتورة غير المسعّرة متاحاً', { skip: SKIP }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c083_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    await runAllMigrations(db);
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const s = String(sql).trim().toUpperCase();
        if (s === 'BEGIN' || s.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (s === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (s === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), adm = randomUUID(), wh1 = randomUUID(), wh2 = randomUUID(), cust = randomUUID(), supp = randomUUID(), item = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'SY','سوريا',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$3,'W1','مستودع 1','FINISHED'),($2,$3,'W2','مستودع 2','FINISHED')", [wh1, wh2, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [supp, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,fabric_stage,is_active) VALUES ($1,$2,'قطن','CT-83','meter','FINISHED',true)", [item, co]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C083' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });

    const raw = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, status = 200) => {
      const r = await raw(method, path, payload);
      assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return r.json();
    };

    const buy = async (qty: number, price: number) => {
      const total = Math.round(qty * price * 100) / 100;
      const inv = (await call('POST', '/api/purchase-invoices', {
        invoiceNo: 'AUTO', invoiceDate: '2026-12-20', supplierId: supp, warehouseId: wh1, currencyCode: 'USD',
        subtotal: total, discountTotal: 0, taxTotal: 0, totalAmount: total, paidAmount: 0, remainingAmount: total, confirm: true,
        lines: [{
          warehouseId: wh1, description: 'قطن', quantity: qty, unit: 'meter', unitPrice: price, lineTotal: total,
          metadata: { materialName: 'قطن', designCode: 'CT-83', colorName: 'أزرق', colorCode: 'B1', fabricStage: 'FINISHED' },
        }],
      }, 201)).data.id as string;
      const row = (await q('SELECT pil.id AS line_id, pil.fabric_roll_id AS roll_id, fr.barcode FROM purchase_invoice_lines pil JOIN fabric_rolls fr ON fr.id=pil.fabric_roll_id WHERE pil.invoice_id=$1', [inv]))[0];
      return { inv, lineId: row.line_id as string, rollId: row.roll_id as string, barcode: row.barcode as string };
    };

    // 1) قص PENDING (بانتظار التسعير): إلغاء فاتورة الشراء مرفوض مع باركود التوب والقطعة
    const p1 = await buy(100, 5);
    const cut1 = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: p1.rollId, cutLengthM: 30, customerId: cust, deferPricing: true, currencyCode: 'USD',
    }, 201)).data as { cutLogId: string; cutPiece: { id: string; barcode: string } };

    const voidPending = await raw('POST', `/api/purchase-invoices/${p1.inv}/void`, {});
    assert.equal(voidPending.statusCode, 400, voidPending.body);
    assert.ok(String(voidPending.json().message).includes(p1.barcode), `Expected original barcode ${p1.barcode} in ${voidPending.body}`);
    assert.ok(String(voidPending.json().message).includes(cut1.cutPiece.barcode), `Expected cut piece barcode ${cut1.cutPiece.barcode} in ${voidPending.body}`);
    assert.equal((await q('SELECT document_status FROM purchase_invoices WHERE id=$1', [p1.inv]))[0].document_status, 'CONFIRMED');

    // 2) بعد تسعير القص (PRICED، وسطر فاتورة البيع لا يحمل fabric_roll_id): إلغاء فاتورة الشراء مرفوض مع باركود التوب والقطعة
    await call('POST', `/api/inventory/rolls/cut/${cut1.cutLogId}/price`, { unitPrice: 8, currencyCode: 'USD', invoiceDate: '2026-12-21' });
    const voidPriced = await raw('POST', `/api/purchase-invoices/${p1.inv}/void`, {});
    assert.equal(voidPriced.statusCode, 400, voidPriced.body);
    assert.ok(String(voidPriced.json().message).includes(p1.barcode), voidPriced.body);
    assert.ok(String(voidPriced.json().message).includes(cut1.cutPiece.barcode), voidPriced.body);

    // 3) فاتورة شراء بلا سعر (سوريا) توبها مقصوص: التسعير ينجح وطول التوب وحالته لا يتغيران؛ وتغيير الكمية أو إزالة التوب مرفوض
    const pUnpriced = await buy(100, 0);
    const cutUnpriced = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: pUnpriced.rollId, cutLengthM: 25, customerId: cust, deferPricing: true, currencyCode: 'USD',
    }, 201)).data as { cutLogId: string; cutPiece: { id: string; barcode: string } };
    assert.equal(Number((await q('SELECT length_m FROM fabric_rolls WHERE id=$1', [pUnpriced.rollId]))[0].length_m), 75);

    // تسعير الفاتورة المؤكدة (تغيير السعر فقط من 0 إلى 6 مع بقاء الكمية 100 والتوب نفسه)
    await call('PUT', `/api/purchase-invoices/${pUnpriced.inv}/confirmed`, {
      invoiceNo: 'AUTO', supplierId: supp, warehouseId: wh1, currencyCode: 'USD', invoiceDate: '2026-12-20',
      subtotal: 600, discountTotal: 0, taxTotal: 0, totalAmount: 600, paidAmount: 0, remainingAmount: 600,
      lines: [{
        fabricRollId: pUnpriced.rollId, warehouseId: wh1, description: 'قطن', quantity: 100, unit: 'meter', unitPrice: 6, lineTotal: 600,
        metadata: { materialName: 'قطن', designCode: 'CT-83', colorName: 'أزرق', colorCode: 'B1', fabricStage: 'FINISHED' },
      }],
    }, 200);
    const afterPricingRoll = (await q('SELECT length_m::float AS len, status, unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [pUnpriced.rollId]))[0];
    assert.equal(afterPricingRoll.len, 75, 'طول التوب المتبقي بعد القص لم يتغير عند التسعير');
    assert.equal(afterPricingRoll.status, 'AVAILABLE');
    assert.equal(afterPricingRoll.cost, 6);
    assert.equal(Number((await q('SELECT unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [cutUnpriced.cutPiece.id]))[0].cost), 6);

    // تغيير كمية هذا التوب المقصوص: مرفوض
    const badQty = await raw('PUT', `/api/purchase-invoices/${pUnpriced.inv}/confirmed`, {
      invoiceNo: 'AUTO', supplierId: supp, warehouseId: wh1, currencyCode: 'USD', invoiceDate: '2026-12-20',
      subtotal: 540, discountTotal: 0, taxTotal: 0, totalAmount: 540, paidAmount: 0, remainingAmount: 540,
      lines: [{
        fabricRollId: pUnpriced.rollId, warehouseId: wh1, description: 'قطن', quantity: 90, unit: 'meter', unitPrice: 6, lineTotal: 540,
        metadata: { materialName: 'قطن', designCode: 'CT-83', colorName: 'أزرق', colorCode: 'B1', fabricStage: 'FINISHED' },
      }],
    });
    assert.equal(badQty.statusCode, 400, badQty.body);

    // استبدال/حذف هذا التوب المقصوص: مرفوض
    const badRemove = await raw('PUT', `/api/purchase-invoices/${pUnpriced.inv}/confirmed`, {
      invoiceNo: 'AUTO', supplierId: supp, warehouseId: wh1, currencyCode: 'USD', invoiceDate: '2026-12-20',
      subtotal: 600, discountTotal: 0, taxTotal: 0, totalAmount: 600, paidAmount: 0, remainingAmount: 600,
      lines: [{
        warehouseId: wh1, description: 'قطن', quantity: 100, unit: 'meter', unitPrice: 6, lineTotal: 600,
        metadata: { materialName: 'قطن', designCode: 'CT-83', colorName: 'أزرق', colorCode: 'B1', fabricStage: 'FINISHED' },
      }],
    });
    assert.equal(badRemove.statusCode, 400, badRemove.body);

    // 4) بعد إلغاء القص (CANCELLED):
    // أ) قص جزئي أُلغي وبقيت القطعة والتوب الأصلي متاحين في المستودع: ينجح إلغاء فاتورة الشراء ويعطّل التوب والقطعة معاً
    await call('POST', `/api/inventory/rolls/cut/${cutUnpriced.cutLogId}/cancel`, { reason: 'قص بالخطأ' }, 200);
    await call('POST', `/api/purchase-invoices/${pUnpriced.inv}/void`, {}, 200);
    const deactivatedBoth = await q('SELECT id, status, length_m::float AS len FROM fabric_rolls WHERE id = ANY($1::uuid[])', [[pUnpriced.rollId, cutUnpriced.cutPiece.id]]);
    assert.equal(deactivatedBoth.length, 2);
    for (const r of deactivatedBoth) {
      assert.equal(r.status, 'INACTIVE');
      assert.equal(r.len, 0);
    }

    // ب) قص كامل التوب ثم إلغاء القص: التوب الأصلي بقي SOLD بطول 0 والقطعة عادت AVAILABLE، فيمنع الفحص الأصلي إلغاء فاتورة الشراء
    const pFullCut = await buy(40, 5);
    const fullCut = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: pFullCut.rollId, cutLengthM: 40, customerId: cust, deferPricing: true, currencyCode: 'USD',
    }, 201)).data as { cutLogId: string; cutPiece: { id: string; barcode: string } };
    await call('POST', `/api/inventory/rolls/cut/${fullCut.cutLogId}/cancel`, { reason: 'إلغاء قص كامل' }, 200);
    const voidAfterFullCancel = await raw('POST', `/api/purchase-invoices/${pFullCut.inv}/void`, {});
    assert.equal(voidAfterFullCancel.statusCode, 400, voidAfterFullCancel.body);

    // 5) القص المخزني (STOCK_CUT):
    // أ) إذا بقي التوب وكل قطعه متاحة في مستودعها: إلغاء فاتورة الشراء ينجح ويعطّلها جميعاً كما اليوم
    const pStockOk = await buy(100, 4);
    const scOk = (await call('POST', '/api/stock-cuts', { cuts: [{ rollId: pStockOk.rollId, pieces: [40] }] }, 201)).data;
    const scOkPieceId = scOk.lines.find((l: { isOriginal: boolean }) => !l.isOriginal).pieceRollId as string;
    await call('POST', `/api/purchase-invoices/${pStockOk.inv}/void`, {}, 200);
    for (const id of [pStockOk.rollId, scOkPieceId]) {
      const r = (await q('SELECT status, length_m::float AS len FROM fabric_rolls WHERE id=$1', [id]))[0];
      assert.equal(r.status, 'INACTIVE');
      assert.equal(r.len, 0);
    }

    // ب) إذا بيعت أو حُجزت أو نُقلت قطعة من القص المخزني: إلغاء فاتورة الشراء مرفوض مع ذكر باركود القطعة
    for (const kind of ['SOLD', 'RESERVED', 'TRANSFERRED'] as const) {
      const pSc = await buy(100, 4);
      const sc = (await call('POST', '/api/stock-cuts', { cuts: [{ rollId: pSc.rollId, pieces: [35] }] }, 201)).data;
      const child = sc.lines.find((l: { isOriginal: boolean }) => !l.isOriginal) as { pieceRollId: string; pieceBarcode: string };
      if (kind === 'SOLD') {
        await q("UPDATE fabric_rolls SET status='SOLD', length_m=0 WHERE id=$1", [child.pieceRollId]);
      } else if (kind === 'RESERVED') {
        await q("UPDATE fabric_rolls SET status='RESERVED' WHERE id=$1", [child.pieceRollId]);
      } else {
        await q('UPDATE fabric_rolls SET warehouse_id=$2 WHERE id=$1', [child.pieceRollId, wh2]);
        await q(
          `INSERT INTO inventory_movements(company_id,roll_id,movement_type,from_warehouse_id,to_warehouse_id,old_status,new_status,reference_type)
           VALUES ($1,$2,'TRANSFER_OUT',$3,$4,'AVAILABLE','AVAILABLE','INVENTORY_TRANSFER')`,
          [co, child.pieceRollId, wh1, wh2],
        );
      }
      const res = await raw('POST', `/api/purchase-invoices/${pSc.inv}/void`, {});
      assert.equal(res.statusCode, 400, `Expected 400 for piece ${kind}: ${res.body}`);
      assert.ok(String(res.json().message).includes(child.pieceBarcode), `Expected piece barcode ${child.pieceBarcode} for ${kind} in ${res.body}`);
    }

    // ج) قطعة قص مخزني حُجزت ثم فُكّ حجزها (released_at IS NOT NULL) وعادت AVAILABLE: لا تمنع إلغاء فاتورة الشراء، بينما الحجز النشط (released_at IS NULL) يمنعه
    {
      const pScRel = await buy(100, 4);
      const scRel = (await call('POST', '/api/stock-cuts', { cuts: [{ rollId: pScRel.rollId, pieces: [30] }] }, 201)).data;
      const piece = scRel.lines.find((l: { isOriginal: boolean }) => !l.isOriginal) as { pieceRollId: string; pieceBarcode: string };
      const resRowId = randomUUID();
      await q(
        `INSERT INTO inventory_roll_reservations(id, company_id, roll_id, reference_type, reference_id, reference_no)
         VALUES ($1, $2, $3, 'DRAFT_SALE', $4, 'DR-ACTIVE')`,
        [resRowId, co, piece.pieceRollId, randomUUID()],
      );
      const blockedWhileActive = await raw('POST', `/api/purchase-invoices/${pScRel.inv}/void`, {});
      assert.equal(blockedWhileActive.statusCode, 400, blockedWhileActive.body);
      assert.ok(String(blockedWhileActive.json().message).includes(piece.pieceBarcode));

      await q('UPDATE inventory_roll_reservations SET released_at = now() WHERE id = $1', [resRowId]);
      await call('POST', `/api/purchase-invoices/${pScRel.inv}/void`, {}, 200);
      assert.equal((await q('SELECT document_status FROM purchase_invoices WHERE id=$1', [pScRel.inv]))[0].document_status, 'VOIDED');
    }

    // 6) فاتورة لم يتحرك توبها: تُلغى كما هي اليوم
    const pPlain = await buy(50, 7);
    await call('POST', `/api/purchase-invoices/${pPlain.inv}/void`, {}, 200);
    assert.equal((await q('SELECT document_status FROM purchase_invoices WHERE id=$1', [pPlain.inv]))[0].document_status, 'VOIDED');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    setPoolOverrideForTests(null);
    await db.end();
  }
});
