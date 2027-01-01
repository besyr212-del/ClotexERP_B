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
  'C-061 browser: Egypt sales invoice recovers in-place after fetchMe failure without losing typed fields, TR -> EG -> SY switches update in same session without reload, and permanent failure blocks saving',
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
    const fixture = path.join(root, `c061-branch-currency-${randomUUID().slice(0, 8)}.tmp.html`);
    let server: import('vite').ViteDevServer | undefined;
    let browser: import('puppeteer-core').Browser | undefined;
    const pageErrors: string[] = [];
    const saveRequests: Array<{ method: string; pathname: string }> = [];

    try {
      await db.query('BEGIN');
      const schema = 'c061_' + randomUUID().replaceAll('-', '');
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
      const coTr = randomUUID();
      const coEg = randomUUID();
      const coSy = randomUUID();
      const adminId = randomUUID();

      await q(
        "INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','فرع تركيا',true,'USD'), ($2,'EG','فرع مصر',true,'EGP'), ($3,'SY','فرع سوريا',true,'USD')",
        [coTr, coEg, coSy],
      );
      await q(
        "INSERT INTO users(id,company_id,username,password_hash,role,is_platform_admin,is_active) VALUES ($1,$2,'platform_tester','x','admin',true,true)",
        [adminId, coTr],
      );

      const { setCompanyActivationStatus } = await import('../services/activationService.js');
      for (const cid of [coTr, coEg, coSy]) {
        await setCompanyActivationStatus(
          fakeClient as never,
          cid,
          { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never,
        );
      }

      const { signAuthToken } = await import('../middleware/auth.js');
      const { buildApp } = await import('../app.js');
      const app = await buildApp();

      const makeToken = (companyId: string) =>
        signAuthToken({
          sub: adminId,
          companyId,
          username: 'platform_tester',
          role: 'admin',
          permissions: [],
          isPlatformAdmin: true,
        });

      const tokenEg = makeToken(coEg);
      const tokenTr = makeToken(coTr);

      const html = `<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom';
import { ToastProvider } from '/src/components/NonBlockingToast.tsx';
import { InvoiceForm } from '/src/pages/invoices/InvoiceForm.tsx';
import { PurchaseInvoiceCreate } from '/src/pages/purchases/PurchaseInvoiceCreate.tsx';
import { switchCompanyApi } from '/src/lib/api/authApi.ts';
import '/src/i18n/config.ts';
import '/src/index.css';

function Harness() {
  const nav = useNavigate();
  const [switchedTo, setSwitchedTo] = useState('');
  return React.createElement(
    'div',
    null,
    React.createElement(
      'div',
      { style: { display: 'flex', gap: 8, padding: 6 } },
      React.createElement('button', { 'data-testid': 'nav-sales', onClick: () => nav('/invoices/sales/new') }, 'Sales'),
      React.createElement('button', { 'data-testid': 'nav-purchase-new', onClick: () => nav('/purchases/new-invoice') }, 'PurchaseNew'),
      React.createElement('button', {
        'data-testid': 'switch-eg',
        onClick: async () => {
          const u = await switchCompanyApi('${coEg}');
          setSwitchedTo(u.companyCode);
        },
      }, 'SwitchEG'),
      React.createElement('button', {
        'data-testid': 'switch-sy',
        onClick: async () => {
          const u = await switchCompanyApi('${coSy}');
          setSwitchedTo(u.companyCode);
        },
      }, 'SwitchSY'),
      React.createElement('span', { 'data-testid': 'switched-code' }, switchedTo),
    ),
    React.createElement(
      Routes,
      null,
      React.createElement(Route, { path: '/invoices/sales/new', element: React.createElement(InvoiceForm) }),
      React.createElement(Route, { path: '/purchases/new-invoice', element: React.createElement(PurchaseInvoiceCreate) }),
    ),
  );
}

const startPath = location.hash === '#purchase' ? '/purchases/new-invoice' : '/invoices/sales/new';
createRoot(document.getElementById('root')).render(
  React.createElement(
    MemoryRouter,
    { initialEntries: [startPath] },
    React.createElement(ToastProvider, null, React.createElement(Harness)),
  ),
);
</script></body></html>`;
      await writeFile(fixture, html, 'utf8');

      const { createServer } = await import('vite');
      const { default: puppeteer } = await import('puppeteer-core');
      const port = 51940 + Math.floor(Math.random() * 100);
      server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true } });
      await server.listen();

      browser = await puppeteer.launch({
        headless: true,
        executablePath: resolveChromeExecutable(),
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });

      // ────────────────────────────────────────────────────────────────────────
      // Scenario 1: Egypt sales invoice opens while fetchMe fails initially,
      // user types notes, then retry succeeds -> switches to locked EGP in-place
      // without page refresh and typed fields stay intact.
      // ────────────────────────────────────────────────────────────────────────
      let failAuthMe = true;
      let authMeAttempts = 0;

      const page1 = await browser.newPage();
      page1.setDefaultTimeout(30000);
      page1.on('pageerror', (e) => pageErrors.push(e.message));
      await page1.evaluateOnNewDocument(
        (tok, p) => {
          localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
          localStorage.setItem('fabric_erp_api_token', tok);
        },
        tokenEg,
        port,
      );
      await page1.setRequestInterception(true);
      page1.on('request', async (request) => {
        const u = new URL(request.url());
        if (u.pathname.startsWith('/api/')) {
          if (u.pathname === '/api/auth/me') {
            authMeAttempts += 1;
            if (failAuthMe) {
              await request.respond({
                status: 503,
                contentType: 'application/json',
                headers: { 'access-control-allow-origin': '*' },
                body: JSON.stringify({ ok: false, message: 'Service temporarily unavailable' }),
              });
              return;
            }
          }
          const body = request.postData();
          const authHeader = request.headers()['authorization'] || `Bearer ${tokenEg}`;
          if (
            request.method() !== 'GET' &&
            (u.pathname.startsWith('/api/sales-invoices') || u.pathname.startsWith('/api/purchase-invoices'))
          ) {
            saveRequests.push({ method: request.method(), pathname: u.pathname });
          }
          const res = await app.inject({
            method: request.method() as 'GET',
            url: u.pathname + u.search,
            headers: { authorization: authHeader, 'content-type': 'application/json' },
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
      await page1.waitForSelector('[data-testid="branch-currency-unknown-notice"]');

      // Wait for bounded auto-retries to finish so we also verify bounded retry behavior
      await new Promise((r) => setTimeout(r, 2100));
      const attemptsAfterBoundedRetries = authMeAttempts;
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(
        authMeAttempts,
        attemptsAfterBoundedRetries,
        'bounded automatic retries must stop and not loop forever',
      );

      // Verify notice text, hidden exchange-rate option, and disabled Save/Confirm buttons
      const unknownState = await page1.evaluate(() => {
        const notice = document.querySelector('[data-testid="branch-currency-unknown-notice"]')?.textContent ?? '';
        const optionsToggle = document.querySelector('[data-testid="sales-options"] > button[aria-expanded="false"]') as HTMLElement | null;
        optionsToggle?.click();
        const bodyText = document.body.textContent ?? '';
        const primaryBtn = document.querySelector('[data-testid="sales-save-primary"]') as HTMLButtonElement | null;
        const draftBtn = document.querySelector('[data-testid="sales-save-draft"]') as HTMLButtonElement | null;
        return {
          notice,
          hasManualRateToggle: bodyText.includes('تفعيل سعر الصرف لهذه الفاتورة'),
          hasLockedBadge: Boolean(document.querySelector('[data-testid="invoice-currency-locked-pill"]')),
          primaryDisabled: primaryBtn ? primaryBtn.disabled : true,
          draftDisabled: draftBtn ? draftBtn.disabled : true,
        };
      });
      assert.match(unknownState.notice, /لم تُعرف عملة الفرع بعد/);
      assert.equal(unknownState.hasManualRateToggle, false, 'exchange rate toggle must be hidden while branch currency is unknown');
      assert.equal(unknownState.hasLockedBadge, false);
      assert.equal(unknownState.primaryDisabled, true, 'confirm button must be disabled while branch currency is unknown');
      assert.equal(unknownState.draftDisabled, true, 'draft button must be disabled while branch currency is unknown');

      // Type notes while branch currency is still unknown, and attempt clicking disabled save buttons
      await page1.waitForSelector('[data-testid="sales-options"] textarea');
      await page1.type('[data-testid="sales-options"] textarea', 'ملاحظات الموظف قبل معرفة عملة الفرع');
      await page1.evaluate(() => {
        (document.querySelector('[data-testid="sales-save-primary"]') as HTMLButtonElement | null)?.click();
        (document.querySelector('[data-testid="sales-save-draft"]') as HTMLButtonElement | null)?.click();
      });
      assert.equal(saveRequests.length, 0, 'no save request may be sent while branch currency is unknown');

      // Now allow /api/auth/me to succeed and click "إعادة المحاولة" WITHOUT reloading the page
      failAuthMe = false;
      await page1.click('[data-testid="branch-currency-unknown-notice-retry"]');
      await page1.waitForSelector('[data-testid="invoice-currency-locked-pill"]');
      await page1.waitForSelector('[data-testid="invoice-native-egp-rate-notice"]');

      const recoveredState = await page1.evaluate(() => {
        const noticeVisible = Boolean(document.querySelector('[data-testid="branch-currency-unknown-notice"]'));
        const bodyText = document.body.textContent ?? '';
        const notesVal = (document.querySelector('[data-testid="sales-options"] textarea') as HTMLTextAreaElement | null)?.value ?? '';
        const selects = Array.from(document.querySelectorAll('[data-testid="sales-options"] select')) as HTMLSelectElement[];
        const currencySelectEl = selects.find((s) => Array.from(s.options).some((o) => o.value === 'EGP'));
        return {
          noticeVisible,
          hasManualRateToggle: bodyText.includes('تفعيل سعر الصرف لهذه الفاتورة'),
          nativeNotice: document.querySelector('[data-testid="invoice-native-egp-rate-notice"]')?.textContent ?? '',
          notesVal,
          currencyVal: currencySelectEl?.value ?? '',
          currencyDisabled: currencySelectEl?.disabled ?? false,
        };
      });
      assert.equal(recoveredState.noticeVisible, false);
      assert.equal(recoveredState.hasManualRateToggle, false, 'Egypt EGP must never show manual exchange rate toggle');
      assert.match(recoveredState.nativeNotice, /فواتير هذا الفرع تُسجَّل بالجنيه/);
      assert.equal(recoveredState.currencyVal, 'EGP');
      assert.equal(recoveredState.currencyDisabled, true);
      assert.equal(recoveredState.notesVal, 'ملاحظات الموظف قبل معرفة عملة الفرع', 'typed fields must survive retry without page reload');
      await page1.close();

      // ────────────────────────────────────────────────────────────────────────
      // Scenario 2 & 3: Start session in Turkey (USD) -> switch to Egypt (EGP)
      // -> switch to Syria (USD) in the same browser tab without reload.
      // ────────────────────────────────────────────────────────────────────────
      const page2 = await browser.newPage();
      page2.setDefaultTimeout(30000);
      page2.on('pageerror', (e) => pageErrors.push(e.message));
      await page2.evaluateOnNewDocument(
        (tok, p) => {
          localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
          localStorage.setItem('fabric_erp_api_token', tok);
        },
        tokenTr,
        port,
      );
      await page2.setRequestInterception(true);
      page2.on('request', async (request) => {
        const u = new URL(request.url());
        if (u.pathname.startsWith('/api/')) {
          const body = request.postData();
          const authHeader = request.headers()['authorization'] || '';
          const res = await app.inject({
            method: request.method() as 'GET',
            url: u.pathname + u.search,
            headers: {
              ...(authHeader ? { authorization: authHeader } : {}),
              'content-type': 'application/json',
            },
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
      await page2.waitForSelector('[data-testid="sales-options"]');
      await page2.evaluate(() => {
        const btn = document.querySelector('[data-testid="sales-options"] > button[aria-expanded="false"]') as HTMLElement | null;
        btn?.click();
      });
      await page2.waitForFunction(() => {
        const selects = Array.from(document.querySelectorAll('[data-testid="sales-options"] select')) as HTMLSelectElement[];
        const ccy = selects.find((s) => Array.from(s.options).some((o) => o.value === 'EGP'));
        return Boolean(ccy && !ccy.disabled && ccy.value === 'USD');
      });

      // Switch Turkey -> Egypt in same session without page reload
      await page2.click('[data-testid="switch-eg"]');
      await page2.waitForSelector('[data-testid="invoice-currency-locked-pill"]');
      const afterEgSwitch = await page2.evaluate(() => {
        const selects = Array.from(document.querySelectorAll('[data-testid="sales-options"] select')) as HTMLSelectElement[];
        const ccy = selects.find((s) => Array.from(s.options).some((o) => o.value === 'EGP'));
        return { value: ccy?.value ?? '', disabled: ccy?.disabled ?? false };
      });
      assert.equal(afterEgSwitch.value, 'EGP');
      assert.equal(afterEgSwitch.disabled, true);

      // Switch Egypt -> Syria in same session without page reload
      await page2.click('[data-testid="switch-sy"]');
      await page2.waitForFunction(() => {
        const badge = document.querySelector('[data-testid="invoice-currency-locked-pill"]');
        const selects = Array.from(document.querySelectorAll('[data-testid="sales-options"] select')) as HTMLSelectElement[];
        const ccy = selects.find((s) => Array.from(s.options).some((o) => o.value === 'EGP'));
        return !badge && Boolean(ccy && !ccy.disabled && ccy.value === 'USD');
      });
      await page2.close();

      // ────────────────────────────────────────────────────────────────────────
      // Scenario 4: Permanent fetchMe failure on New Purchase Invoice
      // -> Save Draft & Confirm stay disabled and 0 save requests are sent.
      // ────────────────────────────────────────────────────────────────────────
      const page3 = await browser.newPage();
      page3.setDefaultTimeout(30000);
      page3.on('pageerror', (e) => pageErrors.push(e.message));
      await page3.evaluateOnNewDocument(
        (tok, p) => {
          localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
          localStorage.setItem('fabric_erp_api_token', tok);
        },
        tokenEg,
        port,
      );
      await page3.setRequestInterception(true);
      page3.on('request', async (request) => {
        const u = new URL(request.url());
        if (u.pathname.startsWith('/api/')) {
          if (u.pathname === '/api/auth/me') {
            await request.respond({
              status: 503,
              contentType: 'application/json',
              headers: { 'access-control-allow-origin': '*' },
              body: JSON.stringify({ ok: false, message: 'Permanent outage' }),
            });
            return;
          }
          const body = request.postData();
          if (request.method() !== 'GET' && u.pathname.startsWith('/api/purchase-invoices')) {
            saveRequests.push({ method: request.method(), pathname: u.pathname });
          }
          const res = await app.inject({
            method: request.method() as 'GET',
            url: u.pathname + u.search,
            headers: { authorization: `Bearer ${tokenEg}`, 'content-type': 'application/json' },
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

      await page3.goto(`http://127.0.0.1:${port}/${path.basename(fixture)}#purchase`, {
        waitUntil: 'domcontentloaded',
      });
      await page3.waitForSelector('[data-testid="branch-currency-unknown-notice"]');
      const purchasePermanentState = await page3.evaluate(() => {
        const draftBtn = document.querySelector('[data-testid="purchase-save-draft"]') as HTMLButtonElement | null;
        const confirmBtn = document.querySelector('[data-testid="purchase-save-confirm"]') as HTMLButtonElement | null;
        const rateToggle = document.querySelector('[data-testid="purchase-manual-rate-toggle"]');
        draftBtn?.click();
        confirmBtn?.click();
        return {
          draftDisabled: draftBtn?.disabled ?? false,
          confirmDisabled: confirmBtn?.disabled ?? false,
          hasRateToggle: Boolean(rateToggle),
        };
      });
      assert.equal(purchasePermanentState.draftDisabled, true);
      assert.equal(purchasePermanentState.confirmDisabled, true);
      assert.equal(purchasePermanentState.hasRateToggle, false);
      assert.equal(saveRequests.length, 0, 'permanent failure must never allow sending a save request');
      await page3.close();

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
