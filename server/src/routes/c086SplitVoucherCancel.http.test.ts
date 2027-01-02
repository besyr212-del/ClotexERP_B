import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('C-086: cancelConfirmedVoucher يعكس السندات المقسومة على أكثر من صندوق عند حذف العميل مع بقاء حاجز C-074 للشيكات', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const schema = 'c086_' + randomUUID().replaceAll('-', '');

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
    const co = randomUUID(), adm = randomUUID(), cashId = randomUUID(), bankId = randomUUID(), checkVaultId = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'SY','فرع تجريبي',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q(
      `INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind)
       VALUES ($1,$4,'C1','صندوق نقدي','USD',1000,'CASH'),
              ($2,$4,'B1','حساب بنكي','USD',5000,'BANK'),
              ($3,$4,'K1','خزينة الشيكات','USD',0,'CHECKS')`,
      [cashId, bankId, checkVaultId, co],
    );

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(pool as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C086' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const headers = { authorization: `Bearer ${token}` };

    const raw = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers, ...(payload !== undefined ? { payload: payload as never } : {}) });
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: unknown) => {
      const r = await raw(method, path, payload);
      assert.ok(r.statusCode >= 200 && r.statusCode < 300, `${method} ${path} (${r.statusCode}): ${r.body}`);
      return r.json();
    };
    const createAndConfirmVoucher = async (payload: Record<string, unknown>) => {
      const draft = (await call('POST', '/api/vouchers', payload)).data;
      const confirmed = (await call('PATCH', `/api/vouchers/${draft.id}/confirm`)).data;
      return confirmed;
    };

    const getBal = async (id: string) => Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [id]))[0].current_balance);

    // 1) عميل له سند قبض مقسوم (100 نقد + 200 بنك، الرأس cashbox_id = NULL) وسند صرف مقسوم (40 نقد + 60 بنك)
    const custSplit = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'CS1','عميل مقسوم')", [custSplit, co]);
    const recSplit = await createAndConfirmVoucher({
      voucherType: 'RECEIPT',
      voucherDate: '2026-12-27',
      partyType: 'CUSTOMER',
      partyId: custSplit,
      partyName: 'عميل مقسوم',
      currencyCode: 'USD',
      amount: 300,
      paymentMethod: 'CASH',
      lines: [
        { cashboxId: cashId, amount: 100, paymentMethod: 'CASH' },
        { cashboxId: bankId, amount: 200, paymentMethod: 'BANK' },
      ],
    });
    const headerRow = (await q('SELECT cashbox_id FROM vouchers WHERE id=$1', [recSplit.id]))[0];
    assert.equal(headerRow.cashbox_id, null, 'سند مقسوم يجب أن يكون cashbox_id في رأسه NULL');
    assert.equal(await getBal(cashId), 1100);
    assert.equal(await getBal(bankId), 5200);

    await createAndConfirmVoucher({
      voucherType: 'PAYMENT',
      voucherDate: '2026-12-27',
      partyType: 'CUSTOMER',
      partyId: custSplit,
      partyName: 'عميل مقسوم',
      currencyCode: 'USD',
      amount: 100,
      paymentMethod: 'CASH',
      lines: [
        { cashboxId: cashId, amount: 40, paymentMethod: 'CASH' },
        { cashboxId: bankId, amount: 60, paymentMethod: 'BANK' },
      ],
    });
    assert.equal(await getBal(cashId), 1060);
    assert.equal(await getBal(bankId), 5140);

    // حذف العميل عبر المسار الرسمي DELETE /api/customers/:id
    await call('DELETE', `/api/customers/${custSplit}`);
    assert.equal(await getBal(cashId), 1000, 'رصيد الصندوق النقدي يجب أن يعود 1000 بعد حذف العميل ذي السندات المقسومة');
    assert.equal(await getBal(bankId), 5000, 'رصيد البنك يجب أن يعود 5000 بعد حذف العميل ذي السندات المقسومة');
    assert.equal((await q('SELECT COUNT(*)::int AS c FROM customers WHERE id=$1', [custSplit]))[0].c, 0);

    // 2) عميل له سند أحادي الصندوق: يعمل كما كان ويعيد الرصيد بدقة
    const custSingle = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'CS2','عميل أحادي')", [custSingle, co]);
    await createAndConfirmVoucher({
      voucherType: 'RECEIPT',
      voucherDate: '2026-12-27',
      partyType: 'CUSTOMER',
      partyId: custSingle,
      partyName: 'عميل أحادي',
      currencyCode: 'USD',
      amount: 150,
      cashboxId: cashId,
      paymentMethod: 'CASH',
    });
    assert.equal(await getBal(cashId), 1150);
    await call('DELETE', `/api/customers/${custSingle}`);
    assert.equal(await getBal(cashId), 1000);

    // 3) C-074: عميل له سند دفع بشيك مُظهَّر ثم ارتجع/حُصّل الشيك -> حذف العميل يُرفض وتتراجع المعاملة بالكامل بلا أي أثر
    const custDonor = randomUUID(), custCheckPay = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$3,'CD1','عميل مصدر شيك'),($2,$3,'CD2','عميل مستلم شيك')", [custDonor, custCheckPay, co]);
    await createAndConfirmVoucher({
      voucherType: 'RECEIPT',
      voucherDate: '2026-12-27',
      partyType: 'CUSTOMER',
      partyId: custDonor,
      partyName: 'عميل مصدر شيك',
      currencyCode: 'USD',
      amount: 250,
      paymentMethod: 'OTHER',
      lines: [{
        cashboxId: checkVaultId,
        amount: 250,
        paymentMethod: 'CHECK',
        checkDetails: { checkNo: 'CHK-0086', bankName: 'بنك التجربة', dueDate: '2027-02-01' },
      }],
    });
    const chkId = (await q("SELECT id FROM checks WHERE company_id=$1 AND check_no='CHK-0086'", [co]))[0].id as string;
    assert.equal(await getBal(checkVaultId), 250);

    // نسدد للعميل الثاني من الصندوق 50 + تظهير الشيك 250 (سند دفع مقسوم فيه شيك!)
    await createAndConfirmVoucher({
      voucherType: 'PAYMENT',
      voucherDate: '2026-12-27',
      partyType: 'CUSTOMER',
      partyId: custCheckPay,
      partyName: 'عميل مستلم شيك',
      currencyCode: 'USD',
      amount: 300,
      paymentMethod: 'OTHER',
      lines: [
        { cashboxId: cashId, amount: 50, paymentMethod: 'CASH' },
        { cashboxId: checkVaultId, amount: 250, paymentMethod: 'CHECK', checkId: chkId },
      ],
    });
    assert.equal(await getBal(cashId), 950);
    assert.equal(await getBal(checkVaultId), 0);

    // مراقبة للتقرير دون تغيير منطق الشيكات:
    // (أ) حذف عميل استُلم منه شيك (custDonor): يتراجع بسبب قيد المفتاح الأجنبي على checks.source_voucher_line_id فلا تُمس أرصدة الخزينة ولا العميل
    const delDonor = await raw('DELETE', `/api/customers/${custDonor}`);
    assert.ok(delDonor.statusCode >= 400, delDonor.body);
    assert.equal((await q('SELECT COUNT(*)::int AS c FROM customers WHERE id=$1', [custDonor]))[0].c, 1);
    assert.equal(await getBal(checkVaultId), 0);

    // (ب) والشيك ما زال PAID_OUT عند حذف custCheckPay: assertPaymentChecksStillOut يسمح بالإلغاء، ثم يتراجع الحذف عند DELETE FROM vouchers بسبب checks.used_in_voucher_line_id
    const delWhilePaidOut = await raw('DELETE', `/api/customers/${custCheckPay}`);
    assert.ok(delWhilePaidOut.statusCode >= 400, delWhilePaidOut.body);
    assert.equal((await q('SELECT COUNT(*)::int AS c FROM customers WHERE id=$1', [custCheckPay]))[0].c, 1);
    assert.equal(await getBal(cashId), 950);

    // (ج) الشيك المسلّم صار مرتجعاً (RETURNED) -> C-074 يمنع إلغاء سند الدفع برسالة واضحة وتتراجع المعاملة بالكامل
    await q("UPDATE checks SET status='RETURNED' WHERE id=$1", [chkId]);
    const delBlocked = await raw('DELETE', `/api/customers/${custCheckPay}`);
    assert.equal(delBlocked.statusCode, 400, delBlocked.body);
    assert.ok(String(delBlocked.json().message).includes('CHK-0086'), delBlocked.body);
    assert.equal((await q('SELECT COUNT(*)::int AS c FROM customers WHERE id=$1', [custCheckPay]))[0].c, 1, 'العميل ما زال موجوداً بعد التراجع');
    assert.equal(await getBal(cashId), 950, 'رصيد الصندوق النقدي لم يتغير بعد التراجع');
    assert.equal(
      (await q('SELECT status FROM vouchers WHERE company_id=$1 AND party_id=$2', [co, custCheckPay]))[0].status,
      'CONFIRMED',
      'سند الدفع بقي CONFIRMED بعد التراجع',
    );
  } finally {
    setPoolOverrideForTests(null);
    await pool.end();
  }
});
