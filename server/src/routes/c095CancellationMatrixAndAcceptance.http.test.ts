import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('Batch 15: مصفوفة حالات الإلغاء الـ 12 ومطابقة الصناديق والأطراف وميزان المراجعة والميزانية العمومية في سوريا وتركيا ومصر', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const schema = 'c095_' + randomUUID().replaceAll('-', '');

  const setupClient = new pg.Client({ connectionString: url.href });
  await setupClient.connect();
  try {
    await setupClient.query(`CREATE SCHEMA ${schema}`);
    await setupClient.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await setupClient.query(await readFile(new URL(file, dir), 'utf8'));
    }
  } finally {
    await setupClient.end();
  }

  const pool = new pg.Pool({
    connectionString: url.href,
    max: 4,
    options: `-c search_path=${schema},public`,
  });
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  setPoolOverrideForTests(pool as never);

  try {
    const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    const makeBranch = async (code: string, name: string, defaultCurrency: 'USD' | 'EGP') => {
      const co = randomUUID();
      const adm = randomUUID();
      const wh = randomUUID();
      const rootCat = randomUUID();
      const subCat = randomUUID();
      const item = randomUUID();
      await q(
        'INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,$2,$3,true,$4)',
        [co, code, name, defaultCurrency],
      );
      await q(
        "INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,$3,'x','admin',true)",
        [adm, co, `adm_${code}`],
      );
      await q(
        "INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$2,'WH1','مستودع رئيسي','FINISHED')",
        [wh, co],
      );
      await q(
        "INSERT INTO fabric_categories(id,company_id,name,code,fabric_stage,is_active) VALUES ($1,$2,'قطن','ROOT','FINISHED',true)",
        [rootCat, co],
      );
      await q(
        "INSERT INTO fabric_categories(id,company_id,parent_id,name,code,fabric_stage,is_active) VALUES ($1,$2,$3,'قطن','CT-01','FINISHED',true)",
        [subCat, co, rootCat],
      );
      await q(
        "INSERT INTO fabric_items(id,company_id,name,internal_code,category_id,unit,fabric_stage,is_active) VALUES ($1,$2,'قطن','CT-01',$3,'meter','FINISHED',true)",
        [item, co, subCat],
      );
      await setCompanyActivationStatus(pool as never, co, {
        planCode: 'FULL',
        activatedAt: new Date().toISOString(),
        keySuffix: `B15_${code}`,
      } as never);
      const token = signAuthToken({
        sub: adm,
        companyId: co,
        username: `adm_${code}`,
        role: 'admin',
        permissions: [],
        isPlatformAdmin: false,
      });
      const raw = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: unknown) =>
        app.inject({
          method,
          url: path,
          headers: { authorization: `Bearer ${token}` },
          ...(payload !== undefined ? { payload: payload as never } : {}),
        });
      const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: unknown) => {
        const r = await raw(method, path, payload);
        assert.ok(r.statusCode >= 200 && r.statusCode < 300, `[${code}] ${method} ${path} (${r.statusCode}): ${r.body}`);
        return r.json();
      };
      const createCashbox = async (
        boxCode: string,
        accountKind: 'CASH' | 'BANK' | 'WALLET' | 'CHECKS',
        currencyCode: string,
        openingBalance: number,
      ) => {
        const res = await call('POST', '/api/cashboxes', {
          code: boxCode,
          name: `${boxCode}-${accountKind}`,
          currencyCode,
          openingBalance,
          accountKind,
        });
        return res.data.id as string;
      };
      return { co, adm, wh, item, raw, call, createCashbox };
    };

    const assertInvariants = async (co: string, label: string) => {
      // 1) كل صندوق = مجموع حركاته (IN - OUT) بدقة
      const boxDiffs = await q(
        `SELECT cb.code, cb.account_kind, cb.currency_code,
                round(cb.current_balance, 2)::float AS cur,
                round(COALESCE(SUM(CASE WHEN cm.direction='IN' THEN cm.amount ELSE -cm.amount END), 0), 2)::float AS mov_net
           FROM cashboxes cb
           LEFT JOIN cashbox_movements cm ON cm.cashbox_id = cb.id AND cm.company_id = cb.company_id
          WHERE cb.company_id = $1
          GROUP BY cb.id, cb.code, cb.account_kind, cb.currency_code, cb.current_balance`,
        [co],
      );
      for (const b of boxDiffs) {
        assert.equal(b.cur, b.mov_net, `[${label}] cashbox ${b.code} current_balance (${b.cur}) !== movements (${b.mov_net})`);
      }

      // 2) ميزان المراجعة متوازن لكل عملة ولكل قيد مرحّل
      const entryImb = await q(
        `SELECT je.entry_no, jl.currency_code, round(SUM(jl.debit - jl.credit), 2)::float AS diff
           FROM journal_entries je
           JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
          WHERE je.company_id = $1 AND je.status = 'POSTED'
          GROUP BY je.id, je.entry_no, jl.currency_code
         HAVING abs(SUM(jl.debit - jl.credit)) > 0.005`,
        [co],
      );
      assert.deepEqual(entryImb, [], `[${label}] unbalanced journal entries`);

      // 3) مطابقة مجموع الصناديق لكل نوع وعملة مع حساب الأستاذ المقابل (1101 نقدية، 1102 بنوك، 1103 محافظ، 1104 خزينة شيكات)
      // عندما تكون جميع الصناديق بعملة الدفتر نفسها (USD في سوريا/تركيا، وEGP/USD في مصر)
      const kindToGl: Array<['CASH' | 'BANK' | 'WALLET' | 'CHECKS', string[]]> = [
        ['CASH', ['1101']],
        ['BANK', ['1102']],
        ['WALLET', ['1103']],
        ['CHECKS', ['1104', '1105']],
      ];
      for (const [kind, glCodes] of kindToGl) {
        const allCcys = await q(
          `SELECT DISTINCT ccy FROM (
             SELECT upper(currency_code) AS ccy FROM cashboxes WHERE company_id = $1 AND account_kind = $2
             UNION
             SELECT upper(jl.currency_code) AS ccy
               FROM journal_lines jl
               JOIN journal_entries je ON je.id = jl.entry_id AND je.status = 'POSTED'
               JOIN gl_accounts ga ON ga.id = jl.gl_account_id
              WHERE jl.company_id = $1 AND ga.code = ANY($3::text[])
           ) u WHERE ccy IS NOT NULL ORDER BY 1`,
          [co, kind, glCodes],
        );
        for (const { ccy } of allCcys) {
          const cbRes = await q(
            `SELECT round(COALESCE(SUM(current_balance), 0), 2)::float AS total
               FROM cashboxes
              WHERE company_id = $1 AND account_kind = $2 AND upper(currency_code) = $3`,
            [co, kind, ccy],
          );
          const glRes = await q(
            `SELECT round(COALESCE(SUM(jl.debit - jl.credit), 0), 2)::float AS net
               FROM journal_lines jl
               JOIN journal_entries je ON je.id = jl.entry_id AND je.status = 'POSTED'
               JOIN gl_accounts ga ON ga.id = jl.gl_account_id
              WHERE jl.company_id = $1 AND ga.code = ANY($2::text[]) AND upper(jl.currency_code) = $3`,
            [co, glCodes, ccy],
          );
          const cbVal = Number(cbRes[0]?.total ?? 0);
          const glVal = Number(glRes[0]?.net ?? 0);
          assert.equal(
            glVal,
            cbVal,
            `[${label}] kind=${kind} ccy=${ccy}: GL ${glCodes.join('+')} (${glVal}) !== cashboxes (${cbVal})`,
          );
        }
      }
    };

    // =========================================================================
    // الجزء الأول: مصفوفة حالات الإلغاء الـ 12 على فرع سوريا (USD) — كل إلغاء يعيد كل رقم كما كان تماماً
    // =========================================================================
    const sy = await makeBranch('SY', 'سوريا', 'USD');
    const syCash1 = await sy.createCashbox('SY-C1', 'CASH', 'USD', 5000);
    const syCash2 = await sy.createCashbox('SY-C2', 'CASH', 'USD', 1000);
    const syBank = await sy.createCashbox('SY-B1', 'BANK', 'USD', 8000);
    const syWallet = await sy.createCashbox('SY-W1', 'WALLET', 'USD', 1500);
    const syChecks = await sy.createCashbox('SY-CHK', 'CHECKS', 'USD', 0);

    const syCust = (await sy.call('POST', '/api/customers', { name: 'عميل سوريا للمصفوفة' })).data;
    const sySupp = (await sy.call('POST', '/api/suppliers', { name: 'مورد سوريا للمصفوفة', companyName: 'شركة المورد' })).data;

    const snapshotState = async (br: typeof sy, custId: string, suppId: string, ccy: string) => {
      const boxes = await q(
        'SELECT id, round(current_balance, 2)::float AS bal FROM cashboxes WHERE company_id=$1 ORDER BY code',
        [br.co],
      );
      const gl = await q(
        `SELECT ga.code, upper(jl.currency_code) AS ccy, round(SUM(jl.debit - jl.credit), 2)::float AS net
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id AND je.status='POSTED'
           JOIN gl_accounts ga ON ga.id = jl.gl_account_id
          WHERE jl.company_id=$1
          GROUP BY 1, 2
         HAVING abs(SUM(jl.debit - jl.credit)) > 0.005
          ORDER BY 1, 2`,
        [br.co],
      );
      const custBal = Number(
        (await br.call('GET', `/api/customers/${custId}/statement?currency=${ccy}`)).data.totals.closingBalance,
      );
      const suppBal = Number(
        (await br.call('GET', `/api/suppliers/${suppId}/statement?currency=${ccy}`)).data.totals.closingBalance,
      );
      return { boxes, gl, custBal, suppBal };
    };

    await assertInvariants(sy.co, 'SY-baseline');
    const baseSnap = await snapshotState(sy, syCust.id, sySupp.id, 'USD');

    // الحالة 4: فاتورة شراء مؤكدة ثم إلغاؤها (void) يعيد المورد والمخزون والأستاذ كما كانت
    const pVoid = (
      await sy.call('POST', '/api/purchase-invoices', {
        invoiceNo: 'AUTO',
        invoiceDate: '2026-12-01',
        supplierId: sySupp.id,
        warehouseId: sy.wh,
        currencyCode: 'USD',
        subtotal: 500,
        discountTotal: 0,
        taxTotal: 0,
        totalAmount: 500,
        paidAmount: 0,
        remainingAmount: 500,
        confirm: true,
        lines: [
          {
            warehouseId: sy.wh,
            description: 'قطن',
            quantity: 100,
            unit: 'meter',
            unitPrice: 5,
            lineTotal: 500,
            metadata: { materialName: 'قطن', designCode: 'CT-01', colorName: 'أسود', colorCode: 'K1', fabricStage: 'FINISHED' },
          },
        ],
      })
    ).data;
    await sy.call('POST', `/api/purchase-invoices/${pVoid.id}/void`, {});
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), baseSnap, 'Case 4: إلغاء فاتورة الشراء');

    // نشتري توباً أساسياً لإجراء اختبارات البيع والمرتجعات والقص والهالك عليه ثم نلغي الشراء نفسه في النهاية
    const pBase = (
      await sy.call('POST', '/api/purchase-invoices', {
        invoiceNo: 'AUTO',
        invoiceDate: '2026-12-02',
        supplierId: sySupp.id,
        warehouseId: sy.wh,
        currencyCode: 'USD',
        subtotal: 500,
        discountTotal: 0,
        taxTotal: 0,
        totalAmount: 500,
        paidAmount: 0,
        remainingAmount: 500,
        confirm: true,
        lines: [
          {
            warehouseId: sy.wh,
            description: 'قطن',
            quantity: 100,
            unit: 'meter',
            unitPrice: 5,
            lineTotal: 500,
            metadata: {
              materialName: 'قطن',
              designCode: 'CT-01',
              colorName: 'أبيض',
              colorCode: 'W1',
              fabricStage: 'FINISHED',
              actualWeightKg: 25,
            },
          },
        ],
      })
    ).data;
    const pBaseLine = (
      await q('SELECT id, fabric_roll_id FROM purchase_invoice_lines WHERE invoice_id=$1', [pBase.id])
    )[0];
    const rollId = pBaseLine.fabric_roll_id as string;
    await q('UPDATE fabric_rolls SET actual_weight_kg = 25 WHERE id=$1', [rollId]);
    const afterBuySnap = await snapshotState(sy, syCust.id, sySupp.id, 'USD');

    // الحالة 5: مرتجع شراء مؤكد ثم إلغاؤه يعيد التوب والمورد والأستاذ كما كانت
    const pRet = (
      await sy.call('POST', '/api/returns', {
        returnType: 'PURCHASE_RETURN',
        returnDate: '2026-12-03',
        supplierId: sySupp.id,
        originalPurchaseInvoiceId: pBase.id,
        currencyCode: 'USD',
        exchangeRateToUsd: 1,
        lines: [
          {
            description: 'مرتجع شراء',
            quantity: 100,
            unitPrice: 5,
            unit: 'meter',
            fabricRollId: rollId,
            originalPurchaseInvoiceLineId: pBaseLine.id,
          },
        ],
      })
    ).data;
    await sy.call('PATCH', `/api/returns/${pRet.id}/confirm`, {});
    await sy.call('PATCH', `/api/returns/${pRet.id}/cancel`, { cancellationReason: 'إلغاء مرتجع شراء' });
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 5: إلغاء مرتجع الشراء');
    assert.deepEqual(
      await q('SELECT status, length_m::float AS l, actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [rollId]),
      [{ status: 'AVAILABLE', l: 100, w: 25 }],
    );

    // الحالة 1 والحالة 2: فاتورة بيع + مرتجع بيع ← إلغاء مرتجع البيع ثم إلغاء فاتورة البيع يعيد كل رقم كما كان
    const sInv = (
      await sy.call('POST', '/api/sales-invoices', {
        invoiceNo: 'AUTO',
        invoiceDate: '2026-12-04',
        customerId: syCust.id,
        warehouseId: sy.wh,
        currencyCode: 'USD',
        subtotal: 800,
        discountTotal: 0,
        taxTotal: 0,
        totalAmount: 800,
        paidAmount: 0,
        remainingAmount: 800,
        paymentStatus: 'unpaid',
        confirm: true,
        lines: [
          {
            fabricRollId: rollId,
            fabricItemId: sy.item,
            warehouseId: sy.wh,
            description: 'بيع توب',
            quantity: 100,
            unit: 'meter',
            unitPrice: 8,
            lineTotal: 800,
          },
        ],
      })
    ).data;
    const sLineId = (await q('SELECT id FROM sales_invoice_lines WHERE invoice_id=$1', [sInv.id]))[0].id as string;
    const afterSaleSnap = await snapshotState(sy, syCust.id, sySupp.id, 'USD');

    const sRet = (
      await sy.call('POST', '/api/returns', {
        returnType: 'SALES_RETURN',
        returnDate: '2026-12-05',
        customerId: syCust.id,
        originalSalesInvoiceId: sInv.id,
        currencyCode: 'USD',
        exchangeRateToUsd: 1,
        lines: [
          {
            description: 'مرتجع بيع',
            quantity: 40,
            unitPrice: 8,
            unit: 'meter',
            fabricRollId: rollId,
            originalSalesInvoiceLineId: sLineId,
          },
        ],
      })
    ).data;
    await sy.call('PATCH', `/api/returns/${sRet.id}/confirm`, {});
    await sy.call('PATCH', `/api/returns/${sRet.id}/cancel`, { cancellationReason: 'إلغاء مرتجع البيع' });
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterSaleSnap, 'Case 2: إلغاء مرتجع البيع');

    await sy.call('POST', `/api/sales-invoices/${sInv.id}/void`, {});
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 1: إلغاء فاتورة البيع');
    assert.deepEqual(
      await q('SELECT status, length_m::float AS l, actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [rollId]),
      [{ status: 'AVAILABLE', l: 100, w: 25 }],
    );

    // الحالة 3: قص توب (غير مسعّر + مسعّر) ثم إلغاؤه يعيد القطعة المقصوصة للمخزون المتاح (80 + 20 = 100 م، 20 + 5 = 25 كغ) والعميل والأستاذ كما كانت
    const cutRes = (
      await sy.call('POST', '/api/inventory/rolls/cut', {
        originalRollId: rollId,
        cutLengthM: 20,
        customerId: syCust.id,
        deferPricing: true,
        currencyCode: 'USD',
      })
    ).data as { cutLogId: string; cutPiece: { id: string } };
    await sy.call('POST', `/api/inventory/rolls/cut/${cutRes.cutLogId}/cancel`, { reason: 'إلغاء القص' });
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 3a: إلغاء القص غير المسعر');
    assert.deepEqual(
      await q('SELECT status, length_m::float AS l, actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [rollId]),
      [{ status: 'AVAILABLE', l: 80, w: 20 }],
    );
    assert.deepEqual(
      await q('SELECT status, length_m::float AS l, actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [cutRes.cutPiece.id]),
      [{ status: 'AVAILABLE', l: 20, w: 5 }],
    );

    // الحالة 10: تلف مخزون كامل على التوب المتبقي (80 م / 20 كغ) ثم إلغاؤه يعيد الطول والوزن والحالة والأستاذ
    const wFull = (
      await sy.call('POST', '/api/inventory/waste', {
        warehouseId: sy.wh,
        wasteType: 'DAMAGE',
        lines: [{ fabricRollId: rollId, quantity: 1, wasteLengthM: 80 }],
      })
    ).data;
    await sy.call('PATCH', `/api/inventory/waste/${wFull.id}/confirm`);
    await sy.call('PATCH', `/api/inventory/waste/${wFull.id}/cancel`);
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 10: إلغاء تلف المخزون');
    assert.deepEqual(
      await q('SELECT status, length_m::float AS l, actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [rollId]),
      [{ status: 'AVAILABLE', l: 80, w: 20 }],
    );

    // الحالة 6: سندات قبض وصرف (أحادي + مقسّم C-086 + شيك قبض وتظهير C-074) ثم إلغاؤها يعيد الصناديق والشيك والأستاذ
    const vSplit = (
      await sy.call('POST', '/api/vouchers', {
        voucherType: 'RECEIPT',
        voucherDate: '2026-12-06',
        cashboxId: null,
        partyType: 'CUSTOMER',
        partyId: syCust.id,
        partyName: syCust.name,
        amount: 300,
        currencyCode: 'USD',
        lines: [
          { cashboxId: syCash1, paymentMethod: 'CASH', amount: 120 },
          { cashboxId: syBank, paymentMethod: 'BANK', amount: 180 },
        ],
      })
    ).data;
    await sy.call('PATCH', `/api/vouchers/${vSplit.id}/confirm`);
    await sy.call('PATCH', `/api/vouchers/${vSplit.id}/cancel`, { reason: 'سبب الإلغاء' });
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 6a: إلغاء سند مقسم');

    const vChkIn = (
      await sy.call('POST', '/api/vouchers', {
        voucherType: 'RECEIPT',
        voucherDate: '2026-12-06',
        cashboxId: null,
        partyType: 'CUSTOMER',
        partyId: syCust.id,
        partyName: syCust.name,
        amount: 250,
        currencyCode: 'USD',
        lines: [
          {
            cashboxId: syChecks,
            paymentMethod: 'CHECK',
            amount: 250,
            checkDetails: { checkNo: 'CHK-M15-1', dueDate: '2027-02-01', bankName: 'بنك تجريبي' },
          },
        ],
      })
    ).data;
    await sy.call('PATCH', `/api/vouchers/${vChkIn.id}/confirm`);
    const chkId = (await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [sy.co, 'CHK-M15-1']))[0].id as string;
    const vChkOut = (
      await sy.call('POST', '/api/vouchers/endorse-check', {
        checkId: chkId,
        partyType: 'SUPPLIER',
        partyId: sySupp.id,
        partyName: sySupp.name,
        voucherDate: '2026-12-07',
        purpose: 'INVOICE_PAYMENT',
      })
    ).data;
    await sy.call('PATCH', `/api/vouchers/${vChkOut.id}/cancel`, { reason: 'سبب الإلغاء' });
    await sy.call('PATCH', `/api/vouchers/${vChkIn.id}/cancel`, { reason: 'سبب الإلغاء' });
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 6b: إلغاء سند شيك مظهر ومقبوض');

    // الحالة 7: حسم عميل (بعد إنشاء ذمة ثم إلغاء الحسم والذمة)
    const vDebit = (
      await sy.call('POST', '/api/vouchers', {
        voucherType: 'PAYMENT',
        voucherDate: '2026-12-07',
        cashboxId: syCash1,
        partyType: 'CUSTOMER',
        partyId: syCust.id,
        partyName: syCust.name,
        amount: 100,
        currencyCode: 'USD',
      })
    ).data;
    await sy.call('PATCH', `/api/vouchers/${vDebit.id}/confirm`);
    const disc = (
      await sy.call('POST', '/api/customer-discounts', {
        customerId: syCust.id,
        discountDate: '2026-12-08',
        amount: 25,
        currencyCode: 'USD',
        exchangeRateToUsd: 1,
        description: 'حسم تجريبي',
      })
    ).data;
    await sy.call('POST', `/api/customer-discounts/${disc.id}/cancel`, { reason: 'إلغاء الحسم' });
    await sy.call('PATCH', `/api/vouchers/${vDebit.id}/cancel`, { reason: 'سبب الإلغاء' });
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 7: إلغاء حسم العميل');

    // الحالة 8: مناقلة بين الصناديق (نفس النوع + بين النقد والبنك C-087) ثم إلغاؤها
    const trSame = (
      await sy.call('POST', '/api/cashbox-transfers', {
        transferDate: '2026-12-09',
        fromCashboxId: syCash1,
        toCashboxId: syCash2,
        amount: 200,
        currencyCode: 'USD',
      })
    ).data;
    await sy.call('POST', `/api/cashbox-transfers/${trSame.id}/confirm`);
    await sy.call('POST', `/api/cashbox-transfers/${trSame.id}/void`);

    const trCross = (
      await sy.call('POST', '/api/cashbox-transfers', {
        transferDate: '2026-12-09',
        fromCashboxId: syCash1,
        toCashboxId: syBank,
        amount: 350,
        currencyCode: 'USD',
      })
    ).data;
    await sy.call('POST', `/api/cashbox-transfers/${trCross.id}/confirm`);
    await sy.call('POST', `/api/cashbox-transfers/${trCross.id}/void`);
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 8: إلغاء مناقلة الصناديق');

    // الحالة 9: مصروف تشغيلي (نقد 1101 + بنك 1102 + محفظة 1103 C-088) ثم إلغاؤه
    const expCats = (await sy.call('GET', '/api/expenses/categories')).data as Array<{ id: string }>;
    for (const boxId of [syCash1, syBank, syWallet]) {
      const exp = (
        await sy.call('POST', '/api/expenses', {
          expenseDate: '2026-12-10',
          categoryId: expCats[0].id,
          cashboxId: boxId,
          amount: 75,
          currencyCode: 'USD',
          description: 'مصروف تجريبي',
        })
      ).data;
      await sy.call('POST', `/api/expenses/${exp.id}/cancel`, { reason: 'إلغاء مصروف تجريبي' });
    }
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 9: إلغاء المصاريف التشغيلية');

    // الحالة 11: صرف سلفة موظف (منع الإلغاء من السندات 409 + إلغاء الصرف من السلف C-082)
    const syEmp = (
      await sy.call('POST', '/api/payroll/employees', {
        employeeCode: 'SY-E1',
        fullName: 'موظف سوريا',
        baseSalary: 1000,
        currencyCode: 'USD',
        salaryPeriod: 'monthly',
        hireDate: '2026-01-01',
        payMode: 'SPLIT',
        bankCashboxId: syBank,
        bankAccountNo: 'SY-ACC-1',
        splitBankAmount: 400,
      })
    ).data;
    const syAdv = (
      await sy.call('POST', `/api/payroll/employees/${syEmp.id}/advance`, {
        cashboxId: syCash1,
        amount: 300,
        installmentCount: 3,
        advanceDate: '2026-12-11',
      })
    ).data;
    const blockedBondCancel = await sy.raw('PATCH', `/api/vouchers/${syAdv.voucher_id}/cancel`, { reason: 'سبب الإلغاء' });
    assert.equal(blockedBondCancel.statusCode, 409, 'سند السلفة يُرفض إلغاؤه من السندات');
    await sy.call('POST', `/api/payroll/advances/${syAdv.id}/reverse-disbursement`, { reason: 'إلغاء صرف السلفة' });
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 11: إلغاء صرف السلفة');

    // الحالة 12: مسير رواتب (إلغاء معتمد + عكس مسير مدفوع مقسّم نقد وبنك)
    const runConf = (
      await sy.call('POST', '/api/payroll/runs', {
        periodMonth: 10,
        periodYear: 2026,
        lines: [{ employeeId: syEmp.id, baseSalary: 1000, allowances: 0, deductions: 0 }],
      })
    ).data;
    await sy.call('PATCH', `/api/payroll/runs/${runConf.id}/confirm`, {});
    await sy.call('PATCH', `/api/payroll/runs/${runConf.id}/cancel`, {});

    const runPaid = (
      await sy.call('POST', '/api/payroll/runs', {
        periodMonth: 11,
        periodYear: 2026,
        lines: [{ employeeId: syEmp.id, baseSalary: 1000, allowances: 0, deductions: 0 }],
      })
    ).data;
    await sy.call('PATCH', `/api/payroll/runs/${runPaid.id}/confirm`, {});
    await sy.call('PATCH', `/api/payroll/runs/${runPaid.id}/mark-paid`, {
      cashboxId: syCash1,
      bankCashboxId: syBank,
    });
    await sy.call('POST', `/api/payroll/runs/${runPaid.id}/reverse`, { reason: 'عكس مسير الرواتب المدفوع' });
    assert.deepEqual(await snapshotState(sy, syCust.id, sySupp.id, 'USD'), afterBuySnap, 'Case 12: إلغاء وعكس مسير الرواتب');

    await assertInvariants(sy.co, 'SY-after-12-cancellations');

    // =========================================================================
    // الجزء الثاني: فحوص القبول المحاسبية (2–4) مع عمليات حية غير ملغاة في سوريا وتركيا ومصر
    // =========================================================================
    // أ) ترك عمليات حية على فرع سوريا والتحقق من تطابق كل صندوق وكل طرف والميزانية
    await sy.call('POST', '/api/sales-invoices', {
      invoiceNo: 'AUTO',
      invoiceDate: '2026-12-15',
      customerId: syCust.id,
      warehouseId: sy.wh,
      currencyCode: 'USD',
      subtotal: 400,
      discountTotal: 0,
      taxTotal: 0,
      totalAmount: 400,
      paidAmount: 0,
      remainingAmount: 400,
      paymentStatus: 'unpaid',
      confirm: true,
      lines: [
        {
          fabricRollId: rollId,
          fabricItemId: sy.item,
          warehouseId: sy.wh,
          description: 'بيع جزئي نشط',
          quantity: 50,
          unit: 'meter',
          unitPrice: 8,
          lineTotal: 400,
        },
      ],
    });
    await sy.call('POST', '/api/customer-discounts', {
      customerId: syCust.id,
      discountDate: '2026-12-16',
      amount: 30,
      currencyCode: 'USD',
      exchangeRateToUsd: 1,
      description: 'حسم نشط',
    });
    const syTrActive = (
      await sy.call('POST', '/api/cashbox-transfers', {
        transferDate: '2026-12-16',
        fromCashboxId: syCash1,
        toCashboxId: syWallet,
        amount: 250,
        currencyCode: 'USD',
      })
    ).data;
    await sy.call('POST', `/api/cashbox-transfers/${syTrActive.id}/confirm`);
    await sy.call('POST', '/api/expenses', {
      expenseDate: '2026-12-17',
      categoryId: expCats[0].id,
      cashboxId: syBank,
      amount: 125,
      currencyCode: 'USD',
      description: 'مصروف بنكي نشط',
    });
    await assertInvariants(sy.co, 'SY-live-operations');

    const syCustStmt = Number(
      (await sy.call('GET', `/api/customers/${syCust.id}/statement?currency=USD`)).data.totals.closingBalance,
    );
    const syArGl = Number(
      (
        await q(
          `SELECT round(COALESCE(SUM(jl.debit - jl.credit), 0), 2)::float AS net
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id AND je.status='POSTED'
             JOIN gl_accounts ga ON ga.id = jl.gl_account_id
            WHERE jl.company_id=$1 AND ga.code='1120' AND jl.currency_code='USD'`,
          [sy.co],
        )
      )[0].net,
    );
    assert.equal(syCustStmt, syArGl, 'SY: رصيد كشف العميل = ذمم العملاء 1120');

    const sySuppStmt = Number(
      (await sy.call('GET', `/api/suppliers/${sySupp.id}/statement?currency=USD`)).data.totals.closingBalance,
    );
    const syApGl = Number(
      (
        await q(
          `SELECT round(COALESCE(SUM(jl.credit - jl.debit), 0), 2)::float AS net
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id AND je.status='POSTED'
             JOIN gl_accounts ga ON ga.id = jl.gl_account_id
            WHERE jl.company_id=$1 AND ga.code='2100' AND jl.currency_code='USD'`,
          [sy.co],
        )
      )[0].net,
    );
    assert.equal(sySuppStmt, syApGl, 'SY: رصيد كشف المورد = ذمم الموردين 2100');

    const syBs = (await sy.call('GET', '/api/finance/balance-sheet?asOf=2026-12-31')).data.currencies;
    assert.ok(syBs.length >= 1 && syBs.every((c: { balanced: boolean }) => c.balanced), 'SY: الميزانية العمومية متوازنة');

    // ب) فرع مصر (EGP + USD): عمليات بالجنيه وبالدولار (مناقلة، مصروف بنكي، حسم عميل، رواتب وسلف بالجنيه وبالدولار)
    const eg = await makeBranch('EG', 'مصر', 'EGP');
    const egCashEgp = await eg.createCashbox('EG-C-EGP', 'CASH', 'EGP', 50000);
    const egBankEgp = await eg.createCashbox('EG-B-EGP', 'BANK', 'EGP', 80000);
    const egWalletEgp = await eg.createCashbox('EG-W-EGP', 'WALLET', 'EGP', 10000);
    const egCashUsd = await eg.createCashbox('EG-C-USD', 'CASH', 'USD', 5000);

    const egCust = (await eg.call('POST', '/api/customers', { name: 'عميل مصر' })).data;
    const egExpCats = (await eg.call('GET', '/api/expenses/categories')).data as Array<{ id: string }>;

    const egPayCust = (
      await eg.call('POST', '/api/vouchers', {
        voucherType: 'PAYMENT',
        voucherDate: '2026-12-10',
        cashboxId: egCashEgp,
        partyType: 'CUSTOMER',
        partyId: egCust.id,
        partyName: egCust.name,
        amount: 2000,
        currencyCode: 'EGP',
        convertToUsd: false,
      })
    ).data;
    await eg.call('PATCH', `/api/vouchers/${egPayCust.id}/confirm`);

    await eg.call('POST', '/api/customer-discounts', {
      customerId: egCust.id,
      discountDate: '2026-12-11',
      amount: 150,
      currencyCode: 'EGP',
      exchangeRateToUsd: 1,
      convertToUsd: false,
      description: 'حسم مصر بالجنيه',
    });

    const egTr = (
      await eg.call('POST', '/api/cashbox-transfers', {
        transferDate: '2026-12-12',
        fromCashboxId: egBankEgp,
        toCashboxId: egWalletEgp,
        amount: 3000,
        currencyCode: 'EGP',
      })
    ).data;
    await eg.call('POST', `/api/cashbox-transfers/${egTr.id}/confirm`);

    await eg.call('POST', '/api/expenses', {
      expenseDate: '2026-12-12',
      categoryId: egExpCats[0].id,
      cashboxId: egBankEgp,
      amount: 500,
      currencyCode: 'EGP',
      description: 'مصروف بنكي مصر',
    });

    const egEmpEgp = (
      await eg.call('POST', '/api/payroll/employees', {
        employeeCode: 'EG-E1',
        fullName: 'موظف مصر جنيه',
        baseSalary: 9000,
        currencyCode: 'EGP',
        salaryPeriod: 'monthly',
        hireDate: '2026-01-01',
        payMode: 'SPLIT',
        bankCashboxId: egBankEgp,
        bankAccountNo: 'EG-ACC-1',
        splitBankAmount: 3000,
      })
    ).data;
    await eg.call('POST', `/api/payroll/employees/${egEmpEgp.id}/advance`, {
      cashboxId: egCashEgp,
      amount: 1000,
      advanceDate: '2026-12-13',
    });
    const egRun = (
      await eg.call('POST', '/api/payroll/runs', {
        periodMonth: 12,
        periodYear: 2026,
        lines: [{ employeeId: egEmpEgp.id, baseSalary: 9000, allowances: 0, deductions: 0 }],
      })
    ).data;
    await eg.call('PATCH', `/api/payroll/runs/${egRun.id}/confirm`, {});
    await eg.call('PATCH', `/api/payroll/runs/${egRun.id}/mark-paid`, {
      cashboxId: egCashEgp,
      bankCashboxId: egBankEgp,
    });

    const egEmpUsd = (
      await eg.call('POST', '/api/payroll/employees', {
        employeeCode: 'EG-E2',
        fullName: 'موظف مصر دولار',
        baseSalary: 800,
        currencyCode: 'USD',
        salaryPeriod: 'monthly',
        hireDate: '2026-01-01',
      })
    ).data;
    await eg.call('POST', `/api/payroll/employees/${egEmpUsd.id}/pay-salary`, {
      cashboxId: egCashUsd,
      period: '2026-12',
      amount: 800,
      settleAdvances: false,
    });

    await assertInvariants(eg.co, 'EG-live-operations');

    const egCustStmt = Number(
      (await eg.call('GET', `/api/customers/${egCust.id}/statement?currency=EGP`)).data.totals.closingBalance,
    );
    const egArGl = Number(
      (
        await q(
          `SELECT round(COALESCE(SUM(jl.debit - jl.credit), 0), 2)::float AS net
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id AND je.status='POSTED'
             JOIN gl_accounts ga ON ga.id = jl.gl_account_id
            WHERE jl.company_id=$1 AND ga.code='1120' AND jl.currency_code='EGP'`,
          [eg.co],
        )
      )[0].net,
    );
    assert.equal(egCustStmt, 1850);
    assert.equal(egCustStmt, egArGl, 'EG: رصيد كشف العميل بالجنيه = ذمم العملاء 1120 بالجنيه');

    const egBs = (await eg.call('GET', '/api/finance/balance-sheet?asOf=2026-12-31')).data.currencies;
    assert.equal(egBs.length, 2, 'EG: عملتان في الميزانية (EGP و USD)');
    assert.ok(egBs.every((c: { balanced: boolean }) => c.balanced), 'EG: الميزانية متوازنة لكل عملة');

    // ج) فرع تركيا (USD): شيك في المحفظة (1104) وشيك برسم التحصيل (1105) ومصروف نقدي (1101) ورواتب تركيا
    const tr = await makeBranch('TR', 'تركيا', 'USD');
    const trCash = await tr.createCashbox('TR-C-USD', 'CASH', 'USD', 4000);
    const trBank = await tr.createCashbox('TR-B-USD', 'BANK', 'USD', 6000);
    const trCust = (await tr.call('POST', '/api/customers', { name: 'عميل تركيا' })).data;
    const trExpCats = (await tr.call('GET', '/api/expenses/categories')).data as Array<{ id: string }>;

    // مصروف نقدي يقيّد دائناً على 1101 كما كان حرفاً بحرف
    const trExpCash = (
      await tr.call('POST', '/api/expenses', {
        expenseDate: '2026-12-15',
        categoryId: trExpCats[0].id,
        cashboxId: trCash,
        amount: 120,
        currencyCode: 'USD',
        description: 'مصروف نقدي تركيا',
      })
    ).data;
    const trCashExpCr = await q(
      `SELECT ga.code, jl.credit::float AS cr
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='OPERATING_EXPENSE' AND je.source_id=$2 AND jl.credit > 0`,
      [tr.co, trExpCash.id],
    );
    assert.deepEqual(trCashExpCr, [{ code: '1101', cr: 120 }]);

    // ثلاثة شيكات واردة: الأول بالخزينة RECEIVED (300)، الثاني تحت التحصيل UNDER_COLLECTION (450)، والثالث مظهّر لمورد PAID_OUT (200)
    const trSupp = (await tr.call('POST', '/api/suppliers', { name: 'مورد تركيا للشيكات', companyName: 'شركة مورد تركيا' })).data;
    const recvTrCheck = async (checkNo: string, amount: number, dueDate: string) => {
      const v = (
        await tr.call('POST', '/api/vouchers', {
          voucherType: 'RECEIPT',
          partyType: 'CUSTOMER',
          partyId: trCust.id,
          partyName: trCust.name,
          amount,
          currencyCode: 'USD',
          paymentMethod: 'OTHER',
          lines: [{ paymentMethod: 'CHECK', amount, checkDetails: { checkNo, bankName: 'بنك تركيا', dueDate } }],
        })
      ).data;
      await tr.call('PATCH', `/api/vouchers/${v.id}/confirm`, {});
      const rows = await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [tr.co, checkNo]);
      return rows[0].id as string;
    };
    const chk1Id = await recvTrCheck('TR-CHK-01', 300, '2027-03-01');
    assert.ok(chk1Id);
    const chk2Id = await recvTrCheck('TR-CHK-02', 450, '2027-03-10');
    await tr.call('POST', `/api/checks/${chk2Id}/deposit`, { bankCashboxId: trBank });
    const chk3Id = await recvTrCheck('TR-CHK-03', 200, '2027-03-20');
    const trChecksVaultId = (await q("SELECT id FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS'", [tr.co]))[0].id as string;
    const trEndorsePv = (
      await tr.call('POST', '/api/vouchers', {
        voucherType: 'PAYMENT',
        partyType: 'SUPPLIER',
        partyId: trSupp.id,
        partyName: trSupp.name,
        amount: 200,
        currencyCode: 'USD',
        paymentMethod: 'OTHER',
        lines: [{ cashboxId: trChecksVaultId, paymentMethod: 'CHECK', amount: 200, checkId: chk3Id }],
      })
    ).data;
    await tr.call('PATCH', `/api/vouchers/${trEndorsePv.id}/confirm`, {});

    // رواتب تركيا بالدولار كما كانت
    const trEmp = (
      await tr.call('POST', '/api/payroll/employees', {
        employeeCode: 'TR-E1',
        fullName: 'موظف تركيا',
        baseSalary: 1100,
        currencyCode: 'USD',
        salaryPeriod: 'monthly',
        hireDate: '2026-01-01',
      })
    ).data;
    await tr.call('POST', `/api/payroll/employees/${trEmp.id}/pay-salary`, {
      cashboxId: trCash,
      period: '2026-12',
      amount: 1100,
      settleAdvances: false,
    });

    await assertInvariants(tr.co, 'TR-live-operations');

    // مطابقة الشيكات (خزينة الشيكات = RECEIVED 300 + DEPOSITED 450 = 750) مع صافي حسابي الأستاذ (1104 = 950 ناقص المظهّر 1105 = -200 => 750)
    const trChecksBoxBal = Number(
      (await q("SELECT COALESCE(SUM(current_balance), 0)::float AS b FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS'", [tr.co]))[0].b,
    );
    const trReceivedAndDeposited = Number(
      (await q("SELECT COALESCE(SUM(amount), 0)::float AS s FROM checks WHERE company_id=$1 AND status IN ('RECEIVED', 'DEPOSITED')", [tr.co]))[0].s,
    );
    const trGl1104_1105 = Number(
      (
        await q(
          `SELECT round(COALESCE(SUM(jl.debit - jl.credit), 0), 2)::float AS net
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id AND je.status='POSTED'
             JOIN gl_accounts ga ON ga.id = jl.gl_account_id
            WHERE jl.company_id=$1 AND ga.code IN ('1104', '1105') AND jl.currency_code='USD'`,
          [tr.co],
        )
      )[0].net,
    );
    assert.equal(trChecksBoxBal, 750);
    assert.equal(trReceivedAndDeposited, 750);
    assert.equal(trChecksBoxBal, trGl1104_1105, 'TR: رصيد خزينة الشيكات = صافي 1104 + 1105');

    const trBs = (await tr.call('GET', '/api/finance/balance-sheet?asOf=2026-12-31')).data.currencies;
    assert.ok(trBs.length === 1 && trBs[0].balanced, 'TR: الميزانية العمومية متوازنة');

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await pool.end();
  }
});
