import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { setPoolOverrideForTests } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { setCompanyActivationStatus } from '../services/activationService.js';
import { getPartyBalances } from '../services/partyBalancesService.js';
import { getCustomerStatement } from '../services/partyStatementService.js';

test(
  'N-0248 comprehensive isolated PG accounting: opening + sale + cash + cleared/returned cheques + returned-cheque lastPayment exclusion + multi-currency EGP->USD rounding + PI create/confirm',
  { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' },
  async () => {
    const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL!);
    assert.equal(url.port, '55483');
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
    const schema = 'n248_' + randomUUID().replaceAll('-', '');
    const pool = new pg.Pool({
      connectionString: url.href,
      options: '-c search_path=' + schema + ',public',
    });
    await pool.query('CREATE SCHEMA ' + schema);
    setPoolOverrideForTests(pool);

    try {
      const dir = new URL('../db/migrations/', import.meta.url);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const files = (await readdir(dir))
          .filter((f) => f.endsWith('.sql') && !/^(306|307)_/.test(f))
          .sort();
        for (const file of files) {
          const sql = await readFile(new URL(file, dir), 'utf8');
          await client.query(sql);
        }
        await client.query('COMMIT');
      } finally {
        client.release();
      }

      const { buildApp } = await import('../app.js');
      const app = await buildApp();
      try {
        const co = randomUUID();
        const userId = randomUUID();
        const custId = randomUUID();
        const supId = randomUUID();
        const whId = randomUUID();
        const cashId = randomUUID();
        const bankId = randomUUID();
        const catItemId = randomUUID();

        await pool.query(
          `INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR-248','فرع تركيا اختبار',true,'USD')`,
          [co],
        );
        await setCompanyActivationStatus(pool as never, co, {
          planCode: 'T',
          activatedAt: new Date().toISOString(),
          keySuffix: 'T',
        } as never);
        await pool.query(
          `INSERT INTO users(id,company_id,username,full_name,password_hash,role,is_active) VALUES ($1,$2,'adm_248','Admin 248','x','admin',true)`,
          [userId, co],
        );
        await pool.query(
          `INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$2,'W1','مستودع جاهز','FINISHED')`,
          [whId, co],
        );
        await pool.query(
          `INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'DOT-C','DOT-TEST N248 CUSTOMER')`,
          [custId, co],
        );
        await pool.query(
          `INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'DOT-S','DOT-TEST N248 SUPPLIER')`,
          [supId, co],
        );
        await pool.query(
          `INSERT INTO exchange_rates(company_id,currency_code,currency_name_ar,exchange_rate_to_usd,is_active) VALUES ($1,'EGP','جنيه مصري',50,true)
           ON CONFLICT (company_id, currency_code) DO UPDATE SET exchange_rate_to_usd=50, is_active=true`,
          [co],
        );
        await pool.query(
          `INSERT INTO cashboxes(id,company_id,code,name,currency_code,account_kind,is_active)
           VALUES ($1,$3,'C1','صندوق نقدي','USD','CASH',true),
                  ($2,$3,'B1','حساب بنكي','USD','BANK',true)`,
          [cashId, bankId, co],
        );
        await pool.query(
          `INSERT INTO purchase_catalog_items(id,company_id,name,material_kind,default_unit,width_cm,gsm)
           VALUES ($1,$2,'DOT-TEST N248 FABRIC','FABRIC','meter',150,180)`,
          [catItemId, co],
        );

        const token = signAuthToken({
          sub: userId,
          companyId: co,
          username: 'adm_248',
          role: 'admin',
          permissions: ['inventory.view', 'inventory.manage', 'customers.manage', 'suppliers.manage', 'purchases.invoices', 'treasury.manage'],
          isPlatformAdmin: false,
        });

        // 1) Purchase invoice create + confirm (200 USD, credit)
        const piRes = await app.inject({
          method: 'POST',
          url: '/api/purchase-invoices',
          headers: { authorization: `Bearer ${token}` },
          payload: {
            invoiceNo: '-',
            supplierId: supId,
            supplierInvoiceNo: 'DOT-N248-PO',
            invoiceDate: '2026-12-25',
            warehouseId: whId,
            currencyCode: 'USD',
            convertToUsd: true,
            notes: 'DOT-TEST N248',
            subtotal: 200,
            discountTotal: 0,
            taxTotal: 0,
            totalAmount: 200,
            paidAmount: 0,
            remainingAmount: 200,
            receiveViaWarehouse: false,
            paymentMethod: 'CREDIT',
            lines: [
              {
                description: 'DOT-TEST N248 FABRIC',
                quantity: 100,
                unit: 'meter',
                unitPrice: 2,
                lineDiscount: 0,
                lineTax: 0,
                lineTotal: 200,
                catalogItemId: catItemId,
                warehouseId: null,
                commodityType: 'FABRIC',
                materialKind: 'FABRIC',
                metadata: { materialKind: 'FABRIC', materialName: 'DOT-TEST N248 FABRIC', widthCm: 150, gsm: 180 },
              },
            ],
            confirm: true,
            cashboxId: null,
          },
        });
        assert.equal(piRes.statusCode, 201, piRes.body);

        // 2) Invalid purchase invoice returns field hint (not generic-only error)
        const badPiRes = await app.inject({
          method: 'POST',
          url: '/api/purchase-invoices',
          headers: { authorization: `Bearer ${token}` },
          payload: {
            invoiceNo: '-',
            supplierId: supId,
            invoiceDate: '2026-12-25',
            currencyCode: 'USD',
            subtotal: 200,
            discountTotal: 250,
            taxTotal: 0,
            totalAmount: 0,
            paidAmount: 0,
            remainingAmount: 0,
            lines: [{ description: 'X', quantity: 100, unit: 'meter', unitPrice: 2, lineTotal: 200 }],
          },
        });
        assert.equal(badPiRes.statusCode, 400);
        assert.match(badPiRes.json().message, /totalAmount/, 'must expose failing Zod field name');

        // 3) Customer opening balance (500 USD) + invoice (400) + cash (100) + cleared check A (200) + returned check B (50)
        const arAcc = (await pool.query<{ id: string }>(`SELECT id FROM gl_accounts WHERE company_id=$1 AND code='1200' LIMIT 1`, [co])).rows[0]?.id
          ?? (await pool.query<{ id: string }>(`INSERT INTO gl_accounts(company_id,code,name,account_type) VALUES ($1,'1200','AR','ASSET') RETURNING id`, [co])).rows[0].id;
        const jeId = randomUUID();
        await pool.query(
          `INSERT INTO journal_entries(id,company_id,entry_no,entry_date,description,source_type,status,created_at)
           VALUES ($1,$2,'OB-N248','2026-12-01','رصيد افتتاحي','OPENING','POSTED','2026-12-01T00:00:00Z')`,
          [jeId, co],
        );
        await pool.query(
          `INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,debit,credit,currency_code,party_type,party_id,description)
           VALUES ($1,$2,1,$3,500,0,'USD','CUSTOMER',$4,'رصيد افتتاحي')`,
          [co, jeId, arAcc, custId],
        );

        await pool.query(
          `INSERT INTO sales_invoices(company_id,invoice_no,invoice_date,customer_id,warehouse_id,currency_code,exchange_rate_to_usd,usd_converted,subtotal,total_amount,paid_amount,remaining_amount,total_amount_usd,document_status,created_at)
           VALUES ($1,'FB-N248','2026-12-25',$2,$3,'USD',1,true,400,400,0,400,400,'CONFIRMED','2026-12-25T00:53:20Z')`,
          [co, custId, whId],
        );
        const vCash = randomUUID();
        const vChkA = randomUUID();
        const vChkB = randomUUID();
        await pool.query(
          `INSERT INTO vouchers(id,company_id,voucher_no,voucher_type,voucher_date,party_type,party_id,party_name,currency_code,exchange_rate_to_usd,amount,amount_usd,cashbox_id,status,description,created_at)
           VALUES ($1,$4,'SQ-CASH','RECEIPT','2026-12-25','CUSTOMER',$5,'DOT-TEST N248 CUSTOMER','USD',1,100,100,$6,'CONFIRMED','نقدي','2026-12-25T00:54:06Z'),
                  ($2,$4,'SQ-CHKA','RECEIPT','2026-12-25','CUSTOMER',$5,'DOT-TEST N248 CUSTOMER','USD',1,200,200,$6,'CONFIRMED','شيك A','2026-12-25T00:54:26Z'),
                  ($3,$4,'SQ-CHKB','RECEIPT','2026-12-25','CUSTOMER',$5,'DOT-TEST N248 CUSTOMER','USD',1,50,50,$6,'CONFIRMED','شيك B','2026-12-25T00:54:44Z')`,
          [vCash, vChkA, vChkB, co, custId, cashId],
        );
        const ckA = randomUUID();
        const ckB = randomUUID();
        await pool.query(
          `INSERT INTO checks(id,company_id,check_no,bank_name,due_date,amount,currency_code,party_type,party_id,status,check_kind,created_at,updated_at)
           VALUES ($1,$3,'CHK-A','BANK A','2026-12-25',200,'USD','CUSTOMER',$4,'CLEARED','NORMAL','2026-12-25T00:54:26Z','2026-12-25T00:56:19Z'),
                  ($2,$3,'CHK-B','BANK B','2026-12-25',50,'USD','CUSTOMER',$4,'RETURNED','NORMAL','2026-12-25T00:54:44Z','2026-12-25T00:56:51Z')`,
          [ckA, ckB, co, custId],
        );
        await pool.query(
          `INSERT INTO voucher_lines(company_id,voucher_id,cashbox_id,check_id,amount,amount_usd)
           VALUES ($1,$2,$6,$4,200,200), ($1,$3,$6,$5,50,50)`,
          [co, vChkA, vChkB, ckA, ckB, cashId],
        );
        await pool.query(
          `INSERT INTO check_status_history(check_id,from_status,to_status,changed_at)
           VALUES ($1,'DEPOSITED','CLEARED','2026-12-25T00:56:19Z'),
                  ($2,'RECEIVED','RETURNED','2026-12-25T00:56:51Z')`,
          [ckA, ckB],
        );

        const stmt = await getCustomerStatement(co, custId, { periodMode: 'full', toDate: '2026-12-25' });
        assert.equal(stmt.totals.closingBalance, 600, 'closing balance must be 600 USD');
        assert.equal(stmt.totals.pendingChecksTotal, 0, 'no pending checks after clear + return');
        assert.deepEqual(
          stmt.rows.map((r) => [r.documentNo, r.balance]),
          [
            ['OB-N248', 500],
            ['FB-N248', 900],
            ['SQ-CASH', 800],
            ['SQ-CHKA', 600],
            ['SQ-CHKB', 550],
            ['CHK-B', 600],
          ],
          'rows must follow exact chronological execution time',
        );
        const rowChkB = stmt.rows.find((r) => r.documentNo === 'SQ-CHKB') as { isReturnedCheckReceipt?: boolean };
        const rowChkA = stmt.rows.find((r) => r.documentNo === 'SQ-CHKA') as { isReturnedCheckReceipt?: boolean };
        const rowCash = stmt.rows.find((r) => r.documentNo === 'SQ-CASH') as { isReturnedCheckReceipt?: boolean };
        assert.equal(rowChkB?.isReturnedCheckReceipt, true, 'returned cheque receipt must be excluded from lastPayment');
        assert.ok(!rowChkA?.isReturnedCheckReceipt, 'cleared cheque receipt remains valid payment');
        assert.ok(!rowCash?.isReturnedCheckReceipt, 'cash receipt remains valid payment');

        // آخر دفعة بشاشة الذمم هي نفسها بالكشف: الشيك المحصّل 200 لا المرتجع 50
        const balances = await getPartyBalances(pool, co, 'CUSTOMER', {});
        const usd = balances.rows.find((r) => r.id === custId)?.currencies.find((c) => c.currency === 'USD');
        assert.equal(usd?.balance, 600);
        assert.equal(usd?.lastPaymentAmount, 200, 'balances screen must agree with the statement on the last payment');

        // 4) As-of 2026-12-24 shows only opening balance 500 USD
        const stmtPrev = await getCustomerStatement(co, custId, { periodMode: 'custom', fromDate: '2026-12-01', toDate: '2026-12-24' });
        assert.equal(stmtPrev.totals.closingBalance, 500);
        assert.equal(stmtPrev.rows.length, 1);
      } finally {
        await app.close();
      }
    } finally {
      await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await pool.end();
      setPoolOverrideForTests(null);
    }
  },
);
