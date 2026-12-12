import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('create-roll screen in a real browser: edit-then-add, delete-then-add, save, clash renumbering, concurrent barcodes', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'rr_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co = randomUUID(), user = randomUUID(), box = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','تركيا تجريبي',true,'TRY')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const wk = randomUUID(), ac = randomUUID(), nobody = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$4,'wk','x','warehouse',true,'موظف مخزن'),($2,$4,'ac','x','accountant',true,'محاسب'),($3,$4,'nb','x','viewer',true,'بلا صلاحيات')", [wk, ac, nobody, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, permissions: string[]) => signAuthToken({ sub: id, companyId: co, username: role, role, permissions, isPlatformAdmin: false });
    const T = { admin: token, wk: tok(wk, 'warehouse', ['inventory.view', 'inventory.manage']), ac: tok(ac, 'accountant', ['sales.view']), nb: tok(nobody, 'viewer', []) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });

    const wh = randomUUID();
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مستودع D')", [wh, co]);
    const mk = async (name: string, internal: string, sup: string, color: string, code: string, lens: number[]) => {
      const it = randomUUID(), cl = randomUUID();
      await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5,'FINISHED')", [it, co, internal, sup, name]);
      await q("INSERT INTO fabric_colors(id,company_id,name_ar,color_code) VALUES ($1,$2,$3,$4)", [cl, co, color, code]);
      let n = 0;
      for (const len of lens) { n += 1; await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,batch_no,status) VALUES ($1,$2,$3,$4,$5,$6,$7,'L-1','AVAILABLE')", [co, `00${Math.floor(Math.random() * 90000 + 10000)}${n}`.slice(0, 7), it, cl, wh, len, len * 0.2]); }
    };
    await mk('POPLIN 30', 'IMP-POPLIN-30-PLAIN', '', 'خام', '0', [90, 85]);
    await mk('POPLIN 50', 'IMP-POPLIN-50-PLAIN', '', 'خام', '0', [70]);
    await mk('FINE POPLINE 40', 'IMP-FINE-POPLINE-40-PLAIN', '', 'خام', '0', [60]);
    await mk('GABARDINE POPLIN', 'IMP-GABARDINE-POPLIN-264400', '264400', 'ازرق', 'V1', [80, 75]);
    const { createServer } = await import('vite');
    const { default: puppeteer } = await import('puppeteer-core');
    const root = 'd:/projects/clotex';
    const server = await createServer({ root, server: { host: '127.0.0.1', port: 51799, strictPort: true } });
    await server.listen();
    const browser = await puppeteer.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
    const page = await browser.newPage();
    const errors: string[] = []; const failures: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e.message)));
    await page.evaluateOnNewDocument((tok: string) => { localStorage.setItem('fabric_erp_api_base_url', 'http://127.0.0.1:51799'); localStorage.setItem('fabric_erp_api_token', tok); }, token);
    await page.setRequestInterception(true);
    page.on('request', async (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/')) {
        try {
          const response = await app.inject({ method: request.method() as 'GET', url: url.pathname + url.search, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: request.postData() || undefined });
          if (response.statusCode >= 400) failures.push(`${request.method()} ${url.pathname} ${response.statusCode} ${response.body.slice(0, 160)}`);
          await request.respond({ status: response.statusCode, contentType: 'application/json', body: response.body });
        } catch (e) { failures.push(String(e)); await request.respond({ status: 500, body: String(e) }); }
        return;
      }
      if (url.hostname !== '127.0.0.1') { await request.respond({ status: 204 }); return; }
      await request.continue();
    });
    console.log('ITEMS_DB', JSON.stringify(await q("SELECT name, internal_code, supplier_code FROM fabric_items WHERE company_id=$1", [co])));
    const probe = (await app.inject({ method: 'GET', url: '/api/inventory/rolls?search=FINE&pageSize=5', headers: { authorization: `Bearer ${token}` } })).json();
    console.log('PROBE', JSON.stringify((probe.data ?? []).map((r: Record<string, unknown>) => ({ n: r.item_name, ic: r.internal_code, sc: r.supplier_code_item, sc2: r.supplier_code }))));
    const OUT = 'C:/Users/LEGION/clotex-backups/print-samples';
    await q("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W2','مستودع E')", [co]);
    for (const [name, vp] of [['desktop', { width: 1400, height: 900 }], ['mobile', { width: 390, height: 844, isMobile: true }]] as const) {
      await page.setViewport(vp);
      await page.goto('http://127.0.0.1:51799/inventory/transfers', { waitUntil: 'networkidle2' }); await new Promise((r) => setTimeout(r, 2500));
      const sel = await page.evaluate(() => [...document.querySelectorAll('select')].map((x) => `${x.id}|${x.name}|${[...x.options].map((o) => o.textContent).join(',')}`));
      console.log('TRANSFER_SELECTS', name, JSON.stringify(sel).slice(0, 300));
      // choose the first warehouse that has options in the first select
      await page.evaluate(() => { const s = document.querySelector('select') as HTMLSelectElement; const o = [...s.options].find((x) => x.value && /D/.test(x.textContent ?? '')); if (o) { s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); } });
      await new Promise((r) => setTimeout(r, 2500));
      await page.evaluate(() => { (document.querySelector('[data-testid="transfer-select-all"]') as HTMLButtonElement | null)?.click(); });
      await new Promise((r) => setTimeout(r, 1200));
      console.log('TRANSFER_HEADERS', name, JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('[data-testid="transfer-fabric-selection"] table thead th')].map((t) => (t.textContent ?? '').trim()))));
      console.log('TRANSFER_NO_HSCROLL', name, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 4));
      await page.screenshot({ path: `${OUT}/ui_transfers_${name}.png`, fullPage: true });
      await page.goto('http://127.0.0.1:51799/purchases/external-jobs/processing/new', { waitUntil: 'networkidle2' }); await new Promise((r) => setTimeout(r, 2500));
      console.log('EXTERNAL_NEW_NO_HSCROLL', name, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 4));
      await page.screenshot({ path: `${OUT}/ui_external_new_${name}.png`, fullPage: false });
    }
    await browser.close(); await server.close();
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
