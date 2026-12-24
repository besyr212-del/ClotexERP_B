import type { PoolClient } from 'pg';
import type { PartyType } from './partyActivityLogService.js';
import type {
  PartyAuditAmountKind,
  PartyAuditCategoryGroup,
  PartyAuditFilterOptions,
  PartyAuditKpiKey,
  PartyAuditLogRow,
  PartyAuditQueryFilters,
  PartyAuditSortBy,
  PartyAuditSummary,
} from './partyAuditLogService.js';
import {
  ACTIVITY_LABELS_AR,
  STATUS_LABELS_AR,
  labelForActivity,
  labelForStatus,
  redactRowForNonFinancialViewer,
  resolvePartyAuditTargetPath,
} from './partyAuditLogService.js';

const FIN_TYPES_SQL_LIST = [
  'OPENING_BALANCE_POSTED',
  'OPENING_BALANCE_VOIDED',
  'OPENING_BALANCE_IMPORT',
  'LEGACY_STATEMENT_IMPORT',
  'STATEMENT_IMPORT',
  'INVOICE_CREATED',
  'INVOICE_DRAFT_UPDATED',
  'INVOICE_CONFIRMED',
  'INVOICE_CONFIRMED_UPDATED',
  'INVOICE_VOIDED',
  'INVOICE_DRAFT_DELETED',
  'PRICE_EDIT',
  'CUSTOMER_DISCOUNT',
  'CUSTOMER_DISCOUNT_CANCELLED',
  'VOUCHER_CREATED',
  'VOUCHER_UPDATED',
  'VOUCHER_CONFIRMED',
  'PAYMENT',
  'VOUCHER_CANCELLED',
  'RETURN_CREATED',
  'RETURN_UPDATED',
  'RETURN_CONFIRMED',
  'RETURN',
  'RETURN_CANCELLED',
  'RETURN_INVOICE_REVERSAL',
  'CHECK_CREATED',
  'CHECK_DEPOSITED',
  'CHECK_CLEARED',
  'CHECK_RETURNED',
  'CHECK_REPLACED',
  'CHECK_ENDORSED',
  'CHECK_CANCELLED',
  'EXTERNAL_JOB_FEE_POSTED',
  'SERVICE_INVOICE_POSTED',
  'SERVICE_INVOICE_REVISED',
  'SERVICE_INVOICE_VOIDED',
  'BILLING_SERVICE_ADDED',
] as const;

const MOD_TYPES_SQL_LIST = [
  'PARTY_UPDATED',
  'UPDATED',
  'CATEGORY_CHANGED',
  'SALES_REP_CHANGED',
  'PARTY_PROFILE',
  'CUSTOMER_ORDER_TOLERANCE',
  'INVOICE_DRAFT_UPDATED',
  'INVOICE_CONFIRMED_UPDATED',
  'PRICE_EDIT',
  'VOUCHER_UPDATED',
  'RETURN_UPDATED',
  'CHECK_REPLACED',
  'CHECK_BENEFICIARY_EDITED',
  'LOCATION_UPDATED',
  'EXTERNAL_JOB_EDITED',
  'SERVICE_INVOICE_REVISED',
] as const;

const CANCEL_TYPES_SQL_LIST = [
  'INVOICE_VOIDED',
  'VOUCHER_CANCELLED',
  'RETURN_CREATED',
  'RETURN_CONFIRMED',
  'RETURN',
  'RETURN_CANCELLED',
  'RETURN_INVOICE_REVERSAL',
  'CUSTOMER_DISCOUNT_CANCELLED',
  'OPENING_BALANCE_VOIDED',
  'CHECK_RETURNED',
  'CHECK_CANCELLED',
  'SERVICE_INVOICE_VOIDED',
  'EXTERNAL_JOB_VOIDED',
] as const;

const DEL_TYPES_SQL_LIST = [
  'PARTY_DELETED',
  'PARTY_DEACTIVATED',
  'INVOICE_DRAFT_DELETED',
  'LOCATION_REMOVED',
  'ATTACHMENT_REMOVED',
] as const;

const NON_FIN_ADMIN_DESC_SQL_LIST = [
  'PARTY_CREATED',
  'PARTY_UPDATED',
  'PARTY_ACTIVATED',
  'PARTY_DEACTIVATED',
  'PARTY_DELETED',
  'CATEGORY_CHANGED',
  'SALES_REP_CHANGED',
  'NOTE',
  'LOCATION_ADDED',
  'LOCATION_UPDATED',
  'LOCATION_REMOVED',
  'ATTACHMENT_ADDED',
  'ATTACHMENT_REMOVED',
  'CUSTOMER_ORDER_TOLERANCE',
  'CHECK_BENEFICIARY_EDITED',
  'EXTERNAL_JOB_CREATED',
  'EXTERNAL_JOB_CONFIRMED',
  'EXTERNAL_JOB_EDITED',
  'EXTERNAL_JOB_VOIDED',
] as const;

const RETURN_TYPES_SQL_LIST = [
  'RETURN_CREATED',
  'RETURN_UPDATED',
  'RETURN_CONFIRMED',
  'RETURN',
  'RETURN_CANCELLED',
  'RETURN_INVOICE_REVERSAL',
] as const;

const FIN_TYPES_SET = new Set<string>(FIN_TYPES_SQL_LIST);
const MOD_TYPES_SET = new Set<string>(MOD_TYPES_SQL_LIST);
const CANCEL_TYPES_SET = new Set<string>(CANCEL_TYPES_SQL_LIST);
const DEL_TYPES_SET = new Set<string>(DEL_TYPES_SQL_LIST);
const RETURN_TYPES_SET = new Set<string>(RETURN_TYPES_SQL_LIST);
const NON_FIN_ADMIN_DESC_SET = new Set<string>(NON_FIN_ADMIN_DESC_SQL_LIST);

// يطابق containsFinancialText في partyAuditLogService.ts تماماً (بتوافق POSIX regex لـ PostgreSQL)
const PG_FINANCIAL_TEXT_RE =
  '(\\y(USD|EGP|TRY|SYP|EUR|SAR|AED|GBP|TL|LE)\\y|دولار|جنيه|ليرة|يورو|ريال|درهم|مبلغ|رصيد|سعر|تكلفة|إجمالي|خصم|حسم|مدفوع|متبقي|شيك|ضريبة|سداد|دفعة|مستحق|دائن|مدين|سقف|ائتمان|أجرة|أجور|بانتظار التسعير|PENDING_PRICING|[$€£₺]|[0-9]+([.,][0-9]+)?[[:space:]]*%)';

const PG_FINANCIAL_JSONB_RE =
  '(\\y(USD|EGP|TRY|SYP|EUR|SAR|AED|GBP|TL|LE)\\y|دولار|جنيه|ليرة|يورو|ريال|درهم|مبلغ|رصيد|سعر|تكلفة|إجمالي|خصم|حسم|مدفوع|متبقي|شيك|ضريبة|سداد|دفعة|مستحق|دائن|مدين|سقف|ائتمان|أجرة|أجور|بانتظار التسعير|PENDING_PRICING|pricingStatus|amountKind|amount|price|cost|limit|balance|currency|rate|total|debit|credit|tax|discount|delta|paid|remaining|subtotal|fee|net|gross|promised|cashbox|settlement|payment|money|value|wage)';

function sqlQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function sqlInList(items: readonly string[]): string {
  return items.map(sqlQuote).join(',');
}

function buildSqlCaseActivityLabel(actExpr: string): string {
  const lit = /^'([A-Z0-9_]+)'$/.exec(actExpr.trim());
  if (lit) return sqlQuote(labelForActivity(lit[1]));
  const entries = Object.entries(ACTIVITY_LABELS_AR)
    .map(([k, v]) => `WHEN ${sqlQuote(k)} THEN ${sqlQuote(v)}`)
    .join(' ');
  return `CASE ${actExpr} ${entries} ELSE ${actExpr} END`;
}

function buildSqlCaseStatusLabel(stExpr: string): string {
  const lit = /^'([A-Z0-9_]+)'$/.exec(stExpr.trim());
  if (lit) return sqlQuote(labelForStatus(lit[1]));
  const entries = Object.entries(STATUS_LABELS_AR)
    .map(([k, v]) => `WHEN ${sqlQuote(k)} THEN ${sqlQuote(v)}`)
    .join(' ');
  return `CASE ${stExpr} ${entries} ELSE ${stExpr} END`;
}

export function resolveUtcDateBounds(filters: PartyAuditQueryFilters): {
  fromTs: string | null;
  toExclusiveTs: string | null;
} {
  const today = new Date().toISOString().slice(0, 10);
  let fromYmd: string | null = null;
  let toYmd: string | null = null;

  if (filters.dateFrom || filters.dateTo || !filters.period || filters.period === 'custom' || filters.period === 'all') {
    fromYmd = filters.dateFrom?.slice(0, 10) || null;
    toYmd = filters.dateTo?.slice(0, 10) || null;
  } else {
    const d = new Date(`${today}T00:00:00.000Z`);
    if (filters.period === 'today') {
      fromYmd = today;
      toYmd = today;
    } else if (filters.period === 'week' || filters.period === '7d') {
      d.setUTCDate(d.getUTCDate() - 6);
      fromYmd = d.toISOString().slice(0, 10);
      toYmd = today;
    } else if (filters.period === '30d') {
      d.setUTCDate(d.getUTCDate() - 29);
      fromYmd = d.toISOString().slice(0, 10);
      toYmd = today;
    } else if (filters.period === 'month') {
      fromYmd = `${today.slice(0, 7)}-01`;
      toYmd = today;
    }
  }

  let fromTs: string | null = null;
  let toExclusiveTs: string | null = null;
  if (fromYmd && /^\d{4}-\d{2}-\d{2}$/.test(fromYmd)) {
    fromTs = `${fromYmd}T00:00:00.000Z`;
  }
  if (toYmd && /^\d{4}-\d{2}-\d{2}$/.test(toYmd)) {
    const dt = new Date(`${toYmd}T00:00:00.000Z`);
    dt.setUTCDate(dt.getUTCDate() + 1);
    toExclusiveTs = dt.toISOString();
  }
  return { fromTs, toExclusiveTs };
}

class ParamBuilder {
  private readonly list: unknown[];
  constructor(initial: unknown[]) {
    this.list = [...initial];
  }
  add(val: unknown): string {
    this.list.push(val);
    return `$${this.list.length}`;
  }
  values(): unknown[] {
    return this.list;
  }
}

type ArmMode = 'LIST' | 'AGG';

type ArmDef = {
  key: string;
  sides: readonly PartyType[];
  staticCategory: PartyAuditCategoryGroup | null;
  staticActivityTypes: readonly string[] | null;
  staticStatuses: readonly string[] | null;
  hasAmountAlwaysNull: boolean;
  /** ترتيب ثابت على تعبير event_at الفعلي لهذا الذراع */
  orderEventAtExpr: string;
  build: (ctx: BuildContext) => ArmSqlParts;
};

type ArmSqlParts = {
  fromSql: string;
  baseWhere: string;
  /** تعبير timestamptz للحدث */
  eventAtExpr: string;
  rowIdExpr: string;
  eventKeyExpr: string;
  partyIdExpr: string;
  partyNameExpr: string;
  partyCodeExpr: string;
  partyPhoneExpr: string;
  partyDeletedExpr: string;
  salesRepIdExpr: string;
  salesRepNameExpr: string;
  activityTypeExpr: string;
  categoryGroupExpr: string;
  referenceTypeExpr: string;
  referenceIdExpr: string;
  referenceNoExpr: string;
  statusExpr: string;
  amountExpr: string;
  amountKindExpr?: string;
  currencyExpr: string;
  financialDeltaExpr: string;
  actorUserIdExpr: string;
  actorNameExpr: string;
  approverUserIdExpr: string;
  approverNameExpr: string;
  reasonExpr: string;
  descriptionExpr: string;
  sourceExpr: string;
  sourcePkExpr: string;
  /** عند !canSeeCost، هل قد يحتوي الحدث قبل/بعد أو ملاحظات مالية داخل JSONB؟ */
  extraFinancialLeakSql?: () => string;
};

export type SearchTokenPreResolved = {
  raw: string;
  like: string;
  matchedUserIds: string[];
  matchedRepIds: string[];
  matchedPartyDirectIds: string[];
  matchedPartyViaRepIds: string[];
  matchedActCodes: string[];
  matchedStatusCodes: string[];
  matchesRedactedLiteral: boolean;
  matchesRefPrefixLiteral: boolean;
};

export type SearchPreResolved = {
  raw: string;
  like: string;
  hasWhitespace: boolean;
  phraseMatchedUserIds: string[];
  phraseMatchedRepIds: string[];
  phraseMatchedPartyDirectIds: string[];
  phraseMatchedPartyViaRepIds: string[];
  phraseMatchedActCodes: string[];
  phraseMatchedStatusCodes: string[];
  phraseMatchesRedactedLiteral: boolean;
  phraseMatchesRefPrefixLiteral: boolean;
  tokens: SearchTokenPreResolved[];
};

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function matchStaticLabels(rawLower: string): {
  matchedActCodes: string[];
  matchedStatusCodes: string[];
  matchesRedactedLiteral: boolean;
  matchesRefPrefixLiteral: boolean;
} {
  const matchedActCodes: string[] = [];
  for (const [code, labelAr] of Object.entries(ACTIVITY_LABELS_AR)) {
    if (labelAr.toLowerCase().includes(rawLower) || code.toLowerCase().includes(rawLower)) {
      matchedActCodes.push(code);
    }
  }
  const matchedStatusCodes: string[] = [];
  for (const [code, labelAr] of Object.entries(STATUS_LABELS_AR)) {
    if (labelAr.toLowerCase().includes(rawLower) || code.toLowerCase().includes(rawLower)) {
      matchedStatusCodes.push(code);
    }
  }
  const matchesRedactedLiteral = '(التفاصيل المالية محجوبة حسب الصلاحية)'.toLowerCase().includes(rawLower);
  const matchesRefPrefixLiteral = '— مرجع: '.toLowerCase().includes(rawLower);
  return { matchedActCodes, matchedStatusCodes, matchesRedactedLiteral, matchesRefPrefixLiteral };
}

export async function preResolveSearchContext(
  client: PoolClient,
  companyId: string,
  partyType: PartyType,
  rawSearch: string,
): Promise<SearchPreResolved | null> {
  const trimmed = rawSearch.trim().toLowerCase();
  if (!trimmed) return null;

  const hasWhitespace = /\s/.test(trimmed);
  const wordList = hasWhitespace
    ? Array.from(new Set(trimmed.split(/\s+/).filter(Boolean)))
    : [trimmed];
  const phraseLike = `%${escapeSqlLike(trimmed)}%`;
  const patterns = hasWhitespace
    ? [phraseLike, ...wordList.map((w) => `%${escapeSqlLike(w)}%`)]
    : [phraseLike];

  const isCust = partyType === 'CUSTOMER';
  const pTbl = isCust ? 'customers' : 'suppliers';

  // استعلام سريع جداً (أقل من 1ms) لجلب معرفات المستخدمين والمناديب والأطراف المطابقة دون ربط 100 ألف صف
  const sql = isCust
    ? `
      WITH pats AS (
        SELECT idx::int AS idx, pat
        FROM unnest($2::text[]) WITH ORDINALITY AS t(pat, idx)
      ),
      rep_hits AS (
        SELECT p.idx, sr.id
        FROM sales_reps sr
        JOIN pats p ON LOWER(COALESCE(sr.full_name, '')) LIKE p.pat
        WHERE sr.company_id = $1
      )
      SELECT 'U'::text AS kind, p.idx, u.id
      FROM users u
      JOIN pats p ON LOWER(COALESCE(u.full_name, '') || ' ' || COALESCE(u.username, '')) LIKE p.pat
      UNION ALL
      SELECT 'R'::text AS kind, r.idx, r.id
      FROM rep_hits r
      UNION ALL
      SELECT 'P'::text AS kind, p.idx, c.id
      FROM ${pTbl} c
      JOIN pats p ON LOWER(COALESCE(c.name, '') || ' ' || COALESCE(c.code, '') || ' ' || COALESCE(c.phone, '')) LIKE p.pat
      WHERE c.company_id = $1
      UNION ALL
      SELECT 'PR'::text AS kind, r.idx, c.id
      FROM customers c
      JOIN rep_hits r ON c.sales_rep_id = r.id
      WHERE c.company_id = $1
    `
    : `
      WITH pats AS (
        SELECT idx::int AS idx, pat
        FROM unnest($2::text[]) WITH ORDINALITY AS t(pat, idx)
      )
      SELECT 'U'::text AS kind, p.idx, u.id
      FROM users u
      JOIN pats p ON LOWER(COALESCE(u.full_name, '') || ' ' || COALESCE(u.username, '')) LIKE p.pat
      UNION ALL
      SELECT 'P'::text AS kind, p.idx, s.id
      FROM ${pTbl} s
      JOIN pats p ON LOWER(COALESCE(s.name, '') || ' ' || COALESCE(s.code, '') || ' ' || COALESCE(s.phone, '')) LIKE p.pat
      WHERE s.company_id = $1
    `;

  const res = await client.query<{ kind: string; idx: number; id: string }>(sql, [companyId, patterns]);

  const byIdx = new Map<number, { u: string[]; r: string[]; p: string[]; pr: string[] }>();
  for (let i = 1; i <= patterns.length; i += 1) {
    byIdx.set(i, { u: [], r: [], p: [], pr: [] });
  }
  for (const row of res.rows) {
    const bucket = byIdx.get(row.idx);
    if (!bucket) continue;
    if (row.kind === 'U') bucket.u.push(row.id);
    else if (row.kind === 'R') bucket.r.push(row.id);
    else if (row.kind === 'P') bucket.p.push(row.id);
    else if (row.kind === 'PR') bucket.pr.push(row.id);
  }

  const phraseBucket = byIdx.get(1)!;
  const phraseLabels = matchStaticLabels(trimmed);

  const tokens: SearchTokenPreResolved[] = wordList.map((w, i) => {
    const patIdx = hasWhitespace ? i + 2 : 1;
    const b = byIdx.get(patIdx)!;
    const labels = hasWhitespace ? matchStaticLabels(w) : phraseLabels;
    return {
      raw: w,
      like: patterns[patIdx - 1],
      matchedUserIds: b.u,
      matchedRepIds: b.r,
      matchedPartyDirectIds: b.p,
      matchedPartyViaRepIds: b.pr,
      ...labels,
    };
  });

  return {
    raw: trimmed,
    like: phraseLike,
    hasWhitespace,
    phraseMatchedUserIds: phraseBucket.u,
    phraseMatchedRepIds: phraseBucket.r,
    phraseMatchedPartyDirectIds: phraseBucket.p,
    phraseMatchedPartyViaRepIds: phraseBucket.pr,
    phraseMatchedActCodes: phraseLabels.matchedActCodes,
    phraseMatchedStatusCodes: phraseLabels.matchedStatusCodes,
    phraseMatchesRedactedLiteral: phraseLabels.matchesRedactedLiteral,
    phraseMatchesRefPrefixLiteral: phraseLabels.matchesRefPrefixLiteral,
    tokens,
  };
}

type BuildContext = {
  partyType: PartyType;
  isCust: boolean;
  mode: ArmMode;
  needPartyJoins: boolean;
  needUserJoins: boolean;
  needSalesRepFilter: boolean;
  canSeeCost: boolean;
  hasSearch: boolean;
  useSuppCtes: boolean;
  searchCtx: SearchPreResolved | null;
  pCompanyId: string; // $1
  pPartyType: string; // $2
  pEntityType: string; // $3
  pb: ParamBuilder;
  pFromTs: string | null;
  pToExTs: string | null;
  pPartyId: string | null;
  pSalesRepId: string | null;
  salesRepUnassigned: boolean;
  pActorUserId: string | null;
  pCategoryGroup: string | null;
  pActivityTypes: string | null;
  pStatuses: string | null;
  pCurrencyCode: string | null;
  pAmountMin: string | null;
  pAmountMax: string | null;
  kpiFilter: PartyAuditKpiKey | undefined;
  pSearchLike: string | null;
  getFinRegex: () => string;
  getFinJsonbRegex: () => string;
};

const AUDIT_UNIFIED_ACT_EXPR = `CASE UPPER(BTRIM(COALESCE(NULLIF(BTRIM(al.details->>'activityType'), ''), al.action, 'PARTY_UPDATED')))
  WHEN 'CREATED' THEN 'PARTY_CREATED'
  WHEN 'UPDATED' THEN 'PARTY_UPDATED'
  WHEN 'RETURN' THEN 'RETURN_CONFIRMED'
  WHEN 'RETURN_INVOICE_REVERSAL' THEN 'RETURN_CANCELLED'
  WHEN 'CUSTOMER_DISCOUNT_CANCEL' THEN 'CUSTOMER_DISCOUNT_CANCELLED'
  WHEN 'CUSTOMER_ORDER_TOLERANCE' THEN 'PARTY_UPDATED'
  WHEN 'PAYMENT' THEN CASE WHEN BTRIM(COALESCE(al.details->>'referenceType', '')) = 'VOUCHER' THEN 'VOUCHER_CONFIRMED' ELSE 'PAYMENT' END
  ELSE COALESCE(NULLIF(UPPER(BTRIM(al.details->>'activityType')), ''), NULLIF(UPPER(BTRIM(al.action)), ''), 'PARTY_UPDATED')
END`;

const AUDIT_LEGACY_ACT_EXPR = `CASE
  WHEN al.action = 'CUSTOMER_ORDER_TOLERANCE' THEN 'PARTY_UPDATED'
  ELSE UPPER(BTRIM(al.action))
END`;

const PAL_ACT_EXPR = `CASE UPPER(BTRIM(COALESCE(l.activity_type, 'PARTY_UPDATED')))
  WHEN 'CREATED' THEN 'PARTY_CREATED'
  WHEN 'UPDATED' THEN 'PARTY_UPDATED'
  WHEN 'RETURN' THEN 'RETURN_CONFIRMED'
  WHEN 'RETURN_INVOICE_REVERSAL' THEN 'RETURN_CANCELLED'
  WHEN 'CUSTOMER_DISCOUNT_CANCEL' THEN 'CUSTOMER_DISCOUNT_CANCELLED'
  WHEN 'CUSTOMER_ORDER_TOLERANCE' THEN 'PARTY_UPDATED'
  WHEN 'PAYMENT' THEN CASE WHEN l.reference_type = 'VOUCHER' THEN 'VOUCHER_CONFIRMED' ELSE 'PAYMENT' END
  ELSE COALESCE(NULLIF(UPPER(BTRIM(l.activity_type)), ''), 'PARTY_UPDATED')
END`;

const AUDIT_UNIFIED_EK_EXPR = `COALESCE(NULLIF(BTRIM(al.details->>'eventKey'), ''), CASE WHEN NULLIF(BTRIM(al.details->>'partyLogId'), '') IS NOT NULL THEN 'PL:' || BTRIM(al.details->>'partyLogId') ELSE 'AUD:' || al.id::text END)`;

const AUDIT_LEGACY_EK_EXPR = `CASE
  WHEN al.action = 'OPENING_BALANCE_POSTED' THEN 'OB_POST:' || COALESCE(al.entity_id, al.id)::text
  WHEN al.action = 'OPENING_BALANCE_VOIDED' THEN 'OB_VOID:' || COALESCE(al.entity_id, al.id)::text
  WHEN al.action = 'VOUCHER_CREATED' THEN 'VC_CR:' || COALESCE(al.entity_id, al.id)::text
  WHEN al.action = 'VOUCHER_CONFIRMED' THEN 'VC_CF:' || COALESCE(al.entity_id, al.id)::text
  WHEN al.action = 'CHECK_BENEFICIARY_EDITED' THEN 'CHK_BEN:' || al.id::text
  WHEN al.action = 'CUSTOMER_ORDER_TOLERANCE' THEN 'COT:' || al.id::text
  WHEN al.action = 'SERVICE_INVOICE_REVISED' THEN 'ESI_REV:' || COALESCE(al.entity_id::text, '') || ':' || COALESCE(NULLIF(BTRIM(al.details->>'revisionNo'), ''), al.id::text)
  ELSE 'AUD:' || al.id::text
END`;

function palEventKeyExpr(isCust: boolean): string {
  return `CASE
    WHEN l.activity_type = 'CREATED' AND l.party_id IS NOT NULL THEN 'PTY_CR:' || l.party_id::text
    WHEN l.activity_type = 'PAYMENT' AND l.reference_type = 'VOUCHER' AND l.reference_id IS NOT NULL THEN 'VC_CF:' || l.reference_id::text
    WHEN ${isCust ? 'true' : 'false'} AND l.activity_type = 'CUSTOMER_DISCOUNT' AND l.reference_id IS NOT NULL THEN 'DISC_CR:' || l.reference_id::text
    WHEN ${isCust ? 'true' : 'false'} AND l.activity_type = 'CUSTOMER_DISCOUNT_CANCELLED' AND l.reference_id IS NOT NULL THEN 'DISC_CA:' || l.reference_id::text
    WHEN l.activity_type = 'RETURN' AND l.reference_id IS NOT NULL THEN 'RT_CF:' || l.reference_id::text
    WHEN l.activity_type = 'RETURN_INVOICE_REVERSAL' AND l.reference_id IS NOT NULL THEN 'RT_CA:' || l.reference_id::text
    ELSE 'PL:' || l.id::text
  END`;
}

function notInAuditLogsSql(pCompanyId: string, eventKeySqlExpr: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM audit_logs al_d
    WHERE al_d.company_id = ${pCompanyId}
      AND (al_d.details->>'_partyAudit') = 'true'
      AND (al_d.details->>'eventKey') IS NOT NULL
      AND (al_d.details->>'eventKey') = (${eventKeySqlExpr})
  )`;
}

function notInAuditEkSql(ctx: BuildContext, eventKeySqlExpr: string): string {
  if (ctx.useSuppCtes) {
    return `NOT ((${eventKeySqlExpr}) = ANY (SELECT aes.ek FROM audit_ek_supp aes))`;
  }
  return notInAuditLogsSql(ctx.pCompanyId, eventKeySqlExpr);
}

function notInLegacyAuditLogsSql(pCompanyId: string, actionName: string, entityIdExpr: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM audit_logs al_l
    WHERE al_l.company_id = ${pCompanyId}
      AND COALESCE(al_l.details->>'_partyAudit', '') <> 'true'
      AND al_l.action = ${sqlQuote(actionName)}
      AND al_l.entity_id = (${entityIdExpr})
  )`;
}

