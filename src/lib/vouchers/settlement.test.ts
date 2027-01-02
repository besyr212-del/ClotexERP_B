import assert from 'node:assert/strict';
import { balanceAfterVoucher, glBalanceAfter, settlementError } from './settlement';

assert.equal(balanceAfterVoucher('customer', 'RECEIPT', 1004, 164), 840);
assert.equal(balanceAfterVoucher('customer', 'PAYMENT', 100, 25.5), 125.5);
assert.equal(balanceAfterVoucher('supplier', 'PAYMENT', 580, 50), 530);
assert.equal(balanceAfterVoucher('supplier', 'RECEIPT', 0.1, 0.2), 0.3);
assert.deepEqual([glBalanceAfter('EXPENSE', 'PAYMENT', 100, 50), glBalanceAfter('EXPENSE', 'RECEIPT', 100, 50), glBalanceAfter('LIABILITY', 'PAYMENT', 100, 50), glBalanceAfter('REVENUE', 'RECEIPT', 100, 50)], [150, 50, 50, 150]);
assert.equal(settlementError(null, 999), false);
assert.equal(settlementError({ remaining: 164 }, 164), false);
assert.equal(settlementError({ remaining: 164 }, 164.01), true);
