import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

const SKIP = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

async function runAllMigrations(client: pg.Client): Promise<void> {
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
    await client.query(await readFile(new URL(file, dir), 'utf8'));
  }
}

test('C-009: رقم فاتورة المصنعية في كشف المورد، وحالة الشيك في تفاصيل السند', { skip: SKIP }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET ||= 'c009-local-test-jwt-secret-32-chars-min';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c009_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    await runAllMigrations(db);
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const s = String(sql).trim().toUpperCase();
        if (s === 'BEGIN' || s.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (s === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (s === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });

    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const branch = async (code: string) => {
      const b = { co: randomUUID(), user: randomUUID(), cust: randomUUID(), supp: randomUUID(), box: randomUUID(), checks: randomUUID(), wh: randomUUID(), item: randomUUID(), partner: randomUUID(), account: randomUUID() };
      await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,$2,$2,true,'USD')", [b.co, code]);
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,$3,'x','admin',true)", [b.user, b.co, 'adm' + code]);
      await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [b.cust, b.co]);
      await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [b.supp, b.co]);
      await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code) VALUES ($1,$2,'MAIN','صندوق','USD')", [b.box, b.co]);
      await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,account_kind) VALUES ($1,$2,'CHK','شيكات','USD','CHECKS')", [b.checks, b.co]);
      await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','م1')", [b.wh, b.co]);
      await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'كتان','LN','meter',true)", [b.item, b.co]);
      const { setCompanyActivationStatus } = await import('../services/activationService.js');
      await setCompanyActivationStatus(fakeClient as never, b.co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C009' } as never);
      return b;
    };
    const a = await branch('CA');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tokenOf = (sub: string, username: string, role: string) => signAuthToken({ sub, companyId: a.co, username, role, permissions: [], isPlatformAdmin: false } as never);
    const admin = tokenOf(a.user, 'admCA', 'admin');
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, status = 200, token = admin) => {
      const r = await app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
      assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return r.json();
    };

    await t.test('كشف المورد: رقم الفاتورة بدل رقم القيد، والترتيب والأرصدة كما هي', async () => {
      const at = '2026-12-10T10:00:00Z';
      const { getGlAccountIdByKey, GL_KEYS } = await import('../services/glCoaService.js');
      const { ensureCompanyInvoiceGlAccounts } = await import('../services/glCoaService.js');
      await ensureCompanyInvoiceGlAccounts(fakeClient as never, a.co);
      const ap = await getGlAccountIdByKey(fakeClient as never, a.co, GL_KEYS.AP);
      /** قيود بنفس اللحظة: رقم القيد وحده يحسم ترتيبها، والرصيد الجاري يفضح أي تبديل. */
      const entry = async (no: string, type: string, sourceId: string | null, credit: number, debit: number) => {
        const id = randomUUID();
        await q("INSERT INTO journal_entries(id,company_id,entry_no,entry_date,description,source_type,source_id,status,created_at) VALUES ($1,$2,$3,'2026-12-10','قيد',$4,$5,'POSTED',$6)", [id, a.co, no, type, sourceId, at]);
        await q("INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,debit,credit,currency_code,party_type,party_id) VALUES ($1,$2,1,$3,$4,$5,'USD','SUPPLIER',$6)", [a.co, id, ap, debit, credit, a.supp]);
      };
      const invoice = async (no: string) => {
        const id = randomUUID();
        await q("INSERT INTO external_service_invoices(id,company_id,invoice_no,supplier_id,supplier_invoice_no,supplier_invoice_date,currency_code,total) VALUES ($1,$2,$3,$4,$3,'2026-12-10','USD',100)", [id, a.co, no, a.supp]);
        return id;
      };
      await entry('JE0000001', 'EXTERNAL_JOB_FEE', await invoice('XI0000009'), 100, 0);
      await entry('JE0000002', 'MANUAL', null, 0, 30);
      await entry('JE0000003', 'EXTERNAL_JOB_FEE', await invoice('XI0000001'), 50, 0);
      await entry('JE0000004', 'EXTERNAL_JOB_FEE', randomUUID(), 5, 0); // أجرة مهمة قديمة بلا فاتورة خدمات
      const st = (await call('GET', `/api/suppliers/${a.supp}/statement?currency=USD`)).data;
      assert.deepEqual(st.rows.map((r: Record<string, unknown>) => [r.documentNo, r.entryNo ?? null, r.credit, r.debit, r.balance]), [
        ['XI0000009', 'JE0000001', 100, 0, 100], ['JE0000002', null, 0, 30, 70], ['XI0000001', 'JE0000003', 50, 0, 120], ['JE0000004', null, 5, 0, 125],
      ]);
      assert.equal(st.totals.closingBalance, 125);
      const split = (await call('GET', `/api/suppliers/${a.supp}/statement-by-currency`)).data.byCurrency[0];
      assert.deepEqual(split.rows.map((r: { documentNo: string }) => r.documentNo), st.rows.map((r: { documentNo: string }) => r.documentNo));
    });

    await t.test('تفاصيل السند: رقم الشيك واستحقاقه وحالته بعد التثبيت وبعد التظهير', async () => {
      const id = (await call('POST', '/api/vouchers', { voucherType: 'RECEIPT', voucherDate: '2026-12-30', partyType: 'CUSTOMER', partyId: a.cust, partyName: 'عميل', amount: 40, currencyCode: 'USD', purpose: 'OTHER',
        lines: [{ cashboxId: a.checks, paymentMethod: 'CHECK', amount: 40, checkDetails: { checkNo: 'E-1', bankName: 'بنك', dueDate: '2027-01-20' } }] }, 201)).data.id as string;
      const check = async (v: string) => { const l = (await call('GET', `/api/vouchers/${v}`)).data.lines[0]; return [l.check_no ?? l.check_details?.checkNo, l.check_due_date ?? l.check_details?.dueDate, l.check_status]; };
      assert.deepEqual(await check(id), ['E-1', '2027-01-20', null]);
      await call('PATCH', `/api/vouchers/${id}/confirm`);
      assert.deepEqual(await check(id), ['E-1', '2027-01-20', 'RECEIVED']);
      const paid = (await call('POST', '/api/vouchers/endorse-check', { checkId: (await q('SELECT id FROM checks'))[0].id, partyType: 'SUPPLIER', partyId: a.supp, partyName: 'مورد', purpose: 'OTHER' }, 201)).data.id as string;
      assert.deepEqual([await check(id), await check(paid)], [['E-1', '2027-01-20', 'PAID_OUT'], ['E-1', '2027-01-20', 'PAID_OUT']]);
    });

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
