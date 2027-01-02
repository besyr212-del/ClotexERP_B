import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import * as XLSX from 'xlsx';
import type { VoucherRow } from '../api/vouchersApi.js';

registerHooks({
  load: (url, context, next) =>
    /\.(png|svg)(\?|$)/.test(url)
      ? { format: 'module', shortCircuit: true, source: "export default ''" }
      : next(url, context),
});

const { default: i18n } = await import('../../i18n/config.js');
const { renderVoucherA5Html, voucherRowToPrintData } = await import('./renderVoucherA5.js');
const { buildVoucherNarrativeParagraph } = await import('./voucherNarrative.js');
const { cellValue } = await import('../excelExport.js');
const { formatTelegramVoucherMessage, formatTelegramVoucherPdfHtml } = await import('../telegramVoucher.js');
const { voucherAccountsSummary, voucherPaymentMethodLabel } = await import('../vouchers/voucherMethodDisplay.js');

const chrome = [
  process.env.CHROME_PATH,
  '/opt/pw-browsers/chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]
  .filter(Boolean)
  .find((p) => existsSync(p as string)) as string;

function countPdfPages(pdf: Buffer): number {
  const matches = pdf.toString('latin1').match(/\/Type\s*\/Page\b/g);
  return matches ? matches.length : 0;
}

const IDENTITY_HEADER = /(باركود|barcode|كود|code|رقم|serial|تسلسل|لوط|lot|\bno\b|#)/i;

test('C-079: الطباعة وPDF وExcel وتيليغرام للسند المختلط والقديم والملغى وسند الـ 10 شيكات', async () => {
  const prevLang = i18n.language;
  const { default: puppeteer } = await import('puppeteer-core');
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: chrome,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--no-first-run',
      '--no-zygote',
    ],
  });

  try {
    await i18n.changeLanguage('ar');
    const domPage = await browser.newPage();

    const renderPdfInBrowser = async (html: string): Promise<Buffer> => {
      await domPage.setViewport({ width: 559, height: 794, deviceScaleFactor: 1 });
      await domPage.setContent(html, { waitUntil: 'domcontentloaded' });
      await domPage.emulateMediaType('print');
      const pdf = await domPage.pdf({
        printBackground: true,
        preferCSSPageSize: true,
        margin: { top: '0', right: '0', bottom: '0', left: '0' },
      });
      return Buffer.from(pdf);
    };

    const parseHtmlRowsInBrowser = async (html: string): Promise<Array<Array<string | number>>> => {
      await domPage.setContent(html, { waitUntil: 'domcontentloaded' });
      const rawTables = await domPage.evaluate(() =>
        Array.from(document.querySelectorAll('table')).map((tbl) =>
          Array.from(tbl.querySelectorAll('tr'))
            .filter((tr) => tr.closest('table') === tbl)
            .map((tr) => ({
              hasTh: Array.from(tr.children).some((c) => c.tagName.toLowerCase() === 'th'),
              cells: Array.from(tr.children)
                .filter((c) => /^(td|th)$/i.test(c.tagName))
                .map((c) => ({
                  raw: c.getAttribute('data-value') ?? (c as HTMLElement).innerText ?? c.textContent ?? '',
                  span: Number((c as HTMLTableCellElement).colSpan) || 1,
                })),
            })),
        ),
      );

      const rows: Array<Array<string | number>> = [];
      for (const tbl of rawTables) {
        const textCols = new Set<number>();
        let headerSeen = false;
        for (const tr of tbl) {
          const out: Array<string | number> = [];
          const isHeaderRow = !headerSeen && tr.hasTh;
          for (const c of tr.cells) {
            if (isHeaderRow) {
              if (IDENTITY_HEADER.test(c.raw)) textCols.add(out.length);
              out.push(cellValue(c.raw));
            } else if (textCols.has(out.length)) {
              out.push(c.raw.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim());
            } else {
              out.push(cellValue(c.raw));
            }
            for (let i = 1; i < c.span; i++) out.push('');
          }
          if (isHeaderRow) headerSeen = true;
          if (out.some((v) => v !== '')) rows.push(out);
        }
      }
      return rows;
    };

    // 1) سند مختلط: 100 نقدي + 200 حوالة + 300 شيك = 600 مع حساباتها
    const mixedRow: VoucherRow = {
      id: 'v-mixed-1',
      voucher_no: 'SQ000021',
      voucher_type: 'RECEIPT',
      voucher_date: '2027-01-02',
      status: 'CONFIRMED',
      party_type: 'CUSTOMER',
      party_id: 'cust-1',
      party_name: 'شركة الأمل',
      amount: '600',
      currency_code: 'EGP',
      payment_method: 'OTHER',
      cashbox_id: null,
      cashbox_name: null,
      purpose: 'INVOICE_PAYMENT',
      description: null,
      confirmed_at: '2027-01-02T10:00:00Z',
      cancelled_at: null,
      created_at: '2027-01-02T09:50:00Z',
      lines: [
        {
          id: 'l-cash',
          cashbox_id: 'cb-1',
          cashbox_name: 'صندوق القاهرة',
          account_kind: 'CASH',
          payment_method: 'CASH',
          amount: '100',
          currency_code: 'EGP',
          transaction_ref: null,
          transaction_date: '2027-01-02',
          attachment_image: null,
          check_id: null,
          sort_order: 1,
        },
        {
          id: 'l-bank',
          cashbox_id: 'cb-2',
          cashbox_name: 'البنك التجاري',
          account_kind: 'BANK',
          payment_method: 'BANK',
          amount: '200',
          currency_code: 'EGP',
          transaction_ref: 'TRX-200',
          transaction_date: '2027-01-02',
          attachment_image: null,
          check_id: null,
          sort_order: 2,
        },
        {
          id: 'l-chk',
          cashbox_id: null,
          cashbox_name: null,
          account_kind: 'CHECKS',
          payment_method: 'CHECK',
          amount: '300',
          currency_code: 'EGP',
          transaction_ref: null,
          transaction_date: null,
          attachment_image: null,
          check_id: 'chk-21',
          check_no: 'CHK-21',
          check_bank_name: 'بنك مصر',
          check_due_date: '2027-04-01',
          check_status: 'RECEIVED',
          sort_order: 3,
        },
      ],
    };

    const mixedPrintData = voucherRowToPrintData(mixedRow);
    const mixedHtml = renderVoucherA5Html(mixedPrintData);

    // أعمدة جدول وسائل الدفع + الحسابات + مبلغ الشيك بجانب رقمه
    assert.ok(mixedHtml.includes('وسائل الدفع'));
    assert.ok(mixedHtml.includes('الحساب المستلم'));
    assert.ok(mixedHtml.includes('المبلغ والعملة'));
    assert.ok(mixedHtml.includes('المرجع'));
    assert.ok(mixedHtml.includes('تاريخ العملية'));
    assert.ok(mixedHtml.includes('صندوق القاهرة'));
    assert.ok(mixedHtml.includes('البنك التجاري'));
    assert.ok(mixedHtml.includes('حافظة الشيكات'));
    const checkLine = mixedPrintData.paymentLines?.find((l) => l.checkNo === 'CHK-21');
    assert.equal(checkLine?.transactionDate, null, 'الاستحقاق لا يُطبع تحت «تاريخ العملية»');
    assert.match(mixedHtml, /2027-04-01/, 'الاستحقاق مطبوع مع بيانات الشيك');
    assert.match(mixedHtml, /CHK-21<\/b> \(<b class="ltr">EGP 300<\/b>\)/, 'مبلغ الشيك مكتوب بجانب رقمه');

    // النص السردي يذكر المبلغ لكل وسيلة ولا يكرر اسم وسيلة حتى لو تكرر النقدي بسطرين (40 + 60 = 100)
    const dedupNarrative = buildVoucherNarrativeParagraph({
      voucherType: 'RECEIPT',
      partyName: 'شركة الأمل',
      amount: 600,
      currencyCode: 'EGP',
      lineMethods: [
        { paymentMethod: 'CASH', amount: 40 },
        { paymentMethod: 'CASH', amount: 60 },
        { paymentMethod: 'BANK', amount: 200 },
        { paymentMethod: 'CHECK', amount: 300 },
      ],
      checks: [{ checkNo: 'CHK-21', bankName: 'بنك مصر', dueDate: '2027-04-01' }],
    });
    assert.match(dedupNarrative, /100 EGP نقداً/);
    assert.match(dedupNarrative, /200 EGP عبر تحويل بنكي/);
    assert.match(dedupNarrative, /300 EGP بموجب شيك رقم CHK-21/);
    assert.equal((dedupNarrative.match(/نقداً/g) ?? []).length, 1, 'لا يتكرر اسم الوسيلة النقدية');

    // PDF للسند المختلط (صفحة واحدة، بايتات PDF سليمة)
    const mixedPdf = await renderPdfInBrowser(mixedHtml);
    assert.equal(mixedPdf.subarray(0, 4).toString('ascii'), '%PDF');
    assert.equal(countPdfPages(mixedPdf), 1, 'السند المختلط من 3 سطور يطبع في صفحة A4 واحدة');

    // Excel عبر DOMParser ومكتبة XLSX: المبالغ 100 و200 و300 و600 أرقام فعلية مع حساباتها
    const mixedRows = await parseHtmlRowsInBrowser(mixedHtml);
    const ws = XLSX.utils.aoa_to_sheet(mixedRows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'SQ000021');
    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const parsedWb = XLSX.read(xlsxBuf, { type: 'buffer' });
    const parsedSheet = parsedWb.Sheets.SQ000021;
    const jsonRows = XLSX.utils.sheet_to_json<Array<string | number>>(parsedSheet, { header: 1 });

    const cashExcelRow = jsonRows.find((r) => r[0] === 'نقدي' && r[1] === 'صندوق القاهرة');
    const bankExcelRow = jsonRows.find((r) => r[0] === 'حوالة بنكية' && r[1] === 'البنك التجاري');
    const checkExcelRow = jsonRows.find((r) => r[0] === 'شيك' && r[1] === 'حافظة الشيكات');
    const totalExcelRow = jsonRows.find((r) => r[0] === 'الإجمالي');

    assert.ok(cashExcelRow && typeof cashExcelRow[2] === 'number' && cashExcelRow[2] === 100, 'مبلغ النقدي 100 رقم في Excel');
    assert.ok(bankExcelRow && typeof bankExcelRow[2] === 'number' && bankExcelRow[2] === 200, 'مبلغ الحوالة 200 رقم في Excel');
    assert.ok(checkExcelRow && typeof checkExcelRow[2] === 'number' && checkExcelRow[2] === 300, 'مبلغ الشيك 300 رقم في Excel');
    assert.ok(totalExcelRow && typeof totalExcelRow[2] === 'number' && totalExcelRow[2] === 600, 'الإجمالي 600 رقم في Excel');

    // 2) سند قديم بوسيلة واحدة بلا بنود: يحافظ على شكله بصفحة واحدة، ومبلغه رقم في Excel
    const legacySingleRow = {
      voucher_no: 'SQ000016',
      voucher_type: 'PAYMENT' as const,
      voucher_date: '2026-11-10',
      status: 'CONFIRMED',
      party_name: 'مورد النسيج',
      party_type: 'SUPPLIER',
      amount: '750',
      currency_code: 'EGP',
      cashbox_name: 'الصندوق الرئيسي',
      payment_method: 'CASH',
      purpose: 'INVOICE_PAYMENT',
      reference_document_no: 'FS00012',
    };
    const legacyHtml = renderVoucherA5Html(voucherRowToPrintData(legacySingleRow));
    assert.ok(legacyHtml.includes('الحساب الدافع'), 'سند الدفع يعرض عمود الحساب الدافع');
    assert.ok(legacyHtml.includes('1 / 1'), 'سند الوسيلة الواحدة يحافظ على ترقيمه المعتمد');
    const legacyPdf = await renderPdfInBrowser(legacyHtml);
    assert.equal(countPdfPages(legacyPdf), 1, 'سند الوسيلة الواحدة في صفحة واحدة');
    const legacyExcelRows = await parseHtmlRowsInBrowser(legacyHtml);
    const legacyAmountRow = legacyExcelRows.find((r) => r[0] === 'نقدي');
    assert.ok(legacyAmountRow && typeof legacyAmountRow[2] === 'number' && legacyAmountRow[2] === 750, 'مبلغ السند القديم رقم في Excel');

    // 3) سند ملغى: علامة «ملغى» واضحة بالعربي والتركي
    const cancelledHtml = renderVoucherA5Html(
      voucherRowToPrintData({ ...legacySingleRow, status: 'CANCELLED', cancelled_at: '2027-01-02T12:00:00Z' }),
    );
    assert.match(cancelledHtml, /data-testid="voucher-print-cancelled"[^>]*>ملغى</);
    assert.ok(!cancelledHtml.includes('تم صرف المبلغ'));

    // 4) تيليغرام للسند المختلط
    const tgMsg = formatTelegramVoucherMessage({
      voucherType: mixedRow.voucher_type,
      voucherNo: mixedRow.voucher_no,
      voucherDate: mixedRow.voucher_date,
      partyType: 'customer',
      partyName: mixedRow.party_name,
      amount: 600,
      currency: 'EGP',
      cashboxName: voucherAccountsSummary(mixedRow),
      paymentMethodLabel: voucherPaymentMethodLabel(mixedRow),
    });
    assert.ok(tgMsg.includes('متعدد الوسائل'));
    assert.ok(tgMsg.includes('3 حسابات'));
    assert.ok(formatTelegramVoucherPdfHtml(mixedRow).includes('البنك التجاري'));

    // 5) سند بـ 10 شيكات: لا ينقص أي شيك، ومربعات التوقيع لا تنفصل عن إطارها
    const tenChecksLines = Array.from({ length: 10 }, (_, idx) => {
      const no = `CHK-10-${String(idx + 1).padStart(2, '0')}`;
      const amt = (idx + 1) * 100;
      return {
        id: `chk-${idx + 1}`,
        payment_method: 'CHECK',
        account_kind: 'CHECKS' as const,
        amount: String(amt),
        currency_code: 'USD',
        check_no: no,
        check_bank_name: `بنك ${idx + 1}`,
        check_due_date: `2027-05-${String(idx + 1).padStart(2, '0')}`,
        check_status: 'RECEIVED',
      };
    });
    const tenChecksHtml = renderVoucherA5Html(
      voucherRowToPrintData({
        voucher_no: 'SQ000099',
        voucher_type: 'RECEIPT',
        voucher_date: '2027-01-02',
        status: 'CONFIRMED',
        party_name: 'عميل العشر شيكات',
        amount: '5500',
        currency_code: 'USD',
        payment_method: 'CHECK',
        lines: tenChecksLines,
      }),
    );
    for (let i = 1; i <= 10; i++) {
      const code = `CHK-10-${String(i).padStart(2, '0')}`;
      const amtText = (i * 100).toLocaleString('en-US');
      assert.ok(tenChecksHtml.includes(code), `الشيك ${code} موجود كاملاً`);
      assert.match(
        tenChecksHtml,
        new RegExp(`${code}<\\/b> \\(<b class="ltr">USD ${amtText}<\\/b>\\)`),
        `مبلغ الشيك ${code} مكتوب بجانب رقمه`,
      );
    }
    const tenChecksPdf = await renderPdfInBrowser(tenChecksHtml);
    assert.equal(tenChecksPdf.subarray(0, 4).toString('ascii'), '%PDF');
    assert.ok(countPdfPages(tenChecksPdf) >= 2, 'PDF العشر شيكات يمتد لصفحتين بلا قص');

    await domPage.setViewport({ width: 794, height: 1123 });
    await domPage.setContent(tenChecksHtml, { waitUntil: 'domcontentloaded' });
    await domPage.emulateMediaType('print');
    const signIntegrity = await domPage.evaluate(() => {
      const boxes = Array.from(document.querySelectorAll('[data-testid="voucher-print-sign-box"]'));
      if (boxes.length !== 2) return { ok: false, reason: 'missing boxes' };
      const rects = boxes.map((b) => {
        const outer = b.getBoundingClientRect();
        const title = b.querySelector('.sign-title')!.getBoundingClientRect();
        const body = b.querySelector('.sign-body')!.getBoundingClientRect();
        const enclosed =
          title.top >= outer.top - 1 &&
          body.bottom <= outer.bottom + 1 &&
          outer.height > 60;
        const style = getComputedStyle(b);
        return { top: Math.round(outer.top), bottom: Math.round(outer.bottom), enclosed, breakInside: style.breakInside };
      });
      return {
        ok: rects.every((r) => r.enclosed && r.breakInside === 'avoid') && rects[0].top === rects[1].top && rects[0].bottom === rects[1].bottom,
        rects,
      };
    });
    assert.equal(signIntegrity.ok, true, `مربعات التوقيع متماسكة داخل إطارها: ${JSON.stringify(signIntegrity)}`);

    // التحقق بالتركية أيضاً
    await i18n.changeLanguage('tr');
    const trCancelledHtml = renderVoucherA5Html(
      voucherRowToPrintData({ ...legacySingleRow, status: 'CANCELLED' }),
    );
    assert.ok(trCancelledHtml.includes('İPTAL EDİLDİ'));
    const trMixedNarrative = buildVoucherNarrativeParagraph({
      voucherType: 'RECEIPT',
      partyName: 'Anadolu Tekstil',
      amount: 300,
      currencyCode: 'USD',
      lineMethods: [
        { paymentMethod: 'CASH', amount: 100 },
        { paymentMethod: 'BANK', amount: 200 },
      ],
    });
    assert.match(trMixedNarrative, /100 USD nakit olarak/);
    assert.match(trMixedNarrative, /200 USD banka havalesi yoluyla/);

    await domPage.close();
  } finally {
    await i18n.changeLanguage(prevLang || 'ar');
    await browser.close().catch(() => undefined);
  }
});
