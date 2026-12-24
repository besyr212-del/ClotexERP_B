import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('N-0242 party balances: supplier debit/credit filtering, branch cheque KPI parity & isolation', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  const stm = await import('../services/partyStatementService.js');

  try {
    await db.query('BEGIN');
    const schema = 'bal_n0242_' + randomUUID().replaceAll('-', '');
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
    stm.__setStatementDbForTests(db as never);

    const q = async <T = Record<string, unknown>>(sql: string, p: unknown[] = []): Promise<T[]> =>
      (await db.query(sql, p)).rows as T[];

    const egId = randomUUID();
    const trId = randomUUID();
    const syId = randomUUID();
    await q(
      `INSERT INTO companies(id,code,name,default_currency_code,is_active) VALUES
       ($1,'EG','مصر','EGP',true),
       ($2,'TR','تركيا','TRY',true),
       ($3,'SY','سوريا','SYP',true)`,
      [egId, trId, syId],
    );

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const cid of [egId, trId, syId]) {
      await setCompanyActivationStatus(fakeClient as never, cid, {
        planCode: 'TEST',
        activatedAt: new Date().toISOString(),
        keySuffix: 'N0242',
      } as never);
    }

    const egAdmin = randomUUID();
    const trAdmin = randomUUID();
    const syAdmin = randomUUID();
    const egViewer = randomUUID();
    await q(
      `INSERT INTO users(id,company_id,username,full_name,password_hash,role,is_active) VALUES
       ($1,$4,'eg_adm','مدير مصر','x','admin',true),
       ($2,$5,'tr_adm','مدير تركيا','x','admin',true),
       ($3,$6,'sy_adm','مدير سوريا','x','admin',true),
       ($7,$4,'eg_view','مشاهد','x','viewer',true)`,
      [egAdmin, trAdmin, syAdmin, egId, trId, syId, egViewer],
    );

    const { ensureCompanyGlCoa } = await import('../services/glCoaService.js');
    for (const cid of [egId, trId, syId]) {
      await ensureCompanyGlCoa(fakeClient as never, cid);
    }

    const cust1 = randomUUID();
    const cust2 = randomUUID();
    const trCust = randomUUID();
    await q(
      `INSERT INTO customers(id,company_id,code,name) VALUES
       ($1,$4,'C-EG-1','عميل مصر أول'),
       ($2,$4,'C-EG-2','عميل مصر ثان'),
       ($3,$5,'C-TR-1','عميل تركيا')`,
      [cust1, cust2, trCust, egId, trId],
    );

    const supOwe = randomUUID();
    const supPaidExtra = randomUUID();
    const sySup = randomUUID();
    await q(
      `INSERT INTO suppliers(id,company_id,code,name) VALUES
       ($1,$4,'S-EG-OWE','مورد دائن لنا عليه'),
       ($2,$4,'S-EG-ADV','مورد مدفوع زيادة'),
       ($3,$5,'S-SY-1','مورد سوريا')`,
      [supOwe, supPaidExtra, sySup, egId, syId],
    );

    const cashEg = randomUUID();
    const cashTr = randomUUID();
    await q(
      `INSERT INTO cashboxes(id,company_id,code,name,currency_code) VALUES
       ($1,$2,'CB-EG','خزينة مصر','EGP'),
       ($3,$4,'CB-TR','خزينة تركيا','TRY')`,
      [cashEg, egId, cashTr, trId],
    );

    // Invoices + Vouchers + Cheques for Customer balances & BranchCheques parity
    await q(
      `INSERT INTO sales_invoices(company_id,invoice_no,customer_id,invoice_date,document_status,currency_code,subtotal,total_amount,remaining_amount)
       VALUES ($1,'SI-EG-1',$2,current_date,'CONFIRMED','EGP',5000,5000,5000)`,
      [egId, cust1],
    );
    await q(
      `INSERT INTO sales_invoices(company_id,invoice_no,customer_id,invoice_date,document_status,currency_code,subtotal,total_amount,remaining_amount)
       VALUES ($1,'SI-EG-2',$2,current_date,'CONFIRMED','EGP',300,300,300)`,
      [egId, cust2],
    );
    await q(
      `INSERT INTO purchase_invoices(company_id,invoice_no,supplier_id,invoice_date,document_status,currency_code,subtotal,total_amount,remaining_amount)
       VALUES ($1,'PI-EG-1',$2,current_date,'CONFIRMED','EGP',4000,4000,4000)`,
      [egId, supOwe],
    );

    // Payment to supPaidExtra making them owe us (OWES_US -> side=debtors on supplier)
    const pvSup = randomUUID();
    await q(
      `INSERT INTO vouchers(id,company_id,voucher_no,voucher_type,voucher_date,party_type,party_id,party_name,amount,currency_code,status,amount_usd,exchange_rate_to_usd)
       VALUES ($1,$2,'PV-SUP-1','PAYMENT',current_date,'SUPPLIER',$3,'مورد مدفوع زيادة',1200,'EGP','CONFIRMED',24,50)`,
      [pvSup, egId, supPaidExtra],
    );
    await q(
      `INSERT INTO voucher_lines(company_id,voucher_id,cashbox_id,payment_method,amount,currency_code) VALUES ($1,$2,$3,'CASH',1200,'EGP')`,
      [egId, pvSup, cashEg],
    );

    // Customer cheques: 1 RECEIVED overdue, 1 PAID_OUT (endorsed) not overdue, 1 RETURNED
    const mkCheque = async (no: string, amount: number, dueDays: number, status: string, custId = cust1) => {
      const rvId = randomUUID();
      const chkId = randomUUID();
      await q(
        `INSERT INTO vouchers(id,company_id,voucher_no,voucher_type,voucher_date,party_type,party_id,party_name,amount,currency_code,status,amount_usd,exchange_rate_to_usd)
         VALUES ($1,$2,$3,'RECEIPT',current_date,'CUSTOMER',$4,'عميل',$5,'EGP','CONFIRMED',$5,1)`,
        [rvId, egId, 'RV-' + no, custId, amount],
      );
      await q(
        `INSERT INTO checks(id,company_id,check_no,bank_name,amount,currency_code,due_date,status)
         VALUES ($1,$2,$3,'البنك الأهلي',$4,'EGP',current_date + ($5::int),$6)`,
        [chkId, egId, no, amount, dueDays, status],
      );
      await q(
        `INSERT INTO voucher_lines(company_id,voucher_id,cashbox_id,payment_method,amount,currency_code,check_id)
         VALUES ($1,$2,$3,'CHECK',$4,'EGP',$5)`,
        [egId, rvId, cashEg, amount, chkId],
      );
      if (status === 'PAID_OUT') {
        const endPv = randomUUID();
        const endLine = randomUUID();
        await q(
          `INSERT INTO vouchers(id,company_id,voucher_no,voucher_type,voucher_date,party_type,party_id,party_name,amount,currency_code,status,amount_usd,exchange_rate_to_usd)
           VALUES ($1,$2,$3,'PAYMENT',current_date,'SUPPLIER',$4,'مورد تظهير',$5,'EGP','CONFIRMED',$5,1)`,
          [endPv, egId, 'PV-END-' + no, supOwe, amount],
        );
        await q(
          `INSERT INTO voucher_lines(id,company_id,voucher_id,cashbox_id,payment_method,amount,currency_code)
           VALUES ($1,$2,$3,$4,'CHECK',$5,'EGP')`,
          [endLine, egId, endPv, cashEg, amount],
        );
        await q(`UPDATE checks SET used_in_voucher_line_id=$1 WHERE id=$2`, [endLine, chkId]);
      }
    };

    await mkCheque('CHK-OVD-01', 600, -5, 'RECEIVED', cust1);
    await mkCheque('CHK-END-02', 900, 15, 'PAID_OUT', cust1);
    await mkCheque('CHK-RET-03', 250, -10, 'RETURNED', cust2);

    // Also TR cheque that must NEVER appear in EG branch cheques modal
    const rvTr = randomUUID();
    const chkTr = randomUUID();
    await q(
      `INSERT INTO vouchers(id,company_id,voucher_no,voucher_type,voucher_date,party_type,party_id,party_name,amount,currency_code,status,amount_usd,exchange_rate_to_usd)
       VALUES ($1,$2,'RV-TR-1','RECEIPT',current_date,'CUSTOMER',$3,'عميل تركيا',750,'TRY','CONFIRMED',750,1)`,
      [rvTr, trId, trCust],
    );
    await q(
      `INSERT INTO checks(id,company_id,check_no,bank_name,amount,currency_code,due_date,status)
       VALUES ($1,$2,'CHK-TR-99','Garanti',750,'TRY',current_date - 2,'RECEIVED')`,
      [chkTr, trId],
    );
    await q(
      `INSERT INTO voucher_lines(company_id,voucher_id,cashbox_id,payment_method,amount,currency_code,check_id)
       VALUES ($1,$2,$3,'CHECK',750,'TRY',$4)`,
      [trId, rvTr, cashTr, chkTr],
    );

    const { buildApp } = await import('../app.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const app = await buildApp();
    const tokEg = signAuthToken({ sub: egAdmin, companyId: egId, username: 'eg_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokTr = signAuthToken({ sub: trAdmin, companyId: trId, username: 'tr_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokSy = signAuthToken({ sub: syAdmin, companyId: syId, username: 'sy_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokViewer = signAuthToken({ sub: egViewer, companyId: egId, username: 'eg_view', role: 'viewer', permissions: [], isPlatformAdmin: false });

    const call = (path: string, tok: string) => app.inject({ method: 'GET', url: path, headers: { authorization: `Bearer ${tok}` } });

    // 1. Suppliers side filtering: creditors = WE_OWE (مستحق للموردين), debtors = OWES_US (مدفوع زيادة)
    const supCred = await call('/api/party-balances/suppliers?side=creditors', tokEg);
    assert.equal(supCred.statusCode, 200, supCred.body);
    const credRows = supCred.json().data.rows as Array<{ id: string }>;
    assert.deepEqual(credRows.map((r) => r.id), [supOwe]);

    const supDebt = await call('/api/party-balances/suppliers?side=debtors', tokEg);
    assert.equal(supDebt.statusCode, 200, supDebt.body);
    const debtRows = supDebt.json().data.rows as Array<{ id: string }>;
    assert.deepEqual(debtRows.map((r) => r.id), [supPaidExtra]);

    // 2. BranchCheques parity with Balance Summary KPIs (zero double-counting!)
    const custBal = await call('/api/party-balances/customers', tokEg);
    assert.equal(custBal.statusCode, 200, custBal.body);
    const egpSum = (custBal.json().data.summary as Array<Record<string, number>>).find((s) => s.currency === ('EGP' as never))!;
    assert.equal(egpSum.pendingCheques, 1500, 'غير المحصلة = 600 + 900 دون تكرار المتأخر أو المظهّر');
    assert.equal(egpSum.endorsedCheques, 900);
    assert.equal(egpSum.overdueCheques, 600);
    assert.equal(egpSum.returnedCheques, 250);

    for (const [bucket, expectedTotal, expectedCheckNos] of [
      ['any', 1500, ['CHK-OVD-01', 'CHK-END-02']],
      ['endorsed', 900, ['CHK-END-02']],
      ['overdue', 600, ['CHK-OVD-01']],
      ['returned', 250, ['CHK-RET-03']],
    ] as const) {
      const chRes = await call(`/api/party-balances/customers/cheques?bucket=${bucket}`, tokEg);
      assert.equal(chRes.statusCode, 200, chRes.body);
      const data = chRes.json().data;
      assert.equal(data.totalsByCurrency[0]?.amount, expectedTotal, `تطابق إجمالي شيكات ${bucket} مع البطاقة`);
      const gotNos = (data.rows as Array<{ checkNo: string }>).map((r) => r.checkNo).sort();
      assert.deepEqual(gotNos, [...expectedCheckNos].sort());
    }

    // 3. Filtered branch cheques honor search filter & exclude other customers
    const filtChq = await call(`/api/party-balances/customers/cheques?bucket=any&search=${encodeURIComponent('C-EG-2')}`, tokEg);
    assert.equal(filtChq.statusCode, 200);
    assert.equal(filtChq.json().data.rows.length, 0);

    // 4. Branch isolation (TR sees only CHK-TR-99; SY sees 0; Viewer is 403)
    const trChq = await call('/api/party-balances/customers/cheques?bucket=any', tokTr);
    assert.equal(trChq.statusCode, 200);
    assert.deepEqual(trChq.json().data.rows.map((r: { checkNo: string }) => r.checkNo), ['CHK-TR-99']);
    assert.equal((await call('/api/party-balances/customers/cheques?bucket=any', tokSy)).json().data.rows.length, 0);
    assert.equal((await call('/api/party-balances/customers/cheques?bucket=any', tokViewer)).statusCode, 403);

    await app.close();
  } finally {
    stm.__setStatementDbForTests(null);
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
