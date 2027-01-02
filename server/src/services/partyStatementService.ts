import { getPool as realGetPool } from '../db/pool.js';
import { todayYmd } from '../utils/businessDate.js';

/** للاختبارات فقط: يستبدل مصدر الاتصال (عميل معاملة تُلغى بعد الاختبار). */
let dbOverride: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> } | null = null;
export function __setStatementDbForTests(db: typeof dbOverride) { dbOverride = db; }
const getPool = () => (dbOverride ?? realGetPool()) as ReturnType<typeof realGetPool>;

/** ملحق وصف كشف الحساب لسند فيه شيك: «— شيك رقم X / بنك Y» ليظهر استلام الشيك بوضوح. */
/** الشيك مرّ فعلاً بحالة «محصَّل» (تبقى القيمة معتمدة في الكشف حتى لو ارتدّ لاحقاً، ثم يظهر الارتداد بصف مدين مستقل). */
export const CHECK_WAS_CLEARED = `EXISTS (SELECT 1 FROM check_status_history h WHERE h.check_id = c.id AND h.to_status = 'CLEARED')`;
export const CHECK_EVENT_DATE = (to: 'CLEARED' | 'RETURNED') => `COALESCE((SELECT max(h.changed_at)::date FROM check_status_history h WHERE h.check_id = c.id AND h.to_status = '${to}'), c.updated_at::date)`;
export const CHECK_EVENT_TS = (to: 'CLEARED' | 'RETURNED') => `COALESCE((SELECT max(h.changed_at) FROM check_status_history h WHERE h.check_id = c.id AND h.to_status = '${to}'), c.updated_at)`;
export const CHECK_NO_VOUCHER = `NOT EXISTS (SELECT 1 FROM voucher_lines vl WHERE vl.check_id = c.id AND vl.company_id = c.company_id)`;
/** معادل الشيك بالدولار كما حُفظ في سنده (صفر لسند بلا تحويل)، فيُلغي الارتجاع ما أضافه السند نفسه في الكشف الموحّد. */
export const CHECK_VOUCHER_USD = (type: 'RECEIPT' | 'PAYMENT') => `(SELECT vl.amount_usd FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
  WHERE vl.check_id = c.id AND vl.company_id = c.company_id AND v.voucher_type = '${type}' AND v.status = 'CONFIRMED' ORDER BY v.confirmed_at DESC NULLS LAST LIMIT 1)`;
/**
 * C-042: شيك مظهَّر لطرف ثم ارتدّ: تعود ذمته بمبلغ الشيك وعملته (كسند الدفع في كشفه)، مهما كانت عملة القيد في الأستاذ.
 * الأعمدة: party_id, entry_date, created_at, entry_no, description, entry_id, amount, currency_code, amount_usd.
 */
export const ENDORSED_RETURNS = (partyType: 'SUPPLIER' | 'CUSTOMER') => `
  SELECT ev.party_id, je.entry_date, je.created_at, je.entry_no, COALESCE(je.description, 'ارتجاع شيك مظهّر') AS description, je.id AS entry_id,
         c.amount, c.currency_code, COALESCE(${CHECK_VOUCHER_USD('PAYMENT')}, ${CHECK_AMOUNT_USD}) AS amount_usd
    FROM checks c
    JOIN voucher_lines el ON el.id = c.used_in_voucher_line_id AND el.company_id = c.company_id
    JOIN vouchers ev ON ev.id = el.voucher_id AND ev.company_id = el.company_id AND ev.voucher_type = 'PAYMENT' AND ev.status = 'CONFIRMED' AND ev.party_type = '${partyType}'
    JOIN journal_entries je ON je.company_id = c.company_id AND je.source_type = 'CHECK_RETURN' AND je.source_id = c.id AND je.status = 'POSTED'
   WHERE c.company_id = $1 AND c.status = 'RETURNED' AND c.check_kind = 'NORMAL'`;
/** مبلغ الشيك بالدولار بآخر سعر صرف للعملة (الشيك المسجَّل بلا سند لا يحمل سعراً محفوظاً). */
export const CHECK_AMOUNT_USD = `(CASE WHEN c.currency_code='USD' THEN c.amount ELSE c.amount / NULLIF((SELECT er.exchange_rate_to_usd FROM exchange_rates er WHERE er.company_id=c.company_id AND er.currency_code=c.currency_code), 0) END)`;

function checkStatusAsOfExpr(asOfExpr: string): string {
  return `COALESCE((SELECT h.to_status FROM check_status_history h WHERE h.check_id = c.id AND h.changed_at::date <= ${asOfExpr} ORDER BY h.changed_at DESC, h.id DESC LIMIT 1), (SELECT h.from_status FROM check_status_history h WHERE h.check_id = c.id AND h.changed_at::date > ${asOfExpr} ORDER BY h.changed_at ASC, h.id ASC LIMIT 1), c.status)`;
}

function voucherCheckSuffix(asOfExpr?: string, _fallbackStatus = 'RECEIVED'): string {
  const stExpr = asOfExpr ? checkStatusAsOfExpr(asOfExpr) : `c.status`;
  return `COALESCE((SELECT ' — شيك رقم ' || string_agg(c.check_no || ' / ' || c.bank_name || ' / استحقاق ' || to_char(c.due_date,'YYYY-MM-DD') || ' / القيمة ' || trim(to_char(c.amount,'FM999999999990.00')) || ' ' || c.currency_code || ' / ' || (CASE (${stExpr}) WHEN 'RECEIVED' THEN 'قيد التحصيل (مستلم)' WHEN 'DEPOSITED' THEN 'قيد التحصيل (مودع بالبنك)' WHEN 'CLEARED' THEN 'محصَّل' WHEN 'RETURNED' THEN 'مرتجع' WHEN 'PAID_OUT' THEN 'صادر قيد الصرف' ELSE (${stExpr}) END) || COALESCE(' / ' || NULLIF(c.account_holder_name,''), '') || COALESCE(' / المستفيد ' || NULLIF(c.beneficiary_name,''), ''), '، ') FROM voucher_lines vl JOIN checks c ON c.id = vl.check_id WHERE vl.voucher_id = v.id AND vl.company_id = v.company_id), '')`;
}


/** مجموع بنود الشيكات في سند القبض (تُستثنى من صف السند وتُحتسب عند التحصيل). */
export const VOUCHER_CHECK_AMOUNT = `COALESCE((SELECT SUM(vl.amount) FROM voucher_lines vl WHERE vl.voucher_id = v.id AND vl.company_id = v.company_id AND vl.check_id IS NOT NULL), 0)`;

/** سند محوَّل بسعر صرف (اختياري): يظهر المكافئ والسعر بجانب المبلغ الأصلي. */
const VOUCHER_CONVERT_SUFFIX = `CASE WHEN v.converted_amount IS NOT NULL THEN ' — ما يعادل ' || trim(to_char(v.converted_amount,'FM999999999990.00')) || ' ' || v.convert_to_currency_code || ' بسعر ' || trim(to_char(v.convert_rate,'FM999999990.999999')) ELSE '' END`;

export type PartyKind = 'CUSTOMER' | 'SUPPLIER';

export type PartyStatementFilters = {
  fromDate?: string;
  toDate?: string;
  currency?: string;
  /**
   * N-0244: «كامل الفترة» (full) — يبدأ الكشف من أقدم حركة فعلية/تاريخية للطرف (بتاريخها الأصلي) حتى اليوم،
   * والقيود الافتتاحية السابقة لها تظهر كرصيد افتتاحي. «فترة مخصصة» (custom) = من/إلى كما أُرسلت.
   */
  periodMode?: 'full' | 'custom';
};

/**
 * سند كل قيمته شيكات وقد ارتجعت كلها: لم تصل منه دفعة فعلية، فلا يُحسب «آخر دفعة» في الكشف ولا في الأرصدة.
 * (المديونية تعود بصف الارتداد نفسه، فلا يتغيّر أي رصيد هنا.)
 */
