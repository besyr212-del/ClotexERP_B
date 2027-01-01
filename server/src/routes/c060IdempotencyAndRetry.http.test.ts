import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test(
  'C-060: financial idempotency under concurrency, disconnect retries, payload conflicts, distinct identical operations, and tenant isolation',
  { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' },
  async (t) => {
    const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(url.port, '55483');
    process.env.DATABASE_URL ||= url.href;

    const schema = 'c060_' + randomUUID().replaceAll('-', '');
    const db = new pg.Client({ connectionString: url.href });
    await db.connect();
    const pool = new pg.Pool({
      connectionString: url.href,
      max: 6,
      options: `-c search_path=${schema},public`,
    });
    const { setPoolOverrideForTests } = await import('../db/pool.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    try {
      await db.query(`CREATE SCHEMA ${schema}`);
      await db.query(`SET search_path TO ${schema},public`);
      const dir = new URL('../db/migrations/', import.meta.url);
      for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
        await db.query(await readFile(new URL(file, dir), 'utf8'));
      }

      const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;

      const coA = randomUUID();
      const coB = randomUUID();
      const userA = randomUUID();
      const userB = randomUUID();
      const boxA1 = randomUUID();
      const boxA2 = randomUUID();
      const boxB1 = randomUUID();
      const custA = randomUUID();
      const supA = randomUUID();
      const custB = randomUUID();

      await db.query(
        "INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR-A','فرع أ',true,'USD'), ($2,'TR-B','فرع ب',true,'USD')",
        [coA, coB],
      );
      await db.query(
        "INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'acct_a','x','admin',true), ($3,$4,'acct_b','x','admin',true)",
        [userA, coA, userB, coB],
      );
      await db.query(
        `INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind,is_active)
         VALUES ($1,$2,'CB-A1','صندوق رئيسي أ','USD',100000,'CASH',true),
                ($3,$2,'CB-A2','بنك أ','USD',50000,'BANK',true),
                ($4,$5,'CB-B1','صندوق رئيسي ب','USD',100000,'CASH',true)`,
        [boxA1, coA, boxA2, boxB1, coB],
      );
      await db.query(
        "INSERT INTO customers(id,company_id,code,name,phone,is_active) VALUES ($1,$2,'C-1','عميل فحص أ','0500000101',true), ($3,$4,'C-2','عميل فحص ب','0500000102',true)",
        [custA, coA, custB, coB],
      );
      await db.query(
        "INSERT INTO suppliers(id,company_id,code,name,phone,is_active) VALUES ($1,$2,'S-1','مورد فحص أ','0500000201',true)",
        [supA, coA],
      );

      const { setCompanyActivationStatus } = await import('../services/activationService.js');
      await setCompanyActivationStatus(
        db as never,
        coA,
        { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C060A' } as never,
      );
      await setCompanyActivationStatus(
        db as never,
        coB,
        { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C060B' } as never,
      );

      setPoolOverrideForTests(pool as never);

      const { signAuthToken } = await import('../middleware/auth.js');
      const tokenA = signAuthToken({
        sub: userA,
        companyId: coA,
        username: 'acct_a',
        role: 'admin',
        permissions: [],
        isPlatformAdmin: false,
      });
      const tokenB = signAuthToken({
        sub: userB,
        companyId: coB,
        username: 'acct_b',
        role: 'admin',
        permissions: [],
        isPlatformAdmin: false,
      });
      const headersA = { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' };
      const headersB = { authorization: `Bearer ${tokenB}`, 'content-type': 'application/json' };

      await app.inject({ method: 'POST', url: '/api/accounts-tree/seed-operating', headers: headersA, payload: {} });
      await app.inject({ method: 'POST', url: '/api/accounts-tree/seed-operating', headers: headersB, payload: {} });

      const countGl = async (sourceType: string, sourceId: string) =>
        Number(
          (
            await q(
              `SELECT COUNT(*)::int AS c FROM journal_entries WHERE company_id=$1 AND source_type=$2 AND source_id=$3 AND status='POSTED'`,
              [coA, sourceType, sourceId],
            )
          )[0].c,
        );

      const cashboxBalance = async (id: string) =>
        Number((await q(`SELECT current_balance FROM cashboxes WHERE id=$1`, [id]))[0].current_balance);

      await t.test('1) Concurrent POST /api/vouchers & endorse-check with same clientRequestId create 1 voucher, 1 GL entry, and 1 cashbox movement', async () => {
        // Seed two RECEIVED checks for endorsement tests
        const seedCheck = async (checkNo: string, amount: number) => {
          const created = await app.inject({
            method: 'POST',
            url: '/api/vouchers',
            headers: headersA,
            payload: {
              voucherType: 'RECEIPT',
              voucherDate: '2026-12-30',
              partyType: 'CUSTOMER',
              partyId: custA,
              partyName: 'عميل فحص أ',
              amount,
              currencyCode: 'USD',
              lines: [
                {
                  paymentMethod: 'CHECK',
                  amount,
                  checkDetails: { checkNo, bankName: 'بنك فحص', dueDate: '2027-02-15' },
                },
              ],
            },
          });
          assert.equal(created.statusCode, 201, created.body);
          const conf = await app.inject({
            method: 'PATCH',
            url: `/api/vouchers/${created.json().data.id}/confirm`,
            headers: headersA,
            payload: {},
          });
          assert.equal(conf.statusCode, 200, conf.body);
          const chk = await q(`SELECT id FROM checks WHERE company_id=$1 AND check_no=$2`, [coA, checkNo]);
          const vault = await q(
            `SELECT id FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS' AND currency_code='USD' LIMIT 1`,
            [coA],
          );
          return { id: chk[0].id as string, vaultId: vault[0].id as string };
        };

        // (a) Concurrent POST /api/vouchers
        const reqIdVoucher = randomUUID();
        const voucherPayload = {
          clientRequestId: reqIdVoucher,
          voucherType: 'RECEIPT',
          voucherDate: '2026-12-30',
          cashboxId: boxA1,
          partyType: 'CUSTOMER',
          partyId: custA,
          partyName: 'عميل فحص أ',
          amount: 320,
          currencyCode: 'USD',
          description: 'اختبار تزامن سند قبض',
        };
        const [v1, v2] = await Promise.all([
          app.inject({ method: 'POST', url: '/api/vouchers', headers: headersA, payload: voucherPayload }),
          app.inject({ method: 'POST', url: '/api/vouchers', headers: headersA, payload: voucherPayload }),
        ]);
        assert.ok([200, 201].includes(v1.statusCode), v1.body);
        assert.ok([200, 201].includes(v2.statusCode), v2.body);
        assert.equal(v1.json().data.id, v2.json().data.id);
        assert.equal(v1.json().data.voucher_no, v2.json().data.voucher_no);
        const rows = await q(`SELECT id FROM vouchers WHERE company_id=$1 AND client_request_id=$2`, [coA, reqIdVoucher]);
        assert.equal(rows.length, 1);

        // (b) Concurrent POST /api/vouchers/endorse-check (atomic confirmed voucher + GL + vault movement)
        const chk1 = await seedCheck('CHK-C060-1', 750);
        const vaultBefore = await cashboxBalance(chk1.vaultId);
        const reqIdEndorse = randomUUID();
        const endorsePayload = {
          clientRequestId: reqIdEndorse,
          checkId: chk1.id,
          partyType: 'SUPPLIER',
          partyId: supA,
          partyName: 'مورد فحص أ',
          voucherDate: '2026-12-30',
          description: 'تظهير متزامن',
        };
        const [e1, e2] = await Promise.all([
          app.inject({ method: 'POST', url: '/api/vouchers/endorse-check', headers: headersA, payload: endorsePayload }),
          app.inject({ method: 'POST', url: '/api/vouchers/endorse-check', headers: headersA, payload: endorsePayload }),
        ]);
        assert.ok([200, 201].includes(e1.statusCode), e1.body);
        assert.ok([200, 201].includes(e2.statusCode), e2.body);
        const endorsedId = e1.json().data.id as string;
        assert.equal(endorsedId, e2.json().data.id);
        assert.equal(e1.json().data.status, 'CONFIRMED');
        const endorseRows = await q(`SELECT id FROM vouchers WHERE company_id=$1 AND client_request_id=$2`, [coA, reqIdEndorse]);
        assert.equal(endorseRows.length, 1, 'exactly 1 voucher created');
        assert.equal(await countGl('VOUCHER', endorsedId), 1, 'exactly 1 GL entry posted');
        const vaultAfter = await cashboxBalance(chk1.vaultId);
        assert.equal(vaultBefore - vaultAfter, 750, 'exactly 1 check-vault cashbox movement of 750');
      });

      await t.test('2) Disconnect after POST then retry, and disconnect after confirm then retry across receipt, payment, customer statement, supplier statement, and check endorsement = 1 confirmed voucher; server direct second PATCH /confirm still rejects', async () => {
        const flows = [
          {
            label: 'receipt',
            payload: {
              voucherType: 'RECEIPT',
              voucherDate: '2026-12-30',
              cashboxId: boxA1,
              partyType: 'CUSTOMER',
              partyId: custA,
              partyName: 'عميل فحص أ',
              amount: 200,
              currencyCode: 'USD',
              description: 'سند قبض انقطاع',
            },
            delta: +200,
          },
          {
            label: 'payment',
            payload: {
              voucherType: 'PAYMENT',
              voucherDate: '2026-12-30',
              cashboxId: boxA1,
              partyType: 'SUPPLIER',
              partyId: supA,
              partyName: 'مورد فحص أ',
              amount: 150,
              currencyCode: 'USD',
              description: 'سند دفع انقطاع',
            },
            delta: -150,
          },
          {
            label: 'customer-statement-payment',
            payload: {
              voucherType: 'PAYMENT',
              voucherDate: '2026-12-30',
              cashboxId: boxA1,
              partyType: 'CUSTOMER',
              partyId: custA,
              partyName: 'عميل فحص أ',
              amount: 500,
              currencyCode: 'USD',
              description: 'سند من كشف العميل',
            },
            delta: -500,
          },
          {
            label: 'supplier-statement-payment',
            payload: {
              voucherType: 'PAYMENT',
              voucherDate: '2026-12-30',
              cashboxId: boxA1,
              partyType: 'SUPPLIER',
              partyId: supA,
              partyName: 'مورد فحص أ',
              amount: 180,
              currencyCode: 'USD',
              description: 'دفعة من كشف المورد',
            },
            delta: -180,
          },
        ];

        for (const flow of flows) {
          const cid = randomUUID();
          const balBefore = await cashboxBalance(boxA1);

          // Step A: POST succeeds on server, client disconnects before reading response -> retries POST with same clientRequestId
          const post1 = await app.inject({
            method: 'POST',
            url: '/api/vouchers',
            headers: headersA,
            payload: { ...flow.payload, clientRequestId: cid },
          });
          assert.equal(post1.statusCode, 201, `${flow.label}: first POST`);

          const postRetry = await app.inject({
            method: 'POST',
            url: '/api/vouchers',
            headers: headersA,
            payload: { ...flow.payload, clientRequestId: cid },
          });
          assert.equal(postRetry.statusCode, 200, `${flow.label}: retry POST replays existing draft`);
          assert.equal(postRetry.json().idempotentReplay, true);
          const vId = postRetry.json().data.id as string;
          assert.equal(vId, post1.json().data.id);

          // Step B: PATCH /confirm succeeds on server, client disconnects before reading response
          const conf1 = await app.inject({
            method: 'PATCH',
            url: `/api/vouchers/${vId}/confirm`,
            headers: headersA,
            payload: {},
          });
          assert.equal(conf1.statusCode, 200, `${flow.label}: first confirm`);

          // Verify server STILL rejects a direct second PATCH /confirm (requirement 5: لا تغيّر رفض الخادم لتأكيد ثانٍ)
          const confSecondDirect = await app.inject({
            method: 'PATCH',
            url: `/api/vouchers/${vId}/confirm`,
            headers: headersA,
            payload: {},
          });
          assert.equal(confSecondDirect.statusCode, 400, `${flow.label}: server must still reject second direct confirm`);

          // Step C: UI confirmVoucherForAttempt reads GET /api/vouchers/:id on retry and sees CONFIRMED + voucher_no
          const getAfter = await app.inject({
            method: 'GET',
            url: `/api/vouchers/${vId}`,
            headers: headersA,
          });
          assert.equal(getAfter.statusCode, 200);
          assert.equal(getAfter.json().data.status, 'CONFIRMED');
          assert.ok(getAfter.json().data.voucher_no);

          const allWithCid = await q(`SELECT id, status FROM vouchers WHERE company_id=$1 AND client_request_id=$2`, [coA, cid]);
          assert.equal(allWithCid.length, 1);
          assert.equal(allWithCid[0].status, 'CONFIRMED');
          assert.equal(await countGl('VOUCHER', vId), 1, `${flow.label}: single GL entry`);
          const balAfter = await cashboxBalance(boxA1);
          assert.equal(balAfter - balBefore, flow.delta, `${flow.label}: single cashbox balance movement`);
        }

        // Check endorsement disconnect after POST /endorse-check then retry (check is already PAID_OUT on retry!)
        const chkCreate = await app.inject({
          method: 'POST',
          url: '/api/vouchers',
          headers: headersA,
          payload: {
            voucherType: 'RECEIPT',
            voucherDate: '2026-12-30',
            partyType: 'CUSTOMER',
            partyId: custA,
            partyName: 'عميل فحص أ',
            amount: 410,
            currencyCode: 'USD',
            lines: [
              {
                paymentMethod: 'CHECK',
                amount: 410,
                checkDetails: { checkNo: 'CHK-C060-RETRY', bankName: 'بنك فحص', dueDate: '2027-02-20' },
              },
            ],
          },
        });
        await app.inject({
          method: 'PATCH',
          url: `/api/vouchers/${chkCreate.json().data.id}/confirm`,
          headers: headersA,
          payload: {},
        });
        const chkRow = (await q(`SELECT id FROM checks WHERE company_id=$1 AND check_no='CHK-C060-RETRY'`, [coA]))[0];
        const endorseCid = randomUUID();
        const endorseBody = {
          clientRequestId: endorseCid,
          checkId: chkRow.id,
          partyType: 'SUPPLIER',
          partyId: supA,
          partyName: 'مورد فحص أ',
          voucherDate: '2026-12-30',
          description: 'تظهير بعد انقطاع',
        };
        const end1 = await app.inject({ method: 'POST', url: '/api/vouchers/endorse-check', headers: headersA, payload: endorseBody });
        assert.equal(end1.statusCode, 201, end1.body);
        const endRetry = await app.inject({ method: 'POST', url: '/api/vouchers/endorse-check', headers: headersA, payload: endorseBody });
        assert.equal(endRetry.statusCode, 200, endRetry.body);
        assert.equal(endRetry.json().idempotentReplay, true);
        assert.equal(endRetry.json().data.id, end1.json().data.id);
        assert.equal(endRetry.json().data.status, 'CONFIRMED');
        assert.equal(await countGl('VOUCHER', end1.json().data.id), 1);
      });

      await t.test('3) Concurrent & retry idempotency on operating_expenses, cashbox_transfers, customer_discounts, and partner_transactions', async () => {
        // (a) Operating expenses
        const catRes = await app.inject({
          method: 'POST',
          url: '/api/expenses/categories',
          headers: headersA,
          payload: { name: 'كهرباء وصيانة' },
        });
        assert.ok([200, 201].includes(catRes.statusCode), catRes.body);
        const categoryId = catRes.json().data.id as string;

        const expCid = randomUUID();
        const boxBeforeExp = await cashboxBalance(boxA1);
        const expPayload = {
          clientRequestId: expCid,
          expenseDate: '2026-12-30',
          categoryId,
          cashboxId: boxA1,
          amount: 95,
          currencyCode: 'USD',
          exchangeRateToUsd: 1,
          convertToUsd: true,
          description: 'فاتورة كهرباء',
        };
        const [ex1, ex2] = await Promise.all([
          app.inject({ method: 'POST', url: '/api/expenses', headers: headersA, payload: expPayload }),
          app.inject({ method: 'POST', url: '/api/expenses', headers: headersA, payload: expPayload }),
        ]);
        assert.equal(ex1.statusCode, 201, ex1.body);
        assert.equal(ex2.statusCode, 201, ex2.body);
        assert.equal(ex1.json().data.id, ex2.json().data.id);
        assert.equal((await q(`SELECT id FROM operating_expenses WHERE company_id=$1 AND client_request_id=$2`, [coA, expCid])).length, 1);
        assert.equal(boxBeforeExp - (await cashboxBalance(boxA1)), 95, 'single expense deduction from cashbox');

        // (b) Cashbox transfers
        const trCid = randomUUID();
        const trPayload = {
          clientRequestId: trCid,
          transferDate: '2026-12-30',
          fromCashboxId: boxA1,
          toCashboxId: boxA2,
          amount: 250,
          currencyCode: 'USD',
          notes: 'مناقلة فحص',
        };
        const [tr1, tr2] = await Promise.all([
          app.inject({ method: 'POST', url: '/api/cashbox-transfers', headers: headersA, payload: trPayload }),
          app.inject({ method: 'POST', url: '/api/cashbox-transfers', headers: headersA, payload: trPayload }),
        ]);
        assert.equal(tr1.statusCode, 201, tr1.body);
        assert.equal(tr2.statusCode, 201, tr2.body);
        assert.equal(tr1.json().data.id, tr2.json().data.id);
        assert.equal((await q(`SELECT id FROM cashbox_transfers WHERE company_id=$1 AND client_request_id=$2`, [coA, trCid])).length, 1);

        // (c) Customer discounts on a customer with +120 receivable balance (so full-balance discount also verifies retry after balance becomes 0!)
        const custDisc = randomUUID();
        await q("INSERT INTO customers(id,company_id,code,name,phone,is_active) VALUES ($1,$2,'C-DISC','عميل حسم','0500000199',true)", [custDisc, coA]);
        const seedDebit = await app.inject({
          method: 'POST',
          url: '/api/vouchers',
          headers: headersA,
          payload: {
            voucherType: 'PAYMENT',
            voucherDate: '2026-12-29',
            cashboxId: boxA1,
            partyType: 'CUSTOMER',
            partyId: custDisc,
            partyName: 'عميل حسم',
            amount: 120,
            currencyCode: 'USD',
            description: 'ذمة مدينة على العميل',
          },
        });
        assert.equal(seedDebit.statusCode, 201, seedDebit.body);
        await app.inject({ method: 'PATCH', url: `/api/vouchers/${seedDebit.json().data.id}/confirm`, headers: headersA, payload: {} });

        const discCid = randomUUID();
        const discPayload = {
          clientRequestId: discCid,
          customerId: custDisc,
          discountDate: '2026-12-30',
          amount: 120,
          currencyCode: 'USD',
          exchangeRateToUsd: 1,
          convertToUsd: true,
          description: 'حسم تسوية كامل الرصيد',
        };
        const [d1, d2] = await Promise.all([
          app.inject({ method: 'POST', url: '/api/customer-discounts', headers: headersA, payload: discPayload }),
          app.inject({ method: 'POST', url: '/api/customer-discounts', headers: headersA, payload: discPayload }),
        ]);
        assert.equal(d1.statusCode, 201, d1.body);
        assert.equal(d2.statusCode, 201, d2.body);
        assert.equal(d1.json().data.id, d2.json().data.id);
        assert.equal((await q(`SELECT id FROM customer_discounts WHERE company_id=$1 AND client_request_id=$2`, [coA, discCid])).length, 1);

        // (d) Partner transactions
        const pAcct = await app.inject({
          method: 'POST',
          url: '/api/partner-accounts',
          headers: headersA,
          payload: { name: 'شريك فحص أ', kind: 'PARTNER', classification: 'EQUITY_CURRENT' },
        });
        assert.equal(pAcct.statusCode, 201, pAcct.body);
        const partnerId = pAcct.json().data.id as string;

        const pTxnCid = randomUUID();
        const pTxnPayload = {
          clientRequestId: pTxnCid,
          txnType: 'OPENING',
          partnerId,
          direction: 'CREDIT',
          amount: 1000,
          currencyCode: 'USD',
          txnDate: '2026-12-30',
          description: 'رصيد افتتاحي شريك',
        };
        const [pt1, pt2] = await Promise.all([
          app.inject({ method: 'POST', url: '/api/partner-accounts/transactions', headers: headersA, payload: pTxnPayload }),
          app.inject({ method: 'POST', url: '/api/partner-accounts/transactions', headers: headersA, payload: pTxnPayload }),
        ]);
        assert.equal(pt1.statusCode, 201, pt1.body);
        assert.equal(pt2.statusCode, 201, pt2.body);
        assert.equal(pt1.json().data.id, pt2.json().data.id);
        assert.equal((await q(`SELECT id FROM partner_transactions WHERE company_id=$1 AND client_request_id=$2`, [coA, pTxnCid])).length, 1);
      });

      await t.test('4) Same clientRequestId with different payload is rejected with 409 REQUEST_CONFLICT; two real identical operations with distinct IDs create 2 vouchers; cross-company isolation holds', async () => {
        const conflictCid = randomUUID();
        const first = await app.inject({
          method: 'POST',
          url: '/api/vouchers',
          headers: headersA,
          payload: {
            clientRequestId: conflictCid,
            voucherType: 'RECEIPT',
            voucherDate: '2026-12-30',
            cashboxId: boxA1,
            partyType: 'CUSTOMER',
            partyId: custA,
            partyName: 'عميل فحص أ',
            amount: 100,
            currencyCode: 'USD',
          },
        });
        assert.equal(first.statusCode, 201, first.body);

        const mutated = await app.inject({
          method: 'POST',
          url: '/api/vouchers',
          headers: headersA,
          payload: {
            clientRequestId: conflictCid,
            voucherType: 'RECEIPT',
            voucherDate: '2026-12-30',
            cashboxId: boxA1,
            partyType: 'CUSTOMER',
            partyId: custA,
            partyName: 'عميل فحص أ',
            amount: 999,
            currencyCode: 'USD',
          },
        });
        assert.equal(mutated.statusCode, 409, mutated.body);
        assert.equal(mutated.json().code, 'REQUEST_CONFLICT');

        // Cross-company isolation: Company B using same UUID does NOT see Company A's voucher
        const coBRes = await app.inject({
          method: 'POST',
          url: '/api/vouchers',
          headers: headersB,
          payload: {
            clientRequestId: conflictCid,
            voucherType: 'RECEIPT',
            voucherDate: '2026-12-30',
            cashboxId: boxB1,
            partyType: 'CUSTOMER',
            partyId: custB,
            partyName: 'عميل فحص ب',
            amount: 450,
            currencyCode: 'USD',
          },
        });
        assert.equal(coBRes.statusCode, 201, coBRes.body);
        assert.notEqual(coBRes.json().data.id, first.json().data.id);

        // Two real identical operations (distinct clientRequestIds) -> 2 vouchers, 2 GL entries, 2 cashbox movements
        const identicalBase = {
          voucherType: 'RECEIPT',
          voucherDate: '2026-12-30',
          cashboxId: boxA1,
          partyType: 'CUSTOMER',
          partyId: custA,
          partyName: 'عميل فحص أ',
          amount: 75,
          currencyCode: 'USD',
          description: 'دفعتان متماثلتان حقيقيتان',
        };
        const balBeforeTwo = await cashboxBalance(boxA1);
        const op1 = await app.inject({
          method: 'POST',
          url: '/api/vouchers',
          headers: headersA,
          payload: { ...identicalBase, clientRequestId: randomUUID() },
        });
        const op2 = await app.inject({
          method: 'POST',
          url: '/api/vouchers',
          headers: headersA,
          payload: { ...identicalBase, clientRequestId: randomUUID() },
        });
        assert.equal(op1.statusCode, 201);
        assert.equal(op2.statusCode, 201);
        assert.notEqual(op1.json().data.id, op2.json().data.id);
        assert.notEqual(op1.json().data.voucher_no, op2.json().data.voucher_no);
        await app.inject({ method: 'PATCH', url: `/api/vouchers/${op1.json().data.id}/confirm`, headers: headersA, payload: {} });
        await app.inject({ method: 'PATCH', url: `/api/vouchers/${op2.json().data.id}/confirm`, headers: headersA, payload: {} });
        assert.equal(await countGl('VOUCHER', op1.json().data.id), 1);
        assert.equal(await countGl('VOUCHER', op2.json().data.id), 1);
        assert.equal((await cashboxBalance(boxA1)) - balBeforeTwo, 150);
      });
    } finally {
      await app.close();
      setPoolOverrideForTests(null as never);
      await pool.end();
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      await db.end();
    }
  },
);