const ARMS: readonly ArmDef[] = [
  // 1A) Priority 1: audit_logs unified (_partyAudit = 'true')
  {
    key: 'audit_unified',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: null,
    staticActivityTypes: null,
    staticStatuses: null,
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'al.created_at',
    build: (ctx) => {
      const partyTbl = ctx.isCust ? 'customers' : 'suppliers';
      const resolvedPartyId = `COALESCE(NULLIF(al.details->>'partyId', '')::uuid, CASE WHEN al.entity_type = ${ctx.pEntityType} THEN al.entity_id END, NULLIF(al.details->>'subjectId', '')::uuid)`;
      const actExpr = AUDIT_UNIFIED_ACT_EXPR;
      const catExpr = `COALESCE(NULLIF(UPPER(BTRIM(al.details->>'categoryGroup')), ''), CASE WHEN (${actExpr}) IN (${sqlInList(FIN_TYPES_SQL_LIST)}) THEN 'FINANCIAL' ELSE 'ADMIN' END)`;
      const stExpr = `CASE COALESCE(NULLIF(UPPER(BTRIM(al.details->>'status')), ''), 'CONFIRMED') WHEN 'POSTED' THEN 'CONFIRMED' ELSE COALESCE(NULLIF(UPPER(BTRIM(al.details->>'status')), ''), 'CONFIRMED') END`;
      const rawAmtExpr = `ROUND((NULLIF(BTRIM(al.details->>'amount'), ''))::numeric, 2)::float8`;
      const pendingUnifiedCond = `(
        UPPER(BTRIM(COALESCE(al.details->>'amountKind', ''))) = 'PENDING_PRICING'
        OR (
          (${rawAmtExpr}) = 0
          AND (${actExpr}) IN ('INVOICE_CREATED', 'INVOICE_DRAFT_UPDATED', 'RETURN_CREATED', 'RETURN_UPDATED')
          AND (${stExpr}) = 'DRAFT'
          AND COALESCE((NULLIF(BTRIM(al.details->'after'->>'subtotal'), ''))::numeric, 0) = 0
          AND COALESCE((NULLIF(BTRIM(al.details->'after'->>'discountTotal'), ''))::numeric, 0) = 0
          AND COALESCE((NULLIF(BTRIM(al.details->'after'->>'taxTotal'), ''))::numeric, 0) = 0
          AND COALESCE(al.details->'after'->>'settlementType', '') <> 'NO_FINANCIAL_EFFECT'
        )
      )`;
      const amtExpr = `CASE WHEN UPPER(BTRIM(COALESCE(al.details->>'amountKind', ''))) IN ('PENDING_PRICING', 'NON_FINANCIAL') OR (${pendingUnifiedCond}) THEN NULL::float8 ELSE ${rawAmtExpr} END`;
      const amtKindExpr = `COALESCE(
        NULLIF(UPPER(BTRIM(al.details->>'amountKind')), ''),
        CASE
          WHEN (${catExpr}) = 'ADMIN' THEN 'NON_FINANCIAL'
          WHEN (${pendingUnifiedCond}) THEN 'PENDING_PRICING'
          WHEN (${rawAmtExpr}) IS NOT NULL THEN 'PRICED'
          ELSE 'UNSPECIFIED'
        END
      )`;
      const curExpr = `NULLIF(UPPER(BTRIM(COALESCE(NULLIF(al.details->>'currencyCode', ''), NULLIF(al.details->>'currency', ''), ''))), '')`;

      const joins: string[] = [];
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = al.user_id`);
        joins.push(`LEFT JOIN users ua ON ua.id = NULLIF(al.details->>'approvedByUserId', '')::uuid`);
      }
      if (ctx.needPartyJoins || ctx.needSalesRepFilter) {
        joins.push(`LEFT JOIN ${partyTbl} p_live ON p_live.company_id = al.company_id AND p_live.id = (${resolvedPartyId})`);
        if (ctx.isCust) {
          joins.push(`LEFT JOIN sales_reps sr ON sr.id = COALESCE(p_live.sales_rep_id, NULLIF(al.details->>'salesRepId', '')::uuid) AND sr.company_id = al.company_id`);
        }
      }

      const partyRefExpr = (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'p_live.name' : 'NULL::text';
      const partyCodeRef = (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'p_live.code' : 'NULL::text';
      const partyPhoneRef = (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'p_live.phone' : 'NULL::text';
      const salesRepIdRef = ctx.isCust
        ? ((ctx.needPartyJoins || ctx.needSalesRepFilter)
            ? `COALESCE(p_live.sales_rep_id, NULLIF(al.details->>'salesRepId', '')::uuid)`
            : `NULLIF(al.details->>'salesRepId', '')::uuid`)
        : 'NULL::uuid';
      const salesRepNameRef = ctx.isCust
        ? ((ctx.needPartyJoins || ctx.needSalesRepFilter)
            ? `COALESCE(sr.full_name, NULLIF(BTRIM(al.details->>'salesRepName'), ''))`
            : `NULLIF(BTRIM(al.details->>'salesRepName'), '')`)
        : 'NULL::text';
      const partyDeletedRef = (ctx.needPartyJoins || ctx.needSalesRepFilter)
        ? `(p_live.id IS NULL AND (${actExpr}) = 'PARTY_DELETED')`
        : `((${actExpr}) = 'PARTY_DELETED')`;

      return {
        fromSql: `FROM audit_logs al ${joins.join(' ')}`,
        baseWhere: `al.company_id = ${ctx.pCompanyId}
          AND (al.details->>'_partyAudit') = 'true'
          AND (al.details->>'partyType') = ${ctx.pPartyType}
          AND NOT EXISTS (
            SELECT 1 FROM audit_logs al_n
            WHERE al_n.company_id = al.company_id
              AND (al_n.details->>'_partyAudit') = 'true'
              AND (al_n.details->>'eventKey') IS NOT NULL
              AND (al_n.details->>'eventKey') = NULLIF(BTRIM(al.details->>'eventKey'), '')
              AND (al_n.created_at, al_n.id) > (al.created_at, al.id)
          )`,
        eventAtExpr: 'al.created_at',
        rowIdExpr: 'al.id::text',
        eventKeyExpr: AUDIT_UNIFIED_EK_EXPR,
        partyIdExpr: resolvedPartyId,
        partyNameExpr: `COALESCE(${partyRefExpr}, NULLIF(BTRIM(al.details->>'partyName'), ''), '—')`,
        partyCodeExpr: `COALESCE(${partyCodeRef}, NULLIF(BTRIM(al.details->>'partyCode'), ''))`,
        partyPhoneExpr: `COALESCE(${partyPhoneRef}, NULLIF(BTRIM(al.details->>'partyPhone'), ''))`,
        partyDeletedExpr: partyDeletedRef,
        salesRepIdExpr: salesRepIdRef,
        salesRepNameExpr: salesRepNameRef,
        activityTypeExpr: actExpr,
        categoryGroupExpr: catExpr,
        referenceTypeExpr: `NULLIF(BTRIM(al.details->>'referenceType'), '')`,
        referenceIdExpr: `NULLIF(BTRIM(al.details->>'referenceId'), '')::uuid`,
        referenceNoExpr: `NULLIF(BTRIM(al.details->>'referenceNo'), '')`,
        statusExpr: stExpr,
        amountExpr: amtExpr,
        amountKindExpr: amtKindExpr,
        currencyExpr: curExpr,
        financialDeltaExpr: `ROUND((NULLIF(BTRIM(al.details->>'financialDelta'), ''))::numeric, 2)::float8`,
        actorUserIdExpr: 'al.user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: `NULLIF(BTRIM(al.details->>'approvedByUserId'), '')::uuid`,
        approverNameExpr: ctx.needUserJoins ? `COALESCE(ua.full_name, ua.username)` : 'NULL::text',
        reasonExpr: `NULLIF(BTRIM(al.details->>'reason'), '')`,
        descriptionExpr: `CASE
          WHEN (${pendingUnifiedCond}) AND COALESCE(NULLIF(BTRIM(al.details->>'description'), ''), '') NOT LIKE '%بانتظار التسعير%'
            THEN COALESCE(NULLIF(BTRIM(al.details->>'description'), ''), ${buildSqlCaseActivityLabel(actExpr)}) || ' — بانتظار التسعير'
          ELSE COALESCE(NULLIF(BTRIM(al.details->>'description'), ''), ${buildSqlCaseActivityLabel(actExpr)})
        END`,
        sourceExpr: `'audit_logs'`,
        sourcePkExpr: 'al.id',
        extraFinancialLeakSql: () => `((al.details->'before')::text ~* ${ctx.getFinJsonbRegex()} OR (al.details->'after')::text ~* ${ctx.getFinJsonbRegex()})`,
      };
    },
  },

  // 1B) Priority 1: audit_logs legacy actions without _partyAudit
  {
    key: 'audit_legacy',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: null,
    staticActivityTypes: [
      'OPENING_BALANCE_POSTED',
      'OPENING_BALANCE_VOIDED',
      'VOUCHER_CREATED',
      'VOUCHER_CONFIRMED',
      'CHECK_BENEFICIARY_EDITED',
      'PARTY_UPDATED',
      'SERVICE_INVOICE_REVISED',
    ],
    staticStatuses: ['CONFIRMED', 'VOIDED', 'DRAFT', 'ACTIVE'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'al.created_at',
    build: (ctx) => {
      const partyTbl = ctx.isCust ? 'customers' : 'suppliers';
      const resolvedPartyId = `COALESCE(NULLIF(al.details->>'partyId', '')::uuid, CASE WHEN al.entity_type = ${ctx.pEntityType} THEN al.entity_id END, ob.subject_id, v.party_id, ch.party_id, esi.supplier_id, NULLIF(al.details->>'subjectId', '')::uuid)`;
      const actExpr = AUDIT_LEGACY_ACT_EXPR;
      const catExpr = `CASE WHEN (${actExpr}) IN (${sqlInList(FIN_TYPES_SQL_LIST)}) THEN 'FINANCIAL' ELSE 'ADMIN' END`;
      const stExpr = `CASE
        WHEN al.action = 'OPENING_BALANCE_VOIDED' THEN 'VOIDED'
        WHEN al.action = 'VOUCHER_CREATED' THEN 'DRAFT'
        WHEN al.action IN ('CHECK_BENEFICIARY_EDITED', 'CUSTOMER_ORDER_TOLERANCE') THEN 'ACTIVE'
        ELSE 'CONFIRMED'
      END`;
      const amtExpr = `ROUND(CASE
        WHEN NULLIF(BTRIM(al.details->>'amount'), '') IS NOT NULL THEN (BTRIM(al.details->>'amount'))::numeric
        WHEN al.action IN ('OPENING_BALANCE_POSTED', 'OPENING_BALANCE_VOIDED') THEN ob.amount
        WHEN al.action IN ('VOUCHER_CREATED', 'VOUCHER_CONFIRMED') THEN v.amount
        WHEN al.action = 'CHECK_BENEFICIARY_EDITED' THEN ch.amount
        WHEN al.action = 'SERVICE_INVOICE_REVISED' THEN COALESCE((NULLIF(BTRIM(al.details->>'totalAfter'), ''))::numeric, esi.total)
        ELSE NULL
      END, 2)::float8`;
      const curExpr = `NULLIF(UPPER(BTRIM(COALESCE(
        NULLIF(al.details->>'currencyCode', ''),
        NULLIF(al.details->>'currency', ''),
        CASE WHEN al.action IN ('OPENING_BALANCE_POSTED','OPENING_BALANCE_VOIDED') THEN ob.currency_code
             WHEN al.action IN ('VOUCHER_CREATED','VOUCHER_CONFIRMED') THEN v.currency_code
             WHEN al.action = 'CHECK_BENEFICIARY_EDITED' THEN ch.currency_code
             WHEN al.action = 'SERVICE_INVOICE_REVISED' THEN esi.currency_code
             ELSE NULL END,
        ''))), '')`;

      const joins = [
        `LEFT JOIN opening_balances ob ON al.action IN ('OPENING_BALANCE_POSTED', 'OPENING_BALANCE_VOIDED') AND ob.id = al.entity_id AND ob.company_id = al.company_id`,
        `LEFT JOIN vouchers v ON al.action IN ('VOUCHER_CREATED', 'VOUCHER_CONFIRMED') AND v.id = al.entity_id AND v.company_id = al.company_id`,
        `LEFT JOIN checks ch ON al.entity_type = 'check' AND ch.id = al.entity_id AND ch.company_id = al.company_id`,
        `LEFT JOIN external_service_invoices esi ON al.entity_type = 'external_service_invoice' AND esi.id = al.entity_id AND esi.company_id = al.company_id`,
      ];
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = al.user_id`);
        joins.push(`LEFT JOIN users ua ON ua.id = NULLIF(al.details->>'approvedByUserId', '')::uuid`);
      }
      if (ctx.needPartyJoins || ctx.needSalesRepFilter) {
        joins.push(`LEFT JOIN ${partyTbl} p_live ON p_live.company_id = al.company_id AND p_live.id = (${resolvedPartyId})`);
        if (ctx.isCust) {
          joins.push(`LEFT JOIN sales_reps sr ON sr.id = COALESCE(p_live.sales_rep_id, NULLIF(al.details->>'salesRepId', '')::uuid) AND sr.company_id = al.company_id`);
        }
      }

      const refNoExpr = `CASE
        WHEN al.action IN ('OPENING_BALANCE_POSTED','OPENING_BALANCE_VOIDED') THEN NULLIF(BTRIM(al.details->>'asOfDate'), '')
        WHEN al.action IN ('VOUCHER_CREATED','VOUCHER_CONFIRMED') THEN COALESCE(NULLIF(BTRIM(al.details->>'referenceNo'), ''), NULLIF(BTRIM(al.details->>'voucherNo'), ''), v.voucher_no)
        WHEN al.action = 'CHECK_BENEFICIARY_EDITED' THEN COALESCE(NULLIF(BTRIM(al.details->>'checkNo'), ''), ch.check_no)
        WHEN al.action = 'CUSTOMER_ORDER_TOLERANCE' THEN ${(ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'p_live.code' : 'NULL::text'}
        WHEN al.action = 'SERVICE_INVOICE_REVISED' THEN COALESCE(NULLIF(BTRIM(al.details->>'referenceNo'), ''), esi.invoice_no)
        ELSE NULLIF(BTRIM(al.details->>'referenceNo'), '')
      END`;

      const reasonExpr = `CASE
        WHEN al.action IN ('OPENING_BALANCE_POSTED','OPENING_BALANCE_VOIDED') THEN COALESCE(NULLIF(BTRIM(al.details->>'reason'), ''), ob.void_reason, ob.notes, NULLIF(BTRIM(al.details->>'notes'), ''))
        ELSE NULLIF(BTRIM(al.details->>'reason'), '')
      END`;

      const descExpr = `COALESCE(NULLIF(BTRIM(al.details->>'description'), ''), CASE
        WHEN al.action = 'OPENING_BALANCE_VOIDED' THEN 'إلغاء رصيد افتتاحي (' || CASE WHEN COALESCE(NULLIF(al.details->>'side',''), ob.side, 'DEBIT')='DEBIT' THEN 'مدين' ELSE 'دائن' END || ') — ' || COALESCE((${amtExpr})::text, '0') || ' ' || COALESCE(${curExpr}, '')
        WHEN al.action = 'OPENING_BALANCE_POSTED' THEN 'اعتماد رصيد افتتاحي (' || CASE WHEN COALESCE(NULLIF(al.details->>'side',''), ob.side, 'DEBIT')='DEBIT' THEN 'مدين' ELSE 'دائن' END || ') — ' || COALESCE((${amtExpr})::text, '0') || ' ' || COALESCE(${curExpr}, '')
        WHEN al.action IN ('VOUCHER_CREATED','VOUCHER_CONFIRMED') THEN ${buildSqlCaseActivityLabel(actExpr)} || ' رقم ' || COALESCE(${refNoExpr}, '') || ' (' || CASE WHEN COALESCE(NULLIF(al.details->>'voucherType',''), v.voucher_type, 'RECEIPT')='RECEIPT' THEN 'قبض' ELSE 'صرف' END || ') — ' || COALESCE((${amtExpr})::text, '0') || ' ' || COALESCE(${curExpr}, '')
        WHEN al.action = 'CHECK_BENEFICIARY_EDITED' THEN 'تعديل اسم مستفيد الشيك رقم ' || COALESCE(${refNoExpr}, '')
        WHEN al.action = 'CUSTOMER_ORDER_TOLERANCE' THEN 'تعديل سماحية طلبية العميل'
        WHEN al.action = 'SERVICE_INVOICE_REVISED' THEN 'تعديل فاتورة خدمات مصنعية ' || COALESCE(${refNoExpr}, '') || ' (تعديل ' || COALESCE(NULLIF(BTRIM(al.details->>'revisionNo'), ''), al.id::text) || ')' || CASE WHEN NULLIF(BTRIM(al.details->>'reason'), '') IS NOT NULL THEN ' — ' || BTRIM(al.details->>'reason') ELSE '' END
        ELSE ${buildSqlCaseActivityLabel(actExpr)}
      END)`;

      const finDeltaExpr = `ROUND(CASE
        WHEN NULLIF(BTRIM(al.details->>'financialDelta'), '') IS NOT NULL THEN (BTRIM(al.details->>'financialDelta'))::numeric
        WHEN al.action = 'SERVICE_INVOICE_REVISED' AND NULLIF(BTRIM(al.details->>'totalBefore'), '') IS NOT NULL AND NULLIF(BTRIM(al.details->>'totalAfter'), '') IS NOT NULL
          THEN -((BTRIM(al.details->>'totalAfter'))::numeric - (BTRIM(al.details->>'totalBefore'))::numeric)
        ELSE NULL
      END, 2)::float8`;

      return {
        fromSql: `FROM audit_logs al ${joins.join(' ')}`,
        baseWhere: `al.company_id = ${ctx.pCompanyId}
          AND COALESCE(al.details->>'_partyAudit', '') <> 'true'
          AND (
            (al.action IN ('OPENING_BALANCE_POSTED', 'OPENING_BALANCE_VOIDED') AND COALESCE(NULLIF(al.details->>'partyType',''), NULLIF(al.details->>'kind',''), ob.kind) = ${ctx.pPartyType})
            OR (al.action IN ('VOUCHER_CREATED', 'VOUCHER_CONFIRMED') AND COALESCE(NULLIF(al.details->>'partyType',''), v.party_type) = ${ctx.pPartyType} AND (v.party_id IS NOT NULL OR NULLIF(al.details->>'partyId','') IS NOT NULL))
            OR (al.action = 'CHECK_BENEFICIARY_EDITED' AND COALESCE(NULLIF(al.details->>'partyType',''), ch.party_type) = ${ctx.pPartyType} AND ch.party_id IS NOT NULL)
            OR (${ctx.pPartyType} = 'CUSTOMER' AND al.action = 'CUSTOMER_ORDER_TOLERANCE')
            OR (${ctx.pPartyType} = 'SUPPLIER' AND al.action = 'SERVICE_INVOICE_REVISED')
          )
          AND ${notInAuditEkSql(ctx, AUDIT_LEGACY_EK_EXPR)}`,
        eventAtExpr: 'al.created_at',
        rowIdExpr: 'al.id::text',
        eventKeyExpr: AUDIT_LEGACY_EK_EXPR,
        partyIdExpr: resolvedPartyId,
        partyNameExpr: `COALESCE(${(ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'p_live.name,' : ''} NULLIF(BTRIM(al.details->>'partyName'), ''), v.party_name, ch.party_name, '—')`,
        partyCodeExpr: `COALESCE(${(ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'p_live.code,' : ''} NULLIF(BTRIM(al.details->>'partyCode'), ''))`,
        partyPhoneExpr: `COALESCE(${(ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'p_live.phone,' : ''} NULLIF(BTRIM(al.details->>'partyPhone'), ''))`,
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust
          ? ((ctx.needPartyJoins || ctx.needSalesRepFilter)
              ? `COALESCE(p_live.sales_rep_id, NULLIF(al.details->>'salesRepId', '')::uuid)`
              : `NULLIF(al.details->>'salesRepId', '')::uuid`)
          : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust
          ? ((ctx.needPartyJoins || ctx.needSalesRepFilter)
              ? `COALESCE(sr.full_name, NULLIF(BTRIM(al.details->>'salesRepName'), ''))`
              : `NULLIF(BTRIM(al.details->>'salesRepName'), '')`)
          : 'NULL::text',
        activityTypeExpr: actExpr,
        categoryGroupExpr: catExpr,
        referenceTypeExpr: `CASE
          WHEN al.action IN ('OPENING_BALANCE_POSTED','OPENING_BALANCE_VOIDED') THEN 'OPENING_BALANCE'
          WHEN al.action IN ('VOUCHER_CREATED','VOUCHER_CONFIRMED') THEN 'VOUCHER'
          WHEN al.action = 'CHECK_BENEFICIARY_EDITED' THEN 'CHECK'
          WHEN al.action = 'CUSTOMER_ORDER_TOLERANCE' THEN 'CUSTOMER'
          WHEN al.action = 'SERVICE_INVOICE_REVISED' THEN 'EXTERNAL_SERVICE_INVOICE'
          ELSE NULLIF(BTRIM(al.details->>'referenceType'), '')
        END`,
        referenceIdExpr: `CASE
          WHEN al.action = 'CUSTOMER_ORDER_TOLERANCE' THEN (${resolvedPartyId})
          ELSE COALESCE(al.entity_id, NULLIF(BTRIM(al.details->>'referenceId'), '')::uuid)
        END`,
        referenceNoExpr: refNoExpr,
        statusExpr: stExpr,
        amountExpr: amtExpr,
        currencyExpr: curExpr,
        financialDeltaExpr: finDeltaExpr,
        actorUserIdExpr: 'al.user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: `NULLIF(BTRIM(al.details->>'approvedByUserId'), '')::uuid`,
        approverNameExpr: ctx.needUserJoins ? `COALESCE(ua.full_name, ua.username)` : 'NULL::text',
        reasonExpr,
        descriptionExpr: descExpr,
        sourceExpr: `'audit_logs'`,
        sourcePkExpr: 'al.id',
        extraFinancialLeakSql: () => `((al.details->'before')::text ~* ${ctx.getFinJsonbRegex()} OR (al.details->'after')::text ~* ${ctx.getFinJsonbRegex()})`,
      };
    },
  },

  // 2) Priority 2: Party created (customers / suppliers)
  {
    key: 'party_cr',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'ADMIN',
    staticActivityTypes: ['PARTY_CREATED'],
    staticStatuses: ['ACTIVE', 'INACTIVE'],
    hasAmountAlwaysNull: true,
    orderEventAtExpr: 'p.created_at',
    build: (ctx) => {
      const tbl = ctx.isCust ? 'customers' : 'suppliers';
      const ek = `'PTY_CR:' || p.id::text`;
      const srJoin = ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)
        ? `LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = p.company_id`
        : '';
      return {
        fromSql: `FROM ${tbl} p ${srJoin}`,
        baseWhere: `p.company_id = ${ctx.pCompanyId} AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'p.created_at',
        rowIdExpr: `'pty-' || p.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'p.id',
        partyNameExpr: 'p.name',
        partyCodeExpr: 'p.code',
        partyPhoneExpr: 'p.phone',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'PARTY_CREATED'`,
        categoryGroupExpr: `'ADMIN'`,
        referenceTypeExpr: ctx.isCust ? `'CUSTOMER'` : `'SUPPLIER'`,
        referenceIdExpr: 'p.id',
        referenceNoExpr: 'p.code',
        statusExpr: `CASE WHEN p.is_active THEN 'ACTIVE' ELSE 'INACTIVE' END`,
        amountExpr: 'NULL::float8',
        currencyExpr: 'NULL::text',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'NULL::uuid',
        actorNameExpr: 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: ctx.isCust ? `'إنشاء حساب عميل: ' || p.name` : `'إنشاء حساب مورد: ' || p.name`,
        sourceExpr: sqlQuote(tbl),
        sourcePkExpr: 'p.id',
      };
    },
  },

  // 3A) Invoices created (draft gap >= 5s)
  {
    key: 'inv_cr',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['INVOICE_CREATED'],
    staticStatuses: ['DRAFT'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'inv.created_at',
    build: (ctx) => {
      const tbl = ctx.isCust ? 'sales_invoices' : 'purchase_invoices';
      const lineTbl = ctx.isCust ? 'sales_invoice_lines' : 'purchase_invoice_lines';
      const priceCol = ctx.isCust ? 'unit_price' : 'unit_cost';
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const pCol = ctx.isCust ? 'customer_id' : 'supplier_id';
      const ek = `'${ctx.isCust ? 'SI' : 'PI'}_CR:' || inv.id::text`;
      const invPendingSql = `(
        (
          inv.document_status = 'DRAFT'
          AND inv.total_amount = 0
          AND inv.subtotal = 0
          AND inv.discount_total = 0
          AND inv.tax_total = 0
          AND NOT EXISTS (
            SELECT 1 FROM ${lineTbl} ln0
            WHERE ln0.invoice_id = inv.id AND ln0.company_id = inv.company_id AND ln0.${priceCol} > 0
          )
        )
        OR (
          EXISTS (
            SELECT 1 FROM ${lineTbl} lnp
            WHERE lnp.invoice_id = inv.id
              AND lnp.company_id = inv.company_id
              AND jsonb_typeof(lnp.metadata->'priceEdits') = 'array'
              AND jsonb_array_length(lnp.metadata->'priceEdits') > 0
          )
          AND NOT EXISTS (
            SELECT 1 FROM ${lineTbl} ln2
            WHERE ln2.invoice_id = inv.id
              AND ln2.company_id = inv.company_id
              AND (CASE
                WHEN jsonb_typeof(ln2.metadata->'priceEdits') = 'array' AND jsonb_array_length(ln2.metadata->'priceEdits') > 0
                  THEN COALESCE(NULLIF(ln2.metadata->'priceEdits'->0->>'from', '')::numeric, 0)
                ELSE ln2.${priceCol}
              END) > 0
          )
        )
      )`;
      const amtExpr = `CASE WHEN (${invPendingSql}) THEN NULL::float8 ELSE ROUND(inv.total_amount::numeric, 2)::float8 END`;
      const amtKindExpr = `CASE WHEN (${invPendingSql}) THEN 'PENDING_PRICING' ELSE 'PRICED' END`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN ${pTbl} p ON p.id = inv.${pCol} AND p.company_id = inv.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = COALESCE(inv.sales_rep_id, p.sales_rep_id) AND sr.company_id = inv.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users uc ON uc.id = inv.created_by_user_id`);
      }
      const srExpr = ctx.isCust
        ? ((ctx.needPartyJoins || ctx.needSalesRepFilter) ? `COALESCE(inv.sales_rep_id, p.sales_rep_id)` : `inv.sales_rep_id`)
        : 'NULL::uuid';

      return {
        fromSql: `FROM ${tbl} inv ${joins.join(' ')}`,
        baseWhere: `inv.company_id = ${ctx.pCompanyId}
          AND (inv.confirmed_at IS NULL OR ABS(EXTRACT(EPOCH FROM (inv.confirmed_at - inv.created_at))) >= 5)
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'inv.created_at',
        rowIdExpr: `'inv-cr-' || inv.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: `inv.${pCol}`,
        partyNameExpr: joins.some((j) => j.includes(`JOIN ${pTbl} p`)) ? 'p.name' : `'—'`,
        partyCodeExpr: joins.some((j) => j.includes(`JOIN ${pTbl} p`)) ? 'p.code' : 'NULL::text',
        partyPhoneExpr: joins.some((j) => j.includes(`JOIN ${pTbl} p`)) ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: srExpr,
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'INVOICE_CREATED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: ctx.isCust ? `'SALE_INVOICE'` : `'PURCHASE_INVOICE'`,
        referenceIdExpr: 'inv.id',
        referenceNoExpr: 'inv.invoice_no',
        statusExpr: `'DRAFT'`,
        amountExpr: amtExpr,
        amountKindExpr: amtKindExpr,
        currencyExpr: 'inv.currency_code',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'inv.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(uc.full_name, uc.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `'إنشاء مسودة فاتورة ${ctx.isCust ? 'بيع' : 'شراء'} رقم ' || inv.invoice_no || CASE WHEN (${invPendingSql}) THEN ' — بانتظار التسعير' ELSE '' END`,
        sourceExpr: sqlQuote(tbl),
        sourcePkExpr: 'inv.id',
      };
    },
  },

  // 3B) Invoices confirmed
  {
    key: 'inv_cf',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['INVOICE_CONFIRMED'],
    staticStatuses: ['CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'inv.confirmed_at',
    build: (ctx) => {
      const tbl = ctx.isCust ? 'sales_invoices' : 'purchase_invoices';
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const pCol = ctx.isCust ? 'customer_id' : 'supplier_id';
      const ek = `'${ctx.isCust ? 'SI' : 'PI'}_CF:' || inv.id::text`;
      const amtExpr = `ROUND(inv.total_amount::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN ${pTbl} p ON p.id = inv.${pCol} AND p.company_id = inv.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = COALESCE(inv.sales_rep_id, p.sales_rep_id) AND sr.company_id = inv.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users uu ON uu.id = COALESCE(inv.updated_by_user_id, inv.created_by_user_id)`);
      }
      const srExpr = ctx.isCust
        ? ((ctx.needPartyJoins || ctx.needSalesRepFilter) ? `COALESCE(inv.sales_rep_id, p.sales_rep_id)` : `inv.sales_rep_id`)
        : 'NULL::uuid';

      return {
        fromSql: `FROM ${tbl} inv ${joins.join(' ')}`,
        baseWhere: `inv.company_id = ${ctx.pCompanyId}
          AND inv.confirmed_at IS NOT NULL
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'inv.confirmed_at',
        rowIdExpr: `'inv-cf-' || inv.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: `inv.${pCol}`,
        partyNameExpr: joins.some((j) => j.includes(`JOIN ${pTbl} p`)) ? 'p.name' : `'—'`,
        partyCodeExpr: joins.some((j) => j.includes(`JOIN ${pTbl} p`)) ? 'p.code' : 'NULL::text',
        partyPhoneExpr: joins.some((j) => j.includes(`JOIN ${pTbl} p`)) ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: srExpr,
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'INVOICE_CONFIRMED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: ctx.isCust ? `'SALE_INVOICE'` : `'PURCHASE_INVOICE'`,
        referenceIdExpr: 'inv.id',
        referenceNoExpr: 'inv.invoice_no',
        statusExpr: `'CONFIRMED'`,
        amountExpr: amtExpr,
        currencyExpr: 'inv.currency_code',
        financialDeltaExpr: ctx.isCust ? amtExpr : `-(${amtExpr})`,
        actorUserIdExpr: 'COALESCE(inv.updated_by_user_id, inv.created_by_user_id)',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(uu.full_name, uu.username)` : 'NULL::text',
        approverUserIdExpr: 'COALESCE(inv.updated_by_user_id, inv.created_by_user_id)',
        approverNameExpr: ctx.needUserJoins ? `COALESCE(uu.full_name, uu.username)` : 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `'اعتماد فاتورة ${ctx.isCust ? 'بيع' : 'شراء'} رقم ' || inv.invoice_no || ' بقيمة ' || COALESCE((${amtExpr})::text, '0') || ' ' || inv.currency_code`,
        sourceExpr: sqlQuote(tbl),
        sourcePkExpr: 'inv.id',
      };
    },
  },

  // 3C) Invoices voided
  {
    key: 'inv_vd',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['INVOICE_VOIDED'],
    staticStatuses: ['VOIDED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'COALESCE(inv.voided_at, inv.updated_at)',
    build: (ctx) => {
      const tbl = ctx.isCust ? 'sales_invoices' : 'purchase_invoices';
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const pCol = ctx.isCust ? 'customer_id' : 'supplier_id';
      const ek = `'${ctx.isCust ? 'SI' : 'PI'}_VD:' || inv.id::text`;
      const amtExpr = `ROUND(inv.total_amount::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN ${pTbl} p ON p.id = inv.${pCol} AND p.company_id = inv.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = COALESCE(inv.sales_rep_id, p.sales_rep_id) AND sr.company_id = inv.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users uv ON uv.id = COALESCE(inv.voided_by_user_id, inv.updated_by_user_id, inv.created_by_user_id)`);
      }
      const srExpr = ctx.isCust
        ? ((ctx.needPartyJoins || ctx.needSalesRepFilter) ? `COALESCE(inv.sales_rep_id, p.sales_rep_id)` : `inv.sales_rep_id`)
        : 'NULL::uuid';

      return {
        fromSql: `FROM ${tbl} inv ${joins.join(' ')}`,
        baseWhere: `inv.company_id = ${ctx.pCompanyId}
          AND inv.document_status = 'VOIDED'
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'COALESCE(inv.voided_at, inv.updated_at)',
        rowIdExpr: `'inv-vd-' || inv.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: `inv.${pCol}`,
        partyNameExpr: joins.some((j) => j.includes(`JOIN ${pTbl} p`)) ? 'p.name' : `'—'`,
        partyCodeExpr: joins.some((j) => j.includes(`JOIN ${pTbl} p`)) ? 'p.code' : 'NULL::text',
        partyPhoneExpr: joins.some((j) => j.includes(`JOIN ${pTbl} p`)) ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: srExpr,
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'INVOICE_VOIDED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: ctx.isCust ? `'SALE_INVOICE'` : `'PURCHASE_INVOICE'`,
        referenceIdExpr: 'inv.id',
        referenceNoExpr: 'inv.invoice_no',
        statusExpr: `'VOIDED'`,
        amountExpr: amtExpr,
        currencyExpr: 'inv.currency_code',
        financialDeltaExpr: `CASE WHEN inv.confirmed_at IS NOT NULL THEN (${ctx.isCust ? `-(${amtExpr})` : amtExpr}) ELSE 0::float8 END`,
        actorUserIdExpr: 'COALESCE(inv.voided_by_user_id, inv.updated_by_user_id, inv.created_by_user_id)',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(uv.full_name, uv.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'inv.void_reason',
        descriptionExpr: `'إلغاء فاتورة ${ctx.isCust ? 'بيع' : 'شراء'} رقم ' || inv.invoice_no || CASE WHEN NULLIF(inv.void_reason,'') IS NOT NULL THEN ' — ' || inv.void_reason ELSE '' END`,
        sourceExpr: sqlQuote(tbl),
        sourcePkExpr: 'inv.id',
      };
    },
  },

  // 4A) Vouchers created (draft gap >= 5s)
  {
    key: 'vc_cr',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['VOUCHER_CREATED'],
    staticStatuses: ['DRAFT', 'CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'v.created_at',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const ek = `'VC_CR:' || v.id::text`;
      const amtExpr = `ROUND(v.amount::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN ${pTbl} p ON p.id = v.party_id AND p.company_id = v.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = v.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = v.created_by_user_id`);
      }
      const pJoined = joins.some((j) => j.includes(`LEFT JOIN ${pTbl} p`));
      return {
        fromSql: `FROM vouchers v ${joins.join(' ')}`,
        baseWhere: `v.company_id = ${ctx.pCompanyId}
          AND v.party_type = ${ctx.pPartyType}
          AND v.party_id IS NOT NULL
          AND (v.confirmed_at IS NULL OR ABS(EXTRACT(EPOCH FROM (v.confirmed_at - v.created_at))) >= 5)
          AND ${notInAuditEkSql(ctx, ek)}
          AND ${notInLegacyAuditLogsSql(ctx.pCompanyId, 'VOUCHER_CREATED', 'v.id')}`,
        eventAtExpr: 'v.created_at',
        rowIdExpr: `'vc-cr-' || v.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'v.party_id',
        partyNameExpr: pJoined ? `COALESCE(p.name, v.party_name)` : `v.party_name`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'VOUCHER_CREATED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'VOUCHER'`,
        referenceIdExpr: 'v.id',
        referenceNoExpr: 'v.voucher_no',
        statusExpr: `CASE WHEN v.status = 'DRAFT' THEN 'DRAFT' ELSE 'CONFIRMED' END`,
        amountExpr: amtExpr,
        currencyExpr: 'v.currency_code',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'v.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `'إنشاء مسودة سند ' || CASE WHEN v.voucher_type='RECEIPT' THEN 'قبض' ELSE 'صرف' END || ' رقم ' || v.voucher_no || CASE WHEN NULLIF(v.description,'') IS NOT NULL THEN ' — ' || v.description ELSE '' END`,
        sourceExpr: `'vouchers'`,
        sourcePkExpr: 'v.id',
      };
    },
  },

  // 4B) Vouchers confirmed
  {
    key: 'vc_cf',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['VOUCHER_CONFIRMED'],
    staticStatuses: ['CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'COALESCE(v.confirmed_at, v.created_at)',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const ek = `'VC_CF:' || v.id::text`;
      const amtExpr = `ROUND(v.amount::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN ${pTbl} p ON p.id = v.party_id AND p.company_id = v.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = v.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = v.created_by_user_id`);
      }
      const pJoined = joins.some((j) => j.includes(`LEFT JOIN ${pTbl} p`));
      return {
        fromSql: `FROM vouchers v ${joins.join(' ')}`,
        baseWhere: `v.company_id = ${ctx.pCompanyId}
          AND v.party_type = ${ctx.pPartyType}
          AND v.party_id IS NOT NULL
          AND (v.confirmed_at IS NOT NULL OR v.status IN ('CONFIRMED', 'CANCELLED'))
          AND ${notInAuditEkSql(ctx, ek)}
          AND ${notInLegacyAuditLogsSql(ctx.pCompanyId, 'VOUCHER_CONFIRMED', 'v.id')}`,
        eventAtExpr: 'COALESCE(v.confirmed_at, v.created_at)',
        rowIdExpr: `'vc-cf-' || v.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'v.party_id',
        partyNameExpr: pJoined ? `COALESCE(p.name, v.party_name)` : `v.party_name`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'VOUCHER_CONFIRMED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'VOUCHER'`,
        referenceIdExpr: 'v.id',
        referenceNoExpr: 'v.voucher_no',
        statusExpr: `'CONFIRMED'`,
        amountExpr: amtExpr,
        currencyExpr: 'v.currency_code',
        financialDeltaExpr: ctx.isCust
          ? `CASE WHEN v.voucher_type = 'RECEIPT' THEN -(${amtExpr}) ELSE (${amtExpr}) END`
          : `CASE WHEN v.voucher_type = 'RECEIPT' THEN (${amtExpr}) ELSE -(${amtExpr}) END`,
        actorUserIdExpr: 'v.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'v.created_by_user_id',
        approverNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `'اعتماد سند ' || CASE WHEN v.voucher_type='RECEIPT' THEN 'قبض' ELSE 'صرف' END || ' رقم ' || v.voucher_no || ' بمبلغ ' || COALESCE((${amtExpr})::text, '0') || ' ' || v.currency_code || CASE WHEN NULLIF(v.description,'') IS NOT NULL THEN ' — ' || v.description ELSE '' END`,
        sourceExpr: `'vouchers'`,
        sourcePkExpr: 'v.id',
      };
    },
  },

  // 4C) Vouchers cancelled
  {
    key: 'vc_ca',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['VOUCHER_CANCELLED'],
    staticStatuses: ['CANCELLED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'COALESCE(v.cancelled_at, v.updated_at)',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const ek = `'VC_CA:' || v.id::text`;
      const amtExpr = `ROUND(v.amount::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN ${pTbl} p ON p.id = v.party_id AND p.company_id = v.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = v.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = v.created_by_user_id`);
      }
      const pJoined = joins.some((j) => j.includes(`LEFT JOIN ${pTbl} p`));
      return {
        fromSql: `FROM vouchers v ${joins.join(' ')}`,
        baseWhere: `v.company_id = ${ctx.pCompanyId}
          AND v.party_type = ${ctx.pPartyType}
          AND v.party_id IS NOT NULL
          AND v.status = 'CANCELLED'
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'COALESCE(v.cancelled_at, v.updated_at)',
        rowIdExpr: `'vc-ca-' || v.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'v.party_id',
        partyNameExpr: pJoined ? `COALESCE(p.name, v.party_name)` : `v.party_name`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'VOUCHER_CANCELLED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'VOUCHER'`,
        referenceIdExpr: 'v.id',
        referenceNoExpr: 'v.voucher_no',
        statusExpr: `'CANCELLED'`,
        amountExpr: amtExpr,
        currencyExpr: 'v.currency_code',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'v.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'v.notes',
        descriptionExpr: `'إلغاء سند ' || CASE WHEN v.voucher_type='RECEIPT' THEN 'قبض' ELSE 'صرف' END || ' رقم ' || v.voucher_no`,
        sourceExpr: `'vouchers'`,
        sourcePkExpr: 'v.id',
      };
    },
  },

  // 5A) Returns created (draft gap >= 5s)
  {
    key: 'rt_cr',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['RETURN_CREATED'],
    staticStatuses: ['DRAFT'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'ri.created_at',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const pCol = ctx.isCust ? 'customer_id' : 'supplier_id';
      const rType = ctx.isCust ? "'SALES_RETURN'" : "'PURCHASE_RETURN'";
      const ek = `'RT_CR:' || ri.id::text`;
      const rtNoFinExpr = `(ri.settlement_type = 'NO_FINANCIAL_EFFECT')`;
      const rtPendingExpr = `(
        ri.settlement_type <> 'NO_FINANCIAL_EFFECT'
        AND ri.total_amount = 0
        AND ri.subtotal = 0
        AND ri.discount_total = 0
        AND ri.tax_total = 0
        AND NOT EXISTS (
          SELECT 1 FROM return_invoice_lines ril
          WHERE ril.return_invoice_id = ri.id AND ril.company_id = ri.company_id AND ril.unit_price > 0
        )
      )`;
      const amtExpr = `CASE WHEN (${rtNoFinExpr}) OR (${rtPendingExpr}) THEN NULL::float8 ELSE ROUND(ri.total_amount::numeric, 2)::float8 END`;
      const amtKindExpr = `CASE WHEN (${rtNoFinExpr}) THEN 'NON_FINANCIAL' WHEN (${rtPendingExpr}) THEN 'PENDING_PRICING' ELSE 'PRICED' END`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN ${pTbl} p ON p.id = ri.${pCol} AND p.company_id = ri.company_id`);
      }
      const pJoined = joins.some((j) => j.includes(`JOIN ${pTbl} p`));
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = ri.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = ri.created_by_user_id`);
      }
      return {
        fromSql: `FROM return_invoices ri ${joins.join(' ')}`,
        baseWhere: `ri.company_id = ${ctx.pCompanyId}
          AND ri.return_type = ${rType}
          AND ri.${pCol} IS NOT NULL
          AND (ri.posted_at IS NULL OR ABS(EXTRACT(EPOCH FROM (ri.posted_at - ri.created_at))) >= 5)
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'ri.created_at',
        rowIdExpr: `'rt-cr-' || ri.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: `ri.${pCol}`,
        partyNameExpr: pJoined ? 'p.name' : `'—'`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'RETURN_CREATED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'RETURN_INVOICE'`,
        referenceIdExpr: 'ri.id',
        referenceNoExpr: 'ri.return_no',
        statusExpr: `'DRAFT'`,
        amountExpr: amtExpr,
        amountKindExpr: amtKindExpr,
        currencyExpr: 'ri.currency_code',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'ri.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'ri.reason',
        descriptionExpr: `'إنشاء مسودة مرتجع رقم ' || ri.return_no || CASE WHEN NULLIF(ri.original_invoice_no,'') IS NOT NULL THEN ' (فاتورة ' || ri.original_invoice_no || ')' ELSE '' END || CASE WHEN (${rtNoFinExpr}) THEN ' (بدون أثر مالي)' WHEN (${rtPendingExpr}) THEN ' — بانتظار التسعير' ELSE '' END`,
        sourceExpr: `'return_invoices'`,
        sourcePkExpr: 'ri.id',
      };
    },
  },

  // 5B) Returns confirmed
  {
    key: 'rt_cf',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['RETURN_CONFIRMED'],
    staticStatuses: ['CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'COALESCE(ri.posted_at, ri.created_at)',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const pCol = ctx.isCust ? 'customer_id' : 'supplier_id';
      const rType = ctx.isCust ? "'SALES_RETURN'" : "'PURCHASE_RETURN'";
      const ek = `'RT_CF:' || ri.id::text`;
      const rtNoFinExpr = `(ri.settlement_type = 'NO_FINANCIAL_EFFECT')`;
      const amtExpr = `CASE WHEN (${rtNoFinExpr}) THEN NULL::float8 ELSE ROUND(ri.total_amount::numeric, 2)::float8 END`;
      const amtKindExpr = `CASE WHEN (${rtNoFinExpr}) THEN 'NON_FINANCIAL' ELSE 'PRICED' END`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN ${pTbl} p ON p.id = ri.${pCol} AND p.company_id = ri.company_id`);
      }
      const pJoined = joins.some((j) => j.includes(`JOIN ${pTbl} p`));
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = ri.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = ri.created_by_user_id`);
      }
      return {
        fromSql: `FROM return_invoices ri ${joins.join(' ')}`,
        baseWhere: `ri.company_id = ${ctx.pCompanyId}
          AND ri.return_type = ${rType}
          AND ri.${pCol} IS NOT NULL
          AND (ri.posted_at IS NOT NULL OR ri.status IN ('CONFIRMED', 'CANCELLED'))
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'COALESCE(ri.posted_at, ri.created_at)',
        rowIdExpr: `'rt-cf-' || ri.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: `ri.${pCol}`,
        partyNameExpr: pJoined ? 'p.name' : `'—'`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'RETURN_CONFIRMED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'RETURN_INVOICE'`,
        referenceIdExpr: 'ri.id',
        referenceNoExpr: 'ri.return_no',
        statusExpr: `'CONFIRMED'`,
        amountExpr: amtExpr,
        amountKindExpr: amtKindExpr,
        currencyExpr: 'ri.currency_code',
        financialDeltaExpr: `CASE WHEN ri.settlement_type = 'CREDIT_BALANCE' THEN (${ctx.isCust ? `-(${amtExpr})` : amtExpr}) ELSE 0::float8 END`,
        actorUserIdExpr: 'ri.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'ri.created_by_user_id',
        approverNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        reasonExpr: 'ri.reason',
        descriptionExpr: `'اعتماد مرتجع ${ctx.isCust ? 'مبيعات' : 'مشتريات'} رقم ' || ri.return_no || CASE WHEN (${rtNoFinExpr}) THEN ' (بدون أثر مالي)' ELSE ' (' || COALESCE((${amtExpr})::text, '0') || ' ' || ri.currency_code || ')' END`,
        sourceExpr: `'return_invoices'`,
        sourcePkExpr: 'ri.id',
      };
    },
  },

  // 5C) Returns cancelled
  {
    key: 'rt_ca',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['RETURN_CANCELLED'],
    staticStatuses: ['CANCELLED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'COALESCE(ri.cancelled_at, ri.updated_at)',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const pCol = ctx.isCust ? 'customer_id' : 'supplier_id';
      const rType = ctx.isCust ? "'SALES_RETURN'" : "'PURCHASE_RETURN'";
      const ek = `'RT_CA:' || ri.id::text`;
      const rtNoFinExpr = `(ri.settlement_type = 'NO_FINANCIAL_EFFECT')`;
      const amtExpr = `CASE WHEN (${rtNoFinExpr}) THEN NULL::float8 ELSE ROUND(ri.total_amount::numeric, 2)::float8 END`;
      const amtKindExpr = `CASE WHEN (${rtNoFinExpr}) THEN 'NON_FINANCIAL' ELSE 'PRICED' END`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN ${pTbl} p ON p.id = ri.${pCol} AND p.company_id = ri.company_id`);
      }
      const pJoined = joins.some((j) => j.includes(`JOIN ${pTbl} p`));
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = ri.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = ri.created_by_user_id`);
      }
      return {
        fromSql: `FROM return_invoices ri ${joins.join(' ')}`,
        baseWhere: `ri.company_id = ${ctx.pCompanyId}
          AND ri.return_type = ${rType}
          AND ri.${pCol} IS NOT NULL
          AND ri.status = 'CANCELLED'
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'COALESCE(ri.cancelled_at, ri.updated_at)',
        rowIdExpr: `'rt-ca-' || ri.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: `ri.${pCol}`,
        partyNameExpr: pJoined ? 'p.name' : `'—'`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'RETURN_CANCELLED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'RETURN_INVOICE'`,
        referenceIdExpr: 'ri.id',
        referenceNoExpr: 'ri.return_no',
        statusExpr: `'CANCELLED'`,
        amountExpr: amtExpr,
        amountKindExpr: amtKindExpr,
        currencyExpr: 'ri.currency_code',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'ri.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'ri.cancellation_reason',
        descriptionExpr: `'إلغاء مرتجع رقم ' || ri.return_no || CASE WHEN (${rtNoFinExpr}) THEN ' (بدون أثر مالي)' ELSE '' END || CASE WHEN NULLIF(ri.cancellation_reason,'') IS NOT NULL THEN ' — ' || ri.cancellation_reason ELSE '' END`,
        sourceExpr: `'return_invoices'`,
        sourcePkExpr: 'ri.id',
      };
    },
  },

  // 6A) Opening balances posted
  {
    key: 'ob_post',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['OPENING_BALANCE_POSTED'],
    staticStatuses: ['CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'ob.created_at',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const ek = `'OB_POST:' || ob.id::text`;
      const amtExpr = `ROUND(ob.amount::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN ${pTbl} p ON p.id = ob.subject_id AND p.company_id = ob.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = ob.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users uc ON uc.id = ob.created_by_user_id`);
      }
      const pJoined = joins.some((j) => j.includes(`LEFT JOIN ${pTbl} p`));
      return {
        fromSql: `FROM opening_balances ob ${joins.join(' ')}`,
        baseWhere: `ob.company_id = ${ctx.pCompanyId}
          AND ob.kind = ${ctx.pPartyType}
          AND ${notInAuditEkSql(ctx, ek)}
          AND ${notInLegacyAuditLogsSql(ctx.pCompanyId, 'OPENING_BALANCE_POSTED', 'ob.id')}`,
        eventAtExpr: 'ob.created_at',
        rowIdExpr: `'ob-post-' || ob.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'ob.subject_id',
        partyNameExpr: pJoined ? `COALESCE(p.name, '—')` : `'—'`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'OPENING_BALANCE_POSTED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'OPENING_BALANCE'`,
        referenceIdExpr: 'ob.id',
        referenceNoExpr: 'ob.as_of_date::text',
        statusExpr: `'CONFIRMED'`,
        amountExpr: amtExpr,
        currencyExpr: 'ob.currency_code',
        financialDeltaExpr: `CASE WHEN ob.side = 'DEBIT' THEN (${amtExpr}) ELSE -(${amtExpr}) END`,
        actorUserIdExpr: 'ob.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(uc.full_name, uc.username)` : 'NULL::text',
        approverUserIdExpr: 'ob.created_by_user_id',
        approverNameExpr: ctx.needUserJoins ? `COALESCE(uc.full_name, uc.username)` : 'NULL::text',
        reasonExpr: 'ob.notes',
        descriptionExpr: `'اعتماد رصيد افتتاحي (' || CASE WHEN ob.side='DEBIT' THEN 'مدين' ELSE 'دائن' END || ') بتاريخ ' || ob.as_of_date::text || ' — ' || COALESCE((${amtExpr})::text, '0') || ' ' || ob.currency_code`,
        sourceExpr: `'opening_balances'`,
        sourcePkExpr: 'ob.id',
      };
    },
  },

  // 6B) Opening balances voided
  {
    key: 'ob_void',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['OPENING_BALANCE_VOIDED'],
    staticStatuses: ['VOIDED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'ob.voided_at',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const ek = `'OB_VOID:' || ob.id::text`;
      const amtExpr = `ROUND(ob.amount::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN ${pTbl} p ON p.id = ob.subject_id AND p.company_id = ob.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = ob.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users uv ON uv.id = ob.voided_by_user_id`);
      }
      const pJoined = joins.some((j) => j.includes(`LEFT JOIN ${pTbl} p`));
      return {
        fromSql: `FROM opening_balances ob ${joins.join(' ')}`,
        baseWhere: `ob.company_id = ${ctx.pCompanyId}
          AND ob.kind = ${ctx.pPartyType}
          AND ob.status = 'VOIDED'
          AND ob.voided_at IS NOT NULL
          AND ${notInAuditEkSql(ctx, ek)}
          AND ${notInLegacyAuditLogsSql(ctx.pCompanyId, 'OPENING_BALANCE_VOIDED', 'ob.id')}`,
        eventAtExpr: 'ob.voided_at',
        rowIdExpr: `'ob-void-' || ob.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'ob.subject_id',
        partyNameExpr: pJoined ? `COALESCE(p.name, '—')` : `'—'`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'OPENING_BALANCE_VOIDED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'OPENING_BALANCE'`,
        referenceIdExpr: 'ob.id',
        referenceNoExpr: 'ob.as_of_date::text',
        statusExpr: `'VOIDED'`,
        amountExpr: amtExpr,
        currencyExpr: 'ob.currency_code',
        financialDeltaExpr: `CASE WHEN ob.side = 'DEBIT' THEN -(${amtExpr}) ELSE (${amtExpr}) END`,
        actorUserIdExpr: 'ob.voided_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(uv.full_name, uv.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'ob.void_reason',
        descriptionExpr: `'إلغاء رصيد افتتاحي (' || CASE WHEN ob.side='DEBIT' THEN 'مدين' ELSE 'دائن' END || ') — ' || COALESCE((${amtExpr})::text, '0') || ' ' || ob.currency_code || CASE WHEN NULLIF(ob.void_reason,'') IS NOT NULL THEN ' — ' || ob.void_reason ELSE '' END`,
        sourceExpr: `'opening_balances'`,
        sourcePkExpr: 'ob.id',
      };
    },
  },

  // 7A) Check status history
  {
    key: 'chk_hist',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['CHECK_CREATED', 'CHECK_DEPOSITED', 'CHECK_CLEARED', 'CHECK_RETURNED', 'CHECK_ENDORSED', 'CHECK_CANCELLED'],
    staticStatuses: ['ACTIVE', 'PENDING', 'CONFIRMED', 'CANCELLED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'h.changed_at',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const ek = `'CHK_HIST:' || h.id::text`;
      const amtExpr = `ROUND(c.amount::numeric, 2)::float8`;
      const actExpr = `CASE
        WHEN h.from_status IS NULL AND h.to_status = 'RECEIVED' THEN 'CHECK_CREATED'
        WHEN h.to_status = 'DEPOSITED' THEN 'CHECK_DEPOSITED'
        WHEN h.to_status = 'CLEARED' THEN 'CHECK_CLEARED'
        WHEN h.to_status = 'RETURNED' THEN 'CHECK_RETURNED'
        WHEN h.to_status = 'PAID_OUT' THEN 'CHECK_ENDORSED'
        WHEN h.to_status = 'CANCELLED' THEN 'CHECK_CANCELLED'
        ELSE 'CHECK_CREATED'
      END`;
      const stExpr = `CASE
        WHEN h.from_status IS NULL AND h.to_status = 'RECEIVED' THEN 'ACTIVE'
        WHEN h.to_status = 'DEPOSITED' THEN 'PENDING'
        WHEN h.to_status IN ('CLEARED', 'PAID_OUT') THEN 'CONFIRMED'
        WHEN h.to_status IN ('RETURNED', 'CANCELLED') THEN 'CANCELLED'
        ELSE 'CONFIRMED'
      END`;
      const joins = [`JOIN checks c ON c.id = h.check_id`];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN ${pTbl} p ON p.id = c.party_id AND p.company_id = c.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = c.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = h.changed_by_user_id`);
      }
      const pJoined = joins.some((j) => j.includes(`LEFT JOIN ${pTbl} p`));
      return {
        fromSql: `FROM check_status_history h ${joins.join(' ')}`,
        baseWhere: `c.company_id = ${ctx.pCompanyId}
          AND c.party_type = ${ctx.pPartyType}
          AND c.party_id IS NOT NULL
          AND NOT (h.from_status = 'RETURNED' AND h.to_status = 'RETURNED'
            AND EXISTS (SELECT 1 FROM check_replacements cr WHERE cr.returned_check_id = c.id AND cr.company_id = c.company_id))
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'h.changed_at',
        rowIdExpr: `'chk-h-' || h.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'c.party_id',
        partyNameExpr: pJoined ? `COALESCE(p.name, c.party_name, '—')` : `COALESCE(c.party_name, '—')`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: actExpr,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'CHECK'`,
        referenceIdExpr: 'c.id',
        referenceNoExpr: 'c.check_no',
        statusExpr: stExpr,
        amountExpr: amtExpr,
        currencyExpr: 'c.currency_code',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'h.changed_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'h.note',
        descriptionExpr: `${buildSqlCaseActivityLabel(actExpr)} || ' رقم ' || c.check_no || ' (' || c.bank_name || ') — ' || COALESCE((${amtExpr})::text, '0') || ' ' || c.currency_code || CASE WHEN NULLIF(h.note,'') IS NOT NULL THEN ' — ' || h.note ELSE '' END`,
        sourceExpr: `'check_status_history'`,
        sourcePkExpr: 'h.id',
      };
    },
  },

  // 7B) Check replacements
  {
    key: 'chk_rep',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['CHECK_REPLACED'],
    staticStatuses: ['CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'cr.created_at',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const ek = `'CHK_REP:' || cr.id::text`;
      const amtExpr = `ROUND(c.amount::numeric, 2)::float8`;
      const joins = [`JOIN checks c ON c.id = cr.returned_check_id AND c.company_id = cr.company_id`];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN ${pTbl} p ON p.id = c.party_id AND p.company_id = c.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = c.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = cr.created_by_user_id`);
      }
      const pJoined = joins.some((j) => j.includes(`LEFT JOIN ${pTbl} p`));
      return {
        fromSql: `FROM check_replacements cr ${joins.join(' ')}`,
        baseWhere: `cr.company_id = ${ctx.pCompanyId}
          AND c.party_type = ${ctx.pPartyType}
          AND c.party_id IS NOT NULL
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'cr.created_at',
        rowIdExpr: `'chk-rep-' || cr.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'c.party_id',
        partyNameExpr: pJoined ? `COALESCE(p.name, c.party_name, '—')` : `COALESCE(c.party_name, '—')`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'CHECK_REPLACED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'CHECK'`,
        referenceIdExpr: 'c.id',
        referenceNoExpr: 'c.check_no',
        statusExpr: `'CONFIRMED'`,
        amountExpr: amtExpr,
        currencyExpr: 'c.currency_code',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'cr.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'cr.note',
        descriptionExpr: `'معالجة الشيك المرتجع رقم ' || c.check_no || ' (' || cr.kind || ')' || CASE WHEN NULLIF(cr.note,'') IS NOT NULL THEN ' — ' || cr.note ELSE '' END`,
        sourceExpr: `'check_replacements'`,
        sourcePkExpr: 'cr.id',
      };
    },
  },

  // 7C) Check endorsed to supplier
  {
    key: 'chk_end_sup',
    sides: ['SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['CHECK_ENDORSED'],
    staticStatuses: ['CONFIRMED', 'CANCELLED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'COALESCE(v.confirmed_at, c.updated_at)',
    build: (ctx) => {
      const ek = `'CHK_END_SUP:' || c.id::text`;
      const amtExpr = `ROUND(c.amount::numeric, 2)::float8`;
      const joins = [
        `JOIN voucher_lines vl ON vl.id = c.used_in_voucher_line_id AND vl.company_id = c.company_id`,
        `JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id`,
      ];
      if (ctx.needPartyJoins || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN suppliers s ON s.id = v.party_id AND s.company_id = v.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = v.created_by_user_id`);
      }
      const sJoined = joins.some((j) => j.includes(`LEFT JOIN suppliers s`));
      return {
        fromSql: `FROM checks c ${joins.join(' ')}`,
        baseWhere: `c.company_id = ${ctx.pCompanyId}
          AND v.party_type = 'SUPPLIER'
          AND v.party_id IS NOT NULL
          AND COALESCE(c.party_type, '') <> 'SUPPLIER'
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'COALESCE(v.confirmed_at, c.updated_at)',
        rowIdExpr: `'chk-end-sup-' || c.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'v.party_id',
        partyNameExpr: sJoined ? `COALESCE(s.name, v.party_name, '—')` : `COALESCE(v.party_name, '—')`,
        partyCodeExpr: sJoined ? 's.code' : 'NULL::text',
        partyPhoneExpr: sJoined ? 's.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: 'NULL::uuid',
        salesRepNameExpr: 'NULL::text',
        activityTypeExpr: `'CHECK_ENDORSED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'CHECK'`,
        referenceIdExpr: 'c.id',
        referenceNoExpr: 'c.check_no',
        statusExpr: `CASE WHEN c.status = 'RETURNED' THEN 'CANCELLED' ELSE 'CONFIRMED' END`,
        amountExpr: amtExpr,
        currencyExpr: 'c.currency_code',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'v.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `'تظهير شيك رقم ' || c.check_no || ' (' || c.bank_name || ') بسند ' || v.voucher_no || ' — ' || COALESCE((${amtExpr})::text, '0') || ' ' || c.currency_code`,
        sourceExpr: `'checks'`,
        sourcePkExpr: 'c.id',
      };
    },
  },

  // 8A) Party collection notes
  {
    key: 'col_note',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'ADMIN',
    staticActivityTypes: ['COLLECTION_NOTE'],
    staticStatuses: ['ACTIVE'],
    hasAmountAlwaysNull: true,
    orderEventAtExpr: 'pcn.created_at',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const ek = `'COL_NOTE:' || pcn.id::text`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN ${pTbl} p ON p.id = pcn.party_id AND p.company_id = pcn.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = pcn.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = pcn.created_by_user_id`);
      }
      const pJoined = joins.some((j) => j.includes(`LEFT JOIN ${pTbl} p`));
      return {
        fromSql: `FROM party_collection_notes pcn ${joins.join(' ')}`,
        baseWhere: `pcn.company_id = ${ctx.pCompanyId}
          AND pcn.party_type = ${ctx.pPartyType}
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'pcn.created_at',
        rowIdExpr: `'col-note-' || pcn.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'pcn.party_id',
        partyNameExpr: pJoined ? `COALESCE(p.name, '—')` : `'—'`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'COLLECTION_NOTE'`,
        categoryGroupExpr: `'ADMIN'`,
        referenceTypeExpr: ctx.isCust ? `'CUSTOMER'` : `'SUPPLIER'`,
        referenceIdExpr: 'pcn.party_id',
        referenceNoExpr: pJoined ? 'p.code' : 'NULL::text',
        statusExpr: `'ACTIVE'`,
        amountExpr: 'NULL::float8',
        currencyExpr: 'NULL::text',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'pcn.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `COALESCE(pcn.note, 'ملاحظة متابعة')`,
        sourceExpr: `'party_collection_notes'`,
        sourcePkExpr: 'pcn.id',
      };
    },
  },

  // 8B) Party collection profiles
  {
    key: 'col_prof',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: 'ADMIN',
    staticActivityTypes: ['PARTY_PROFILE'],
    staticStatuses: ['ACTIVE'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'pcp.updated_at',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const secExpr = `FLOOR(EXTRACT(EPOCH FROM pcp.updated_at))::bigint::text`;
      const ek = `'COL_PROF:' || pcp.party_id::text || ':' || (${secExpr})`;
      const limExpr = `ROUND(pcp.credit_limit::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN ${pTbl} p ON p.id = pcp.party_id AND p.company_id = pcp.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = pcp.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = pcp.updated_by_user_id`);
      }
      const pJoined = joins.some((j) => j.includes(`LEFT JOIN ${pTbl} p`));
      return {
        fromSql: `FROM party_collection_profiles pcp ${joins.join(' ')}`,
        baseWhere: `pcp.company_id = ${ctx.pCompanyId}
          AND pcp.party_type = ${ctx.pPartyType}
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'pcp.updated_at',
        rowIdExpr: `'col-prof-' || pcp.party_id::text || '-' || (${secExpr})`,
        eventKeyExpr: ek,
        partyIdExpr: 'pcp.party_id',
        partyNameExpr: pJoined ? `COALESCE(p.name, '—')` : `'—'`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'PARTY_PROFILE'`,
        categoryGroupExpr: `'ADMIN'`,
        referenceTypeExpr: ctx.isCust ? `'CUSTOMER'` : `'SUPPLIER'`,
        referenceIdExpr: 'pcp.party_id',
        referenceNoExpr: pJoined ? 'p.code' : 'NULL::text',
        statusExpr: `'ACTIVE'`,
        amountExpr: limExpr,
        currencyExpr: 'pcp.credit_limit_currency',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'pcp.updated_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `'تحديث ملف المتابعة' || CASE WHEN pcp.credit_limit IS NOT NULL THEN ' — سقف الائتمان: ' || (${limExpr})::text || ' ' || COALESCE(pcp.credit_limit_currency, '') ELSE '' END`,
        sourceExpr: `'party_collection_profiles'`,
        sourcePkExpr: 'pcp.party_id',
      };
    },
  },

  // 9A) Customer discounts created
  {
    key: 'disc_cr',
    sides: ['CUSTOMER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['CUSTOMER_DISCOUNT'],
    staticStatuses: ['CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'cd.created_at',
    build: (ctx) => {
      const ek = `'DISC_CR:' || cd.id::text`;
      const amtExpr = `ROUND(cd.amount::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN customers c ON c.id = cd.customer_id AND c.company_id = cd.company_id`);
      }
      if (ctx.needPartyJoins || ctx.needSalesRepFilter) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = c.sales_rep_id AND sr.company_id = cd.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = cd.created_by_user_id`);
      }
      const cJoined = joins.some((j) => j.includes('JOIN customers c'));
      return {
        fromSql: `FROM customer_discounts cd ${joins.join(' ')}`,
        baseWhere: `cd.company_id = ${ctx.pCompanyId} AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'cd.created_at',
        rowIdExpr: `'disc-cr-' || cd.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'cd.customer_id',
        partyNameExpr: cJoined ? 'c.name' : `'—'`,
        partyCodeExpr: cJoined ? 'c.code' : 'NULL::text',
        partyPhoneExpr: cJoined ? 'c.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: cJoined ? 'c.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'CUSTOMER_DISCOUNT'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'CUSTOMER_DISCOUNT'`,
        referenceIdExpr: 'cd.id',
        referenceNoExpr: 'cd.discount_no',
        statusExpr: `'CONFIRMED'`,
        amountExpr: amtExpr,
        currencyExpr: 'cd.currency_code',
        financialDeltaExpr: `-(${amtExpr})`,
        actorUserIdExpr: 'cd.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'cd.created_by_user_id',
        approverNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        reasonExpr: 'cd.notes',
        descriptionExpr: `'منح حسم عميل ' || cd.discount_no || ': ' || COALESCE((${amtExpr})::text, '0') || ' ' || cd.currency_code || CASE WHEN NULLIF(cd.description,'') IS NOT NULL THEN ' — ' || cd.description ELSE '' END`,
        sourceExpr: `'customer_discounts'`,
        sourcePkExpr: 'cd.id',
      };
    },
  },

  // 9B) Customer discounts cancelled
  {
    key: 'disc_ca',
    sides: ['CUSTOMER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['CUSTOMER_DISCOUNT_CANCELLED'],
    staticStatuses: ['CANCELLED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'cd.cancelled_at',
    build: (ctx) => {
      const ek = `'DISC_CA:' || cd.id::text`;
      const amtExpr = `ROUND(cd.amount::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN customers c ON c.id = cd.customer_id AND c.company_id = cd.company_id`);
      }
      if (ctx.needPartyJoins || ctx.needSalesRepFilter) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = c.sales_rep_id AND sr.company_id = cd.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = cd.created_by_user_id`);
      }
      const cJoined = joins.some((j) => j.includes('JOIN customers c'));
      return {
        fromSql: `FROM customer_discounts cd ${joins.join(' ')}`,
        baseWhere: `cd.company_id = ${ctx.pCompanyId}
          AND cd.status = 'CANCELLED'
          AND cd.cancelled_at IS NOT NULL
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'cd.cancelled_at',
        rowIdExpr: `'disc-ca-' || cd.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'cd.customer_id',
        partyNameExpr: cJoined ? 'c.name' : `'—'`,
        partyCodeExpr: cJoined ? 'c.code' : 'NULL::text',
        partyPhoneExpr: cJoined ? 'c.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: cJoined ? 'c.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'CUSTOMER_DISCOUNT_CANCELLED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'CUSTOMER_DISCOUNT'`,
        referenceIdExpr: 'cd.id',
        referenceNoExpr: 'cd.discount_no',
        statusExpr: `'CANCELLED'`,
        amountExpr: amtExpr,
        currencyExpr: 'cd.currency_code',
        financialDeltaExpr: amtExpr,
        actorUserIdExpr: 'cd.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'cd.cancellation_reason',
        descriptionExpr: `'إلغاء حسم عميل ' || cd.discount_no || CASE WHEN NULLIF(cd.cancellation_reason,'') IS NOT NULL THEN ' — ' || cd.cancellation_reason ELSE '' END`,
        sourceExpr: `'customer_discounts'`,
        sourcePkExpr: 'cd.id',
      };
    },
  },

  // 9C) Legacy statement import batches
  {
    key: 'lgc_imp',
    sides: ['CUSTOMER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['LEGACY_STATEMENT_IMPORT'],
    staticStatuses: ['CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'b.created_at',
    build: (ctx) => {
      const ek = `'LGC_IMP:' || b.id::text`;
      const amtExpr = `ROUND(GREATEST(b.total_debit, b.total_credit, b.opening_balance_debit, b.opening_balance_credit)::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN customers c ON c.id = b.customer_id AND c.company_id = b.company_id`);
      }
      if (ctx.needPartyJoins || ctx.needSalesRepFilter) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = c.sales_rep_id AND sr.company_id = b.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = b.imported_by_user_id`);
      }
      const cJoined = joins.some((j) => j.includes('JOIN customers c'));
      return {
        fromSql: `FROM customer_legacy_statement_batches b ${joins.join(' ')}`,
        baseWhere: `b.company_id = ${ctx.pCompanyId} AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'b.created_at',
        rowIdExpr: `'lgc-' || b.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'b.customer_id',
        partyNameExpr: cJoined ? 'c.name' : `'—'`,
        partyCodeExpr: cJoined ? 'c.code' : 'NULL::text',
        partyPhoneExpr: cJoined ? 'c.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: cJoined ? 'c.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: `'LEGACY_STATEMENT_IMPORT'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'LEGACY_STATEMENT_IMPORT'`,
        referenceIdExpr: 'b.id',
        referenceNoExpr: 'b.file_name',
        statusExpr: `'CONFIRMED'`,
        amountExpr: amtExpr,
        currencyExpr: `COALESCE(NULLIF(BTRIM(b.currency_code), ''), (SELECT NULLIF(UPPER(BTRIM(co.default_currency_code)), '') FROM companies co WHERE co.id = b.company_id), 'USD')`,
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'b.imported_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `'استيراد كشف حساب قديم: ' || b.file_name || ' (' || b.row_count || ' صف)'`,
        sourceExpr: `'customer_legacy_statement_batches'`,
        sourcePkExpr: 'b.id',
      };
    },
  },

  // 10A) External jobs created (Supplier)
  {
    key: 'ej_cr',
    sides: ['SUPPLIER'],
    staticCategory: 'ADMIN',
    staticActivityTypes: ['EXTERNAL_JOB_CREATED'],
    staticStatuses: ['DRAFT', 'CONFIRMED'],
    hasAmountAlwaysNull: true,
    orderEventAtExpr: 'ej.created_at',
    build: (ctx) => {
      const ek = `'EJ_CR:' || ej.id::text`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN suppliers s ON s.id = ej.supplier_id AND s.company_id = ej.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = ej.created_by_user_id`);
      }
      const sJoined = joins.some((j) => j.includes('JOIN suppliers s'));
      return {
        fromSql: `FROM external_jobs ej ${joins.join(' ')}`,
        baseWhere: `ej.company_id = ${ctx.pCompanyId} AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'ej.created_at',
        rowIdExpr: `'ej-cr-' || ej.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'ej.supplier_id',
        partyNameExpr: sJoined ? 's.name' : `'—'`,
        partyCodeExpr: sJoined ? 's.code' : 'NULL::text',
        partyPhoneExpr: sJoined ? 's.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: 'NULL::uuid',
        salesRepNameExpr: 'NULL::text',
        activityTypeExpr: `'EXTERNAL_JOB_CREATED'`,
        categoryGroupExpr: `'ADMIN'`,
        referenceTypeExpr: `'EXTERNAL_JOB'`,
        referenceIdExpr: 'ej.id',
        referenceNoExpr: 'ej.job_no',
        statusExpr: `CASE WHEN ej.document_status = 'DRAFT' THEN 'DRAFT' ELSE 'CONFIRMED' END`,
        amountExpr: 'NULL::float8',
        currencyExpr: 'NULL::text',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'ej.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `'مهمة مصنعية خارجية رقم ' || ej.job_no`,
        sourceExpr: `'external_jobs'`,
        sourcePkExpr: 'ej.id',
      };
    },
  },

  // 10B) External jobs fee posted (Supplier)
  {
    key: 'ej_fee',
    sides: ['SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['EXTERNAL_JOB_FEE_POSTED'],
    staticStatuses: ['CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'ej.fee_posted_at',
    build: (ctx) => {
      const ek = `'EJ_FEE:' || ej.id::text`;
      const amtExpr = `ROUND(ej.fee_amount::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN suppliers s ON s.id = ej.supplier_id AND s.company_id = ej.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = ej.created_by_user_id`);
      }
      const sJoined = joins.some((j) => j.includes('JOIN suppliers s'));
      return {
        fromSql: `FROM external_jobs ej ${joins.join(' ')}`,
        baseWhere: `ej.company_id = ${ctx.pCompanyId}
          AND ej.fee_posted_at IS NOT NULL
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'ej.fee_posted_at',
        rowIdExpr: `'ej-fee-' || ej.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'ej.supplier_id',
        partyNameExpr: sJoined ? 's.name' : `'—'`,
        partyCodeExpr: sJoined ? 's.code' : 'NULL::text',
        partyPhoneExpr: sJoined ? 's.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: 'NULL::uuid',
        salesRepNameExpr: 'NULL::text',
        activityTypeExpr: `'EXTERNAL_JOB_FEE_POSTED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'EXTERNAL_JOB'`,
        referenceIdExpr: 'ej.id',
        referenceNoExpr: 'ej.job_no',
        statusExpr: `'CONFIRMED'`,
        amountExpr: amtExpr,
        currencyExpr: 'ej.fee_currency_code',
        financialDeltaExpr: `-(${amtExpr})`,
        actorUserIdExpr: 'ej.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `'ترحيل أجرة مهمة مصنعية ' || ej.job_no || ' (' || COALESCE((${amtExpr})::text, '0') || ' ' || COALESCE(ej.fee_currency_code, '') || ')'`,
        sourceExpr: `'external_jobs'`,
        sourcePkExpr: 'ej.id',
      };
    },
  },

  // 10C) External jobs voided (Supplier)
  {
    key: 'ej_vd',
    sides: ['SUPPLIER'],
    staticCategory: 'ADMIN',
    staticActivityTypes: ['EXTERNAL_JOB_VOIDED'],
    staticStatuses: ['VOIDED'],
    hasAmountAlwaysNull: true,
    orderEventAtExpr: 'ej.updated_at',
    build: (ctx) => {
      const ek = `'EJ_VD:' || ej.id::text`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN suppliers s ON s.id = ej.supplier_id AND s.company_id = ej.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = ej.created_by_user_id`);
      }
      const sJoined = joins.some((j) => j.includes('JOIN suppliers s'));
      return {
        fromSql: `FROM external_jobs ej ${joins.join(' ')}`,
        baseWhere: `ej.company_id = ${ctx.pCompanyId}
          AND ej.document_status = 'VOIDED'
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'ej.updated_at',
        rowIdExpr: `'ej-vd-' || ej.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'ej.supplier_id',
        partyNameExpr: sJoined ? 's.name' : `'—'`,
        partyCodeExpr: sJoined ? 's.code' : 'NULL::text',
        partyPhoneExpr: sJoined ? 's.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: 'NULL::uuid',
        salesRepNameExpr: 'NULL::text',
        activityTypeExpr: `'EXTERNAL_JOB_VOIDED'`,
        categoryGroupExpr: `'ADMIN'`,
        referenceTypeExpr: `'EXTERNAL_JOB'`,
        referenceIdExpr: 'ej.id',
        referenceNoExpr: 'ej.job_no',
        statusExpr: `'VOIDED'`,
        amountExpr: 'NULL::float8',
        currencyExpr: 'NULL::text',
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'ej.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'ej.notes',
        descriptionExpr: `'إلغاء مهمة مصنعية رقم ' || ej.job_no`,
        sourceExpr: `'external_jobs'`,
        sourcePkExpr: 'ej.id',
      };
    },
  },

  // 10D) External service invoices posted (Supplier)
  {
    key: 'esi_cr',
    sides: ['SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['SERVICE_INVOICE_POSTED'],
    staticStatuses: ['CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'esi.created_at',
    build: (ctx) => {
      const ek = `'ESI_CR:' || esi.id::text`;
      const amtExpr = `ROUND(esi.total::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN suppliers s ON s.id = esi.supplier_id AND s.company_id = esi.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users uc ON uc.id = esi.created_by`);
      }
      const sJoined = joins.some((j) => j.includes('JOIN suppliers s'));
      return {
        fromSql: `FROM external_service_invoices esi ${joins.join(' ')}`,
        baseWhere: `esi.company_id = ${ctx.pCompanyId} AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'esi.created_at',
        rowIdExpr: `'esi-cr-' || esi.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'esi.supplier_id',
        partyNameExpr: sJoined ? 's.name' : `'—'`,
        partyCodeExpr: sJoined ? 's.code' : 'NULL::text',
        partyPhoneExpr: sJoined ? 's.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: 'NULL::uuid',
        salesRepNameExpr: 'NULL::text',
        activityTypeExpr: `'SERVICE_INVOICE_POSTED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'EXTERNAL_SERVICE_INVOICE'`,
        referenceIdExpr: 'esi.id',
        referenceNoExpr: 'esi.invoice_no',
        statusExpr: `'CONFIRMED'`,
        amountExpr: amtExpr,
        currencyExpr: 'esi.currency_code',
        financialDeltaExpr: `-(${amtExpr})`,
        actorUserIdExpr: 'esi.created_by',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(uc.full_name, uc.username)` : 'NULL::text',
        approverUserIdExpr: 'esi.created_by',
        approverNameExpr: ctx.needUserJoins ? `COALESCE(uc.full_name, uc.username)` : 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `COALESCE(esi.notes, 'فاتورة خدمات مصنعية — فاتورة مورد ' || esi.supplier_invoice_no) || ' (' || esi.invoice_no || ') — ' || COALESCE((${amtExpr})::text, '0') || ' ' || COALESCE(esi.currency_code, '')`,
        sourceExpr: `'external_service_invoices'`,
        sourcePkExpr: 'esi.id',
      };
    },
  },

  // 10E) External service invoices voided (Supplier)
  {
    key: 'esi_vd',
    sides: ['SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['SERVICE_INVOICE_VOIDED'],
    staticStatuses: ['VOIDED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'esi.voided_at',
    build: (ctx) => {
      const ek = `'ESI_VD:' || esi.id::text`;
      const amtExpr = `ROUND(esi.total::numeric, 2)::float8`;
      const joins: string[] = [];
      if (ctx.needPartyJoins || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN suppliers s ON s.id = esi.supplier_id AND s.company_id = esi.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users uv ON uv.id = esi.voided_by`);
      }
      const sJoined = joins.some((j) => j.includes('JOIN suppliers s'));
      return {
        fromSql: `FROM external_service_invoices esi ${joins.join(' ')}`,
        baseWhere: `esi.company_id = ${ctx.pCompanyId}
          AND esi.status = 'VOIDED'
          AND esi.voided_at IS NOT NULL
          AND ${notInAuditEkSql(ctx, ek)}`,
        eventAtExpr: 'esi.voided_at',
        rowIdExpr: `'esi-vd-' || esi.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'esi.supplier_id',
        partyNameExpr: sJoined ? 's.name' : `'—'`,
        partyCodeExpr: sJoined ? 's.code' : 'NULL::text',
        partyPhoneExpr: sJoined ? 's.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: 'NULL::uuid',
        salesRepNameExpr: 'NULL::text',
        activityTypeExpr: `'SERVICE_INVOICE_VOIDED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'EXTERNAL_SERVICE_INVOICE'`,
        referenceIdExpr: 'esi.id',
        referenceNoExpr: 'esi.invoice_no',
        statusExpr: `'VOIDED'`,
        amountExpr: amtExpr,
        currencyExpr: 'esi.currency_code',
        financialDeltaExpr: amtExpr,
        actorUserIdExpr: 'esi.voided_by',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(uv.full_name, uv.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: `'إلغاء فاتورة خدمات مصنعية رقم ' || esi.invoice_no`,
        sourceExpr: `'external_service_invoices'`,
        sourcePkExpr: 'esi.id',
      };
    },
  },

  // 10F) External service invoice revisions (Supplier)
  {
    key: 'esi_rev',
    sides: ['SUPPLIER'],
    staticCategory: 'FINANCIAL',
    staticActivityTypes: ['SERVICE_INVOICE_REVISED'],
    staticStatuses: ['CONFIRMED'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'r.created_at',
    build: (ctx) => {
      const ek = `'ESI_REV:' || r.invoice_id::text || ':' || COALESCE(r.revision_no::text, r.id::text)`;
      const amtExpr = `ROUND(COALESCE(r.total_after, ABS(r.total_after - r.total_before))::numeric, 2)::float8`;
      const deltaExpr = `ROUND((-(r.total_after - r.total_before))::numeric, 2)::float8`;
      const joins = [
        `JOIN external_service_invoices esi ON esi.id = r.invoice_id AND esi.company_id = r.company_id`,
      ];
      if (ctx.needPartyJoins || (ctx.mode === 'AGG' && !ctx.searchCtx) || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`JOIN suppliers s ON s.id = esi.supplier_id AND s.company_id = r.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = r.created_by`);
      }
      const sJoined = joins.some((j) => j.includes('JOIN suppliers s'));
      return {
        fromSql: `FROM external_service_invoice_revisions r ${joins.join(' ')}`,
        baseWhere: `r.company_id = ${ctx.pCompanyId}
          AND ${notInAuditEkSql(ctx, ek)}
          AND NOT EXISTS (
            SELECT 1 FROM audit_logs al_r
            WHERE al_r.company_id = ${ctx.pCompanyId}
              AND COALESCE(al_r.details->>'_partyAudit', '') <> 'true'
              AND al_r.action = 'SERVICE_INVOICE_REVISED'
              AND al_r.entity_id = r.invoice_id
              AND COALESCE(NULLIF(BTRIM(al_r.details->>'revisionNo'), ''), al_r.id::text) = COALESCE(r.revision_no::text, r.id::text)
          )`,
        eventAtExpr: 'r.created_at',
        rowIdExpr: `'esi-rev-' || r.id::text`,
        eventKeyExpr: ek,
        partyIdExpr: 'esi.supplier_id',
        partyNameExpr: sJoined ? 's.name' : `'—'`,
        partyCodeExpr: sJoined ? 's.code' : 'NULL::text',
        partyPhoneExpr: sJoined ? 's.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: 'NULL::uuid',
        salesRepNameExpr: 'NULL::text',
        activityTypeExpr: `'SERVICE_INVOICE_REVISED'`,
        categoryGroupExpr: `'FINANCIAL'`,
        referenceTypeExpr: `'EXTERNAL_SERVICE_INVOICE'`,
        referenceIdExpr: 'r.invoice_id',
        referenceNoExpr: 'esi.invoice_no',
        statusExpr: `'CONFIRMED'`,
        amountExpr: amtExpr,
        currencyExpr: 'r.currency_code',
        financialDeltaExpr: deltaExpr,
        actorUserIdExpr: 'r.created_by',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'r.reason',
        descriptionExpr: `'تسوية فاتورة خدمات مصنعية ' || esi.invoice_no || ' (تعديل ' || r.revision_no || ')' || CASE WHEN NULLIF(r.reason,'') IS NOT NULL THEN ' — ' || r.reason ELSE '' END`,
        sourceExpr: `'external_service_invoice_revisions'`,
        sourcePkExpr: 'r.id',
      };
    },
  },

  // 11) Priority 3: legacy party_activity_logs
  {
    key: 'pal_legacy',
    sides: ['CUSTOMER', 'SUPPLIER'],
    staticCategory: null,
    staticActivityTypes: null,
    staticStatuses: ['CONFIRMED', 'CANCELLED', 'INACTIVE'],
    hasAmountAlwaysNull: false,
    orderEventAtExpr: 'l.created_at',
    build: (ctx) => {
      const pTbl = ctx.isCust ? 'customers' : 'suppliers';
      const rType = ctx.isCust ? "'SALES_RETURN'" : "'PURCHASE_RETURN'";
      const ek = palEventKeyExpr(ctx.isCust);
      const actExpr = PAL_ACT_EXPR;
      const catExpr = `CASE WHEN (${actExpr}) IN (${sqlInList(FIN_TYPES_SQL_LIST)}) THEN 'FINANCIAL' ELSE 'ADMIN' END`;
      const stExpr = `CASE
        WHEN (${actExpr}) LIKE '%CANCELLED%' OR (${actExpr}) LIKE '%VOIDED%' THEN 'CANCELLED'
        WHEN (${actExpr}) = 'PARTY_DEACTIVATED' THEN 'INACTIVE'
        ELSE 'CONFIRMED'
      END`;
      const amtExpr = `ROUND(l.amount::numeric, 2)::float8`;
      const curExpr = `NULLIF(UPPER(BTRIM(COALESCE(l.currency_code, ''))), '')`;

      const joins: string[] = [];
      if (ctx.needPartyJoins || ctx.needSalesRepFilter || (ctx.hasSearch && !ctx.searchCtx)) {
        joins.push(`LEFT JOIN ${pTbl} p ON p.id = l.party_id AND p.company_id = l.company_id`);
      }
      if (ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter)) {
        joins.push(`LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = l.company_id`);
      }
      if (ctx.needUserJoins) {
        joins.push(`LEFT JOIN users u ON u.id = l.created_by_user_id`);
      }
      const pJoined = joins.some((j) => j.includes(`LEFT JOIN ${pTbl} p`));

      const antiDiscSql = ctx.isCust
        ? `AND NOT (l.activity_type = 'CUSTOMER_DISCOUNT' AND l.reference_id IS NOT NULL AND EXISTS (SELECT 1 FROM customer_discounts d2 WHERE d2.company_id = ${ctx.pCompanyId} AND d2.id = l.reference_id))
           AND NOT (l.activity_type = 'CUSTOMER_DISCOUNT_CANCELLED' AND l.reference_id IS NOT NULL AND EXISTS (SELECT 1 FROM customer_discounts d2 WHERE d2.company_id = ${ctx.pCompanyId} AND d2.id = l.reference_id AND d2.status = 'CANCELLED' AND d2.cancelled_at IS NOT NULL))`
        : '';

      return {
        fromSql: `FROM party_activity_logs l ${joins.join(' ')}`,
        baseWhere: `l.company_id = ${ctx.pCompanyId}
          AND l.party_type = ${ctx.pPartyType}
          AND ${notInAuditEkSql(ctx, ek)}
          AND ${ctx.useSuppCtes
            ? `NOT (l.id::text = ANY (SELECT apl.pl_id FROM audit_pl_supp apl))`
            : `NOT EXISTS (
                SELECT 1 FROM audit_logs al_p2
                WHERE al_p2.company_id = ${ctx.pCompanyId}
                  AND (al_p2.details->>'_partyAudit') = 'true'
                  AND (al_p2.details->>'partyLogId') IS NOT NULL
                  AND (al_p2.details->>'partyLogId') = l.id::text
              )`}
          AND NOT (l.activity_type = 'CREATED' AND l.party_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM ${pTbl} p2 WHERE p2.company_id = ${ctx.pCompanyId} AND p2.id = l.party_id
          ))
          AND NOT (l.activity_type = 'PAYMENT' AND l.reference_type = 'VOUCHER' AND l.reference_id IS NOT NULL AND (
            EXISTS (SELECT 1 FROM vouchers v2 WHERE v2.company_id = ${ctx.pCompanyId} AND v2.id = l.reference_id AND v2.party_type = ${ctx.pPartyType} AND v2.party_id IS NOT NULL AND (v2.confirmed_at IS NOT NULL OR v2.status IN ('CONFIRMED', 'CANCELLED')))
            OR EXISTS (SELECT 1 FROM audit_logs al2 WHERE al2.company_id = ${ctx.pCompanyId} AND COALESCE(al2.details->>'_partyAudit','') <> 'true' AND al2.action = 'VOUCHER_CONFIRMED' AND al2.entity_id = l.reference_id)
          ))
          ${antiDiscSql}
          AND NOT (l.activity_type = 'RETURN' AND l.reference_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM return_invoices r2 WHERE r2.company_id = ${ctx.pCompanyId} AND r2.id = l.reference_id AND r2.return_type = ${rType} AND (r2.posted_at IS NOT NULL OR r2.status IN ('CONFIRMED', 'CANCELLED'))
          ))
          AND NOT (l.activity_type = 'RETURN_INVOICE_REVERSAL' AND l.reference_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM return_invoices r2 WHERE r2.company_id = ${ctx.pCompanyId} AND r2.id = l.reference_id AND r2.return_type = ${rType} AND r2.status = 'CANCELLED'
          ))`,
        eventAtExpr: 'l.created_at',
        rowIdExpr: 'l.id::text',
        eventKeyExpr: ek,
        partyIdExpr: 'l.party_id',
        partyNameExpr: pJoined ? `COALESCE(p.name, l.party_name, '—')` : `COALESCE(l.party_name, '—')`,
        partyCodeExpr: pJoined ? 'p.code' : 'NULL::text',
        partyPhoneExpr: pJoined ? 'p.phone' : 'NULL::text',
        partyDeletedExpr: 'false',
        salesRepIdExpr: ctx.isCust && pJoined ? 'p.sales_rep_id' : 'NULL::uuid',
        salesRepNameExpr: ctx.isCust && (ctx.needPartyJoins || ctx.needSalesRepFilter) ? 'sr.full_name' : 'NULL::text',
        activityTypeExpr: actExpr,
        categoryGroupExpr: catExpr,
        referenceTypeExpr: 'l.reference_type',
        referenceIdExpr: 'l.reference_id',
        referenceNoExpr: 'l.reference_no',
        statusExpr: stExpr,
        amountExpr: amtExpr,
        currencyExpr: curExpr,
        financialDeltaExpr: 'NULL::float8',
        actorUserIdExpr: 'l.created_by_user_id',
        actorNameExpr: ctx.needUserJoins ? `COALESCE(u.full_name, u.username)` : 'NULL::text',
        approverUserIdExpr: 'NULL::uuid',
        approverNameExpr: 'NULL::text',
        reasonExpr: 'NULL::text',
        descriptionExpr: 'l.description',
        sourceExpr: `'party_activity_logs'`,
        sourcePkExpr: 'l.id',
      };
    },
  },
];

