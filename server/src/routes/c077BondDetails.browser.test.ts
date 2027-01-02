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
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
]
  .filter(Boolean)
  .find((p) => existsSync(p as string)) as string;

type Page = import('puppeteer-core').Page;

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test(
  'C-077: شاشة تفاصيل السند (مختلط، شيكات متعددة، نقدي+حوالة، قديم بلا بنود، مسودة بشيك، ملغى، ليرة بسعر صرف، صلاحيات، درج، عربي وتركي)',
  { skip: LOCAL_TESTS_OFF },
  async () => {
    const kit = await openVoucherBranches();
    const root = path
      .resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
      .replace(/^[a-z]:/, (m) => m.toUpperCase());
    const fixture = path.join(root, `c077-${randomUUID().slice(0, 8)}.tmp.html`);
    let server: import('vite').ViteDevServer | undefined;
    let browser: import('puppeteer-core').Browser | undefined;

    try {
      const { q } = kit;
      const eg = await kit.branch('EG', 'EGP', { cash: 50000, bank: 50000, wallet: 10000 });
      const tr = await kit.branch('TR', 'USD', { cash: 50000, bank: 50000 });
      await eg.debt('sale', 'SI-EG-1', 10000);
      await tr.debt('sale', 'SI-TR-1', 500, 'USD');

      // إضافة صندوق بالليرة التركية وسعر صرف في فرع تركيا لاختبار ظهور سعر الصرف ومعادل الدولار
      const [tryBoxRow] = await q(
        "INSERT INTO cashboxes(company_id,code,name,currency_code,account_kind,current_balance) VALUES ($1,'TR-TRY','صندوق الليرة','TRY','CASH',50000) RETURNING id",
        [tr.co],
      );
      const tryBoxId = tryBoxRow.id as string;
      await q(
        "INSERT INTO exchange_rates(company_id,currency_code,currency_name_ar,exchange_rate_to_usd) VALUES ($1,'TRY','ليرة تركية',35) ON CONFLICT (company_id,currency_code) DO UPDATE SET exchange_rate_to_usd=35",
        [tr.co],
      );

      // 1) SQ000016-like: سند قبض نقدي في مصر بالجنيه (لا يظهر سعر الصرف ولا USD) + مربوط بفاتورة بيع
      const cashEg = await eg.posted('RECEIPT', 400, {
        referenceDocumentType: 'SALE_INVOICE',
        referenceDocumentNo: 'SI-EG-1',
      });

      // 2) SQ000020-like: سند شيك واحد محصّل في مصر بالجنيه (لا يظهر سعر الصرف ولا USD)
      const oneCheckEg = await eg.posted('RECEIPT', 500, {
        lines: [
          {
            paymentMethod: 'CHECK',
            amount: 500,
            checkDetails: {
              checkNo: 'CHK-20',
              bankName: 'البنك الأهلي',
              accountHolderName: 'شركة النيل',
              beneficiaryName: 'كلوتكس مصر',
              dueDate: '2027-03-10',
              imageData: TINY_PNG,
            },
          },
        ],
      });
      const [chk20] = await q("SELECT id FROM checks WHERE company_id=$1 AND check_no='CHK-20'", [eg.co]);
      await q("UPDATE checks SET status='CLEARED' WHERE id=$1", [chk20.id]);

      // 3) SQ000021-like: سند مختلط 100 نقدي + 200 حوالة بنكية مع صورة إيصال + 300 شيك = 600
      const mixedEg = await eg.posted('RECEIPT', 600, {
        lines: [
          { cashboxId: eg.box.cash, paymentMethod: 'CASH', amount: 100 },
          {
            cashboxId: eg.box.bank,
            paymentMethod: 'BANK',
            amount: 200,
            transactionRef: 'TRX-200',
            transactionDate: '2027-01-02',
            attachmentImage: TINY_PNG,
          },
          {
            paymentMethod: 'CHECK',
            amount: 300,
            checkDetails: { checkNo: 'CHK-21', bankName: 'بنك مصر', dueDate: '2027-04-01' },
          },
        ],
      });

      // 4) شيكات فقط (3 شيكات) => «شيكات (3)» / «Çekler (3)»
      const multiChecksEg = await eg.posted('RECEIPT', 900, {
        lines: [
          { paymentMethod: 'CHECK', amount: 300, checkDetails: { checkNo: 'MC-1', bankName: 'بنك القاهرة', dueDate: '2027-05-01' } },
          { paymentMethod: 'CHECK', amount: 300, checkDetails: { checkNo: 'MC-2', bankName: 'بنك القاهرة', dueDate: '2027-05-10' } },
          { paymentMethod: 'CHECK', amount: 300, checkDetails: { checkNo: 'MC-3', bankName: 'بنك القاهرة', dueDate: '2027-05-20' } },
        ],
      });

      // 5) نقدي + حوالة بنكية (بلا شيك) => «متعدد الوسائل» ولا يظهر قسم الشيكات
      const cashAndBankEg = await eg.posted('RECEIPT', 350, {
        lines: [
          { cashboxId: eg.box.cash, paymentMethod: 'CASH', amount: 150 },
          { cashboxId: eg.box.bank, paymentMethod: 'BANK', amount: 200, transactionRef: 'REF-CB-1' },
        ],
      });

      // 6) سند قديم بلا بنود في voucher_lines (من الرأس مباشرة)
      const [legacyRow] = await q(
        `INSERT INTO vouchers(company_id,voucher_no,voucher_type,voucher_date,cashbox_id,party_type,party_id,party_name,amount,currency_code,payment_method,status,confirmed_at,usd_converted)
         VALUES ($1,'SQ-OLD-1','RECEIPT','2026-11-15',$2,'CUSTOMER',$3,'عميل قديم',750,'EGP','CASH','CONFIRMED',now(),false)
         RETURNING id`,
        [eg.co, eg.box.cash, eg.customer],
      );

      // 7) مسودة فيها شيك => «يُستلم عند التثبيت» وبلا رابط خزينة الشيكات، والرصيد «الآن» و«بعد التثبيت»
      const draftCheckEg = await eg.voucher('RECEIPT', 250, {
        lines: [
          {
            paymentMethod: 'CHECK',
            amount: 250,
            checkDetails: { checkNo: 'DRF-CHK-1', bankName: 'بنك الإسكندرية', dueDate: '2027-06-01', imageData: TINY_PNG },
          },
        ],
      });

      // 8) سند ملغى له رصيد محفوظ وقت التسجيل => يبقى المحفوظ مع «أُلغي بتاريخ…»
      const cancelledEg = await eg.posted('RECEIPT', 180);
      await eg.cancel(cancelledEg.id, 'خطأ في الإدخال');

      // 9) سند بالليرة التركية مع سعر صرف مفعّل في فرع تركيا => يظهر سعر الصرف ومعادل الدولار
      const tryVoucher = await tr.admin.call('POST', '/api/vouchers', {
        voucherType: 'RECEIPT',
        partyType: 'CUSTOMER',
        partyId: tr.customer,
        partyName: 'عميل تركيا',
        cashboxId: tryBoxId,
        amount: 3500,
        currencyCode: 'TRY',
        exchangeRateToUsd: 35,
        convertToUsd: true,
      });
      await tr.admin.call('PATCH', `/api/vouchers/${tryVoucher.id}/confirm`, {});

      // مستخدم مخصّص بصلاحية عرض فقط (بلا طباعة/تصدير/تعديل/تثبيت/إلغاء وبلا صور الشيكات)
      const viewOnly = await eg.as('v_only', 'warehouse', ['p:treasury.vouchers.view']);

      await writeFile(
        fixture,
        `<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route, useLocation, useSearchParams } from 'react-router-dom';
import { ToastProvider } from '/src/components/NonBlockingToast.tsx';
import { BondDetails } from '/src/pages/BondDetails.tsx';
import i18n from '/src/i18n/config.ts';
import '/src/index.css';
const h = React.createElement;
const lang = localStorage.getItem('test_lang') || 'ar';
await i18n.changeLanguage(lang);
document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
document.documentElement.style.fontSize = localStorage.getItem('test_font') || '';
const Where = () => { const l = useLocation(); return h('i', { id: 'where', hidden: true }, l.pathname + l.search); };
const DrawerHost = () => {
  const [closed, setClosed] = React.useState(false);
  const [sp] = useSearchParams();
  const id = sp.get('id') || '';
  return closed ? h('p', { 'data-testid': 'drawer-closed' }, 'closed') : h(BondDetails, { voucherId: id, onClose: () => setClosed(true) });
};
createRoot(document.getElementById('root')).render(
  h(MemoryRouter, { initialEntries: [decodeURIComponent(location.hash.slice(1))] },
    h(ToastProvider, null,
      h(Where),
      h(Routes, null,
        h(Route, { path: '/bonds/records/:id', element: h(BondDetails) }),
        h(Route, { path: '/drawer', element: h(DrawerHost) }),
        h(Route, { path: '*', element: h('p', { 'data-testid': 'other-route' }, 'other') })
      )
    )
  )
);
</script></body></html>`,
        'utf8',
      );

      const { createServer } = await import('vite');
      const { default: puppeteer } = await import('puppeteer-core');
      const port = 52500 + Math.floor(Math.random() * 100);
      server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true }, logLevel: 'error' });
      await server.listen();
      browser = await puppeteer.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });

      const errors: string[] = [];
      let activeClient = eg.admin;

      const open = async (route: string, { width = 1440, height = 900, lang = 'ar', font = '' } = {}): Promise<Page> => {
        const page = await browser!.newPage();
        page.setDefaultTimeout(20000);
        await page.setViewport({ width, height });
        page.on('pageerror', (e) => errors.push((e as Error).message));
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
            const body = r.postData();
            const res = await activeClient.raw(
              r.method() as 'GET',
              u.pathname + u.search,
              body ? JSON.parse(body) : undefined,
            );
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
        await page.goto(`http://127.0.0.1:${port}/${path.basename(fixture)}#${encodeURIComponent(route)}`, {
          waitUntil: 'domcontentloaded',
        });
        await page.waitForSelector('[data-testid="voucher-header-card"]');
        return page;
      };

      // A) SQ000016-like: سند نقدي مصري بالجنيه — لا يظهر سعر الصرف ولا USD، ورابط فتح الفاتورة يعمل، والحقول الفارغة مختفية
      {
        const p = await open(`/bonds/records/${cashEg.id}`);
        assert.equal(await p.$('[data-testid="voucher-usd-conversion"]'), null, 'لا يظهر سعر صرف أو USD في مصر بالجنيه');
        assert.equal(await p.$('[data-testid="voucher-checks"]'), null, 'لا يظهر قسم الشيكات لسند نقدي');
        const invHref = await p.$eval('[data-testid="voucher-open-invoice"]', (el) => el.getAttribute('href'));
        assert.equal(invHref, '/invoices/statement/SI-EG-1');
        assert.equal((await p.$$('[data-testid="voucher-back-btn"]')).length, 1, 'زر رجوع واحد فقط');
        await p.close();
      }

      // B) SQ000020-like: شيك واحد محصّل — لا سعر صرف ولا USD، الساحب والمستفيد والصورة ورابط خزينة الشيكات موجودة
      {
        const p = await open(`/bonds/records/${oneCheckEg.id}`);
        assert.equal(await p.$('[data-testid="voucher-usd-conversion"]'), null);
        const bodyText = await p.$eval('[data-testid="voucher-details-root"]', (el) => el.textContent || '');
        assert.match(bodyText, /شركة النيل/);
        assert.match(bodyText, /كلوتكس مصر/);
        assert.match(bodyText, /محصّل/);
        const vaultHref = await p.$eval('[data-testid="voucher-check-vault-link"]', (el) => el.getAttribute('href'));
        assert.equal(vaultHref, `/treasury/checks-vault?check=${chk20.id}`);
        await p.waitForSelector('[data-testid="voucher-check-image-btn"]');
        await p.close();
      }

      // C) SQ000021-like: سند مختلط (100 نقدي + 200 حوالة + 300 شيك = 600) + فتح صورة الإيصال + رصيد قبل وبعد والآن
      {
        const p = await open(`/bonds/records/${mixedEg.id}`);
        const headerText = await p.$eval('[data-testid="voucher-header-card"]', (el) => el.textContent || '');
        assert.match(headerText, /متعدد الوسائل/);
        assert.match(headerText, /600\.00/);
        const rows = await p.$$eval('[data-testid="voucher-means-row"]', (els) => els.map((e) => e.textContent || ''));
        assert.equal(rows.length, 3);
        assert.match(rows[0], /نقدي.*100\.00/);
        assert.match(rows[1], /حوالة بنكية.*200\.00.*TRX-200/);
        assert.match(rows[2], /شيك.*300\.00/);
        assert.ok(await p.$('[data-testid="voucher-balance-before"]'));
        assert.ok(await p.$('[data-testid="voucher-balance-after"]'));
        assert.ok(await p.$('[data-testid="voucher-balance-live"]'));

        // فتح صورة الإيصال من السطر وإغلاقها بـ Escape
        await p.click('[data-testid="voucher-line-receipt-btn"]');
        await p.waitForSelector('[data-testid="voucher-image-lightbox"]');
        await p.keyboard.press('Escape');
        await p.waitForFunction(() => !document.querySelector('[data-testid="voucher-image-lightbox"]'));
        await p.close();
      }

      // D) شيكات فقط (3 شيكات) بالعربي والتركي + جوال 390×844 بأكبر خط
      {
        const pAr = await open(`/bonds/records/${multiChecksEg.id}`);
        assert.match(await pAr.$eval('[data-testid="voucher-header-card"]', (el) => el.textContent || ''), /شيكات \(3\)/);
        await pAr.close();

        const pTr = await open(`/bonds/records/${multiChecksEg.id}`, { width: 390, height: 844, lang: 'tr', font: '22.4px' });
        assert.match(await pTr.$eval('[data-testid="voucher-header-card"]', (el) => el.textContent || ''), /Çekler \(3\)/);
        const overflow = await pTr.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
        assert.equal(overflow, false, 'لا تمرير أفقي على الجوال مع أكبر خط');
        await pTr.close();
      }

      // E) نقدي + حوالة + سند قديم بلا بنود
      {
        const pCb = await open(`/bonds/records/${cashAndBankEg.id}`);
        assert.match(await pCb.$eval('[data-testid="voucher-header-card"]', (el) => el.textContent || ''), /متعدد الوسائل/);
        assert.equal(await pCb.$('[data-testid="voucher-checks"]'), null);
        await pCb.close();

        const pOld = await open(`/bonds/records/${legacyRow.id}`);
        const rows = await pOld.$$('[data-testid="voucher-means-row"]');
        assert.equal(rows.length, 1, 'السند القديم بلا بنود يظهر بسطر واحد من الرأس');
        assert.equal(await pOld.$('[data-testid="voucher-notes-section"]'), null, 'قسم الملاحظات الفارغ لا يظهر');
        await pOld.close();
      }

      // F) مسودة فيها شيك => «يُستلم عند التثبيت» وبلا رابط خزينة الشيكات، والأزرار: تعديل، تثبيت، إلغاء فقط
      {
        const pDraft = await open(`/bonds/records/${draftCheckEg.id}`);
        const checksText = await pDraft.$eval('[data-testid="voucher-checks"]', (el) => el.textContent || '');
        assert.match(checksText, /يُستلم عند التثبيت/);
        assert.equal(await pDraft.$('[data-testid="voucher-check-vault-link"]'), null, 'المسودة بلا رابط لخزينة الشيكات');
        assert.ok(await pDraft.$('[data-testid="voucher-edit"]'));
        assert.ok(await pDraft.$('[data-testid="voucher-confirm"]'));
        assert.ok(await pDraft.$('[data-testid="voucher-cancel-open"]'));
        assert.equal(await pDraft.$('[data-testid="voucher-print"]'), null, 'المسودة لا تعرض زر الطباعة');
        assert.equal(await pDraft.$('[data-testid="voucher-export"]'), null, 'المسودة لا تعرض زر التصدير');
        await pDraft.close();
      }

      // G) سند ملغى => يبقى الرصيد المحفوظ مع «أُلغي بتاريخ…» وزر الطباعة فقط (بلا إلغاء وبلا تصدير)
      {
        const pCan = await open(`/bonds/records/${cancelledEg.id}`);
        assert.ok(await pCan.$('[data-testid="voucher-cancelled-on"]'));
        assert.ok(await pCan.$('[data-testid="voucher-balance-before"]'));
        assert.ok(await pCan.$('[data-testid="voucher-balance-after"]'));
        assert.ok(await pCan.$('[data-testid="voucher-print"]'));
        assert.equal(await pCan.$('[data-testid="voucher-cancel-open"]'), null);
        assert.equal(await pCan.$('[data-testid="voucher-export"]'), null);
        await pCan.close();
      }

      // H) سند بالليرة التركية مع سعر صرف في فرع تركيا => يظهر سعر الصرف ومعادل الدولار
      {
        activeClient = tr.admin;
        const pTry = await open(`/bonds/records/${tryVoucher.id}`);
        const usdText = await pTry.$eval('[data-testid="voucher-usd-conversion"]', (el) => el.textContent || '');
        assert.match(usdText, /100\.00/);
        assert.match(usdText, /35/);
        await pTry.close();
      }

      // I) إخفاء الأزرار لمن لا يملك الصلاحية + العمل داخل درج (voucherId وonClose)
      {
        activeClient = viewOnly;
        const pView = await open(`/bonds/records/${mixedEg.id}`);
        await pView.waitForFunction(() => document.querySelector('[data-testid="voucher-header-card"]'));
        assert.equal(await pView.$('[data-testid="voucher-print"]'), null);
        assert.equal(await pView.$('[data-testid="voucher-export"]'), null);
        assert.equal(await pView.$('[data-testid="voucher-correct"]'), null);
        assert.equal(await pView.$('[data-testid="voucher-cancel-open"]'), null);
        assert.equal(await pView.$('[data-testid="voucher-party-balance"]'), null);
        await pView.close();

        activeClient = eg.admin;
        const pDrawer = await open(`/drawer?id=${mixedEg.id}`);
        assert.equal(await pDrawer.$('[data-testid="voucher-back-btn"]'), null, 'داخل الدرج لا يظهر زر العودة للسجل');
        await pDrawer.close();
      }

      assert.deepEqual(errors, []);
    } finally {
      await browser?.close().catch(() => undefined);
      await server?.close().catch(() => undefined);
      await unlink(fixture).catch(() => undefined);
      await kit.close();
    }
  },
);
