import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

const CODE = 'p:dashboard.cash_totals.view';
const TOTALS = ['total_cash_by_currency', 'receipt_by_currency', 'payment_by_currency'];

/** C-032: مجاميع الصناديق بالشاشة الرئيسية بصلاحية مستقلة، يحجبها الخادم، وتُمنح وتُلغى لأي موظف. */
test('C-032: dashboard cash totals permission', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const schema = 'c032_' + randomUUID().replaceAll('-', '');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const pool = new pg.Pool({ connectionString: url.href, max: 4, options: `-c search_path=${schema},public` });
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  const { buildApp } = await import('../app.js');
  const app = await buildApp();
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    const files = (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort();
    const sqlOf = (f: string) => readFile(new URL(f, dir), 'utf8');
    const own = files.find((f) => f.startsWith('320_'))!;
    for (const f of files) if (f < own) await db.query(await sqlOf(f));
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = (await q("INSERT INTO companies(code,name,is_active) VALUES ('TR','فرع',true) RETURNING id"))[0].id as string;
    const mk = async (name: string, role: string, mode: string) => (await q("INSERT INTO users(company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,'x',$3,true,$4) RETURNING id", [co, name, role, mode]))[0].id as string;
    const users = {
      admin: await mk('admin', 'admin', 'ROLE'), acc: await mk('acc', 'accountant', 'ROLE'), accCustom: await mk('accc', 'accountant', 'CUSTOM'),
      manager: await mk('mgr', 'manager', 'ROLE'), stock: await mk('stk', 'inventory', 'ROLE'), viewer: await mk('vw', 'viewer', 'ROLE'), viewerCustom: await mk('vwc', 'viewer', 'CUSTOM'),
    };
    // «مشاهد» مخصّص يملك السندات والصناديق أصلاً: لا تكفي وحدها
    for (const c of ['p:treasury.cashboxes.view', 'p:treasury.vouchers.view']) await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [users.viewerCustom, co, c]);
    await q("INSERT INTO cashboxes(company_id,code,name,currency_code,current_balance,is_active) VALUES ($1,'M','صندوق','USD',777,true)", [co]);

    for (const f of files) if (f >= own) await db.query(await sqlOf(f));
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(db as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C032' } as never);
    setPoolOverrideForTests(pool as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const roleOf: Record<string, string> = { admin: 'admin', acc: 'accountant', accCustom: 'accountant', manager: 'manager', stock: 'inventory', viewer: 'viewer', viewerCustom: 'viewer' };
    const tokens = Object.fromEntries(Object.entries(users).map(([k, id]) => [k, signAuthToken({ sub: id, companyId: co, username: k, role: roleOf[k], permissions: [], isPlatformAdmin: false })]));
    const sees = async (who: keyof typeof users) => {
      const r = await app.inject({ method: 'GET', url: '/api/reports/dashboard-summary', headers: { authorization: `Bearer ${tokens[who]}` } });
      assert.equal(r.statusCode, 200, r.body);
      const got = TOTALS.filter((k) => k in r.json().data);
      if (!got.length) assert.doesNotMatch(r.body, /777/, `${who}: لا رقم في الرد`);
      else assert.match(r.body, /777/);
      assert.ok(got.length === 0 || got.length === 3);
      return got.length === 3;
    };
    const save = async (who: keyof typeof users, codes: string[]) => {
      const r = await app.inject({ method: 'PUT', url: `/api/system/users/${users[who]}/permissions`, headers: { authorization: `Bearer ${tokens.admin}` }, payload: { mode: 'CUSTOM', codes } });
      assert.equal(r.statusCode, 200, r.body);
    };

    await t.test('الافتراضي: المدير والمحاسب (بالدور وبالمخصّص) فقط', async () => {
      const got: Record<string, boolean> = {};
      for (const k of Object.keys(users) as Array<keyof typeof users>) got[k] = await sees(k);
      assert.deepEqual(got, { admin: true, acc: true, accCustom: true, manager: false, stock: false, viewer: false, viewerCustom: false });
    });
    await t.test('منحها ثم إلغاؤها يسري على الجلسة المفتوحة نفسها، مهما كان الدور الأساسي', async () => {
      await save('viewerCustom', [CODE]);
      assert.equal(await sees('viewerCustom'), true);
      await save('viewerCustom', []);
      assert.equal(await sees('viewerCustom'), false);
      await save('accCustom', ['p:treasury.cashboxes.view']);
      assert.equal(await sees('accCustom'), false);
    });
    await t.test('إعادة تشغيل الترحيل لا تعيد ما أُلغي', async () => {
      await q("DELETE FROM role_permissions WHERE permission_id=(SELECT id FROM permissions WHERE code='dashboard.cash_totals') AND role_id=(SELECT id FROM roles WHERE code='accountant')");
      await db.query(await sqlOf(own));
      assert.equal(await sees('accCustom'), false);
      assert.equal(await sees('acc'), false);
      assert.equal(await sees('admin'), true);
    });
  } finally {
    await app.close();
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await db.end();
  }
});
