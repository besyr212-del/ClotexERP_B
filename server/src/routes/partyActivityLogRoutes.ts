import type { FastifyPluginAsync } from 'fastify';
import { authenticateRequest, canSeeFinance, userCan } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import type { PartyType } from '../services/partyActivityLogService.js';
import {
  getPartyAuditDetail,
  getPartyAuditFilterOptions,
  getPartyAuditSummary,
  listLegacyFlatPartyLogs,
  listPartyAuditLogs,
  type PartyAuditCategoryGroup,
  type PartyAuditKpiKey,
  type PartyAuditQueryFilters,
  type PartyAuditSortBy,
} from '../services/partyAuditLogService.js';

const ALLOWED_CATEGORIES = new Set<PartyAuditCategoryGroup>(['FINANCIAL', 'ADMIN']);
const ALLOWED_KPIS = new Set<PartyAuditKpiKey>([
  'all',
  'accountsCreated',
  'financialOps',
  'priceEdits',
  'modifications',
  'returns',
  'cancellations',
  'deletionsAndDisabled',
]);
const ALLOWED_SORTS = new Set<PartyAuditSortBy>([
  'eventAtDesc',
  'eventAtAsc',
  'amountDesc',
  'amountAsc',
  'partyNameAsc',
  'activityTypeAsc',
]);

type AuthUser = Parameters<typeof canSeeFinance>[0] & {
  customPerms?: boolean;
};

type SideMeta = {
  side: 'customers' | 'suppliers';
  partyType: PartyType;
  permCode: 'customers.audit_log' | 'suppliers.audit_log';
  financeScope: 'customers' | 'suppliers';
};

const SIDES: readonly SideMeta[] = [
  {
    side: 'customers',
    partyType: 'CUSTOMER',
    permCode: 'customers.audit_log',
    financeScope: 'customers',
  },
  {
    side: 'suppliers',
    partyType: 'SUPPLIER',
    permCode: 'suppliers.audit_log',
    financeScope: 'suppliers',
  },
];

function canSeeAuditFinance(
  user: AuthUser | undefined,
  permCode: SideMeta['permCode'],
  financeScope: SideMeta['financeScope'],
): boolean {
  if (!user) return false;
  if (user.customPerms) {
    return userCan(user as any, permCode, 'costView');
  }
  return canSeeFinance(user, financeScope) && userCan(user as any, permCode, 'costView');
}

function canPrintOrExportAudit(
  user: AuthUser | undefined,
  permCode: SideMeta['permCode'],
  action: 'print' | 'export',
): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.customPerms) {
    return userCan(user as any, permCode, action);
  }
  return user.role === 'accountant' || user.role === 'manager';
}

function parseQueryFilters(query: Record<string, unknown>, includePagination: boolean): PartyAuditQueryFilters {
  const str = (key: string): string | undefined => {
    const raw = query[key];
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed ? trimmed : undefined;
  };
  const num = (key: string): number | undefined => {
    const raw = str(key);
    if (raw === undefined) return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  };

  const categoryRaw = str('categoryGroup')?.toUpperCase() as PartyAuditCategoryGroup | undefined;
  const kpiRaw = str('kpiFilter') as PartyAuditKpiKey | undefined;
  const sortRaw = str('sortBy') as PartyAuditSortBy | undefined;

  const filters: PartyAuditQueryFilters = {
    search: str('search'),
    period: str('period'),
    dateFrom: str('dateFrom'),
    dateTo: str('dateTo'),
    partyId: str('partyId'),
    salesRepId: str('salesRepId'),
    actorUserId: str('actorUserId'),
    categoryGroup: categoryRaw && ALLOWED_CATEGORIES.has(categoryRaw) ? categoryRaw : undefined,
    activityType: str('activityType'),
    status: str('status'),
    currencyCode: str('currencyCode')?.toUpperCase(),
    amountMin: num('amountMin'),
    amountMax: num('amountMax'),
    kpiFilter: kpiRaw && ALLOWED_KPIS.has(kpiRaw) ? kpiRaw : undefined,
    sortBy: sortRaw && ALLOWED_SORTS.has(sortRaw) ? sortRaw : 'eventAtDesc',
  };

  if (includePagination) {
    const pageRaw = Number(query.page);
    const pageSizeRaw = Number(query.pageSize);
    filters.page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : 1;
    filters.pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw >= 1 ? Math.min(200, Math.floor(pageSizeRaw)) : 50;
  }

  return filters;
}

function usesFinancialFilterOrSort(filters: PartyAuditQueryFilters): boolean {
  return Boolean(
    filters.currencyCode ||
      filters.amountMin !== undefined ||
      filters.amountMax !== undefined ||
      filters.sortBy === 'amountDesc' ||
      filters.sortBy === 'amountAsc',
  );
}