function armMatchesStaticPrune(
  arm: ArmDef,
  partyType: PartyType,
  filters: {
    categoryGroup?: PartyAuditCategoryGroup;
    activityTypes: string[] | null;
    statuses: string[] | null;
    currencyCode: string | null;
    amountMin: number | null;
    amountMax: number | null;
    kpiFilter?: PartyAuditKpiKey;
  },
  canSeeCost: boolean,
): boolean {
  if (!arm.sides.includes(partyType)) return false;
  if (filters.categoryGroup && arm.staticCategory && arm.staticCategory !== filters.categoryGroup) return false;
  if (filters.activityTypes && filters.activityTypes.length > 0 && arm.staticActivityTypes) {
    if (!arm.staticActivityTypes.some((t) => filters.activityTypes!.includes(t))) return false;
  }
  if (filters.statuses && filters.statuses.length > 0 && arm.staticStatuses) {
    if (!arm.staticStatuses.some((s) => filters.statuses!.includes(s))) return false;
  }
  if (canSeeCost && arm.hasAmountAlwaysNull) {
    if (filters.currencyCode || filters.amountMin !== undefined && filters.amountMin !== null || filters.amountMax !== undefined && filters.amountMax !== null) {
      return false;
    }
  }
  if (filters.kpiFilter && filters.kpiFilter !== 'all') {
    if (filters.kpiFilter === 'financialOps' && arm.staticCategory === 'ADMIN') return false;
    if (filters.kpiFilter === 'accountsCreated' && arm.staticActivityTypes) {
      if (!arm.staticActivityTypes.some((t) => t === 'PARTY_CREATED' || t === 'CREATED')) return false;
    }
    if (filters.kpiFilter === 'priceEdits' && arm.staticActivityTypes) {
      if (!arm.staticActivityTypes.includes('PRICE_EDIT')) return false;
    }
    if (filters.kpiFilter === 'modifications' && arm.staticActivityTypes) {
      if (!arm.staticActivityTypes.some((t) => MOD_TYPES_SET.has(t))) return false;
    }
    if (filters.kpiFilter === 'returns' && arm.staticActivityTypes) {
      if (!arm.staticActivityTypes.some((t) => RETURN_TYPES_SET.has(t))) return false;
    }
    if (filters.kpiFilter === 'cancellations' && arm.staticActivityTypes && arm.staticStatuses) {
      const okAct = arm.staticActivityTypes.some((t) => CANCEL_TYPES_SET.has(t));
      const okSt = arm.staticStatuses.some((s) => s === 'VOIDED' || s === 'CANCELLED');
      if (!okAct && !okSt) return false;
    }
    if (filters.kpiFilter === 'deletionsAndDisabled' && arm.staticActivityTypes && arm.staticStatuses) {
      const okAct = arm.staticActivityTypes.some((t) => DEL_TYPES_SET.has(t));
      const okSt = arm.staticStatuses.some((s) => s === 'DELETED' || s === 'INACTIVE');
      if (!okAct && !okSt) return false;
    }
  }
  return true;
}

