import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/config';
import { ApiRequestError, apiFetch, isUnknownOutcomeError, setApiBaseUrl } from './api/client';
import { createIdempotentAttemptController } from '../hooks/useIdempotentAttempt';
import { UnknownOutcomeBanner } from '../components/common/UnknownOutcomeBanner';
import { confirmVoucherForAttempt } from './api/vouchersApi';

function withMockLocalStorage(fn: () => Promise<void>): Promise<void> {
  const prev = (globalThis as { localStorage?: Storage }).localStorage;
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
  setApiBaseUrl('http://127.0.0.1:4010');
  return fn().finally(() => {
    if (prev === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as { localStorage?: Storage }).localStorage = prev;
    }
  });
}

test('C-060: createIdempotentAttemptController locks concurrent submits, reuses clientRequestId after error, rotates on field change or success, and locks fields on TIMEOUT/NETWORK', () => {
  let seq = 0;
  const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const ctrl = createIdempotentAttemptController('sig-1', nextId);

  const initialId = ctrl.getSnapshot().clientRequestId;
  assert.equal(initialId, '00000000-0000-4000-8000-000000000001');

  // 1) Synchronous double-submit lock
  const snap1 = ctrl.beginSubmit('sig-1');
  assert.ok(snap1);
  assert.equal(snap1.clientRequestId, initialId);
  assert.equal(ctrl.isSubmitting(), true);
  assert.equal(ctrl.beginSubmit('sig-1'), null, 'second click while in flight must be rejected synchronously');

  // 2) Validation/server 400 error keeps the SAME clientRequestId if fields have not changed
  const res400 = ctrl.finishError(new ApiRequestError('خطأ تحقق', 400, { ok: false, code: 'VALIDATION' }));
  assert.equal(res400.unknownOutcome, false);
  assert.equal(ctrl.getSnapshot().clientRequestId, initialId);

  const retryAfter400 = ctrl.beginSubmit('sig-1');
  assert.ok(retryAfter400);
  assert.equal(retryAfter400.clientRequestId, initialId, 'same clientRequestId reused when fields unchanged');

  // 3) Disconnect / TIMEOUT sets unknownOutcome=true, keeps same clientRequestId & createdDocId, and blocks field rotation
  ctrl.recordCreatedDoc('doc-uuid-1', 'SQ000123');
  ctrl.recordConfirmDispatched();
  const resTimeout = ctrl.finishError(new ApiRequestError('انتهت مهلة الطلب', 0, { ok: false, code: 'TIMEOUT' }));
  assert.equal(resTimeout.unknownOutcome, true);
  assert.equal(ctrl.onSignatureChange('sig-mutated'), false, 'fields are locked while outcome is unknown');

  const verifySnap = ctrl.beginSubmit('sig-1');
  assert.ok(verifySnap);
  assert.equal(verifySnap.clientRequestId, initialId);
  assert.equal(verifySnap.createdDocId, 'doc-uuid-1');
  assert.equal(verifySnap.confirmDispatched, true);

  // 4) Success rotates to a fresh clientRequestId and clears unknownOutcome
  ctrl.finishSuccess('');
  const afterSuccess = ctrl.getSnapshot();
  assert.notEqual(afterSuccess.clientRequestId, initialId);
  assert.equal(afterSuccess.unknownOutcome, false);
  assert.equal(afterSuccess.createdDocId, null);
  assert.equal(afterSuccess.confirmDispatched, false);

  // 5) Changing any field rotates to a fresh clientRequestId for a distinct operation
  const beforeEditId = afterSuccess.clientRequestId;
  assert.equal(ctrl.onSignatureChange('sig-2'), true);
  assert.notEqual(ctrl.getSnapshot().clientRequestId, beforeEditId);
});

test('C-060: apiFetch TIMEOUT message omits "ملف أصغر" on regular JSON requests and preserves it only for uploads/imports', async () => {
  await withMockLocalStorage(async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => {
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }) as typeof fetch;

      await assert.rejects(
        () => apiFetch('/api/vouchers', { method: 'POST', body: JSON.stringify({ amount: 100 }) }),
        (err: unknown) => {
          assert.ok(err instanceof ApiRequestError);
          assert.equal(err.body?.code, 'TIMEOUT');
          assert.equal(isUnknownOutcomeError(err), true);
          assert.equal(err.message.includes('ملف أصغر'), false, 'regular API requests must not mention smaller file');
          return true;
        },
      );

      const fd = new FormData();
      fd.append('file', new Blob(['a,b\n1,2']), 'sheet.csv');
      await assert.rejects(
        () => apiFetch('/api/purchase-imports/upload', { method: 'POST', body: fd }),
        (err: unknown) => {
          assert.ok(err instanceof ApiRequestError);
          assert.equal(err.body?.code, 'TIMEOUT');
          assert.equal(err.message.includes('ملف أصغر'), true, 'file upload timeout keeps smaller-file hint');
          return true;
        },
      );

      globalThis.fetch = (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch;

      await assert.rejects(
        () => apiFetch('/api/vouchers', { method: 'POST', body: '{}' }),
        (err: unknown) => {
          assert.ok(err instanceof ApiRequestError);
          assert.equal(err.body?.code, 'NETWORK');
          assert.equal(isUnknownOutcomeError(err), true);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('C-060: confirmVoucherForAttempt reads already-confirmed voucher on retry without sending a second confirm PATCH', async () => {
  await withMockLocalStorage(async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ method: string; url: string }> = [];
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        calls.push({ method, url });
        if (method === 'GET' && url.endsWith('/api/vouchers/v-confirmed-1')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: { id: 'v-confirmed-1', voucher_no: 'SQ000777', status: 'CONFIRMED' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected call: ${method} ${url}`);
      }) as typeof fetch;

      const row = await confirmVoucherForAttempt('v-confirmed-1', {
        confirmAlreadySentInThisAttempt: true,
      });
      assert.equal(row.voucher_no, 'SQ000777');
      assert.equal(row.status, 'CONFIRMED');
      assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0, 'must not send second PATCH /confirm');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('C-060: UnknownOutcomeBanner renders exact Arabic and Turkish message and verify button', async () => {
  const prevLang = i18n.language;
  try {
    await i18n.changeLanguage('ar');
    const arHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <UnknownOutcomeBanner visible onVerify={() => undefined} />
      </I18nextProvider>,
    );
    assert.ok(arHtml.includes('لم يصل رد الخادم، وقد تكون العملية حُفظت'));
    assert.ok(arHtml.includes('تحقق'));

    await i18n.changeLanguage('tr');
    const trHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <UnknownOutcomeBanner visible onVerify={() => undefined} />
      </I18nextProvider>,
    );
    assert.ok(trHtml.includes('Sunucudan yanıt alınamadı; işlem kaydedilmiş olabilir.'));
    assert.ok(trHtml.includes('Kontrol Et'));
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});
