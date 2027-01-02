import type { PoolClient } from 'pg';
import { generateDocumentNo } from '../utils/documentNumbers.js';
import { resolveCashboxOutAmount } from './cashboxCrossCurrencyService.js';
import { effectiveConvertToUsd, nativeLedgerCurrency } from './nativeLedgerPolicy.js';

/** C-070: خزينة الشيكات تحمل أوراقاً لا نقداً، فلا يُصرف منها راتب ولا سلفة ولا مسير. */
export function assertPayrollCashbox(accountKind: string | null | undefined): void {
  if (accountKind === 'CHECKS') {
    throw Object.assign(new Error('لا يُصرف راتب أو سلفة من خزينة الشيكات. اختر صندوقاً نقدياً أو حساباً بنكياً'), { code: 'VALIDATION' });
  }
}

/**
 * Deduct net payroll from a cashbox (operational movement); must run in same transaction as GL payroll payment.
 * يدعم الصرف من صندوق بعملة مختلفة عن عملة المسير عبر سعر الصرف (في غير فرع مصر).
 */
export async function applyPayrollCashOut(
  client: PoolClient,
  input: {
    companyId: string;
    payrollRunId: string;
    payrollNo: string;
    amount: number;
    currencyCode: string;
    cashboxId: string;
    userId: string | null;
    exchangeRateToUsd?: number;
    forceUsdConversion?: boolean;
  },
): Promise<void> {
  const movementNo = generateDocumentNo('MOV');
  const box = await client.query<{ current_balance: string; currency_code: string; account_kind: string }>(
    `SELECT current_balance, currency_code, account_kind FROM cashboxes WHERE id=$1 AND company_id=$2 AND is_active=true FOR UPDATE`,
    [input.cashboxId, input.companyId],
  );
  if (!box.rows.length) {
    throw Object.assign(new Error('الصندوق غير موجود أو غير نشط'), { code: 'NOT_FOUND' });
  }
  assertPayrollCashbox(box.rows[0].account_kind);

  const payCur = String(input.currencyCode || 'USD').trim().toUpperCase();
  const boxCur = String(box.rows[0].currency_code || 'USD').trim().toUpperCase();
  if ((await nativeLedgerCurrency(client, input.companyId)) && payCur !== boxCur) {
    throw Object.assign(
      new Error(`لا يمكن صرف راتب بعملة ${payCur} من صندوق بعملة ${boxCur} في هذا الفرع؛ يجب تطابق العملتين`),
      { code: 'VALIDATION' },
    );
  }

  const nativeUnconverted =
    !input.forceUsdConversion &&
    payCur === boxCur &&
    payCur !== 'USD' &&
    (await effectiveConvertToUsd(client, input.companyId, payCur, undefined)) === false;

  const resolved = nativeUnconverted
    ? {
        cashboxAmount: Math.round((Number(input.amount) || 0) * 100) / 100,
        cashboxCurrency: boxCur,
        cashboxExchangeRateToUsd: 1,
        amountUsd: 0,
        paymentExchangeRateToUsd: 1,
      }
    : await resolveCashboxOutAmount(client, input.companyId, {
        paymentAmount: input.amount,
        paymentCurrency: input.currencyCode,
        cashboxCurrency: box.rows[0].currency_code,
        paymentExchangeRateToUsd: input.exchangeRateToUsd,
      });

  const prev = Number(box.rows[0].current_balance);
  const amt = resolved.cashboxAmount;
  if (amt <= 0) {
    throw Object.assign(new Error('مبلغ الصرف غير صالح'), { code: 'VALIDATION' });
  }
  if (prev + 1e-9 < amt) {
    throw Object.assign(new Error('رصيد الصندوق غير كافٍ لصرف صافي الرواتب'), { code: 'VALIDATION' });
  }
  const next = Math.round((prev - amt) * 100) / 100;

  const crossNote =
    resolved.cashboxCurrency !== payCur
      ? ` (خصم ${amt} ${resolved.cashboxCurrency} مقابل ${input.amount} ${input.currencyCode})`
      : '';

  await client.query(
    `INSERT INTO cashbox_movements (
       company_id, cashbox_id, movement_no, movement_type, direction, amount,
       currency_code, exchange_rate_to_usd, amount_usd, balance_after, source_type, source_id, source_no, description, created_by_user_id
     ) VALUES ($1,$2,$3,'PAYMENT','OUT',$4,$5,$6,$7,$8,'PAYROLL_RUN',$9,$10,$11,$12)`,
    [
      input.companyId,
      input.cashboxId,
      movementNo,
      amt,
      resolved.cashboxCurrency,
      resolved.cashboxExchangeRateToUsd,
      resolved.amountUsd,
      next,
      input.payrollRunId,
      input.payrollNo,
      `صرف رواتب ${input.payrollNo} — صافي المسير${crossNote}`,
      input.userId,
    ],
  );

  await client.query(
    `UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [input.cashboxId, input.companyId, next],
  );
}

/**
 * Refund payroll cash out when a PAID payroll run is reversed (must run in same transaction as GL reversal).
 */
export async function reversePayrollCashOut(
  client: PoolClient,
  input: {
    companyId: string;
    payrollRunId: string;
    payrollNo: string;
    cashboxId: string;
    amount: number;
    currencyCode: string;
    userId: string | null;
    exchangeRateToUsd?: number;
    reason?: string | null;
  },
): Promise<void> {
  const box = await client.query<{ current_balance: string; currency_code: string }>(
    `SELECT current_balance, currency_code FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [input.cashboxId, input.companyId],
  );
  if (!box.rows.length) {
    throw Object.assign(new Error('الصندوق غير موجود'), { code: 'NOT_FOUND' });
  }
  const payCur = String(input.currencyCode || 'USD').trim().toUpperCase();
  const boxCur = String(box.rows[0].currency_code || 'USD').trim().toUpperCase();

  const outMovs = await client.query<{
    amount: string;
    currency_code: string;
    exchange_rate_to_usd: string;
    amount_usd: string;
  }>(
    `SELECT amount::text, currency_code, exchange_rate_to_usd::text, amount_usd::text
       FROM cashbox_movements
      WHERE company_id=$1 AND cashbox_id=$2 AND source_type='PAYROLL_RUN' AND source_id=$3 AND direction='OUT'
      ORDER BY created_at ASC, id ASC`,
    [input.companyId, input.cashboxId, input.payrollRunId],
  );

  let resolved: {
    cashboxAmount: number;
    cashboxCurrency: string;
    cashboxExchangeRateToUsd: number;
    amountUsd: number;
  };

  if (outMovs.rows.length > 0) {
    const inCountRes = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM cashbox_movements
        WHERE company_id=$1 AND cashbox_id=$2 AND source_type='PAYROLL_RUN' AND source_id=$3 AND direction='IN'`,
      [input.companyId, input.cashboxId, input.payrollRunId],
    );
    const alreadyReversed = inCountRes.rows[0]?.n ?? 0;
    if (alreadyReversed >= outMovs.rows.length) return;
    const orig = outMovs.rows[alreadyReversed];
    resolved = {
      cashboxAmount: Math.round((Number(orig.amount) || 0) * 100) / 100,
      cashboxCurrency: String(orig.currency_code || boxCur).trim().toUpperCase(),
      cashboxExchangeRateToUsd: Number(orig.exchange_rate_to_usd) || 1,
      amountUsd: Math.round((Number(orig.amount_usd) || 0) * 100) / 100,
    };
  } else {
    const useNativeZeroUsd =
      payCur === boxCur &&
      payCur !== 'USD' &&
      (await effectiveConvertToUsd(client, input.companyId, payCur, undefined)) === false;
    resolved = useNativeZeroUsd
      ? {
          cashboxAmount: Math.round((Number(input.amount) || 0) * 100) / 100,
          cashboxCurrency: boxCur,
          cashboxExchangeRateToUsd: 1,
          amountUsd: 0,
        }
      : await resolveCashboxOutAmount(client, input.companyId, {
          paymentAmount: input.amount,
          paymentCurrency: input.currencyCode,
          cashboxCurrency: box.rows[0].currency_code,
          paymentExchangeRateToUsd: input.exchangeRateToUsd,
        });
  }

  const prev = Number(box.rows[0].current_balance);
  const amt = resolved.cashboxAmount;
  if (amt <= 0) return;
  const next = Math.round((prev + amt) * 100) / 100;
  const movementNo = generateDocumentNo('MOV');
  const reasonNote = input.reason ? ` — ${input.reason}` : '';
  await client.query(
    `INSERT INTO cashbox_movements (
       company_id, cashbox_id, movement_no, movement_type, direction, amount,
       currency_code, exchange_rate_to_usd, amount_usd, balance_after, source_type, source_id, source_no, description, created_by_user_id
     ) VALUES ($1,$2,$3,'RECEIPT','IN',$4,$5,$6,$7,$8,'PAYROLL_RUN',$9,$10,$11,$12)`,
    [
      input.companyId,
      input.cashboxId,
      movementNo,
      amt,
      resolved.cashboxCurrency,
      resolved.cashboxExchangeRateToUsd,
      resolved.amountUsd,
      next,
      input.payrollRunId,
      input.payrollNo,
      `عكس صرف رواتب ${input.payrollNo}${reasonNote}`,
      input.userId,
    ],
  );
  await client.query(
    `UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [input.cashboxId, input.companyId, next],
  );
}
