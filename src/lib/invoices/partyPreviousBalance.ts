import type { PartyStatementByCurrencyEntry } from '../api/partyStatementsApi';
import { balanceSideLabel } from '../statements/balanceSide';

export interface PartyCurrencyBalanceItem {
  currency: string;
  balance: number;
  formattedAmount: string;
  statusText: string;
  tone: 'positive' | 'negative' | 'zero';
}

export interface PartyPreviousBalanceView {
  primary: PartyCurrencyBalanceItem;
  otherNonZero: PartyCurrencyBalanceItem[];
}

export function extractBalancesByCurrency(
  entries: ReadonlyArray<Pick<PartyStatementByCurrencyEntry, 'currency' | 'totals'>>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const entry of entries) {
    const code = String(entry.currency || '').trim().toUpperCase();
    if (!code) continue;
    const raw = Number(entry.totals?.closingBalance ?? 0);
    out[code] = Number.isFinite(raw) ? raw : 0;
  }
  return out;
}

export function formatBalanceAmountWithCurrency(amount: number, currency: string): string {
  const abs = Math.abs(Number.isFinite(amount) ? amount : 0);
  const formatted = abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const code = String(currency || 'USD').trim().toUpperCase() || 'USD';
  return `${formatted} ${code}`;
}

export function partyBalanceToneColorClass(tone: 'positive' | 'negative' | 'zero'): string {
  if (tone === 'positive') return 'text-rose-500';
  if (tone === 'negative') return 'text-emerald-500';
  return 'text-slate-500';
}

export function buildPartyPreviousBalanceView(params: {
  side: 'customer' | 'supplier';
  invoiceCurrency: string;
  balancesByCurrency: Record<string, number> | null;
  zeroBalanceLabel: string;
}): PartyPreviousBalanceView | null {
  const { side, invoiceCurrency, balancesByCurrency, zeroBalanceLabel } = params;
  if (!balancesByCurrency) return null;
  const invCode = String(invoiceCurrency || 'USD').trim().toUpperCase() || 'USD';

  const makeItem = (code: string, rawVal: number): PartyCurrencyBalanceItem => {
    const val = Math.abs(rawVal) < 0.005 ? 0 : rawVal;
    const tone: 'positive' | 'negative' | 'zero' =
      val > 0 ? 'positive' : val < 0 ? 'negative' : 'zero';
    const statusText = tone === 'zero' ? zeroBalanceLabel : balanceSideLabel(side, val);
    return {
      currency: code,
      balance: val,
      formattedAmount: formatBalanceAmountWithCurrency(val, code),
      statusText,
      tone,
    };
  };

  const primary = makeItem(invCode, balancesByCurrency[invCode] ?? 0);
  const otherNonZero = Object.keys(balancesByCurrency)
    .filter((code) => code !== invCode && Math.abs(balancesByCurrency[code] ?? 0) >= 0.005)
    .sort()
    .map((code) => makeItem(code, balancesByCurrency[code]));

  return { primary, otherNonZero };
}
