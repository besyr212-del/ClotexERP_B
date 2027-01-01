import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

// Node 22 exposes a global BroadcastChannel whose listener in browser-only liveSync.ts keeps the Node event loop open unless unref'd.
if (typeof window === 'undefined' && typeof globalThis.BroadcastChannel === 'function') {
  const OrigBC = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class UnrefBroadcastChannel extends OrigBC {
    constructor(name: string) {
      super(name);
      (this as unknown as { unref?: () => void }).unref?.();
    }
  } as typeof BroadcastChannel;
}

const ARABIC_RE = /[\u0600-\u06FF]/;

test('C-063: EmployeeFinanceFields renders zero Arabic characters in Turkish across add/edit modes, CASH/BANK/SPLIT payModes, COMPREHENSIVE/COMPONENTS wageModes, and birthDate states while preserving Arabic verbatim and enum values', async () => {
  const { default: i18n } = await import('./config');
  const { EmployeeFinanceFields, emptyFinance } = await import('../components/hr/EmployeeFinanceFields');

  await i18n.changeLanguage('tr');

  const payModes = ['CASH', 'BANK', 'SPLIT'] as const;
  const wageModes = ['COMPREHENSIVE', 'COMPONENTS'] as const;
  const editings = [false, true];
  const birthDates = ['', '1994-06-15'];

  for (const editing of editings) {
    for (const payMode of payModes) {
      for (const wageMode of wageModes) {
        for (const birthDate of birthDates) {
          const state = {
            ...emptyFinance(),
            nationalId: '12345678901',
            insuranceNo: 'SGK-9901',
            nationality: 'TR',
            payMode,
            bankAccountNo: 'TR000001',
            splitBankAmount: '4500',
            wageMode,
            basicWage: '12000',
            transportAllowance: '1000',
            otherAllowances: '500',
            regularityIncentive: '750',
            qualityIncentive: '750',
          };
          const html = renderToStaticMarkup(
            React.createElement(EmployeeFinanceFields, {
              value: state,
              onChange: () => undefined,
              baseSalary: '15000',
              onBaseSalary: () => undefined,
              baseSharePercent: '80',
              birthDate,
              editing,
              currency: 'TRY',
            }),
          );
          assert.equal(
            ARABIC_RE.test(html),
            false,
            `Found Arabic characters in Turkish EmployeeFinanceFields (editing=${editing}, payMode=${payMode}, wageMode=${wageMode}, birthDate=${birthDate}):\n${html}`,
          );
          assert.ok(html.includes('value="CASH"') && html.includes('value="BANK"') && html.includes('value="SPLIT"'));
        }
      }
    }
  }

  // Verify Arabic preserves exact verbatim headings, labels, and salary math
  await i18n.changeLanguage('ar');
  const arHtml = renderToStaticMarkup(
    React.createElement(EmployeeFinanceFields, {
      value: {
        ...emptyFinance(),
        payMode: 'SPLIT',
        wageMode: 'COMPREHENSIVE',
        transportAllowance: '1000',
        otherAllowances: '1000',
      },
      onChange: () => undefined,
      baseSalary: '12000',
      onBaseSalary: () => undefined,
      baseSharePercent: '80',
      birthDate: '',
      editing: true,
      currency: 'USD',
    }),
  );
  for (const expectedAr of [
    'الهوية والتأمين',
    'طريقة القبض',
    'تقسيم بين النقد والتحويل',
    'بنية الأجر',
    '— أدخل تاريخ الميلاد',
    'مبلغ التحويل البنكي الشهري (USD) — والباقي نقداً',
    'لتغيير أجر موظف قائم استخدم «تسجيل تغيير أجر»',
  ]) {
    assert.ok(arHtml.includes(expectedAr), `Missing expected Arabic string: ${expectedAr}`);
  }
  assert.ok(arHtml.includes('8,000') && arHtml.includes('700') && arHtml.includes('1,300'));
});

