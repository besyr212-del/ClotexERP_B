import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/**
 * C-051: طلبية مختلطة (20 م بسعر 10، و10 كغ بسعر 7) -> حجز بضاعة -> إرسال للمحاسبة (مسودة فاتورة بيع):
 * - سطر المتر يرتبط بسطر الطلبية ويأخذ سعر 10 (20 × 10 = 200)
 * - سطر الكيلو يرتبط بسطر الطلبية ويأخذ سعر 7 (10 × 7 = 70)، حتى عندما تكون الخامة معرّفة افتراضياً أو بكود تجاري supplier_code والتوب مُدخلاً بالوزن (entry_basis='WEIGHT')
 * - إجمالي المسودة = 270، والمتر والكيلو منفصلان، ويمكن تأكيد المسودة مباشرة لأن السعرين > 0
 * - إذا بقي توب بلا سطر طلبية مطابق (مثلاً لون غير موجود في الطلبية): لا يُخمَّن له سعر (يبقى 0)، ويُعاد تنبيه واضح يتضمن باركود التوب، ويُمنع تأكيد الفاتورة بسعر صفر.
 */
test('C-051: mixed meter + kg order transfers both meter and kg prices to reservation draft sales invoice and warns with barcode when a roll does not match', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  assert.equal(url.hostname, '127.0.0.1');
  process.env.DATABASE_URL ??= url.href;
  process.env.JWT_SECRET ??= 'local-isolated-test-jwt-secret-0123456789';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c51_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }
    for (const c of ['discount_mode', 'tax_mode']) {
      await db.query(`ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS ${c} text`);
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

    const co = randomUUID();
    const adm = randomUUID();
    const wh = randomUUID();
    const cu = randomUUID();
    const itemSame = randomUUID();
    const itemKgCommercial = randomUUID();
    const colorBlack = randomUUID();
    const colorBlue = randomUUID();

    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'C51','فرع اختبار',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$2,'W1','الرئيسي','FINISHED')", [wh, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'CU1','عميل تجريبي')", [cu, co]);
    await q("INSERT INTO fabric_colors(id,company_id,name_ar,color_code) VALUES ($1,$2,'أسود','V1'),($3,$2,'أزرق','V9')", [colorBlack, co, colorBlue]);

    // خامة أولى بكود مباشر internal_code='2601' ووحدة افتراضية 'meter' (لتثبت العطل حتى مع تطابق internal_code تماماً عند إدخال التوب بالوزن!)
    await q(
      "INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'ريب قطن','2601','meter',true)",
      [itemSame, co],
    );
    // خامة ثانية بالكيلو معرّفة من شجرة التصنيفات (كودها التجاري في supplier_code بينما internal_code تقني)
    await q(
      "INSERT INTO fabric_items(id,company_id,name,internal_code,supplier_code,unit,is_active) VALUES ($1,$2,'كاشكورسيه','KASH::2602-FIN','2602','kg',true)",
      [itemKgCommercial, co],
    );

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, {
      planCode: 'T',
      activatedAt: new Date().toISOString(),
      keySuffix: 'T',
    } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({
      sub: adm,
      companyId: co,
      username: 'adm',
      role: 'admin',
      permissions: [],
      isPlatformAdmin: false,
    });
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, expected?: number) => {
      const r = await app.inject({
        method,
        url: path,
        headers: { authorization: `Bearer ${token}` },
        payload: payload as never,
      });
      if (expected) assert.equal(r.statusCode, expected, `${path}: ${r.body}`);
      else assert.ok(r.statusCode < 300, `${path}: ${r.body}`);
      return r.json();
    };

    // 1) إنشاء طلبية مختلطة: 20 متر بسعر 10، و10 كغ بسعر 7 لنفس الخامة (أو خامة ذات unit افتراضي 'meter' مع توب وزن)
    const order = (
      await call('POST', '/api/customer-orders', {
        date: '2026-12-30',
        customerId: cu,
        currency: 'USD',
        status: 'pending_supply',
        items: [
          {
            materialName: 'ريب قطن',
            dsamNumber: '2601',
            rollNo: '2601',
            colorCode: 'V1',
            colorName: 'أسود',
            length: 20,
            metersPerRoll: 20,
            rollCount: 1,
            unitType: 'meter',
            price: 10,
          },
          {
            materialName: 'ريب قطن',
            dsamNumber: '2601',
            rollNo: '2601',
            colorCode: 'V1',
            colorName: 'أسود',
            length: 10,
            metersPerRoll: 10,
            rollCount: 1,
            unitType: 'kg',
            price: 7,
          },
        ],
      })
    ).data;

    const orderLines = await q(
      'SELECT id, line_no, unit_type, length::float8 AS qty, price::float8 AS price FROM customer_order_lines WHERE order_id=$1 ORDER BY line_no',
      [order.id],
    );
    assert.equal(orderLines.length, 2);
    const [meterOrderLine, kgOrderLine] = orderLines;
    await call('PATCH', `/api/customer-orders/${order.id}/status`, { status: 'pending_supply' });

    // توب بالمتر 20م، وتوب بالوزن 10كغ على نفس الخامة (entry_basis='WEIGHT')
    const rollMeter = (
      await q(
        `INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis)
         VALUES ($1,'BC-M-20',$2,$3,$4,20,4.5,3,'USD','AVAILABLE','LENGTH') RETURNING id`,
        [co, itemSame, colorBlack, wh],
      )
    )[0].id as string;
    const rollKg = (
      await q(
        `INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis)
         VALUES ($1,'BC-KG-10',$2,$3,$4,10,10,2,'USD','AVAILABLE','WEIGHT') RETURNING id`,
        [co, itemSame, colorBlack, wh],
      )
    )[0].id as string;

    // 2) إنشاء حجز بضاعة مرتبط بالطلبية بالتوبين ثم إرساله للمحاسبة لإنشاء مسودة الفاتورة
    const resCreated = (
      await call('POST', '/api/stock-reservations', {
        customerId: cu,
        customerOrderId: order.id,
        warehouseId: wh,
        rollIds: [rollMeter, rollKg],
        confirm: true,
      })
    ).data;

    const sent = (await call('POST', `/api/stock-reservations/send/${resCreated.id}`, {})).data;
    assert.ok(sent.invoiceId, 'draft sales invoice created');
    assert.equal(sent.warning ?? null, null, 'no unlinked roll warning when both rolls matched');

    const draftDetail = (await call('GET', `/api/sales-invoices/${sent.invoiceId}`)).data;
    const draftLines = draftDetail.lines as Array<Record<string, unknown>>;
    assert.equal(draftLines.length, 2);

    const lineM = draftLines.find((l) => l.fabric_roll_id === rollMeter)!;
    const lineK = draftLines.find((l) => l.fabric_roll_id === rollKg)!;

    assert.equal(lineM.unit, 'meter');
    assert.equal(Number(lineM.quantity), 20);
    assert.equal(Number(lineM.unit_price), 10, 'meter line price must transfer (10)');
    assert.equal(Number(lineM.line_total), 200);
    assert.equal(lineM.customer_order_line_id, meterOrderLine.id, 'meter line must link to meter order line');

    assert.equal(lineK.unit, 'kg');
    assert.equal(Number(lineK.quantity), 10);
    assert.equal(Number(lineK.unit_price), 7, 'kg line price must transfer (7)');
    assert.equal(Number(lineK.line_total), 70);
    assert.equal(lineK.customer_order_line_id, kgOrderLine.id, 'kg line must link to kg order line');

    assert.equal(Number(draftDetail.header.subtotal), 270);
    assert.equal(Number(draftDetail.header.total_amount), 270, '20*10 + 10*7 = 270');

    // المسودة قابلة للتأكيد لأن السعرين انتقلا (> 0)
    await call('POST', `/api/sales-invoices/${sent.invoiceId}/confirm`, {});

    // 3) حالة عدم التطابق: توب بلون مختلف (أزرق V9 غير موجود في الطلبية) -> لا يُخمَّن له سعر، ويظهر تنبيه بباركود التوب، ويُمنع التأكيد بسعر 0
    const rollUnmatched = (
      await q(
        `INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis)
         VALUES ($1,'BC-UNMATCHED-99',$2,$3,$4,8,8,2,'USD','AVAILABLE','WEIGHT') RETURNING id`,
        [co, itemKgCommercial, colorBlue, wh],
      )
    )[0].id as string;

    const resUnmatched = (
      await call('POST', '/api/stock-reservations', {
        customerId: cu,
        customerOrderId: order.id,
        warehouseId: wh,
        rollIds: [rollUnmatched],
        confirm: true,
        allowOverOrder: true,
      })
    ).data;

    const sentUnmatched = (await call('POST', `/api/stock-reservations/send/${resUnmatched.id}`, {})).data;
    assert.ok(sentUnmatched.invoiceId);
    assert.deepEqual(sentUnmatched.unlinkedRollBarcodes, ['BC-UNMATCHED-99']);
    assert.ok(
      typeof sentUnmatched.warning === 'string' && sentUnmatched.warning.includes('BC-UNMATCHED-99'),
      `expected warning containing barcode BC-UNMATCHED-99, got: ${String(sentUnmatched.warning)}`,
    );

    const unmatchedDraft = (await call('GET', `/api/sales-invoices/${sentUnmatched.invoiceId}`)).data;
    assert.equal(Number(unmatchedDraft.lines[0].unit_price), 0, 'must never guess a price for unmatched roll');
    assert.equal(unmatchedDraft.lines[0].customer_order_line_id, null);

    // منع تأكيد الفاتورة بسعر صفر يبقى كما هو
    await call('POST', `/api/sales-invoices/${sentUnmatched.invoiceId}/confirm`, {}, 400);

    // 4) خامة بالكيلو معرّفة بكود تجاري supplier_code='2602' بينما internal_code='KASH::2602-FIN': التطابق المؤكد ينقل السعر
    const orderComm = (
      await call('POST', '/api/customer-orders', {
        date: '2026-12-30',
        customerId: cu,
        currency: 'USD',
        items: [
          {
            materialName: 'كاشكورسيه',
            dsamNumber: '2602',
            rollNo: '2602',
            colorCode: 'V1',
            colorName: 'أسود',
            length: 12,
            metersPerRoll: 12,
            rollCount: 1,
            unitType: 'kg',
            price: 9.5,
          },
        ],
      })
    ).data;
    await call('PATCH', `/api/customer-orders/${orderComm.id}/status`, { status: 'pending_supply' });
    const rollCommKg = (
      await q(
        `INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis)
         VALUES ($1,'BC-COMM-KG-12',$2,$3,$4,12,12,3,'USD','AVAILABLE','WEIGHT') RETURNING id`,
        [co, itemKgCommercial, colorBlack, wh],
      )
    )[0].id as string;
    const resComm = (
      await call('POST', '/api/stock-reservations', {
        customerId: cu,
        customerOrderId: orderComm.id,
        warehouseId: wh,
        rollIds: [rollCommKg],
        confirm: true,
      })
    ).data;
    const sentComm = (await call('POST', `/api/stock-reservations/send/${resComm.id}`, {})).data;
    assert.equal(sentComm.warning, null);
    const commDraft = (await call('GET', `/api/sales-invoices/${sentComm.invoiceId}`)).data;
    assert.equal(Number(commDraft.lines[0].unit_price), 9.5);
    assert.equal(Number(commDraft.header.total_amount), 114);

    // 5) توب كيلو فُكّ ربطه يدوياً (ROLL_LINE_ASSIGNED بقيمة after=null) ثم أُرسل للمحاسبة: يبقى بلا سطر وبسعر 0 مع تنبيه
    const rollManualUnlink = (
      await q(
        `INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis)
         VALUES ($1,'BC-MANUAL-UNLINK-KG',$2,$3,$4,5,5,3,'USD','AVAILABLE','WEIGHT') RETURNING id`,
        [co, itemKgCommercial, colorBlack, wh],
      )
    )[0].id as string;
    const resManualUnlink = (
      await call('POST', '/api/stock-reservations', {
        customerId: cu,
        customerOrderId: orderComm.id,
        warehouseId: wh,
        rollIds: [rollManualUnlink],
        confirm: true,
        allowOverOrder: true,
      })
    ).data;
    await call('PATCH', `/api/stock-reservations/order-link/${resManualUnlink.id}/roll`, {
      rollId: rollManualUnlink,
      orderLineId: null,
    });
    const sentManualUnlink = (await call('POST', `/api/stock-reservations/send/${resManualUnlink.id}`, {})).data;
    assert.deepEqual(sentManualUnlink.unlinkedRollBarcodes, ['BC-MANUAL-UNLINK-KG']);
    assert.ok(
      typeof sentManualUnlink.warning === 'string' && sentManualUnlink.warning.includes('BC-MANUAL-UNLINK-KG'),
      `expected warning containing BC-MANUAL-UNLINK-KG, got: ${String(sentManualUnlink.warning)}`,
    );
    const [manualUnlinkRow] = await q(
      'SELECT order_line_id FROM stock_reservation_rolls WHERE company_id=$1 AND reservation_id=$2 AND roll_id=$3 AND removed_at IS NULL',
      [co, resManualUnlink.id, rollManualUnlink],
    );
    assert.equal(manualUnlinkRow.order_line_id, null, 'Manually unlinked roll must stay unlinked on sendToAccounting');
    const manualUnlinkDraft = (await call('GET', `/api/sales-invoices/${sentManualUnlink.invoiceId}`)).data;
    assert.equal(manualUnlinkDraft.lines[0].customer_order_line_id, null);
    assert.equal(Number(manualUnlinkDraft.lines[0].unit_price), 0, 'Manually unlinked roll must keep price 0');

    // 6) توب كيلو لم يُربط سابقاً بسبب الخلل القديم (order_line_id=NULL بلا إجراء فك يدوي): يُربط عند الإرسال ويأخذ سعره ويُسجَّل overOrder في SENT_TO_ACCOUNTING
    const rollLegacyUnlinked = (
      await q(
        `INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis)
         VALUES ($1,'BC-LEGACY-BUG-KG',$2,$3,$4,6,6,3,'USD','AVAILABLE','WEIGHT') RETURNING id`,
        [co, itemKgCommercial, colorBlack, wh],
      )
    )[0].id as string;
    const resLegacyBug = (
      await call('POST', '/api/stock-reservations', {
        customerId: cu,
        customerOrderId: orderComm.id,
        warehouseId: wh,
        rollIds: [rollLegacyUnlinked],
        confirm: true,
        allowOverOrder: true,
      })
    ).data;
    // محاكاة حجز أُنشئ قبل تصليح C-051 حيث بقي order_line_id فارغاً دون فك يدوي
    await q(
      'UPDATE stock_reservation_rolls SET order_line_id=NULL WHERE company_id=$1 AND reservation_id=$2 AND roll_id=$3',
      [co, resLegacyBug.id, rollLegacyUnlinked],
    );
    const sentLegacyBug = (await call('POST', `/api/stock-reservations/send/${resLegacyBug.id}`, {})).data;
    assert.equal(sentLegacyBug.warning, null, 'Legacy unlinked roll must auto-link without warning');
    assert.deepEqual(sentLegacyBug.unlinkedRollBarcodes, []);
    const legacyDraft = (await call('GET', `/api/sales-invoices/${sentLegacyBug.invoiceId}`)).data;
    assert.equal(Number(legacyDraft.lines[0].unit_price), 9.5, 'Legacy unlinked roll must receive order price 9.5');
    assert.ok(legacyDraft.lines[0].customer_order_line_id, 'Legacy unlinked roll must link to order line');
    const [sentEv] = await q(
      `SELECT details FROM stock_reservation_events
        WHERE company_id=$1 AND reservation_id=$2 AND event_type='SENT_TO_ACCOUNTING'
        ORDER BY created_at DESC LIMIT 1`,
      [co, resLegacyBug.id],
    );
    assert.equal(sentEv.details.overOrder, true, 'SENT_TO_ACCOUNTING must record overOrder when sendToAccounting links rolls');

    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
