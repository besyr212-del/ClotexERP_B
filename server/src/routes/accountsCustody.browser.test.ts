import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import pg from 'pg';

// اختبار حقيقي في متصفح Chrome لشاشتي «شجرة الحسابات» و«العهد والتسويات» على قاعدة اختبار معزولة (لا إنتاج).
test('accounts tree + custody screens in a real browser', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..').replace(/^[a-z]:/, (m) => m.toUpperCase());
  const fixture = path.join(root, 'accounts-screens-check.tmp.html');
  let server: import('vite').ViteDevServer | undefined; let browser: import('puppeteer-core').Browser | undefined;
  const errors: string[] = []; const failures: string[] = [];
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
    const co = randomUUID(), user = randomUUID(), cb = randomUUID(), emp = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'EG','مصر تجريبي',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$2,'CU','صندوق دولار','USD',100000,'CASH')", [cb, co]);
    await q("INSERT INTO payroll_employees(id,company_id,employee_code,full_name) VALUES ($1,$2,'E1','أحمد الموظف')", [emp, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: user, companyId: co, username: 'admin', role: 'admin', permissions: [], isPlatformAdmin: false });
    const seedRes = await app.inject({ method: 'POST', url: '/api/accounts-tree/seed-operating', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: '{}' });
    assert.equal(seedRes.statusCode, 200, seedRes.body);

    const html = `<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">import React from'react';import{createRoot}from'react-dom/client';import{MemoryRouter}from'react-router-dom';import{ToastProvider}from'/src/components/NonBlockingToast.tsx';import{ChartOfAccounts}from'/src/pages/ChartOfAccounts.tsx';import{Custody}from'/src/pages/Custody.tsx';import{PaymentBonds}from'/src/pages/PaymentBonds.tsx';import{CollectionBonds}from'/src/pages/CollectionBonds.tsx';import{AccountingReports}from'/src/pages/AccountingReports.tsx';import'/src/i18n/config.ts';import'/src/index.css';const which=location.hash.slice(1);createRoot(document.getElementById('root')).render(React.createElement(MemoryRouter,null,React.createElement(ToastProvider,null,React.createElement({custody:Custody,payment:PaymentBonds,collection:CollectionBonds,reports:AccountingReports}[which]||ChartOfAccounts))));</script></body></html>`;
    await writeFile(fixture, html, 'utf8');
    const { createServer } = await import('vite'); const { default: puppeteer } = await import('puppeteer-core');
    server = await createServer({ root, server: { host: '127.0.0.1', port: 51823, strictPort: true } });
    await server.listen();
    browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
    const page = await browser.newPage(); page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', async (d) => { await d.accept('سبب اختبار'); });
    await page.evaluateOnNewDocument((tok) => { localStorage.setItem('fabric_erp_api_base_url', 'http://127.0.0.1:51823'); localStorage.setItem('fabric_erp_api_token', tok); }, token);
    await page.setRequestInterception(true);
    page.on('request', async (request) => {
      const u = new URL(request.url());
      if (u.pathname.startsWith('/api/')) {
        try {
          const body = request.postData();
          const res = await app.inject({ method: request.method() as 'GET', url: u.pathname + u.search, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { payload: body } : {}) });
          if (res.statusCode >= 400) failures.push(`${request.method()} ${u.pathname}: ${res.statusCode} ${res.body}`);
          await request.respond({ status: res.statusCode, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: res.body });
        } catch (e) { failures.push(String(e)); await request.respond({ status: 500, body: String(e) }); }
        return;
      }
      if (u.hostname !== '127.0.0.1' || u.pathname === '/favicon.ico') { await request.respond({ status: 204 }); return; }
      await request.continue();
    });
    const clickText = (sel: string, text: string) => page.evaluate((s, t) => { const b = Array.from(document.querySelectorAll(s)).find((x) => (x.textContent ?? '').trim().includes(t)) as HTMLElement | undefined; if (!b) throw new Error('no ' + t); b.click(); }, sel, text);
    const typeInto = async (sel: string, text: string) => { await page.waitForSelector(sel); await page.click(sel, { clickCount: 3 }); await page.type(sel, text); };

    const pickFirst = async (testId: string) => { await page.waitForSelector(`[data-testid="${testId}-input"]`); await page.click(`[data-testid="${testId}-input"]`); await page.waitForSelector(`[data-testid="${testId}-opt"]`); await page.click(`[data-testid="${testId}-opt"]`); };
    // ───── شجرة الحسابات ─────
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto('http://127.0.0.1:51823/accounts-screens-check.tmp.html#coa', { waitUntil: 'networkidle0' });
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    const search = 'input[placeholder="بحث بالرقم أو الاسم"]';
    await typeInto(search, '1150');
    await page.waitForSelector('[data-testid="acc-row-1150"]');
    await typeInto(search, '');
    await clickText('button', 'حساب رئيسي'); await typeInto('[data-testid="acc-name"]', 'حساب اختبار المتصفح');
    await page.evaluate(() => { const s = Array.from(document.querySelectorAll('select')).find((x) => Array.from(x.options).some((o) => o.value === 'ASSET')) as HTMLSelectElement; const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!; set.call(s, 'ASSET'); s.dispatchEvent(new Event('change', { bubbles: true })); });
    await clickText('[data-testid="acc-save"]', 'حفظ');
    await page.waitForFunction(() => document.body.innerText.includes('حساب اختبار المتصفح'));
    assert.equal((await q("SELECT count(*)::int n FROM gl_accounts WHERE company_id=$1 AND name='حساب اختبار المتصفح'", [co]))[0].n, 1, 'أُنشئ الحساب');
    await typeInto(search, '1161'); await page.waitForSelector('[data-testid="acc-row-1161"]'); await clickText('[data-testid="acc-row-1161"]', '1161'); await page.waitForFunction(() => document.body.innerText.includes('كشف الحساب'));
    await clickText('button', 'عرض'); await page.waitForSelector('[data-testid="statement-table"]');
    await new Promise((r) => setTimeout(r, 4600)); await page.screenshot({ path: path.join(root, '..', 'clotex-accounts-tree.png'), fullPage: false });

    // ───── العهد والتسويات ─────
    await page.setViewport({ width: 390, height: 844 });
    await page.goto('http://127.0.0.1:51823/accounts-screens-check.tmp.html#custody', { waitUntil: 'networkidle0' }); await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-testid="custody-new"]');
    await clickText('[data-testid="custody-new"]', 'عهدة جديدة');
    await typeInto('[data-testid="holder-search"]', 'أحمد');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some((b) => b.textContent?.includes('أحمد الموظف')));
    await clickText('button', 'أحمد الموظف'); await typeInto('[data-testid="custody-purpose"]', 'مشتريات اختبار');
    await clickText('[data-testid="custody-save"]', 'حفظ');
    await page.waitForSelector('[data-testid="custody-detail"]');
    await clickText('[data-testid="btn-disburse"]', 'صرف العهدة');
    await page.waitForSelector('[data-testid="cash-box"]');
    await page.waitForFunction(() => (document.querySelector('[data-testid="cash-box"]') as HTMLSelectElement).options.length > 1);
    await page.select('[data-testid="cash-box"]', cb); await typeInto('[data-testid="cash-amount"]', '1000');
    await clickText('[data-testid="cash-confirm"]', 'تأكيد');
    await page.waitForFunction(() => (document.querySelector('[data-testid="custody-detail"]') as HTMLElement | null)?.innerText.includes('1,000.00') === true);
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [cb]))[0].current_balance), 99000, 'خُصم من الصندوق');
    // تسوية مصروف
    await clickText('[data-testid="btn-settle"]', 'تسوية'); await page.waitForSelector('[data-testid="gl-account-select"]');
    await pickFirst('gl-account-select');
    await page.type('input[placeholder="المبلغ"]', '400');
    await clickText('[data-testid="settle-save"]', 'حفظ كمسودة');
    await page.waitForSelector('[data-testid^="approve-"]');
    await page.click('[data-testid^="approve-"]');
    await page.waitForFunction(() => document.querySelector('[data-testid^="approve-"]') === null);
    await page.waitForFunction(() => (document.querySelector('[data-testid="custody-detail"]') as HTMLElement).innerText.includes('600.00'));
    assert.equal(Number((await q("SELECT count(*)::int n FROM custody_settlements WHERE status='APPROVED'"))[0].n), 1, 'اعتُمدت التسوية');
    console.log('RECT detail', JSON.stringify(await page.evaluate(() => { const r = (document.querySelector('[data-testid="custody-detail"]') as HTMLElement).getBoundingClientRect(); return { l: r.left, r: r.right, iw: innerWidth }; })));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, 'لا تمرير أفقي على الجوال');
    await new Promise((r) => setTimeout(r, 4600)); await page.screenshot({ path: path.join(root, '..', 'clotex-custody-mobile.png'), fullPage: false });
    // ───── سندا الصرف والقبض بنوع الطرف «حساب محاسبي» ─────
    await page.setViewport({ width: 1280, height: 1000 });
    for (const [hash, shot] of [['payment', 'clotex-voucher-payment-gl.png'], ['collection', 'clotex-voucher-receipt-gl.png']] as const) {
      await page.goto(`http://127.0.0.1:51823/accounts-screens-check.tmp.html#${hash}`, { waitUntil: 'networkidle0' });
      await page.reload({ waitUntil: 'networkidle0' });
      await page.waitForFunction(() => Array.from(document.querySelectorAll('select')).some((s) => Array.from(s.options).some((o) => o.value === 'GL_ACCOUNT')));
      await page.evaluate(() => { const s = Array.from(document.querySelectorAll('select')).find((x) => Array.from(x.options).some((o) => o.value === 'GL_ACCOUNT')) as HTMLSelectElement; const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!; set.call(s, 'GL_ACCOUNT'); s.dispatchEvent(new Event('change', { bubbles: true })); });
      await pickFirst('gl-account-select');
      await page.waitForSelector('[data-testid="gl-voucher-panel"]');
      await new Promise((r) => setTimeout(r, 4600)); await page.screenshot({ path: path.join(root, '..', shot), fullPage: false });
    }
    // سجل العمليات بالعربية للعهدة
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto('http://127.0.0.1:51823/accounts-screens-check.tmp.html#custody', { waitUntil: 'networkidle0' }); await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-testid="custody-table"] tbody tr'); await page.click('[data-testid="custody-table"] tbody tr');
    await page.waitForSelector('[data-testid="btn-custody-audit"]'); await page.click('[data-testid="btn-custody-audit"]');
    await page.waitForSelector('[data-testid="audit-modal"]');
    await page.waitForFunction(() => (document.querySelector('[data-testid="audit-modal"]') as HTMLElement).innerText.includes('صرف'));
    assert.equal(/CUSTODY_|GL_ACCOUNT_/.test(await page.evaluate(() => (document.querySelector('[data-testid="audit-modal"]') as HTMLElement).innerText)), false, 'سجل العمليات معرّب بالكامل');
    await new Promise((r) => setTimeout(r, 4600)); await page.screenshot({ path: path.join(root, '..', 'clotex-custody-audit.png'), fullPage: false });
    // التقارير المحاسبية
    await page.goto('http://127.0.0.1:51823/accounts-screens-check.tmp.html#reports', { waitUntil: 'networkidle0' }); await page.reload({ waitUntil: 'networkidle0' });
    for (const [tab, shot, sel] of [['tb', 'clotex-report-trial-balance.png', 'tb-totals'], ['pl', 'clotex-report-income.png', 'pl-status'], ['others', 'clotex-report-others.png', 'others-table']] as const) {
      await page.waitForSelector(`[data-testid="rep-tab-${tab}"]`); await page.click(`[data-testid="rep-tab-${tab}"]`);
      await page.click('[data-testid="rep-run"]').catch(() => undefined);
      await page.waitForSelector(`[data-testid="${sel}"]`);
      await new Promise((r) => setTimeout(r, 4600)); await page.screenshot({ path: path.join(root, '..', shot), fullPage: false });
    }
    // دفتر الأستاذ: رقم المستند رابط يفتح مصدر القيد (تسوية العهدة المعتمدة)
    await page.click('[data-testid="rep-tab-gl"]'); await page.click('[data-testid="rep-run"]');
    await page.waitForSelector('[data-testid="doc-link-entry"]');
    await page.click('[data-testid="doc-link-entry"]');
    await page.waitForSelector('[data-testid="entry-source-modal"]');
    await page.waitForFunction(() => (document.querySelector('[data-testid="entry-source-modal"]') as HTMLElement).innerText.includes('رقم القيد'));
    await new Promise((r) => setTimeout(r, 4600)); await page.screenshot({ path: path.join(root, '..', 'clotex-ledger-entry-source.png'), fullPage: false });
    // سند صرف: بحث تفاعلي عن العميل/المورد
    await page.goto('http://127.0.0.1:51823/accounts-screens-check.tmp.html#payment', { waitUntil: 'networkidle0' }); await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('select');
    assert.equal(await page.evaluate(() => document.querySelector('input[role="combobox"]') !== null), true, 'حقل بحث المورد (SmartPartySearch) موجود');
    assert.deepEqual(errors, []);
    assert.deepEqual(failures, []);
    console.log('accounts tree + custody browser: create account, statement, custody disburse/settle/approve passed');
  } finally {
    await browser?.close();
    if (server) { await server.waitForRequestsIdle(); await server.close(); await server.watcher.close(); }
    await unlink(fixture).catch(() => undefined);
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
