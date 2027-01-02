import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openVoucherBranches } from '../scripts/testkit/voucherBranch.js';

const chrome = [
  process.env.CHROME_PATH,
  '/opt/pw-browsers/chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]
  .filter(Boolean)
  .find((p) => existsSync(p as string)) as string;

test(
  'C-080: سجل السندات (بحث بالشيك والمرجع بلا تكرار، فلتر الصندوق للمقسّم، فلتر الوسيلة، ترقيم >100، عزل شركتين، وبطاقات الجوال 390×844)',
  { skip: LOCAL_TESTS_OFF },
  async () => {
    const kit = await openVoucherBranches();
    const root = path
      .resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
      .replace(/^[a-z]:/, (m) => m.toUpperCase());
    const fixture = path.join(root, `c080-${randomUUID().slice(0, 8)}.tmp.html`);
    let server: import('vite').ViteDevServer | undefined;
    let browser: import('puppeteer-core').Browser | undefined;

    try {
      const { q } = kit;
      const eg1 = await kit.branch('EG1', 'EGP', { cash: 100000, bank: 100000, wallet: 50000 });
      const eg2 = await kit.branch('EG2', 'EGP', { cash: 100000, bank: 100000, wallet: 50000 });

      // 1) سند مختلط مقسّم في الشركة الأولى (نقدي + حوالة بمرجع + شيكان)
      const splitEg1 = await eg1.posted('RECEIPT', 700, {
        lines: [
          { cashboxId: eg1.box.cash, paymentMethod: 'CASH', amount: 100 },
          { cashboxId: eg1.box.bank, paymentMethod: 'BANK', amount: 200, transactionRef: 'REF-UNIQ-880' },
          { paymentMethod: 'CHECK', amount: 200, checkDetails: { checkNo: 'SAME-CHK-777', bankName: 'بنك مصر', dueDate: '2027-04-10' } },
          { paymentMethod: 'CHECK', amount: 200, checkDetails: { checkNo: 'SAME-CHK-778', bankName: 'بنك مصر', dueDate: '2027-04-20' } },
        ],
      });

      // 2) سند إنستا باي وسند محفظة ومسودة بشيك في الشركة الأولى
      const instaEg1 = await eg1.posted('RECEIPT', 150, {
        lines: [
          { cashboxId: eg1.box.bank, paymentMethod: 'BANK', channel: 'INSTAPAY', amount: 150, transactionRef: 'INSTA-991' },
        ],
      });
      const walletEg1 = await eg1.posted('RECEIPT', 90, {
        lines: [{ cashboxId: eg1.box.wallet, paymentMethod: 'WALLET', amount: 90, transactionRef: 'WAL-331' }],
      });
      const draftChkEg1 = await eg1.voucher('RECEIPT', 120, {
        lines: [
          { paymentMethod: 'CHECK', amount: 120, checkDetails: { checkNo: 'DRF-ONLY-55', bankName: 'البنك الأهلي', dueDate: '2027-06-01' } },
        ],
      });

      // 3) الشركة الثانية تسجّل سنداً بنفس رقم الشيك ونفس المرجع للتحقق من عزل company_id
      const otherCoVoucher = await eg2.posted('RECEIPT', 400, {
        lines: [
          { cashboxId: eg2.box.bank, paymentMethod: 'BANK', amount: 200, transactionRef: 'REF-UNIQ-880' },
          { paymentMethod: 'CHECK', amount: 200, checkDetails: { checkNo: 'SAME-CHK-777', bankName: 'بنك القاهرة', dueDate: '2027-04-10' } },
        ],
      });

      // أ) البحث برقم الشيك (حتى لو طابق شيكين في نفس السند SAME-CHK-77*) لا يكرر السند، ويعزل الشركتين
      {
        const r1 = (await eg1.admin.raw('GET', '/api/vouchers?search=SAME-CHK-77')).json();
        assert.equal(r1.total, 1);
        assert.equal(r1.data.length, 1);
        assert.equal(r1.data[0].id, splitEg1.id);

        const r2 = (await eg2.admin.raw('GET', '/api/vouchers?search=SAME-CHK-777')).json();
        assert.equal(r2.total, 1);
        assert.equal(r2.data.length, 1);
        assert.equal(r2.data[0].id, otherCoVoucher.id);

        // البحث بمرجع الحوالة وبشيك المسودة
        const rRef = (await eg1.admin.raw('GET', '/api/vouchers?search=REF-UNIQ-880')).json();
        assert.equal(rRef.total, 1);
        assert.equal(rRef.data[0].id, splitEg1.id);

        const rDraftChk = (await eg1.admin.raw('GET', '/api/vouchers?search=DRF-ONLY-55')).json();
        assert.equal(rDraftChk.total, 1);
        assert.equal(rDraftChk.data[0].id, draftChkEg1.id);
      }

      // ب) فلتر الصندوق يشمل voucher_lines.cashbox_id للسند المقسّم
      {
        const rBankBox = (await eg1.admin.raw('GET', `/api/vouchers?cashboxId=${eg1.box.bank}`)).json();
        const ids = rBankBox.data.map((v: { id: string }) => v.id);
        assert.ok(ids.includes(splitEg1.id), 'السند المقسّم يظهر بفلتر صندوق البنك');
        assert.ok(ids.includes(instaEg1.id), 'سند إنستا باي على حساب البنك يظهر بفلتر صندوق البنك');
        assert.ok(!ids.includes(walletEg1.id));
      }

      // ج) فلتر وسيلة الدفع: نقدي، حوالة، إنستا باي، محفظة، شيك
      {
        const byMethod = async (m: string) =>
          ((await eg1.admin.raw('GET', `/api/vouchers?paymentMethod=${m}`)).json().data as Array<{ id: string }>).map(
            (v) => v.id,
          );

        const cashIds = await byMethod('CASH');
        assert.deepEqual(cashIds, [splitEg1.id]);

        const bankIds = await byMethod('BANK');
        assert.deepEqual(bankIds, [splitEg1.id], 'إنستا باي لا يتسرب إلى فلتر الحوالة البنكية');

        const instaIds = await byMethod('INSTAPAY');
        assert.deepEqual(instaIds, [instaEg1.id]);

        const walletIds = await byMethod('WALLET');
        assert.deepEqual(walletIds, [walletEg1.id]);

        const checkIds = await byMethod('CHECK');
        assert.equal(checkIds.length, 2);
        assert.ok(checkIds.includes(splitEg1.id) && checkIds.includes(draftChkEg1.id));
      }

      // د) ترقيم الصفحات مع >100 سند (نُدرج 102 سند قديم ليصبح المجموع 106 سندات في الشركة الأولى)
      await q(
        `INSERT INTO vouchers(company_id,voucher_no,voucher_type,voucher_date,cashbox_id,party_type,party_id,party_name,amount,currency_code,payment_method,status,confirmed_at,usd_converted)
         SELECT $1, 'SQ-BULK-' || lpad(gs::text, 4, '0'), 'RECEIPT', '2026-12-15', $2, 'CUSTOMER', $3, 'عميل جملة', 25, 'EGP', 'CASH', 'CONFIRMED', now(), false
         FROM generate_series(1, 102) AS gs`,
        [eg1.co, eg1.box.cash, eg1.customer],
      );

      {
        const p1 = (await eg1.admin.raw('GET', '/api/vouchers?page=1&pageSize=50')).json();
        const p2 = (await eg1.admin.raw('GET', '/api/vouchers?page=2&pageSize=50')).json();
        const p3 = (await eg1.admin.raw('GET', '/api/vouchers?page=3&pageSize=50')).json();
        assert.equal(p1.total, 106);
        assert.equal(p1.data.length, 50);
        assert.equal(p2.data.length, 50);
        assert.equal(p3.data.length, 6);
        const allIds = new Set([...p1.data, ...p2.data, ...p3.data].map((r: { id: string }) => r.id));
        assert.equal(allIds.size, 106, 'لا تداخل ولا نقص عبر الصفحات');
      }

      // هـ) فحص الواجهة BondRecords.tsx: عمود وسيلة الدفع، عدد الحسابات للسند المقسّم، إعادة الصفحة لـ 1 عند الفلترة، وبطاقات الجوال 390×844
      await writeFile(
        fixture,
        `<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { ToastProvider } from '/src/components/NonBlockingToast.tsx';
import { BondRecords } from '/src/pages/BondRecords.tsx';
import i18n from '/src/i18n/config.ts';
import '/src/index.css';
const h = React.createElement;
const lang = localStorage.getItem('test_lang') || 'ar';
await i18n.changeLanguage(lang);
document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
document.documentElement.style.fontSize = localStorage.getItem('test_font') || '';
createRoot(document.getElementById('root')).render(
  h(MemoryRouter, { initialEntries: ['/bonds/records'] },
    h(ToastProvider, null,
      h(Routes, null,
        h(Route, { path: '/bonds/records', element: h(BondRecords) }),
        h(Route, { path: '*', element: h('p', null, 'navigated') })
      )
    )
  )
);
</script></body></html>`,
        'utf8',
      );

      const { createServer } = await import('vite');
      const { default: puppeteer } = await import('puppeteer-core');
      const port = 52600 + Math.floor(Math.random() * 100);
      server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true }, logLevel: 'error' });
      await server.listen();
      browser = await puppeteer.launch({
        headless: true,
        executablePath: chrome,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-zygote'],
      });

      const lastPageQueries: string[] = [];
      const openPage = async ({ width = 1440, height = 900, lang = 'ar', font = '' } = {}) => {
        const page = await browser!.newPage();
        page.setDefaultTimeout(20000);
        await page.setViewport({ width, height });
        await page.evaluateOnNewDocument(
          (p, l, f) => {
            localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
            localStorage.setItem('fabric_erp_api_token', 'test');
            localStorage.setItem('test_lang', l);
            localStorage.setItem('test_font', f);
          },
          port,
          lang,
          font,
        );
        await page.setRequestInterception(true);
        page.on('request', async (r) => {
          const u = new URL(r.url());
          if (u.pathname.startsWith('/api/')) {
            if (u.pathname === '/api/vouchers') lastPageQueries.push(u.search);
            const res = await eg1.admin.raw(r.method() as 'GET', u.pathname + u.search);
            await r.respond({
              status: res.statusCode,
              contentType: 'application/json',
              headers: { 'access-control-allow-origin': '*' },
              body: res.body,
            });
          } else if (u.hostname !== '127.0.0.1' || u.pathname === '/favicon.ico') {
            await r.respond({ status: 204 });
          } else {
            await r.continue();
          }
        });
        await page.goto(`http://127.0.0.1:${port}/${path.basename(fixture)}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="bond-records-root"]');
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="bond-records-row"]').length > 0);
        return page;
      };

      // على الكمبيوتر: السند المقسّم يعرض «متعدد الوسائل» و«3 حسابات» بدل «—»، والانتقال للصفحة 2 ثم الفلترة يعيد للصفحة 1
      {
        const p = await openPage();
        const splitRow = await p.evaluate((vNo) => {
          const tr = Array.from(document.querySelectorAll('[data-testid="bond-records-row"]')).find((el) =>
            (el.textContent || '').includes(vNo),
          );
          return {
            method: tr?.querySelector('[data-testid="bond-row-method"]')?.textContent?.trim() || '',
            accounts: tr?.querySelector('[data-testid="bond-row-accounts"]')?.textContent?.trim() || '',
          };
        }, splitEg1.voucher_no);
        assert.equal(splitRow.method, 'متعدد الوسائل');
        assert.equal(splitRow.accounts, '3 حسابات');
        assert.match(await p.$eval('[data-testid="bond-records-total"]', (el) => el.textContent || ''), /106/);

        await p.click('[data-testid="bond-records-next-page"]');
        await p.waitForFunction(() => (document.querySelector('[data-testid="bond-records-pagination"]')?.textContent || '').includes('صفحة 2'));
        await p.select('[data-testid="bond-records-method-filter"]', 'INSTAPAY');
        await p.waitForFunction(() => {
          const txt = document.querySelector('[data-testid="bond-records-pagination"]')?.textContent || '';
          return txt.includes('صفحة 1') && txt.includes('1 سند');
        });
        assert.ok(lastPageQueries[lastPageQueries.length - 1].includes('page=1'));
        assert.ok(lastPageQueries[lastPageQueries.length - 1].includes('paymentMethod=INSTAPAY'));
        await p.close();
      }

      // على الجوال 390×844 مع أكبر خط وبالتركية: بطاقات بلا تمرير أفقي
      {
        const pMob = await openPage({ width: 390, height: 844, lang: 'tr', font: '22.4px' });
        const layout = await pMob.evaluate((vNo) => {
          const desktopTable = document.querySelector('[data-testid="bond-records-desktop-table"]') as HTMLElement;
          const mobileCards = document.querySelector('[data-testid="bond-records-mobile-cards"]') as HTMLElement;
          const cards = Array.from(mobileCards.querySelectorAll('[data-testid="bond-records-card"]'));
          const splitCard = cards.find((el) => (el.textContent || '').includes(vNo));
          return {
            tableHidden: getComputedStyle(desktopTable).display === 'none',
            cardsVisible: getComputedStyle(mobileCards).display !== 'none',
            cardsCount: cards.length,
            splitCardText: splitCard?.textContent || '',
            overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
          };
        }, splitEg1.voucher_no);
        assert.equal(layout.tableHidden, true);
        assert.equal(layout.cardsVisible, true);
        assert.ok(layout.cardsCount > 0);
        assert.match(layout.splitCardText, /Çoklu yöntem/);
        assert.match(layout.splitCardText, /3 hesap/);
        assert.equal(layout.overflow, false, 'لا تمرير أفقي على الجوال 390×844 مع أكبر خط');
        await pMob.close();
      }
    } finally {
      await browser?.close().catch(() => undefined);
      await server?.close().catch(() => undefined);
      await unlink(fixture).catch(() => undefined);
      await kit.close();
    }
  },
);
