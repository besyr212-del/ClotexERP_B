import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openVoucherBranches } from '../scripts/testkit/voucherBranch.js';

test('C-075: رصيد الطرف قبل السند وبعده يُحفظ وقت التثبيت ولا يتغير بعدها', { skip: LOCAL_TESTS_OFF }, async () => {
  const { q, pool, branch, close } = await openVoucherBranches();
  try {
    const eg = await branch('EG', 'EGP', { cash: 100000, bank: 100000 });
    const { getCustomerStatementByCurrency, getSupplierStatementByCurrency } = await import('../services/partyStatementService.js');
    const statement = async (side: 'customer' | 'supplier', id: string) => Object.fromEntries((await (side === 'customer' ? getCustomerStatementByCurrency : getSupplierStatementByCurrency)(eg.co, id, {})).byCurrency.map((x) => [x.currency, x.totals.closingBalance]));
    const saved = async (id: string) => (await q('SELECT party_balance_snapshot s FROM vouchers WHERE id=$1', [id]))[0].s;
    const details = (id: string) => eg.admin.call('GET', `/api/vouchers/${id}`);
    await eg.debt('sale', 'SI1', 17614);

    // مثال بشير: 17,614 ثم سند 600 بثلاث وسائل
    const mixed = await eg.posted('RECEIPT', 600, { lines: [
      { cashboxId: eg.box.cash, paymentMethod: 'CASH', amount: 100 },
      { cashboxId: eg.box.bank, paymentMethod: 'BANK', amount: 200, transactionRef: 'T-1' },
      { paymentMethod: 'CHECK', amount: 300, checkDetails: { checkNo: 'K1', bankName: 'بنك', dueDate: '2027-03-01' } },
    ] });
    assert.deepEqual(await saved(mixed.id), { EGP: { before: 17614, after: 17014 } });
    assert.deepEqual(await statement('customer', eg.customer), { EGP: 17014 });

    const second = await eg.posted('RECEIPT', 14);
    assert.deepEqual(await saved(second.id), { EGP: { before: 17014, after: 17000 } });
    assert.deepEqual(await saved(mixed.id), { EGP: { before: 17614, after: 17014 } }, 'المحفوظ في الأول لا يتغير');
    const shown = (await details(mixed.id)).party_balance;
    assert.deepEqual(shown, { source: 'SAVED', rows: [{ currency: 'EGP', before: 17614, after: 17014, now: 17000 }] });

    // سند بتاريخ الغد لا يضيع، وعملة ثانية تبقى منفصلة
    await eg.debt('sale', 'SI2', 500, 'USD');
    const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const later = await eg.posted('RECEIPT', 1000, { voucherDate: tomorrow });
    assert.deepEqual(await saved(later.id), { EGP: { before: 17000, after: 16000 }, USD: { before: 500, after: 500 } });

    // المسودة: بلا محفوظ، و«بعد» متوقع
    const draft = await eg.voucher('RECEIPT', 50);
    assert.equal(await saved(draft.id), null);
    assert.deepEqual((await details(draft.id)).party_balance.rows[0], { currency: 'EGP', before: 16000, after: 15950, now: 16000 });
    assert.equal((await details(draft.id)).party_balance.source, 'DRAFT');

    // المورد: دفع ينقص ذمته، وقبض منه يزيدها
    await eg.debt('purchase', 'PI1', 900);
    const pay = await eg.posted('PAYMENT', 250);
    assert.deepEqual(await saved(pay.id), { EGP: { before: 900, after: 650 } });
    const refund = await eg.posted('RECEIPT', 20, { partyType: 'SUPPLIER' });
    assert.deepEqual(await saved(refund.id), { EGP: { before: 650, after: 670 } });
    assert.deepEqual(await statement('supplier', eg.supplier), { EGP: 670 });

    // دفعة للعميل، وتظهير شيك لمورد بخطوة واحدة
    const back = await eg.posted('PAYMENT', 5, { partyType: 'CUSTOMER' });
    assert.deepEqual((await saved(back.id)).EGP, { before: 16000, after: 16005 });
    const check = (await q("SELECT id FROM checks WHERE check_no='K1'"))[0].id;
    const endorsed = await eg.admin.call('POST', '/api/vouchers/endorse-check', { checkId: check, partyType: 'SUPPLIER', partyId: eg.supplier, partyName: 'مورد' });
    assert.deepEqual(await saved(endorsed.id), { EGP: { before: 670, after: 370 } });

    // من داخل الفاتورة: «قبل» يشمل الفاتورة نفسها
    const invoice = async (side: 'sale' | 'purchase', no: string, total: number, paid: number) => {
      const id = randomUUID();
      const [table, party, pid] = side === 'sale' ? ['sales_invoices', 'customer_id', eg.customer] : ['purchase_invoices', 'supplier_id', eg.supplier];
      await q(`INSERT INTO ${table}(id,company_id,invoice_no,${party},invoice_date,document_status,currency_code,total_amount,paid_amount,remaining_amount,exchange_rate_to_usd,usd_converted)
               VALUES ($1,$2,$3,$4,'2026-12-20','DRAFT','EGP',$5::numeric,$6::numeric,$5::numeric-$6::numeric,1,false)`, [id, eg.co, no, pid, total, paid]);
      const line = side === 'sale' ? 'sales_invoice_lines(company_id,invoice_id,line_no,description,quantity,unit,unit_price,line_total,metadata)' : 'purchase_invoice_lines(company_id,invoice_id,line_no,description,quantity,unit,unit_cost,line_total,metadata)';
      await q(`INSERT INTO ${line} VALUES ($1,$2,1,'خدمة',1,'meter',$3,$3,$4)`, [eg.co, id, total, JSON.stringify({ statementImport: true, source: 'STATEMENT_IMPORT' })]);
      return id;
    };
    const { confirmSalesInvoice } = await import('../services/salesInvoiceService.js');
    const { confirmPurchaseInvoice } = await import('../services/purchaseInvoiceService.js');
    const inTx = async (fn: (c: any) => Promise<unknown>) => { const c = await pool.connect(); try { await c.query('BEGIN'); await fn(c); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } };
    const voucherOf = async (table: string, id: string) => (await q(`SELECT payment_voucher_id v FROM ${table} WHERE id=$1`, [id]))[0].v as string;
    const sale = await invoice('sale', 'SI9', 1000, 400);
    await inTx((c) => confirmSalesInvoice(c, eg.co, eg.admin.id, sale, { cashboxId: eg.box.cash } as never));
    assert.deepEqual((await saved(await voucherOf('sales_invoices', sale))).EGP, { before: 17005, after: 16605 });
    assert.equal((await statement('customer', eg.customer)).EGP, 16605, 'المحفوظ يطابق الكشف');
    const buy = await invoice('purchase', 'PI9', 800, 300);
    await inTx((c) => confirmPurchaseInvoice(c, eg.co, eg.admin.id, buy, { cashboxId: eg.box.cash } as never));
    assert.deepEqual(await saved(await voucherOf('purchase_invoices', buy)), { EGP: { before: 1170, after: 870 } });

    // سند أقدم بلا محفوظ: يُحسب من الكشف حتى لحظته، والفاتورة قبل سندها ولو سُجّلا في اللحظة نفسها
    for (const id of [mixed.id, await voucherOf('sales_invoices', sale), pay.id]) await q('UPDATE vouchers SET party_balance_snapshot=NULL WHERE id=$1', [id]);
    const old = (await details(mixed.id)).party_balance;
    assert.equal(old.source, 'COMPUTED');
    assert.deepEqual(old.rows.find((r: { currency: string }) => r.currency === 'EGP'), { currency: 'EGP', before: 17614, after: 17014, now: 16605 });
    const oldSale = (await details(await voucherOf('sales_invoices', sale))).party_balance.rows.find((r: { currency: string }) => r.currency === 'EGP');
    assert.deepEqual([oldSale.before, oldSale.after], [17005, 16605]);
    const oldPay = (await details(pay.id)).party_balance.rows[0];
    assert.deepEqual([oldPay.before, oldPay.after], [900, 650]);

    // فشل الحساب لا يوقف التثبيت
    await q(`CREATE FUNCTION fail_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.party_balance_snapshot IS NOT NULL THEN RAISE EXCEPTION 'x'; END IF; RETURN NEW; END $$`);
    await q('CREATE TRIGGER fail_snapshot BEFORE UPDATE ON vouchers FOR EACH ROW EXECUTE FUNCTION fail_snapshot()');
    const survived = await eg.posted('RECEIPT', 5);
    assert.deepEqual(await q('SELECT status, party_balance_snapshot s FROM vouchers WHERE id=$1', [survived.id]), [{ status: 'CONFIRMED', s: null }]);
    await q('DROP TRIGGER fail_snapshot ON vouchers');

    // من لا يرى مالية الطرف لا يصله أي رصيد
    const clerk = await eg.as('clerk', 'warehouse', ['p:treasury.vouchers.view']);
    const hidden = await clerk.call('GET', `/api/vouchers/${second.id}`);
    assert.equal(hidden.party_balance, null);
    assert.ok(!('party_balance_snapshot' in hidden) && !('request_hash' in hidden));
    assert.ok(!JSON.stringify(await clerk.call('GET', '/api/vouchers')).includes('snapshot'));

    // متزامنان للعميل نفسه: «بعد» الأول = «قبل» الثاني
    const pair = await Promise.all([10, 20, 30, 40].map((n) => eg.voucher('RECEIPT', n)));
    await Promise.all(pair.map((v) => eg.confirm(v.id)));
    const chain = (await Promise.all(pair.map((v) => saved(v.id)))).map((s) => s.EGP).sort((a, b) => b.before - a.before);
    assert.equal(chain[0].before - chain[3].after, 100);
    for (let i = 1; i < chain.length; i++) assert.equal(chain[i].before, chain[i - 1].after);

    // تثبيت سند مع إلغاء آخر، وسند عادي مع دفعة من داخل فاتورة: بلا تعليق والمحفوظ صحيح
    for (let round = 0; round < 3; round++) {
      const [a, b] = [await eg.voucher('RECEIPT', 7), pair[round]];
      const inv = await invoice('sale', `SX${round}`, 100, 60);
      const start = (await details(second.id)).party_balance.rows[0].now as number;
      const [, cancelled] = await Promise.all([eg.confirm(a.id), eg.cancel(b.id), inTx((c) => confirmSalesInvoice(c, eg.co, eg.admin.id, inv, { cashboxId: eg.box.cash } as never))]);
      assert.equal(cancelled.statusCode, 200, cancelled.body);
      const s = (await saved(a.id)).EGP, i = (await saved(await voucherOf('sales_invoices', inv))).EGP;
      assert.equal(s.before - s.after, 7);
      assert.equal(i.before - i.after, 60);
      assert.equal((await details(second.id)).party_balance.rows[0].now, start - 7 + [10, 20, 30][round] + 40);
    }
    assert.deepEqual(await q('SELECT currency_code FROM journal_lines GROUP BY 1 HAVING abs(SUM(debit-credit)) > 0.001'), [], 'ميزان المراجعة متوازن');
  } finally { await close(); }
});
