import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/** قائمة تُجلب صفحةً صفحة بترتيب غير فريد تكرّر صفوفاً وتُسقط أخرى: كل ترتيب مع OFFSET ينتهي بمفتاح فريد. */
const PAGED = {
  './fabricColorRoutes.ts': /ORDER BY name_ar ASC, id LIMIT/,
  './fabricItemRoutes.ts': /ORDER BY fi\.name ASC, fi\.id LIMIT/,
  './fabricVariantRoutes.ts': /ORDER BY fv\.variant_code ASC, fv\.id LIMIT/,
  './supplierRoutes.ts': /ORDER BY name ASC, id LIMIT/,
  './yarnLotRoutes.ts': /ORDER BY yl\.created_at DESC, yl\.id LIMIT/,
  '../services/reportService.ts': /fr\.created_at DESC, fr\.id\n\s+LIMIT[\s\S]*im\.created_at DESC, im\.id\n\s+LIMIT/,
  '../services/reportServiceMore.ts': /fr\.created_at DESC, fr\.id\n\s+LIMIT[\s\S]*v\.voucher_date DESC, v\.id LIMIT/,
};

test('paged lists end their ORDER BY with a unique key', () => {
  for (const [file, order] of Object.entries(PAGED)) assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), order, file);
});
