import assert from 'node:assert/strict';
import { balanceAfterVoucher, settlementError } from './settlement';

assert.equal(balanceAfterVoucher('customer', 'RECEIPT', 1004, 164), 840);
assert.equal(balanceAfterVoucher('customer', 'PAYMENT', 100, 25.5), 125.5);
assert.equal(balanceAfterVoucher('supplier', 'PAYMENT', 580, 50), 530);
assert.equal(balanceAfterVoucher('supplier', 'RECEIPT', 0.1, 0.2), 0.3);
assert.equal(settlementError(null, 999), false);
assert.equal(settlementError({ remaining: 164 }, 164), false);
assert.equal(settlementError({ remaining: 164 }, 164.01), true);
