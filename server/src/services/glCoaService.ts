import type { PoolClient } from 'pg';

/** Stable keys for system-posted accounts (per company). */
export const GL_KEYS = {
  /** CHEQUE_POLICY_V2: دفعات مقدّمة من العملاء (خصوم) — تُفصل تلقائياً عن ذمم العملاء عند الرصيد الدائن. */
  CUSTOMER_ADVANCES: 'GL_CUSTOMER_ADVANCES',
  /** CHEQUE_POLICY_V2: شيكات مظهّرة للموردين (مقابل مدين 1104 «بحوزتنا» حتى التحصيل لدى المورد — صافيهما الأصل الفعلي). */
  CHECKS_ENDORSED: 'GL_CHECKS_ENDORSED',
  BANK_FEES_GROUP: 'GL_BANK_FEES_GROUP',
  CHECK_COLLECTION_FEES: 'GL_CHECK_COLLECTION_FEES',
  CHECK_RETURN_FEES: 'GL_CHECK_RETURN_FEES',
  CASH: 'GL_CASH',
  AR: 'GL_AR',
  AP: 'GL_AP',
  SUSPENSE_RECEIPT: 'GL_SUSPENSE_RECEIPT',
  SUSPENSE_PAYMENT: 'GL_SUSPENSE_PAYMENT',
  SALES_RETURNS: 'GL_SALES_RETURNS',
  PURCHASE_RETURNS: 'GL_PURCHASE_RETURNS',
  PAYROLL_EXPENSE: 'GL_PAYROLL_EXPENSE',
  PAYROLL_PAYABLE: 'GL_PAYROLL_PAYABLE',
  INVENTORY: 'GL_INVENTORY',
  SALES_REVENUE: 'GL_SALES_REVENUE',
  COGS: 'GL_COGS',
  /** حسم/خصم منح للعملاء — يُستخدم عند تخفيض ذمة العميل دون قبض نقدي */
  SALES_DISCOUNT_ALLOWANCE: 'GL_SALES_DISCOUNT_ALLOWANCE',
  OPERATING_EXPENSE_TRANSPORT: 'GL_OPERATING_EXPENSE_TRANSPORT',
  OPERATING_EXPENSE_HOSPITALITY: 'GL_OPERATING_EXPENSE_HOSPITALITY',
  OPERATING_EXPENSE_MAINTENANCE: 'GL_OPERATING_EXPENSE_MAINTENANCE',
  OPERATING_EXPENSE_RENT: 'GL_OPERATING_EXPENSE_RENT',
  OPERATING_EXPENSE_GENERAL: 'GL_OPERATING_EXPENSE_GENERAL',
  /** أجرة أعمال خارجية (صباغة/تجهيز) — تُرحّل كذمة على المورد عند استلام المهمة الخارجية */
  EXTERNAL_JOB_FEE_EXPENSE: 'GL_EXTERNAL_JOB_FEE_EXPENSE',
  /** تعويضات مصانع التصنيع عن تلف الأقمشة (استرداد) — دائن مقابل تخفيض ذمة المورد */
  EXTERNAL_COMPENSATION: 'GL_EXTERNAL_COMPENSATION',
  /** مصروف توالف وهدر وفروق مخزون الأقمشة — مدين مقابل تخفيض المخزون 1130 */
  INVENTORY_WASTE_EXPENSE: 'GL_INVENTORY_WASTE_EXPENSE',
  /** حسابات الخزينة متعددة الأنواع — بديل GL_CASH الموحّد لحسابات البنك/المحفظة/الشيكات. */
  BANK: 'GL_BANK',
  MOBILE_WALLET: 'GL_MOBILE_WALLET',
  /** شيكات مستلمة غير محصّلة بعد — أصل منفصل عن النقدية، يُسوَّى عند الإيداع/التحصيل/الارتجاع. */
  CHECKS_RECEIVABLE: 'GL_CHECKS_RECEIVABLE',
  /** مقابل شيكات عملاء برسم التحصيل — وسيط: يُقيَّد عند استلام الشيك بسند قبض بدل ذمة العميل، ويُسوّى بذمة العميل عند التحصيل الفعلي فقط. */
  CHECKS_PENDING_CUSTOMER: 'GL_CHECKS_PENDING_CUSTOMER',
  /** الطرف المقابل لقيود ترحيل الرصيد الافتتاحي اليدوي لعميل/مورّد (حقوق ملكية). */
  OPENING_BALANCE_EQUITY: 'GL_OPENING_BALANCE_EQUITY',
  /** فروقات صرف عملة محقَّقة عند تسوية فاتورة بعملة مختلفة عن عملتها الأصلية
   * (سياسة العملات — بشير). حساب واحد يحمل رصيداً دائناً (ربح) أو مديناً
   * (خسارة) حسب صافي الفروقات — لا تُرحَّل إليه كل عملية تحويل تلقائياً،
   * فقط الفروقات المُحقَّقة فعلياً وقت التسوية حسب القاعدة المعتمدة. */
  FX_GAIN_LOSS: 'GL_FX_GAIN_LOSS',
  /** جاري الشركاء (حقوق ملكية) — حساب تجميعي؛ كل شريك برصيده عبر party_id. منفصل عن رأس المال. */
  PARTNER_CURRENT: 'GL_PARTNER_CURRENT',
  /** أرباح موزعة/مستحقة للشركاء — مدين عند تسجيل التوزيع بقرار معتمد. */
  PARTNER_DISTRIBUTIONS: 'GL_PARTNER_DISTRIBUTIONS',
  /** جاري الإدارة (حسابات شخصية للمديرين) — خصوم، قد يكون رصيده مديناً. */
  MANAGEMENT_CURRENT: 'GL_MANAGEMENT_CURRENT',
  /** تمويلات وقروض من جهات تمويل أو شركاء بصفة قرض — خصوم لا حقوق ملكية. */
  FINANCING_LOANS: 'GL_FINANCING_LOANS',
} as const;