function buildArmWherePredicate(arm: ArmDef, parts: ArmSqlParts, ctx: BuildContext): string {
  const conds: string[] = [parts.baseWhere];

  if (ctx.pFromTs) conds.push(`(${parts.eventAtExpr}) >= ${ctx.pFromTs}::timestamptz`);
  if (ctx.pToExTs) conds.push(`(${parts.eventAtExpr}) < ${ctx.pToExTs}::timestamptz`);
  if (ctx.pPartyId) conds.push(`(${parts.partyIdExpr}) = ${ctx.pPartyId}::uuid`);

  if (ctx.isCust) {
    if (ctx.salesRepUnassigned) conds.push(`(${parts.salesRepIdExpr}) IS NULL`);
    else if (ctx.pSalesRepId) conds.push(`(${parts.salesRepIdExpr}) = ${ctx.pSalesRepId}::uuid`);
  } else if (ctx.pSalesRepId) {
    // في حالة الموردين salesRepId دائماً null؛ إن حُددت تصفية لمندوب محدد فلا تطابق الموردين
    conds.push('FALSE');
  }

  if (ctx.pActorUserId) conds.push(`(${parts.actorUserIdExpr}) = ${ctx.pActorUserId}::uuid`);
  if (ctx.pCategoryGroup && !arm.staticCategory) conds.push(`(${parts.categoryGroupExpr}) = ${ctx.pCategoryGroup}`);
  if (ctx.pActivityTypes) conds.push(`(${parts.activityTypeExpr}) = ANY(${ctx.pActivityTypes}::text[])`);
  if (ctx.pStatuses) conds.push(`(${parts.statusExpr}) = ANY(${ctx.pStatuses}::text[])`);

  if (ctx.canSeeCost) {
    if (ctx.pCurrencyCode) conds.push(`(${parts.currencyExpr}) = ${ctx.pCurrencyCode}`);
    if (ctx.pAmountMin !== null) conds.push(`(${parts.amountExpr}) IS NOT NULL AND (${parts.amountExpr}) >= ${ctx.pAmountMin}::float8`);
    if (ctx.pAmountMax !== null) conds.push(`(${parts.amountExpr}) IS NOT NULL AND (${parts.amountExpr}) <= ${ctx.pAmountMax}::float8`);
  }

  if (ctx.kpiFilter && ctx.kpiFilter !== 'all') {
    if (ctx.kpiFilter === 'accountsCreated') {
      conds.push(`(${parts.activityTypeExpr}) IN ('PARTY_CREATED', 'CREATED')`);
    } else if (ctx.kpiFilter === 'financialOps') {
      if (!arm.staticCategory) conds.push(`(${parts.categoryGroupExpr}) = 'FINANCIAL'`);
    } else if (ctx.kpiFilter === 'priceEdits') {
      conds.push(`(${parts.activityTypeExpr}) = 'PRICE_EDIT'`);
    } else if (ctx.kpiFilter === 'modifications') {
      conds.push(`(${parts.activityTypeExpr}) IN (${sqlInList(MOD_TYPES_SQL_LIST)})`);
    } else if (ctx.kpiFilter === 'returns') {
      conds.push(`(${parts.activityTypeExpr}) IN (${sqlInList(RETURN_TYPES_SQL_LIST)})`);
    } else if (ctx.kpiFilter === 'cancellations') {
      conds.push(`((${parts.activityTypeExpr}) IN (${sqlInList(CANCEL_TYPES_SQL_LIST)}) OR (${parts.statusExpr}) IN ('VOIDED', 'CANCELLED'))`);
    } else if (ctx.kpiFilter === 'deletionsAndDisabled') {
      conds.push(`((${parts.activityTypeExpr}) IN (${sqlInList(DEL_TYPES_SQL_LIST)}) OR (${parts.statusExpr}) IN ('DELETED', 'INACTIVE'))`);
    }
  }

  if (ctx.searchCtx) {
    conds.push(buildPreResolvedSearchPredicate(arm, parts, ctx, ctx.searchCtx));
  } else if (ctx.pSearchLike) {
    const actLblExpr = buildSqlCaseActivityLabel(parts.activityTypeExpr);
    const stLblExpr = buildSqlCaseStatusLabel(parts.statusExpr);
    if (ctx.canSeeCost) {
      const hayParts = [
        `COALESCE(${parts.partyNameExpr}, '')`,
        `COALESCE(${parts.partyCodeExpr}, '')`,
        `COALESCE(${parts.partyPhoneExpr}, '')`,
        `COALESCE(${parts.referenceNoExpr}, '')`,
        `COALESCE(${parts.actorNameExpr}, '')`,
        `COALESCE(${parts.approverNameExpr}, '')`,
        `COALESCE(${parts.salesRepNameExpr}, '')`,
        `COALESCE(${actLblExpr}, '')`,
        `COALESCE(${stLblExpr}, '')`,
        `COALESCE(${parts.descriptionExpr}, '')`,
        `COALESCE(${parts.reasonExpr}, '')`,
        `COALESCE((${parts.amountExpr})::text, '')`,
        `COALESCE(${parts.currencyExpr}, '')`,
      ];
      conds.push(`LOWER(${hayParts.join(" || ' ' || ")}) LIKE ${ctx.pSearchLike}`);
    } else {
      // حماية حجب البحث (!canSeeCost): ممنوع البحث في المبلغ/العملة أو الأوصاف/الأسباب المالية أو ملاحظات التحصيل
      const sensitiveTypeSql = `(${parts.categoryGroupExpr} = 'FINANCIAL' OR (${parts.activityTypeExpr}) NOT IN (${sqlInList(NON_FIN_ADMIN_DESC_SQL_LIST)}))`;
      const extraLeakSql = parts.extraFinancialLeakSql ? parts.extraFinancialLeakSql() : 'FALSE';
      const finRe = ctx.getFinRegex();
      const redactedDescExpr = `CASE
        WHEN (${sensitiveTypeSql}) OR COALESCE(${parts.descriptionExpr}, '') ~* ${finRe} OR (${extraLeakSql})
          THEN ${actLblExpr} || CASE WHEN NULLIF(${parts.referenceNoExpr}, '') IS NOT NULL THEN ' — مرجع: ' || (${parts.referenceNoExpr}) ELSE '' END || ' (التفاصيل المالية محجوبة حسب الصلاحية)'
        ELSE COALESCE(${parts.descriptionExpr}, '')
      END`;
      const redactedReasonExpr = `CASE
        WHEN (${sensitiveTypeSql}) OR (${extraLeakSql}) OR COALESCE(${parts.reasonExpr}, '') ~* ${finRe} OR (${parts.amountExpr}) IS NOT NULL OR (${parts.currencyExpr}) IS NOT NULL
          THEN ''
        ELSE COALESCE(${parts.reasonExpr}, '')
      END`;
      const hayParts = [
        `COALESCE(${parts.partyNameExpr}, '')`,
        `COALESCE(${parts.partyCodeExpr}, '')`,
        `COALESCE(${parts.partyPhoneExpr}, '')`,
        `COALESCE(${parts.referenceNoExpr}, '')`,
        `COALESCE(${parts.actorNameExpr}, '')`,
        `COALESCE(${parts.approverNameExpr}, '')`,
        `COALESCE(${parts.salesRepNameExpr}, '')`,
        `COALESCE(${actLblExpr}, '')`,
        `COALESCE(${stLblExpr}, '')`,
        redactedDescExpr,
        redactedReasonExpr,
      ];
      conds.push(`LOWER(${hayParts.join(" || ' ' || ")}) LIKE ${ctx.pSearchLike}`);
    }
  }

  return conds.join('\n          AND ');
}

