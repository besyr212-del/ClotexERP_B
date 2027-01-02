import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

const chrome = [process.env.CHROME_PATH, '/opt/pw-browsers/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe']
  .filter(Boolean).find((p) => existsSync(p as string)) as string;

test('C-121: أزرار إلغاء مسودة السند والمسير المعتمد غير المدفوع وحسم العميل، من الشاشة نفسها', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..').replace(/^[a-z]:/, (m) => m.toUpperCase());
  const fixture = path.join(root, `c121-${randomUUID().slice(0, 8)}.tmp.html`);
  let server: import('vite').ViteDevServer | undefined;
  let browser: import('puppeteer-core').Browser | undefined;
  try {
    const { q } = hr;
    const br = await hr.branch('EG', 'فرع مصر', 'EGP');
    const box = await br.box('EG-CASH', 'CASH', 'EGP');
    const emp = await br.employee({ hireDate: '2026-01-01', baseSalary: 1000, currencyCode: 'EGP' });
    const cust = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name,is_active) VALUES ($1,$2,'C1','عميل تجربة',true)", [cust, br.co]);
    const today = new Date().toISOString().slice(0, 10);
    await br.admin.call('POST', '/api/accounts-tree/seed-operating', {});
    const je = randomUUID();
    await q("INSERT INTO journal_entries(id,company_id,entry_no,entry_date,source_type,source_id,description,status) VALUES ($1,$2,'JE-OP',$3,'OPENING',$4,'رصيد افتتاحي','POSTED')", [je, br.co, today, cust]);
    await q(`INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,party_type,party_id,description,debit,credit,currency_code)
      SELECT $1::uuid,$2::uuid,1,(SELECT id FROM gl_accounts WHERE company_id=$1 AND system_key='GL_AR'),'CUSTOMER',$3::uuid,'رصيد افتتاحي',500,0,'EGP'
      UNION ALL SELECT $1::uuid,$2::uuid,2,(SELECT id FROM gl_accounts WHERE company_id=$1 AND system_key IS DISTINCT FROM 'GL_AR' ORDER BY code DESC LIMIT 1),NULL,NULL::uuid,'مقابل',0,500,'EGP'`, [br.co, je, cust]);
    const disc = await br.admin.call('POST', '/api/customer-discounts', { customerId: cust, discountDate: today, amount: 50, currencyCode: 'EGP', convertToUsd: false });
    const run = await br.admin.call('POST', '/api/payroll/runs', { periodMonth: 6, periodYear: 2026, lines: [{ employeeId: emp.id, baseSalary: 1000, allowances: 0, deductions: 0 }] });
    await br.admin.call('PATCH', `/api/payroll/runs/${run.id}/confirm`, {});
    const vid = (await q("INSERT INTO vouchers(company_id,voucher_no,voucher_type,voucher_date,party_type,party_id,party_name,cashbox_id,amount,currency_code,status) VALUES ($1,'SD-T1','PAYMENT',$2,'CUSTOMER',$3,'عميل تجربة',$4,20,'EGP','DRAFT') RETURNING id", [br.co, today, cust, box]))[0].id as string;
    const before = await br.balance(box);

    await writeFile(fixture, `<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { ToastProvider } from '/src/components/NonBlockingToast.tsx';
import { BondDetails } from '/src/pages/BondDetails.tsx';
import { Salaries } from '/src/pages/Salaries.tsx';
import { CustomerStatement } from '/src/pages/customers/CustomerStatement.tsx';
import '/src/i18n/config.ts';
import '/src/index.css';
const h = React.createElement;
createRoot(document.getElementById('root')).render(h(MemoryRouter, { initialEntries: [decodeURIComponent(location.hash.slice(1))] }, h(ToastProvider, null, h(Routes, null,
  h(Route, { path: '/bonds/records/:id', element: h(BondDetails) }), h(Route, { path: '/salaries', element: h(Salaries) }), h(Route, { path: '/customers/statement', element: h(CustomerStatement) })))));
</script></body></html>`, 'utf8');
    const { createServer } = await import('vite');
    const { default: puppeteer } = await import('puppeteer-core');
    const port = 52200 + Math.floor(Math.random() * 100);
    server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true }, logLevel: 'error' });
    await server.listen();
    browser = await puppeteer.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
    const errors: string[] = [];
    const open = async (route: string) => {
      const page = await browser!.newPage();
      page.setDefaultTimeout(40000);
      await page.setViewport({ width: 1280, height: 900 });
      page.on('pageerror', (e) => errors.push((e as Error).message));
      page.on('dialog', (d) => void d.accept());
      await page.evaluateOnNewDocument((tok, p) => {
        localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
        localStorage.setItem('fabric_erp_api_token', tok);
      }, 'test', port);
      await page.setRequestInterception(true);
      page.on('request', async (r) => {
        const u = new URL(r.url());
        if (u.pathname.startsWith('/api/')) {
          const body = r.postData();
          const res = await br.admin.raw(r.method() as 'GET', u.pathname + u.search, body ? JSON.parse(body) : undefined);
          await r.respond({ status: res.statusCode, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: res.body });
        } else if (u.hostname !== '127.0.0.1' || u.pathname === '/favicon.ico') await r.respond({ status: 204 });
        else await r.continue();
      });
      await page.goto(`http://127.0.0.1:${port}/${path.basename(fixture)}#${encodeURIComponent(route)}`, { waitUntil: 'domcontentloaded' });
      return page;
    };
    const shot = async (page: import('puppeteer-core').Page, name: string) => { if (process.env.C121_SHOTS) await page.screenshot({ path: `${process.env.C121_SHOTS}/${name}.png` }); };
    const clickVisible = (page: import('puppeteer-core').Page, testId: string) => page.waitForFunction((id) => {
      const b = [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)].find((x) => x.offsetParent);
      b?.click();
      return Boolean(b);
    }, {}, testId);
    const giveReason = async (page: import('puppeteer-core').Page, name: string) => {
      await page.waitForSelector('[data-testid="reason-dialog"] textarea');
      assert.equal(await page.$eval('[data-testid="reason-confirm"]', (b) => (b as HTMLButtonElement).disabled), true, 'لا تنفيذ بلا سبب');
      await page.type('[data-testid="reason-dialog"] textarea', 'تجربة إلغاء');
      await shot(page, name);
      await page.click('[data-testid="reason-confirm"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="reason-dialog"]'));
    };

    const bond = await open(`/bonds/records/${vid}`);
    await bond.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'إلغاء المسودة'));
    await shot(bond, 'bond');
    await bond.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'إلغاء المسودة')!.click());
    await bond.waitForSelector('[data-testid="voucher-cancel-reason"]');
    await bond.type('[data-testid="voucher-cancel-reason"]', 'تجربة إلغاء');
    await bond.click('[data-testid="voucher-cancel-confirm"]');
    await bond.waitForFunction(() => ![...document.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'إلغاء المسودة'));
    await bond.close();
    assert.equal((await q('SELECT status FROM vouchers WHERE id=$1', [vid]))[0].status, 'CANCELLED');
    assert.equal(await br.balance(box), before, 'المسودة لا تحرّك الصندوق');

    const sal = await open('/salaries');
    await clickVisible(sal, 'payroll-run-cancel');
    await giveReason(sal, 'run');
    await sal.waitForFunction(() => !document.querySelector('[data-testid="payroll-run-cancel"]'));
    await sal.close();
    assert.equal((await q('SELECT status FROM payroll_runs WHERE id=$1', [run.id]))[0].status, 'CANCELLED');

    const st = await open(`/customers/statement?customerId=${cust}`);
    await clickVisible(st, 'customer-discount-cancel');
    await giveReason(st, 'discount');
    await st.waitForFunction(() => !document.querySelector('[data-testid="customer-discount-cancel"]'));
    await st.close();
    const [d] = await q('SELECT status, cancellation_reason AS reason FROM customer_discounts WHERE id=$1', [disc.id]);
    assert.deepEqual([d.status, d.reason], ['CANCELLED', 'تجربة إلغاء']);
    const [gl] = await q('SELECT COALESCE(SUM(debit),0)::float AS d, COALESCE(SUM(credit),0)::float AS c FROM journal_lines WHERE company_id=$1', [br.co]);
    assert.ok(Math.abs(gl.d - gl.c) < 0.0001);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await unlink(fixture).catch(() => undefined);
    await hr.close();
  }
});
