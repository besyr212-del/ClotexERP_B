import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** C-045: بيع رولات الإنتاج قبل اعتماد تكلفتها، ووصول التكلفة إلى المباع مرة واحدة، والإرسال للمصبغة بعد الاعتماد بلا تكرار الأجرة. */
test('C-045: sell before production cost, late COGS once, dispatch after closure', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const schema = 'c045_' + randomUUID().replaceAll('-', '');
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
    await setCompanyActivationStatus(admin as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C045' } as never);
    setPoolOverrideForTests(pool as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const headers = { authorization: `Bearer ${signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false })}` };
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, status?: number) => {
      const r = await app.inject({ method, url: path, headers, payload: payload as never });
      if (status) assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return { status: r.statusCode, raw: r.body, ...r.json() };
    };

    let n = 0;
    const roll = async (m: number, extra: { cutFrom?: string; cost?: number } = {}) => id(
      "INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status,cut_from_roll_id,unit_cost,currency_code) VALUES ($1,$2,$3,$4,$5,'AVAILABLE',$6,$7,$8)",
      [co, `P${++n}`, item, wh, m, extra.cutFrom ?? null, extra.cost ?? null, extra.cost ? 'USD' : null]);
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
    const lineOf = (r: string, m: number, price = 5) => ({ fabricRollId: r, fabricItemId: item, warehouseId: wh, description: 'بيع', quantity: m, unit: 'meter', unitPrice: price, lineTotal: m * price });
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
    const late = async () => (await q("SELECT count(*)::int AS n FROM journal_entries WHERE company_id=$1 AND source_type='LATE_COGS'", [co]))[0].n as number;
    const rollRow = async (r: string) => (await q('SELECT length_m::float AS len, status, unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [r]))[0];

    const p1 = await roll(100, { cost: 0.5 }), p2 = await roll(100), p3 = await roll(100);
    const A = await order([p1, p2, p3], 600);
    let s1 = '', s2 = '', s3 = '', cutInv = '', ret1 = '';

    await t.test('البيع والقص والحجز والمرتجع قبل التكلفة: بلا تكلفة بعد، لا ربح كامل ولا قيد تكلفة', async () => {
      s1 = await sale(p1, 60);
      const l = await saleLine(s1);
      assert.deepEqual([l.cost_missing, l.cost_source, l.total], [true, 'MISSING', null], 'أجرة ناقصة على الرول (0.5) ليست تكلفته');
      const cut = await call('POST', '/api/inventory/rolls/cut', { originalRollId: p1, cutLengthM: 20, customerId: cust, deferPricing: true, currencyCode: 'USD' });
      assert.ok(cut.status < 300, cut.raw);
      cutInv = (await call('POST', `/api/inventory/rolls/cut/${cut.data.cutLogId}/price`, { unitPrice: 5, currencyCode: 'USD', invoiceDate: '2026-12-11' })).data.invoice.id;
      assert.equal((await saleLine(cutInv)).cost_missing, true);
      ret1 = await doReturn(s1, p1, 10);
      s2 = await sale(p2, 100, '2026-11-10');
      s3 = await sale(p3, 40);
      const hold = await call('POST', '/api/stock-reservations', { customerId: cust, rollIds: [p3] });
      assert.ok(hold.status < 300, hold.raw);
      assert.equal(await cogs(), 0);
      assert.deepEqual([(await rollRow(p1)).len, (await rollRow(p2)).status, (await rollRow(p3)).status], [30, 'SOLD', 'RESERVED']);

      const rep = (await call('GET', '/api/reports/financial/profit-details?fromDate=2026-11-01&toDate=2026-12-31', undefined, 200)).report;
      assert.equal(rep.rows.length, 4);
      for (const r of rep.rows) assert.deepEqual([r.gross_profit, r.cost_quality_label], [null, 'بلا تكلفة بعد']);
      assert.equal(rep.totals.gross_profit, '0.00', 'ثمن البيع ليس ربحاً');
      const byLine = (await call('GET', '/api/reports/financial/profit-details?detailLevel=line&fromDate=2026-11-01&toDate=2026-12-31', undefined, 200)).report;
      assert.ok(byLine.rows.length === 4 && byLine.rows.every((r: { gross_profit: unknown }) => r.gross_profit === null));
      const mar = (await call('GET', '/api/reports/sales/margins', undefined, 200)).report;
      assert.deepEqual([Number(mar.totals.margin), Number(mar.totals.uncosted)], [0, 1050], '220 م مباعة ناقص 10 راجعة × 5');
      const inc = await call('GET', '/api/accounting-reports/income-statement?fromDate=2026-11-01&toDate=2026-12-31', undefined, 200);
      assert.match(inc.raw, /4 من 4 فاتورة مبيعات كلها أو بعض بنودها بلا تكلفة بعد/);
    });

    await t.test('تقرير الأمر قبل الاعتماد: المباع يدخل في كمية الناتج وتكلفة المتر', async () => {
      const r = await call('GET', `/api/manufacturing/costing/${A}`, undefined, 200);
      assert.deepEqual([r.data.acceptedLengthM, r.data.unitCostUsd], [300, 2], 'المباع يدخل في كمية الناتج');
    });

    await t.test('اعتماد التكلفة يصل إلى المباع والمتبقي مرة واحدة، والشهر المقفل لا يُمس', async () => {
      await call('PUT', '/api/accounting-period-lock', { lockedThrough: '2026-11-30', reason: 'إقفال نوفمبر' }, 200);
      await finalize(A);
      for (const [inv, total] of [[s1, 120], [cutInv, 40], [s2, 200], [s3, 80]] as const) {
        const l = await saleLine(inv);
        assert.deepEqual([l.cost_missing, l.cost_source, l.uc, l.total], [false, 'FABRIC_ROLL_AT_CONFIRMATION', 2, total]);
      }
      assert.equal(await cogs(), 420, '120+40+200+80 ناقص مرتجع 20');
      assert.equal(await late(), 5);
      assert.deepEqual([(await rollRow(p1)).cost, (await rollRow(p2)).cost, (await rollRow(p3)).cost], [2, 2, 2]);
      assert.equal(await cogs() + 2 * (30 + 60), 600, 'المباع + المتبقي = تكلفة الأمر كاملة');
      const dates = await q("SELECT source_id, entry_date::text AS d FROM journal_entries WHERE company_id=$1 AND source_type='LATE_COGS'", [co]);
      const dateOf = async (inv: string) => { const l = (await saleLine(inv)).id; return dates.find((x) => x.source_id === l)!.d as string; };
      assert.equal(await dateOf(s1), '2026-12-10');
      assert.ok(await dateOf(s2) > '2026-11-30', 'فاتورة بشهر مقفل: القيد بتاريخ اليوم');
      await finalize(A);
      assert.deepEqual([await cogs(), await late()], [420, 5], 'إعادة الاعتماد لا تكرر شيئاً');
      assert.equal((await q('SELECT SUM(allocated_usd)::float AS s FROM manufacturing_cost_allocations WHERE work_order_id=$1', [A]))[0].s, 600);
      const rep = (await call('GET', '/api/reports/financial/profit-details?fromDate=2026-11-01&toDate=2026-12-31', undefined, 200)).report;
      assert.equal(rep.totals.missing_cost_count, 0);
      assert.equal(rep.totals.gross_profit, '630.00', '1050 مبيعات صافية ناقص 420');
      const inc = await call('GET', '/api/accounting-reports/income-statement?fromDate=2026-11-01&toDate=2026-12-31');
      assert.doesNotMatch(inc.raw, /بلا تكلفة بعد/);
      const src = await call('GET', `/api/accounting-reports/entry/${(await q("SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='LATE_COGS' AND source_id=$2", [co, (await saleLine(s1)).id]))[0].id}`, undefined, 200);
      assert.equal(src.data.summary.openPath, `/invoices/sales/${s1}/edit`);
    });

    await t.test('بعد الاعتماد: مرتجع وإلغاء مرتجع وتعديل وإلغاء فاتورة، والتكلفة صحيحة كل مرة', async () => {
      const ret2 = await doReturn(s1, p1, 5);
      assert.equal(await cogs(), 410);
      await call('PATCH', `/api/returns/${ret2}/cancel`, { cancellationReason: 'اختبار' }, 200);
      await call('PATCH', `/api/returns/${ret1}/cancel`, { cancellationReason: 'اختبار' }, 200);
      assert.equal(await cogs(), 440, 'أُلغي المرتجع الأول فعُكس قيده المتأخر');
      const hold = (await q("SELECT id FROM stock_reservations WHERE company_id=$1 LIMIT 1", [co]))[0].id;
      await call('POST', `/api/stock-reservations/${hold}/cancel`, { reason: 'اختبار' });
      const no = (await q('SELECT invoice_no FROM sales_invoices WHERE id=$1', [s3]))[0].invoice_no;
      await call('PUT', `/api/sales-invoices/${s3}/confirmed`, { ...body(p3, 50, '2026-12-10'), invoiceNo: no }, 200);
      assert.equal(await cogs(), 460, '40 م صارت 50 م: +20 فقط بلا تكرار');
      await call('POST', `/api/sales-invoices/${s1}/void`, {}, 200);
      assert.equal(await cogs(), 340, 'إلغاء الفاتورة يعكس تكلفتها المتأخرة كاملة');
      assert.equal((await rollRow(p1)).len, 80);
      const u = await q('SELECT je.id FROM journal_entries je JOIN journal_lines jl ON jl.entry_id=je.id WHERE je.company_id=$1 GROUP BY je.id HAVING SUM(jl.debit)<>SUM(jl.credit)', [co]);
      assert.equal(u.length, 0, 'كل القيود متوازنة');
    });

    await t.test('قطعة مخزون مقصوصة من رول إنتاج ثم مباعة قبل التكلفة: تتبع أمرها', async () => {
      const parent = await roll(70), child = await roll(30, { cutFrom: parent });
      const B = await order([parent], 100);
      const inv = await sale(child, 30);
      assert.equal((await saleLine(inv)).cost_missing, true);
      // معتمد + غير معتمد في مهمة واحدة مرفوض
      const mixed = await call('POST', '/api/external-jobs/processing', { supplierId: sup, fabricStage: 'RAW', sourceWarehouseId: wh, rollIds: [p1, parent], services: [{ serviceId: svc, quantity: 150, basis: 'METER' }] });
      assert.equal(mixed.status, 400, mixed.raw);
      assert.match(mixed.message, /افصل رولات الإنتاج المعتمدة/);
      await finalize(B);
      assert.deepEqual([(await saleLine(inv)).total, (await rollRow(parent)).cost], [30, 1]);
      assert.equal(await cogs(), 370);
    });

    await t.test('بيع واعتماد تكلفة في اللحظة نفسها: التكلفة تصل مرة واحدة أياً كان الأسبق', async () => {
      for (let i = 0; i < 4; i++) {
        const r = await roll(100), W = await order([r], 100), before = await cogs();
        const [inv] = await Promise.all([sale(r, 50), finalize(W)]);
        assert.deepEqual([(await saleLine(inv)).total, await cogs() - before], [50, 50]);
      }
    });

    await t.test('الإرسال للمصبغة بعد اعتماد التكلفة: الأجرة على الرول مرة واحدة، وتكلفة الأمر لا تتغير', async () => {
      for (const traceabilityOnly of [false, true]) {
        const r = traceabilityOnly ? p3 : p1, len = (await rollRow(r)).len as number;
        const job = (await call('POST', '/api/external-jobs/processing', { supplierId: sup, fabricStage: 'RAW', sourceWarehouseId: wh, rollIds: [r], traceabilityOnly, services: [{ serviceId: svc, quantity: len, basis: 'METER' }] }, 201)).data.id as string;
        assert.equal((await q('SELECT 1 FROM manufacturing_external_links WHERE job_id=$1 UNION ALL SELECT 1 FROM manufacturing_external_cost_shares WHERE job_id=$1', [job])).length, 0, 'لا تعود الأجرة إلى أمر معتمد');
        const jsvc = (await q('SELECT id FROM external_job_services WHERE job_id=$1', [job]))[0].id;
        await call('POST', `/api/external-jobs/${job}/lifecycle/returns`, { requestId: randomUUID(), destinationWarehouseId: wh, dyePaperNo: 'D1', completedServiceIds: [], lines: [{ itemId: item, lengthM: len, serviceIds: [jsvc] }] }, 200);
        await call('POST', `/api/external-jobs/${job}/lifecycle/inventory-complete`, {}, 200);
        const dyed = (await q('SELECT result_roll_id AS id FROM external_job_return_lines WHERE job_id=$1', [job]))[0].id as string;
        assert.equal((await rollRow(dyed)).cost, 2, 'الرول الراجع يرث تكلفة الإنتاج');
        const bl = (await call('GET', `/api/external-billing/lines?supplierId=${sup}`, undefined, 200)).data.find((x: { job_id: string }) => x.job_id === job);
        assert.ok(bl, 'الأجرة متاحة في فوترة المصنعية');
        await call('POST', '/api/external-billing/lines/price', { lines: [{ id: bl.id, unitPrice: 0.5, currencyCode: 'USD' }] }, 200);
        await call('POST', '/api/external-billing/invoices', { supplierId: sup, supplierInvoiceNo: `F-${job}`, supplierInvoiceDate: '2026-12-20', lineIds: [bl.id] }, 201);
        assert.equal((await rollRow(dyed)).cost, 2.5);
        const inv = await sale(dyed, 10, '2026-12-21');
        assert.deepEqual([(await saleLine(inv)).cost_missing, (await saleLine(inv)).total], [false, 25]);
      }
      const r = (await call('GET', `/api/manufacturing/costing/${A}`, undefined, 200)).data;
      assert.deepEqual([r.totalUsd, r.unitCostUsd], [600, 2]);
    });
  } finally {
    await app.close();
    setPoolOverrideForTests(null as never);
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await admin.end();
  }
});