type CachedTokenParams = {
  hasUserIds: boolean;
  hasRepIds: boolean;
  hasPartyDirectIds: boolean;
  hasPartyViaRepIds: boolean;
  hasActCodes: boolean;
  hasStCodes: boolean;
  pLike: () => string;
  pUserIds: () => string;
  pRepIds: () => string;
  pPartyDirectIds: () => string;
  pPartyViaRepIds: () => string;
  pActCodes: () => string;
  pStCodes: () => string;
};

const tokenParamMap = new WeakMap<SearchTokenPreResolved, WeakMap<ParamBuilder, CachedTokenParams>>();
const phraseTokenMemoMap = new WeakMap<SearchPreResolved, SearchTokenPreResolved>();

function getTokenParams(ctx: BuildContext, tok: SearchTokenPreResolved): CachedTokenParams {
  let byPb = tokenParamMap.get(tok);
  if (!byPb) {
    byPb = new WeakMap();
    tokenParamMap.set(tok, byPb);
  }
  const existing = byPb.get(ctx.pb);
  if (existing) return existing;

  let cLike: string | null = null;
  let cUser: string | null = null;
  let cRep: string | null = null;
  let cPartyDirect: string | null = null;
  let cPartyRep: string | null = null;
  let cAct: string | null = null;
  let cSt: string | null = null;

  const created: CachedTokenParams = {
    hasUserIds: tok.matchedUserIds.length > 0,
    hasRepIds: tok.matchedRepIds.length > 0,
    hasPartyDirectIds: tok.matchedPartyDirectIds.length > 0,
    hasPartyViaRepIds: tok.matchedPartyViaRepIds.length > 0,
    hasActCodes: tok.matchedActCodes.length > 0,
    hasStCodes: tok.matchedStatusCodes.length > 0,
    pLike: () => (cLike ??= ctx.pb.add(tok.like)),
    pUserIds: () => (cUser ??= ctx.pb.add(tok.matchedUserIds)),
    pRepIds: () => (cRep ??= ctx.pb.add(tok.matchedRepIds)),
    pPartyDirectIds: () => (cPartyDirect ??= ctx.pb.add(tok.matchedPartyDirectIds)),
    pPartyViaRepIds: () => (cPartyRep ??= ctx.pb.add(tok.matchedPartyViaRepIds)),
    pActCodes: () => (cAct ??= ctx.pb.add(tok.matchedActCodes)),
    pStCodes: () => (cSt ??= ctx.pb.add(tok.matchedStatusCodes)),
  };
  byPb.set(ctx.pb, created);
  return created;
}

function asSearchTokenFromPhrase(s: SearchPreResolved): SearchTokenPreResolved {
  const existing = phraseTokenMemoMap.get(s);
  if (existing) return existing;
  const tok: SearchTokenPreResolved = {
    raw: s.raw,
    like: s.like,
    matchedUserIds: s.phraseMatchedUserIds,
    matchedRepIds: s.phraseMatchedRepIds,
    matchedPartyDirectIds: s.phraseMatchedPartyDirectIds,
    matchedPartyViaRepIds: s.phraseMatchedPartyViaRepIds,
    matchedActCodes: s.phraseMatchedActCodes,
    matchedStatusCodes: s.phraseMatchedStatusCodes,
    matchesRedactedLiteral: s.phraseMatchesRedactedLiteral,
    matchesRefPrefixLiteral: s.phraseMatchesRefPrefixLiteral,
  };
  phraseTokenMemoMap.set(s, tok);
  return tok;
}

