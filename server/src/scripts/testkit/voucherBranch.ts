/**
 * أداة اختبارات السندات: مخطط معزول باتصالات حقيقية متعددة، فتُجرَّب المعاملات المتزامنة والأقفال كما في التشغيل.
 * بيانات وهمية فقط، ولا تعمل إلا على قاعدة الاختبار المحلية (المنفذ 55483).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export const LOCAL_TESTS_OFF = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

export async function openVoucherBranches() {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const schema = 'vch_' + randomUUID().replaceAll('-', '');
  const setup = new pg.Client({ connectionString: url.href });
  await setup.connect();
  try {
    await setup.query(`CREATE SCHEMA ${schema}`);
    await setup.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await setup.query(await readFile(new URL(file, dir), 'utf8'));
  } finally { await setup.end(); }

  const pool = new pg.Pool({ connectionString: url.href, max: 8, options: `-c search_path=${schema},public` });
  const { setPoolOverrideForTests } = await import('../../db/pool.js');
  setPoolOverrideForTests(pool as never);
  const q = async (sql: string, p: unknown[] = []): Promise<any[]> => (await pool.query(sql, p)).rows;
  const { signAuthToken } = await import('../../middleware/auth.js');
  const { setCompanyActivationStatus } = await import('../../services/activationService.js');
  const { buildApp } = await import('../../app.js');
  const app = await buildApp();

  const branch = async (code: string, currency: string, opening: { cash?: number; bank?: number; wallet?: number; checks?: number } = {}) => {
    const co = randomUUID(), customer = randomUUID(), supplier = randomUUID();
    const box = { cash: randomUUID(), bank: randomUUID(), wallet: randomUUID(), checks: randomUUID() };
    await q('INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,$2,$2,true,$3)', [co, code, currency]);
    await setCompanyActivationStatus(pool as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [customer, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [supplier, co]);
    await q("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W1','مستودع')", [co]);
    await q(
      `INSERT INTO cashboxes(id,company_id,code,name,currency_code,opening_balance,current_balance,account_kind)
       VALUES ($1,$5,'C','الصندوق',$6,$7,$7,'CASH'),($2,$5,'B','البنك',$6,$8,$8,'BANK'),($3,$5,'W','المحفظة',$6,$9,$9,'WALLET'),($4,$5,'K','خزينة الشيكات',$6,$10,$10,'CHECKS')`,
      [box.cash, box.bank, box.wallet, box.checks, co, currency, opening.cash ?? 0, opening.bank ?? 0, opening.wallet ?? 0, opening.checks ?? 0]);
    const as = async (username: string, role = 'admin', matrix: string[] | null = null) => {
      const id = randomUUID();
      await q('INSERT INTO users(id,company_id,username,full_name,password_hash,role,is_active) VALUES ($1,$2,$3,$3,$4,$5,true)', [id, co, username, 'x', role]);
      if (matrix) {
        await q("UPDATE users SET perm_mode='CUSTOM' WHERE id=$1", [id]);
        for (const c of matrix) await q('INSERT INTO user_permission_grants(user_id, company_id, permission_code, granted_by) VALUES ($1,$2,$3,$1)', [id, co, c]);
      }
      const token = signAuthToken({ sub: id, companyId: co, username, role, permissions: [], isPlatformAdmin: false } as never);
      const raw = (method: Method, path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
      const call = async (method: Method, path: string, payload?: unknown): Promise<any> => {
        const r = await raw(method, path, payload);
        assert.ok(r.statusCode < 300, `${method} ${path}: ${r.statusCode} ${r.body}`);
        return r.json().data;
      };
      return { id, raw, call };
    };
    const admin = await as(`adm_${code}`);
    /** فاتورة مؤكدة جاهزة تفتح رصيداً، بلا مخزون. */
    const debt = async (side: 'sale' | 'purchase', no: string, total: number, ccy = currency) => {
      const id = randomUUID();
      const [table, party, pid] = side === 'sale' ? ['sales_invoices', 'customer_id', customer] : ['purchase_invoices', 'supplier_id', supplier];
      await q(`INSERT INTO ${table}(id,company_id,invoice_no,${party},invoice_date,document_status,currency_code,total_amount,remaining_amount,total_amount_usd,exchange_rate_to_usd,usd_converted,confirmed_at)
               VALUES ($1,$2,$3,$4,'2026-11-01','CONFIRMED',$5,$6::numeric,$6::numeric,$7,1,$8,now() - interval '1 hour')`, [id, co, no, pid, ccy, total, ccy === 'USD' ? total : 0, ccy === 'USD']);
      return id;
    };
    const voucher = async (type: 'RECEIPT' | 'PAYMENT', amount: number, extra: Record<string, unknown> = {}) => {
      const customerSide = (extra.partyType ?? (type === 'RECEIPT' ? 'CUSTOMER' : 'SUPPLIER')) === 'CUSTOMER';
      return (await admin.call('POST', '/api/vouchers', {
        voucherType: type, partyType: customerSide ? 'CUSTOMER' : 'SUPPLIER', partyId: customerSide ? customer : supplier, partyName: customerSide ? 'عميل' : 'مورد',
        amount, currencyCode: currency, convertToUsd: currency === 'USD', ...(extra.lines ? {} : { cashboxId: box.cash }), ...extra })) as { id: string; voucher_no: string };
    };
    const confirm = (id: string) => admin.call('PATCH', `/api/vouchers/${id}/confirm`, {});
    const posted = async (type: 'RECEIPT' | 'PAYMENT', amount: number, extra: Record<string, unknown> = {}) => { const v = await voucher(type, amount, extra); await confirm(v.id); return v; };
    const cancel = (id: string, reason = 'سبب الإلغاء') => admin.raw('PATCH', `/api/vouchers/${id}/cancel`, { reason });
    return { co, customer, supplier, box, as, admin, debt, voucher, confirm, posted, cancel };
  };

  const close = async () => {
    await app.close();
    setPoolOverrideForTests(null as never);
    await pool.end();
  };
  return { q, app, pool, branch, close };
}
