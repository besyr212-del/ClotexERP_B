/**
 * أداة اختبارات الموارد البشرية: كل الترحيلات في مخطط معزول داخل معاملة واحدة تُلغى في النهاية.
 * بيانات وهمية فقط، ولا تعمل إلا على قاعدة الاختبار المحلية (المنفذ 55483).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';

export const LOCAL_TESTS_OFF = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type HrBranch = Awaited<ReturnType<typeof openHrBranches>>;

export async function openHrBranches() {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../../db/pool.js');
  await db.query('BEGIN');
  const schema = 'hr_' + randomUUID().replaceAll('-', '');
  await db.query(`CREATE SCHEMA ${schema}`);
  await db.query(`SET LOCAL search_path TO ${schema},public`);
  const dir = new URL('../../db/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
  let sp = 0;
  const client = {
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
  setPoolOverrideForTests({ connect: async () => client, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined } as never);
  const q = async (sql: string, p: unknown[] = []): Promise<any[]> => (await db.query(sql, p)).rows;
  const { signAuthToken } = await import('../../middleware/auth.js');
  const { setCompanyActivationStatus } = await import('../../services/activationService.js');
  const { buildApp } = await import('../../app.js');
  const app = await buildApp();

  /** فرع جديد بمدير كامل الصلاحية. `as` يعطي مستخدماً بصلاحيات محددة. */
  const branch = async (code: string, name: string, currency: string) => {
    const co = randomUUID();
    await q('INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,$2,$3,true,$4)', [co, code, name, currency]);
    await setCompanyActivationStatus(client as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const as = async (username: string, role = 'custom', permissions: string[] = []) => {
      const id = randomUUID();
      await q('INSERT INTO users(id,company_id,username,full_name,password_hash,role,is_active) VALUES ($1,$2,$3,$3,$4,$5,true)', [id, co, username, 'x', role]);
      const token = signAuthToken({ sub: id, companyId: co, username, role, permissions, isPlatformAdmin: false } as never);
      const raw = (method: Method, path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
      const call = async (method: Method, path: string, payload?: unknown): Promise<any> => {
        const r = await raw(method, path, payload);
        assert.ok(r.statusCode < 300, `${method} ${path}: ${r.statusCode} ${r.body}`);
        return r.json().data;
      };
      /** يتأكد من الرفض ويعيد الرسالة. */
      const refused = async (method: Method, path: string, payload: unknown, status = 400): Promise<string> => {
        const r = await raw(method, path, payload);
        assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
        return r.json().message as string;
      };
      return { id, raw, call, refused };
    };
    const admin = await as(`adm_${code}`, 'admin');
    const box = async (boxCode: string, kind: string, boxCurrency = currency, balance = 100000) => {
      const id = randomUUID();
      await q('INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$2,$3,$3,$4,$5,$6)', [id, co, boxCode, boxCurrency, balance, kind]);
      return id;
    };
    const balance = async (id: string) => Number((await q('SELECT current_balance b FROM cashboxes WHERE id=$1', [id]))[0].b);
    const employee = (payload: Record<string, unknown>) =>
      admin.call('POST', '/api/payroll/employees', { employeeCode: `E${randomUUID().slice(0, 6)}`, fullName: 'موظف تجريبي', baseSalary: 6000, ...payload });
    return { co, admin, as, box, balance, employee };
  };
  /** كل قيد متوازن. */
  const assertBalanced = async (co: string) => {
    const bad = await q('SELECT entry_id, sum(debit) d, sum(credit) c FROM journal_lines WHERE company_id=$1 GROUP BY 1 HAVING abs(sum(debit)-sum(credit)) > 0.005', [co]);
    assert.deepEqual(bad, []);
  };
  const close = async () => {
    await app.close();
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  };
  return { q, branch, assertBalanced, close, client };
}