function buildSingleTokenArmPredicate(
  arm: ArmDef,
  parts: ArmSqlParts,
  ctx: BuildContext,
  tok: SearchTokenPreResolved,
  tp: CachedTokenParams,
): string {
  // 1) مطابقة ثابتة سريعة لاسم النشاط أو الحالة أو نص الحجب
  if (arm.staticActivityTypes && arm.staticActivityTypes.length === 1) {
    const t = arm.staticActivityTypes[0];
    if (labelForActivity(t).toLowerCase().includes(tok.raw) || t.toLowerCase().includes(tok.raw)) {
      return 'TRUE';
    }
  }
  if (arm.staticStatuses && arm.staticStatuses.length === 1) {
    const st = arm.staticStatuses[0];
    if (labelForStatus(st).toLowerCase().includes(tok.raw) || st.toLowerCase().includes(tok.raw)) {
      return 'TRUE';
    }
  }
  if (!ctx.canSeeCost && arm.staticCategory === 'FINANCIAL') {
    if (tok.matchesRedactedLiteral || tok.matchesRefPrefixLiteral) {
      return 'TRUE';
    }
  }

  const orTerms: string[] = [];
  const pTbl = ctx.isCust ? 'customers' : 'suppliers';

  // 2) نوع النشاط والحالة دون توسيع CASE على 100 ألف صف
  if (arm.staticActivityTypes) {
    const matchedStaticActs = arm.staticActivityTypes.filter(
      (t) => labelForActivity(t).toLowerCase().includes(tok.raw) || t.toLowerCase().includes(tok.raw),
    );
    if (matchedStaticActs.length > 0) {
      const pMatched = ctx.pb.add(matchedStaticActs);
      orTerms.push(`(${parts.activityTypeExpr}) = ANY(${pMatched}::text[])`);
    }
  } else {
    if (tp.hasActCodes) {
      orTerms.push(`((${parts.activityTypeExpr}) = ANY(${tp.pActCodes()}::text[]) OR LOWER(${parts.activityTypeExpr}) LIKE ${tp.pLike()})`);
    } else {
      orTerms.push(`LOWER(${parts.activityTypeExpr}) LIKE ${tp.pLike()}`);
    }
  }

  if (arm.staticStatuses) {
    const matchedStaticSts = arm.staticStatuses.filter(
      (s) => labelForStatus(s).toLowerCase().includes(tok.raw) || s.toLowerCase().includes(tok.raw),
    );
    if (matchedStaticSts.length > 0) {
      const pMatched = ctx.pb.add(matchedStaticSts);
      orTerms.push(`(${parts.statusExpr}) = ANY(${pMatched}::text[])`);
    }
  } else {
    if (tp.hasStCodes) {
      orTerms.push(`((${parts.statusExpr}) = ANY(${tp.pStCodes()}::text[]) OR LOWER(${parts.statusExpr}) LIKE ${tp.pLike()})`);
    } else {
      orTerms.push(`LOWER(${parts.statusExpr}) LIKE ${tp.pLike()}`);
    }
  }

  // 3) المنفذ والمعتمد عبر المعرّفات المحلولة مسبقاً
  if (tp.hasUserIds) {
    if (parts.actorUserIdExpr !== 'NULL::uuid') {
      orTerms.push(`(${parts.actorUserIdExpr}) = ANY(${tp.pUserIds()}::uuid[])`);
    }
    if (parts.approverUserIdExpr !== 'NULL::uuid' && parts.approverUserIdExpr !== parts.actorUserIdExpr) {
      orTerms.push(`(${parts.approverUserIdExpr}) = ANY(${tp.pUserIds()}::uuid[])`);
    }
  }

  // 4) المندوب (للعملاء فقط) عبر المعرّفات المحلولة مسبقاً
  if (ctx.isCust) {
    if (tp.hasRepIds) {
      if (arm.key === 'inv_cr' || arm.key === 'inv_cf' || arm.key === 'inv_vd') {
        const repParts = [`inv.sales_rep_id = ANY(${tp.pRepIds()}::uuid[])`];
        if (tp.hasPartyViaRepIds) {
          repParts.push(`(inv.sales_rep_id IS NULL AND (${parts.partyIdExpr}) = ANY(${tp.pPartyViaRepIds()}::uuid[]))`);
        }
        orTerms.push(`(${repParts.join(' OR ')})`);
      } else if (arm.key === 'audit_unified' || arm.key === 'audit_legacy') {
        if (tp.hasPartyViaRepIds) {
          orTerms.push(`(${parts.partyIdExpr}) = ANY(${tp.pPartyViaRepIds()}::uuid[])`);
        }
        orTerms.push(`CASE WHEN NULLIF(al.details->>'salesRepId', '')::uuid = ANY(${tp.pRepIds()}::uuid[]) THEN NOT EXISTS (SELECT 1 FROM customers px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = (${parts.partyIdExpr}) AND px.sales_rep_id IS NOT NULL) ELSE FALSE END`);
      } else if (tp.hasPartyViaRepIds) {
        orTerms.push(`(${parts.partyIdExpr}) = ANY(${tp.pPartyViaRepIds()}::uuid[])`);
      }
    }
    if (arm.key === 'audit_unified' || arm.key === 'audit_legacy') {
      const repPats = [`LOWER(COALESCE(NULLIF(BTRIM(al.details->>'salesRepName'), ''), '')) LIKE ${tp.pLike()}`];
      orTerms.push(`CASE WHEN ${repPats[0]} THEN NOT EXISTS (SELECT 1 FROM customers px JOIN sales_reps sr2 ON sr2.id = px.sales_rep_id AND sr2.company_id = px.company_id WHERE px.company_id = ${ctx.pCompanyId} AND px.id = (${parts.partyIdExpr})) AND (NULLIF(BTRIM(al.details->>'salesRepId'), '')::uuid IS NULL OR NOT EXISTS (SELECT 1 FROM sales_reps sr3 WHERE sr3.company_id = ${ctx.pCompanyId} AND sr3.id = NULLIF(BTRIM(al.details->>'salesRepId'), '')::uuid)) ELSE FALSE END`);
    }
  }

  // 5) الطرف (الاسم/الكود/الهاتف) عبر المعرّفات المحلولة مسبقاً + السقوط التاريخي للحسابات المحذوفة أو التي غُيّر اسمها
  if (tp.hasPartyDirectIds) {
    orTerms.push(`(${parts.partyIdExpr}) = ANY(${tp.pPartyDirectIds()}::uuid[])`);
  }
  if (arm.key === 'audit_unified' || arm.key === 'audit_legacy') {
    const pLike = tp.pLike();
    const snapNameExpr = arm.key === 'audit_legacy'
      ? `COALESCE(NULLIF(BTRIM(al.details->>'partyName'), ''), v.party_name, ch.party_name, '')`
      : `COALESCE(NULLIF(BTRIM(al.details->>'partyName'), ''), '')`;
    const snapCodeExpr = `COALESCE(NULLIF(BTRIM(al.details->>'partyCode'), ''), '')`;
    const snapPhoneExpr = `COALESCE(NULLIF(BTRIM(al.details->>'partyPhone'), ''), '')`;
    orTerms.push(`CASE WHEN LOWER(${snapNameExpr} || ' ' || ${snapCodeExpr} || ' ' || ${snapPhoneExpr}) LIKE ${pLike} THEN (
      (LOWER(${snapNameExpr}) LIKE ${pLike} AND NOT EXISTS (SELECT 1 FROM ${pTbl} px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = (${parts.partyIdExpr}) AND px.name IS NOT NULL))
      OR (LOWER(${snapCodeExpr}) LIKE ${pLike} AND NOT EXISTS (SELECT 1 FROM ${pTbl} px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = (${parts.partyIdExpr}) AND px.code IS NOT NULL))
      OR (LOWER(${snapPhoneExpr}) LIKE ${pLike} AND NOT EXISTS (SELECT 1 FROM ${pTbl} px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = (${parts.partyIdExpr}) AND px.phone IS NOT NULL))
    ) ELSE FALSE END`);
  } else if (arm.key === 'vc_cr' || arm.key === 'vc_cf' || arm.key === 'vc_ca') {
    orTerms.push(`CASE WHEN LOWER(COALESCE(v.party_name, '')) LIKE ${tp.pLike()} THEN NOT EXISTS (SELECT 1 FROM ${pTbl} px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = v.party_id AND px.name IS NOT NULL) ELSE FALSE END`);
  } else if (arm.key === 'chk_hist' || arm.key === 'chk_rep') {
    orTerms.push(`CASE WHEN LOWER(COALESCE(c.party_name, '')) LIKE ${tp.pLike()} THEN NOT EXISTS (SELECT 1 FROM ${pTbl} px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = c.party_id AND px.name IS NOT NULL) ELSE FALSE END`);
  } else if (arm.key === 'chk_end_sup') {
    orTerms.push(`CASE WHEN LOWER(COALESCE(v.party_name, '')) LIKE ${tp.pLike()} THEN NOT EXISTS (SELECT 1 FROM suppliers px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = v.party_id AND px.name IS NOT NULL) ELSE FALSE END`);
  } else if (arm.key === 'pal_legacy') {
    orTerms.push(`CASE WHEN LOWER(COALESCE(l.party_name, '')) LIKE ${tp.pLike()} THEN NOT EXISTS (SELECT 1 FROM ${pTbl} px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = l.party_id AND px.name IS NOT NULL) ELSE FALSE END`);
  }

  // 6) الحقول المحلية (المرجع، الوصف، السبب، المبلغ، العملة) مع تطبيق نفس قواعد حجب غير المخولين (!canSeeCost)
  const localDescExpr = arm.key === 'audit_unified' ? `NULLIF(BTRIM(al.details->>'description'), '')` : parts.descriptionExpr;
  if (ctx.canSeeCost) {
    const descHasRefAmtCur = arm.key === 'inv_cf' || arm.key === 'vc_cf' || arm.key === 'rt_cf' || arm.key === 'ob_post' || arm.key === 'ob_void' || arm.key === 'chk_hist' || arm.key === 'chk_end_sup' || arm.key === 'disc_cr' || arm.key === 'ej_fee' || arm.key === 'esi_cr';
    const descHasRef = descHasRefAmtCur || arm.key === 'inv_cr' || arm.key === 'inv_vd' || arm.key === 'vc_cr' || arm.key === 'vc_ca' || arm.key === 'rt_cr' || arm.key === 'rt_ca' || arm.key === 'chk_rep' || arm.key === 'disc_ca' || arm.key === 'lgc_imp' || arm.key === 'ej_cr' || arm.key === 'ej_vd' || arm.key === 'esi_vd' || arm.key === 'esi_rev';
    const localCols: string[] = [];
    if (!descHasRef && parts.referenceNoExpr !== 'NULL::text') localCols.push(`COALESCE(${parts.referenceNoExpr}, '')`);
    if (localDescExpr && localDescExpr !== 'NULL::text') localCols.push(`COALESCE(${localDescExpr}, '')`);
    if (parts.reasonExpr !== 'NULL::text' && arm.key !== 'vc_cr' && arm.key !== 'vc_cf' && arm.key !== 'disc_cr' && arm.key !== 'disc_ca' && arm.key !== 'esi_rev') {
      localCols.push(`COALESCE(${parts.reasonExpr}, '')`);
    }
    if (!descHasRefAmtCur) {
      if (parts.amountExpr !== 'NULL::float8') localCols.push(`COALESCE((${parts.amountExpr})::text, '')`);
      if (parts.currencyExpr !== 'NULL::text') localCols.push(`COALESCE(${parts.currencyExpr}, '')`);
    }
    if (localCols.length > 0) {
      orTerms.push(`LOWER(${localCols.join(" || ' ' || ")}) LIKE ${tp.pLike()}`);
    }
  } else {
    if (parts.referenceNoExpr !== 'NULL::text') {
      orTerms.push(`LOWER(COALESCE(${parts.referenceNoExpr}, '')) LIKE ${tp.pLike()}`);
    }
    const isStaticallySensitive = arm.staticCategory === 'FINANCIAL'
      || (arm.staticActivityTypes !== null && arm.staticActivityTypes.every((t) => !NON_FIN_ADMIN_DESC_SET.has(t)));
    if (!isStaticallySensitive) {
      const sensitiveTypeSql = `(${parts.categoryGroupExpr} = 'FINANCIAL' OR (${parts.activityTypeExpr}) NOT IN (${sqlInList(NON_FIN_ADMIN_DESC_SQL_LIST)}))`;
      if (tok.matchesRedactedLiteral || tok.matchesRefPrefixLiteral) {
        const finRe = ctx.getFinRegex();
        const extraLeakSql = parts.extraFinancialLeakSql ? parts.extraFinancialLeakSql() : 'FALSE';
        orTerms.push(`((${sensitiveTypeSql}) OR COALESCE(${parts.descriptionExpr}, '') ~* ${finRe} OR (${extraLeakSql}))`);
      }
      if (localDescExpr && localDescExpr !== 'NULL::text') {
        const pLike = tp.pLike();
        const extraLeakSql = parts.extraFinancialLeakSql ? parts.extraFinancialLeakSql() : 'FALSE';
        const finRe = ctx.getFinRegex();
        orTerms.push(`CASE
          WHEN (${sensitiveTypeSql}) THEN FALSE
          WHEN NOT (LOWER(COALESCE(${localDescExpr}, '')) LIKE ${pLike}) THEN FALSE
          WHEN (${extraLeakSql}) THEN FALSE
          WHEN COALESCE(${parts.descriptionExpr}, '') ~* ${finRe} THEN FALSE
          ELSE TRUE
        END`);
      }
      if (parts.reasonExpr !== 'NULL::text') {
        const pLike = tp.pLike();
        const extraLeakSql = parts.extraFinancialLeakSql ? parts.extraFinancialLeakSql() : 'FALSE';
        const finRe = ctx.getFinRegex();
        const amtCurCheck = (parts.amountExpr !== 'NULL::float8' ? `(${parts.amountExpr}) IS NOT NULL OR ` : '')
          + (parts.currencyExpr !== 'NULL::text' ? `(${parts.currencyExpr}) IS NOT NULL` : 'FALSE');
        orTerms.push(`CASE
          WHEN (${sensitiveTypeSql}) THEN FALSE
          WHEN (${amtCurCheck}) THEN FALSE
          WHEN NOT (LOWER(COALESCE(${parts.reasonExpr}, '')) LIKE ${pLike}) THEN FALSE
          WHEN (${extraLeakSql}) THEN FALSE
          WHEN COALESCE(${parts.reasonExpr}, '') ~* ${finRe} THEN FALSE
          ELSE TRUE
        END`);
      }
    }
  }

  return orTerms.length > 0 ? `(${orTerms.join(' OR ')})` : 'FALSE';
}

function buildCrossColumnExactPhraseSql(arm: ArmDef, parts: ArmSqlParts, ctx: BuildContext, getPhraseLike: () => string): string {
  const pTbl = ctx.isCust ? 'customers' : 'suppliers';
  const partySubName = ctx.needPartyJoins ? parts.partyNameExpr : `(SELECT COALESCE(px.name, ${arm.key === 'party_cr' ? 'p.name' : `'—'`}) FROM ${pTbl} px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = (${parts.partyIdExpr}))`;
  const partySubCode = ctx.needPartyJoins ? parts.partyCodeExpr : `(SELECT px.code FROM ${pTbl} px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = (${parts.partyIdExpr}))`;
  const partySubPhone = ctx.needPartyJoins ? parts.partyPhoneExpr : `(SELECT px.phone FROM ${pTbl} px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = (${parts.partyIdExpr}))`;
  const actorSubName = ctx.needUserJoins || parts.actorUserIdExpr === 'NULL::uuid'
    ? parts.actorNameExpr
    : `(SELECT COALESCE(ux.full_name, ux.username) FROM users ux WHERE ux.id = (${parts.actorUserIdExpr}))`;
  const approverSubName = ctx.needUserJoins || parts.approverUserIdExpr === 'NULL::uuid'
    ? parts.approverNameExpr
    : `(SELECT COALESCE(ux.full_name, ux.username) FROM users ux WHERE ux.id = (${parts.approverUserIdExpr}))`;
  const repSubName = !ctx.isCust
    ? 'NULL::text'
    : ctx.needPartyJoins
      ? parts.salesRepNameExpr
      : `(SELECT sr2.full_name FROM sales_reps sr2 WHERE sr2.company_id = ${ctx.pCompanyId} AND sr2.id = COALESCE(${arm.key === 'inv_cr' || arm.key === 'inv_cf' || arm.key === 'inv_vd' ? 'inv.sales_rep_id, ' : ''}(SELECT px.sales_rep_id FROM customers px WHERE px.company_id = ${ctx.pCompanyId} AND px.id = (${parts.partyIdExpr}))))`;

  const actLblExpr = buildSqlCaseActivityLabel(parts.activityTypeExpr);
  const stLblExpr = buildSqlCaseStatusLabel(parts.statusExpr);
  const pPhraseLike = getPhraseLike();
  if (ctx.canSeeCost) {
    const hayParts = [
      `COALESCE(${partySubName}, '')`,
      `COALESCE(${partySubCode}, '')`,
      `COALESCE(${partySubPhone}, '')`,
      `COALESCE(${parts.referenceNoExpr}, '')`,
      `COALESCE(${actorSubName}, '')`,
      `COALESCE(${approverSubName}, '')`,
      `COALESCE(${repSubName}, '')`,
      `COALESCE(${actLblExpr}, '')`,
      `COALESCE(${stLblExpr}, '')`,
      `COALESCE(${parts.descriptionExpr}, '')`,
      `COALESCE(${parts.reasonExpr}, '')`,
      `COALESCE((${parts.amountExpr})::text, '')`,
      `COALESCE(${parts.currencyExpr}, '')`,
    ];
    return `LOWER(${hayParts.join(" || ' ' || ")}) LIKE ${pPhraseLike}`;
  }
  const sensitiveTypeSql = `(${parts.categoryGroupExpr} = 'FINANCIAL' OR (${parts.activityTypeExpr}) NOT IN (${sqlInList(NON_FIN_ADMIN_DESC_SQL_LIST)}))`;
  const extraLeakSql = parts.extraFinancialLeakSql ? parts.extraFinancialLeakSql() : 'FALSE';
  const finRe = ctx.getFinRegex();
  const redactedDescExpr = `CASE
    WHEN (${sensitiveTypeSql}) OR COALESCE(${parts.descriptionExpr}, '') ~* ${finRe} OR (${extraLeakSql})
      THEN ${actLblExpr} || CASE WHEN NULLIF(${parts.referenceNoExpr}, '') IS NOT NULL THEN ' — مرجع: ' || (${parts.referenceNoExpr}) ELSE '' END || ' (التفاصيل المالية محجوبة حسب الصلاحية)'
    ELSE COALESCE(${parts.descriptionExpr}, '')
  END`;
  const redactedReasonExpr = `CASE
    WHEN (${sensitiveTypeSql}) OR (${extraLeakSql}) OR COALESCE(${parts.reasonExpr}, '') ~* ${finRe} OR (${parts.amountExpr}) IS NOT NULL OR (${parts.currencyExpr}) IS NOT NULL
      THEN ''
    ELSE COALESCE(${parts.reasonExpr}, '')
  END`;
  const hayParts = [
    `COALESCE(${partySubName}, '')`,
    `COALESCE(${partySubCode}, '')`,
    `COALESCE(${partySubPhone}, '')`,
    `COALESCE(${parts.referenceNoExpr}, '')`,
    `COALESCE(${actorSubName}, '')`,
    `COALESCE(${approverSubName}, '')`,
    `COALESCE(${repSubName}, '')`,
    `COALESCE(${actLblExpr}, '')`,
    `COALESCE(${stLblExpr}, '')`,
    redactedDescExpr,
    redactedReasonExpr,
  ];
  return `LOWER(${hayParts.join(" || ' ' || ")}) LIKE ${pPhraseLike}`;
}

function buildPreResolvedSearchPredicate(arm: ArmDef, parts: ArmSqlParts, ctx: BuildContext, s: SearchPreResolved): string {
  if (!s.hasWhitespace) {
    const tok = s.tokens[0];
    const tp = getTokenParams(ctx, tok);
    return buildSingleTokenArmPredicate(arm, parts, ctx, tok, tp);
  }
  // بحث متعدد الكلمات: تصفية فورية لكل كلمة دون ربط الجداول، ثم مطابقة العبارة الكاملة عند الاجتياز فقط
  const tokenChecks: string[] = [];
  for (const tok of s.tokens) {
    const tp = getTokenParams(ctx, tok);
    const pred = buildSingleTokenArmPredicate(arm, parts, ctx, tok, tp);
    if (pred === 'FALSE') return 'FALSE';
    if (pred !== 'TRUE') tokenChecks.push(pred);
  }
  const phraseTok = asSearchTokenFromPhrase(s);
  const phraseTp = getTokenParams(ctx, phraseTok);
  const phraseSinglePred = buildSingleTokenArmPredicate(arm, parts, ctx, phraseTok, phraseTp);
  if (phraseSinglePred === 'TRUE') return 'TRUE';
  const crossCheck = buildCrossColumnExactPhraseSql(arm, parts, ctx, phraseTp.pLike);
  const gate = tokenChecks.length > 0 ? tokenChecks.join(' AND ') : 'TRUE';
  return `CASE WHEN (${gate}) THEN (${phraseSinglePred === 'FALSE' ? crossCheck : `(${phraseSinglePred}) OR (${crossCheck})`}) ELSE FALSE END`;
}

function shouldUseSuppCtes(mode: ArmMode, ctx: BuildContext): boolean {
  if (mode === 'AGG') return true;
  return Boolean(
    ctx.hasSearch
    || ctx.pCategoryGroup
    || ctx.pActivityTypes
    || ctx.pStatuses
    || ctx.pPartyId
    || ctx.pSalesRepId
    || ctx.salesRepUnassigned
    || ctx.pActorUserId
    || ctx.pCurrencyCode
    || ctx.pAmountMin !== null
    || ctx.pAmountMax !== null
    || (ctx.kpiFilter && ctx.kpiFilter !== 'all')
  );
}

function buildSuppCtesSql(ctx: BuildContext, matchingArms: ArmDef[]): string {
  if (!ctx.useSuppCtes) return '';
  const needsEk = matchingArms.some((a) => a.key !== 'audit_unified');
  const needsPl = matchingArms.some((a) => a.key === 'pal_legacy');
  if (!needsEk && !needsPl) return '';
  const ctes: string[] = [];
  if (needsEk) {
    ctes.push(`audit_ek_supp AS MATERIALIZED (
      SELECT DISTINCT (al.details->>'eventKey') AS ek
      FROM audit_logs al
      WHERE al.company_id = ${ctx.pCompanyId}
        AND (al.details->>'_partyAudit') = 'true'
        AND (al.details->>'eventKey') IS NOT NULL
    )`);
  }
  if (needsPl) {
    ctes.push(`audit_pl_supp AS MATERIALIZED (
      SELECT DISTINCT (al.details->>'partyLogId') AS pl_id
      FROM audit_logs al
      WHERE al.company_id = ${ctx.pCompanyId}
        AND (al.details->>'_partyAudit') = 'true'
        AND (al.details->>'partyLogId') IS NOT NULL
    )`);
  }
  return ctes.length > 0 ? `WITH ${ctes.join(',\n    ')}\n` : '';
}

function buildContext(
  companyId: string,
  partyType: PartyType,
  filters: PartyAuditQueryFilters,
  canSeeCost: boolean,
  mode: ArmMode,
  options?: { needPartyJoins?: boolean; needUserJoins?: boolean; searchCtx?: SearchPreResolved | null },
): {
  ctx: BuildContext;
  matchingArms: ArmDef[];
} {
  const isCust = partyType === 'CUSTOMER';
  const pb = new ParamBuilder([companyId, partyType]);
  const { fromTs, toExclusiveTs } = resolveUtcDateBounds(filters);

  const actTypes = filters.activityType
    ? filters.activityType.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : null;
  const statuses = filters.status
    ? filters.status.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : null;
  const searchRaw = filters.search?.trim().toLowerCase() ?? '';
  const hasSearch = searchRaw.length > 0;
  const searchCtx = hasSearch ? (options?.searchCtx ?? null) : null;

  const needPartyJoins = options?.needPartyJoins ?? (mode === 'LIST' || (hasSearch && !searchCtx));
  const needUserJoins = options?.needUserJoins ?? (mode === 'LIST' || (hasSearch && !searchCtx));
  const needSalesRepFilter = Boolean(filters.salesRepId);

  const salesRepUnassigned = filters.salesRepId === 'UNASSIGNED';
  const pSalesRepId = filters.salesRepId && !salesRepUnassigned ? pb.add(filters.salesRepId) : null;

  const effectiveCur = canSeeCost && filters.currencyCode ? filters.currencyCode.toUpperCase() : null;
  const effectiveAmtMin = canSeeCost && filters.amountMin !== undefined && Number.isFinite(filters.amountMin) ? filters.amountMin : null;
  const effectiveAmtMax = canSeeCost && filters.amountMax !== undefined && Number.isFinite(filters.amountMax) ? filters.amountMax : null;

  let cachedFinRegex: string | null = null;
  let cachedFinJsonbRegex: string | null = null;

  const ctx: BuildContext = {
    partyType,
    isCust,
    mode,
    needPartyJoins,
    needUserJoins,
    needSalesRepFilter,
    canSeeCost,
    hasSearch,
    useSuppCtes: false,
    searchCtx,
    pCompanyId: '$1',
    pPartyType: '$2',
    pEntityType: sqlQuote(isCust ? 'customer' : 'supplier'),
    pb,
    pFromTs: fromTs ? pb.add(fromTs) : null,
    pToExTs: toExclusiveTs ? pb.add(toExclusiveTs) : null,
    pPartyId: filters.partyId ? pb.add(filters.partyId) : null,
    pSalesRepId,
    salesRepUnassigned,
    pActorUserId: filters.actorUserId ? pb.add(filters.actorUserId) : null,
    pCategoryGroup: filters.categoryGroup ? pb.add(filters.categoryGroup) : null,
    pActivityTypes: actTypes && actTypes.length > 0 ? pb.add(actTypes) : null,
    pStatuses: statuses && statuses.length > 0 ? pb.add(statuses) : null,
    pCurrencyCode: effectiveCur ? pb.add(effectiveCur) : null,
    pAmountMin: effectiveAmtMin !== null ? pb.add(effectiveAmtMin) : null,
    pAmountMax: effectiveAmtMax !== null ? pb.add(effectiveAmtMax) : null,
    kpiFilter: filters.kpiFilter,
    pSearchLike: hasSearch && !searchCtx ? pb.add(`%${escapeSqlLike(searchRaw)}%`) : null,
    getFinRegex: () => (cachedFinRegex ??= pb.add(PG_FINANCIAL_TEXT_RE)),
    getFinJsonbRegex: () => (cachedFinJsonbRegex ??= pb.add(PG_FINANCIAL_JSONB_RE)),
  };
  ctx.useSuppCtes = shouldUseSuppCtes(mode, ctx);

  const matchingArms = ARMS.filter((arm) =>
    armMatchesStaticPrune(
      arm,
      partyType,
      {
        categoryGroup: filters.categoryGroup,
        activityTypes: actTypes && actTypes.length > 0 ? actTypes : null,
        statuses: statuses && statuses.length > 0 ? statuses : null,
        currencyCode: effectiveCur,
        amountMin: effectiveAmtMin,
        amountMax: effectiveAmtMax,
        kpiFilter: filters.kpiFilter,
      },
      canSeeCost,
    ),
  );

  return { ctx, matchingArms };
}

