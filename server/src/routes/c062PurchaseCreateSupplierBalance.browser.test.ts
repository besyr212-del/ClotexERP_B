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
  'C-062 browser: PurchaseInvoiceCreate displays supplier previous balance (EGP, multi-currency separate, zero balance, rapid switch stale-response ignore, failure non-blocking save, and hidden without pricing permission)',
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
    const fixture = path.join(root, `c062-supplier-balance-${randomUUID().slice(0, 8)}.tmp.html`);
    let server: import('vite').ViteDevServer | undefined;
    let browser: import('puppeteer-core').Browser | undefined;
    const pageErrors: string[] = [];

    try {
      await db.query('BEGIN');
      const schema = 'c062_' + randomUUID().replaceAll('-', '');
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
      const coEg = randomUUID();
      const adminId = randomUUID();
      const noPermUserId = randomUUID();
      const whId = randomUUID();
      const supEgp = randomUUID();
      const supMulti = randomUUID();
      const supZero = randomUUID();
      const supFail = randomUUID();

      await q(
        "INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'EG','فرع مصر',true,'EGP')",
        [coEg],
      );
      await q(
        "INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'acct_eg','x','accountant',true), ($3,$2,'wh_eg','x','warehouse_keeper',true)",
        [adminId, coEg, noPermUserId],
      );
      await q(
        "INSERT INTO warehouses(id,company_id,code,name,is_active) VALUES ($1,$2,'WH-1','المستودع الرئيسي',true)",
        [whId, coEg],
      );
      await q(
        "INSERT INTO suppliers(id,company_id,code,name,phone,is_active) VALUES ($1,$2,'SUP-EGP','مورد الجنيه','0100000001',true), ($3,$2,'SUP-MULTI','مورد العملتين','0100000002',true), ($4,$2,'SUP-ZERO','مورد الصفر','0100000003',true), ($5,$2,'SUP-FAIL','مورد الفشل','0100000004',true)",
        [supEgp, coEg, supMulti, supZero, supFail],
      );

      const { setCompanyActivationStatus } = await import('../services/activationService.js');
      await setCompanyActivationStatus(
        fakeClient as never,
        coEg,
        { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never,
      );

      const { signAuthToken } = await import('../middleware/auth.js');
      const { buildApp } = await import('../app.js');
      const app = await buildApp();

      const acctToken = signAuthToken({
        sub: adminId,
        companyId: coEg,
        username: 'acct_eg',
        role: 'accountant',
        permissions: [],
        isPlatformAdmin: false,
      });
      const noPermToken = signAuthToken({
        sub: noPermUserId,
        companyId: coEg,
        username: 'wh_eg',
        role: 'warehouse_keeper',
        permissions: [],
        isPlatformAdmin: false,
      });

      await app.inject({
        method: 'POST',
        url: '/api/accounts-tree/seed-operating',
        headers: { authorization: `Bearer ${acctToken}`, 'content-type': 'application/json' },
        payload: '{}',
      });

      // Seed real GL balances via journal_entries + journal_lines on supplier payable account (2100)
      const apRows = await q(
        "SELECT id FROM gl_accounts WHERE company_id=$1 AND code='2100' LIMIT 1",
        [coEg],
      );
      const expRows = await q(
        "SELECT id FROM gl_accounts WHERE company_id=$1 AND code <> '2100' ORDER BY code DESC LIMIT 1",
        [coEg],
      );
      assert.equal(apRows.length, 1);
      const apAccountId = apRows[0].id as string;
      const offsetAccountId = expRows[0].id as string;

      const seedSupplierOpening = async (supplierId: string, currencyCode: string, creditAmount: number, entryNo: string) => {
        const jeId = randomUUID();
        await q(
          "INSERT INTO journal_entries(id,company_id,entry_no,entry_date,source_type,description,status) VALUES ($1,$2,$3,'2026-12-01','OPENING','رصيد افتتاحي مورد','POSTED')",
          [jeId, coEg, entryNo],
        );
        await q(
          "INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,party_type,party_id,description,debit,credit,currency_code) VALUES ($1,$2,1,$3,'SUPPLIER',$4,'رصيد افتتاحي',0,$5,$6), ($1,$2,2,$7,NULL,NULL,'مقابل افتتاحي',$5,0,$6)",
          [coEg, jeId, apAccountId, supplierId, creditAmount, currencyCode, offsetAccountId],
        );
      };

      // supEgp: 4,500 EGP
      await seedSupplierOpening(supEgp, 'EGP', 4500, 'JE-SUP-EGP');
      // supMulti: 3,200 EGP + 250 USD (never summed or converted!)
      await seedSupplierOpening(supMulti, 'EGP', 3200, 'JE-SUP-M1');
      await seedSupplierOpening(supMulti, 'USD', 250, 'JE-SUP-M2');
      // supZero: 0 balance (no movements)

      // Also create one catalog item so we can test saving an invoice when balance fetch fails!
      const catRes = await app.inject({
        method: 'POST',
        url: '/api/purchase-invoices/catalog',
        headers: { authorization: `Bearer ${acctToken}`, 'content-type': 'application/json' },
        payload: JSON.stringify({
          materialKind: 'YARN',
          name: 'خيط اختبار C062',
          defaultUnit: 'kg',
          designCode: 'YRN-62',
        }),
      });
      assert.equal(catRes.statusCode, 201, catRes.body);
      const catalogItemId = catRes.json().data.id as string;

      const html = `<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { ToastProvider } from '/src/components/NonBlockingToast.tsx';
import { PurchaseInvoiceCreate } from '/src/pages/purchases/PurchaseInvoiceCreate.tsx';
import '/src/i18n/config.ts';
import '/src/index.css';

createRoot(document.getElementById('root')).render(
  React.createElement(
    MemoryRouter,
    { initialEntries: ['/purchases/new-invoice'] },
    React.createElement(
      ToastProvider,
      null,
      React.createElement(
        Routes,
        null,
        React.createElement(Route, { path: '/purchases/new-invoice', element: React.createElement(PurchaseInvoiceCreate) }),
        React.createElement(Route, { path: '/invoices/purchases', element: React.createElement('div', { 'data-testid': 'purchase-list-dest' }, 'SAVED_OK') }),
      ),
    ),
  ),
);
</script></body></html>`;
      await writeFile(fixture, html, 'utf8');

      const { createServer } = await import('vite');
      const { default: puppeteer } = await import('puppeteer-core');
      const port = 52050 + Math.floor(Math.random() * 100);
      server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true } });
      await server.listen();

      browser = await puppeteer.launch({
        headless: true,
        executablePath: resolveChromeExecutable(),
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });

      // Helper to select a supplier by typing its name in SmartPartySearch and clicking the matching option
      const selectSupplierByName = async (page: import('puppeteer-core').Page, name: string) => {
        const inputSel = '[data-testid="purchase-create-supplier-picker"] input';
        await page.waitForSelector(inputSel);
        await page.click(inputSel, { clickCount: 3 });
        await page.keyboard.press('Backspace');
        await page.type(inputSel, name);
        await page.waitForFunction(
          (targetName) => {
            const buttons = Array.from(
              document.querySelectorAll('[data-testid="purchase-create-supplier-picker"] button, [role="option"], li button'),
            ) as HTMLElement[];
            const match = buttons.find((b) => (b.textContent ?? '').includes(targetName));
            if (match) {
              match.click();
              return true;
            }
            return false;
          },
          {},
          name,
        );
      };

      // ────────────────────────────────────────────────────────────────────────
      // Part A: Authorized accountant tests EGP balance, Multi-currency balance,
      // Zero balance, Rapid supplier switch (stale response ignored), and
      // Statement failure (balanceUnavailable shown, not 0, and save succeeds!).
      // ────────────────────────────────────────────────────────────────────────
      let delaySupEgpDeferred: (() => Promise<void>) | null = null;
      const page1 = await browser.newPage();
      page1.setDefaultTimeout(30000);
      page1.on('pageerror', (e) => pageErrors.push(e.message));
      await page1.evaluateOnNewDocument(
        (tok, p) => {
          localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
          localStorage.setItem('fabric_erp_api_token', tok);
        },
        acctToken,
        port,
      );
      await page1.setRequestInterception(true);
      page1.on('request', async (request) => {
        const u = new URL(request.url());
        if (u.pathname.startsWith('/api/')) {
          // Simulate failure for supFail statement
          if (u.pathname === `/api/suppliers/${supFail}/statement-by-currency`) {
            await request.respond({
              status: 500,
              contentType: 'application/json',
              headers: { 'access-control-allow-origin': '*' },
              body: JSON.stringify({ ok: false, message: 'Statement DB error' }),
            });
            return;
          }
          // Hold slow response for supEgp when rapid-switch test arms delaySupEgpDeferred
          if (u.pathname === `/api/suppliers/${supEgp}/statement-by-currency` && delaySupEgpDeferred) {
            const releaseFn = delaySupEgpDeferred;
            delaySupEgpDeferred = null;
            await releaseFn();
          }
          const body = request.postData();
          const res = await app.inject({
            method: request.method() as 'GET',
            url: u.pathname + u.search,
            headers: { authorization: `Bearer ${acctToken}`, 'content-type': 'application/json' },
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

      await page1.goto(`http://127.0.0.1:${port}/${path.basename(fixture)}`, { waitUntil: 'domcontentloaded' });
      // Wait for suppliers & branch currency (EGP) to load
      await page1.waitForFunction(() => {
        const ccy = document.querySelector('#pi-header-currency') as HTMLSelectElement | null;
        return Boolean(ccy && !ccy.disabled && ccy.value === 'EGP');
      });

      // 1) EGP balance (4,500.00 EGP)
      await selectSupplierByName(page1, 'مورد الجنيه');
      await page1.waitForSelector('[data-testid="purchase-create-supplier-balance-ready"]');
      const egpText = await page1.$eval(
        '[data-testid="purchase-create-supplier-balance-ready"]',
        (el) => el.textContent ?? '',
      );
      assert.match(egpText, /الرصيد السابق:\s*4,500\.00 EGP/);
      assert.equal(
        await page1.$('[data-testid^="purchase-create-supplier-balance-other-"]'),
        null,
        'single-currency EGP supplier must have no secondary currency item',
      );

      // 2) Two-currency balance (3,200.00 EGP + 250.00 USD shown separately, never summed!)
      await selectSupplierByName(page1, 'مورد العملتين');
      await page1.waitForSelector('[data-testid="purchase-create-supplier-balance-other-USD"]');
      const multiState = await page1.evaluate(() => ({
        primary: document.querySelector('[data-testid="purchase-create-supplier-balance-primary"]')?.textContent ?? '',
        otherUsd: document.querySelector('[data-testid="purchase-create-supplier-balance-other-USD"]')?.textContent ?? '',
      }));
      assert.match(multiState.primary, /3,200\.00 EGP/);
      assert.match(multiState.otherUsd, /250\.00 USD/);

      // 3) Zero balance (0.00 EGP - رصيد صفري)
      await selectSupplierByName(page1, 'مورد الصفر');
      await page1.waitForFunction(() => {
        const txt = document.querySelector('[data-testid="purchase-create-supplier-balance-primary"]')?.textContent ?? '';
        return txt.includes('0.00 EGP') && txt.includes('رصيد صفري');
      });

      // 4) Rapid switch between two suppliers: arm slow supEgp response, pick supEgp -> old balance hides immediately,
      // then immediately pick supMulti -> supMulti resolves -> release slow supEgp -> supMulti balance stays!
      let releaseSlowSup1!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowSup1 = resolve;
      });
      delaySupEgpDeferred = () => slowGate;

      await selectSupplierByName(page1, 'مورد الجنيه');
      // Old zero balance must be hidden immediately while loading!
      const loadingImmediately = await page1.evaluate(() => ({
        loadingExists: Boolean(document.querySelector('[data-testid="purchase-create-supplier-balance-loading"]')),
        readyExists: Boolean(document.querySelector('[data-testid="purchase-create-supplier-balance-ready"]')),
      }));
      assert.equal(loadingImmediately.loadingExists, true, 'changing supplier must hide old balance immediately');
      assert.equal(loadingImmediately.readyExists, false);

      // Immediately switch to مورد العملتين before مورد الجنيه finishes
      await selectSupplierByName(page1, 'مورد العملتين');
      await page1.waitForSelector('[data-testid="purchase-create-supplier-balance-other-USD"]');

      // Now release the late response for مورد الجنيه and ensure it is ignored!
      releaseSlowSup1();
      await new Promise((r) => setTimeout(r, 250));
      const afterStaleArrival = await page1.$eval(
        '[data-testid="purchase-create-supplier-balance-ready"]',
        (el) => el.textContent ?? '',
      );
      assert.match(afterStaleArrival, /3,200\.00 EGP/, 'late response for previous supplier must be ignored');
      assert.match(afterStaleArrival, /250\.00 USD/);

      // 5) Request failure: shows تعذّر عرض الرصيد (not 0) AND does NOT block saving the purchase invoice!
      await selectSupplierByName(page1, 'مورد الفشل');
      await page1.waitForSelector('[data-testid="purchase-create-supplier-balance-unavailable"]');
      const unavailText = await page1.$eval(
        '[data-testid="purchase-create-supplier-balance-unavailable"]',
        (el) => el.textContent ?? '',
      );
      assert.match(unavailText, /تعذّر عرض الرصيد/);
      assert.equal(unavailText.includes('0.00'), false, 'failure must never show 0 balance');

      // Add catalog item, fill qty/price/supplier invoice no, and save draft -> succeeds!
      await page1.select('section select', catalogItemId);
      await page1.waitForSelector(`#pi-line-qty-${catalogItemId}`);
      await page1.type(`#pi-line-qty-${catalogItemId}`, '10');
      await page1.type(`#pi-line-price-${catalogItemId}`, '25');
      await page1.type('[data-testid="purchase-create-supplier-inv-no"]', 'SUP-INV-062');
      await page1.click('[data-testid="purchase-save-draft"]');
      await page1.waitForSelector('[data-testid="purchase-list-dest"]');
      await page1.close();

      // ────────────────────────────────────────────────────────────────────────
      // Part B: User without pricing permission (warehouse_keeper) ->
      // supplier previous balance is completely hidden!
      // ────────────────────────────────────────────────────────────────────────
      let unauthorizedStmtCalls = 0;
      const page2 = await browser.newPage();
      page2.setDefaultTimeout(30000);
      page2.on('pageerror', (e) => pageErrors.push(e.message));
      await page2.evaluateOnNewDocument(
        (tok, p) => {
          localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
          localStorage.setItem('fabric_erp_api_token', tok);
        },
        noPermToken,
        port,
      );
      await page2.setRequestInterception(true);
      page2.on('request', async (request) => {
        const u = new URL(request.url());
        if (u.pathname.startsWith('/api/')) {
          if (u.pathname.includes('/statement-by-currency')) {
            unauthorizedStmtCalls += 1;
          }
          const body = request.postData();
          const res = await app.inject({
            method: request.method() as 'GET',
            url: u.pathname + u.search,
            headers: { authorization: `Bearer ${noPermToken}`, 'content-type': 'application/json' },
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

      await page2.goto(`http://127.0.0.1:${port}/${path.basename(fixture)}`, { waitUntil: 'domcontentloaded' });
      await page2.waitForFunction(() => {
        const ccy = document.querySelector('#pi-header-currency') as HTMLSelectElement | null;
        return Boolean(ccy && !ccy.disabled);
      });
      await selectSupplierByName(page2, 'مورد الجنيه');
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(
        await page2.$('[data-testid="purchase-create-supplier-balance"]'),
        null,
        'user without pricing permission must not see supplier previous balance',
      );
      assert.equal(unauthorizedStmtCalls, 0, 'user without pricing permission must not call statement-by-currency');
      await page2.close();

      assert.deepEqual(pageErrors, []);
      await app.close();
    } finally {
      await browser?.close().catch(() => undefined);
      await server?.close().catch(() => undefined);
      await unlink(fixture).catch(() => undefined);
      setPoolOverrideForTests(null);
      await db.query('ROLLBACK').catch(() => undefined);
      await db.end().catch(() => undefined);
    }
  },
);
