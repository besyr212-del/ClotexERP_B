import { getPool } from '../db/pool.js';
import { todayYmd } from '../utils/businessDate.js';

/**
 * الميزانية العمومية — من قيود دفتر اليومية المرحَّلة (POSTED) حتى تاريخ معيّن.
 *
 * المعالجة المحاسبية:
 *  • كل عملة تُعرض في قسم مستقل بدون أي تحويل بين العملات (سطور القيود محفوظة بعملتها، وكل قيد متوازن لكل عملة،
 *    فتتوازن الميزانية لكل عملة على حدة). لا تُجرى إعادة تقييم لفروقات الصرف.
 *  • التصنيف حسب طبيعة الرصيد لا حسب نوع الحساب فقط: حساب أصل برصيد دائن يُعرض ضمن الالتزامات،
 *    وحساب التزام برصيد مدين يُعرض ضمن الأصول.
 *  • حسابات الشركاء/الإدارة/الممولين تُفكَّك لكل شخص: الرصيد الدائن له يبقى في مكانه (حقوق ملكية للشريك،
 *    التزام للإدارة والتمويلات)، والرصيد المدين عليه يظهر أصلاً «مستحق من …» ولا يُسقَط بالتقاص مع غيره.
 *  • الإيرادات والمصروفات غير المقفلة تُجمَّع في بند «نتيجة الفترة (أرباح/خسائر)» ضمن حقوق الملكية.
 */
export interface BalanceSheetLine { code: string; name: string; amount: number; note?: string }
export interface BalanceSheetSection { lines: BalanceSheetLine[]; total: number }
export interface BalanceSheetCurrency {
  currency: string;
  assets: BalanceSheetSection;
  liabilities: BalanceSheetSection;
  equity: BalanceSheetSection;
  /** الأصول − (الالتزامات + حقوق الملكية): يجب أن يكون صفراً */
  difference: number;
  balanced: boolean;
}
export interface BalanceSheet { asOf: string; currencies: BalanceSheetCurrency[] }

