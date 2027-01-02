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
  'C-081: سجل العمليات بلغة الواجهة (عربي وتركي بلا حرف عربي، تعديل مبلغ سطر قبل وبعد، من أنشأ وثبّت وعدّل وألغى مع السبب، والسند القديم غير مسجّل)',
  { skip: LOCAL_TESTS_OFF },
  async () => {
    const kit = await openVoucherBranches();
    const root = path
      .resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
      .replace(/^[a-z]:/, (m) => m.toUpperCase());
    const fixture = path.join(root, `c081-${randomUUID().slice(0, 8)}.tmp.html`);
    let server: import('vite').ViteDevServer | undefined;
    let browser: import('puppeteer-core').Browser | undefined;

    try {
      const { q } = kit;
      const tr = await kit.branch('TR', 'USD', { cash: 50000, bank: 50000 });
      // أسماء لاتينية للصناديق والعميل والمستخدمين حتى نتحقق بصرامة من خلوّ الواجهة التركية من أي حرف عربي من النظام
      await q("UPDATE cashboxes SET name='Main Safe' WHERE id=$1", [tr.box.cash]);
      await q("UPDATE cashboxes SET name='Main Bank' WHERE id=$1", [tr.box.bank]);
      await q("UPDATE customers SET name='Anadolu Tekstil' WHERE id=$1", [tr.customer]);

      const sara = await tr.as('sara_tr', 'admin');
      const ahmet = await tr.as('ahmet_tr', 'admin');
      const kemal = await tr.as('kemal_tr', 'admin');

      // 1) إنشاء مسودة (200 USD نقدي) بواسطة sara_tr
      const created = await sara.call('POST', '/api/vouchers', {
        voucherType: 'RECEIPT',
        partyType: 'CUSTOMER',
        partyId: tr.customer,
        partyName: 'Anadolu Tekstil',
        amount: 200,
        currencyCode: 'USD',
        lines: [{ cashboxId: tr.box.cash, paymentMethod: 'CASH', amount: 200 }],
      });

      // 2) تعديل المسودة: تغيير مبلغ سطر النقدي من 200 إلى 350 وإضافة حوالة 150 (= 500) بواسطة ahmet_tr
      await ahmet.call('PUT', `/api/vouchers/${created.id}`, {
        voucherType: 'RECEIPT',
        partyType: 'CUSTOMER',
        partyId: tr.customer,
        partyName: 'Anadolu Tekstil',
        amount: 500,
        currencyCode: 'USD',
        paymentMethod: 'OTHER',
        lines: [
          { cashboxId: tr.box.cash, paymentMethod: 'CASH', amount: 350 },
          { cashboxId: tr.box.bank, paymentMethod: 'BANK', amount: 150, transactionRef: 'TRX-150', transactionDate: '2027-01-02' },
        ],
      });

      // 3) تثبيت السند بواسطة kemal_tr
      await kemal.call('PATCH', `/api/vouchers/${created.id}/confirm`, {});

      // 4) إلغاء السند بسبب واضح بواسطة sara_tr
      const cancelRes = await sara.raw('PATCH', `/api/vouchers/${created.id}/cancel`, {
        reason: 'Wrong customer selected',
      });
      assert.equal(cancelRes.statusCode, 200, cancelRes.body);

      // 5) سند قديم بلا سجلات في audit_logs وبلا مستخدم محفوظ
      const [legacyVoucher] = await q(
        `INSERT INTO vouchers(company_id,voucher_no,voucher_type,voucher_date,cashbox_id,party_type,party_id,party_name,amount,currency_code,payment_method,status,confirmed_at,cancelled_at)
         VALUES ($1,'SQ-LEG-01','RECEIPT','2026-10-10',$2,'CUSTOMER',$3,'Anadolu Tekstil',300,'USD','CASH','CANCELLED',now() - interval '2 days',now() - interval '1 day')
         RETURNING id`,
        [tr.co, tr.box.cash, tr.customer],
      );

      // 6) حساب محاسبي للتأكد من عدم انكسار الاستخدام المشترك في شجرة الحسابات
      const glCreated = await sara.call('POST', '/api/accounts-tree', {
        code: '1199',
        name: 'Petty Cash TR',
        accountType: 'ASSET',
        isPosting: true,
        voucherUsable: true,
      });

      await writeFile(
        fixture,
        `<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route, useParams } from 'react-router-dom';
import { ToastProvider } from '/src/components/NonBlockingToast.tsx';
import { BondDetails } from '/src/pages/BondDetails.tsx';
import { AuditTrailModal } from '/src/components/accounts/AuditTrailModal.tsx';
import i18n from '/src/i18n/config.ts';
import '/src/index.css';
const h = React.createElement;
const lang = localStorage.getItem('test_lang') || 'ar';
await i18n.changeLanguage(lang);
document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
const GlAuditHost = () => {
  const { id } = useParams();
  return h(AuditTrailModal, { title: '1199 Petty Cash TR', path: '/api/accounts-tree/' + id + '/audit', onClose: () => {} });
};
createRoot(document.getElementById('root')).render(
  h(MemoryRouter, { initialEntries: [decodeURIComponent(location.hash.slice(1))] },
    h(ToastProvider, null,
      h(Routes, null,
        h(Route, { path: '/bonds/records/:id', element: h(BondDetails) }),
        h(Route, { path: '/gl-audit/:id', element: h(GlAuditHost) })
      )
    )
  )
);
</script></body></html>`,
        'utf8',
      );

      const { createServer } = await import('vite');
      const { default: puppeteer } = await import('puppeteer-core');
      const port = 52700 + Math.floor(Math.random() * 100);
      server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true }, logLevel: 'error' });
      await server.listen();
      browser = await puppeteer.launch({
        headless: true,
        executablePath: chrome,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-zygote'],
      });

      const openAuditFromVoucher = async (voucherId: string, lang: 'ar' | 'tr') => {
        const page = await browser!.newPage();
        page.setDefaultTimeout(20000);
        await page.setViewport({ width: 1440, height: 900 });
        await page.evaluateOnNewDocument(
          (p, l) => {
            localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
            localStorage.setItem('fabric_erp_api_token', 'test');
            localStorage.setItem('test_lang', l);
          },
          port,
          lang,
        );
        await page.setRequestInterception(true);
        page.on('request', async (r) => {
          const u = new URL(r.url());
          if (u.pathname.startsWith('/api/')) {
            const res = await sara.raw(r.method() as 'GET', u.pathname + u.search);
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
        await page.goto(`http://127.0.0.1:${port}/${path.basename(fixture)}#${encodeURIComponent(`/bonds/records/${voucherId}`)}`, {
          waitUntil: 'domcontentloaded',
        });
        await page.waitForSelector('[data-testid="btn-voucher-audit"]');
        await page.click('[data-testid="btn-voucher-audit"]');
        await page.waitForSelector('[data-testid="audit-modal"]');
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="audit-entry-row"]').length > 0);
        return page;
      };

      // أ) السند الكامل بالعربية: من أنشأ وعدّل وثبّت وألغى + سبب الإلغاء + مبلغ السطر قبل (200.00) وبعد (350.00 + 150.00)
      {
        const pAr = await openAuditFromVoucher(created.id, 'ar');
        const arInfo = await pAr.evaluate(() => {
          const modal = document.querySelector('[data-testid="audit-modal"]') as HTMLElement;
          const inner = modal.firstElementChild as HTMLElement;
          const befores = Array.from(modal.querySelectorAll('[data-testid="audit-change-before"]')).map((e) => e.textContent || '');
          const afters = Array.from(modal.querySelectorAll('[data-testid="audit-change-after"]')).map((e) => e.textContent || '');
          return { dir: inner.getAttribute('dir'), text: modal.innerText, befores, afters };
        });
        assert.equal(arInfo.dir, 'rtl');
        assert.match(arInfo.text, /إنشاء السند/);
        assert.match(arInfo.text, /تعديل المسودة/);
        assert.match(arInfo.text, /اعتماد السند/);
        assert.match(arInfo.text, /إلغاء السند/);
        assert.match(arInfo.text, /sara_tr/);
        assert.match(arInfo.text, /ahmet_tr/);
        assert.match(arInfo.text, /kemal_tr/);
        assert.match(arInfo.text, /Wrong customer selected/);
        assert.ok(arInfo.befores.some((b) => b.includes('نقدي') && b.includes('200.00 USD')), `قبل التعديل: ${JSON.stringify(arInfo.befores)}`);
        assert.ok(
          arInfo.afters.some((a) => a.includes('350.00 USD') && a.includes('حوالة بنكية') && a.includes('150.00 USD')),
          `بعد التعديل: ${JSON.stringify(arInfo.afters)}`,
        );
        await pAr.close();
      }

      // ب) السند الكامل بالتركية: اتجاه ltr، قبل وبعد لمبلغ السطر، وصفر أحرف عربية في النافذة كاملة
      {
        const pTr = await openAuditFromVoucher(created.id, 'tr');
        const trInfo = await pTr.evaluate(() => {
          const modal = document.querySelector('[data-testid="audit-modal"]') as HTMLElement;
          const inner = modal.firstElementChild as HTMLElement;
          const befores = Array.from(modal.querySelectorAll('[data-testid="audit-change-before"]')).map((e) => e.textContent || '');
          const afters = Array.from(modal.querySelectorAll('[data-testid="audit-change-after"]')).map((e) => e.textContent || '');
          return { dir: inner.getAttribute('dir'), text: modal.innerText, befores, afters };
        });
        assert.equal(trInfo.dir, 'ltr');
        assert.match(trInfo.text, /Fiş oluşturma/);
        assert.match(trInfo.text, /Taslak düzenleme/);
        assert.match(trInfo.text, /Fiş onaylama/);
        assert.match(trInfo.text, /Fiş iptali/);
        assert.match(trInfo.text, /Neden: Wrong customer selected/);
        assert.ok(trInfo.befores.some((b) => b.includes('Nakit') && b.includes('200.00 USD')));
        assert.ok(trInfo.afters.some((a) => a.includes('350.00 USD') && a.includes('Banka havalesi') && a.includes('150.00 USD')));
        assert.equal(/[\u0600-\u06FF]/.test(trInfo.text), false, `لا يجوز ظهور أي حرف عربي في التركية: ${trInfo.text}`);
        await pTr.close();
      }

      // ج) السند القديم: يبقى كما هو مع تنبيه «غير مسجّل» بالعربية و«Kayıtsız» بالتركية بلا حرف عربي
      {
        const pLegAr = await openAuditFromVoucher(legacyVoucher.id, 'ar');
        const legArText = await pLegAr.$eval('[data-testid="audit-modal"]', (el) => (el as HTMLElement).innerText);
        assert.match(legArText, /غير مسجّل/);
        await pLegAr.close();

        const pLegTr = await openAuditFromVoucher(legacyVoucher.id, 'tr');
        const legTrText = await pLegTr.$eval('[data-testid="audit-modal"]', (el) => (el as HTMLElement).innerText);
        assert.match(legTrText, /Kayıtsız/);
        assert.equal(/[\u0600-\u06FF]/.test(legTrText), false, `السند القديم بالتركية بلا أي حرف عربي: ${legTrText}`);
        await pLegTr.close();
      }

      // د) توافق المكون المشترك مع شجرة الحسابات بالتركية بلا حرف عربي
      {
        const pGl = await browser.newPage();
        await pGl.evaluateOnNewDocument(
          (p) => {
            localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
            localStorage.setItem('fabric_erp_api_token', 'test');
            localStorage.setItem('test_lang', 'tr');
          },
          port,
        );
        await pGl.setRequestInterception(true);
        pGl.on('request', async (r) => {
          const u = new URL(r.url());
          if (u.pathname.startsWith('/api/')) {
            const res = await sara.raw(r.method() as 'GET', u.pathname + u.search);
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
        await pGl.goto(`http://127.0.0.1:${port}/${path.basename(fixture)}#${encodeURIComponent(`/gl-audit/${glCreated.id}`)}`, {
          waitUntil: 'domcontentloaded',
        });
        await pGl.waitForSelector('[data-testid="audit-modal"]');
        await pGl.waitForFunction(() => document.querySelectorAll('[data-testid="audit-entry-row"]').length > 0);
        const glTrText = await pGl.$eval('[data-testid="audit-modal"]', (el) => (el as HTMLElement).innerText);
        assert.match(glTrText, /Hesap oluşturma/);
        assert.equal(/[\u0600-\u06FF]/.test(glTrText), false, `سجل شجرة الحسابات بالتركية بلا أي حرف عربي: ${glTrText}`);
        await pGl.close();
      }
    } finally {
      await browser?.close().catch(() => undefined);
      await server?.close().catch(() => undefined);
      await unlink(fixture).catch(() => undefined);
      await kit.close();
    }
  },
);
