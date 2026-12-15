import assert from 'node:assert/strict';
import { cellValue } from './excelExport';

// أرقام قابلة للجمع
assert.equal(cellValue('1,234.50'), 1234.5);
assert.equal(cellValue(' 42 '), 42);
assert.equal(cellValue('-7.25'), -7.25);
assert.equal(cellValue('١٢٣'), 123);
// أصفار بادئة وأرقام طويلة (باركود) تبقى نصاً
assert.equal(cellValue('0012345'), '0012345');
assert.equal(cellValue('6281234567890'), '6281234567890');
// نصوص
assert.equal(cellValue('S-26/2300'), 'S-26/2300');
assert.equal(cellValue('2026-12-14'), '2026-12-14');
assert.equal(cellValue(' '), '');
console.log('excelExport tests passed');