export const VOUCHER_FULLY_RETURNED = (v: string) => `COALESCE((
  SELECT count(*) > 0 AND bool_and(rc.status = 'RETURNED') AND ${v}.amount - sum(rl.amount) < 0.005
    FROM voucher_lines rl JOIN checks rc ON rc.id = rl.check_id AND rc.company_id = rl.company_id
   WHERE rl.voucher_id = ${v}.id AND rl.company_id = ${v}.company_id), false)`;

/** أصل الصف بالكشف الموحّد: رصيد افتتاحي، أو حركة تاريخية مستوردة من البرنامج السابق، أو حركة فعلية بالنظام. */
export type StatementRowOrigin = 'OPENING' | 'HISTORICAL' | 'ACTUAL';

type StatementSourceRow = {
  row_date: string;
  created_at: string;
  type: string;
  type_label: string;
  document_no: string;
  description: string;
  debit: string;
  credit: string;
  debit_usd: string;
  credit_usd: string;
  currency_code: string;
  source_type: string;
  source_id: string;
  status: string;
  notes: string | null;
  origin: StatementRowOrigin;
  /** تاريخ الترحيل الفعلي حين يختلف عن التاريخ الأصلي المعروض (رصيد افتتاحي مستورد رُحِّل بتاريخ الاستيراد). */
  posted_date: string | null;
};

/** وصف القيد الافتتاحي الذي يُنشئه استيراد كشف حساب قديم (customerLegacyImportService) — يُرحَّل بتاريخ يوم الاستيراد. */
const LEGACY_OPENING_PREFIX = 'رصيد افتتاحي من استيراد كشف حساب: ';
/**
 * N-0244 — التاريخ الأصلي للرصيد الافتتاحي المستورد (عرض فقط، بلا تعديل أي قيد):
 * صف «رصيد لتاريخه» بالكشف القديم هو الرصيد السابق لأول حركة بالملف، لكنه رُحِّل بتاريخ يوم الاستيراد،
 * فكان يظهر حركةً مدينة/دائنة وسط حركات ديسمبر ويُستبعد من الرصيد الافتتاحي لأي فترة تنتهي قبل الاستيراد.
 * تاريخه الفعّال = اليوم السابق لأقدم مستند مستورد من نفس الملف لنفس العميل (ولا يتجاوز تاريخ ترحيله).
 */
const CUSTOMER_JOURNAL_EFFECTIVE_DATE = `CASE WHEN je.source_type='OPENING' AND left(je.description, ${LEGACY_OPENING_PREFIX.length}) = '${LEGACY_OPENING_PREFIX}' THEN
      LEAST(je.entry_date, COALESCE((
        SELECT min(x.d) - 1 FROM (
          SELECT min(je2.entry_date) AS d FROM journal_entries je2
            JOIN journal_lines jl2 ON jl2.entry_id = je2.id AND jl2.company_id = je2.company_id
           WHERE je2.company_id = je.company_id AND je2.status = 'POSTED' AND je2.source_type = 'MANUAL'
             AND jl2.party_type = 'CUSTOMER' AND jl2.party_id = jl.party_id
             AND right(je2.description, length(substr(je.description, ${LEGACY_OPENING_PREFIX.length + 1})) + length(' — مستورد من ')) = ' — مستورد من ' || substr(je.description, ${LEGACY_OPENING_PREFIX.length + 1})
          UNION ALL
          SELECT min(si2.invoice_date) FROM sales_invoices si2
           WHERE si2.company_id = je.company_id AND si2.customer_id = jl.party_id AND si2.document_status = 'CONFIRMED'
             AND si2.warehouse_label = 'استيراد كشف حساب قديم: ' || substr(je.description, ${LEGACY_OPENING_PREFIX.length + 1})
        ) x), je.entry_date))
    ELSE je.entry_date END`;
const CUSTOMER_JOURNAL_ORIGIN = `CASE WHEN je.source_type='OPENING' THEN 'OPENING' WHEN je.source_type='MANUAL' AND je.description LIKE '% — مستورد من %' THEN 'HISTORICAL' ELSE 'ACTUAL' END`;
const LEGACY_INVOICE_ORIGIN = `CASE WHEN si.notes LIKE 'مستورد من كشف حساب قديم%' THEN 'HISTORICAL' ELSE 'ACTUAL' END`;

export type PendingCheckRow = {
  checkId: string; checkNo: string; bankName: string; dueDate: string; status: string;
  voucherNo: string; currency: string; amount: number; amountUsd: number;
};

function toIsoDate(value: unknown) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value ?? '').slice(0, 10);
}

/**
 * تقريب مالي قياسي متماثل الإشارة إلى خانتين عشريتين (Half-Away-From-Zero).
 * يعالج أخطاء الفاصلة العائمة (مثل 414321.955 * 100 = 41432195.49999999)
 * وتناظر الإشارة السالبة (Math.round(-41432195.5) يعطي -41432195 بدلاً من -41432196).
 */