test('C-063: PurchaseInvoiceCreate screen, NewCatalogItemDialog, and all validation/toast/error messages contain zero Arabic characters in Turkish mode', async () => {
  const { default: i18n } = await import('./config');
  const { ToastProvider } = await import('../components/NonBlockingToast');
  const { NewCatalogItemDialog, PurchaseInvoiceCreate, validatePurchaseInvoiceCreateForm } = await import(
    '../pages/purchases/PurchaseInvoiceCreate'
  );

  await i18n.changeLanguage('tr');

  // 1) Main PurchaseInvoiceCreate screen rendered in Turkish
  const pageHtml = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(ToastProvider, null, React.createElement(PurchaseInvoiceCreate)),
    ),
  );
  assert.equal(ARABIC_RE.test(pageHtml), false, `Found Arabic characters in Turkish PurchaseInvoiceCreate:\n${pageHtml}`);

  // 2) NewCatalogItemDialog across FABRIC, YARN, and OTHER kinds in Turkish
  for (const initialKind of ['FABRIC', 'YARN', 'OTHER'] as const) {
    const dlgHtml = renderToStaticMarkup(
      React.createElement(NewCatalogItemDialog, {
        opWhs: [{ id: 'w1', name: 'Main Op Warehouse', notes: null, isActive: true, items: 0 }],
        onClose: () => undefined,
        onCreated: () => undefined,
        onWhCreated: () => undefined,
        initialKind,
      }),
    );
    assert.equal(
      ARABIC_RE.test(dlgHtml),
      false,
      `Found Arabic characters in Turkish NewCatalogItemDialog (${initialKind}):\n${dlgHtml}`,
    );
  }

  // 3) Every single validation rule in validatePurchaseInvoiceCreateForm + duplicate/toast/fallback keys in Turkish
  const tInv = (key: string, opts?: Record<string, unknown>) => i18n.t(key, { ns: 'invoices', ...opts });
  const baseValid = {
    supplierId: 'sup-1',
    supplierInvoiceNo: 'INV-100',
    lines: [
      {
        kind: 'FABRIC' as const,
        unit: 'meter' as const,
        name: 'Poplin',
        qty: '10',
        price: '5',
        opWhId: '',
        widthCm: '150',
        gsm: '180',
      },
    ],
    opWhDefault: '',
    hasOperatingWarehouses: true,
    discountN: 0,
    subtotal: 50,
    payMethod: 'CREDIT' as const,
    total: 50,
    confirm: true,
    cashboxId: '',
    currency: 'USD',
    effectiveManualRate: false,
    rate: '',
  };
  assert.equal(validatePurchaseInvoiceCreateForm(baseValid, tInv), null);

  const errorCases = [
    validatePurchaseInvoiceCreateForm({ ...baseValid, supplierId: '' }, tInv),
    validatePurchaseInvoiceCreateForm({ ...baseValid, supplierInvoiceNo: '   ' }, tInv),
    validatePurchaseInvoiceCreateForm({ ...baseValid, lines: [] }, tInv),
    validatePurchaseInvoiceCreateForm({ ...baseValid, lines: [{ ...baseValid.lines[0], name: ' ' }] }, tInv),
    validatePurchaseInvoiceCreateForm({ ...baseValid, lines: [{ ...baseValid.lines[0], qty: '0' }] }, tInv),
    validatePurchaseInvoiceCreateForm({ ...baseValid, lines: [{ ...baseValid.lines[0], price: '' }] }, tInv),
    validatePurchaseInvoiceCreateForm(
      { ...baseValid, lines: [{ ...baseValid.lines[0], kind: 'OTHER', unit: 'piece', opWhId: '' }] },
      tInv,
    ),
    validatePurchaseInvoiceCreateForm(
      { ...baseValid, lines: [{ ...baseValid.lines[0], kind: 'FABRIC', unit: 'kg', widthCm: '', gsm: '' }] },
      tInv,
    ),
    validatePurchaseInvoiceCreateForm({ ...baseValid, discountN: 100, subtotal: 50 }, tInv),
    validatePurchaseInvoiceCreateForm({ ...baseValid, payMethod: 'CASH', total: 0 }, tInv),
    validatePurchaseInvoiceCreateForm({ ...baseValid, payMethod: 'CASH', cashboxId: '' }, tInv),
    validatePurchaseInvoiceCreateForm({ ...baseValid, currency: 'TRY', effectiveManualRate: true, rate: '' }, tInv),
    tInv('purchaseCreate.err.duplicateCatalogLine'),
    tInv('purchaseCreate.err.saveFailed'),
    tInv('purchaseCreate.toast.savedAndConfirmed', { no: 'PI-001' }),
    tInv('purchaseCreate.toast.draftSavedPendingPricing', { no: 'PI-002' }),
    tInv('purchaseCreate.catalogDialog.createWarehouseFailed'),
  ];

  for (const msg of errorCases) {
    assert.ok(msg && msg.trim().length > 0, 'Expected non-empty Turkish message');
    assert.equal(ARABIC_RE.test(msg), false, `Found Arabic characters in Turkish message: "${msg}"`);
  }

  await i18n.changeLanguage('ar');
});
