import assert from 'node:assert/strict';
import { createScanDeduper } from './scanDedupe';

let t = 1000;
const ok = createScanDeduper(3000, () => t);
assert.equal(ok('0001402'), true, 'first read accepted');
t += 500; assert.equal(ok('0001402'), false, 'same barcode within window ignored');
t += 2000; assert.equal(ok('0001402'), false, 'continuous holding the same sticker keeps being ignored');
assert.equal(ok('0001403'), true, 'different barcode accepted');
t += 3500; assert.equal(ok('0001402'), true, 'accepted again after the window passes with no reads');
assert.equal(ok('0001402'.trim()), false);
assert.equal(createScanDeduper(1000, () => t)('007'), true);
console.log('barcodeScanner tests passed');
