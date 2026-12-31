import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** C-046: سعر عام للخامة يصل إلى الباقي والمباع، وأجرة المصبغة على المصبوغ وحده، والسعر الحقيقي يغلب. */
test('C-046: general fabric cost reaches stock and sold, own price wins', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const schema = 'c046_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const pool = new pg.Pool({ connectionString: url.href, max: 6, options: `-c search_path=${schema},public` });
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  const { buildApp } = await import('../app.js');
  const app = await buildApp();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await admin.query(await readFile(new URL(f, dir), 'utf8'));
    // 317 يضيف هذين العمودين على المخطط public فقط
    for (const c of ['discount_mode', 'tax_mode']) await admin.query(`ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS ${c} text`);
    const q = async (sql: string, p: unknown[] = []) => (await admin.query(sql, p)).rows;
    const id = async (sql: string, p: unknown[]) => (await q(`${sql} RETURNING id`, p))[0].id as string;
    const co = await id("INSERT INTO companies(code,name,is_active) VALUES ('TR','فرع',true)", []);
    const user = await id("INSERT INTO users(company_id,username,password_hash,role,is_active) VALUES ($1,'adm','x','admin',true)", [co]);
    const wh = await id("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'W1','خام','RAW')", [co]);
    const sup = await id("INSERT INTO suppliers(company_id,code,name,is_processing_party) VALUES ($1,'S1','مصبغة',true)", [co]);
    const cust = await id("INSERT INTO customers(company_id,code,name) VALUES ($1,'C1','عميل')", [co]);
    const item = await id("INSERT INTO fabric_items(company_id,internal_code,name) VALUES ($1,'A1','خامة')", [co]);
    const svc = await id("INSERT INTO external_job_preparation_types(company_id,name,sort_order,domain) VALUES ($1,'صباغة',1,'FABRIC')", [co]);
    await q('INSERT INTO supplier_external_services(company_id,supplier_id,service_id) VALUES ($1,$2,$3)', [co, sup, svc]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(admin as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C046' } as never);
    setPoolOverrideForTests(pool as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const headers = { authorization: `Bearer ${signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false })}` };
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, status?: number) => {
      const r = await app.inject({ method, url: path, headers, payload: payload as never });
      if (status) assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return { status: r.statusCode, raw: r.body, ...r.json() };
    };

    let n = 0;
    const itemOf = new Map<string, string>();
    const roll = async (m: number, extra: { cutFrom?: string; cost?: number; item?: string; kg?: boolean } = {}) => { const rid = await id(
      "INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status,cut_from_roll_id,unit_cost,currency_code,entry_basis) VALUES ($1,$2,$3,$4,$5,'AVAILABLE',$6,$7,$8,$9)",
      [co, `P${++n}`, extra.item ?? item, wh, m, extra.cutFrom ?? null, extra.cost ?? null, extra.cost ? 'USD' : null, extra.kg ? 'WEIGHT' : 'LENGTH']); itemOf.set(rid, extra.item ?? item); return rid; };
    /** أمر إنتاج منتهٍ تشغيلياً ناتجه هذه الرولات وتكلفته بند واحد معتمد (سجلات الإنتاج نفسها خارج نطاق الاختبار). */
    const order = async (rolls: string[], costUsd: number) => {
      await q('BEGIN');
      await q("SET LOCAL session_replication_role='replica'");
      const w = await id("INSERT INTO manufacturing_work_orders(company_id,work_order_no,specification_id,specification_version_id,target_length_m,status,released_at) VALUES ($1,$2,$3,$3,100,'COMPLETED',now())", [co, `WO${++n}`, randomUUID()]);
      const run = await id("INSERT INTO manufacturing_weaving_runs(company_id,run_no,work_order_id,loom_id,planned_length_m,warp_beam_id,status) VALUES ($1,$2,$3,$4,100,$4,'COMPLETED')", [co, `RUN${++n}`, w, randomUUID()]);
      for (const r of rolls) await q("INSERT INTO manufacturing_raw_roll_outputs(company_id,weaving_run_id,production_batch_no,roll_no,production_barcode,length_m,result_fabric_roll_id) VALUES ($1,$2,$3,$3,$3,100,$4)", [co, run, `B${++n}`, r]);
      await q('COMMIT');
      const c = await call('POST', `/api/manufacturing/costing/${w}/charges`, { requestId: randomUUID(), kind: 'OVERHEAD', amount: costUsd, currencyCode: 'USD', notes: 'تكلفة الأمر' }, 200);
      await call('POST', `/api/manufacturing/costing/${w}/approve-charge`, { chargeId: c.data.id }, 200);
      return w;
    };
    const finalize = (w: string, status = 200) => call('POST', `/api/manufacturing/costing/${w}/finalize`, {}, status);
    const lineOf = (r: string, m: number, price = 5) => ({ fabricRollId: r, fabricItemId: itemOf.get(r) ?? item, warehouseId: wh, description: 'بيع', quantity: m, unit: 'meter', unitPrice: price, lineTotal: m * price });
    const body = (r: string, m: number, date: string, price = 5) => ({ invoiceNo: 'AUTO', invoiceDate: date, customerId: cust, warehouseId: wh, currencyCode: 'USD', subtotal: m * price, discountTotal: 0, taxTotal: 0, totalAmount: m * price, paidAmount: 0, remainingAmount: m * price, paymentStatus: 'unpaid', lines: [lineOf(r, m, price)] });
    const sale = async (r: string, m: number, date = '2026-12-10') => (await call('POST', '/api/sales-invoices', { ...body(r, m, date), confirm: true }, 201)).data.id as string;
    const saleLine = async (inv: string) => (await q('SELECT id, cost_missing, cost_source, cost_unit_price_usd::float AS uc, cost_total_usd::float AS total FROM sales_invoice_lines WHERE invoice_id=$1', [inv]))[0];
    const doReturn = async (inv: string, r: string, m: number) => {
      const c = await call('POST', '/api/returns', { returnType: 'SALES_RETURN', returnDate: '2026-12-12', customerId: cust, originalSalesInvoiceId: inv, currencyCode: 'USD', exchangeRateToUsd: 1,
        lines: [{ description: 'مرتجع', quantity: m, unitPrice: 5, unit: 'meter', fabricRollId: r, originalSalesInvoiceLineId: (await saleLine(inv)).id }] }, 201);
      const rid = c.data?.id ?? c.id;
      await call('PATCH', `/api/returns/${rid}/confirm`, {}, 200);
      return rid as string;
    };
    /** صافي تكلفة المبيعات في الدفتر (مدين − دائن). */
    const cogs = async () => Number((await q("SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS s FROM journal_lines jl JOIN gl_accounts a ON a.id=jl.gl_account_id WHERE jl.company_id=$1 AND a.system_key='GL_COGS'", [co]))[0].s);
    const rollRow = async (r: string) => (await q('SELECT length_m::float AS len, status, unit_cost::float AS cost, currency_code AS ccy, general_cost_item_id AS gitem, general_cost_base::float AS base FROM fabric_rolls WHERE id=$1', [r]))[0];
    const newItem = (code: string) => id('INSERT INTO fabric_items(company_id,internal_code,name) VALUES ($1,$2,$2)', [co, code]);
    const price = async (itemId: string, unitCost: number, basis = 'METER', status = 200) => (await call('POST', '/api/inventory/rolls/general-costs/set', { itemId, basis, unitCost }, status)).data;
    const account = async (key: string) => Number((await q('SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS s FROM journal_lines jl JOIN gl_accounts a ON a.id=jl.gl_account_id WHERE jl.company_id=$1 AND a.system_key=$2', [co, key]))[0].s);
    const feeKey = (await import('../services/glCoaService.js')).GL_KEYS.EXTERNAL_JOB_FEE_EXPENSE;
    const adjustments = async (inv: string) => q("SELECT a.amount_usd::float AS amount, a.snapshot_updated AS updated, j.entry_date::text AS date FROM sales_cost_adjustments a JOIN sales_invoice_lines l ON l.id=a.sales_invoice_line_id JOIN journal_entries j ON j.source_type='COST_ADJUSTMENT' AND j.source_id=a.id WHERE l.invoice_id=$1 ORDER BY a.created_at", [inv]);
    const near = (a: number, b: number, m?: string) => assert.ok(Math.abs(a - b) < 0.011, `${m ?? ''}: ${a} !== ${b}`);
    /** إرسال توب للمصبغة ورجوعه مصبوغاً، وترجع مع رقم التوب المصبوغ دالة تفوتر الأجرة بسعر المتر. */
    const dye = async (rolls: string[], len: number, resultItem = item) => {
      const job = (await call('POST', '/api/external-jobs/processing', { supplierId: sup, fabricStage: 'RAW', sourceWarehouseId: wh, rollIds: rolls, services: [{ serviceId: svc, quantity: len, basis: 'METER' }] }, 201)).data.id as string;
      const jsvc = (await q('SELECT id FROM external_job_services WHERE job_id=$1', [job]))[0].id;
      const receive = async () => {
        await call('POST', `/api/external-jobs/${job}/lifecycle/returns`, { requestId: randomUUID(), destinationWarehouseId: wh, dyePaperNo: 'D1', completedServiceIds: [], lines: [{ itemId: itemOf.get(rolls[0]), resultItemId: resultItem, lengthM: len, serviceIds: [jsvc] }] }, 200);
        const dyed = (await q('SELECT result_roll_id AS id FROM external_job_return_lines WHERE job_id=$1', [job]))[0].id as string;
        itemOf.set(dyed, resultItem);
        return dyed;
      };
      const bill = async (unitPrice: number) => {
        const bl = (await call('GET', `/api/external-billing/lines?supplierId=${sup}`, undefined, 200)).data.find((x: { job_id: string }) => x.job_id === job);
        await call('POST', '/api/external-billing/lines/price', { lines: [{ id: bl.id, unitPrice, currencyCode: 'USD' }] }, 200);
        const r = await call('POST', '/api/external-billing/invoices', { supplierId: sup, supplierInvoiceNo: `F-${job}`, supplierInvoiceDate: '2026-12-09', lineIds: [bl.id] }, 201);
        return (await q('SELECT id FROM external_service_invoices WHERE supplier_invoice_no=$1', [`F-${job}`]))[0]?.id as string ?? r.raw;
      };
      return { job, receive, bill };
    };

    await t.test('مثال البطاقة: خام 2 + مصبغة 0.5، بيع 40 م بسعر 4 قبل أي سعر، ثم تعديل الخام إلى 2.2', async () => {
      const raw = await roll(100), rawSold = await roll(50), own = await roll(10, { cost: 3 });
      const d = await dye([raw], 100), dyed = await d.receive();
      await d.bill(0.5);
      assert.equal((await rollRow(dyed)).cost, null, 'الأجرة وحدها لا تُكتب كأنها تكلفة');
      const feeBefore = await account(feeKey);
      const s = (await call('POST', '/api/sales-invoices', { ...body(dyed, 40, '2026-12-10', 4), confirm: true }, 201)).data.id as string;
      const s2 = await sale(rawSold, 20);
      assert.equal((await saleLine(s)).cost_missing, true);

      const r1 = await price(item, 2);
      assert.deepEqual([r1.previous, r1.currencyCode], [null, 'USD']);
      assert.deepEqual([(await rollRow(dyed)).cost, (await rollRow(rawSold)).cost, (await rollRow(own)).cost], [2.5, 2, 3]);
      assert.deepEqual([(await saleLine(s)).total, (await saleLine(s2)).total], [100, 40], 'ربح المصبوغ 160-100=60، والخام بلا أجرة مصبغة');
      near(await account(feeKey) - feeBefore, -50, 'الأجرة انتقلت من المصروف إلى المخزون');
      near(await cogs(), 140);

      await price(item, 2.2);
      assert.deepEqual([(await rollRow(dyed)).cost, (await rollRow(rawSold)).cost, (await rollRow(own)).cost], [2.7, 2.2, 3]);
      assert.deepEqual([(await saleLine(s)).total, (await saleLine(s2)).total], [108, 44], 'ربح المصبوغ صار 52');
      near((await rollRow(dyed)).len * (await rollRow(dyed)).cost, 162);
      near(await cogs(), 152);
      assert.deepEqual((await adjustments(s)).map((a) => [a.amount, a.updated, a.date]), [[8, true, '2026-12-10']]);

      const again = await price(item, 2.2);
      assert.deepEqual([again.rolls, again.soldDocuments], [0, 0], 'حفظ السعر نفسه لا يكرر شيئاً');
      await price(item, 2);
      near(await cogs(), 140, 'نزول السعر يعكس الفرق');
      const rep = (await call('GET', '/api/reports/financial/profit-details?fromDate=2026-12-01&toDate=2026-12-31', undefined, 200)).report;
      near(Number(rep.totals.gross_profit), 160 + 100 - 140);
    });

    await t.test('السعر موجود أولاً: التوب الجديد يأخذه، والمرسل للمصبغة يتبع تعديله، والأجرة تُحمّل بعدها', async () => {
      const it = await newItem('B1'), dyedItem = await newItem('B1D');
      await price(it, 2);
      const raw = await roll(100, { item: it });
      assert.deepEqual([(await rollRow(raw)).cost, (await rollRow(raw)).ccy, (await rollRow(raw)).gitem], [2, 'USD', it]);
      const d = await dye([raw], 100, dyedItem);
      await price(it, 2.1);
      const dyed = await d.receive();
      assert.deepEqual([(await rollRow(dyed)).cost, (await rollRow(dyed)).gitem], [2.1, it], 'صار خامة أخرى وبقي يتبع خامه');
      const inv = await d.bill(0.5);
      assert.equal((await rollRow(dyed)).cost, 2.6);
      const cut = await call('POST', '/api/inventory/rolls/cut', { originalRollId: dyed, cutLengthM: 10, customerId: cust, deferPricing: true, currencyCode: 'USD' });
      assert.ok(cut.status < 300, cut.raw);
      const cutInv = (await call('POST', `/api/inventory/rolls/cut/${cut.data.cutLogId}/price`, { unitPrice: 5, currencyCode: 'USD', invoiceDate: '2026-12-11' })).data.invoice.id;
      assert.equal((await saleLine(cutInv)).total, 26);
      await price(it, 3);
      assert.deepEqual([(await rollRow(dyed)).cost, (await saleLine(cutInv)).total], [3.5, 35]);
      assert.equal((await adjustments(cutInv)).length, 1);
      const v = await call('POST', `/api/external-billing/invoices/${inv}/void`, { reason: 'اختبار' });
      assert.ok(v.status >= 400, 'بيع جزء بعد التحميل: الإلغاء ممنوع كما كان');
    });

    await t.test('إلغاء فاتورة مصبغة رُفعت أجرتها من المصروف: يرجع كل شيء', async () => {
      const it = await newItem('B2'), raw = await roll(100, { item: it });
      const d = await dye([raw], 100, it), fee0 = await account(feeKey), inv0 = await account('GL_INVENTORY');
      const dyed = await d.receive(), inv = await d.bill(0.5);
      await price(it, 2);
      assert.equal((await rollRow(dyed)).cost, 2.5);
      near(await account('GL_INVENTORY') - inv0, 50);
      const v = await call('POST', `/api/external-billing/invoices/${inv}/void`, { reason: 'اختبار' });
      assert.ok(v.status < 300, v.raw);
      assert.equal((await rollRow(dyed)).cost, 2);
      near(await account(feeKey), fee0); near(await account('GL_INVENTORY'), inv0);
    });

    await t.test('أجرة مصبغة قديمة سُجّلت كأنها تكلفة: يُضاف إليها سعر الخام على الباقي والمباع', async () => {
      const it = await newItem('B9'), before = await cogs();
      const legacy = async (marked: boolean) => {
        const d = await dye([await roll(100, { item: it })], 100, it), dyed = await d.receive();
        await q("UPDATE external_jobs SET fee_amount=50, fee_currency_code='USD', fee_posted_at=now() WHERE id=$1", [d.job]);
        await q("UPDATE fabric_rolls SET unit_cost=0.5, currency_code='USD', general_cost_item_id=CASE WHEN $2 THEN item_id END, general_cost_base=CASE WHEN $2 THEN 0 END, general_cost_at=CASE WHEN $2 THEN now() END WHERE id=$1", [dyed, marked]);
        return dyed;
      };
      const old = await legacy(false), marked = await legacy(true);
      const s1 = await sale(old, 10), s2 = await sale(marked, 10);
      assert.deepEqual([(await saleLine(s1)).total, (await saleLine(s2)).cost_missing], [5, true]);
      await price(it, 2);
      assert.deepEqual([(await rollRow(old)).cost, (await rollRow(marked)).cost, (await saleLine(s1)).total, (await saleLine(s2)).total], [2.5, 2.5, 25, 25]);
      near(await cogs() - before, 50);
    });

    await t.test('مرتجع وتعديل وإلغاء مع فروق السعر: تكلفة الدفتر تطابق المباع فعلاً', async () => {
      const it = await newItem('B3'), before = await cogs();
      const r = await roll(100, { item: it });
      const s1 = await sale(r, 60);
      const early = await doReturn(s1, r, 10); // قبل أي سعر
      await price(it, 2);
      near(await cogs() - before, 100);
      const late = await doReturn(s1, r, 5);
      near(await cogs() - before, 90);
      await price(it, 3);
      near(await cogs() - before, 135, '45 م × 3');
      await call('PATCH', `/api/returns/${late}/cancel`, { cancellationReason: 'اختبار' }, 200);
      near(await cogs() - before, 150);
      await call('PATCH', `/api/returns/${early}/cancel`, { cancellationReason: 'اختبار' }, 200);
      near(await cogs() - before, 180);
      const s2 = await sale(r, 20);
      await price(it, 4);
      near(await cogs() - before, 320);
      const no = (await q('SELECT invoice_no FROM sales_invoices WHERE id=$1', [s2]))[0].invoice_no;
      await call('PUT', `/api/sales-invoices/${s2}/confirmed`, { ...body(r, 30, '2026-12-10'), invoiceNo: no }, 200);
      near(await cogs() - before, 360, 'التعديل يدمج الفرق في قيد الفاتورة');
      await price(it, 4.5);
      near(await cogs() - before, 405);
      await call('POST', `/api/sales-invoices/${s1}/void`, {}, 200);
      near(await cogs() - before, 135);
      await call('POST', `/api/sales-invoices/${s2}/void`, {}, 200);
      near(await cogs() - before, 0);
      await price(it, 5);
      near(await cogs() - before, 0, 'الفاتورة الملغاة لا تتأثر');
    });

    await t.test('السعر الحقيقي يغلب: يدوي أو فاتورة شراء، ويصل الفرق إلى المباع والمصبوغ، ثم لا يمسه السعر العام', async () => {
      const it = await newItem('B4'), before = await cogs();
      await price(it, 2);
      const raw = await roll(100, { item: it }), part = await roll(100, { item: it });
      const d = await dye([raw], 100, it), dyed = await d.receive();
      await d.bill(0.5);
      const s1 = await sale(part, 40), s2 = await sale(dyed, 10);
      const { replaceGeneralBase } = await import('../services/purchaseRollCostService.js');
      const c = await pool.connect();
      try { await replaceGeneralBase(c, co, raw, 2.3, 'USD', user); await replaceGeneralBase(c, co, dyed, 9, 'USD', user); } finally { c.release(); }
      assert.deepEqual([(await rollRow(raw)).cost, (await rollRow(dyed)).cost, (await rollRow(dyed)).gitem, (await saleLine(s2)).total], [2.3, 2.8, null, 28]);
      await call('PUT', `/api/inventory/rolls/${part}`, { unitCost: 2, currencyCode: 'USD', notes: 'x' }, 200);
      assert.equal((await rollRow(part)).gitem, it, 'إعادة حفظ الرقم نفسه ليست تسعيراً');
      await call('PUT', `/api/inventory/rolls/${part}`, { unitCost: 2.5, currencyCode: 'USD' }, 200);
      assert.deepEqual([(await rollRow(part)).cost, (await rollRow(part)).gitem, (await saleLine(s1)).total], [2.5, null, 100]);
      near(await cogs() - before, 128);
      await price(it, 7);
      assert.deepEqual([(await rollRow(raw)).cost, (await rollRow(dyed)).cost, (await rollRow(part)).cost], [2.3, 2.8, 2.5]);
      near(await cogs() - before, 128);
    });

    await t.test('فاتورة شراء بلا سعر ثم سُعّرت، وفاتورة بسعر: الفاتورة تغلب ولا دين بالسعر العام', async () => {
      const it = await newItem('B5');
      await price(it, 2);
      const supplier = await id("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S9','مورد')", [co]);
      const buy = async (rollId: string | null, unitPrice: number) => {
        const total = 100 * unitPrice;
        const inv = (await call('POST', '/api/purchase-invoices', { invoiceNo: 'AUTO', invoiceDate: '2026-12-05', supplierId: supplier, warehouseId: wh, currencyCode: 'USD', subtotal: total, discountTotal: 0, taxTotal: 0, totalAmount: total, paidAmount: 0, remainingAmount: total, confirm: true,
          lines: [{ ...(rollId ? { fabricRollId: rollId, fabricItemId: it } : { metadata: { materialName: 'B5', designCode: 'B5' } }), warehouseId: wh, description: 'B5', quantity: 100, unit: 'meter', unitPrice, lineTotal: total }] }, 201)).data.id as string;
        const l = (await q('SELECT id, fabric_roll_id AS roll FROM purchase_invoice_lines WHERE invoice_id=$1', [inv]))[0];
        return { inv, line: l.id as string, roll: l.roll as string };
      };
      const direct = await buy(null, 3);
      assert.deepEqual([(await rollRow(direct.roll)).cost, (await rollRow(direct.roll)).gitem], [3, null]);
      const early = await roll(100, { item: it }), s1 = await sale(early, 40);
      assert.equal((await saleLine(s1)).total, 80);
      const free = await buy(early, 0);
      assert.deepEqual([(await rollRow(early)).cost, (await rollRow(early)).gitem], [2, it], 'فاتورة بلا سعر لا تمحو السعر العام');
      await call('PUT', `/api/purchase-invoices/${free.inv}/prices`, { lines: [{ lineId: free.line, unitPrice: 2.5 }] }, 200);
      assert.deepEqual([(await rollRow(early)).cost, (await rollRow(early)).gitem, (await saleLine(s1)).total], [2.5, null, 100], 'سعر الفاتورة وصل إلى المباع');
      const bulk = await roll(10, { item: it });
      await q("UPDATE fabric_rolls SET batch_no='BT1', supplier_id=$2 WHERE id=$1", [bulk, supplier]);
      const fin = await call('POST', '/api/inventory/rolls/bulk-pricing/finalize-purchase', { batchTag: 'BT1', supplierId: supplier });
      assert.equal(fin.status, 400, `السعر العام ليس سعر المورد: ${fin.raw}`);
      await call('PATCH', '/api/inventory/rolls/bulk-pricing', { itemId: it, unitCost: 2.4, batchTag: 'BT1' }, 200);
      assert.deepEqual([(await rollRow(bulk)).cost, (await rollRow(bulk)).gitem], [2.4, null]);
    });

    await t.test('إنتاج داخلي: السعر العام مؤقت، والتكلفة الفعلية تحل محله على المباع والباقي', async () => {
      const it = await newItem('B6'), before = await cogs();
      const a = await roll(100, { item: it }), b = await roll(100, { item: it });
      const w = await order([a, b], 300);
      const s0 = await sale(a, 20); // قبل السعر
      await price(it, 2);
      const s1 = await sale(a, 30);
      assert.deepEqual([(await saleLine(s0)).total, (await saleLine(s1)).total], [40, 60]);
      await doReturn(s1, a, 10);
      near(await cogs() - before, 80);
      await finalize(w);
      assert.deepEqual([(await rollRow(a)).cost, (await rollRow(b)).cost, (await rollRow(b)).gitem], [1.5, 1.5, null]);
      assert.deepEqual([(await saleLine(s0)).total, (await saleLine(s1)).total], [30, 45]);
      near(await cogs() - before, 60, '40 م صافي × 1.5');
      await price(it, 9);
      near(await cogs() - before, 60);
    });

    await t.test('الشهر المقفل: الفاتورة لا تتغير والفرق بتاريخ اليوم', async () => {
      const it = await newItem('B7'), before = await cogs();
      await price(it, 2);
      const r = await roll(100, { item: it }), s = await sale(r, 50, '2026-11-10');
      await call('PUT', '/api/accounting-period-lock', { lockedThrough: '2026-11-30', reason: 'إقفال نوفمبر' }, 200);
      await price(it, 3);
      assert.equal((await saleLine(s)).total, 100);
      await price(it, 3.5);
      assert.equal((await saleLine(s)).total, 100);
      const adj = await adjustments(s);
      assert.deepEqual(adj.map((a) => [a.amount, a.updated]), [[50, false], [25, false]]);
      assert.ok(adj.every((a) => a.date > '2026-11-30'));
      near(await cogs() - before, 175);
      await call('PUT', '/api/accounting-period-lock', { lockedThrough: null, reason: 'فتح' });
      await price(it, 4);
      assert.equal((await saleLine(s)).total, 200, 'بعد فتح الشهر يلحق السطر بالسعر');
      near(await cogs() - before, 200);
    });

    await t.test('متر وكيلو منفصلان، والفروع منفصلة بعملاتها، والتكلفة لمن يراها فقط', async () => {
      const it = await newItem('B8'), m = await roll(10, { item: it }), k = await roll(10, { item: it, kg: true });
      await price(it, 2);
      assert.deepEqual([(await rollRow(m)).cost, (await rollRow(k)).cost], [2, null]);
      await price(it, 8, 'KG');
      assert.deepEqual([(await rollRow(m)).cost, (await rollRow(k)).cost], [2, 8]);
      const eg = await id("INSERT INTO companies(code,name,is_active) VALUES ('EG','مصر',true)", []);
      const egItem = await id("INSERT INTO fabric_items(company_id,internal_code,name) VALUES ($1,'B8','B8')", [eg]);
      await price(egItem, 5, 'METER', 404);
      const { setGeneralFabricCost } = await import('../services/generalFabricCostService.js');
      const c = await pool.connect();
      try {
        await c.query("INSERT INTO exchange_rates(company_id,currency_code,rate_to_usd,effective_from) VALUES ($1,'EGP',50,now())", [eg]).catch(() => undefined);
        const r = await setGeneralFabricCost(c, eg, null, { itemId: egItem, basis: 'METER', unitCost: 100 }).catch((e: Error) => e.message);
        assert.ok(typeof r === 'string' ? /EGP/.test(r) : r.currencyCode === 'EGP', JSON.stringify(r));
      } finally { c.release(); }
      assert.equal((await rollRow(m)).cost, 2);
      const list = (await call('GET', '/api/inventory/rolls/general-costs?search=B8', undefined, 200)).data;
      assert.deepEqual([list.currencyCode, list.rows.map((x: { basis: string; unit_cost: number }) => [x.basis, x.unit_cost])], ['USD', [['KG', 8], ['METER', 2]]]);
      const viewer = { authorization: `Bearer ${signAuthToken({ sub: user, companyId: co, username: 'v', role: 'viewer', permissions: ['inventory.view'], isPlatformAdmin: false })}` };
      assert.equal((await app.inject({ method: 'GET', url: '/api/inventory/rolls/general-costs', headers: viewer })).statusCode, 403);
    });

    await t.test('صلاحية التعديل مستقلة: من يرى التكلفة ولا يملكها يُرفض، وتُمنح وتُسحب', async () => {
      const it = await newItem('B10'), CODE = 'p:inventory.general_cost.edit';
      await price(it, 2);
      const r = await roll(10, { item: it });
      const mk = async (name: string, role: string, mode: string) => {
        const uid = await id("INSERT INTO users(company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,'x',$3,true,$4)", [co, name, role, mode]);
        const h = { authorization: `Bearer ${signAuthToken({ sub: uid, companyId: co, username: name, role, permissions: [], isPlatformAdmin: false } as never)}` };
        const send = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) => { const x = await app.inject({ method, url: `/api/inventory/rolls${path}`, headers: h, payload: payload as never }); return { status: x.statusCode, body: x.json() }; };
        const set = async (unitCost: number) => (await send('POST', '/general-costs/set', { itemId: it, basis: 'METER', unitCost })).status;
        const list = async () => { const x = await send('GET', '/general-costs?search=B10'); return x.status === 200 ? x.body.data.canEdit as boolean : x.status; };
        const grant = (codes: string[]) => call('PUT', `/api/system/users/${uid}/permissions`, { mode: 'CUSTOM', codes }, 200);
        return { send, set, list, grant };
      };
      const acc = await mk('acc', 'accountant', 'ROLE'), mgr = await mk('mgr', 'manager', 'ROLE'), cust = await mk('cst', 'inventory', 'CUSTOM');
      assert.deepEqual([await acc.list(), await acc.set(2.1)], [true, 200]);
      assert.deepEqual([await mgr.list(), await mgr.set(9)], [false, 403], 'المدير التشغيلي يرى ولا يعدّل');
      const see = ['p:inventory.rolls.view', 'p:inventory.rolls.create', 'p:inventory.rolls.edit', 'p:purchases.invoices.price'];
      await cust.grant(see);
      assert.deepEqual([await cust.list(), await cust.set(9)], [false, 403], 'رؤية التكلفة وإنشاء الأتواب لا يكفيان');
      assert.equal((await cust.send('PUT', `/${r}`, { unitCost: 9 })).status, 403, 'ولا من شاشة التوب');
      assert.equal((await cust.send('PATCH', '/bulk-pricing', { itemId: it, unitCost: 9 })).status, 403, 'ولا من التسعير الجماعي');
      assert.equal((await rollRow(r)).cost, 2.1);
      await cust.grant([CODE]);
      assert.deepEqual([await cust.list(), await cust.set(2.2)], [true, 200], 'الصلاحية وحدها تكفي للشاشة');
      await cust.grant(see);
      assert.equal(await cust.set(9), 403);
      assert.equal((await rollRow(r)).cost, 2.2);
      await q("DELETE FROM role_permissions WHERE permission_id=(SELECT id FROM permissions WHERE code='inventory.general_cost') AND role_id=(SELECT id FROM roles WHERE code='accountant')");
      await q(await readFile(new URL('322_general_fabric_cost.sql', dir), 'utf8'));
      assert.equal(await acc.set(9), 403, 'إعادة الترحيل لا تعيد ما سُحب');
    });

    await t.test('بيع أو توب جديد مع تعديل السعر في اللحظة نفسها: لا يضيع فرق ولا يتكرر', async () => {
      for (let i = 0; i < 4; i++) {
        const it = await newItem(`C${i}`);
        await price(it, 2);
        const r = await roll(100, { item: it }), before = await cogs();
        const [inv, , fresh] = await Promise.all([sale(r, 50), price(it, 3), pool.query("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,$2,$3,$4,10,'AVAILABLE') RETURNING id", [co, `X${i}`, it, wh])]);
        assert.deepEqual([(await saleLine(inv)).total, (await rollRow(r)).cost, (await rollRow(fresh.rows[0].id)).cost], [150, 3, 3]);
        near(await cogs() - before, 150);
      }
      const u = await q('SELECT je.id FROM journal_entries je JOIN journal_lines jl ON jl.entry_id=je.id WHERE je.company_id=$1 GROUP BY je.id HAVING SUM(jl.debit)<>SUM(jl.credit)', [co]);
      assert.equal(u.length, 0, 'كل القيود متوازنة');
    });
  } finally {
    await app.close();
    setPoolOverrideForTests(null as never);
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await admin.end();
  }
});