const r2 = (n: number) => Math.round(n * 100) / 100;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function getBalanceSheet(companyId: string, f: { asOf?: string; currency?: string } = {}): Promise<BalanceSheet> {
  const asOf = f.asOf && DATE_RE.test(f.asOf) ? f.asOf : todayYmd();
  const ccyFilter = f.currency?.trim().toUpperCase() || null;
  const res = await getPool().query<{
    code: string; name: string; account_type: string; system_key: string | null; ccy: string; party_id: string | null; party_type: string | null; party_name: string | null; net: string;
  }>(
    `SELECT a.code, a.name, a.account_type, a.system_key,
            COALESCE(NULLIF(jl.currency_code,''),'USD') AS ccy,
            CASE WHEN jl.party_type IN ('PARTNER','CUSTOMER','SUPPLIER') THEN jl.party_id END AS party_id,
            CASE WHEN jl.party_type IN ('PARTNER','CUSTOMER','SUPPLIER') THEN jl.party_type END AS party_type,
            COALESCE(pa.name, c.name, s.name) AS party_name,
            SUM(jl.debit - jl.credit)::text AS net
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id AND je.status='POSTED' AND je.entry_date <= $2::date
       JOIN gl_accounts a ON a.id = jl.gl_account_id AND a.company_id = jl.company_id
       LEFT JOIN partner_accounts pa ON pa.id = jl.party_id AND jl.party_type='PARTNER' AND pa.company_id = jl.company_id
       LEFT JOIN customers c ON c.id = jl.party_id AND jl.party_type='CUSTOMER' AND c.company_id = jl.company_id
       LEFT JOIN suppliers s ON s.id = jl.party_id AND jl.party_type='SUPPLIER' AND s.company_id = jl.company_id
      WHERE jl.company_id = $1 AND ($3::text IS NULL OR COALESCE(NULLIF(jl.currency_code,''),'USD') = $3)
      GROUP BY a.code, a.name, a.account_type, a.system_key, COALESCE(NULLIF(jl.currency_code,''),'USD'),
               CASE WHEN jl.party_type IN ('PARTNER','CUSTOMER','SUPPLIER') THEN jl.party_id END,
               CASE WHEN jl.party_type IN ('PARTNER','CUSTOMER','SUPPLIER') THEN jl.party_type END,
               COALESCE(pa.name, c.name, s.name)
      ORDER BY a.code`,
    [companyId, asOf, ccyFilter],
  );

  const byCcy = new Map<string, BalanceSheetCurrency>();
  const resultByCcy = new Map<string, number>(); // دائن − مدين لحسابات الإيراد/المصروف
  const get = (ccy: string) => {
    let c = byCcy.get(ccy);
    if (!c) {
      c = { currency: ccy, assets: { lines: [], total: 0 }, liabilities: { lines: [], total: 0 }, equity: { lines: [], total: 0 }, difference: 0, balanced: true };
      byCcy.set(ccy, c);
    }
    return c;
  };
  const add = (sec: BalanceSheetSection, l: BalanceSheetLine) => { sec.lines.push({ ...l, amount: r2(l.amount) }); sec.total = r2(sec.total + l.amount); };

  // N-0252 (QA14-09): تجميع الأرصدة المدينة والدائنة منفصلة لحسابَي 1120 (العملاء) و2100 (الموردين)
  const arDebit = new Map<string, number>();
  const arCredit = new Map<string, number>();
  const apCredit = new Map<string, number>();
  const apDebit = new Map<string, number>();

  for (const row of res.rows) {
    const net = Number(row.net);
    if (Math.abs(net) < 0.005) continue;
    const c = get(row.ccy);
    const t = row.account_type;
    if (t === 'REVENUE' || t === 'EXPENSE') { resultByCcy.set(row.ccy, (resultByCcy.get(row.ccy) ?? 0) - net); continue; }
    if (row.system_key === 'GL_AR' || row.code === '1120') {
      if (net > 0) arDebit.set(row.ccy, (arDebit.get(row.ccy) ?? 0) + net);
      else arCredit.set(row.ccy, (arCredit.get(row.ccy) ?? 0) + (-net));
      continue;
    }
    if (row.system_key === 'GL_AP' || row.code === '2100') {
      if (net < 0) apCredit.set(row.ccy, (apCredit.get(row.ccy) ?? 0) + (-net));
      else apDebit.set(row.ccy, (apDebit.get(row.ccy) ?? 0) + net);
      continue;
    }
    const who = row.party_type === 'PARTNER' && row.party_id ? ` — ${row.party_name ?? ''}` : '';
    const label = `${row.name}${who}`;
    if (net > 0) {
      if (t === 'ASSET') add(c.assets, { code: row.code, name: label, amount: net });
      else if (t === 'LIABILITY') add(c.assets, { code: row.code, name: `${label} (رصيد مدين)`, amount: net, note: 'التزام برصيد مدين' });
      else if (row.party_id) add(c.assets, { code: row.code, name: `مستحق من ${row.party_name ?? 'شريك'} (جاري مدين)`, amount: net, note: 'جاري شريك مدين' });
      else add(c.equity, { code: row.code, name: label, amount: -net });
    } else {
      const amt = -net;
      if (t === 'LIABILITY') add(c.liabilities, { code: row.code, name: label, amount: amt });
      else if (t === 'EQUITY') add(c.equity, { code: row.code, name: label, amount: amt });
      else add(c.liabilities, { code: row.code, name: `${label} (رصيد دائن)`, amount: amt, note: 'أصل برصيد دائن' });
    }
  }
  for (const [ccy, amt] of arDebit) add(get(ccy).assets, { code: '1120', name: 'الذمم المدينة (عملاء مدينون)', amount: amt });
  for (const [ccy, amt] of arCredit) add(get(ccy).liabilities, { code: '1120', name: 'دفعات مقدّمة / أرصدة دائنة للعملاء', amount: amt });
  for (const [ccy, amt] of apCredit) add(get(ccy).liabilities, { code: '2100', name: 'الذمم الدائنة (موردون دائنون)', amount: amt });
  for (const [ccy, amt] of apDebit) add(get(ccy).assets, { code: '2100', name: 'سلف وأرصدة مدينة على الموردين', amount: amt });
  for (const [ccy, resv] of resultByCcy) {
    if (Math.abs(resv) < 0.005) continue;
    add(get(ccy).equity, { code: '', name: resv >= 0 ? 'نتيجة الفترة: أرباح (غير مقفلة)' : 'نتيجة الفترة: خسائر (غير مقفلة)', amount: resv });
  }
  const currencies = [...byCcy.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  for (const c of currencies) {
    c.difference = r2(c.assets.total - c.liabilities.total - c.equity.total);
    c.balanced = Math.abs(c.difference) < 0.01;
  }
  return { asOf, currencies };
}
