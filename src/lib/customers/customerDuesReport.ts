/**
 * كشف ذمم العملاء — بناء الأسطر من كشف حساب كل عميل.
 *
 * - كل عميل يُنتج سطراً لكل عملة تحرّك بها، بقيمها الأصلية (debitOriginal/creditOriginal) بلا تحويل للدولار،
 *   فتتطابق العملة المعروضة مع المبلغ المعروض (كان يؤخذ rows[0].currency مع مجاميع موحَّدة بالدولار).
 * - الرصيد = مدين − دائن؛ موجب = مدين (على العميل)، سالب = دائن (للعميل).
 * - عميل بلا حركات: سطر واحد بعملة «—» وأصفار (لا يسقط من التقرير).
 */

export interface DuesStatementRow {
  date: string;
  type: string;
  debit: number;
  credit: number;
  debitOriginal?: number;
  creditOriginal?: number;
  currency: string;
  description?: string;
  /** من الخادم: دفعة ارتجع شيكها كاملاً. */
  isReturnedCheckReceipt?: boolean;
}

export interface DuesRow {
  code: string;
  name: string;
  currency: string;
  debit: number;
  credit: number;
  /** مدين − دائن (موجب = مدين، سالب = دائن) */
  balance: number;
  lastPaymentDate: string | null;
  lastPaymentAmount: number;
  notes?: string | null;
  /** تعذّر جلب كشف هذا العميل — يظهر بملاحظة واضحة بدل أصفار مضلِّلة */
  failed?: boolean;
}

/** أنواع الحركات التي تُعدّ دفعة من العميل */
export const DUES_PAYMENT_TYPES = ['RECEIPT_VOUCHER', 'CHECK_COLLECTION'] as const;

/**
 * سند قبض مستورد من كشف حساب قديم: قيد مالي دائن وصفه «<نوع السند> <رقم> — مستورد من <ملف>» ونوع السند قبض/تحصيل/سداد
 * (نفس شرط الخادم IMPORTED_RECEIPT_COND بلوحة الأرصدة).
 */
export function isImportedReceiptRow(r: Pick<DuesStatementRow, 'type' | 'description'>): boolean {
  if (r.type !== 'CUSTOMER_JOURNAL') return false;
  const d = String(r.description ?? '');
  const i = d.indexOf(' — مستورد من ');
  return i > 0 && /(قبض|تحصيل|دفعة|سداد)/.test(d.slice(0, i));
}

export const DUES_NO_CURRENCY = '—';

const EPS = 0.005;

export function buildCustomerDuesRows(
  customer: { code: string; name: string; notes?: string | null },
  statementRows: DuesStatementRow[],
): DuesRow[] {
  const byCurrency = new Map<string, DuesRow>();
  for (const r of statementRows) {
    const currency = String(r.currency || '').trim().toUpperCase() || DUES_NO_CURRENCY;
    let acc = byCurrency.get(currency);
    if (!acc) {
      acc = {
        code: customer.code,
        name: customer.name,
        currency,
        debit: 0,
        credit: 0,
        balance: 0,
        lastPaymentDate: null,
        lastPaymentAmount: 0,
        notes: customer.notes,
      };
      byCurrency.set(currency, acc);
    }
    const debit = Number(r.debitOriginal ?? r.debit ?? 0);
    const credit = Number(r.creditOriginal ?? r.credit ?? 0);
    acc.debit += debit;
    acc.credit += credit;
    if (credit > 0 && !r.isReturnedCheckReceipt && ((DUES_PAYMENT_TYPES as readonly string[]).includes(r.type) || isImportedReceiptRow(r))) {
      if (!acc.lastPaymentDate || r.date >= acc.lastPaymentDate) {
        acc.lastPaymentDate = r.date;
        acc.lastPaymentAmount = credit;
      }
    }
  }
  if (byCurrency.size === 0) {
    return [{
      code: customer.code, name: customer.name, currency: DUES_NO_CURRENCY,
      debit: 0, credit: 0, balance: 0, lastPaymentDate: null, lastPaymentAmount: 0, notes: customer.notes,
    }];
  }
  return [...byCurrency.values()]
    .map((row) => ({ ...row, balance: row.debit - row.credit }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

export function failedDuesRow(customer: { code: string; name: string; notes?: string | null }): DuesRow {
  return {
    code: customer.code, name: customer.name, currency: DUES_NO_CURRENCY,
    debit: 0, credit: 0, balance: 0, lastPaymentDate: null, lastPaymentAmount: 0,
    notes: customer.notes, failed: true,
  };
}

export function isNonZeroDuesRow(row: DuesRow): boolean {
  return row.failed === true || Math.abs(row.balance) >= EPS;
}

export interface DuesCurrencySummary {
  currency: string;
  /** عدد العملاء الذين لديهم سطر بهذه العملة */
  customerCount: number;
  /** مجموع الأرصدة المدينة (على العملاء) */
  debitBalances: number;
  /** مجموع الأرصدة الدائنة (للعملاء) — قيمة موجبة */
  creditBalances: number;
  /** الصافي = المدينة − الدائنة (موجب = مدين) */
  net: number;
}

export function summarizeDuesByCurrency(rows: DuesRow[]): DuesCurrencySummary[] {
  const map = new Map<string, DuesCurrencySummary & { _ids: Set<string> }>();
  for (const row of rows) {
    if (row.failed) continue;
    let s = map.get(row.currency);
    if (!s) {
      s = { currency: row.currency, customerCount: 0, debitBalances: 0, creditBalances: 0, net: 0, _ids: new Set() };
      map.set(row.currency, s);
    }
    s._ids.add(`${row.code}\u0000${row.name}`);
    if (row.balance > EPS) s.debitBalances += row.balance;
    else if (row.balance < -EPS) s.creditBalances += -row.balance;
  }
  return [...map.values()]
    .map(({ _ids, ...s }) => ({ ...s, customerCount: _ids.size, net: s.debitBalances - s.creditBalances }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

export function distinctCustomerCount(rows: DuesRow[]): number {
  return new Set(rows.map((r) => `${r.code}\u0000${r.name}`)).size;
}
