import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openVoucherBranches } from '../scripts/testkit/voucherBranch.js';

const chrome = [process.env.CHROME_PATH, '/opt/pw-browsers/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe']
  .filter(Boolean).find((p) => existsSync(p as string)) as string;
type Page = import('puppeteer-core').Page;

test('C-076 وC-078: شاشة السند الموحدة ونافذة الإلغاء والتصحيح من المتصفح', { skip: LOCAL_TESTS_OFF }, async (t) => {
  const kit = await openVoucherBranches();
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..').replace(/^[a-z]:/, (m) => m.toUpperCase());
  const fixture = path.join(root, `c076-${randomUUID().slice(0, 8)}.tmp.html`);
  let server: import('vite').ViteDevServer | undefined;
  let browser: import('puppeteer-core').Browser | undefined;
  try {
    const { q } = kit;
    const eg = await kit.branch('EG', 'EGP', { cash: 1000, bank: 5000, wallet: 300 });
    await eg.debt('sale', 'SI1', 17614);
    await eg.debt('sale', 'SI2', 50, 'USD');
    await eg.debt('purchase', 'PI1', 900);
    await q("INSERT INTO cashboxes(company_id,code,name,currency_code,account_kind) VALUES ($1,'CU','صندوق الدولار','USD','CASH')", [eg.co]);

    await writeFile(fixture, `<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { ToastProvider } from '/src/components/NonBlockingToast.tsx';
import { BondDetails } from '/src/pages/BondDetails.tsx';
import { CollectionBonds } from '/src/pages/CollectionBonds.tsx';
import { PaymentBonds } from '/src/pages/PaymentBonds.tsx';
import i18n from '/src/i18n/config.ts';
import '/src/index.css';
const h = React.createElement;
const lang = localStorage.getItem('test_lang') || 'ar';
await i18n.changeLanguage(lang);
document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
document.documentElement.style.fontSize = localStorage.getItem('test_font') || '';
const Where = () => { const l = useLocation(); return h('i', { id: 'where', hidden: true }, l.pathname + l.search); };
createRoot(document.getElementById('root')).render(h(MemoryRouter, { initialEntries: [decodeURIComponent(location.hash.slice(1))] }, h(ToastProvider, null, h(Where), h('div', { style: { padding: 12 } }, h(Routes, null,
  h(Route, { path: '/bonds/records/:id', element: h(BondDetails) }), h(Route, { path: '/bonds/collection', element: h(CollectionBonds) }), h(Route, { path: '/bonds/payment', element: h(PaymentBonds) }), h(Route, { path: '*', element: h('p', null, 'other') }))))));
</script></body></html>`, 'utf8');
    const { createServer } = await import('vite');
    const { default: puppeteer } = await import('puppeteer-core');
    const port = 52400 + Math.floor(Math.random() * 100);
    server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true }, logLevel: 'error' });
    await server.listen();
    browser = await puppeteer.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
    const errors: string[] = [];
    const writes: Array<{ method: string; path: string; body: any }> = [];
    let client = eg.admin;
    /** قطع الرد بعد وصول الطلب للخادم: «نتيجة مجهولة». */
    let dropReply: ((method: string, path: string) => boolean) | null = null;
    const open = async (route: string, { width = 1440, height = 900, lang = 'ar', font = '' } = {}) => {
      const page = await browser!.newPage();
      page.setDefaultTimeout(20000);
      await page.setViewport({ width, height });
      page.on('pageerror', (e) => errors.push((e as Error).message));
      await page.evaluateOnNewDocument((p, l, f) => {
        localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
        localStorage.setItem('fabric_erp_api_token', 'test');
        localStorage.setItem('test_lang', l); localStorage.setItem('test_font', f);
      }, port, lang, font);
      await page.setRequestInterception(true);
      page.on('request', async (r) => {
        const u = new URL(r.url());
        // معاينة الطباعة تشغّل متصفح الخادم الدائم، وهو ليس موضوع هذا الاختبار ويُبقي العملية حيّة.
        if (u.pathname === '/api/documents/render') await r.respond({ status: 200, contentType: 'application/pdf', headers: { 'access-control-allow-origin': '*' }, body: '%PDF-1.4\n%%EOF' });
        else if (u.pathname.startsWith('/api/')) {
          const body = r.postData();
          const parsed = body ? JSON.parse(body) : undefined;
          if (r.method() !== 'GET' && u.pathname.startsWith('/api/vouchers')) writes.push({ method: r.method(), path: u.pathname, body: parsed });
          const res = await client.raw(r.method() as 'GET', u.pathname + u.search, parsed);
          if (dropReply?.(r.method(), u.pathname)) { dropReply = null; await r.abort('connectionreset'); return; }
          await r.respond({ status: res.statusCode, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: res.body });
        } else if (u.hostname !== '127.0.0.1' || u.pathname === '/favicon.ico') await r.respond({ status: 204 });
        else await r.continue();
      });
      await page.goto(`http://127.0.0.1:${port}/${path.basename(fixture)}#${encodeURIComponent(route)}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="payment-means"], [data-testid="btn-voucher-audit"]');
      return page;
    };
    // أول تحميل يجهّز فيه Vite المكتبات وقد يعيد تحميل الصفحة؛ ننتظره قبل أي تجربة.
    const warm = await open('/bonds/collection');
    await warm.waitForNetworkIdle({ idleTime: 1500 });
    await warm.close();
    const shot = async (page: Page, name: string) => { if (process.env.C076_SHOTS) await page.screenshot({ path: `${process.env.C076_SHOTS}/${name}.png`, fullPage: true }); };
    const id = (x: string) => `[data-testid="${x}"]`;
    const text = (page: Page, x: string) => page.$eval(id(x), (e) => (e as HTMLElement).innerText.replace(/\s+/g, ' ').trim());
    const click = (page: Page, x: string) => page.$eval(id(x), (e) => (e as HTMLElement).click());
    /** الحقل داخل بند الوسيلة رقم n. */
    const inLine = async (page: Page, n: number, x: string) => (await (await page.$$(id('pay-line')))[n].$(id(x)))!;
    const fill = async (page: Page, n: number, x: string, value: string) => { const el = await inLine(page, n, x); await el.click({ count: 3 }); await el.type(value); };
    const choose = async (page: Page, n: number, label: string) => { const el = await inLine(page, n, 'pay-account'); const v = await el.$$eval('option', (o, l) => o.find((x) => x.textContent === l)?.getAttribute('value'), label); await el.select(v!); };
    const party = async (page: Page) => {
      await page.$eval('input[role="combobox"]', (e) => { (e as HTMLElement).focus(); (e as HTMLElement).click(); });
      await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => /^(عميل|مورد)/.test(b.textContent?.trim() ?? '') && b.closest('form,div')));
      await page.evaluate(() => { const b = [...document.querySelectorAll('button')].filter((x) => /^(عميل|مورد)/.test(x.textContent?.trim() ?? '')); b[b.length - 1].click(); });
      await page.waitForSelector(id('voucher-balance'));
    };
    const pickCheck = async (page: Page, n: number, no: string) => {
      const line = (await page.$$(id('pay-line')))[n];
      await line.$eval('[role="combobox"]', (e) => { (e as HTMLElement).focus(); (e as HTMLElement).click(); });
      await page.waitForFunction((x) => [...document.querySelectorAll('[role="option"]')].some((o) => o.textContent?.includes(x)), {}, no);
      await page.evaluate((x) => ([...document.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes(x)) as HTMLElement).click(), no);
    };
    const last = async () => (await q('SELECT * FROM vouchers WHERE company_id=$1 ORDER BY created_at DESC, voucher_no DESC LIMIT 1', [eg.co]))[0];
    const count = async () => (await q('SELECT count(*)::int n FROM vouchers WHERE company_id=$1', [eg.co]))[0].n as number;
    const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);

    await t.test('قبض 600: نقدي وحوالة وشيك بضغطة واحدة، والناقص لا يُرسل', async () => {
      const page = await open('/bonds/collection');
      assert.equal(await page.$eval(id('voucher-currency'), (e) => (e as HTMLSelectElement).value), 'EGP', 'تبدأ بعملة الفرع');
      await party(page);
      assert.match(await text(page, 'voucher-balance'), /17,614\.00 EGP.*50\.00 USD/, 'الرصيد بكل العملات');
      await fill(page, 0, 'pay-amount', '100');
      await click(page, 'pay-add-BANK'); await fill(page, 1, 'pay-amount', '200'); await fill(page, 1, 'pay-ref', 'TR-9');
      await click(page, 'pay-add-CHECK'); await fill(page, 2, 'pay-amount', '300');
      assert.equal(await text(page, 'voucher-total'), '600.00EGP');
      assert.match(await text(page, 'voucher-blocker'), /رقم الشيك/);
      writes.length = 0;
      await click(page, 'voucher-save'); await click(page, 'voucher-save-draft');
      await page.waitForSelector(id('pay-error'));
      assert.deepEqual(await page.$$eval(id('pay-error'), (e) => e.map((x) => x.textContent)), ['اكتب رقم الشيك', 'اكتب اسم البنك', 'اكتب تاريخ الاستحقاق'], 'كل خطأ تحت حقله');
      assert.equal(writes.length, 0, 'بند ناقص: لا يُرسل طلب');
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'pay-checkNo');
      await shot(page, 'receipt-missing');
      await fill(page, 2, 'pay-checkNo', '700'); await fill(page, 2, 'pay-bankName', 'بنك مصر'); await fill(page, 2, 'pay-dueDate', '01032027');
      assert.equal(await page.$(id('voucher-blocker')), null);
      assert.match(await text(page, 'voucher-effect'), /17,614\.00 EGP.*17,014\.00 EGP/);
      assert.ok(await fits(page));
      assert.ok(await page.$eval(id('voucher-save'), (e) => e.getBoundingClientRect().bottom <= innerHeight), 'الإجمالي والحفظ ظاهران بلا تمرير على 1440×900');
      await shot(page, 'receipt-mixed');
      await click(page, 'voucher-save');
      await page.waitForSelector(id('voucher-saved'));
      const v = await last();
      assert.deepEqual([v.status, Number(v.amount), v.cashbox_id], ['CONFIRMED', 600, null]);
      assert.deepEqual((await q('SELECT payment_method m, amount::int a, transaction_ref r FROM voucher_lines WHERE voucher_id=$1 ORDER BY sort_order', [v.id])).map((x) => [x.m, x.a, x.r]), [['CASH', 100, null], ['BANK', 200, 'TR-9'], ['CHECK', 300, null]]);
      assert.equal(await text(page, 'voucher-total'), '0.00EGP', 'النموذج فرغ');
      await page.close();
    });

    await t.test('العملة: تغييرها يطلب اختيار الحساب، وإنستا باي للجنيه فقط', async () => {
      const page = await open(`/bonds/collection?customerId=${eg.customer}`);
      await page.waitForSelector(id('voucher-balance'));
      await click(page, 'pay-add-INSTAPAY');
      assert.equal((await page.$$(id('pay-line'))).length, 1, 'البند الفارغ يُستبدل');
      assert.deepEqual(await (await inLine(page, 0, 'pay-account')).$$eval('option', (o) => o.map((x) => x.textContent)), ['اختر الحساب', 'البنك', 'المحفظة']);
      await choose(page, 0, 'المحفظة'); await fill(page, 0, 'pay-amount', '25');
      await click(page, 'voucher-save'); await page.waitForSelector(id('voucher-saved'));
      const v = await last();
      assert.deepEqual((await q('SELECT payment_method m, channel c FROM voucher_lines WHERE voucher_id=$1', [v.id])).map((x) => [x.m, x.c]), [['WALLET', 'INSTAPAY']]);
      await fill(page, 0, 'pay-amount', '7');
      await page.select(id('voucher-currency'), 'USD');
      await page.waitForFunction(() => !document.querySelector('[data-testid="pay-add-INSTAPAY"]'));
      assert.deepEqual(await (await inLine(page, 0, 'pay-account')).evaluate((e) => [(e as HTMLSelectElement).value, [...(e as HTMLSelectElement).options].map((o) => o.textContent)]), ['', ['اختر الحساب', 'صندوق الدولار']]);
      assert.equal(await (await inLine(page, 0, 'pay-amount')).evaluate((e) => (e as HTMLInputElement).value), '7', 'المبلغ لا يُحوَّل');
      await page.close();
    });

    await t.test('من الفاتورة: المتبقي يملأ البند الوحيد، والشيك معها يقفل الحفظ حتى يختار', async () => {
      const page = await open(`/bonds/collection?customerId=${eg.customer}&invoice=SI1&currency=EGP`);
      await page.waitForFunction(() => (document.querySelector('[data-testid="pay-amount"]') as HTMLInputElement)?.value === '17614');
      await fill(page, 0, 'pay-amount', '14');
      await click(page, 'pay-add-CHECK');
      await page.waitForSelector(id('voucher-check-invoice'));
      await fill(page, 1, 'pay-amount', '5'); await fill(page, 1, 'pay-checkNo', '701'); await fill(page, 1, 'pay-bankName', 'بنك'); await fill(page, 1, 'pay-dueDate', '01032027');
      assert.match(await text(page, 'voucher-blocker'), /شيك وفاتورة/);
      writes.length = 0; await click(page, 'voucher-save'); assert.equal(writes.length, 0);
      await shot(page, 'receipt-check-invoice');
      await page.evaluate(() => (document.querySelectorAll('[data-testid="pay-remove"]')[1] as HTMLElement).click());
      await click(page, 'voucher-save'); await page.waitForSelector(id('voucher-saved'));
      const body = writes.find((w) => w.method === 'POST')!.body;
      assert.deepEqual([body.cashboxId, body.lines, body.referenceDocumentNo, body.amount], [eg.box.cash, undefined, 'SI1', 14], 'بند واحد بلا تفاصيل يُرسل كما كان');
      await page.close();
    });

    await t.test('ثلاثة شيكات في قبض، ثم شيكان ونقدي في دفع', async () => {
      const page = await open(`/bonds/collection?customerId=${eg.customer}&method=check`);
      await page.waitForSelector(id('voucher-balance'));
      for (const i of [0, 1, 2]) {
        if (i) await click(page, 'pay-add-CHECK');
        await fill(page, i, 'pay-amount', String(100 * (i + 1))); await fill(page, i, 'pay-checkNo', `80${i}`); await fill(page, i, 'pay-bankName', 'بنك'); await fill(page, i, 'pay-dueDate', '01042027');
      }
      await click(page, 'voucher-save'); await page.waitForSelector(id('voucher-saved'));
      assert.equal((await q("SELECT count(*)::int n FROM checks WHERE company_id=$1 AND check_no LIKE '80_' AND status='RECEIVED'", [eg.co]))[0].n, 3);
      await page.close();
      const pay = await open(`/bonds/payment?supplierId=${eg.supplier}`);
      await pay.waitForSelector(id('voucher-balance'));
      await fill(pay, 0, 'pay-amount', '50');
      await click(pay, 'pay-add-CHECK'); await pickCheck(pay, 1, '801');
      await click(pay, 'pay-add-CHECK'); await pickCheck(pay, 2, '802');
      assert.equal(await text(pay, 'voucher-total'), '550.00EGP');
      assert.equal(await pay.$$eval(id('pay-check-amount'), (e) => e.filter((x) => x.querySelector('input')).length), 0, 'مبلغ الشيك لا يُعدّل');
      await shot(pay, 'payment-mixed');
      await click(pay, 'voucher-save'); await pay.waitForSelector(id('voucher-saved'));
      assert.equal(Number((await last()).amount), 550);
      // شيك واحد: التظهير المباشر
      writes.length = 0;
      await pay.$eval(id('voucher-party-kind'), (e) => e.scrollIntoView());
      await party(pay);
      await click(pay, 'pay-add-CHECK'); await pickCheck(pay, 0, '800'); await click(pay, 'voucher-save');
      await pay.waitForFunction(() => document.querySelector('[data-testid="voucher-saved"]')?.textContent?.includes('100.00'));
      assert.deepEqual(writes.map((w) => w.path), ['/api/vouchers/endorse-check']);
      await pay.close();
    });

    await t.test('انقطاع بعد الحفظ ثم «تحقق»: سند واحد', async () => {
      const page = await open(`/bonds/collection?customerId=${eg.customer}&invoice=SI1&currency=EGP`);
      await page.waitForFunction(() => Number((document.querySelector('[data-testid="pay-amount"]') as HTMLInputElement)?.value) > 0);
      await fill(page, 0, 'pay-amount', '40');
      const before = await count();
      for (const at of ['POST', 'PATCH']) {
        dropReply = (m) => m === at;
        await page.$eval(id(at === 'POST' ? 'voucher-save' : 'unknown-outcome-banner'), (e) => ((e.tagName === 'BUTTON' ? e : e.querySelector('button')) as HTMLElement).click());
        await page.waitForFunction(() => { const b = document.querySelector<HTMLButtonElement>('[data-testid="unknown-outcome-banner"] button'); return Boolean(b && !b.disabled); });
      }
      await page.$eval(`${id('unknown-outcome-banner')} button`, (e) => (e as HTMLElement).click());
      await page.waitForSelector(id('voucher-saved'));
      assert.equal(await count(), before + 1);
      assert.equal((await last()).status, 'CONFIRMED');
      await page.close();
    });

    await t.test('المسودة: تُحفظ بلا أثر، وتُعدَّل وصورة شيكها باقية', async () => {
      const image = `data:image/png;base64,${'iVBORw0KGgo'.repeat(30)}`;
      const d = await eg.admin.call('POST', '/api/vouchers', { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: eg.customer, partyName: 'عميل', amount: 90, currencyCode: 'EGP', convertToUsd: false, convertToCurrencyCode: 'USD', convertRate: 0.02,
        lines: [{ cashboxId: eg.box.cash, paymentMethod: 'CASH', amount: 40 }, { paymentMethod: 'CHECK', amount: 50, checkDetails: { checkNo: '900', bankName: 'بنك', dueDate: '2027-05-01', imageData: image } }] });
      const page = await open(`/bonds/collection?edit=${d.id}`);
      await page.waitForSelector(id('saved-image'));
      assert.equal(await text(page, 'voucher-draft-no'), d.voucher_no);
      await fill(page, 0, 'pay-amount', '45');
      await shot(page, 'receipt-draft-edit');
      await click(page, 'voucher-save-draft');
      await page.waitForFunction(() => document.body.innerText.includes('تم حفظ المسودة'));
      const row = (await q("SELECT v.*, (SELECT check_details->>'imageData' FROM voucher_lines WHERE voucher_id=v.id AND payment_method='CHECK') img FROM vouchers v WHERE id=$1", [d.id]))[0];
      assert.deepEqual([row.status, Number(row.amount), row.img === image, Number(row.convert_rate)], ['DRAFT', 95, true, 0.02], 'الصورة وتحويل العملة كما هما');
      assert.equal((await q("SELECT count(*)::int n FROM cashbox_movements WHERE source_id=$1", [d.id]))[0].n, 0);
      await click(page, 'voucher-save'); await page.waitForSelector(id('voucher-saved'));
      assert.equal((await q('SELECT status FROM vouchers WHERE id=$1', [d.id]))[0].status, 'CONFIRMED');
      await page.close();
    });

    await t.test('الإلغاء والتصحيح من صفحة السند', async () => {
      const wrong = await eg.posted('PAYMENT', 120, { description: 'خطأ' });
      await q('UPDATE cashboxes SET current_balance=current_balance WHERE id=$1', [eg.box.cash]);
      const page = await open(`/bonds/records/${wrong.id}`);
      await click(page, 'voucher-correct');
      await page.waitForSelector(id('voucher-cancel-effects'));
      assert.equal(await page.$eval(id('voucher-cancel-confirm'), (e) => (e as HTMLButtonElement).disabled), true, 'لا تنفيذ بلا سبب');
      await page.type(id('voucher-cancel-reason'), 'المبلغ خطأ');
      await shot(page, 'correct-dialog');
      await click(page, 'voucher-cancel-confirm');
      await page.waitForSelector(id('voucher-correcting'));
      await page.waitForFunction(() => (document.querySelector('[data-testid="pay-amount"]') as HTMLInputElement)?.value === '120');
      await fill(page, 0, 'pay-amount', '100');
      await shot(page, 'correct-form');
      await click(page, 'voucher-save'); await page.waitForSelector(id('voucher-saved'));
      const fresh = await last();
      assert.deepEqual([fresh.corrects_voucher_id, Number(fresh.amount), fresh.status], [wrong.id, 100, 'CONFIRMED']);
      await page.close();
      const old = await open(`/bonds/records/${wrong.id}`);
      assert.equal(await old.$(id('voucher-correct-resume')), null, 'له تصحيح قائم');
      assert.match(await text(old, 'voucher-correctedByLink'), new RegExp(fresh.voucher_no));
      await old.$eval(`${id('voucher-correctedByLink')} a`, (e) => (e as HTMLElement).click());
      await old.waitForSelector(id('voucher-correctsLink'));
      assert.match(await text(old, 'voucher-correctsLink'), new RegExp(wrong.voucher_no));
      await old.close();

      // شيك قبض أُودع: الإلغاء مقفل مع رابط الشيك، والتصحيح غير متاح مع سببه
      const r = await eg.posted('RECEIPT', 70, { lines: [{ paymentMethod: 'CHECK', amount: 70, checkDetails: { checkNo: '950', bankName: 'بنك', dueDate: '2027-05-01' } }] });
      const check = (await q("SELECT id FROM checks WHERE check_no='950'"))[0].id;
      await eg.admin.call('POST', `/api/checks/${check}/deposit`, { bankCashboxId: eg.box.bank });
      const blocked = await open(`/bonds/records/${r.id}`);
      assert.equal(await blocked.$(id('voucher-correct')), null);
      assert.ok(await blocked.$(id('voucher-correct-unavailable')));
      await click(blocked, 'voucher-cancel-open');
      await blocked.waitForSelector(id('voucher-cancel-open-check'));
      assert.equal(await blocked.$eval(id('voucher-cancel-open-check'), (e) => e.getAttribute('href')), `/treasury/checks-vault?check=${check}`);
      assert.equal(await blocked.$eval(id('voucher-cancel-confirm'), (e) => (e as HTMLButtonElement).disabled), true);
      await shot(blocked, 'cancel-blocked');
      await blocked.close();
      // صندوق يصير بالسالب: تنبيه بلا منع
      const big = await eg.posted('RECEIPT', 900, { cashboxId: eg.box.wallet });
      await eg.posted('PAYMENT', Number((await q('SELECT current_balance b FROM cashboxes WHERE id=$1', [eg.box.wallet]))[0].b), { cashboxId: eg.box.wallet });
      const neg = await open(`/bonds/records/${big.id}`, { width: 390, height: 844 });
      await click(neg, 'voucher-cancel-open');
      await neg.waitForSelector(id('voucher-cancel-negative'));
      await neg.type(id('voucher-cancel-reason'), 'تجربة');
      assert.ok(await fits(neg));
      await shot(neg, 'cancel-mobile');
      await click(neg, 'voucher-cancel-confirm');
      await neg.waitForFunction(() => !document.querySelector('[data-testid="voucher-cancel"]'));
      assert.equal((await q('SELECT status FROM vouchers WHERE id=$1', [big.id]))[0].status, 'CANCELLED');
      await neg.close();
    });

    await t.test('إلغاء ثم إغلاق قبل حفظ البديل: التصحيح يُستأنف من السند الملغى', async () => {
      const wrong = await eg.posted('RECEIPT', 33);
      assert.equal((await eg.cancel(wrong.id)).statusCode, 200);
      const page = await open(`/bonds/records/${wrong.id}`);
      await click(page, 'voucher-correct-resume');
      await page.waitForFunction(() => (document.querySelector('[data-testid="pay-amount"]') as HTMLInputElement)?.value === '33');
      await page.close();
    });

    await t.test('شيك بعملة أخرى والسعر اليدوي مفعّل: يُحفظ بسعر عملته', async () => {
      const sy = await kit.branch('SY', 'USD', { cash: 1000 });
      await q("INSERT INTO exchange_rates(company_id,currency_code,currency_name_ar,exchange_rate_to_usd) VALUES ($1,'TRY','ليرة تركية',40),($1,'EGP','جنيه',50) ON CONFLICT DO NOTHING", [sy.co]);
      await q("UPDATE exchange_rates SET exchange_rate_to_usd=CASE currency_code WHEN 'TRY' THEN 40 ELSE 50 END WHERE company_id=$1 AND currency_code IN ('TRY','EGP')", [sy.co]);
      await sy.posted('RECEIPT', 500, { currencyCode: 'EGP', convertToUsd: false, lines: [{ paymentMethod: 'CHECK', amount: 500, checkDetails: { checkNo: '970', bankName: 'بنك', dueDate: '2027-05-01' } }] });
      client = sy.admin;
      try {
        const page = await open(`/bonds/payment?supplierId=${sy.supplier}&currency=TRY`);
        await page.waitForSelector(id('voucher-balance'));
        const manual = () => page.evaluate(() => { const box = [...document.querySelectorAll('input[type="number"][step="0.000001"]')].map((e) => (e as HTMLInputElement).value); return box; });
        await click(page, 'voucher-extras');
        await page.waitForFunction(() => [...document.querySelectorAll('label')].some((e) => e.textContent?.includes('إدخال سعر الصرف')));
        await page.evaluate(() => { const l = [...document.querySelectorAll('label')].find((e) => e.textContent?.includes('إدخال سعر الصرف')); (l!.querySelector('input') as HTMLElement).click(); });
        assert.deepEqual((await manual()).map(Number), [40], 'سعر الليرة قبل الشيك');
        await click(page, 'pay-add-CHECK'); await pickCheck(page, 0, '970');
        await new Promise((ok) => setTimeout(ok, 300));
        assert.deepEqual([await page.$eval(id('voucher-currency'), (e) => (e as HTMLSelectElement).value), (await manual()).map(Number)], ['EGP', [50]], 'سعر الجنيه بعد الشيك');
        // مسودة: التظهير المباشر يأخذ سعر سند القبض دائماً (C-042)، فلا يكشف السعر المرسل
        await click(page, 'voucher-save-draft');
        await page.waitForFunction(() => document.body.innerText.includes('تم حفظ المسودة'));
        const row = (await q("SELECT currency_code, exchange_rate_to_usd::float8 r, amount_usd::float8 u FROM vouchers WHERE company_id=$1 AND voucher_type='PAYMENT'", [sy.co]))[0];
        assert.deepEqual([row.currency_code, row.r, row.u], ['EGP', 50, 10]);
        await page.close();
      } finally { client = eg.admin; }
    });

    await t.test('الجوال وأكبر خط والتركي: لا شيء يخرج من الشاشة ولا يُغطّى', async () => {
      for (const [lang, font, width, height] of [['ar', '', 390, 844], ['tr', '20px', 390, 844], ['tr', '20px', 1440, 900], ['ar', '13px', 1440, 900]] as const) {
        const page = await open(`/bonds/collection?customerId=${eg.customer}`, { width, height, lang, font });
        await page.waitForSelector(id('voucher-balance'));
        await click(page, 'pay-add-BANK'); await click(page, 'pay-add-CHECK'); await click(page, 'voucher-save');
        await page.waitForSelector(id('pay-error'));
        const name = `form-${lang}-${width}-${font || 'std'}`;
        await shot(page, name);
        assert.ok(await fits(page), name);
        const cut = await page.$$eval('[data-testid="voucher-form"] button, [data-testid="voucher-form"] input:not([type=file]), [data-testid="voucher-form"] select', (els) => els.filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1); }).length);
        assert.equal(cut, 0, name);
        if (lang === 'tr') {
          const arabic = await page.$eval('[data-testid="voucher-form"]', (e) => (e as HTMLElement).innerText.split('\n').filter((l) => /[\u0600-\u06FF]/.test(l)));
          assert.deepEqual(arabic.filter((l) => !/^(Seçildi: )?(عميل|الصندوق|البنك|صندوق)/.test(l.trim())), [], 'لا عربي في التركية عدا الأسماء');
        }
        await page.close();
      }
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server?.waitForRequestsIdle().catch(() => undefined);
    await server?.close();
    await server?.watcher.close();
    await unlink(fixture).catch(() => undefined);
    await kit.close();
  }
});