function buildOrderBySql(sortBy: PartyAuditSortBy | undefined, canSeeCost: boolean, inner: boolean, armParts?: ArmSqlParts): string {
  const effectiveSort = !canSeeCost && (sortBy === 'amountDesc' || sortBy === 'amountAsc') ? 'eventAtDesc' : (sortBy ?? 'eventAtDesc');
  const col = (innerField: string, colExpr: string) => (inner && armParts ? colExpr : innerField);
  if (effectiveSort === 'eventAtAsc') {
    return `${col('event_at', armParts?.eventAtExpr ?? 'event_at')} ASC`;
  }
  if (effectiveSort === 'amountDesc') {
    return `COALESCE(${col('amount', armParts?.amountExpr ?? 'amount')}, -1::float8) DESC, ${col('event_at', armParts?.eventAtExpr ?? 'event_at')} DESC`;
  }
  if (effectiveSort === 'amountAsc') {
    return `COALESCE(${col('amount', armParts?.amountExpr ?? 'amount')}, 999999999999::float8) ASC, ${col('event_at', armParts?.eventAtExpr ?? 'event_at')} DESC`;
  }
  if (effectiveSort === 'partyNameAsc') {
    return `${col('party_name', armParts?.partyNameExpr ?? 'party_name')} ASC, ${col('event_at', armParts?.eventAtExpr ?? 'event_at')} DESC`;
  }
  if (effectiveSort === 'activityTypeAsc') {
    const lblExpr = inner && armParts ? buildSqlCaseActivityLabel(armParts.activityTypeExpr) : 'activity_label_ar';
    return `${lblExpr} ASC, ${col('event_at', armParts?.eventAtExpr ?? 'event_at')} DESC`;
  }
  return `${col('event_at', armParts?.eventAtExpr ?? 'event_at')} DESC`;
}

export function buildPaginatedListQuery(input: {
  companyId: string;
  partyType: PartyType;
  filters: PartyAuditQueryFilters;
  canSeeCost: boolean;
  limit: number;
  offset: number;
  searchCtx?: SearchPreResolved | null;
}): { sql: string; params: unknown[]; hydratePartyMetadata: boolean } {
  const hasSearch = Boolean(input.filters.search?.trim());
  const useDeferredParty = Boolean(hasSearch && input.searchCtx && input.filters.sortBy !== 'partyNameAsc');
  const { ctx, matchingArms } = buildContext(input.companyId, input.partyType, input.filters, input.canSeeCost, 'LIST', {
    needPartyJoins: !useDeferredParty,
    needUserJoins: false,
    searchCtx: input.searchCtx,
  });

  if (matchingArms.length === 0) {
    return {
      sql: `SELECT NULL::text AS row_id WHERE FALSE`,
      params: [],
      hydratePartyMetadata: false,
    };
  }

  const topN = input.limit + input.offset;
  const pTopN = ctx.pb.add(topN);
  const pLimit = ctx.pb.add(input.limit);
  const pOffset = ctx.pb.add(input.offset);
  const sortBy = input.filters.sortBy;

  const armSelects = matchingArms.map((arm) => {
    const parts = arm.build(ctx);
    const whereSql = buildArmWherePredicate(arm, parts, ctx);
    const actLblExpr = buildSqlCaseActivityLabel(parts.activityTypeExpr);
    const amtKindExpr = parts.amountKindExpr ?? `CASE
      WHEN (${parts.categoryGroupExpr}) = 'ADMIN' AND (${parts.amountExpr}) IS NULL THEN 'NON_FINANCIAL'
      WHEN (${parts.amountExpr}) IS NOT NULL THEN 'PRICED'
      ELSE 'UNSPECIFIED'
    END`;
    const orderByInner = buildOrderBySql(sortBy, ctx.canSeeCost, true, parts);
    return `(
      SELECT
        ${parts.rowIdExpr} AS row_id,
        ${parts.eventKeyExpr} AS event_key,
        ${parts.eventAtExpr} AS event_at,
        ${parts.partyIdExpr} AS party_id,
        ${parts.partyNameExpr} AS party_name,
        ${parts.partyCodeExpr} AS party_code,
        ${parts.partyPhoneExpr} AS party_phone,
        ${parts.partyDeletedExpr} AS party_deleted,
        ${parts.salesRepIdExpr} AS sales_rep_id,
        ${parts.salesRepNameExpr} AS sales_rep_name,
        ${parts.activityTypeExpr} AS activity_type,
        ${actLblExpr} AS activity_label_ar,
        ${parts.categoryGroupExpr} AS category_group,
        ${parts.referenceTypeExpr} AS reference_type,
        ${parts.referenceIdExpr} AS reference_id,
        ${parts.referenceNoExpr} AS reference_no,
        ${parts.statusExpr} AS status,
        ${parts.amountExpr} AS amount,
        ${amtKindExpr} AS amount_kind,
        ${parts.currencyExpr} AS currency_code,
        ${parts.financialDeltaExpr} AS financial_delta,
        ${parts.actorUserIdExpr} AS actor_user_id,
        ${parts.actorNameExpr} AS actor_name,
        ${parts.approverUserIdExpr} AS approver_user_id,
        ${parts.approverNameExpr} AS approver_name,
        ${parts.reasonExpr} AS reason,
        ${parts.descriptionExpr} AS description,
        ${parts.sourceExpr} AS source,
        ${parts.sourcePkExpr} AS source_pk
      ${parts.fromSql}
      WHERE ${whereSql}
      ORDER BY ${orderByInner}
      LIMIT ${pTopN}
    )`;
  });

  const outerOrder = buildOrderBySql(sortBy, ctx.canSeeCost, false);
  const ctePrefix = buildSuppCtesSql(ctx, matchingArms);
  const sql = `${ctePrefix}    SELECT *
    FROM (
      ${armSelects.join('\n      UNION ALL\n      ')}
    ) unified_page
    ORDER BY ${outerOrder}
    LIMIT ${pLimit} OFFSET ${pOffset}
  `;
  return { sql, params: ctx.pb.values(), hydratePartyMetadata: useDeferredParty };
}

export function buildAggregatedStatsQuery(input: {
  companyId: string;
  partyType: PartyType;
  filters: PartyAuditQueryFilters;
  canSeeCost: boolean;
  includeActivityFacet: boolean;
  searchCtx?: SearchPreResolved | null;
}): { sql: string; params: unknown[] } {
  const hasSearch = Boolean(input.filters.search?.trim());
  const { ctx, matchingArms } = buildContext(input.companyId, input.partyType, input.filters, input.canSeeCost, 'AGG', {
    needPartyJoins: false,
    needUserJoins: false,
    searchCtx: hasSearch ? input.searchCtx : null,
  });

  if (matchingArms.length === 0) {
    return {
      sql: `SELECT NULL::text AS activity_type, NULL::text AS category_group, NULL::text AS status, NULL::text AS currency_code, NULL::uuid AS actor_user_id, NULL::text AS actor_name, 0::bigint AS cnt, 0::float8 AS amt_sum, 0::bigint AS amt_cnt WHERE FALSE`,
      params: [],
    };
  }

  const groupCols = input.includeActivityFacet
    ? `activity_type, category_group, status, currency_code, actor_user_id`
    : `activity_type, category_group, status, currency_code`;

  const armAggs = matchingArms.map((arm) => {
    const parts = arm.build(ctx);
    const whereSql = buildArmWherePredicate(arm, parts, ctx);
    const amtCol = ctx.canSeeCost ? parts.amountExpr : 'NULL::float8';
    const curCol = ctx.canSeeCost ? parts.currencyExpr : 'NULL::text';
    const actorCol = input.includeActivityFacet ? parts.actorUserIdExpr : 'NULL::uuid';
    return `(
      SELECT
        ${parts.activityTypeExpr} AS activity_type,
        ${parts.categoryGroupExpr} AS category_group,
        ${parts.statusExpr} AS status,
        ${curCol} AS currency_code,
        ${actorCol} AS actor_user_id,
        COUNT(*)::bigint AS cnt,
        COALESCE(SUM(CASE WHEN (${amtCol}) IS NOT NULL AND (${curCol}) IS NOT NULL THEN (${amtCol}) ELSE 0::float8 END), 0::float8)::float8 AS amt_sum,
        COUNT(*) FILTER (WHERE (${amtCol}) IS NOT NULL AND (${curCol}) IS NOT NULL)::bigint AS amt_cnt
      ${parts.fromSql}
      WHERE ${whereSql}
      GROUP BY 1, 2, 3, 4, 5
    )`;
  });

  const actorSelect = input.includeActivityFacet
    ? `agg.actor_user_id, COALESCE(u.full_name, u.username) AS actor_name,`
    : `NULL::uuid AS actor_user_id, NULL::text AS actor_name,`;
  const actorJoin = input.includeActivityFacet
    ? `LEFT JOIN users u ON u.id = agg.actor_user_id`
    : '';
  const finalGroupCols = input.includeActivityFacet
    ? `${groupCols}, u.full_name, u.username`
    : groupCols;

  const ctePrefix = buildSuppCtesSql(ctx, matchingArms);
  const sql = `${ctePrefix}    SELECT
      agg.activity_type,
      agg.category_group,
      agg.status,
      ${ctx.canSeeCost ? 'agg.currency_code' : 'NULL::text AS currency_code'},
      ${actorSelect}
      SUM(agg.cnt)::bigint AS cnt,
      COALESCE(SUM(agg.amt_sum), 0::float8)::float8 AS amt_sum,
      SUM(agg.amt_cnt)::bigint AS amt_cnt
    FROM (
      ${armAggs.join('\n      UNION ALL\n      ')}
    ) agg
    ${actorJoin}
    GROUP BY ${finalGroupCols}
  `;

  return { sql, params: ctx.pb.values() };
}

type AggDbRow = {
  activity_type: string;
  category_group: PartyAuditCategoryGroup;
  status: string;
  currency_code: string | null;
  actor_user_id: string | null;
  actor_name: string | null;
  cnt: string;
  amt_sum: string | number;
  amt_cnt: string;
};

export function summarizeFromAggRows(rows: AggDbRow[], canSeeCost: boolean): PartyAuditSummary {
  let total = 0;
  let accountsCreated = 0;
  let financialOps = 0;
  let priceEdits = 0;
  let modifications = 0;
  let returns = 0;
  let cancellations = 0;
  let deletionsAndDisabled = 0;
  const byCurrency = new Map<string, { currencyCode: string; totalAmount: number; count: number }>();

  for (const r of rows) {
    const c = Number(r.cnt) || 0;
    if (c <= 0) continue;
    total += c;
    const act = r.activity_type;
    const cat = r.category_group ?? (FIN_TYPES_SET.has(act) ? 'FINANCIAL' : 'ADMIN');
    const st = r.status;

    if (act === 'PARTY_CREATED' || act === 'CREATED') accountsCreated += c;
    if (cat === 'FINANCIAL') financialOps += c;
    if (act === 'PRICE_EDIT') priceEdits += c;
    if (MOD_TYPES_SET.has(act)) modifications += c;
    if (RETURN_TYPES_SET.has(act)) returns += c;
    if (CANCEL_TYPES_SET.has(act) || st === 'VOIDED' || st === 'CANCELLED') cancellations += c;
    if (DEL_TYPES_SET.has(act) || st === 'DELETED' || st === 'INACTIVE') deletionsAndDisabled += c;

    if (canSeeCost && r.currency_code && Number(r.amt_cnt) > 0) {
      const cur = byCurrency.get(r.currency_code) ?? { currencyCode: r.currency_code, totalAmount: 0, count: 0 };
      cur.totalAmount = Math.round((cur.totalAmount + Number(r.amt_sum)) * 100) / 100;
      cur.count += Number(r.amt_cnt) || 0;
      byCurrency.set(r.currency_code, cur);
    }
  }

  return {
    total,
    accountsCreated,
    financialOps,
    priceEdits,
    modifications,
    returns,
    cancellations,
    deletionsAndDisabled,
    currencyTotals: canSeeCost ? [...byCurrency.values()].sort((a, b) => a.currencyCode.localeCompare(b.currencyCode)) : [],
  };
}

export function facetsFromAggRows(
  rows: AggDbRow[],
  parties: PartyAuditFilterOptions['parties'],
  salesReps: PartyAuditFilterOptions['salesReps'],
  canSeeCost: boolean,
): PartyAuditFilterOptions {
  const actorMap = new Map<string, { id: string; name: string }>();
  const typeMap = new Map<string, { code: string; labelAr: string; categoryGroup: PartyAuditCategoryGroup; count: number }>();
  const statusMap = new Map<string, { code: string; labelAr: string; count: number }>();
  const currencySet = new Set<string>();

  for (const r of rows) {
    const c = Number(r.cnt) || 0;
    if (c <= 0) continue;
    if (r.actor_user_id && r.actor_name && !actorMap.has(r.actor_user_id)) {
      actorMap.set(r.actor_user_id, { id: r.actor_user_id, name: r.actor_name });
    }
    const cat = r.category_group ?? (FIN_TYPES_SET.has(r.activity_type) ? 'FINANCIAL' : 'ADMIN');
    const tp = typeMap.get(r.activity_type) ?? {
      code: r.activity_type,
      labelAr: labelForActivity(r.activity_type),
      categoryGroup: cat,
      count: 0,
    };
    tp.count += c;
    typeMap.set(r.activity_type, tp);

    const st = statusMap.get(r.status) ?? {
      code: r.status,
      labelAr: labelForStatus(r.status),
      count: 0,
    };
    st.count += c;
    statusMap.set(r.status, st);

    if (canSeeCost && r.currency_code) currencySet.add(r.currency_code);
  }

  return {
    parties,
    salesReps,
    actors: [...actorMap.values()].sort((a, b) => a.name.localeCompare(b.name, 'ar')),
    activityTypes: [...typeMap.values()].sort((a, b) => b.count - a.count || a.labelAr.localeCompare(b.labelAr, 'ar')),
    statuses: [...statusMap.values()].sort((a, b) => b.count - a.count),
    currencies: canSeeCost ? [...currencySet].sort() : [],
  };
}

export async function queryPartyAndSalesRepCatalogs(
  client: PoolClient,
  companyId: string,
  partyType: PartyType,
): Promise<{
  parties: PartyAuditFilterOptions['parties'];
  salesReps: PartyAuditFilterOptions['salesReps'];
}> {
  const isCust = partyType === 'CUSTOMER';
  const tbl = isCust ? 'customers' : 'suppliers';

  const partiesRes = await client.query<{ id: string; name: string; code: string | null; phone: string | null; is_active: boolean }>(
    `SELECT id, name, code, phone, is_active FROM ${tbl} WHERE company_id = $1 ORDER BY name`,
    [companyId],
  );
  const partyMap = new Map<string, { id: string; name: string; code: string | null; phone: string | null; isActive: boolean }>();
  for (const p of partiesRes.rows) {
    partyMap.set(p.id, { id: p.id, name: p.name, code: p.code, phone: p.phone, isActive: p.is_active });
  }

  // إضافة الأطراف المحذوفة الظاهرة في audit_logs أو سندات/شيكات/سجل قديم لفلتر القائمة
  const deletedRes = await client.query<{ party_id: string; party_name: string | null; party_code: string | null; party_phone: string | null }>(
    `SELECT DISTINCT ON ((NULLIF(al.details->>'partyId', '')::uuid))
            (NULLIF(al.details->>'partyId', '')::uuid) AS party_id,
            NULLIF(BTRIM(al.details->>'partyName'), '') AS party_name,
            NULLIF(BTRIM(al.details->>'partyCode'), '') AS party_code,
            NULLIF(BTRIM(al.details->>'partyPhone'), '') AS party_phone
     FROM audit_logs al
     WHERE al.company_id = $1
       AND (al.details->>'_partyAudit') = 'true'
       AND (al.details->>'partyType') = $2
       AND NULLIF(al.details->>'partyId', '') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM ${tbl} p WHERE p.company_id = $1 AND p.id = (NULLIF(al.details->>'partyId', '')::uuid)
       )
     ORDER BY (NULLIF(al.details->>'partyId', '')::uuid), al.created_at DESC`,
    [companyId, partyType],
  );
  for (const d of deletedRes.rows) {
    if (d.party_id && !partyMap.has(d.party_id)) {
      partyMap.set(d.party_id, {
        id: d.party_id,
        name: `${d.party_name ?? '—'} (محذوف)`,
        code: d.party_code,
        phone: d.party_phone,
        isActive: false,
      });
    }
  }

  let salesReps: Array<{ id: string; name: string }> = [];
  if (isCust) {
    const repsRes = await client.query<{ id: string; name: string }>(
      `SELECT id, full_name AS name FROM sales_reps WHERE company_id = $1 ORDER BY full_name`,
      [companyId],
    );
    salesReps = repsRes.rows;
  }

  return {
    parties: [...partyMap.values()].sort((a, b) => a.name.localeCompare(b.name, 'ar')),
    salesReps,
  };
}

export type DbRawPageRow = {
  row_id: string;
  event_key: string;
  event_at: Date | string;
  party_id: string | null;
  party_name: string | null;
  party_code: string | null;
  party_phone: string | null;
  party_deleted: boolean;
  sales_rep_id: string | null;
  sales_rep_name: string | null;
  activity_type: string;
  activity_label_ar: string;
  category_group: PartyAuditCategoryGroup;
  reference_type: string | null;
  reference_id: string | null;
  reference_no: string | null;
  status: string;
  amount: number | string | null;
  amount_kind: string | null;
  currency_code: string | null;
  financial_delta: number | string | null;
  actor_user_id: string | null;
  actor_name: string | null;
  approver_user_id: string | null;
  approver_name: string | null;
  reason: string | null;
  description: string;
  source: string;
  source_pk: string | null;
};

function round2OrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  const s = String(v ?? '').trim();
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

