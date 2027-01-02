import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import pg from 'pg';

function resolveChromeExecutable(): string {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean) as string[];
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

test(
  'C-059: CollectionBonds and PaymentBonds block saving when party name is typed without selecting from dropdown, block OTHER empty or matching registered party, and save properly once selected (receipt, payment draft, confirm, and check endorsement)',
  { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' },
  async () => {
    const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(url.port, '55483');
    process.env.DATABASE_URL ||= url.href;

    const db = new pg.Client({ connectionString: url.href });
    await db.connect();
    const { setPoolOverrideForTests } = await import('../db/pool.js');
    const root = path
      .resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
      .replace(/^[a-z]:/, (m) => m.toUpperCase());
    const fixture = path.join(root, `c059-voucher-party-check-${randomUUID().slice(0, 8)}.tmp.html`);
    let server: import('vite').ViteDevServer | undefined;
    let browser: import('puppeteer-core').Browser | undefined;
    const pageErrors: string[] = [];
    const writeRequests: Array<{ method: string; pathname: string; body: any }> = [];

    try {
      await db.query('BEGIN');
      const schema = 'c059_' + randomUUID().replaceAll('-', '');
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

      const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
      const co = randomUUID();
      const userId = randomUUID();
      const cashboxId = randomUUID();
      const custId = randomUUID();
      const supId = randomUUID();

      await q(
        "INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR-TEST','فرع اختبار',true,'USD')",
        [co],
      );
      await q(
        "INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'acct','x','admin',true)",
        [userId, co],
      );
      await q(
        "INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind,is_active) VALUES ($1,$2,'CB-USD','صندوق الدولار','USD',50000,'CASH',true)",
        [cashboxId, co],
      );
      await q(
        "INSERT INTO customers(id,company_id,code,name,phone,is_active) VALUES ($1,$2,'C-101','عميل الاختبار الأول','0500000001',true)",
        [custId, co],
      );
      await q(
        "INSERT INTO suppliers(id,company_id,code,name,phone,is_active) VALUES ($1,$2,'S-201','مورد الاختبار الأول','0500000002',true)",
        [supId, co],
      );

      const { setCompanyActivationStatus } = await import('../services/activationService.js');
      await setCompanyActivationStatus(
        fakeClient as never,
        co,
        { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never,
      );
      const { signAuthToken } = await import('../middleware/auth.js');
      const { buildApp } = await import('../app.js');
      const app = await buildApp();
      const token = signAuthToken({
        sub: userId,
        companyId: co,
        username: 'acct',
        role: 'admin',
        permissions: [],
        isPlatformAdmin: false,
      });

      await app.inject({
        method: 'POST',
        url: '/api/accounts-tree/seed-operating',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        payload: '{}',
      });

      const seedCheckVoucher = await app.inject({
        method: 'POST',
        url: '/api/vouchers',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        payload: JSON.stringify({
          voucherType: 'RECEIPT',
          partyType: 'CUSTOMER',
          partyId: custId,
          partyName: 'عميل الاختبار الأول',
          amount: 500,
          currencyCode: 'USD',
          paymentMethod: 'OTHER',
          lines: [
            {
              paymentMethod: 'CHECK',
              amount: 500,
              checkDetails: {
                checkNo: 'CHK-9001',
                bankName: 'بنك الاختبار',
                dueDate: '2027-02-01',
              },
            },
          ],
        }),
      });
      assert.equal(seedCheckVoucher.statusCode, 201, seedCheckVoucher.body);
      const seedVid = seedCheckVoucher.json().data.id as string;
      const seedConfirm = await app.inject({
        method: 'PATCH',
        url: `/api/vouchers/${seedVid}/confirm`,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        payload: '{}',
      });
      assert.equal(seedConfirm.statusCode, 200, seedConfirm.body);

      const html = `<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">import React from 'react';import { createRoot } from 'react-dom/client';import { MemoryRouter } from 'react-router-dom';import { ToastProvider } from '/src/components/NonBlockingToast.tsx';import { CollectionBonds } from '/src/pages/CollectionBonds.tsx';import { PaymentBonds } from '/src/pages/PaymentBonds.tsx';import '/src/i18n/config.ts';import '/src/index.css';const which = location.hash.slice(1);createRoot(document.getElementById('root')).render(React.createElement(MemoryRouter, null, React.createElement(ToastProvider, null, React.createElement(which === 'payment' ? PaymentBonds : CollectionBonds))));</script></body></html>`;
      await writeFile(fixture, html, 'utf8');

      const { createServer } = await import('vite');
      const { default: puppeteer } = await import('puppeteer-core');
      const port = 51840 + Math.floor(Math.random() * 100);
      server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true } });
      await server.listen();

      browser = await puppeteer.launch({
        headless: true,
        executablePath: resolveChromeExecutable(),
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });
      const page = await browser.newPage();
      page.setDefaultTimeout(30000);
      page.on('pageerror', (e) => pageErrors.push(e.message));
      await page.evaluateOnNewDocument(
        (tok, p) => {
          localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
          localStorage.setItem('fabric_erp_api_token', tok);
        },
        token,
        port,
      );
      await page.setRequestInterception(true);
      page.on('request', async (request) => {
        const u = new URL(request.url());
        if (u.pathname.startsWith('/api/')) {
          const body = request.postData();
          if (request.method() !== 'GET' && u.pathname.startsWith('/api/vouchers')) {
            writeRequests.push({
              method: request.method(),
              pathname: u.pathname,
              body: body ? JSON.parse(body) : null,
            });
          }
          const res = await app.inject({
            method: request.method() as 'GET',
            url: u.pathname + u.search,
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            ...(body ? { payload: body } : {}),
          });
          await request.respond({
            status: res.statusCode,
            contentType: 'application/json',
            headers: { 'access-control-allow-origin': '*' },
            body: res.body,
          });
          return;
        }
        if (u.hostname !== '127.0.0.1' || u.pathname === '/favicon.ico') {
          await request.respond({ status: 204 });
          return;
        }
        await request.continue();
      });

      const fixtureUrl = `http://127.0.0.1:${port}/${path.basename(fixture)}`;
      const clickButtonContaining = (text: string) =>
        page.evaluate((t) => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) =>
            (b.textContent ?? '').includes(t),
          ) as HTMLButtonElement | undefined;
          if (!btn) throw new Error(`Button not found: ${t}`);
          btn.click();
        }, text);

      const setSelectValue = (optionValue: string) =>
        page.evaluate((val) => {
          const sel = Array.from(document.querySelectorAll('select')).find((s) =>
            Array.from(s.options).some((o) => o.value === val),
          ) as HTMLSelectElement | undefined;
          if (!sel) throw new Error(`Select with option ${val} not found`);
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
          setter.call(sel, val);
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }, optionValue);

      // ───── 1. سند القبض (CollectionBonds) ─────
      await page.goto(`${fixtureUrl}#collection`, { waitUntil: 'networkidle0' });
      await page.waitForSelector('input[role="combobox"]');
      await page.waitForFunction((v) => [...document.querySelectorAll('select')].some((x) => x.value === v), {}, cashboxId);

      // Type customer name in SmartPartySearch WITHOUT selecting from dropdown
      await page.click('input[role="combobox"]');
      await page.type('input[role="combobox"]', 'عميل الاختبار');
      await page.click('input[type="number"]');
      await page.type('input[type="number"]', '250');

      writeRequests.length = 0;
      await clickButtonContaining('حفظ وتثبيت');
      await page.waitForSelector('[data-testid="voucher-party-error"]');
      const receiptBlockedMsg = await page.$eval(
        '[data-testid="voucher-party-error"]',
        (el) => el.textContent?.trim() ?? '',
      );
      assert.equal(
        receiptBlockedMsg,
        'اختر العميل من القائمة. إذا كان غير مسجل فاختر النوع «أخرى» واكتب اسمه',
      );
      assert.equal(writeRequests.length, 0, 'Zero voucher write requests when customer not selected');
      const searchFocused = await page.evaluate(
        () => document.activeElement?.getAttribute('role') === 'combobox',
      );
      assert.equal(searchFocused, true, 'Focus must move to SmartPartySearch combobox input');

      // Select customer from dropdown -> saves as CUSTOMER with partyId
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll('button')).some((b) =>
          (b.textContent ?? '').includes('عميل الاختبار الأول'),
        ),
      );
      await clickButtonContaining('عميل الاختبار الأول');
      await clickButtonContaining('حفظ وتثبيت');
      await page.waitForSelector('[data-testid="voucher-saved"]');
      const createdReceipt = writeRequests.find(
        (r) => r.method === 'POST' && r.pathname === '/api/vouchers',
      );
      assert.ok(createdReceipt, 'Receipt POST /api/vouchers sent after selecting customer');
      assert.equal(createdReceipt.body.partyType, 'CUSTOMER');
      assert.equal(createdReceipt.body.partyId, custId);

      // OTHER empty -> blocked; OTHER matching registered customer (normalized) -> blocked; OTHER non-matching -> shows notice & saves
      writeRequests.length = 0;
      await setSelectValue('OTHER');
      await page.click('input[type="number"]');
      await page.type('input[type="number"]', '120');
      await clickButtonContaining('حفظ وتثبيت');
      await page.waitForSelector('[data-testid="voucher-party-error"]');
      assert.equal(writeRequests.length, 0, 'Empty OTHER blocked');

      await page.type('input[data-testid="voucher-party-name"]', 'عميل الاختبار الاول');
      await clickButtonContaining('حفظ وتثبيت');
      assert.equal(writeRequests.length, 0, 'OTHER matching registered customer via normalizeSearch blocked');

      await page.evaluate(() => {
        const el = document.querySelector('input[data-testid="voucher-party-name"]') as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(el, 'جهة نقدية خارجية');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForSelector('[data-testid="manual-no-statement-notice"]');
      const noticeText = await page.$eval(
        '[data-testid="manual-no-statement-notice"]',
        (el) => el.textContent?.trim() ?? '',
      );
      assert.equal(noticeText, 'لن يظهر هذا السند في كشف أي عميل أو مورد');
      await clickButtonContaining('حفظ وتثبيت');
      await page.waitForFunction(() =>
        (document.querySelector('[data-testid="voucher-saved"]')?.textContent ?? '').includes(
          'جهة نقدية خارجية',
        ),
      );
      const otherReceipt = writeRequests.find(
        (r) => r.method === 'POST' && r.pathname === '/api/vouchers',
      );
      assert.ok(otherReceipt, 'Valid OTHER receipt saved');
      assert.equal(otherReceipt.body.partyType, 'OTHER');
      assert.equal(otherReceipt.body.partyId, null);
      assert.equal(otherReceipt.body.partyName, 'جهة نقدية خارجية');

      // ───── 2. سند الصرف (PaymentBonds: مسودة، تثبيت، وتظهير شيك) ─────
      await page.goto(`${fixtureUrl}#payment`, { waitUntil: 'networkidle0' });
      await page.reload({ waitUntil: 'networkidle0' });
      await page.waitForSelector('input[role="combobox"]');

      // Type supplier name without selecting -> both saveDraft AND saveAndConfirm send 0 requests
      await page.click('input[role="combobox"]');
      await page.type('input[role="combobox"]', 'مورد الاختبار');
      await page.click('input[type="number"]');
      await page.type('input[type="number"]', '300');

      writeRequests.length = 0;
      await clickButtonContaining('حفظ كمسودة');
      await page.waitForFunction(() =>
        document.body.innerText.includes(
          'اختر المورد من القائمة. إذا كان غير مسجل فاختر النوع «أخرى» واكتب اسمه',
        ),
      );
      assert.equal(writeRequests.length, 0, 'saveDraft must send 0 requests when supplier not selected');

      await clickButtonContaining('حفظ وتثبيت');
      assert.equal(writeRequests.length, 0, 'saveAndConfirm must send 0 requests when supplier not selected');

      // Check endorsement (بشيك مستلم) without selecting supplier -> 0 requests; then after selecting supplier -> endorse-check succeeds
      await page.click('[data-testid="pay-add-CHECK"]');
      // مبلغ الصندوق المكتوب (300) بند مستقل: يُحذف ليبقى الشيك وحده
      await page.click('[data-testid="pay-remove"]');
      await page.waitForSelector('input[placeholder*="ابحث برقم الشيك"]');
      await page.click('input[placeholder*="ابحث برقم الشيك"]');
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll('button')).some((b) =>
          (b.textContent ?? '').includes('CHK-9001'),
        ),
      );
      await clickButtonContaining('CHK-9001');
      await clickButtonContaining('حفظ وتثبيت');
      assert.equal(
        writeRequests.length,
        0,
        'Check endorsement must send 0 requests when supplier not selected',
      );

      // Now select supplier from SmartPartySearch and endorse check
      await page.click('input[role="combobox"]');
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll('button')).some((b) =>
          (b.textContent ?? '').includes('مورد الاختبار الأول'),
        ),
      );
      await clickButtonContaining('مورد الاختبار الأول');
      await clickButtonContaining('حفظ وتثبيت');
      await page.waitForSelector('[data-testid="voucher-saved"]');
      const endorseReq = writeRequests.find(
        (r) => r.method === 'POST' && r.pathname === '/api/vouchers/endorse-check',
      );
      assert.ok(endorseReq, 'endorse-check sent once supplier selected');
      assert.equal(endorseReq.body.partyType, 'SUPPLIER');
      assert.equal(endorseReq.body.partyId, supId);

      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close();
      if (server) {
        await server.waitForRequestsIdle();
        await server.close();
        await server.watcher.close();
      }
      await unlink(fixture).catch(() => undefined);
      setPoolOverrideForTests(null as never);
      await db.query('ROLLBACK').catch(() => undefined);
      await db.end();
    }
  },
);
