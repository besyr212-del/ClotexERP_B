/**
 * حسابات الربحية لدراسة التكلفة والتسعير (دالة نقية بلا قاعدة بيانات).
 *  - Markup: سعر البيع = التكلفة × (1 + نسبة الربح ÷ 100)
 *  - Margin: سعر البيع = التكلفة ÷ (1 − نسبة الهامش ÷ 100)
 *  - Manual: سعر مُدخل يدوياً، ويُحسب الربح والنسبتان.
 * عند اختلاف عملتي التكلفة والبيع يلزم سعر صرف محفوظ (وحدات عملة البيع لكل وحدة من عملة التكلفة).
 */
export type PricingMethod = 'MARKUP' | 'MARGIN' | 'MANUAL';

export interface PricingInput {
  costAmount: number | null | undefined;
  costCurrency: string | null | undefined;
  sellCurrency: string | null | undefined;
  fxRate?: number | null;
  method: PricingMethod;
  markupPct?: number | null;
  marginPct?: number | null;
  sellPrice?: number | null;
}
export interface PricingResult {
  costInSellCurrency: number;
  sellPrice: number;
  profitAmount: number;
  /** الربح على التكلفة % (Markup الفعلي) — null إن كانت التكلفة صفراً */
  effectiveMarkupPct: number | null;
  /** هامش الربح من سعر البيع % (Margin الفعلي) — null إن كان السعر صفراً */
  effectiveMarginPct: number | null;
  belowCost: boolean;
  warnings: string[];
}

const fail = (message: string): never => { throw Object.assign(new Error(message), { code: 'VALIDATION' }); };
const r4 = (n: number) => Math.round(n * 10000) / 10000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));

export function computePricing(i: PricingInput): PricingResult {
  const cost = num(i.costAmount);
  // التكلفة المفقودة ليست صفراً: لا يُحسب سعر لتكلفة غير مدخلة
  if (cost === null || !Number.isFinite(cost)) return fail('أدخل التكلفة أولاً (التكلفة المفقودة لا تُعتبر صفراً)');
  if (cost < 0) return fail('التكلفة لا يمكن أن تكون سالبة');
  if (!i.costCurrency?.trim()) return fail('حدد عملة التكلفة');
  if (!i.sellCurrency?.trim()) return fail('حدد عملة البيع');
  let fx = 1;
  if (i.costCurrency.trim().toUpperCase() !== i.sellCurrency.trim().toUpperCase()) {
    const f = num(i.fxRate);
    if (f === null || !Number.isFinite(f) || f <= 0) return fail('عملة التكلفة تختلف عن عملة البيع: أدخل سعر صرف صالحاً ومحفوظاً ضمن الدراسة');
    fx = f;
  }
  const costIn = r4(cost * fx);
  const warnings: string[] = [];
  let sell: number;
  if (i.method === 'MARKUP') {
    const m = num(i.markupPct);
    if (m === null || !Number.isFinite(m)) return fail('أدخل نسبة الربح على التكلفة');
    if (m <= -100) return fail('نسبة الربح على التكلفة يجب أن تكون أكبر من -100%');
    sell = r4(costIn * (1 + m / 100));
  } else if (i.method === 'MARGIN') {
    const m = num(i.marginPct);
    if (m === null || !Number.isFinite(m)) return fail('أدخل نسبة هامش الربح من سعر البيع');
    if (m >= 100) return fail('هامش الربح من سعر البيع يجب أن يكون أقل من 100% (القسمة على صفر)');
    if (m <= -1000) return fail('هامش الربح غير منطقي');
    sell = r4(costIn / (1 - m / 100));
  } else if (i.method === 'MANUAL') {
    const p = num(i.sellPrice);
    if (p === null || !Number.isFinite(p)) return fail('أدخل سعر البيع');
    if (p < 0) return fail('سعر البيع لا يمكن أن يكون سالباً');
    sell = r4(p);
  } else return fail('طريقة تسعير غير صالحة');
  const profit = r4(sell - costIn);
  const belowCost = sell < costIn;
  if (belowCost) warnings.push('سعر البيع أقل من التكلفة');
  return {
    costInSellCurrency: costIn, sellPrice: sell, profitAmount: profit,
    effectiveMarkupPct: costIn > 0 ? r2((profit / costIn) * 100) : null,
    effectiveMarginPct: sell > 0 ? r2((profit / sell) * 100) : null,
    belowCost, warnings,
  };
}