export function roundMoney2(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const sign = value < 0 ? -1 : 1;
  const scaled = Math.abs(value) * 100;
  const eps = Number.EPSILON * Math.max(1, scaled) * 4;
  const rounded = (sign * Math.round(scaled + eps)) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * سياسة العملات (بشير، البند 2) — يختار أي زوج أعمدة (الأصلي أم المُحوَّل
 * للدولار) يُستخدَم لحساب الرصيد لصف كشف حساب واحد، مع تقريب كل مبلغ
 * مدين/دائن إلى خانتين عشريتين أولاً قبل جمع الرصيد المتحرك والمجاميع (N-0249).
 */
export function pickStatementRowAmounts(
  row: Pick<StatementSourceRow, 'debit' | 'credit' | 'debit_usd' | 'credit_usd'>,
  useOriginalCurrency: boolean,
): { debit: number; credit: number } {
  return useOriginalCurrency
    ? { debit: roundMoney2(Number(row.debit)), credit: roundMoney2(Number(row.credit)) }
    : { debit: roundMoney2(Number(row.debit_usd)), credit: roundMoney2(Number(row.credit_usd)) };
}

async function loadCustomer(companyId: string, customerId: string) {
  const row = await getPool().query(
    `SELECT id, code, name, phone, email, address, notes, telegram_chat_id, telegram_enabled, telegram_label
     FROM customers WHERE id=$1 AND company_id=$2`,
    [customerId, companyId],
  );
  return row.rows[0] ?? null;
}

async function loadSupplier(companyId: string, supplierId: string) {
  const row = await getPool().query(
    `SELECT id, code, name, phone, email, address, country, notes, telegram_chat_id, telegram_enabled, telegram_label
     FROM suppliers WHERE id=$1 AND company_id=$2`,
    [supplierId, companyId],
  );
  return row.rows[0] ?? null;
}

function customerRowsQuery(period: 'opening' | 'period', filters: PartyStatementFilters) {
  const chkAsOf = filters.toDate && /^\d{4}-\d{2}-\d{2}$/.test(filters.toDate) ? `'${filters.toDate}'::date` : undefined;
  const chkSuffix = voucherCheckSuffix(chkAsOf, 'RECEIVED');
  const params: unknown[] = [];
  const p = { value: 1 };
  // سياسة العملات (بشير، البند 2): currencyAlias اختيارية — فرع قيود اليومية
  // (journal_lines jl / journal_entries je أدناه) له أليّاسان مختلفان لعمود
  // التاريخ (je.entry_date) وعمود currency_code (jl.currency_code)، بعكس كل
  // الفروع الأخرى حيث نفس الجدول يحمل العمودين معاً. هذه الثغرة لم تظهر
  // سابقاً لأن filters.currency لم يكن يُمرَّر فعلياً من أي مسار قبل هذه
  // الميزة — مُثبَّتة بتجربة فعلية (قراءة فقط) على بيانات الإنتاج قبل الاعتماد.
  const dateCondition = (alias: string, col: string, currencyAlias: string = alias) => {
    const conditions: string[] = [];
    if (period === 'opening' && filters.fromDate) {
      conditions.push(`${alias}.${col} < $${p.value}::date`);
      params.push(filters.fromDate);
      p.value++;
    } else if (period === 'period') {
      if (filters.fromDate) {
        conditions.push(`${alias}.${col} >= $${p.value}::date`);
        params.push(filters.fromDate);
        p.value++;
      }
      if (filters.toDate) {
        conditions.push(`${alias}.${col} <= $${p.value}::date`);
        params.push(filters.toDate);
        p.value++;
      }
    }
    if (filters.currency) {
      conditions.push(`${currencyAlias}.currency_code = $${p.value}`);
      params.push(filters.currency);
      p.value++;
    }
    return conditions.length ? ` AND ${conditions.join(' AND ')}` : '';
  };

  const sql = `
    SELECT si.invoice_date AS row_date, COALESCE(si.confirmed_at, si.created_at) AS created_at, 'SALES_INVOICE' AS type, 'فاتورة بيع' AS type_label,
           si.invoice_no AS document_no, 'فاتورة بيع مؤكدة' AS description,
           si.total_amount AS debit, 0::numeric AS credit, si.currency_code,
           COALESCE(si.total_amount_usd, CASE WHEN si.currency_code='USD' THEN si.total_amount ELSE si.total_amount / NULLIF(si.exchange_rate_to_usd, 0) END) AS debit_usd,
           0::numeric AS credit_usd,
           'SALES_INVOICE' AS source_type, si.id AS source_id, si.document_status AS status, si.notes, ${LEGACY_INVOICE_ORIGIN} AS origin, NULL::date AS posted_date
    FROM sales_invoices si
    WHERE si.company_id=$${p.value++} AND si.customer_id=$${p.value++} AND si.document_status='CONFIRMED'
    ${dateCondition('si', 'invoice_date')}

    UNION ALL
    SELECT v.voucher_date AS row_date, COALESCE(v.confirmed_at, v.created_at) AS created_at, 'RECEIPT_VOUCHER' AS type,
           ('سند قبض — ' || CASE COALESCE(v.purpose, 'INVOICE_PAYMENT')
              WHEN 'ADVANCE' THEN 'عربون'
              WHEN 'ADVANCE_REFUND' THEN 'رد عربون'
              WHEN 'COMPENSATION' THEN 'تعويض / عطل وضرر'
              WHEN 'OTHER' THEN 'أخرى'
              ELSE 'دفعة / تسوية فاتورة'
            END) || ${chkSuffix} || ${VOUCHER_CONVERT_SUFFIX} AS type_label,
           v.voucher_no AS document_no, COALESCE(v.description, 'سند قبض مؤكد') || ${chkSuffix} || ${VOUCHER_CONVERT_SUFFIX} AS description,
           0::numeric AS debit, v.amount AS credit, v.currency_code,
           0::numeric AS debit_usd,
           COALESCE(v.amount_usd, CASE WHEN v.currency_code='USD' THEN v.amount ELSE v.amount / NULLIF(v.exchange_rate_to_usd, 0) END)
             AS credit_usd,
           'VOUCHER' AS source_type, v.id AS source_id, v.status, v.notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM vouchers v
    WHERE v.company_id=$1 AND v.party_id=$2 AND v.party_type='CUSTOMER' AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED'
    ${dateCondition('v', 'voucher_date')}

    UNION ALL
    -- شيك مسجَّل مباشرة بلا سند: تحصيله الفعلي يُخفِّض الذمة (القيد الدفتري موجود أصلاً — هذا عرض فقط، لا قيد جديد).
    SELECT y.row_date, y.created_at, 'CHECK_COLLECTION' AS type, 'تحصيل شيك' AS type_label, y.check_no AS document_no,
           ('تحصيل شيك رقم ' || y.check_no || ' / ' || y.bank_name || ' (شيك مسجَّل بلا سند)') AS description,
           0::numeric AS debit, y.amount AS credit, y.currency_code, 0::numeric AS debit_usd, COALESCE(y.amount_usd, 0) AS credit_usd,
           'CHECK' AS source_type, y.check_id AS source_id, 'CONFIRMED' AS status, NULL::text AS notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM (
      SELECT ${CHECK_EVENT_DATE('CLEARED')} AS row_date, ${CHECK_EVENT_TS('CLEARED')} AS created_at, c.id AS check_id, c.check_no, c.bank_name, c.amount, c.currency_code, ${CHECK_AMOUNT_USD} AS amount_usd
      FROM checks c
      WHERE c.company_id=$1 AND c.party_type='CUSTOMER' AND c.party_id=$2 AND c.check_kind='NORMAL'
        AND c.status IN ('CLEARED','RETURNED') AND ${CHECK_WAS_CLEARED} AND ${CHECK_NO_VOUCHER}
    ) y
    WHERE true
    ${dateCondition('y', 'row_date')}

    UNION ALL
    -- ارتداد شيك بعد تحصيله الفعلي: تعود المديونية على العميل (قيد CHECK_RETURN: مدين العملاء / دائن البنك).
    SELECT z.row_date, z.created_at, 'CHECK_RETURN' AS type, 'شيك مرتجع' AS type_label, z.check_no AS document_no,
           ('شيك مرتجع رقم ' || z.check_no || ' / ' || z.bank_name) AS description,
           z.amount AS debit, 0::numeric AS credit, z.currency_code, COALESCE(z.amount_usd, 0) AS debit_usd, 0::numeric AS credit_usd,
           'CHECK' AS source_type, z.check_id AS source_id, 'CONFIRMED' AS status, NULL::text AS notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM (
      SELECT ${CHECK_EVENT_DATE('RETURNED')} AS row_date, ${CHECK_EVENT_TS('RETURNED')} AS created_at, c.id AS check_id, c.check_no, c.bank_name, c.amount, c.currency_code, COALESCE(${CHECK_VOUCHER_USD('RECEIPT')}, ${CHECK_AMOUNT_USD}) AS amount_usd
      FROM checks c
      WHERE c.company_id=$1 AND c.status='RETURNED' AND c.check_kind='NORMAL'
        AND ((${CHECK_WAS_CLEARED} AND c.party_type='CUSTOMER' AND c.party_id=$2 AND ${CHECK_NO_VOUCHER})
             OR EXISTS (SELECT 1 FROM voucher_lines vl JOIN vouchers v ON v.id=vl.voucher_id AND v.company_id=vl.company_id
                         WHERE vl.check_id=c.id AND vl.company_id=c.company_id AND v.party_type='CUSTOMER' AND v.party_id=$2 AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED'))
    ) z
    WHERE true
    ${dateCondition('z', 'row_date')}

    UNION ALL
    SELECT z.entry_date AS row_date, z.created_at, 'CHECK_RETURN' AS type, 'شيك مظهّر مرتجع — إعادة الذمة' AS type_label,
           z.entry_no AS document_no, z.description,
           0::numeric AS debit, z.amount AS credit, z.currency_code, 0::numeric AS debit_usd, COALESCE(z.amount_usd, 0) AS credit_usd,
           'CHECK_RETURN' AS source_type, z.entry_id AS source_id, 'POSTED' AS status, z.description AS notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM (${ENDORSED_RETURNS('CUSTOMER')}) z
    WHERE z.party_id=$2
    ${dateCondition('z', 'entry_date')}

    UNION ALL
    SELECT v.voucher_date AS row_date, v.created_at, 'PAYMENT_VOUCHER' AS type,
           ('سند دفع للعميل — ' || CASE COALESCE(v.purpose, 'INVOICE_PAYMENT')
              WHEN 'ADVANCE' THEN 'عربون'
              WHEN 'ADVANCE_REFUND' THEN 'رد عربون'
              WHEN 'COMPENSATION' THEN 'تعويض / عطل وضرر'
              WHEN 'OTHER' THEN 'أخرى'
              ELSE 'دفعة / تسوية فاتورة'
            END) || ${chkSuffix} || ${VOUCHER_CONVERT_SUFFIX} AS type_label,
           v.voucher_no AS document_no, COALESCE(v.description, 'سند دفع مؤكد') || ${chkSuffix} || ${VOUCHER_CONVERT_SUFFIX} AS description,
           v.amount AS debit, 0::numeric AS credit, v.currency_code,
           COALESCE(v.amount_usd, CASE WHEN v.currency_code='USD' THEN v.amount ELSE v.amount / NULLIF(v.exchange_rate_to_usd, 0) END) AS debit_usd,
           0::numeric AS credit_usd,
           'VOUCHER' AS source_type, v.id AS source_id, v.status, v.notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM vouchers v
    WHERE v.company_id=$1 AND v.party_id=$2 AND v.party_type='CUSTOMER' AND v.voucher_type='PAYMENT' AND v.status='CONFIRMED'
    ${dateCondition('v', 'voucher_date')}

    UNION ALL
    SELECT r.return_date AS row_date, r.created_at, 'SALES_RETURN' AS type, 'مرتجع بيع' AS type_label,
           r.return_no AS document_no, 'مرتجع بيع مؤكد' AS description,
           0::numeric AS debit, r.total_amount AS credit, r.currency_code,
           0::numeric AS debit_usd,
           COALESCE(r.total_amount_usd, CASE WHEN r.currency_code='USD' THEN r.total_amount ELSE r.total_amount / NULLIF(r.exchange_rate_to_usd, 0) END) AS credit_usd,
           'RETURN_INVOICE' AS source_type, r.id AS source_id, r.status, r.notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM return_invoices r
    WHERE r.company_id=$1 AND r.customer_id=$2 AND r.return_type='SALES_RETURN' AND r.status='CONFIRMED'
      AND COALESCE(r.settlement_type, 'CREDIT_BALANCE') <> 'NO_FINANCIAL_EFFECT'
    ${dateCondition('r', 'return_date')}

    UNION ALL
    SELECT cd.discount_date AS row_date, cd.created_at, 'CUSTOMER_DISCOUNT' AS type, 'حسم عميل' AS type_label,
           cd.discount_no AS document_no, COALESCE(cd.description, 'حسم منحة على ذمة العميل') AS description,
           0::numeric AS debit, cd.amount AS credit, cd.currency_code,
           0::numeric AS debit_usd,
           cd.amount_usd AS credit_usd,
           'CUSTOMER_DISCOUNT' AS source_type, cd.id AS source_id, cd.status, cd.notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM customer_discounts cd
    WHERE cd.company_id=$1 AND cd.customer_id=$2 AND cd.status='CONFIRMED'
    ${dateCondition('cd', 'discount_date')}

    UNION ALL
    -- N-0244: الفلترة على التاريخ الفعّال (الأصلي) للرصيد الافتتاحي المستورد، والتاريخ المرحَّل يبقى معروضاً للتدقيق.
    SELECT j.row_date, j.created_at, 'CUSTOMER_JOURNAL' AS type, CASE WHEN j.origin='OPENING' THEN 'رصيد افتتاحي' WHEN j.source_type='CHECK_FEE' THEN 'رسم ارتجاع شيك' ELSE 'قيد مالي' END AS type_label,
           j.document_no, j.description, j.debit, j.credit, j.currency_code,
           CASE WHEN UPPER(j.currency_code) = 'USD' THEN j.debit ELSE j.debit / NULLIF((SELECT er.exchange_rate_to_usd FROM exchange_rates er WHERE er.company_id = $1 AND UPPER(er.currency_code) = UPPER(j.currency_code) AND er.is_active = true AND er.exchange_rate_to_usd > 0), 0) END AS debit_usd,
           CASE WHEN UPPER(j.currency_code) = 'USD' THEN j.credit ELSE j.credit / NULLIF((SELECT er.exchange_rate_to_usd FROM exchange_rates er WHERE er.company_id = $1 AND UPPER(er.currency_code) = UPPER(j.currency_code) AND er.is_active = true AND er.exchange_rate_to_usd > 0), 0) END AS credit_usd,
           j.source_type, j.source_id, j.status, j.notes, j.origin, CASE WHEN j.row_date <> j.entry_date THEN j.entry_date END AS posted_date
    FROM (
      SELECT ${CUSTOMER_JOURNAL_EFFECTIVE_DATE} AS row_date, je.entry_date, je.created_at,
             je.entry_no AS document_no, COALESCE(jl.description, je.description, 'قيد مالي على ذمة العميل') AS description,
             jl.debit AS debit, jl.credit AS credit, jl.currency_code,
             je.source_type AS source_type, je.id AS source_id, je.status, je.description AS notes, ${CUSTOMER_JOURNAL_ORIGIN} AS origin
      FROM journal_lines jl
      INNER JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id
      WHERE jl.company_id=$1 AND jl.party_id=$2 AND jl.party_type='CUSTOMER'
        AND je.status='POSTED' AND je.source_type IN ('MANUAL', 'OPENING', 'SYSTEM', 'CUSTODY_SETTLEMENT', 'CUSTODY_SETTLEMENT_REVERSAL', 'CHECK_FEE')
    ) j
    WHERE true
    ${dateCondition('j', 'row_date')}
  `;
  params.splice(0, 0);
  return { sql, params };
}

function supplierRowsQuery(period: 'opening' | 'period', filters: PartyStatementFilters) {
  const chkAsOf = filters.toDate && /^\d{4}-\d{2}-\d{2}$/.test(filters.toDate) ? `'${filters.toDate}'::date` : undefined;
  const chkSuffix = voucherCheckSuffix(chkAsOf, 'PAID_OUT');
  const params: unknown[] = [];
  const p = { value: 1 };
  const dateCondition = (alias: string, col: string, currencyAlias: string = alias) => {
    const conditions: string[] = [];
    if (period === 'opening' && filters.fromDate) {
      conditions.push(`${alias}.${col} < $${p.value}::date`);
      params.push(filters.fromDate);
      p.value++;
    } else if (period === 'period') {
      if (filters.fromDate) {
        conditions.push(`${alias}.${col} >= $${p.value}::date`);
        params.push(filters.fromDate);
        p.value++;
      }
      if (filters.toDate) {
        conditions.push(`${alias}.${col} <= $${p.value}::date`);
        params.push(filters.toDate);
        p.value++;
      }
    }
    if (filters.currency) {
      conditions.push(`${currencyAlias}.currency_code = $${p.value}`);
      params.push(filters.currency);
      p.value++;
    }
    return conditions.length ? ` AND ${conditions.join(' AND ')}` : '';
  };

  const sql = `
    SELECT pi.invoice_date AS row_date, COALESCE(pi.confirmed_at, pi.created_at) AS created_at, 'PURCHASE_INVOICE' AS type, 'فاتورة شراء' AS type_label,
           pi.invoice_no AS document_no, 'فاتورة شراء مؤكدة' AS description,
           0::numeric AS debit, pi.total_amount AS credit, pi.currency_code,
           0::numeric AS debit_usd,
           COALESCE(pi.total_amount_usd, CASE WHEN pi.currency_code='USD' THEN pi.total_amount ELSE pi.total_amount / NULLIF(pi.exchange_rate_to_usd, 0) END) AS credit_usd,
           'PURCHASE_INVOICE' AS source_type, pi.id AS source_id, pi.document_status AS status, pi.notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM purchase_invoices pi
    WHERE pi.company_id=$${p.value++} AND pi.supplier_id=$${p.value++} AND pi.document_status='CONFIRMED'
    ${dateCondition('pi', 'invoice_date')}

    UNION ALL
    SELECT v.voucher_date AS row_date, v.created_at, 'PAYMENT_VOUCHER' AS type,
           ('سند دفع — ' || CASE COALESCE(v.purpose, 'INVOICE_PAYMENT')
              WHEN 'ADVANCE' THEN 'عربون'
              WHEN 'ADVANCE_REFUND' THEN 'رد عربون'
              WHEN 'COMPENSATION' THEN 'تعويض / عطل وضرر'
              WHEN 'OTHER' THEN 'أخرى'
              ELSE 'دفعة / تسوية فاتورة'
            END) || ${chkSuffix} || ${VOUCHER_CONVERT_SUFFIX} AS type_label,
           v.voucher_no AS document_no, COALESCE(v.description, 'سند دفع مؤكد') || ${chkSuffix} || ${VOUCHER_CONVERT_SUFFIX} AS description,
           v.amount AS debit, 0::numeric AS credit, v.currency_code,
           COALESCE(v.amount_usd, CASE WHEN v.currency_code='USD' THEN v.amount ELSE v.amount / NULLIF(v.exchange_rate_to_usd, 0) END) AS debit_usd,
           0::numeric AS credit_usd,
           'VOUCHER' AS source_type, v.id AS source_id, v.status, v.notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM vouchers v
    WHERE v.company_id=$1 AND v.party_id=$2 AND v.party_type='SUPPLIER' AND v.voucher_type='PAYMENT' AND v.status='CONFIRMED'
    ${dateCondition('v', 'voucher_date')}

    UNION ALL
    SELECT v.voucher_date AS row_date, COALESCE(v.confirmed_at, v.created_at) AS created_at, 'RECEIPT_VOUCHER' AS type,
           ('سند قبض من المورد — ' || CASE COALESCE(v.purpose, 'INVOICE_PAYMENT')
              WHEN 'ADVANCE' THEN 'عربون'
              WHEN 'ADVANCE_REFUND' THEN 'رد عربون'
              WHEN 'COMPENSATION' THEN 'تعويض / عطل وضرر'
              WHEN 'OTHER' THEN 'أخرى'
              ELSE 'دفعة / تسوية فاتورة'
            END) || ${chkSuffix} || ${VOUCHER_CONVERT_SUFFIX} AS type_label,
           v.voucher_no AS document_no, COALESCE(v.description, 'سند قبض مؤكد') || ${chkSuffix} || ${VOUCHER_CONVERT_SUFFIX} AS description,
           0::numeric AS debit, v.amount AS credit, v.currency_code,
           0::numeric AS debit_usd,
           COALESCE(v.amount_usd, CASE WHEN v.currency_code='USD' THEN v.amount ELSE v.amount / NULLIF(v.exchange_rate_to_usd, 0) END) AS credit_usd,
           'VOUCHER' AS source_type, v.id AS source_id, v.status, v.notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM vouchers v
    WHERE v.company_id=$1 AND v.party_id=$2 AND v.party_type='SUPPLIER' AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED'
    ${dateCondition('v', 'voucher_date')}

    UNION ALL
    SELECT r.return_date AS row_date, r.created_at, 'PURCHASE_RETURN' AS type, 'مرتجع شراء' AS type_label,
           r.return_no AS document_no, 'مرتجع شراء مؤكد' AS description,
           r.total_amount AS debit, 0::numeric AS credit, r.currency_code,
           COALESCE(r.total_amount_usd, CASE WHEN r.currency_code='USD' THEN r.total_amount ELSE r.total_amount / NULLIF(r.exchange_rate_to_usd, 0) END) AS debit_usd,
           0::numeric AS credit_usd,
           'RETURN_INVOICE' AS source_type, r.id AS source_id, r.status, r.notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM return_invoices r
    WHERE r.company_id=$1 AND r.supplier_id=$2 AND r.return_type='PURCHASE_RETURN' AND r.status='CONFIRMED'
      AND COALESCE(r.settlement_type, 'CREDIT_BALANCE') <> 'NO_FINANCIAL_EFFECT'
    ${dateCondition('r', 'return_date')}

    UNION ALL
    SELECT je.entry_date AS row_date, je.created_at, 'SUPPLIER_JOURNAL' AS type,
           CASE je.source_type WHEN 'OPENING' THEN 'رصيد افتتاحي' WHEN 'CHECK_FEE' THEN 'رسم ارتجاع شيك' WHEN 'EXTERNAL_JOB_FEE' THEN 'فاتورة مصنعية' WHEN 'EXTERNAL_JOB_FEE_REVERSAL' THEN 'عكس فاتورة مصنعية' WHEN 'EXTERNAL_JOB_FEE_ADJUSTMENT' THEN 'تسوية فاتورة مصنعية' WHEN 'EXTERNAL_COMPENSATION' THEN 'تعويض مصنعية' WHEN 'EXTERNAL_COMPENSATION_REVERSAL' THEN 'عكس تعويض مصنعية' WHEN 'CUSTODY_SETTLEMENT' THEN 'تسوية عهدة' WHEN 'CUSTODY_SETTLEMENT_REVERSAL' THEN 'عكس تسوية عهدة' WHEN 'MANUAL' THEN 'قيد يدوي' ELSE 'تسوية' END AS type_label,
           je.entry_no AS document_no, COALESCE(jl.description, je.description, 'قيد مالي على ذمة المورد') AS description,
           jl.debit AS debit, jl.credit AS credit, jl.currency_code,
           CASE WHEN UPPER(jl.currency_code) = 'USD' THEN jl.debit ELSE jl.debit / NULLIF((SELECT er.exchange_rate_to_usd FROM exchange_rates er WHERE er.company_id = jl.company_id AND UPPER(er.currency_code) = UPPER(jl.currency_code) AND er.is_active = true AND er.exchange_rate_to_usd > 0), 0) END AS debit_usd,
           CASE WHEN UPPER(jl.currency_code) = 'USD' THEN jl.credit ELSE jl.credit / NULLIF((SELECT er.exchange_rate_to_usd FROM exchange_rates er WHERE er.company_id = jl.company_id AND UPPER(er.currency_code) = UPPER(jl.currency_code) AND er.is_active = true AND er.exchange_rate_to_usd > 0), 0) END AS credit_usd,
           je.source_type AS source_type, je.id AS source_id, je.status, je.description AS notes,
           CASE WHEN je.source_type='OPENING' THEN 'OPENING' ELSE 'ACTUAL' END AS origin, NULL::date AS posted_date
    FROM journal_lines jl
    INNER JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id
    WHERE jl.company_id=$1 AND jl.party_id=$2 AND jl.party_type='SUPPLIER'
      AND je.status='POSTED' AND je.source_type IN ('MANUAL', 'OPENING', 'SYSTEM', 'CUSTODY_SETTLEMENT', 'CUSTODY_SETTLEMENT_REVERSAL', 'EXTERNAL_JOB_FEE', 'EXTERNAL_JOB_FEE_REVERSAL', 'EXTERNAL_JOB_FEE_ADJUSTMENT', 'EXTERNAL_COMPENSATION', 'EXTERNAL_COMPENSATION_REVERSAL', 'CHECK_FEE')
    ${dateCondition('je', 'entry_date', 'jl')}

    UNION ALL
    SELECT z.entry_date AS row_date, z.created_at, 'SUPPLIER_JOURNAL' AS type, 'شيك مظهّر مرتجع — إعادة الذمة' AS type_label,
           z.entry_no AS document_no, z.description,
           0::numeric AS debit, z.amount AS credit, z.currency_code, 0::numeric AS debit_usd, COALESCE(z.amount_usd, 0) AS credit_usd,
           'CHECK_RETURN' AS source_type, z.entry_id AS source_id, 'POSTED' AS status, z.description AS notes, 'ACTUAL' AS origin, NULL::date AS posted_date
    FROM (${ENDORSED_RETURNS('SUPPLIER')}) z
    WHERE z.party_id=$2
    ${dateCondition('z', 'entry_date')}
  `;
  return { sql, params };
}

const STATEMENT_ORDER = `ORDER BY row_date ASC, (origin = 'OPENING') DESC, created_at ASC, document_no ASC`;

export type PartyStatementRange = {
  /** أقدم حركة (فعلية أو تاريخية مستوردة) بتاريخها الأصلي — بداية «كامل الفترة». */
  firstMovementDate: string | null;
  /** أقدم قيد افتتاحي (بتاريخه الفعّال). */
  firstOpeningDate: string | null;
  lastMovementDate: string | null;
  fullFrom: string;
  fullTo: string;
  /** العملات التي لها حركات/أرصدة فعلية للطرف (لا تظهر عملة بلا حركة). */
  currencies: string[];
  rowCount: number;
};

async function computeStatementRange(
  kind: PartyKind,
  companyId: string,
  partyId: string,
  opts: { currency?: string; toDate?: string } = {},
): Promise<PartyStatementRange> {
  const today = todayYmd();
  const effectiveTo = opts.toDate ?? today;
  const queryBuilder = kind === 'CUSTOMER' ? customerRowsQuery : supplierRowsQuery;
  const q = queryBuilder('period', { currency: opts.currency, toDate: effectiveTo });
  const r = await getPool().query<{ first_mv: string | null; first_op: string | null; last_mv: string | null; currencies: string[] | null; n: number }>(
    `SELECT min(row_date) FILTER (WHERE origin <> 'OPENING')::text AS first_mv,
            min(row_date) FILTER (WHERE origin = 'OPENING' AND (posted_date IS NULL OR posted_date = row_date))::text AS first_op,
            max(row_date)::text AS last_mv,
            array_remove(array_agg(DISTINCT currency_code), NULL) AS currencies,
            count(*)::int AS n
       FROM (${q.sql}) src`,
    [companyId, partyId, ...q.params],
  );
  const row = r.rows[0];
  const firstMovementDate = row?.first_mv ? toIsoDate(row.first_mv) : null;
  const firstOpeningDate = row?.first_op ? toIsoDate(row.first_op) : null;
  const lastMovementDate = row?.last_mv ? toIsoDate(row.last_mv) : null;
  const fullFrom = [firstMovementDate, firstOpeningDate].filter((d): d is string => Boolean(d)).sort()[0] ?? effectiveTo;
  // N-0244: «كامل الفترة» حتى تاريخ اليوم افتراضياً دون إدراج حركات مستقبلية.
  const fullTo = effectiveTo;
  return {
    firstMovementDate, firstOpeningDate, lastMovementDate,
    fullFrom: fullFrom > fullTo ? fullTo : fullFrom, fullTo,
    currencies: [...(row?.currencies ?? [])].filter(Boolean).sort(),
    rowCount: Number(row?.n ?? 0),
  };
}

export async function getPartyStatementRange(kind: PartyKind, companyId: string, partyId: string, opts: { currency?: string } = {}) {
  const exists = await getPool().query(`SELECT 1 FROM ${kind === 'CUSTOMER' ? 'customers' : 'suppliers'} WHERE id=$1 AND company_id=$2`, [partyId, companyId]);
  if (!exists.rows.length) throw Object.assign(new Error(kind === 'CUSTOMER' ? 'العميل غير موجود' : 'المورد غير موجود'), { code: 'NOT_FOUND' });
  return computeStatementRange(kind, companyId, partyId, opts);
}

/** نطاقات «كامل الفترة» لعدة أطراف (التصدير الجماعي) — تنفيذ تسلسلي باتصال واحد في كل مرة، معزول بالفرع. */
export async function getPartyStatementRanges(kind: PartyKind, companyId: string, partyIds: string[]) {
  const ids = [...new Set(partyIds.filter((x) => /^[0-9a-f-]{36}$/i.test(x)))].slice(0, 1000);
  if (!ids.length) return [];
  const own = await getPool().query<{ id: string }>(
    `SELECT id FROM ${kind === 'CUSTOMER' ? 'customers' : 'suppliers'} WHERE company_id=$1 AND id = ANY($2::uuid[])`, [companyId, ids]);
  const out: Array<PartyStatementRange & { partyId: string }> = [];
  for (const { id } of own.rows) out.push({ partyId: id, ...(await computeStatementRange(kind, companyId, id)) });
  return out;
}

/**
 * C-075: أرصدة الطرف من صفوف الكشف نفسها، بلا أي حد تاريخ (سند تاريخه لاحق يُحسب)، وباتصال المستدعي حتى يرى معاملته.
 * «now» كل ما سُجّل. «after» مثله، أو ما سُجّل حتى لحظة تثبيت السند نفسه (upToVoucher). «before» = «after» بلا أثر السند.
 */
export async function getPartyVoucherBalances(
  db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  kind: PartyKind,
  companyId: string,
  partyId: string,
  opts: { voucherId: string; upToVoucher?: boolean },
): Promise<Array<{ currency: string; before: number; after: number; now: number }>> {
  const q = (kind === 'CUSTOMER' ? customerRowsQuery : supplierRowsQuery)('period', {});
  const v = `$${q.params.length + 3}::uuid`;
  const upTo = `$${q.params.length + 4}::boolean`;
  const effect = kind === 'CUSTOMER' ? 'ROUND(src.debit, 2) - ROUND(src.credit, 2)' : 'ROUND(src.credit, 2) - ROUND(src.debit, 2)';
  const r = await db.query(
    `WITH target AS (SELECT confirmed_at, voucher_no FROM vouchers WHERE id=${v} AND company_id=$1),
     moves AS (
       SELECT UPPER(src.currency_code) AS currency, ${effect} AS effect,
              (src.source_type = 'VOUCHER' AND src.source_id = ${v}) AS own,
              -- الوقت نفسه = معاملة واحدة: الفاتورة قبل سندها، والسندات برقمها
              (NOT ${upTo} OR COALESCE(vv.confirmed_at, src.created_at) < t.confirmed_at
                OR (COALESCE(vv.confirmed_at, src.created_at) = t.confirmed_at AND (vv.id IS NULL OR vv.voucher_no <= t.voucher_no))) AS counted
         FROM (${q.sql}) src
         CROSS JOIN target t
         LEFT JOIN vouchers vv ON src.source_type = 'VOUCHER' AND vv.id = src.source_id AND vv.company_id = $1)
     SELECT currency, COALESCE(SUM(effect), 0)::text AS now,
            COALESCE(SUM(effect) FILTER (WHERE counted), 0)::text AS after,
            COALESCE(SUM(effect) FILTER (WHERE counted AND NOT own), 0)::text AS before
       FROM moves WHERE currency IS NOT NULL GROUP BY currency ORDER BY currency`,
    [companyId, partyId, ...q.params, opts.voucherId, Boolean(opts.upToVoucher)],
  );
  return r.rows.map((x) => ({ currency: String(x.currency), before: roundMoney2(Number(x.before)), after: roundMoney2(Number(x.after)), now: roundMoney2(Number(x.now)) }));
}

async function buildStatement(kind: PartyKind, companyId: string, partyId: string, filtersIn: PartyStatementFilters) {
  const party = kind === 'CUSTOMER' ? await loadCustomer(companyId, partyId) : await loadSupplier(companyId, partyId);
  if (!party) throw Object.assign(new Error(kind === 'CUSTOMER' ? 'العميل غير موجود' : 'المورد غير موجود'), { code: 'NOT_FOUND' });

  let filters: PartyStatementFilters = filtersIn;
  let range: PartyStatementRange | null = null;
  if (filtersIn.periodMode === 'full') {
    range = await computeStatementRange(kind, companyId, partyId, { currency: filtersIn.currency });
    filters = { ...filtersIn, fromDate: range.fullFrom, toDate: filtersIn.toDate || range.fullTo };
  }

  const queryBuilder = kind === 'CUSTOMER' ? customerRowsQuery : supplierRowsQuery;
  const openingQuery = filters.fromDate ? queryBuilder('opening', filters) : null;
  const periodQuery = queryBuilder('period', filters);
  const pool = getPool();

  const openingRows = openingQuery
    ? (
        await pool.query<StatementSourceRow>(
          `SELECT * FROM (${openingQuery.sql}) src ${STATEMENT_ORDER}`,
          [companyId, partyId, ...openingQuery.params],
        )
      ).rows
    : [];
  const periodRows = (
    await pool.query<StatementSourceRow>(
      `SELECT * FROM (${periodQuery.sql}) src ${STATEMENT_ORDER}`,
      [companyId, partyId, ...periodQuery.params],
    )
  ).rows;

  const applyBalance = (balance: number, debit: number, credit: number) =>
    roundMoney2(kind === 'CUSTOMER' ? balance + debit - credit : balance + credit - debit);

  // سياسة العملات (بشير) — البند 2: عند تحديد عملة واحدة صريحة (filters.currency)،
  // كل الصفوف المُعادة بالفعل من نفس تلك العملة فقط (الشرط مطبَّق بـ
  // customerRowsQuery/supplierRowsQuery أعلاه) — فالرصيد يُحسَب من القيم
  // الأصلية (debit/credit) لا المُحوَّلة للدولار (debit_usd/credit_usd)، فيعكس
  // مديونية العميل بعملتها الحقيقية دون أي تحويل ضمني. بلا تحديد عملة (الوضع
  // الافتراضي الحالي، المُستخدَم فعلاً بـTASK 004/006) — السلوك الحالي يبقى
  // بلا أي تغيير: جمع موحَّد بالدولار عبر كل العملات المختلطة.
  const useOriginalCurrency = Boolean(filters.currency);

  if (!useOriginalCurrency) {
    const missing = [...openingRows, ...periodRows].filter(
      (r) => String(r.currency_code || '').toUpperCase() !== 'USD' && (r.debit_usd == null || r.credit_usd == null),
    );
    if (missing.length) {
      const currencies = [...new Set(missing.map((r) => String(r.currency_code || '').toUpperCase()))].join('، ');
      const docs = missing.slice(0, 5).map((r) => r.document_no).join('، ');
      throw Object.assign(
        new Error(`يتعذر توحيد الكشف بعملة USD لعدم وجود سعر صرف فعّال للعملة (${currencies}) — المستندات: ${docs}`),
        { code: 'MISSING_EXCHANGE_RATE', statusCode: 400 },
      );
    }
  }

  let openingBalance = 0;
  openingRows.forEach((row) => {
    const { debit: d, credit: c } = pickStatementRowAmounts(row, useOriginalCurrency);
    openingBalance = applyBalance(openingBalance, d, c);
  });

  let running = openingBalance;
  let totalDebit = 0;
  let totalCredit = 0;
  const rows = periodRows.map((row) => {
    const debitOriginal = roundMoney2(Number(row.debit));
    const creditOriginal = roundMoney2(Number(row.credit));
    const { debit, credit } = pickStatementRowAmounts(row, useOriginalCurrency);
    totalDebit = roundMoney2(totalDebit + debit);
    totalCredit = roundMoney2(totalCredit + credit);
    running = applyBalance(running, debit, credit);
    return {
      date: toIsoDate(row.row_date),
      type: row.type,
      typeLabel: row.type_label,
      documentNo: row.document_no,
      entryNo: undefined as string | undefined,
      description: row.description,
      debit,
      credit,
      balance: running,
      debitOriginal,
      creditOriginal,
      currency: row.currency_code,
      sourceType: row.source_type,
      sourceId: row.source_id,
      status: row.status,
      notes: row.notes,
      origin: row.origin,
      postedDate: row.posted_date ? toIsoDate(row.posted_date) : null,
    };
  });

  // N-0248/N-0320: دفعة ارتجعت شيكاتها كلها (أو شيك محصّل بلا سند ثم ارتجع) تُستبعد من «آخر دفعة».
  {
    const paymentType = kind === 'CUSTOMER' ? 'RECEIPT_VOUCHER' : 'PAYMENT_VOUCHER';
    const isVoucher = (r: { sourceType: string; type: string }) => r.sourceType === 'VOUCHER' && r.type === paymentType;
    const isCollection = (r: { type: string }) => r.type === 'CHECK_COLLECTION';
    const voucherIds = rows.filter(isVoucher).map((r) => r.sourceId);
    const checkIds = rows.filter(isCollection).map((r) => r.sourceId);
    if (voucherIds.length || checkIds.length) {
      const returned = new Set((await pool.query<{ id: string }>(
        `SELECT v.id FROM vouchers v WHERE v.company_id=$1 AND v.id = ANY($2::uuid[]) AND ${VOUCHER_FULLY_RETURNED('v')}
         UNION ALL
         SELECT c.id FROM checks c WHERE c.company_id=$1 AND c.id = ANY($3::uuid[]) AND c.status='RETURNED'`,
        [companyId, voucherIds, checkIds],
      )).rows.map((x) => x.id));
      for (const r of rows) {
        if ((isVoucher(r) || isCollection(r)) && returned.has(r.sourceId)) (r as Record<string, unknown>).isReturnedCheckReceipt = true;
      }
    }
  }

  // فاتورة المصنعية تُعرف برقمها لا برقم قيدها. يُبدَّل بعد الترتيب والأرصدة فلا يتغير أي منهما، ورقم القيد يبقى في entryNo.
  if (kind === 'SUPPLIER') {
    const entryIds = rows.filter((r) => r.sourceType === 'EXTERNAL_JOB_FEE').map((r) => r.sourceId);
    if (entryIds.length) {
      const numbers = new Map((await pool.query<{ id: string; invoice_no: string }>(
        `SELECT je.id, i.invoice_no FROM journal_entries je JOIN external_service_invoices i ON i.id = je.source_id AND i.company_id = je.company_id
          WHERE je.company_id=$1 AND je.id = ANY($2::uuid[])`, [companyId, entryIds])).rows.map((x) => [x.id, x.invoice_no]));
      for (const r of rows) {
        const invoiceNo = r.sourceType === 'EXTERNAL_JOB_FEE' ? numbers.get(r.sourceId) : undefined;
        if (invoiceNo) { r.entryNo = r.documentNo; r.documentNo = invoiceNo; }
      }
    }
  }

  // تفاصيل الشيكات المظهّرة داخل سندات الدفع للمورد: رقم الشيك، البنك، القيمة، الاستحقاق، العميل مصدر الشيك، تاريخ التسليم، والحالة.
  if (kind === 'SUPPLIER') {
    const vIds = rows.filter((r) => r.sourceType === 'VOUCHER' && r.type === 'PAYMENT_VOUCHER').map((r) => r.sourceId);
    if (vIds.length) {
      const cq = await pool.query<{ voucher_id: string; check_no: string; bank_name: string; amount: string; due_date: string; status: string; customer_name: string | null; delivery_date: string }>(
        `SELECT vl.voucher_id, c.check_no, c.bank_name, vl.amount::text AS amount, c.due_date::text AS due_date, c.status, c.party_name AS customer_name, v.voucher_date::text AS delivery_date
           FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id JOIN checks c ON c.id = vl.check_id AND c.company_id = vl.company_id
          WHERE vl.company_id=$1 AND vl.voucher_id = ANY($2::uuid[]) ORDER BY c.due_date, c.check_no`, [companyId, vIds]);
      const byV = new Map<string, Array<Record<string, unknown>>>();
      for (const x of cq.rows) (byV.get(x.voucher_id) ?? byV.set(x.voucher_id, []).get(x.voucher_id)!).push({
        checkNo: x.check_no, bankName: x.bank_name, amount: Number(x.amount), dueDate: x.due_date.slice(0, 10), status: x.status, customerName: x.customer_name, deliveryDate: x.delivery_date.slice(0, 10) });
      for (const r of rows) { const d = byV.get(r.sourceId); if (d) (r as Record<string, unknown>).cheques = d; }
    }
  }

  // شيكات قيد التحصيل / الصرف: مخصومة عند الاستلام/الصرف وفق السياسة المعتمدة (CHEQUE_POLICY_V2) ولا يُعاد خصمها عند التحصيل.
  // N-0244: تشمل الشيكات المستلمة من العملاء (RECEIPT) والصادرة للموردين (PAYMENT) بحالتها كما كانت بتاريخ نهاية الفترة.
  let pendingChecks: PendingCheckRow[] = [];
  {
    const voucherType = kind === 'CUSTOMER' ? 'RECEIPT' : 'PAYMENT';
    const pendParams: unknown[] = [companyId, partyId, voucherType];
    let pendCond = '';
    let statusCond = `c.status IN ('RECEIVED','DEPOSITED','PAID_OUT')`;
    let statusExpr = `c.status`;
    if (filters.toDate) {
      pendParams.push(filters.toDate);
      const toP = `$${pendParams.length}::date`;
      pendCond += ` AND v.voucher_date <= ${toP}`;
      statusCond = `(c.status IN ('RECEIVED','DEPOSITED','PAID_OUT') OR (c.status IN ('CLEARED','RETURNED') AND COALESCE((SELECT min(h.changed_at)::date FROM check_status_history h WHERE h.check_id = c.id AND h.to_status IN ('CLEARED','RETURNED')), c.updated_at::date) > ${toP}))`;
      statusExpr = checkStatusAsOfExpr(toP);
    }
    if (filters.currency) { pendParams.push(filters.currency); pendCond += ` AND v.currency_code = $${pendParams.length}`; }
    const pend = await pool.query<{ check_id: string; check_no: string; bank_name: string; due_date: string; status: string; voucher_no: string; currency_code: string; amount: string; amount_usd: string }>(
      `SELECT c.id AS check_id, c.check_no, c.bank_name, c.due_date::text AS due_date, ${statusExpr} AS status, v.voucher_no, v.currency_code,
              vl.amount::text AS amount,
              COALESCE(vl.amount_usd, CASE WHEN v.currency_code='USD' THEN vl.amount ELSE vl.amount / NULLIF(v.exchange_rate_to_usd, 0) END)::text AS amount_usd
         FROM voucher_lines vl
         JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
         JOIN checks c ON c.id = vl.check_id AND c.company_id = vl.company_id
        WHERE v.company_id=$1 AND v.party_id=$2 AND v.party_type='${kind}' AND v.voucher_type=$3
          AND v.status='CONFIRMED' AND ${statusCond}${pendCond}
        ORDER BY c.due_date ASC, c.check_no ASC`,
      pendParams,
    );
    pendingChecks = pend.rows.map((r) => ({
      checkId: r.check_id, checkNo: r.check_no, bankName: r.bank_name, dueDate: r.due_date.slice(0, 10), status: r.status,
      voucherNo: r.voucher_no, currency: r.currency_code, amount: Number(r.amount), amountUsd: Number(r.amount_usd),
    }));
  }
  const pendingChecksTotal = pendingChecks.reduce((s, c) => s + (useOriginalCurrency ? c.amount : c.amountUsd), 0);

  return {
    [kind === 'CUSTOMER' ? 'customer' : 'supplier']: party,
    period: {
      from: filters.fromDate || null,
      to: filters.toDate || null,
      mode: filtersIn.periodMode ?? 'custom',
      firstMovementDate: range?.firstMovementDate ?? null,
      lastMovementDate: range?.lastMovementDate ?? null,
    },
    openingBalance,
    rows,
    totals: {
      debit: totalDebit,
      credit: totalCredit,
      closingBalance: running,
      pendingChecksTotal,
      // للعميل فقط: إجمالي التعرض المالي = الرصيد الحالي + الشيكات غير المحصّلة (لا خصم مزدوج).
      expectedBalance: kind === 'CUSTOMER' ? running + pendingChecksTotal : running,
    },
    pendingChecks,
  };
}

export async function getCustomerStatement(companyId: string, customerId: string, filters: PartyStatementFilters) {
  return buildStatement('CUSTOMER', companyId, customerId, filters);
}

export async function getSupplierStatement(companyId: string, supplierId: string, filters: PartyStatementFilters) {
  return buildStatement('SUPPLIER', companyId, supplierId, filters);
}

export type PartyStatementByCurrency = Awaited<ReturnType<typeof buildStatement>>;

/**
 * سياسة العملات (بشير) — البند 2: رصيد مستقل لكل عملة فعلية للعميل/المورّد،
 * دون جمعها ببعضها. لا يُعدِّل buildStatement الحالية (تبقى بسلوكها الحالي
 * تماماً — المُستخدَمة فعلياً بـTASK 004/006) — يستدعيها مرة واحدة أولاً
 * بلا فلتر عملة لاستخراج قائمة العملات الفعلية المُستخدَمة فعلياً (من
 * `rows[].currency` المُعادة أصلاً، لا استعلام إضافي جديد)، ثم مرة واحدة
 * لكل عملة فعلية بتفعيل filters.currency (فيُستخدَم مسار القيم الأصلية
 * المُضاف أعلاه تلقائياً). N+1 استدعاء صغير (عدد عملات العميل، عملياً 1-3)
 * — مقبول تماماً لحجم بيانات كشف حساب فرد واحد، ويتجنّب إعادة كتابة
 * استعلام UNION المُعقَّد لتجميع "GROUP BY عملة" بالخادم مباشرة.
 */
async function buildStatementByCurrency(
  kind: PartyKind,
  companyId: string,
  partyId: string,
  filtersIn: Omit<PartyStatementFilters, 'currency'>,
): Promise<{
  customer?: unknown;
  supplier?: unknown;
  period: PartyStatementByCurrency['period'];
  byCurrency: Array<{
    currency: string;
    openingBalance: number;
    rows: PartyStatementByCurrency['rows'];
    totals: PartyStatementByCurrency['totals'];
    pendingChecks: PendingCheckRow[];
  }>;
}> {
  // N-0244: فترة موحّدة لكل العملات (كامل الفترة = أقدم حركة للطرف بأي عملة حتى اليوم)،
  // والعملات = كل عملة لها حركة حتى نهاية الفترة (ومنها عملة لها رصيد افتتاحي فقط دون حركة داخل الفترة).
  let filters: Omit<PartyStatementFilters, 'currency'> = { ...filtersIn, periodMode: undefined };
  const exists = await getPool().query(`SELECT 1 FROM ${kind === 'CUSTOMER' ? 'customers' : 'suppliers'} WHERE id=$1 AND company_id=$2`, [partyId, companyId]);
  if (!exists.rows.length) throw Object.assign(new Error(kind === 'CUSTOMER' ? 'العميل غير موجود' : 'المورد غير موجود'), { code: 'NOT_FOUND' });
  const overall = await computeStatementRange(kind, companyId, partyId, { toDate: filtersIn.toDate || undefined });
  if (filtersIn.periodMode === 'full') filters = { ...filters, fromDate: overall.fullFrom, toDate: filtersIn.toDate || overall.fullTo };

  const byCurrency: Awaited<ReturnType<typeof buildStatementByCurrency>>['byCurrency'] = [];
  let partyInfo: { customer?: unknown; supplier?: unknown } = {};
  // تسلسلياً (لا Promise.all) حتى لا يستهلك طلب واحد عدة اتصالات من المجمّع
  for (const currency of overall.currencies) {
    const scoped = await buildStatement(kind, companyId, partyId, { ...filters, currency });
    partyInfo = { customer: (scoped as { customer?: unknown }).customer, supplier: (scoped as { supplier?: unknown }).supplier };
    if (!scoped.rows.length && Math.abs(scoped.openingBalance) < 0.005 && !scoped.pendingChecks.length) continue;
    byCurrency.push({ currency, openingBalance: scoped.openingBalance, rows: scoped.rows, totals: scoped.totals, pendingChecks: scoped.pendingChecks });
  }
  if (!partyInfo.customer && !partyInfo.supplier) {
    const party = kind === 'CUSTOMER' ? await loadCustomer(companyId, partyId) : await loadSupplier(companyId, partyId);
    partyInfo = kind === 'CUSTOMER' ? { customer: party } : { supplier: party };
  }

  return {
    ...partyInfo,
    period: {
      from: filters.fromDate || null,
      to: filters.toDate || null,
      mode: filtersIn.periodMode ?? 'custom',
      firstMovementDate: overall.firstMovementDate,
      lastMovementDate: overall.lastMovementDate,
    },
    byCurrency,
  };
}

export async function getCustomerStatementByCurrency(
  companyId: string,
  customerId: string,
  filters: Omit<PartyStatementFilters, 'currency'>,
) {
  return buildStatementByCurrency('CUSTOMER', companyId, customerId, filters);
}

export async function getSupplierStatementByCurrency(
  companyId: string,
  supplierId: string,
  filters: Omit<PartyStatementFilters, 'currency'>,
) {
  return buildStatementByCurrency('SUPPLIER', companyId, supplierId, filters);
}
