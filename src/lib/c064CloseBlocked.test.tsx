import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useIdempotentAttempt } from '../hooks/useIdempotentAttempt';
import { ApiRequestError } from './api/client';

test('C-064: الإغلاق ممنوع ما دامت النتيجة مجهولة، ومسموح بعد «تحقق» أو رفض واضح', () => {
  let a!: ReturnType<typeof useIdempotentAttempt>;
  const Probe = () => { a = useIdempotentAttempt('sig'); return null; };
  renderToStaticMarkup(<Probe />);
  assert.equal(a.closeBlocked(), false);

  const first = a.beginSubmit('sig')!;
  a.finishError(new ApiRequestError('انقطاع', 0, { ok: false, code: 'NETWORK' }));
  assert.equal(a.closeBlocked(), true, 'تُقرأ الحالة الحية لا آخر رسم');
  // «تحقق» بنفس المعرّف: الخادم يعيد المستند نفسه ولا يسجل ثانياً
  assert.equal(a.beginSubmit('sig')!.clientRequestId, first.clientRequestId);
  a.finishSuccess();
  assert.equal(a.closeBlocked(), false);

  a.beginSubmit('sig');
  a.finishError(new ApiRequestError('الرصيد لا يكفي', 400, { ok: false, code: 'VALIDATION' }));
  assert.equal(a.closeBlocked(), false, 'رفض واضح من الخادم لا يحبس النافذة');
});

test('C-064: كل نافذة تستعمل محاولة بلا تكرار تفحص المنع قبل الإغلاق', () => {
  for (const f of ['src/pages/customers/CustomerStatement.tsx', 'src/pages/suppliers/SupplierStatement.tsx']) {
    const src = readFileSync(f, 'utf8');
    const attempts = [...src.matchAll(/const (\w+) = useIdempotentAttempt\(/g)].map((m) => m[1]!);
    assert.ok(attempts.length, f);
    assert.deepEqual(attempts.filter((x) => !src.includes(`${x}.closeBlocked()`)), [], f);
  }
  const all = ['ar', 'tr'].map((l) => JSON.parse(readFileSync(`src/locales/${l}/common.json`, 'utf8')).unknownOutcome.closeBlocked);
  assert.ok(all.every(Boolean));
});
