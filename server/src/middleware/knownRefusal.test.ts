import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { globalErrorHandler } from './errorHandler.js';

const pgError = (code: string, message: string, detail?: string) => Object.assign(new Error(message), { code, detail, severity: 'ERROR' });

test('سبب الرفض المفهوم يصل 409 برسالته، والخطأ غير المعروف يبقى 500 دون كشف نصه', async () => {
  const app = Fastify();
  app.setErrorHandler(globalErrorHandler);
  let error: Error;
  app.get('/x', async () => { throw error; });
  const hit = async (e: Error) => { error = e; const r = await app.inject('/x'); return { status: r.statusCode, ...r.json() } as Record<string, unknown>; };

  const tree = await hit(Object.assign(pgError('P0001', 'تعارض تصنيف: س', '{"kind":"TREE","colorName":"أحمر","colorCode":"9"}'), { failedLine: { line: 3, barcode: 'B3' } }));
  assert.deepEqual([tree.status, tree.code, tree.conflict], [409, 'CLASSIFICATION_CONFLICT', { line: 3, barcode: 'B3', kind: 'TREE', colorName: 'أحمر', colorCode: '9' }]);
  assert.equal((await hit(pgError('P0001', 'تعارض تصنيف: بلا كود'))).conflict, null);
  assert.equal((await hit(pgError('55P03', 'lock'))).code, 'CONCURRENT_CONFLICT');
  assert.equal((await hit(Object.assign(new Error('نوع'), { code: 'STAGE_MISMATCH' }))).status, 409);

  const rule = await hit(pgError('23514', 'يجب اعتماد تكلفة أمر الإنتاج قبل حجز أو بيع الرولات'));
  assert.deepEqual([rule.status, rule.code, rule.message], [409, 'BUSINESS_RULE', 'يجب اعتماد تكلفة أمر الإنتاج قبل حجز أو بيع الرولات']);
  for (const e of [pgError('23514', 'new row violates check constraint "secret_check"'), pgError('P0001', 'Mapping history is immutable'), new Error('حقل داخلي')]) {
    const r = await hit(e);
    assert.equal(r.status, 500);
    assert.doesNotMatch(String(r.message), /secret_check|immutable|داخلي/);
  }
  await app.close();
});