/** يُحدِّد مفتاح GL المناسب حسب نوع حساب الخزينة — CASH يبقى على GL_CASH الموحّد
 * (توافق خلفي كامل مع كل الصناديق الموجودة)، وبقية الأنواع تحصل على حساب مستقل. */
export function glKeyForCashboxAccountKind(accountKind: string): string {
  switch (accountKind) {
    case 'BANK': return GL_KEYS.BANK;
    case 'WALLET': return GL_KEYS.MOBILE_WALLET;
    case 'CHECKS': return GL_KEYS.CHECKS_RECEIVABLE;
    default: return GL_KEYS.CASH;
  }
}

/**
 * Ensure default Arabic COA exists for company. Idempotent.
 */
export async function ensureCompanyGlCoa(client: PoolClient, companyId: string): Promise<void> {
  const c = await client.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM gl_accounts WHERE company_id=$1`,
    [companyId],
  );
  if (Number(c.rows[0]?.n ?? '0') > 0) return;

  type Row = {
    code: string;
    name: string;
    account_type: string;
    parent_code: string | null;
    is_posting: boolean;
    system_key: string | null;
    sort_order: number;
  };

  const rows: Row[] = [
    { code: '1', name: 'الأصول', account_type: 'ASSET', parent_code: null, is_posting: false, system_key: null, sort_order: 10 },
    { code: '11', name: 'الأصول المتداولة', account_type: 'ASSET', parent_code: '1', is_posting: false, system_key: null, sort_order: 20 },
    {
      code: '1101',
      name: 'النقدية والصناديق',
      account_type: 'ASSET',
      parent_code: '11',
      is_posting: true,
      system_key: GL_KEYS.CASH,
      sort_order: 30,
    },
    {
      code: '1120',
      name: 'العملاء (ذمم مدينة)',
      account_type: 'ASSET',
      parent_code: '11',
      is_posting: true,
      system_key: GL_KEYS.AR,
      sort_order: 40,
    },
    {
      code: '1130',
      name: 'مخزون الأقمشة',
      account_type: 'ASSET',
      parent_code: '11',
      is_posting: true,
      system_key: GL_KEYS.INVENTORY,
      sort_order: 45,
    },
    {
      code: '1990',
      name: 'حسابات وسيطة — قبض عام',
      account_type: 'ASSET',
      parent_code: '1',
      is_posting: true,
      system_key: GL_KEYS.SUSPENSE_RECEIPT,
      sort_order: 50,
    },
    { code: '2', name: 'الخصوم', account_type: 'LIABILITY', parent_code: null, is_posting: false, system_key: null, sort_order: 60 },
    { code: '21', name: 'خصوم متداولة', account_type: 'LIABILITY', parent_code: '2', is_posting: false, system_key: null, sort_order: 70 },
    {
      code: '2100',
      name: 'الموردون (ذمم دائنة)',
      account_type: 'LIABILITY',
      parent_code: '21',
      is_posting: true,
      system_key: GL_KEYS.AP,
      sort_order: 80,
    },
    {
      code: '2210',
      name: 'رواتب مستحقة',
      account_type: 'LIABILITY',
      parent_code: '21',
      is_posting: true,
      system_key: GL_KEYS.PAYROLL_PAYABLE,
      sort_order: 85,
    },
    {
      code: '2990',
      name: 'حسابات وسيطة — صرف عام',
      account_type: 'LIABILITY',
      parent_code: '2',
      is_posting: true,
      system_key: GL_KEYS.SUSPENSE_PAYMENT,
      sort_order: 90,
    },
    { code: '4', name: 'الإيرادات', account_type: 'REVENUE', parent_code: null, is_posting: false, system_key: null, sort_order: 100 },
    {
      code: '4001',
      name: 'إيرادات مبيعات أقمشة',
      account_type: 'REVENUE',
      parent_code: '4',
      is_posting: true,
      system_key: GL_KEYS.SALES_REVENUE,
      sort_order: 102,
    },
    {
      code: '4101',
      name: 'مرتجعات المشتريات (تخفيض تكلفة)',
      account_type: 'REVENUE',
      parent_code: '4',
      is_posting: true,
      system_key: GL_KEYS.PURCHASE_RETURNS,
      sort_order: 110,
    },
    { code: '5', name: 'المصروفات', account_type: 'EXPENSE', parent_code: null, is_posting: false, system_key: null, sort_order: 120 },
    {
      code: '5101',
      name: 'مرتجعات المبيعات / خصومات مبيعات',
      account_type: 'EXPENSE',
      parent_code: '5',
      is_posting: true,
      system_key: GL_KEYS.SALES_RETURNS,
      sort_order: 130,
    },
    {
      code: '5102',
      name: 'حسومات منحة للعملاء',
      account_type: 'EXPENSE',
      parent_code: '5',
      is_posting: true,
      system_key: GL_KEYS.SALES_DISCOUNT_ALLOWANCE,
      sort_order: 132,
    },
    {
      code: '5131',
      name: 'تكلفة البضاعة المباعة',
      account_type: 'EXPENSE',
      parent_code: '5',
      is_posting: true,
      system_key: GL_KEYS.COGS,
      sort_order: 135,
    },
    {
      code: '6101',
      name: 'مصروف الرواتب',
      account_type: 'EXPENSE',
      parent_code: '5',
      is_posting: true,
      system_key: GL_KEYS.PAYROLL_EXPENSE,
      sort_order: 140,
    },
    {
      code: '6201',
      name: 'مصاريف نقل ومواصلات',
      account_type: 'EXPENSE',
      parent_code: '5',
      is_posting: true,
      system_key: GL_KEYS.OPERATING_EXPENSE_TRANSPORT,
      sort_order: 150,
    },
    {
      code: '6202',
      name: 'مصاريف ضيافة',
      account_type: 'EXPENSE',
      parent_code: '5',
      is_posting: true,
      system_key: GL_KEYS.OPERATING_EXPENSE_HOSPITALITY,
      sort_order: 151,
    },
    {
      code: '6203',
      name: 'مصاريف صيانة',
      account_type: 'EXPENSE',
      parent_code: '5',
      is_posting: true,
      system_key: GL_KEYS.OPERATING_EXPENSE_MAINTENANCE,
      sort_order: 152,
    },
    {
      code: '6204',
      name: 'إيجار ومرافق',
      account_type: 'EXPENSE',
      parent_code: '5',
      is_posting: true,
      system_key: GL_KEYS.OPERATING_EXPENSE_RENT,
      sort_order: 153,
    },
    {
      code: '6205',
      name: 'مصاريف إدارية عامة',
      account_type: 'EXPENSE',
      parent_code: '5',
      is_posting: true,
      system_key: GL_KEYS.OPERATING_EXPENSE_GENERAL,
      sort_order: 154,
    },
  ];

  for (const r of rows) {
    await client.query(
      `INSERT INTO gl_accounts (
         company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order
       )
       SELECT $1, $2, $3, $4,
         (SELECT id FROM gl_accounts WHERE company_id=$1 AND code = $5::text),
         $6, $7, $8`,
      [companyId, r.code, r.name, r.account_type, r.parent_code, r.is_posting, r.system_key, r.sort_order],
    );
  }
}

/** Ensures posting accounts for fabric invoices exist (companies created before migration 016). */
export async function ensureCompanyInvoiceGlAccounts(client: PoolClient, companyId: string): Promise<void> {
  await ensureCompanyGlCoa(client, companyId);

  const upserts: Array<{
    code: string;
    name: string;
    account_type: string;
    parent_code: string;
    system_key: string;
    sort_order: number;
  }> = [
    { code: '1130', name: 'مخزون الأقمشة', account_type: 'ASSET', parent_code: '11', system_key: GL_KEYS.INVENTORY, sort_order: 45 },
    { code: '4001', name: 'إيرادات مبيعات أقمشة', account_type: 'REVENUE', parent_code: '4', system_key: GL_KEYS.SALES_REVENUE, sort_order: 102 },
    { code: '4002', name: 'أرباح وخسائر فروقات صرف عملة', account_type: 'REVENUE', parent_code: '4', system_key: GL_KEYS.FX_GAIN_LOSS, sort_order: 103 },
    { code: '5102', name: 'حسومات منحة للعملاء', account_type: 'EXPENSE', parent_code: '5', system_key: GL_KEYS.SALES_DISCOUNT_ALLOWANCE, sort_order: 132 },
    { code: '5131', name: 'تكلفة البضاعة المباعة', account_type: 'EXPENSE', parent_code: '5', system_key: GL_KEYS.COGS, sort_order: 135 },
  ];

  for (const u of upserts) {
    await client.query(
      `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order)
       SELECT $1, $2, $3, $4,
         (SELECT id FROM gl_accounts p WHERE p.company_id = $1 AND p.code = $5 LIMIT 1),
         true, $6, $7
       WHERE NOT EXISTS (SELECT 1 FROM gl_accounts g WHERE g.company_id = $1 AND g.system_key = $6)`,
      [companyId, u.code, u.name, u.account_type, u.parent_code, u.system_key, u.sort_order],
    );
  }
}

export async function getGlAccountIdByKey(
  client: PoolClient,
  companyId: string,
  systemKey: string,
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `SELECT id FROM gl_accounts WHERE company_id=$1 AND system_key=$2`,
    [companyId, systemKey],
  );
  if (!r.rows.length) {
    throw Object.assign(new Error(`حساب GL ناقص: ${systemKey}`), { code: 'GL_CONFIG' });
  }
  return r.rows[0].id;
}

const OPERATING_EXPENSE_GL_UPSERTS = [
  { code: '6201', name: 'مصاريف نقل ومواصلات', system_key: GL_KEYS.OPERATING_EXPENSE_TRANSPORT, sort_order: 150 },
  { code: '6202', name: 'مصاريف ضيافة', system_key: GL_KEYS.OPERATING_EXPENSE_HOSPITALITY, sort_order: 151 },
  { code: '6203', name: 'مصاريف صيانة', system_key: GL_KEYS.OPERATING_EXPENSE_MAINTENANCE, sort_order: 152 },
  { code: '6204', name: 'إيجار ومرافق', system_key: GL_KEYS.OPERATING_EXPENSE_RENT, sort_order: 153 },
  { code: '6205', name: 'مصاريف إدارية عامة', system_key: GL_KEYS.OPERATING_EXPENSE_GENERAL, sort_order: 154 },
] as const;

const DEFAULT_EXPENSE_CATEGORIES = [
  { code: 'TRANSPORT', name: 'نقل ومواصلات', glKey: GL_KEYS.OPERATING_EXPENSE_TRANSPORT, sort_order: 10 },
  { code: 'HOSPITALITY', name: 'ضيافة', glKey: GL_KEYS.OPERATING_EXPENSE_HOSPITALITY, sort_order: 20 },
  { code: 'MAINTENANCE', name: 'صيانة', glKey: GL_KEYS.OPERATING_EXPENSE_MAINTENANCE, sort_order: 30 },
  { code: 'RENT', name: 'إيجار ومرافق', glKey: GL_KEYS.OPERATING_EXPENSE_RENT, sort_order: 40 },
  { code: 'ADMIN', name: 'مصاريف إدارية عامة', glKey: GL_KEYS.OPERATING_EXPENSE_GENERAL, sort_order: 50 },
] as const;

/** Ensures operating expense GL accounts + default categories exist (idempotent). */
export async function ensureCompanyOperatingExpenseCoa(client: PoolClient, companyId: string): Promise<void> {
  await ensureCompanyGlCoa(client, companyId);

  for (const u of OPERATING_EXPENSE_GL_UPSERTS) {
    await client.query(
      `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order)
       SELECT $1, $2, $3, 'EXPENSE',
         (SELECT id FROM gl_accounts p WHERE p.company_id = $1 AND p.code = '5' LIMIT 1),
         true, $4, $5
       WHERE NOT EXISTS (SELECT 1 FROM gl_accounts g WHERE g.company_id = $1 AND g.system_key = $4)`,
      [companyId, u.code, u.name, u.system_key, u.sort_order],
    );
  }

  for (const cat of DEFAULT_EXPENSE_CATEGORIES) {
    const glAccountId = await getGlAccountIdByKey(client, companyId, cat.glKey);
    await client.query(
      `INSERT INTO expense_categories (company_id, code, name, gl_account_id, sort_order)
       SELECT $1, $2, $3, $4, $5
       WHERE NOT EXISTS (
         SELECT 1 FROM expense_categories ec WHERE ec.company_id = $1 AND ec.code = $2
       )`,
      [companyId, cat.code, cat.name, glAccountId, cat.sort_order],
    );
  }
}

const TREASURY_GL_UPSERTS = [
  { code: '1102', name: 'حسابات بنكية', system_key: GL_KEYS.BANK, sort_order: 32 },
  { code: '1103', name: 'محافظ إلكترونية (فودافون كاش وما شابه)', system_key: GL_KEYS.MOBILE_WALLET, sort_order: 33 },
  { code: '1104', name: 'شيكات تحت التحصيل', system_key: GL_KEYS.CHECKS_RECEIVABLE, sort_order: 34 },
] as const;

/** Ensures the bank/mobile-wallet/checks-receivable GL accounts exist (idempotent) —
 * يسمح بحسابات خزينة من أنواع غير CASH (صناديق موجودة تبقى على GL_CASH كما هي). */
export async function ensureCompanyTreasuryGlAccounts(client: PoolClient, companyId: string): Promise<void> {
  await ensureCompanyGlCoa(client, companyId);

  for (const u of TREASURY_GL_UPSERTS) {
    await client.query(
      `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order)
       SELECT $1, $2, $3, 'ASSET',
         (SELECT id FROM gl_accounts p WHERE p.company_id = $1 AND p.code = '11' LIMIT 1),
         true, $4, $5
       WHERE NOT EXISTS (SELECT 1 FROM gl_accounts g WHERE g.company_id = $1 AND g.system_key = $4)`,
      [companyId, u.code, u.name, u.system_key, u.sort_order],
    );
  }
}

/** حساب «مقابل شيكات عملاء برسم التحصيل» (وسيط خصوم) — يُنشأ عند أول استعمال (idempotent). */
export async function ensureChecksPendingCustomerAccount(client: PoolClient, companyId: string): Promise<string> {
  await ensureCompanyGlCoa(client, companyId);
  await client.query(
    `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order)
     SELECT $1, '2195', 'مقابل شيكات عملاء برسم التحصيل', 'LIABILITY',
       (SELECT id FROM gl_accounts p WHERE p.company_id = $1 AND p.code = '21' LIMIT 1),
       true, $2, 78
     WHERE NOT EXISTS (SELECT 1 FROM gl_accounts g WHERE g.company_id = $1 AND g.system_key = $2)`,
    [companyId, GL_KEYS.CHECKS_PENDING_CUSTOMER],
  );
  return getGlAccountIdByKey(client, companyId, GL_KEYS.CHECKS_PENDING_CUSTOMER);
}

/** حسابات سياسة الشيكات الجديدة (idempotent): دفعات مقدّمة، شيكات مظهّرة، ومصاريف بنكية (عمولات تحصيل/رسوم ارتجاع). */
export async function ensureChequePolicyAccounts(client: PoolClient, companyId: string): Promise<void> {
  await ensureCompanyGlCoa(client, companyId);
  const defs: Array<{ key: string; code: string; name: string; type: string; parent: string; posting: boolean; sort: number }> = [
    { key: GL_KEYS.CUSTOMER_ADVANCES, code: '2196', name: 'دفعات مقدّمة من العملاء', type: 'LIABILITY', parent: '21', posting: true, sort: 79 },
    { key: GL_KEYS.CHECKS_ENDORSED, code: '1105', name: 'شيكات مظهّرة للموردين', type: 'ASSET', parent: '11', posting: true, sort: 33 },
    { key: GL_KEYS.BANK_FEES_GROUP, code: '6230', name: 'مصاريف بنكية', type: 'EXPENSE', parent: '5', posting: false, sort: 160 },
    { key: GL_KEYS.CHECK_COLLECTION_FEES, code: '6231', name: 'عمولات تحصيل الشيكات', type: 'EXPENSE', parent: '6230', posting: true, sort: 161 },
    { key: GL_KEYS.CHECK_RETURN_FEES, code: '6232', name: 'رسوم ارتجاع الشيكات', type: 'EXPENSE', parent: '6230', posting: true, sort: 162 },
  ];
  for (const d of defs) {
    const ex = await client.query(`SELECT 1 FROM gl_accounts WHERE company_id=$1 AND system_key=$2`, [companyId, d.key]);
    if (ex.rows.length) continue;
    let code = d.code;
    for (let i = 0; i < 50; i++) {
      const taken = await client.query(`SELECT 1 FROM gl_accounts WHERE company_id=$1 AND code=$2`, [companyId, code]);
      if (!taken.rows.length) break;
      code = String(Number(d.code) + i + 1);
    }
    await client.query(
      `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order)
       VALUES ($1,$2,$3,$4,(SELECT id FROM gl_accounts p WHERE p.company_id=$1 AND p.code=$5 LIMIT 1),$6,$7,$8)`,
      [companyId, code, d.name, d.type, d.parent, d.posting, d.key, d.sort],
    );
  }
}

/** معرّف حساب GL المناسب لصندوق خزينة مُحدَّد حسب نوعه (account_kind) — يضمن
 * تزويد حسابات البنك/المحفظة/الشيكات أولاً (idempotent) قبل البحث عن المفتاح. */
export async function resolveCashboxGlAccountId(
  client: PoolClient,
  companyId: string,
  accountKind: string,
): Promise<string> {
  await ensureCompanyTreasuryGlAccounts(client, companyId);
  return getGlAccountIdByKey(client, companyId, glKeyForCashboxAccountKind(accountKind));
}

/** Ensures the external-job fee expense GL account exists (idempotent). */
export async function ensureCompanyExternalJobCoa(client: PoolClient, companyId: string): Promise<void> {
  await ensureCompanyGlCoa(client, companyId);

  await client.query(
    `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order)
     SELECT $1, '6206', 'أجرة أعمال خارجية (صباغة/تجهيز)', 'EXPENSE',
       (SELECT id FROM gl_accounts p WHERE p.company_id = $1 AND p.code = '5' LIMIT 1),
       true, $2, 155
     WHERE NOT EXISTS (SELECT 1 FROM gl_accounts g WHERE g.company_id = $1 AND g.system_key = $2)`,
    [companyId, GL_KEYS.EXTERNAL_JOB_FEE_EXPENSE],
  );
  await client.query(
    `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order)
     SELECT $1, '6207', 'تعويضات مصانع التصنيع (استرداد تلف)', 'EXPENSE',
       (SELECT id FROM gl_accounts p WHERE p.company_id = $1 AND p.code = '5' LIMIT 1),
       true, $2, 156
     WHERE NOT EXISTS (SELECT 1 FROM gl_accounts g WHERE g.company_id = $1 AND g.system_key = $2)`,
    [companyId, GL_KEYS.EXTERNAL_COMPENSATION],
  );
}

/** يُنشئ قسم "حقوق الملكية" الرئيسي (كود '3') إن لم يوجد، ثم حساب "فروقات أرصدة
 * افتتاحية" الفرعي تحته — الطرف المقابل لقيود ترحيل الرصيد الافتتاحي اليدوي
 * لعميل/مورّد. Idempotent. */
export async function ensureCompanyOpeningBalanceGlAccount(client: PoolClient, companyId: string): Promise<void> {
  await ensureCompanyGlCoa(client, companyId);

  await client.query(
    `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, sort_order)
     SELECT $1, '3', 'حقوق الملكية', 'EQUITY', NULL, false, 115
     WHERE NOT EXISTS (SELECT 1 FROM gl_accounts g WHERE g.company_id = $1 AND g.code = '3')`,
    [companyId],
  );

  await client.query(
    `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order)
     SELECT $1, '3001', 'فروقات أرصدة افتتاحية', 'EQUITY',
       (SELECT id FROM gl_accounts p WHERE p.company_id = $1 AND p.code = '3' LIMIT 1),
       true, $2, 116
     WHERE NOT EXISTS (SELECT 1 FROM gl_accounts g WHERE g.company_id = $1 AND g.system_key = $2)`,
    [companyId, GL_KEYS.OPENING_BALANCE_EQUITY],
  );
}

/** N-0252 (QA17-04): حساب مصروف توالف وفروق المخزون (6208) مقابل تخفيض المخزون 1130 — مستقل عن 6207 (تعويضات المصانع). */
export async function ensureCompanyInventoryWasteGlAccount(client: PoolClient, companyId: string): Promise<void> {
  await ensureCompanyGlCoa(client, companyId);
  await client.query(
    `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order)
     SELECT $1, '6208', 'مصروف توالف وفروق مخزون', 'EXPENSE',
       (SELECT id FROM gl_accounts p WHERE p.company_id = $1 AND p.code = '6' LIMIT 1),
       true, $2, 158
     WHERE NOT EXISTS (SELECT 1 FROM gl_accounts g WHERE g.company_id = $1 AND g.system_key = $2)`,
    [companyId, GL_KEYS.INVENTORY_WASTE_EXPENSE],
  );
}


/** ينشئ حساباً نظامياً إن لم يوجد (بحسب system_key) بأول كود حر بدءاً من الكود المقترح — لا يمسّ أي حساب قائم. */
async function ensureSystemAccount(
  client: PoolClient,
  companyId: string,
  a: { key: string; code: string; name: string; type: 'ASSET' | 'LIABILITY' | 'EQUITY'; parentCode: string; sort: number },
): Promise<string> {
  const ex = await client.query<{ id: string }>(`SELECT id FROM gl_accounts WHERE company_id=$1 AND system_key=$2`, [companyId, a.key]);
  if (ex.rows.length) return ex.rows[0].id;
  let code = a.code;
  for (let i = 0; i < 50; i++) {
    const taken = await client.query(`SELECT 1 FROM gl_accounts WHERE company_id=$1 AND code=$2`, [companyId, code]);
    if (!taken.rows.length) break;
    code = String(Number(a.code) + i + 1);
  }
  const ins = await client.query<{ id: string }>(
    `INSERT INTO gl_accounts (company_id, code, name, account_type, parent_id, is_posting, system_key, sort_order)
     VALUES ($1,$2,$3,$4,(SELECT id FROM gl_accounts p WHERE p.company_id=$1 AND p.code=$5 LIMIT 1),true,$6,$7) RETURNING id`,
    [companyId, code, a.name, a.type, a.parentCode, a.key, a.sort],
  );
  return ins.rows[0].id;
}

/** حسابات الشركاء والتمويل (تجميعية لكل نوع) — idempotent، إضافية فقط. */
export async function ensureCompanyPartnerCoa(client: PoolClient, companyId: string): Promise<{
  partnerCurrent: string; distributions: string; managementCurrent: string; financingLoans: string;
}> {
  await ensureCompanyOpeningBalanceGlAccount(client, companyId); // يضمن '3' (حقوق الملكية) وفروقات الافتتاحي
  const partnerCurrent = await ensureSystemAccount(client, companyId, { key: GL_KEYS.PARTNER_CURRENT, code: '3201', name: 'جاري الشركاء (حقوق ملكية)', type: 'EQUITY', parentCode: '3', sort: 117 });
  const distributions = await ensureSystemAccount(client, companyId, { key: GL_KEYS.PARTNER_DISTRIBUTIONS, code: '3301', name: 'أرباح موزعة للشركاء', type: 'EQUITY', parentCode: '3', sort: 118 });
  const managementCurrent = await ensureSystemAccount(client, companyId, { key: GL_KEYS.MANAGEMENT_CURRENT, code: '2302', name: 'جاري الإدارة (حسابات شخصية)', type: 'LIABILITY', parentCode: '21', sort: 86 });
  const financingLoans = await ensureSystemAccount(client, companyId, { key: GL_KEYS.FINANCING_LOANS, code: '2301', name: 'تمويلات وقروض (جهات تمويل)', type: 'LIABILITY', parentCode: '21', sort: 87 });
  return { partnerCurrent, distributions, managementCurrent, financingLoans };
}