export const partyActivityLogRoutes: FastifyPluginAsync = async (app) => {
  for (const meta of SIDES) {
    app.get(`/${meta.side}/summary`, { preHandler: authenticateRequest }, async (req, reply) => {
      const user = req.user!;
      if (!userCan(user, meta.permCode, 'view')) {
        return sendError(reply, 403, 'لا تملك صلاحية عرض سجل الرقابة والتدقيق', 'FORBIDDEN');
      }
      const canSeeCost = canSeeAuditFinance(user as AuthUser, meta.permCode, meta.financeScope);
      const filters = parseQueryFilters((req.query ?? {}) as Record<string, unknown>, false);
      if (!canSeeCost && usesFinancialFilterOrSort(filters)) {
        return sendError(
          reply,
          403,
          'لا تملك صلاحية التصفية أو الفرز حسب المبالغ والعملات المالية',
          'FORBIDDEN_FINANCIAL_AUDIT_FILTER',
        );
      }
      const summary = await getPartyAuditSummary({
        companyId: user.companyId,
        partyType: meta.partyType,
        filters,
        canSeeCost,
      });
      return reply.send({ ok: true, summary, canSeeCost });
    });

    app.get(`/${meta.side}/filters`, { preHandler: authenticateRequest }, async (req, reply) => {
      const user = req.user!;
      if (!userCan(user, meta.permCode, 'view')) {
        return sendError(reply, 403, 'لا تملك صلاحية عرض سجل الرقابة والتدقيق', 'FORBIDDEN');
      }
      const canSeeCost = canSeeAuditFinance(user as AuthUser, meta.permCode, meta.financeScope);
      const filters = parseQueryFilters((req.query ?? {}) as Record<string, unknown>, false);
      const options = await getPartyAuditFilterOptions({
        companyId: user.companyId,
        partyType: meta.partyType,
        filters,
        canSeeCost,
      });
      return reply.send({ ok: true, ...options, canSeeCost });
    });

    const handlePrintOrExport = (defaultMode: 'print' | 'export') => async (req: any, reply: any) => {
      const user = req.user!;
      if (!userCan(user, meta.permCode, 'view')) {
        return sendError(reply, 403, 'لا تملك صلاحية عرض سجل الرقابة والتدقيق', 'FORBIDDEN');
      }
      const query = (req.query ?? {}) as Record<string, unknown>;
      const mode = String(query.mode || defaultMode).trim().toLowerCase();
      const canPrint = canPrintOrExportAudit(user as AuthUser, meta.permCode, 'print');
      const canExport = canPrintOrExportAudit(user as AuthUser, meta.permCode, 'export');
      const allowed =
        mode === 'print'
          ? canPrint
          : mode === 'excel' || mode === 'pdf'
            ? canExport
            : defaultMode === 'print'
              ? canPrint
              : canExport || canPrint;

      if (!allowed) {
        return sendError(
          reply,
          403,
          mode === 'print' ? 'لا تملك صلاحية طباعة سجل التدقيق' : 'لا تملك صلاحية تصدير سجل التدقيق',
          'FORBIDDEN_EXPORT',
        );
      }

      const canSeeCost = canSeeAuditFinance(user as AuthUser, meta.permCode, meta.financeScope);
      const filters = parseQueryFilters(query, false);
      if (!canSeeCost && usesFinancialFilterOrSort(filters)) {
        return sendError(
          reply,
          403,
          'لا تملك صلاحية التصفية أو الفرز حسب المبالغ والعملات المالية',
          'FORBIDDEN_FINANCIAL_AUDIT_FILTER',
        );
      }

      const result = await listPartyAuditLogs({
        companyId: user.companyId,
        partyType: meta.partyType,
        filters,
        canSeeCost,
        forExport: true,
      });
      return reply.send({
        ok: true,
        ...result,
        canSeeCost,
        permissions: {
          view: true,
          costView: canSeeCost,
          print: canPrint,
          export: canExport,
        },
      });
    };

    app.get(`/${meta.side}/print`, { preHandler: authenticateRequest }, handlePrintOrExport('print'));
    app.get(`/${meta.side}/export`, { preHandler: authenticateRequest }, handlePrintOrExport('export'));

    app.get(`/${meta.side}/:eventKey`, { preHandler: authenticateRequest }, async (req, reply) => {
      const user = req.user!;
      if (!userCan(user, meta.permCode, 'view')) {
        return sendError(reply, 403, 'لا تملك صلاحية عرض سجل الرقابة والتدقيق', 'FORBIDDEN');
      }
      const canSeeCost = canSeeAuditFinance(user as AuthUser, meta.permCode, meta.financeScope);
      const { eventKey } = req.params as { eventKey: string };
      const row = await getPartyAuditDetail({
        companyId: user.companyId,
        partyType: meta.partyType,
        idOrKey: eventKey,
        canSeeCost,
      });
      if (!row) {
        return sendError(reply, 404, 'سجل العملية غير موجود', 'NOT_FOUND');
      }
      return reply.send({ ok: true, row, canSeeCost });
    });

    app.get(`/${meta.side}`, { preHandler: authenticateRequest }, async (req, reply) => {
      const user = req.user!;
      if (!userCan(user, meta.permCode, 'view')) {
        return sendError(reply, 403, 'لا تملك صلاحية عرض سجل الرقابة والتدقيق', 'FORBIDDEN');
      }
      const canSeeCost = canSeeAuditFinance(user as AuthUser, meta.permCode, meta.financeScope);
      const canPrint = canPrintOrExportAudit(user as AuthUser, meta.permCode, 'print');
      const canExport = canPrintOrExportAudit(user as AuthUser, meta.permCode, 'export');
      const filters = parseQueryFilters((req.query ?? {}) as Record<string, unknown>, true);
      if (!canSeeCost && usesFinancialFilterOrSort(filters)) {
        return sendError(
          reply,
          403,
          'لا تملك صلاحية التصفية أو الفرز حسب المبالغ والعملات المالية',
          'FORBIDDEN_FINANCIAL_AUDIT_FILTER',
        );
      }

      const includeFiltersRaw = String((req.query as Record<string, unknown> | undefined)?.includeFilters ?? '').trim();
      const includeFilters = includeFiltersRaw === '1' || includeFiltersRaw === 'true';

      const result = await listPartyAuditLogs({
        companyId: user.companyId,
        partyType: meta.partyType,
        filters,
        canSeeCost,
        includeFilters,
      });
      return reply.send({
        ok: true,
        ...result,
        canSeeCost,
        permissions: {
          view: true,
          costView: canSeeCost,
          print: canPrint,
          export: canExport,
        },
      });
    });
  }

  // توافق خلفي للقراءة المسطّحة عبر GET /api/party-logs?partyType=...
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const user = req.user!;
    const query = (req.query ?? {}) as Record<string, unknown>;
    const partyTypeRaw = String(query.partyType || 'CUSTOMER').trim().toUpperCase();
    if (partyTypeRaw !== 'CUSTOMER' && partyTypeRaw !== 'SUPPLIER') {
      return sendError(reply, 400, 'partyType يجب أن يكون CUSTOMER أو SUPPLIER', 'VALIDATION');
    }
    const meta = partyTypeRaw === 'CUSTOMER' ? SIDES[0] : SIDES[1];
    if (!userCan(user, meta.permCode, 'view')) {
      return sendError(reply, 403, 'لا تملك صلاحية عرض سجل الرقابة والتدقيق', 'FORBIDDEN');
    }
    const canSeeCost = canSeeAuditFinance(user as AuthUser, meta.permCode, meta.financeScope);
    const filters = parseQueryFilters(query, true);
    if (!canSeeCost && usesFinancialFilterOrSort(filters)) {
      return sendError(
        reply,
        403,
        'لا تملك صلاحية التصفية أو الفرز حسب المبالغ والعملات المالية',
        'FORBIDDEN_FINANCIAL_AUDIT_FILTER',
      );
    }

    const result = await listLegacyFlatPartyLogs({
      companyId: user.companyId,
      partyType: meta.partyType,
      search: filters.search,
      activityType: filters.activityType,
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
      page: filters.page,
      pageSize: filters.pageSize,
      canSeeCost,
    });
    return reply.send(result);
  });

  // السجل للقراءة فقط — منع الإدخال أو التعديل أو الحذف اليدوي بالكامل
  const readOnlyHandler = async (_req: any, reply: any) =>
    sendError(reply, 403, 'سجل الرقابة والتدقيق للقراءة فقط ولا يقبل التعديل أو الإدخال اليدوي', 'READ_ONLY_AUDIT_LOG');

  app.post('/', { preHandler: authenticateRequest }, readOnlyHandler);
  app.post('/*', { preHandler: authenticateRequest }, readOnlyHandler);
  app.put('/', { preHandler: authenticateRequest }, readOnlyHandler);
  app.put('/*', { preHandler: authenticateRequest }, readOnlyHandler);
  app.patch('/', { preHandler: authenticateRequest }, readOnlyHandler);
  app.patch('/*', { preHandler: authenticateRequest }, readOnlyHandler);
  app.delete('/', { preHandler: authenticateRequest }, readOnlyHandler);
  app.delete('/*', { preHandler: authenticateRequest }, readOnlyHandler);
};

export default partyActivityLogRoutes;