export async function hydrateRowsBeforeAfter(
  client: PoolClient,
  companyId: string,
  partyType: PartyType,
  rawRows: DbRawPageRow[],
  options?: { hydrateParty?: boolean },
): Promise<PartyAuditLogRow[]> {
  if (rawRows.length === 0) return [];
  const isCust = partyType === 'CUSTOMER';

  const bySource = new Map<string, string[]>();
  const partyCreatedIds: string[] = [];
  const missingUserIds = new Set<string>();
  const deferredPartyIds = new Set<string>();
  const deferredRepIds = new Set<string>();
  for (const r of rawRows) {
    if (r.source_pk) {
      const list = bySource.get(r.source) ?? [];
      list.push(r.source_pk);
      bySource.set(r.source, list);
    }
    if ((r.source === 'customers' || r.source === 'suppliers') && r.party_id && !r.actor_name) {
      partyCreatedIds.push(r.party_id);
    }
    if (r.actor_user_id && !r.actor_name) missingUserIds.add(r.actor_user_id);
    if (r.approver_user_id && !r.approver_name) missingUserIds.add(r.approver_user_id);
    if (options?.hydrateParty && r.party_id) deferredPartyIds.add(r.party_id);
    if (options?.hydrateParty && isCust && r.sales_rep_id) deferredRepIds.add(r.sales_rep_id);
  }

  const userNameMap = new Map<string, string>();
  if (missingUserIds.size > 0) {
    const uRes = await client.query<{ id: string; name: string | null }>(
      `SELECT id, COALESCE(full_name, username) AS name FROM users WHERE id = ANY($1::uuid[])`,
      [[...missingUserIds]],
    );
    for (const u of uRes.rows) {
      if (u.name) userNameMap.set(u.id, u.name);
    }
  }

  const livePartyMap = new Map<string, {
    name: string;
    code: string | null;
    phone: string | null;
    salesRepId: string | null;
    salesRepName: string | null;
  }>();
  const repNameMap = new Map<string, string>();
  if (options?.hydrateParty && deferredPartyIds.size > 0) {
    const pRes = await client.query<{
      id: string;
      name: string;
      code: string | null;
      phone: string | null;
      sales_rep_id: string | null;
      sales_rep_name: string | null;
    }>(
      isCust
        ? `SELECT p.id, p.name, p.code, p.phone, p.sales_rep_id, sr.full_name AS sales_rep_name
           FROM customers p
           LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = p.company_id
           WHERE p.company_id = $1 AND p.id = ANY($2::uuid[])`
        : `SELECT p.id, p.name, p.code, p.phone, NULL::uuid AS sales_rep_id, NULL::text AS sales_rep_name
           FROM suppliers p
           WHERE p.company_id = $1 AND p.id = ANY($2::uuid[])`,
      [companyId, [...deferredPartyIds]],
    );
    for (const p of pRes.rows) {
      livePartyMap.set(p.id, {
        name: p.name,
        code: p.code,
        phone: p.phone,
        salesRepId: p.sales_rep_id,
        salesRepName: p.sales_rep_name,
      });
      if (p.sales_rep_id && p.sales_rep_name) repNameMap.set(p.sales_rep_id, p.sales_rep_name);
    }
  }
  if (options?.hydrateParty && isCust && deferredRepIds.size > 0) {
    const missingRepIds = [...deferredRepIds].filter((id) => !repNameMap.has(id));
    if (missingRepIds.length > 0) {
      const rRes = await client.query<{ id: string; full_name: string }>(
        `SELECT id, full_name FROM sales_reps WHERE company_id = $1 AND id = ANY($2::uuid[])`,
        [companyId, missingRepIds],
      );
      for (const rr of rRes.rows) repNameMap.set(rr.id, rr.full_name);
    }
  }

  const auditMap = new Map<string, { before: Record<string, unknown> | null; after: Record<string, unknown> | null }>();
  const auditIds = bySource.get('audit_logs');
  if (auditIds && auditIds.length > 0) {
    const res = await client.query<{
      id: string;
      action: string;
      details: Record<string, unknown> | null;
      ob_amount: string | null;
      ob_currency: string | null;
      v_status: string | null;
      v_amount: string | null;
      v_currency: string | null;
    }>(
      `SELECT al.id, al.action, al.details,
              ob.amount::text AS ob_amount, ob.currency_code AS ob_currency,
              v.status AS v_status, v.amount::text AS v_amount, v.currency_code AS v_currency
       FROM audit_logs al
       LEFT JOIN opening_balances ob ON al.action IN ('OPENING_BALANCE_POSTED', 'OPENING_BALANCE_VOIDED') AND ob.id = al.entity_id AND ob.company_id = al.company_id
       LEFT JOIN vouchers v ON al.action IN ('VOUCHER_CREATED', 'VOUCHER_CONFIRMED') AND v.id = al.entity_id AND v.company_id = al.company_id
       WHERE al.company_id = $1 AND al.id = ANY($2::uuid[])`,
      [companyId, auditIds],
    );
    for (const row of res.rows) {
      const det = (row.details && typeof row.details === 'object' && !Array.isArray(row.details)) ? row.details : {};
      let beforeObj = (det.before && typeof det.before === 'object' && !Array.isArray(det.before)) ? (det.before as Record<string, unknown>) : null;
      let afterObj = (det.after && typeof det.after === 'object' && !Array.isArray(det.after)) ? (det.after as Record<string, unknown>) : null;
      if (det._partyAudit !== true) {
        if (row.action === 'OPENING_BALANCE_POSTED' || row.action === 'OPENING_BALANCE_VOIDED') {
          if (!afterObj) {
            afterObj = {
              side: det.side ?? 'DEBIT',
              amount: round2OrNull(det.amount ?? row.ob_amount),
              currencyCode: det.currencyCode ?? row.ob_currency ?? null,
              asOfDate: det.asOfDate ?? null,
            };
          }
        } else if (row.action === 'CUSTOMER_ORDER_TOLERANCE') {
          if (!afterObj) afterObj = det as Record<string, unknown>;
        } else if (row.action === 'SERVICE_INVOICE_REVISED') {
          const tb = round2OrNull(det.totalBefore);
          const ta = round2OrNull(det.totalAfter);
          const cc = det.currencyCode ?? null;
          if (!beforeObj && tb !== null) beforeObj = { total: tb, currencyCode: cc };
          if (!afterObj && ta !== null) afterObj = { total: ta, currencyCode: cc, revisionNo: det.revisionNo ?? row.id };
        }
      }
      auditMap.set(row.id, { before: beforeObj, after: afterObj });
    }
  }

  // fallback للمنشئ على العملاء/الموردين من party_activity_logs عند غياب سجل موحّد
  const palActorMap = new Map<string, string>();
  if (partyCreatedIds.length > 0) {
    const res = await client.query<{ party_id: string; actor_name: string | null }>(
      `SELECT DISTINCT ON (l.party_id) l.party_id, COALESCE(u.full_name, u.username) AS actor_name
       FROM party_activity_logs l
       LEFT JOIN users u ON u.id = l.created_by_user_id
       WHERE l.company_id = $1 AND l.party_type = $2 AND l.activity_type = 'CREATED' AND l.party_id = ANY($3::uuid[])
       ORDER BY l.party_id, l.created_at DESC`,
      [companyId, partyType, partyCreatedIds],
    );
    for (const r of res.rows) {
      if (r.party_id && r.actor_name) palActorMap.set(r.party_id, r.actor_name);
    }
  }

  const partySrcIds = [...(bySource.get('customers') ?? []), ...(bySource.get('suppliers') ?? [])];
  const partyBeforeAfter = new Map<string, { before: null; after: Record<string, unknown> }>();
  if (partySrcIds.length > 0) {
    const res = await client.query<{ id: string; name: string; code: string | null; phone: string | null }>(
      `SELECT id, name, code, phone FROM ${isCust ? 'customers' : 'suppliers'} WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, partySrcIds],
    );
    for (const p of res.rows) {
      partyBeforeAfter.set(p.id, { before: null, after: { name: p.name, code: p.code, phone: p.phone } });
    }
  }

  const invTbl = isCust ? 'sales_invoices' : 'purchase_invoices';
  const invSrcIds = bySource.get(invTbl);
  const invMap = new Map<string, { confirmed: boolean; status: string; invoiceNo: string; totalAmount: number | null; currencyCode: string }>();
  if (invSrcIds && invSrcIds.length > 0) {
    const res = await client.query<{ id: string; invoice_no: string; document_status: string; total_amount: string; currency_code: string; confirmed_at: Date | null }>(
      `SELECT id, invoice_no, document_status, total_amount::text, currency_code, confirmed_at FROM ${invTbl} WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, invSrcIds],
    );
    for (const x of res.rows) {
      invMap.set(x.id, { confirmed: Boolean(x.confirmed_at), status: x.document_status, invoiceNo: x.invoice_no, totalAmount: round2OrNull(x.total_amount), currencyCode: x.currency_code });
    }
  }

  const vcSrcIds = bySource.get('vouchers');
  const vcMap = new Map<string, { voucherNo: string; voucherType: string; amount: number | null; currencyCode: string; paymentMethod: string }>();
  if (vcSrcIds && vcSrcIds.length > 0) {
    const res = await client.query<{ id: string; voucher_no: string; voucher_type: string; amount: string; currency_code: string; payment_method: string }>(
      `SELECT id, voucher_no, voucher_type, amount::text, currency_code, payment_method FROM vouchers WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, vcSrcIds],
    );
    for (const x of res.rows) {
      vcMap.set(x.id, { voucherNo: x.voucher_no, voucherType: x.voucher_type, amount: round2OrNull(x.amount), currencyCode: x.currency_code, paymentMethod: x.payment_method });
    }
  }

  const rtSrcIds = bySource.get('return_invoices');
  const rtMap = new Map<string, { returnNo: string; settlementType: string; totalAmount: number | null; currencyCode: string }>();
  if (rtSrcIds && rtSrcIds.length > 0) {
    const res = await client.query<{ id: string; return_no: string; settlement_type: string; total_amount: string; currency_code: string }>(
      `SELECT id, return_no, settlement_type, total_amount::text, currency_code FROM return_invoices WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, rtSrcIds],
    );
    for (const x of res.rows) {
      rtMap.set(x.id, { returnNo: x.return_no, settlementType: x.settlement_type, totalAmount: round2OrNull(x.total_amount), currencyCode: x.currency_code });
    }
  }

  const obSrcIds = bySource.get('opening_balances');
  const obMap = new Map<string, { side: string; amount: number | null; currencyCode: string; asOfDate: string }>();
  if (obSrcIds && obSrcIds.length > 0) {
    const res = await client.query<{ id: string; side: string; amount: string; currency_code: string; as_of_date: string }>(
      `SELECT id, side, amount::text, currency_code, as_of_date::text FROM opening_balances WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, obSrcIds],
    );
    for (const x of res.rows) {
      obMap.set(x.id, { side: x.side, amount: round2OrNull(x.amount), currencyCode: x.currency_code, asOfDate: x.as_of_date });
    }
  }

  const chkHistSrcIds = bySource.get('check_status_history');
  const chkHistMap = new Map<string, { fromStatus: string | null; toStatus: string; checkNo: string; amount: number | null; currencyCode: string }>();
  if (chkHistSrcIds && chkHistSrcIds.length > 0) {
    const res = await client.query<{ id: string; from_status: string | null; to_status: string; check_no: string; amount: string; currency_code: string }>(
      `SELECT h.id, h.from_status, h.to_status, c.check_no, c.amount::text, c.currency_code
       FROM check_status_history h
       JOIN checks c ON c.id = h.check_id
       WHERE c.company_id = $1 AND h.id = ANY($2::uuid[])`,
      [companyId, chkHistSrcIds],
    );
    for (const x of res.rows) {
      chkHistMap.set(x.id, { fromStatus: x.from_status, toStatus: x.to_status, checkNo: x.check_no, amount: round2OrNull(x.amount), currencyCode: x.currency_code });
    }
  }

  const chkRepSrcIds = bySource.get('check_replacements');
  const chkRepMap = new Map<string, { kind: string; amount: number | null; currencyCode: string }>();
  if (chkRepSrcIds && chkRepSrcIds.length > 0) {
    const res = await client.query<{ id: string; kind: string; amount: string; currency_code: string }>(
      `SELECT cr.id, cr.kind, c.amount::text, c.currency_code
       FROM check_replacements cr JOIN checks c ON c.id = cr.returned_check_id AND c.company_id = cr.company_id
       WHERE cr.company_id = $1 AND cr.id = ANY($2::uuid[])`,
      [companyId, chkRepSrcIds],
    );
    for (const x of res.rows) {
      chkRepMap.set(x.id, { kind: x.kind, amount: round2OrNull(x.amount), currencyCode: x.currency_code });
    }
  }

  const pcpSrcIds = bySource.get('party_collection_profiles');
  const pcpMap = new Map<string, Record<string, unknown>>();
  if (pcpSrcIds && pcpSrcIds.length > 0) {
    const res = await client.query<{
      party_id: string; credit_limit: string | null; credit_limit_currency: string | null;
      expected_date: string | null; promised_amount: string | null; promised_currency: string | null;
    }>(
      `SELECT party_id, credit_limit::text, credit_limit_currency, expected_collection_date::text AS expected_date, promised_amount::text, promised_currency
       FROM party_collection_profiles WHERE company_id = $1 AND party_type = $2 AND party_id = ANY($3::uuid[])`,
      [companyId, partyType, pcpSrcIds],
    );
    for (const x of res.rows) {
      pcpMap.set(x.party_id, {
        creditLimit: round2OrNull(x.credit_limit),
        creditLimitCurrency: x.credit_limit_currency,
        expectedCollectionDate: x.expected_date,
        promisedAmount: round2OrNull(x.promised_amount),
        promisedCurrency: x.promised_currency,
      });
    }
  }

  const esiRevSrcIds = bySource.get('external_service_invoice_revisions');
  const esiRevMap = new Map<string, { before: Record<string, unknown>; after: Record<string, unknown> }>();
  if (esiRevSrcIds && esiRevSrcIds.length > 0) {
    const res = await client.query<{
      id: string; currency_code: string; total_before: string; total_after: string;
      before_state: Record<string, unknown> | null; after_state: Record<string, unknown> | null;
    }>(
      `SELECT id, currency_code, total_before::text, total_after::text, before_state, after_state
       FROM external_service_invoice_revisions WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, esiRevSrcIds],
    );
    for (const x of res.rows) {
      esiRevMap.set(x.id, {
        before: x.before_state ?? { total: round2OrNull(x.total_before), currencyCode: x.currency_code },
        after: x.after_state ?? { total: round2OrNull(x.total_after), currencyCode: x.currency_code },
      });
    }
  }

  const invCreatedIds = rawRows
    .filter((r) => (r.source === 'sales_invoices' || r.source === 'purchase_invoices') && r.activity_type === 'INVOICE_CREATED' && r.source_pk)
    .map((r) => r.source_pk!);
  const invInitialMap = new Map<string, number | null>();
  if (invCreatedIds.length > 0) {
    const firstModRes = await client.query<{ entity_id: string; before_total: string | null }>(
      `SELECT DISTINCT ON (entity_id) entity_id,
              NULLIF(BTRIM(details->'before'->>'totalAmount'), '') AS before_total
       FROM audit_logs
       WHERE company_id = $1
         AND entity_id = ANY($2::uuid[])
         AND action IN ('PRICE_EDIT', 'INVOICE_DRAFT_UPDATED', 'INVOICE_CONFIRMED_UPDATED')
       ORDER BY entity_id, created_at ASC, id ASC`,
      [companyId, invCreatedIds],
    );
    for (const m of firstModRes.rows) {
      invInitialMap.set(m.entity_id, round2OrNull(m.before_total));
    }
  }

  return rawRows.map((r) => {
    let before: Record<string, unknown> | null = null;
    let after: Record<string, unknown> | null = null;
    let actorName = r.actor_name;
    const pk = r.source_pk;
    const catGroup: PartyAuditCategoryGroup = r.category_group === 'FINANCIAL' ? 'FINANCIAL' : 'ADMIN';
    let rowAmount = round2OrNull(r.amount);
    const rawKind = String(r.amount_kind ?? '').trim().toUpperCase();
    let amountKind: PartyAuditAmountKind =
      rawKind === 'PENDING_PRICING' || rawKind === 'NON_FINANCIAL' || rawKind === 'UNSPECIFIED' || rawKind === 'REDACTED' || rawKind === 'PRICED'
        ? (rawKind as PartyAuditAmountKind)
        : catGroup === 'ADMIN' && rowAmount === null
          ? 'NON_FINANCIAL'
          : rowAmount !== null
            ? 'PRICED'
            : 'UNSPECIFIED';
    let description = r.description;

    if (r.source === 'audit_logs' && pk) {
      const a = auditMap.get(pk);
      if (a) {
        before = a.before;
        after = a.after;
      }
    } else if ((r.source === 'customers' || r.source === 'suppliers') && pk) {
      after = partyBeforeAfter.get(pk)?.after ?? { name: r.party_name, code: r.party_code, phone: r.party_phone };
      if (!actorName && r.party_id) actorName = palActorMap.get(r.party_id) ?? null;
    } else if ((r.source === 'sales_invoices' || r.source === 'purchase_invoices') && pk) {
      const d = invMap.get(pk);
      if (d) {
        if (r.activity_type === 'INVOICE_CREATED') {
          const histTotal = invInitialMap.get(pk);
          if (amountKind === 'PENDING_PRICING') {
            rowAmount = null;
            after = { invoiceNo: d.invoiceNo, totalAmount: null, pricingStatus: 'PENDING_PRICING', currencyCode: d.currencyCode };
          } else if (histTotal !== undefined && histTotal !== null) {
            if (histTotal === 0) {
              amountKind = 'PENDING_PRICING';
              rowAmount = null;
              if (!description.includes('بانتظار التسعير')) description = `${description} — بانتظار التسعير`;
              after = { invoiceNo: d.invoiceNo, totalAmount: null, pricingStatus: 'PENDING_PRICING', currencyCode: d.currencyCode };
            } else {
              rowAmount = histTotal;
              after = { invoiceNo: d.invoiceNo, totalAmount: histTotal, currencyCode: d.currencyCode };
            }
          } else {
            after = { invoiceNo: d.invoiceNo, totalAmount: d.totalAmount, currencyCode: d.currencyCode };
          }
        } else if (r.activity_type === 'INVOICE_CONFIRMED') {
          after = { invoiceNo: d.invoiceNo, documentStatus: 'CONFIRMED', totalAmount: d.totalAmount, currencyCode: d.currencyCode };
        } else if (r.activity_type === 'INVOICE_VOIDED') {
          before = { documentStatus: d.confirmed ? 'CONFIRMED' : 'DRAFT', totalAmount: d.totalAmount, currencyCode: d.currencyCode };
          after = { documentStatus: 'VOIDED' };
        }
      }
    } else if (r.source === 'vouchers' && pk) {
      const d = vcMap.get(pk);
      if (d) {
        if (r.activity_type === 'VOUCHER_CREATED') {
          after = { voucherNo: d.voucherNo, voucherType: d.voucherType, amount: d.amount, currencyCode: d.currencyCode };
        } else if (r.activity_type === 'VOUCHER_CONFIRMED') {
          before = { status: 'DRAFT' };
          after = { status: 'CONFIRMED', amount: d.amount, currencyCode: d.currencyCode, paymentMethod: d.paymentMethod };
        } else if (r.activity_type === 'VOUCHER_CANCELLED') {
          before = { status: 'CONFIRMED', amount: d.amount, currencyCode: d.currencyCode };
          after = { status: 'CANCELLED' };
        }
      }
    } else if (r.source === 'return_invoices' && pk) {
      const d = rtMap.get(pk);
      if (d) {
        const isNoFin = d.settlementType === 'NO_FINANCIAL_EFFECT';
        if (r.activity_type === 'RETURN_CREATED') {
          if (isNoFin) {
            amountKind = 'NON_FINANCIAL';
            rowAmount = null;
            after = { returnNo: d.returnNo, settlementType: d.settlementType, totalAmount: null, currencyCode: d.currencyCode };
          } else if (amountKind === 'PENDING_PRICING') {
            rowAmount = null;
            after = { returnNo: d.returnNo, settlementType: d.settlementType, totalAmount: null, pricingStatus: 'PENDING_PRICING', currencyCode: d.currencyCode };
          } else {
            after = { returnNo: d.returnNo, settlementType: d.settlementType, totalAmount: d.totalAmount, currencyCode: d.currencyCode };
          }
        } else if (r.activity_type === 'RETURN_CONFIRMED') {
          if (isNoFin) {
            amountKind = 'NON_FINANCIAL';
            rowAmount = null;
          }
          before = { status: 'DRAFT' };
          after = { status: 'CONFIRMED', totalAmount: isNoFin ? null : d.totalAmount, currencyCode: d.currencyCode, settlementType: d.settlementType };
        } else if (r.activity_type === 'RETURN_CANCELLED') {
          if (isNoFin) {
            amountKind = 'NON_FINANCIAL';
            rowAmount = null;
          }
          before = { status: 'CONFIRMED', totalAmount: isNoFin ? null : d.totalAmount, currencyCode: d.currencyCode };
          after = { status: 'CANCELLED' };
        }
      }
    } else if (r.source === 'opening_balances' && pk) {
      const d = obMap.get(pk);
      if (d) {
        if (r.activity_type === 'OPENING_BALANCE_POSTED') {
          after = { side: d.side, amount: d.amount, currencyCode: d.currencyCode, asOfDate: d.asOfDate };
        } else {
          before = { status: 'ACTIVE', amount: d.amount, currencyCode: d.currencyCode };
          after = { status: 'VOIDED' };
        }
      }
    } else if (r.source === 'check_status_history' && pk) {
      const d = chkHistMap.get(pk);
      if (d) {
        before = d.fromStatus ? { status: d.fromStatus } : null;
        after = { status: d.toStatus, checkNo: d.checkNo, amount: d.amount, currencyCode: d.currencyCode };
      }
    } else if (r.source === 'check_replacements' && pk) {
      const d = chkRepMap.get(pk);
      if (d) {
        before = { status: 'RETURNED' };
        after = { replacementKind: d.kind, amount: d.amount, currencyCode: d.currencyCode };
      }
    } else if (r.source === 'checks') {
      after = { checkNo: r.reference_no, amount: round2OrNull(r.amount), currencyCode: r.currency_code };
    } else if (r.source === 'party_collection_notes') {
      after = { note: r.description };
    } else if (r.source === 'party_collection_profiles' && pk) {
      after = pcpMap.get(pk) ?? null;
    } else if (r.source === 'customer_discounts') {
      const amt = round2OrNull(r.amount);
      if (r.activity_type === 'CUSTOMER_DISCOUNT_CANCELLED') {
        before = { status: 'CONFIRMED', amount: amt, currencyCode: r.currency_code };
        after = { status: 'CANCELLED' };
      } else {
        after = { discountNo: r.reference_no, amount: amt, currencyCode: r.currency_code };
      }
    } else if (r.source === 'customer_legacy_statement_batches') {
      after = { fileName: r.reference_no, currencyCode: r.currency_code };
    } else if (r.source === 'external_jobs') {
      if (r.activity_type === 'EXTERNAL_JOB_CREATED') after = { jobNo: r.reference_no };
      else if (r.activity_type === 'EXTERNAL_JOB_FEE_POSTED') after = { jobNo: r.reference_no, amount: round2OrNull(r.amount), currencyCode: r.currency_code };
      else if (r.activity_type === 'EXTERNAL_JOB_VOIDED') { before = { documentStatus: 'CONFIRMED' }; after = { documentStatus: 'VOIDED' }; }
    } else if (r.source === 'external_service_invoices') {
      const amt = round2OrNull(r.amount);
      if (r.activity_type === 'SERVICE_INVOICE_VOIDED') {
        before = { status: 'POSTED', total: amt, currencyCode: r.currency_code };
        after = { status: 'VOIDED' };
      } else {
        after = { invoiceNo: r.reference_no, total: amt, currencyCode: r.currency_code };
      }
    } else if (r.source === 'external_service_invoice_revisions' && pk) {
      const d = esiRevMap.get(pk);
      if (d) {
        before = d.before;
        after = d.after;
      }
    }

    const lp = options?.hydrateParty && r.party_id ? livePartyMap.get(r.party_id) : undefined;
    const partyName = lp?.name ?? r.party_name ?? '—';
    const partyCode = lp?.code ?? r.party_code;
    const partyPhone = lp?.phone ?? r.party_phone;
    const partyDeleted = options?.hydrateParty
      ? (r.source === 'audit_logs' && r.activity_type === 'PARTY_DELETED' && !lp)
      : Boolean(r.party_deleted);
    const salesRepId = options?.hydrateParty
      ? (r.source === 'audit_logs' ? (lp?.salesRepId ?? r.sales_rep_id) : (r.sales_rep_id ?? lp?.salesRepId ?? null))
      : r.sales_rep_id;
    const salesRepName = options?.hydrateParty
      ? ((salesRepId ? repNameMap.get(salesRepId) : null) ?? r.sales_rep_name)
      : r.sales_rep_name;
    const referenceNo = (options?.hydrateParty && !r.reference_no && lp?.code
      && (r.source === 'party_collection_notes' || r.source === 'party_collection_profiles' || r.event_key?.startsWith('COT:')))
      ? lp.code
      : r.reference_no;
    const effectiveActorName = actorName ?? (r.actor_user_id ? (userNameMap.get(r.actor_user_id) ?? null) : null);
    const effectiveApproverName = r.approver_name ?? (r.approver_user_id ? (userNameMap.get(r.approver_user_id) ?? null) : null);
    return {
      id: r.row_id,
      eventKey: r.event_key,
      eventAt: toIso(r.event_at),
      partyType,
      partyId: r.party_id,
      partyName,
      partyCode,
      partyPhone,
      partyDeleted,
      salesRepId,
      salesRepName,
      activityType: r.activity_type,
      activityLabelAr: r.activity_label_ar || labelForActivity(r.activity_type),
      categoryGroup: catGroup,
      categoryLabelAr: catGroup === 'FINANCIAL' ? 'مالية' : 'إدارية',
      referenceType: r.reference_type,
      referenceId: r.reference_id,
      referenceNo,
      targetPath: resolvePartyAuditTargetPath(partyType, r.party_id, r.reference_type, r.reference_id, referenceNo, r.activity_type),
      status: r.status,
      statusLabelAr: labelForStatus(r.status),
      amount: rowAmount,
      amountKind,
      currencyCode: r.currency_code,
      financialDelta: round2OrNull(r.financial_delta),
      actorUserId: r.actor_user_id,
      actorName: effectiveActorName,
      approverUserId: r.approver_user_id,
      approverName: effectiveApproverName,
      reason: r.reason,
      description,
      before,
      after,
      financialRedacted: false,
      source: r.source,
    };
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function querySingleEventDetail(
  client: PoolClient,
  companyId: string,
  partyType: PartyType,
  idOrKey: string,
  canSeeCost: boolean,
): Promise<PartyAuditLogRow | null> {
  const key = idOrKey.trim();
  if (!key) return null;

  let candidateArmKeys: string[] | null = null;
  let targetSourceUuid: string | null = null;
  let targetEntityUuid: string | null = null;
  const isCust = partyType === 'CUSTOMER';
  const pb = new ParamBuilder([companyId, partyType]);
  const pKey = pb.add(key);

  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(key);
  const extractedUuid = uuidMatch ? uuidMatch[1] : null;

  if (key.startsWith('PTY_CR:') || key.startsWith('pty-')) {
    candidateArmKeys = ['audit_unified', 'party_cr', 'pal_legacy'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('SI_') || key.startsWith('PI_') || key.startsWith('inv-')) {
    candidateArmKeys = ['audit_unified', 'inv_cr', 'inv_cf', 'inv_vd'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('VC_') || key.startsWith('vc-')) {
    candidateArmKeys = ['audit_unified', 'audit_legacy', 'vc_cr', 'vc_cf', 'vc_ca', 'pal_legacy'];
    targetSourceUuid = extractedUuid;
    targetEntityUuid = extractedUuid;
  } else if (key.startsWith('RT_') || key.startsWith('rt-')) {
    candidateArmKeys = ['audit_unified', 'rt_cr', 'rt_cf', 'rt_ca', 'pal_legacy'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('OB_') || key.startsWith('ob-')) {
    candidateArmKeys = ['audit_unified', 'audit_legacy', 'ob_post', 'ob_void'];
    targetSourceUuid = extractedUuid;
    targetEntityUuid = extractedUuid;
  } else if (key.startsWith('CHK_HIST:') || key.startsWith('chk-h-')) {
    candidateArmKeys = ['audit_unified', 'chk_hist'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('CHK_REP:') || key.startsWith('chk-rep-')) {
    candidateArmKeys = ['audit_unified', 'chk_rep'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('CHK_END_SUP:') || key.startsWith('chk-end-sup-')) {
    candidateArmKeys = ['audit_unified', 'chk_end_sup'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('CHK_BEN:') || key.startsWith('COT:') || key.startsWith('AUD:')) {
    candidateArmKeys = ['audit_unified', 'audit_legacy'];
    if (extractedUuid) targetSourceUuid = extractedUuid;
  } else if (key.startsWith('COL_NOTE:') || key.startsWith('col-note-')) {
    candidateArmKeys = ['audit_unified', 'col_note'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('COL_PROF:') || key.startsWith('col-prof-')) {
    candidateArmKeys = ['audit_unified', 'col_prof'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('DISC_') || key.startsWith('disc-')) {
    candidateArmKeys = ['audit_unified', 'disc_cr', 'disc_ca', 'pal_legacy'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('LGC_IMP:') || key.startsWith('lgc-')) {
    candidateArmKeys = ['audit_unified', 'lgc_imp'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('EJ_') || key.startsWith('ej-')) {
    candidateArmKeys = ['audit_unified', 'ej_cr', 'ej_fee', 'ej_vd'];
    targetSourceUuid = extractedUuid;
  } else if (key.startsWith('ESI_') || key.startsWith('esi-')) {
    candidateArmKeys = ['audit_unified', 'audit_legacy', 'esi_cr', 'esi_vd', 'esi_rev'];
    targetEntityUuid = extractedUuid;
    if (!key.startsWith('ESI_REV:')) targetSourceUuid = extractedUuid;
  } else if (key.startsWith('PL:')) {
    candidateArmKeys = ['audit_unified', 'pal_legacy'];
    targetSourceUuid = extractedUuid;
  } else if (UUID_RE.test(key)) {
    candidateArmKeys = ['audit_unified', 'audit_legacy', 'pal_legacy'];
    targetSourceUuid = key;
  }

  const pSrcUid = targetSourceUuid ? pb.add(targetSourceUuid) : null;
  const pEntUid = targetEntityUuid ? pb.add(targetEntityUuid) : null;

  const ctx: BuildContext = {
    partyType,
    isCust,
    mode: 'LIST',
    needPartyJoins: true,
    needUserJoins: true,
    needSalesRepFilter: false,
    canSeeCost: true,
    hasSearch: false,
    useSuppCtes: false,
    searchCtx: null,
    pCompanyId: '$1',
    pPartyType: '$2',
    pEntityType: sqlQuote(isCust ? 'customer' : 'supplier'),
    pb,
    pFromTs: null,
    pToExTs: null,
    pPartyId: null,
    pSalesRepId: null,
    salesRepUnassigned: false,
    pActorUserId: null,
    pCategoryGroup: null,
    pActivityTypes: null,
    pStatuses: null,
    pCurrencyCode: null,
    pAmountMin: null,
    pAmountMax: null,
    kpiFilter: undefined,
    pSearchLike: null,
    getFinRegex: () => "''",
    getFinJsonbRegex: () => "''",
  };

  const arms = ARMS.filter((a) => a.sides.includes(partyType) && (!candidateArmKeys || candidateArmKeys.includes(a.key)));
  if (arms.length === 0) return null;

  const armSelects = arms.map((arm) => {
    const parts = arm.build(ctx);
    const actLblExpr = buildSqlCaseActivityLabel(parts.activityTypeExpr);
    const amtKindExpr = parts.amountKindExpr ?? `CASE
      WHEN (${parts.categoryGroupExpr}) = 'ADMIN' AND (${parts.amountExpr}) IS NULL THEN 'NON_FINANCIAL'
      WHEN (${parts.amountExpr}) IS NOT NULL THEN 'PRICED'
      ELSE 'UNSPECIFIED'
    END`;
    let innerFastPredicate = `((${parts.eventKeyExpr}) = ${pKey} OR (${parts.rowIdExpr}) = ${pKey})`;
    if (arm.key === 'audit_unified') {
      if (key.startsWith('AUD:') || UUID_RE.test(key)) {
        innerFastPredicate = pSrcUid ? `(al.id = ${pSrcUid}::uuid OR ${innerFastPredicate})` : innerFastPredicate;
      } else if (key.startsWith('PL:') && pSrcUid) {
        innerFastPredicate = `((al.details->>'eventKey') = ${pKey} OR (al.details->>'partyLogId') = ${pSrcUid})`;
      } else {
        innerFastPredicate = `((al.details->>'eventKey') = ${pKey})`;
      }
    } else if (arm.key === 'audit_legacy') {
      if (pEntUid) {
        innerFastPredicate = `(al.entity_id = ${pEntUid}::uuid AND ${innerFastPredicate})`;
      } else if (pSrcUid && (key.startsWith('CHK_BEN:') || key.startsWith('COT:') || UUID_RE.test(key))) {
        innerFastPredicate = `(al.id = ${pSrcUid}::uuid AND ${innerFastPredicate})`;
      }
    } else if (arm.key === 'pal_legacy') {
      if ((key.startsWith('PL:') || UUID_RE.test(key)) && pSrcUid) {
        innerFastPredicate = `(l.id = ${pSrcUid}::uuid AND ${innerFastPredicate})`;
      } else if (pSrcUid) {
        innerFastPredicate = `((l.reference_id = ${pSrcUid}::uuid OR l.party_id = ${pSrcUid}::uuid) AND ${innerFastPredicate})`;
      }
    } else if (pSrcUid) {
      innerFastPredicate = `(${parts.sourcePkExpr} = ${pSrcUid}::uuid AND ${innerFastPredicate})`;
    }

    return `(
      SELECT
        ${parts.rowIdExpr} AS row_id,
        ${parts.eventKeyExpr} AS event_key,
        ${parts.eventAtExpr} AS event_at,
        ${parts.partyIdExpr} AS party_id,
        ${parts.partyNameExpr} AS party_name,
        ${parts.partyCodeExpr} AS party_code,
        ${parts.partyPhoneExpr} AS party_phone,
        ${parts.partyDeletedExpr} AS party_deleted,
        ${parts.salesRepIdExpr} AS sales_rep_id,
        ${parts.salesRepNameExpr} AS sales_rep_name,
        ${parts.activityTypeExpr} AS activity_type,
        ${actLblExpr} AS activity_label_ar,
        ${parts.categoryGroupExpr} AS category_group,
        ${parts.referenceTypeExpr} AS reference_type,
        ${parts.referenceIdExpr} AS reference_id,
        ${parts.referenceNoExpr} AS reference_no,
        ${parts.statusExpr} AS status,
        ${parts.amountExpr} AS amount,
        ${amtKindExpr} AS amount_kind,
        ${parts.currencyExpr} AS currency_code,
        ${parts.financialDeltaExpr} AS financial_delta,
        ${parts.actorUserIdExpr} AS actor_user_id,
        ${parts.actorNameExpr} AS actor_name,
        ${parts.approverUserIdExpr} AS approver_user_id,
        ${parts.approverNameExpr} AS approver_name,
        ${parts.reasonExpr} AS reason,
        ${parts.descriptionExpr} AS description,
        ${parts.sourceExpr} AS source,
        ${parts.sourcePkExpr} AS source_pk
      ${parts.fromSql}
      WHERE ${parts.baseWhere}
        AND ${innerFastPredicate}
      LIMIT 1
    )`;
  });

  const sql = `
    SELECT * FROM (
      ${armSelects.join('\n      UNION ALL\n      ')}
    ) det
    LIMIT 1
  `;

  const res = await client.query<DbRawPageRow>(sql, pb.values());
  if (res.rows.length === 0) return null;
  const hydrated = await hydrateRowsBeforeAfter(client, companyId, partyType, res.rows);
  const row = hydrated[0];
  return canSeeCost ? row : redactRowForNonFinancialViewer(row);
}

export type { AggDbRow };
