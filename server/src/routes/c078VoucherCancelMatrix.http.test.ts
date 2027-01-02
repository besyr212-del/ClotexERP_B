import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openVoucherBranches } from '../scripts/testkit/voucherBranch.js';

test('C-076 وC-078 وC-081: إلغاء السند بكل الحالات، والتصحيح، وتعديل المسودة، ووسائل الدفع', { skip: LOCAL_TESTS_OFF }, async (t) => {
  const { q, pool, branch, close } = await openVoucherBranches();
  try {
    const eg = await branch('EG', 'EGP', { cash: 1000, bank: 5000, wallet: 500 });
    const { getCustomerStatementByCurrency, getSupplierStatementByCurrency } = await import('../services/partyStatementService.js');
    await eg.debt('sale', 'SI1', 20000);
    await eg.debt('purchase', 'PI1', 20000);

    const balances = async () => Object.fromEntries((await q('SELECT account_kind k, SUM(current_balance)::float8 b FROM cashboxes WHERE company_id=$1 GROUP BY 1', [eg.co])).map((x) => [x.k, x.b]));
    /** كل رقم يجب أن يعود كما كان، أو ألا يتغير عند الرفض. */
    const numbers = async () => ({
      boxes: await balances(),
      customer: (await getCustomerStatementByCurrency(eg.co, eg.customer, {})).byCurrency.map((x) => [x.currency, x.totals.closingBalance]),
      supplier: (await getSupplierStatementByCurrency(eg.co, eg.supplier, {})).byCurrency.map((x) => [x.currency, x.totals.closingBalance]),
      ledger: await q("SELECT ga.code, jl.currency_code c, COALESCE(jl.party_id::text,'') p, SUM(jl.debit-jl.credit)::float8 v FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 GROUP BY 1,2,3 HAVING abs(SUM(jl.debit-jl.credit))>0.001 ORDER BY 1,2,3", [eg.co]),
      invoices: await q("SELECT invoice_no, paid_amount::float8 p, remaining_amount::float8 r, payment_status s FROM sales_invoices WHERE company_id=$1 AND document_status='CONFIRMED' UNION ALL SELECT invoice_no, paid_amount::float8, remaining_amount::float8, payment_status FROM purchase_invoices WHERE company_id=$1 AND document_status='CONFIRMED' ORDER BY 1", [eg.co]),
    });
    const healthy = async () => {
      assert.deepEqual(await q('SELECT currency_code FROM journal_lines GROUP BY 1 HAVING abs(SUM(debit-credit)) > 0.001'), [], 'ميزان المراجعة');
      assert.deepEqual(await q(`SELECT c.name FROM cashboxes c WHERE c.company_id=$1 AND abs(c.current_balance - c.opening_balance - COALESCE((SELECT SUM(CASE WHEN m.direction='IN' THEN m.amount ELSE -m.amount END) FROM cashbox_movements m WHERE m.cashbox_id=c.id),0)) > 0.001`, [eg.co]), [], 'رصيد الصندوق = مجموع حركاته');
    };
    const preview = (id: string) => eg.admin.call('GET', `/api/vouchers/${id}/cancel-preview`);
    const box = (kind: string, rows: Array<{ id: string; after: number }>) => rows.find((r) => r.id === (eg.box as Record<string, string>)[kind])?.after;
    /** يُلغى، وكل رقم يعود كما كان قبل السند، والمعاينة تساوي ما صار فعلاً. */
    const reverts = async (name: string, make: () => Promise<{ id: string }>) => {
      const before = await numbers();
      const v = await make();
      const p = await preview(v.id);
      assert.equal(p.block, null, name);
      const r = await eg.cancel(v.id, `سبب ${name}`);
      assert.equal(r.statusCode, 200, `${name}: ${r.body}`);
      assert.deepEqual(await numbers(), before, name);
      for (const b of p.cashboxes) assert.equal((await q('SELECT current_balance::float8 b FROM cashboxes WHERE id=$1', [b.id]))[0].b, b.after, `${name}: المعاينة`);
      if (p.party) {
        const row = (await eg.admin.call('GET', `/api/vouchers/${v.id}`)).party_balance.rows[0];
        assert.equal(p.party.find((x: { currency: string }) => x.currency === 'EGP').after, row.now, `${name}: معاينة الطرف`);
      }
      await healthy();
      return { v, p };
    };
    /** مرفوض، ولا يتغير أي رقم ولا حالة شيك. */
    const refuses = async (name: string, id: string, match: RegExp, checkId?: string) => {
      const state = async () => [await numbers(), await q('SELECT id, status FROM checks WHERE company_id=$1 ORDER BY id', [eg.co]), await q('SELECT status FROM vouchers WHERE id=$1', [id]), await q('SELECT count(*) FROM cashbox_movements')];
      const before = await state();
      const p = await preview(id);
      assert.match(p.block.message, match, name);
      if (checkId) assert.equal(p.block.checkId, checkId, name);
      const r = await eg.cancel(id);
      assert.ok(r.statusCode >= 400 && r.statusCode < 500, `${name}: ${r.statusCode}`);
      assert.equal(r.json().error?.message ?? r.json().message, p.block.message, 'الرسالة نفسها في المعاينة والإلغاء');
      assert.deepEqual(await state(), before, name);
    };
    const line = (kind: 'cash' | 'bank' | 'wallet', amount: number, extra = {}) => ({ cashboxId: eg.box[kind], paymentMethod: kind.toUpperCase(), amount, ...extra });
    let seq = 0;
    const newCheck = (amount: number) => ({ paymentMethod: 'CHECK', amount, checkDetails: { checkNo: `K${++seq}`, bankName: 'بنك', dueDate: '2027-03-01' } });
    const checksOf = async (id: string) => (await q('SELECT check_id FROM voucher_lines WHERE voucher_id=$1 AND check_id IS NOT NULL ORDER BY sort_order', [id])).map((x) => x.check_id as string);
    const receive = async (amounts: number[], extraLines: object[] = []) => {
      const lines = [...extraLines, ...amounts.map(newCheck)] as Array<{ amount: number }>;
      const v = await eg.posted('RECEIPT', lines.reduce((s, l) => s + l.amount, 0), { lines });
      return { id: v.id, checks: await checksOf(v.id) };
    };
    const pay = async (checks: Array<[string, number]>, extraLines: object[] = []) => {
      const lines = [...extraLines, ...checks.map(([checkId, amount]) => ({ paymentMethod: 'CHECK', amount, checkId }))] as Array<{ amount: number }>;
      return eg.posted('PAYMENT', lines.reduce((s, l) => s + l.amount, 0), { lines });
    };
    const move = (check: string, action: string, body: object = {}) => eg.admin.call('POST', `/api/checks/${check}/${action}`, body);
    const checkStatus = async (id: string) => (await q('SELECT status FROM checks WHERE id=$1', [id]))[0].status;

    await t.test('1) المسودة: تُلغى بلا أي أثر', async () => {
      for (const type of ['RECEIPT', 'PAYMENT'] as const) {
        const { p } = await reverts(`مسودة ${type}`, () => eg.voucher(type, 50));
        assert.deepEqual([p.cashboxes, p.party, p.checks], [[], null, []]);
      }
    });
    await t.test('2 و3) نقدي وبنك ومحفظة كل وحده، ثم مختلط', async () => {
      for (const type of ['RECEIPT', 'PAYMENT'] as const) {
        for (const kind of ['cash', 'bank', 'wallet'] as const) await reverts(`${type} ${kind}`, () => eg.posted(type, 40, { cashboxId: eg.box[kind] }));
        const start = await balances();
        const { p } = await reverts(`${type} مختلط`, () => eg.posted(type, 300, { lines: [line('cash', 100), line('bank', 200)] }));
        assert.deepEqual([box('cash', p.cashboxes), box('bank', p.cashboxes)], [start.CASH, start.BANK]);
      }
    });
    await t.test('4) مربوط بفاتورة: يعود المتبقي', async () => {
      const sale = await reverts('فاتورة بيع', () => eg.posted('RECEIPT', 300, { referenceDocumentType: 'SALE_INVOICE', referenceDocumentNo: 'SI1' }));
      assert.deepEqual(sale.p.invoice, { no: 'SI1', currency: 'EGP', before: 19700, after: 20000 });
      const buy = await reverts('فاتورة شراء', () => eg.posted('PAYMENT', 250, { referenceDocumentType: 'PURCHASE_INVOICE', referenceDocumentNo: 'PI1' }));
      assert.deepEqual(buy.p.invoice, { no: 'PI1', currency: 'EGP', before: 19750, after: 20000 });
    });
    await t.test('5) تحويل عملة اختياري', async () => { await reverts('تحويل', () => eg.posted('RECEIPT', 480, { convertToCurrencyCode: 'USD', convertRate: 0.02 })); });

    await t.test('6) سند قبض بشيك: مستلم يُلغى، وما تحرّك مرفوض', async () => {
      let mine = '';
      const { p } = await reverts('شيك مستلم', async () => { const r = await receive([300]); mine = r.checks[0]; return r; });
      assert.deepEqual(p.checks.map((c: { status: string; nextStatus: string }) => [c.status, c.nextStatus]), [['RECEIVED', 'CANCELLED']]);
      assert.equal(await checkStatus(mine), 'CANCELLED');
      for (const [name, steps] of [['مودَع', ['deposit']], ['محصّل', ['deposit', 'clear']], ['مرتجع', ['return']]] as const) {
        const r = await receive([70]);
        for (const s of steps) await move(r.checks[0], s, s === 'deposit' ? { bankCashboxId: eg.box.bank } : {});
        await refuses(name, r.id, /خزينة الشيكات/, r.checks[0]);
      }
      const r = await receive([80]);
      await pay([[r.checks[0], 80]]);
      await refuses('مظهّر لمورد', r.id, /خزينة الشيكات/, r.checks[0]);
    });
    await t.test('7 و8) سند دفع بشيك مظهّر', async () => {
      const r = await receive([500]);
      const { v: first, p } = await reverts('ما زال عند المورد', () => pay([[r.checks[0], 500]]));
      assert.deepEqual(p.checks.map((c: { nextStatus: string }) => c.nextStatus), ['RECEIVED']);
      assert.equal(await checkStatus(r.checks[0]), 'RECEIVED');
      const second = await pay([[r.checks[0], 500]]);
      await refuses('ملغى مسبقاً', first.id, /ملغى مسبقاً/);
      assert.equal((await q('SELECT vl.voucher_id v FROM checks c JOIN voucher_lines vl ON vl.id=c.used_in_voucher_line_id WHERE c.id=$1', [r.checks[0]]))[0].v, second.id, 'الشيك مع السند الجديد');
      await move(r.checks[0], 'return');
      await refuses('مظهّر ارتجع', second.id, /مرتجع/, r.checks[0]);
      const c = await receive([90]);
      const paid = await pay([[c.checks[0], 90]]);
      await move(c.checks[0], 'clear');
      await refuses('مظهّر حُصّل لدى المورد', paid.id, /محصّل/, c.checks[0]);
    });
    await t.test('9) عدة شيكات تغيّر واحد منها: مرفوض كله', async () => {
      const many = await receive([10, 20, 30]);
      await move(many.checks[1], 'deposit', { bankCashboxId: eg.box.bank });
      await refuses('ثلاثة شيكات', many.id, /K\d+/, many.checks[1]);
      const mixed = await receive([60], [line('cash', 40)]);
      await move(mixed.checks[0], 'return');
      await refuses('نقدي وشيك', mixed.id, /K\d+/, mixed.checks[0]);
      const source = await receive([11, 12]);
      const out = await pay([[source.checks[0], 11], [source.checks[1], 12]], [line('cash', 5)]);
      await move(source.checks[0], 'return');
      await refuses('دفع نقدي وشيكان', out.id, /مرتجع/, source.checks[0]);
    });
    await t.test('10) الإلغاء مرتين معاً: عكس واحد', async () => {
      const before = await numbers();
      const v = await eg.posted('RECEIPT', 77);
      const results = await Promise.all([eg.cancel(v.id), eg.cancel(v.id), eg.cancel(v.id)]);
      assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 400, 400]);
      assert.deepEqual(await numbers(), before);
      assert.equal((await q("SELECT count(*)::int n FROM cashbox_movements WHERE source_type='VOUCHER_CANCEL' AND source_id=$1", [v.id]))[0].n, 1);
      await healthy();
    });
    await t.test('11) إلغاء الفاتورة المدفوعة يعكس سندها مرة واحدة، وسببه رقمها', async () => {
      const { confirmSalesInvoice, voidSalesInvoice } = await import('../services/salesInvoiceService.js');
      const { confirmPurchaseInvoice, voidPurchaseInvoice } = await import('../services/purchaseInvoiceService.js');
      const inTx = async (fn: (c: any) => Promise<unknown>) => { const c = await pool.connect(); try { await c.query('BEGIN'); await fn(c); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } };
      for (const side of ['sale', 'purchase'] as const) {
        const before = await numbers();
        const id = randomUUID(), no = side === 'sale' ? 'SI77' : 'PI77';
        const [table, party, pid, cost] = side === 'sale' ? ['sales_invoice', 'customer_id', eg.customer, 'unit_price'] : ['purchase_invoice', 'supplier_id', eg.supplier, 'unit_cost'];
        await q(`INSERT INTO ${table}s(id,company_id,invoice_no,${party},invoice_date,document_status,currency_code,total_amount,paid_amount,remaining_amount,exchange_rate_to_usd,usd_converted)
                 VALUES ($1,$2,$3,$4,'2026-12-20','DRAFT','EGP',900,300,600,1,false)`, [id, eg.co, no, pid]);
        await q(`INSERT INTO ${table}_lines(company_id,invoice_id,line_no,description,quantity,unit,${cost},line_total,metadata) VALUES ($1,$2,1,'خدمة',1,'meter',900,900,$3)`, [eg.co, id, JSON.stringify({ statementImport: true })]);
        await inTx((c) => (side === 'sale' ? confirmSalesInvoice : confirmPurchaseInvoice)(c, eg.co, eg.admin.id, id, { cashboxId: eg.box.cash } as never));
        const voucher = (await q(`SELECT payment_voucher_id v FROM ${table}s WHERE id=$1`, [id]))[0].v;
        await inTx((c) => (side === 'sale' ? voidSalesInvoice : voidPurchaseInvoice)(c, eg.co, eg.admin.id, id));
        assert.deepEqual(await numbers(), before, side);
        const trail = await eg.admin.call('GET', `/api/vouchers/${voucher}/audit`);
        assert.match(trail.find((x: { action: string }) => x.action === 'VOUCHER_CANCELLED').reason, new RegExp(no));
        assert.equal((await q("SELECT count(*)::int n FROM cashbox_movements WHERE source_type='VOUCHER_CANCEL' AND source_id=$1", [voucher]))[0].n, 1);
      }
      await healthy();
    });
    await t.test('12) بلا صلاحية، ومن فرع آخر، وبلا سبب: مرفوض', async () => {
      const v = await eg.posted('RECEIPT', 15);
      const before = await numbers();
      const viewer = await eg.as('viewer', 'warehouse', ['p:treasury.vouchers.view', 'p:treasury.vouchers.create']);
      assert.equal((await viewer.raw('PATCH', `/api/vouchers/${v.id}/cancel`, { reason: 'سبب' })).statusCode, 403);
      const seen = await viewer.call('GET', `/api/vouchers/${v.id}/cancel-preview`);
      assert.equal(seen.party, null, 'المعاينة بلا رصيد لمن لا يرى مالية العميل');
      const tr = await branch('TR', 'USD');
      assert.equal((await tr.cancel(v.id)).statusCode, 404);
      assert.equal((await tr.admin.raw('GET', `/api/vouchers/${v.id}/cancel-preview`)).statusCode, 404);
      for (const body of [undefined, {}, { reason: '  ' }, { reason: 'ab' }]) assert.equal((await eg.admin.raw('PATCH', `/api/vouchers/${v.id}/cancel`, body)).statusCode, 400);
      assert.deepEqual(await numbers(), before);
      assert.equal((await eg.cancel(v.id, 'تكرار')).statusCode, 200);
      assert.equal((await eg.admin.call('GET', `/api/vouchers/${v.id}/audit`)).at(-1).reason, 'تكرار');
      // الصندوق بالسالب: المعاينة تظهره، والإلغاء مسموح كاليوم
      const big = await eg.posted('RECEIPT', 900, { cashboxId: eg.box.wallet });
      const start = (await balances()).WALLET;
      await eg.posted('PAYMENT', start - 100, { cashboxId: eg.box.wallet });
      assert.equal(box('wallet', (await preview(big.id)).cashboxes), -800);
      assert.equal((await eg.cancel(big.id)).statusCode, 200);
      await healthy();
    });

    await t.test('التصحيح: سند جديد مرتبط بالملغى، ومرة واحدة', async () => {
      const wrong = await eg.posted('RECEIPT', 120);
      const attempt = (extra: object, who = eg) => who.admin.raw('POST', '/api/vouchers', { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: who.customer, partyName: 'عميل', amount: 210, currencyCode: who === eg ? 'EGP' : 'USD', convertToUsd: who !== eg, cashboxId: who.box.cash, correctsVoucherId: wrong.id, ...extra });
      assert.equal((await attempt({})).statusCode, 400, 'غير ملغى');
      assert.equal((await eg.cancel(wrong.id, 'المبلغ خطأ')).statusCode, 200);
      const sy = await branch('SY', 'USD');
      assert.equal((await attempt({}, sy as never)).statusCode, 400, 'من شركة أخرى');
      const both = await Promise.all([attempt({}), attempt({})]);
      assert.deepEqual(both.map((r) => r.statusCode).sort(), [201, 400], 'طلبان معاً: واحد فقط');
      const fixed = both.find((r) => r.statusCode === 201)!.json().data;
      assert.equal((await attempt({})).statusCode, 400, 'له تصحيح قائم');
      const [old, fresh] = [await eg.admin.call('GET', `/api/vouchers/${wrong.id}`), await eg.admin.call('GET', `/api/vouchers/${fixed.id}`)];
      assert.deepEqual([old.corrected_by_voucher_no, fresh.corrects_voucher_no], [fixed.voucher_no, wrong.voucher_no]);
      assert.equal((await eg.cancel(fixed.id)).statusCode, 200);
      assert.equal((await attempt({})).statusCode, 201, 'بعد إلغاء التصحيح يُفتح غيره');
      // الحقل الجديد في البصمة: المعرّف نفسه مع تصحيح مختلف مرفوض، وبلا حقول جديدة تبقى البصمة كما كانت
      const clientRequestId = randomUUID();
      const body = { clientRequestId, correctsVoucherId: null, amount: 33 };
      assert.equal((await attempt(body)).statusCode, 201);
      assert.equal((await attempt(body)).statusCode, 200);
      assert.equal((await attempt({ ...body, correctsVoucherId: fixed.id })).statusCode, 409);
    });

    await t.test('تعديل المسودة بشيك: الصورة والمنشئ يبقيان، والسجل فيه البنود', async () => {
      const image = `data:image/png;base64,${'A'.repeat(400)}`;
      const body = (checkLine: object, cash: number) => ({ voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: eg.customer, partyName: 'عميل', amount: 100 + cash, currencyCode: 'EGP', convertToUsd: false, lines: [line('cash', cash), checkLine] });
      const details = { checkNo: 'IMG1', bankName: 'بنك', dueDate: '2027-04-01' };
      const d = await eg.admin.call('POST', '/api/vouchers', body({ paymentMethod: 'CHECK', amount: 100, checkDetails: { ...details, imageData: image } }, 50));
      const before = await numbers();
      const loaded = await eg.admin.call('GET', `/api/vouchers/${d.id}`);
      const oldLine = loaded.lines.find((l: { payment_method: string }) => l.payment_method === 'CHECK');
      assert.deepEqual([oldLine.check_has_image, JSON.stringify(loaded).includes(image)], [true, false]);
      const editor = await eg.as('editor');
      await editor.call('PUT', `/api/vouchers/${d.id}`, body({ paymentMethod: 'CHECK', amount: 100, checkDetails: details, keepCheckImageFromLineId: oldLine.id }, 75));
      const stored = async () => (await q("SELECT check_details->>'imageData' i FROM voucher_lines WHERE voucher_id=$1 AND payment_method='CHECK'", [d.id]))[0].i;
      assert.equal(await stored(), image);
      assert.equal((await q('SELECT created_by_user_id u FROM vouchers WHERE id=$1', [d.id]))[0].u, eg.admin.id, 'المنشئ كما هو');
      assert.deepEqual(await numbers(), before, 'لا قيد ولا حركة');
      const edit = (await eg.admin.call('GET', `/api/vouchers/${d.id}/audit`)).find((x: { action: string }) => x.action === 'VOUCHER_UPDATED');
      assert.equal(edit.userName, 'editor');
      const lines = edit.changes.find((c: { field: string }) => c.field === 'paymentLines');
      assert.match(lines.before, /نقدي · الصندوق · 50\.00/);
      assert.match(lines.after, /نقدي · الصندوق · 75\.00 EGP \| شيك · خزينة الشيكات · 100\.00 EGP · شيك IMG1/);
      assert.ok(!JSON.stringify(edit).includes('base64'));
      // معرّف بند من سند آخر لا ينقل صورته
      const other = await eg.admin.call('POST', '/api/vouchers', body({ paymentMethod: 'CHECK', amount: 100, checkDetails: { ...details, checkNo: 'IMG2' } }, 10));
      const stranger = (await q("SELECT id FROM voucher_lines WHERE voucher_id=$1 AND payment_method='CHECK'", [d.id]))[0].id;
      await eg.admin.call('PUT', `/api/vouchers/${other.id}`, body({ paymentMethod: 'CHECK', amount: 100, checkDetails: { ...details, checkNo: 'IMG2' }, keepCheckImageFromLineId: stranger }, 10));
      assert.equal((await q("SELECT check_details->>'imageData' i FROM voucher_lines WHERE voucher_id=$1 AND payment_method='CHECK'", [other.id]))[0].i, null);
      await eg.confirm(d.id);
      assert.equal((await q("SELECT count(*)::int n FROM checks WHERE check_no='IMG1'"))[0].n, 1);
      // طرف غير العميل والمورد يُسجَّل تعديله أيضاً
      const free = await eg.admin.call('POST', '/api/vouchers', { voucherType: 'PAYMENT', partyType: 'OTHER', partyName: 'عامل', amount: 5, currencyCode: 'EGP', convertToUsd: false, cashboxId: eg.box.cash });
      await eg.admin.call('PUT', `/api/vouchers/${free.id}`, { voucherType: 'PAYMENT', partyType: 'OTHER', partyName: 'عامل', amount: 6, currencyCode: 'EGP', convertToUsd: false, cashboxId: eg.box.cash });
      const freeEdit = (await eg.admin.call('GET', `/api/vouchers/${free.id}/audit`)).find((x: { action: string }) => x.action === 'VOUCHER_UPDATED');
      assert.deepEqual(freeEdit.changes.map((c: { field: string }) => c.field).sort(), ['amount', 'paymentLines']);
      assert.equal((await eg.cancel(free.id, 'خطأ كتابة')).statusCode, 200);
      assert.equal((await eg.admin.call('GET', `/api/vouchers/${free.id}/audit`)).at(-1).reason, 'خطأ كتابة');
    });

    await t.test('وسائل الدفع: خزينة الشيكات بلا شيك مرفوضة، وإنستا باي للجنيه على بنك أو محفظة', async () => {
      const base = { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: eg.customer, partyName: 'عميل', amount: 10, currencyCode: 'EGP', convertToUsd: false };
      const status = async (extra: object) => (await eg.admin.raw('POST', '/api/vouchers', { ...base, ...extra })).statusCode;
      assert.equal(await status({ cashboxId: eg.box.checks }), 400, 'في الرأس');
      assert.equal(await status({ lines: [{ cashboxId: eg.box.checks, paymentMethod: 'CASH', amount: 10 }] }), 400, 'بند بلا شيك');
      assert.equal(await status({ voucherType: 'PAYMENT', lines: [{ cashboxId: eg.box.checks, paymentMethod: 'CHECK', amount: 10 }] }), 400, 'دفع بلا شيك مختار');
      assert.equal(await status({ lines: [line('cash', 10, { channel: 'INSTAPAY' })] }), 400, 'إنستا باي على نقدي');
      const sy = await branch('SY2', 'USD');
      assert.equal((await sy.admin.raw('POST', '/api/vouchers', { ...base, partyId: sy.customer, currencyCode: 'USD', convertToUsd: true, lines: [{ cashboxId: sy.box.bank, paymentMethod: 'BANK', amount: 10, channel: 'INSTAPAY' }] })).statusCode, 400, 'إنستا باي بالدولار');
      const { v } = await reverts('نقدي وحوالة وإنستا باي', () => eg.posted('RECEIPT', 60, { lines: [line('cash', 10), line('bank', 20, { transactionRef: 'TR' }), line('bank', 30, { channel: 'INSTAPAY', transactionRef: 'IP' })] }));
      const shown = (await eg.admin.call('GET', `/api/vouchers/${v.id}`)).lines;
      assert.deepEqual(shown.map((l: { payment_method: string; channel: string | null }) => [l.payment_method, l.channel]), [['CASH', null], ['BANK', null], ['BANK', 'INSTAPAY']]);
      // بند واحد وحسابه في الرأس أيضاً، كما ترسله الشاشة: أثر واحد، والسند يظهر في التقرير المصفّى بالحساب
      const one = await reverts('حوالة واحدة بمرجع والحساب في الرأس', () => eg.posted('RECEIPT', 20, { cashboxId: eg.box.bank, lines: [line('bank', 20, { transactionRef: 'ONE' })] }));
      assert.deepEqual(await q("SELECT cashbox_id, count(*)::int n FROM cashbox_movements WHERE source_id=$1 GROUP BY cashbox_id", [one.v.id]), [{ cashbox_id: eg.box.bank, n: 2 }], 'حركة وعكسها فقط');
      assert.equal((await q('SELECT cashbox_id FROM vouchers WHERE id=$1', [one.v.id]))[0].cashbox_id, eg.box.bank);
      // صورة مختلفة بالمعرّف نفسه = طلب مختلف
      const clientRequestId = randomUUID();
      const withImage = (img: string) => ({ ...base, clientRequestId, lines: [{ ...line('bank', 10), attachmentImage: img }] });
      assert.equal((await eg.admin.raw('POST', '/api/vouchers', withImage('data:a'))).statusCode, 201);
      assert.equal((await eg.admin.raw('POST', '/api/vouchers', withImage('data:a'))).statusCode, 200);
      assert.equal((await eg.admin.raw('POST', '/api/vouchers', withImage('data:b'))).statusCode, 409);
    });
  } finally { await close(); }
});
