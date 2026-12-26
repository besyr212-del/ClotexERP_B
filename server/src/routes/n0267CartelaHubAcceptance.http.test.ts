import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test(
  'N-0267 Cartela Hub Turkey Acceptance: short-name elimination, scan 0014 & RED, balance deltas (reserve/cut/sale/return), KC custody isolation (diff=0.0000), and unambiguous GSM/cm match',
  {
    skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
  },
  async () => {
    const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
    assert.equal(url.port, '55483');
    const db = new pg.Client({ connectionString: url.href });
    await db.connect();
    const { setPoolOverrideForTests } = await import('../db/pool.js');

    try {
      await db.query('BEGIN');
      const schema = 'n0267_' + randomUUID().replaceAll('-', '');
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

      // فرع تركيا التجريبي (USD) + فرع مصر للتحقق من عزل الفروع في مطابقة GSM/cm
      const trCompanyId = randomUUID();
      const egCompanyId = randomUUID();
      const trAdminId = randomUUID();
      const egAdminId = randomUUID();
      const whId = randomUUID();
      const itemId = randomUUID();
      const redColorId = randomUUID();
      const blkColorId = randomUUID();
      const customerId = randomUUID();

      await q(
        `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active) VALUES
         ($1, 'TR-QA', 'تركيا', 'USD', 'USD', true),
         ($2, 'EG-QA', 'مصر', 'EGP', 'EGP', true)`,
        [trCompanyId, egCompanyId],
      );
      await q(
        `INSERT INTO users (id, company_id, username, password_hash, role, is_active) VALUES
         ($1, $3, 'tr_adm', 'x', 'admin', true),
         ($2, $4, 'eg_adm', 'x', 'admin', true)`,
        [trAdminId, egAdminId, trCompanyId, egCompanyId],
      );
      await q(
        `INSERT INTO warehouses (id, company_id, code, name, is_active, fabric_stage)
         VALUES ($1, $2, 'W-TR', 'مستودع الجاهز تركيا', true, 'FINISHED')`,
        [whId, trCompanyId],
      );
      await q(
        `INSERT INTO fabric_items (id, company_id, name, internal_code, fabric_stage, unit, is_active)
         VALUES ($1, $2, 'COTTON SLUB', 'D-0014', 'FINISHED', 'meter', true)`,
        [itemId, trCompanyId],
      );
      await q(
        `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active) VALUES
         ($1, $3, 'أحمر', 'RED', true),
         ($2, $3, 'أسود', 'BLK', true)`,
        [redColorId, blkColorId, trCompanyId],
      );
      const addCat = async (parentId: string | null, code: string, name: string) =>
        (
          await q(
            `INSERT INTO fabric_categories (company_id, parent_id, code, name, fabric_stage)
             VALUES ($1, $2, $3, $4, 'FINISHED') RETURNING id`,
            [trCompanyId, parentId, code, name],
          )
        )[0].id as string;
      const l1Id = await addCat(null, '', 'COTTON SLUB');
      const l2Id = await addCat(l1Id, 'D-0014', '');
      const l3Red = await addCat(l2Id, '', 'أحمر');
      await addCat(l3Red, 'RED', '');
      const l3Blk = await addCat(l2Id, '', 'أسود');
      await addCat(l3Blk, 'BLK', '');
      await q(
        `INSERT INTO customers (id, company_id, code, name, is_active)
         VALUES ($1, $2, 'CU-TR1', 'عميل تركيا DOT-QA', true)`,
        [customerId, trCompanyId],
      );

      const { setCompanyActivationStatus } = await import('../services/activationService.js');
      await setCompanyActivationStatus(fakeClient as never, trCompanyId, {
        planCode: 'T',
        activatedAt: new Date().toISOString(),
        keySuffix: 'T',
      } as never);
      await setCompanyActivationStatus(fakeClient as never, egCompanyId, {
        planCode: 'T',
        activatedAt: new Date().toISOString(),
        keySuffix: 'E',
      } as never);

      const { ensureCompanyGlCoa } = await import('../services/glCoaService.js');
      await ensureCompanyGlCoa(fakeClient as never, trCompanyId);

      const { signAuthToken } = await import('../middleware/auth.js');
      const trToken = signAuthToken({
        sub: trAdminId,
        companyId: trCompanyId,
        username: 'tr_adm',
        role: 'admin',
        permissions: [],
      });
      const egToken = signAuthToken({
        sub: egAdminId,
        companyId: egCompanyId,
        username: 'eg_adm',
        role: 'admin',
        permissions: [],
      });
      const trAuth = { authorization: `Bearer ${trToken}` };
      const egAuth = { authorization: `Bearer ${egToken}` };

      const { buildApp } = await import('../app.js');
      const app = await buildApp();

      const assertTrialBalanceZero = async (stage: string) => {
        const tb = await q(
          `SELECT COALESCE(SUM(jl.debit), 0)::numeric - COALESCE(SUM(jl.credit), 0)::numeric AS diff
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id
            WHERE je.company_id = $1 AND je.status = 'POSTED'`,
          [trCompanyId],
        );
        const diff = Math.abs(Number(tb[0]?.diff ?? 0));
        assert.equal(diff < 0.0001, true, `GL diff must be 0.0000 at [${stage}], got ${tb[0]?.diff}`);
      };

      // =========================================================================
      // 1) إنشاء كارتيلة مرتبطة (#0014) وكارتيلة خارجية مستقلة بدون الاسم المختصر (title = '')
      // =========================================================================
      const create0014Res = await app.inject({
        method: 'POST',
        url: '/api/cartela/generate',
        headers: trAuth,
        payload: {
          title: '',
          artCode: 'COTTON SLUB',
          designNo: 'D-0014',
          widthValue: '150',
          widthUnit: 'cm',
          weightValue: '185',
          weightUnit: 'gr/m²',
          compositionLines: [{ percent: 100, fiberName: 'COTTON' }],
          careSymbols: ['wash_30', 'iron_low'],
          serialNo: '0014',
          showLogo: true,
          fontSizePt: 6.8,
          fabricItemId: itemId,
        },
      });
      assert.equal(create0014Res.statusCode, 201, create0014Res.body);
      const cartela0014 = create0014Res.json().data;
      assert.equal(cartela0014.serial_no, '0014');
      assert.equal(cartela0014.title, '');
      assert.equal(cartela0014.art_code, 'COTTON SLUB');
      assert.equal(cartela0014.design_no, 'D-0014');

      const createExtRes = await app.inject({
        method: 'POST',
        url: '/api/cartela/generate',
        headers: trAuth,
        payload: {
          title: '',
          artCode: 'LINEN EXT',
          designNo: 'EXT-900',
          widthValue: '145',
          widthUnit: 'cm',
          weightValue: '210',
          weightUnit: 'gr/m²',
          compositionLines: [{ percent: 100, fiberName: 'LINEN' }],
          careSymbols: [],
          serialNo: '',
          externalKind: 'STANDALONE',
        },
      });
      assert.equal(createExtRes.statusCode, 201, createExtRes.body);
      const cartelaExt = createExtRes.json().data;
      assert.equal(cartelaExt.title, '');
      assert.equal(cartelaExt.external_kind, 'STANDALONE');

      // سجل تاريخي يحمل title قديم: التعديل بـ title='' يحافظ بصمت على title التاريخي ويبقيه قابلاً للبحث
      const histId = randomUUID();
      await q(
        `INSERT INTO cartela_labels (id, company_id, title, art_code, design_no, serial_no, width_value, weight_value, external_kind)
         VALUES ($1, $2, 'اسم مختصر تاريخي قديم', 'HIST FABRIC', 'H-77', '0077', '160', '200', 'STANDALONE')`,
        [histId, trCompanyId],
      );
      const editHistRes = await app.inject({
        method: 'PUT',
        url: `/api/cartela/${histId}`,
        headers: trAuth,
        payload: {
          title: '',
          artCode: 'HIST FABRIC',
          designNo: 'H-77',
          widthValue: '162',
          widthUnit: 'cm',
          weightValue: '205',
          weightUnit: 'gr/m²',
          compositionLines: [],
          careSymbols: [],
          serialNo: '0077',
        },
      });
      assert.equal(editHistRes.statusCode, 200, editHistRes.body);
      assert.equal(editHistRes.json().data.title, 'اسم مختصر تاريخي قديم');

      const searchHist = await app.inject({
        method: 'GET',
        url: `/api/cartela?search=${encodeURIComponent('مختصر تاريخي')}`,
        headers: trAuth,
      });
      assert.equal(searchHist.statusCode, 200);
      assert.equal(searchHist.json().data.some((r: { id: string }) => r.id === histId), true);

      // =========================================================================
      // 2) إضافة / قراءة لونين (RED متوفر + BLK نافد 0) وفحص مسح 0014 و 0014-RED و RED
      // =========================================================================
      let existingColors = (
        await app.inject({ method: 'GET', url: `/api/cartela/${cartela0014.id}/colors`, headers: trAuth })
      ).json().data as Array<{ id: string; color_code: string; barcode_code: string }>;

      if (!existingColors.some((c) => c.color_code === 'RED')) {
        const addRedRes = await app.inject({
          method: 'POST',
          url: `/api/cartela/${cartela0014.id}/colors`,
          headers: trAuth,
          payload: { colorCode: 'RED', nameAr: 'أحمر' },
        });
        assert.equal(addRedRes.statusCode, 201, addRedRes.body);
      }
      if (!existingColors.some((c) => c.color_code === 'BLK')) {
        const addBlkRes = await app.inject({
          method: 'POST',
          url: `/api/cartela/${cartela0014.id}/colors`,
          headers: trAuth,
          payload: { colorCode: 'BLK', nameAr: 'أسود' },
        });
        assert.equal(addBlkRes.statusCode, 201, addBlkRes.body);
      }
      existingColors = (
        await app.inject({ method: 'GET', url: `/api/cartela/${cartela0014.id}/colors`, headers: trAuth })
      ).json().data;
      const redSwatch = existingColors.find((c) => c.color_code === 'RED')!;
      assert.ok(redSwatch);

      const scan0014 = await app.inject({
        method: 'GET',
        url: '/api/cartela/lookup?scan=0014',
        headers: trAuth,
      });
      assert.equal(scan0014.statusCode, 200, scan0014.body);
      assert.equal(scan0014.json().data.id, cartela0014.id);

      const scanRedBarcode = await app.inject({
        method: 'GET',
        url: `/api/cartela/lookup?scan=${encodeURIComponent(redSwatch.barcode_code)}`,
        headers: trAuth,
      });
      assert.equal(scanRedBarcode.statusCode, 200, scanRedBarcode.body);
      assert.equal(scanRedBarcode.json().data.match_type, 'color');
      assert.equal(scanRedBarcode.json().data.color.color_code, 'RED');

      const scanRedCode = await app.inject({
        method: 'GET',
        url: '/api/cartela/lookup?colorCode=RED',
        headers: trAuth,
      });
      assert.equal(scanRedCode.statusCode, 200, scanRedCode.body);
      assert.equal(scanRedCode.json().data.color.color_code, 'RED');

      // كارتيلة خارجية غير مرتبطة -> linked: false, summary: null
      const extInq = await app.inject({
        method: 'GET',
        url: `/api/cartela/${cartelaExt.id}/quick-inquiry`,
        headers: trAuth,
      });
      assert.equal(extInq.statusCode, 200, extInq.body);
      assert.equal(extInq.json().data.linked, false);
      assert.equal(extInq.json().data.summary, null);

      // =========================================================================
      // 3) فروقات الرصيد المتوقعة: إدخال توب متري (100م) + توب وزني (25 كغ) -> حجز -> قص -> بيع -> مرتجع -> عهدة KC
      // =========================================================================
      const rollLenId = randomUUID();
      const rollKgId = randomUUID();
      await q(
        `INSERT INTO fabric_rolls (id, company_id, warehouse_id, item_id, color_id, barcode, lot_no, length_m, actual_weight_kg, unit_cost, currency_code, status, entry_basis) VALUES
         ($1, $3, $4, $5, $6, 'R0014-LEN100', 'LOT-A1', 100, 27.75, 4.00, 'USD', 'AVAILABLE', 'LENGTH'),
         ($2, $3, $4, $5, $6, 'R0014-KG25',   'LOT-K1',  25, 25.00, 6.00, 'USD', 'AVAILABLE', 'WEIGHT')`,
        [rollLenId, rollKgId, trCompanyId, whId, itemId, redColorId],
      );

      // (أ) الرصيد الابتدائي: 100م + 25 كغ مفصولان تماماً، ولون BLK ظاهر كنافد (0)
      const inq0 = (
        await app.inject({ method: 'GET', url: `/api/cartela/${cartela0014.id}/quick-inquiry`, headers: trAuth })
      ).json().data;
      assert.equal(inq0.linked, true);
      assert.equal(inq0.summary.availableRolls, 2);
      assert.equal(inq0.summary.availableMeters, 100);
      assert.equal(inq0.summary.availableKg, 25);
      assert.equal(inq0.summary.reservedRolls, 0);
      const redRow0 = inq0.colors.find((c: { colorCode: string }) => c.colorCode === 'RED');
      const blkRow0 = inq0.colors.find((c: { colorCode: string }) => c.colorCode === 'BLK');
      assert.equal(redRow0.warehousesLots.length, 2);
      assert.equal(blkRow0.exhausted, true);
      assert.equal(blkRow0.availableRolls, 0);

      // (ب) بعد الحجز الفعّال على التوب المتري (100م محجوزة): المتاح ينخفض إلى 0م (ويبقى 25 كغ متاحاً!) والمحجوز يرتفع إلى 100م
      const { reserveRoll, releaseRollReservation } = await import('../services/rollReservationService.js');
      const ownerOrderId = randomUUID();
      await reserveRoll(fakeClient as never, trCompanyId, trAdminId, rollLenId, {
        type: 'STOCK_RESERVATION',
        id: ownerOrderId,
        number: 'RSV-N0267-01',
      });
      const inqReserved = (
        await app.inject({ method: 'GET', url: `/api/cartela/${cartela0014.id}/quick-inquiry`, headers: trAuth })
      ).json().data;
      assert.equal(inqReserved.summary.availableMeters, 0);
      assert.equal(inqReserved.summary.reservedMeters, 100);
      assert.equal(inqReserved.summary.availableKg, 25);
      assert.equal(inqReserved.summary.availableRolls, 1);
      assert.equal(inqReserved.summary.reservedRolls, 1);

      await releaseRollReservation(fakeClient as never, trCompanyId, trAdminId, rollLenId, {
        type: 'STOCK_RESERVATION',
        id: ownerOrderId,
        number: 'RSV-N0267-01',
      });

      // (ج) قص 20م من التوب 100م (يبقى 80م + قطعة مقصوصة 20م، الإجمالي المتاح ما زال 100م قبل البيع)
      const { createStockCut } = await import('../services/stockCutService.js');
      const cutRes = await createStockCut(fakeClient as never, trCompanyId, trAdminId, {
        movementDate: '2026-12-26',
        reason: 'قص طلبية DOT-QA',
        cuts: [{ rollId: rollLenId, pieces: [80] }], // 80م تبقى في الأصل و20م في القطعة الفرعية
      });
      const childCutLine = cutRes.lines.find((l) => !l.isOriginal);
      assert.ok(childCutLine);
      const cutPiece20Id = childCutLine.pieceRollId;

      // (د) بيع مؤكد للقطعة المقصوصة (20م × 10 USD = 200 USD) -> المتاح ينخفض من 100م إلى 80م، و diff = 0.0000
      const { createSalesInvoice, confirmSalesInvoice } = await import('../services/salesInvoiceService.js');
      const saleInv = await createSalesInvoice(fakeClient as never, trCompanyId, trAdminId, {
        invoiceNo: 'FB-N0267-01',
        invoiceDate: '2026-12-26',
        customerId,
        warehouseId: whId,
        currencyCode: 'USD',
        subtotal: 200,
        discountTotal: 0,
        taxTotal: 0,
        totalAmount: 200,
        paidAmount: 0,
        remainingAmount: 200,
        paymentStatus: 'unpaid',
        lines: [
          {
            description: 'COTTON SLUB RED 20m',
            quantity: 20,
            unit: 'meter',
            commodityType: 'FABRIC',
            unitPrice: 10,
            lineTotal: 200,
            fabricRollId: cutPiece20Id,
            fabricItemId: itemId,
          },
        ],
      });
      await confirmSalesInvoice(fakeClient as never, trCompanyId, trAdminId, saleInv.id);
      await assertTrialBalanceZero('after_confirmed_sale');

      const inqAfterSale = (
        await app.inject({ method: 'GET', url: `/api/cartela/${cartela0014.id}/quick-inquiry`, headers: trAuth })
      ).json().data;
      assert.equal(inqAfterSale.summary.availableMeters, 80);
      assert.equal(inqAfterSale.summary.availableKg, 25);

      // (هـ) مرتجع مبيعات مؤكد لـ 5م من القطعة المباعة -> المتاح يرتفع من 80م إلى 85م، و diff = 0.0000
      const saleLines = await q('SELECT id FROM sales_invoice_lines WHERE invoice_id = $1', [saleInv.id]);
      const rtnId = randomUUID();
      await q(
        `INSERT INTO return_invoices (id, company_id, return_no, return_type, customer_id, original_sales_invoice_id,
           return_date, currency_code, exchange_rate_to_usd, subtotal, discount_total, tax_total, total_amount, total_amount_usd, status, created_by_user_id)
         VALUES ($1, $2, 'RTN-N0267-01', 'SALES_RETURN', $3, $4, '2026-12-26', 'USD', 1, 50, 0, 0, 50, 50, 'DRAFT', $5)`,
        [rtnId, trCompanyId, customerId, saleInv.id, trAdminId],
      );
      await q(
        `INSERT INTO return_invoice_lines (company_id, return_invoice_id, original_sales_invoice_line_id, fabric_roll_id, fabric_item_id,
           description, quantity, unit, unit_price, line_total)
         VALUES ($1, $2, $3, $4, $5, 'Return 5m', 5, 'meter', 10, 50)`,
        [trCompanyId, rtnId, saleLines[0].id, cutPiece20Id, itemId],
      );
      const confRtn = await app.inject({
        method: 'PATCH',
        url: `/api/returns/${rtnId}/confirm`,
        headers: trAuth,
        payload: {},
      });
      assert.equal(confRtn.statusCode, 200, confRtn.body);
      await assertTrialBalanceZero('after_confirmed_sales_return');

      const inqAfterReturn = (
        await app.inject({ method: 'GET', url: `/api/cartela/${cartela0014.id}/quick-inquiry`, headers: trAuth })
      ).json().data;
      assert.equal(inqAfterReturn.summary.availableMeters, 85);
      assert.equal(inqAfterReturn.summary.availableKg, 25);

      // =========================================================================
      // 4) عهدة النسخ المادية (KC): التسليم والإرجاع يغيّران عهدة الكارتيلة فقط دون أي أثر على مخزون الأتواب أو الأستاذ العام
      // =========================================================================
      const glEntriesBeforeKc = Number(
        (await q('SELECT count(*)::int AS cnt FROM journal_entries WHERE company_id = $1', [trCompanyId]))[0].cnt,
      );

      await app.inject({
        method: 'PUT',
        url: '/api/cartela-custody/stock',
        headers: trAuth,
        payload: { cartelaId: cartela0014.id, colorId: null, quantity: 5 },
      });
      const genKc = await app.inject({
        method: 'POST',
        url: '/api/cartela-custody/copies/generate',
        headers: trAuth,
        payload: { cartelaId: cartela0014.id, count: 2 },
      });
      assert.equal(genKc.statusCode, 201, genKc.body);
      const [kc1] = genKc.json().data.barcodes as string[];
      assert.match(kc1, /^KC\d+$/);

      const deliverKc = await app.inject({
        method: 'POST',
        url: '/api/cartela-custody/vouchers',
        headers: trAuth,
        payload: {
          customerId,
          deliveryDate: '2026-12-26',
          lines: [{ barcode: kc1, dueDate: null }],
        },
      });
      assert.equal(deliverKc.statusCode, 201, deliverKc.body);

      const inqDuringKc = (
        await app.inject({ method: 'GET', url: `/api/cartela/${cartela0014.id}/quick-inquiry`, headers: trAuth })
      ).json().data;
      // مخزون القماش بقي 85م و25 كغ دون نقصان مليمتر واحد!
      assert.equal(inqDuringKc.summary.availableMeters, 85);
      assert.equal(inqDuringKc.summary.availableKg, 25);
      assert.equal(inqDuringKc.custody.available, 4);
      assert.equal(inqDuringKc.custody.held, 1);

      const perfDuringKc = (
        await app.inject({ method: 'GET', url: '/api/cartela/performance', headers: trAuth })
      ).json().data;
      assert.equal(perfDuringKc.custodyKpis.heldCopies, 1);
      assert.equal(perfDuringKc.custodyKpis.noDueCopies, 1);
      assert.equal(perfDuringKc.indicatorSourceAr.length > 20, true);

      const retKc = await app.inject({
        method: 'POST',
        url: '/api/cartela-custody/returns',
        headers: trAuth,
        payload: { customerId, barcodes: [kc1], returnedOn: '2026-12-26' },
      });
      assert.equal(retKc.statusCode, 200, retKc.body);

      const inqAfterKcReturn = (
        await app.inject({ method: 'GET', url: `/api/cartela/${cartela0014.id}/quick-inquiry`, headers: trAuth })
      ).json().data;
      assert.equal(inqAfterKcReturn.summary.availableMeters, 85);
      assert.equal(inqAfterKcReturn.summary.availableKg, 25);
      assert.equal(inqAfterKcReturn.custody.available, 5);
      assert.equal(inqAfterKcReturn.custody.held, 0);

      const glEntriesAfterKc = Number(
        (await q('SELECT count(*)::int AS cnt FROM journal_entries WHERE company_id = $1', [trCompanyId]))[0].cnt,
      );
      assert.equal(glEntriesAfterKc, glEntriesBeforeKc, 'KC custody must never generate GL journal entries');
      await assertTrialBalanceZero('after_kc_delivery_and_return');

      // =========================================================================
      // 5) مطابقة GSM والعرض (cm): UNIQUE في نفس الفرع، NONE في فرع آخر، و MULTIPLE عند اختلاف المواصفات
      // =========================================================================
      const trMatch = await app.inject({
        method: 'GET',
        url: '/api/fabric/items/cartela-specs-match?artCode=COTTON%20SLUB&designNo=D-0014',
        headers: trAuth,
      });
      assert.equal(trMatch.statusCode, 200, trMatch.body);
      assert.equal(trMatch.json().data.status, 'UNIQUE');
      assert.equal(trMatch.json().data.match.widthCm, 150);
      assert.equal(trMatch.json().data.match.gsm, 185);

      const egMatch = await app.inject({
        method: 'GET',
        url: '/api/fabric/items/cartela-specs-match?artCode=COTTON%20SLUB&designNo=D-0014',
        headers: egAuth,
      });
      assert.equal(egMatch.statusCode, 200, egMatch.body);
      assert.equal(egMatch.json().data.status, 'NONE', 'Egypt branch must never see Turkey cartela specs');

      // محاكاة سجلين تاريخيين بنفس (ART, DESIGN) ومواصفات مختلفة (عبر استعلام الخدمة على جدول تاريخي متعدد)
      await q(
        `INSERT INTO cartela_labels (id, company_id, title, art_code, design_no, serial_no, width_value, weight_value, lifecycle, external_kind)
         VALUES ($1, $2, '', 'MULTI SPEC', 'M-10', '0901', '150', '170', 'active', 'STANDALONE')`,
        [randomUUID(), trCompanyId],
      );
      // تجاوز مؤقت لفهرس عدم التكرار الجديد لمحاكاة بيانات تاريخية مستوردة بمواصفتين مختلفتين
      const { getCartelaSpecsMatch } = await import('../services/cartelaHubService.js');
      const fakeMultiDb = {
        query: async () => ({
          rows: [
            { id: 'c1', serial_no: '0901', art_code: 'MULTI SPEC', design_no: 'M-10', width_value: '150', width_unit: 'cm', weight_value: '170', fabric_item_id: null },
            { id: 'c2', serial_no: '0902', art_code: 'MULTI SPEC', design_no: 'M-10', width_value: '165', width_unit: 'cm', weight_value: '220', fabric_item_id: null },
          ],
        }),
      };
      const multiRes = await getCartelaSpecsMatch(fakeMultiDb as never, trCompanyId, {
        artCode: 'MULTI SPEC',
        designNo: 'M-10',
      });
      assert.equal(multiRes.status, 'MULTIPLE');
      assert.equal(multiRes.match, null, 'MULTIPLE differing specs must NOT auto-fill');
      assert.equal(multiRes.candidates.length, 2);

      await app.close();
      setPoolOverrideForTests(null);
    } finally {
      setPoolOverrideForTests(null);
      await db.query('ROLLBACK').catch(() => undefined);
      await db.end();
    }
  },
);
