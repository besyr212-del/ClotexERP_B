import { getAvailability } from '../services/inventoryAvailabilityService.js';
import type { FastifyPluginAsync } from 'fastify';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { rolePermissionCodes } from '../services/userPermissionService.js';
import type { FastifyReply, FastifyRequest } from 'fastify';

/** بيانات الرواتب/الموظفين: مدير النظام أو من يملك «عرض الرواتب» فقط (ROLE وCUSTOM معاً). */
function canSeePayroll(req: FastifyRequest): boolean {
  const u = req.user;
  return !!u && (u.role === 'admin' || u.permissions.includes('payroll.view') || u.permissions.includes('payroll.manage'));
}
/** رؤية وحدة بعينها: مدير النظام، أو وضع الأدوار (السلوك القديم)، أو «عرض» الوحدة بمصفوفة الحساب المخصّص. */
function canViewModule(req: FastifyRequest, moduleCode: string): boolean {
  const u = req.user;
  if (!u) return false;
  if (u.role === 'admin' || !u.customPerms) return true;
  return (u.matrix ?? []).includes(`p:${moduleCode}.view`);
}
/**
 * مجاميع الصناديق والمقبوضات والمدفوعات بالشاشة الرئيسية: صلاحية مستقلة عن وحدات الخزينة وعن الدور الأساسي.
 * بوضع الدور تُقرأ من القاعدة لا من الرمز، فتسري على من هو داخل البرنامج أصلاً.
 */
export async function canSeeCashTotals(req: FastifyRequest): Promise<boolean> {
  const u = req.user!;
  if (u.role === 'admin') return true;
  if (u.customPerms) return canViewModule(req, 'dashboard.cash_totals');
  return (await rolePermissionCodes(getPool(), u.role)).includes('dashboard.cash_totals');
}
/** حقول ملخص اللوحة مقابل الوحدة التي تملكها؛ تُحذف الحقول التي لا يملك الحساب وحدتها. */
const SUMMARY_FIELD_MODULES: Array<[string, string[]]> = [
  ['customers', ['customers_count']],
  ['suppliers', ['suppliers_count']],
  ['inventory.rolls', ['fabric_rolls_count', 'active_fabric_rolls_count', 'damaged_or_waste_rolls_count', 'damaged_rolls_count', 'total_roll_length_m', 'total_roll_weight_kg', 'purchase_import_batches_count', 'print_jobs_count', 'inventory_movements_count']],
  ['inventory.warehouses', ['warehouses_count']],
  ['inventory.transfers', ['transfers_count']],
  ['inventory.waste', ['waste_records_count']],
  ['treasury.cashboxes', ['cashboxes_count']],
  ['treasury.vouchers', ['vouchers_count']],
  ['sales.returns', ['return_invoices_count']],
  ['inventory.reservations', ['reservations_active_count', 'reservations_overdue_count']],
  ['sales.invoices', ['draft_sales_count']],
];
/** حقول الموارد البشرية: تُحذف إن لم يملك الحساب أيّاً من الوحدات المذكورة (أيّها كفى). */
const SUMMARY_FIELD_ANY_MODULES: Array<[string[], string[]]> = [
  [['hr.payroll', 'hr.attendance'], ['hr_active_employees_count']],
  [['hr.attendance'], ['hr_present_today_count', 'hr_late_today_count', 'hr_attendance_recorded_today', 'hr_attendance_date']],
];
function maskSummaryFields(req: FastifyRequest, data: Record<string, unknown>) {
  for (const [mod, fields] of SUMMARY_FIELD_MODULES) {
    if (!canViewModule(req, mod)) for (const f of fields) delete data[f];
  }
  for (const [mods, fields] of SUMMARY_FIELD_ANY_MODULES) {
    if (!mods.some((m) => canViewModule(req, m))) for (const f of fields) delete data[f];
  }
}
const EXECUTIVE_LABEL_MODULES: Array<[string, string[]]> = [
  ['customers', ['العملاء']], ['suppliers', ['الموردون']],
  ['inventory.rolls', ['أتواب', 'أتواب نشطة', 'تالف / هالك', 'أمتار', 'وزن (تقدير)', 'دفعات استيراد', 'مهام طباعة']],
  ['inventory.warehouses', ['المستودعات']], ['inventory.transfers', ['تحويلات مخزون']], ['inventory.waste', ['سجلات هدر']],
  ['treasury.cashboxes', ['صناديق']], ['treasury.vouchers', ['سندات', 'إجمالي قبض (مؤكد)', 'إجمالي صرف (مؤكد)']],
  ['sales.returns', ['فواتير مرتجع']],
];
async function requirePayrollView(req: FastifyRequest, reply: FastifyReply) {
  if (!canSeePayroll(req)) return sendError(reply, 403, 'ليست لديك صلاحية على بيانات الرواتب والموظفين', 'FORBIDDEN');
}
import { sendError } from '../middleware/errorHandler.js';
import {
  fetchExtendedDashboardSummary,
  reportCashboxMovements,
  reportCashboxes,
  reportImportBatches,
  reportImportRows,
  reportInventoryMovements,
  reportInventoryRolls,
  reportPartyActivity,
  reportPayrollSummary,
  reportPrintJobs,
  reportRollsByItemColor,
  reportRollsByWarehouse,
  reportVouchers,
} from '../services/reportService.js';
import {
  reportAccountActivity,
  reportCashFlow,
  reportCurrencyDifferences,
  reportExecutiveSummary,
  reportOperationalBalanceSummary,
  reportOperationalIncomeExpense,
  reportOperationalLedger,
  reportOperationalPosition,
  reportReceiptsPayments,
} from '../services/reportServiceExtended.js';
import {
  reportCustomersActivity,
  reportCustomersAging,
  reportCustomersByStatus,
  reportCustomersStatement,
  reportCustomersSummary,
  reportInventoryAging,
  reportInventoryBalances,
  reportInventoryBatchTracking,
  reportInventoryByColor,
  reportInventoryCuttingEfficiency,
  reportInventoryDamagedStock,
  reportInventoryFabricTypes,
  reportInventoryNegativeStock,
  reportInventoryRemainingLengths,
  reportInventoryRollLevel,
  reportInventorySlowMoving,
  reportInventoryValuation,
  reportInventoryWasteAnalysis,
  reportPayrollEmployees,
  reportPayrollMonthlySummary,
  reportPayrollRunsList,
  reportPrintingPrintedLabels,
  reportPrintingUnprintedRolls,
  reportProfitDetails,
  reportPurchasesByBatch,
  reportPurchasesByItem,
  reportPurchasesBySupplier,
  reportPurchasesCostTrend,
  reportPurchasesDetails,
  reportPurchasesSummary,
  reportSalesByAgent,
  reportSalesByColor,
  reportSalesByClassification,
  reportSalesByCustomer,
  reportSalesByItem,
  reportSalesByItemColorForCustomer,
  reportSalesDetails,
  reportSalesMargins,
  reportSalesSummary,
  reportSuppliersActivity,
  reportSuppliersAging,
  reportSuppliersByStatus,
  reportSuppliersStatement,
  reportSuppliersSummary,
} from '../services/reportServiceMore.js';

export const reportRoutes: FastifyPluginAsync = async (app) => {
  app.get('/dashboard-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, warehouseIds, role, customPerms } = req.user!;
    const data = await fetchExtendedDashboardSummary(companyId, { warehouseIds, includeFinance: await canSeeCashTotals(req) });
    if (!customPerms && !['admin', 'accountant', 'manager'].includes(role)) {
      // عدد الصناديق والسندات (لا مبالغ): بوضع الدور كما كان؛ وبالمخصّص تحجبه وحدتا الخزينة أدناه.
      delete data.cashboxes_count;
      delete data.vouchers_count;
    }
    if (!canSeePayroll(req)) {
      // لا أرقام موظفين/مسيرات لمن لا يملك صلاحية الرواتب.
      const d = data as unknown as Record<string, unknown>;
      delete d.payroll_employees_count;
      delete d.payroll_runs_count;
    }
    maskSummaryFields(req, data as unknown as Record<string, unknown>);
    return reply.send({ ok: true, data });
  });

  app.get('/inventory-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const pool = getPool();
    const rolls = await pool.query<{ total_m: string; n: string }>(
      `SELECT COALESCE(SUM(CASE WHEN entry_basis='WEIGHT' THEN 0 ELSE length_m END), 0)::numeric AS total_m, COUNT(*)::int AS n
       FROM fabric_rolls WHERE company_id = $1`,
      [companyId],
    );
    const mov = await pool.query<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM inventory_movements WHERE company_id = $1`,
      [companyId],
    );
    const availability = await getAvailability(pool, companyId, { warehouseIds: req.user!.warehouseIds ?? null });
    return reply.send({
      ok: true,
      data: {
        rollsCount: parseInt(rolls.rows[0].n, 10),
        totalLengthM: rolls.rows[0].total_m,
        movementsCount: parseInt(mov.rows[0].n, 10),
        availability,
      },
    });
  });

  app.get('/cashbox-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const pool = getPool();
    const boxes = await pool.query(
      `SELECT id, name, code, current_balance, currency_code FROM cashboxes
       WHERE company_id = $1 AND is_active = true ORDER BY is_default DESC, name`,
      [companyId],
    );
    const movN = await pool.query<{ c: string }>(
      `SELECT COUNT(*)::int AS c FROM cashbox_movements WHERE company_id = $1`,
      [companyId],
    );
    return reply.send({
      ok: true,
      data: { cashboxes: boxes.rows, movementsCount: parseInt(movN.rows[0].c, 10) },
    });
  });

  app.get('/vouchers-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const pool = getPool();
    const r = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'DRAFT')::int AS draft,
         COUNT(*) FILTER (WHERE status = 'CONFIRMED')::int AS confirmed,
         COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled
       FROM vouchers WHERE company_id = $1`,
      [companyId],
    );
    // مجاميع القبض/الصرف المؤكدة لكل عملة على حدة (لا جمع عبر العملات)
    const byCur = await pool.query<{ voucher_type: string; currency_code: string; total: string }>(
      `SELECT voucher_type, currency_code, SUM(amount)::numeric AS total
       FROM vouchers WHERE company_id = $1 AND status = 'CONFIRMED' AND voucher_type IN ('RECEIPT','PAYMENT')
       GROUP BY voucher_type, currency_code ORDER BY currency_code`,
      [companyId],
    );
    const pick = (t: string) => byCur.rows.filter((x) => x.voucher_type === t).map((x) => ({ currency_code: x.currency_code, total: x.total }));
    return reply.send({ ok: true, data: { ...r.rows[0], receipts_by_currency: pick('RECEIPT'), payments_by_currency: pick('PAYMENT') } });
  });

  app.get('/payroll-summary', { preHandler: [authenticateRequest, requirePayrollView] }, async (req, reply) => {
    const { companyId } = req.user!;
    const pool = getPool();
    const r = await pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM payroll_employees WHERE company_id = $1 AND is_active) AS active_employees,
         (SELECT COUNT(*)::int FROM payroll_runs WHERE company_id = $1) AS payroll_runs_count,
         (SELECT COUNT(*)::int FROM payroll_runs WHERE company_id = $1 AND status = 'PAID') AS paid_runs`,
      [companyId],
    );
    return reply.send({ ok: true, data: r.rows[0] });
  });

  const q = (req: { query: unknown }) => req.query as Record<string, string | undefined>;

  app.get('/executive/summary-report', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportExecutiveSummary(req.user!.companyId);
    if (!canSeePayroll(req)) {
      const r = report as unknown as { rows?: Array<{ metric?: string }>; summaryCards?: Array<{ label?: string }> };
      const hide = (l?: string) => l === 'موظفو رواتب' || l === 'مسيرات رواتب';
      if (Array.isArray(r.rows)) r.rows = r.rows.filter((m) => !hide(m.metric));
      if (Array.isArray(r.summaryCards)) r.summaryCards = r.summaryCards.filter((m) => !hide(m.label));
    }
    {
      const r = report as unknown as { rows?: Array<{ metric?: string }>; summaryCards?: Array<{ label?: string }> };
      const hidden = new Set(EXECUTIVE_LABEL_MODULES.filter(([mod]) => !canViewModule(req, mod)).flatMap(([, labels]) => labels));
      if (Array.isArray(r.rows)) r.rows = r.rows.filter((m) => !hidden.has(m.metric ?? ''));
      if (Array.isArray(r.summaryCards)) r.summaryCards = r.summaryCards.filter((m) => !hidden.has(m.label ?? ''));
    }
    return reply.send({ ok: true, report });
  });

  app.get('/financial/operational-ledger', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportOperationalLedger(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/financial/operational-balance-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportOperationalBalanceSummary(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/financial/operational-income-expense', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportOperationalIncomeExpense(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/financial/operational-position', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportOperationalPosition(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/financial/cash-flow', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportCashFlow(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/financial/receipts-payments', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportReceiptsPayments(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/financial/account-activity', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportAccountActivity(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/financial/currency-differences', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportCurrencyDifferences(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/financial/profit-details', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportProfitDetails(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/sales/summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSalesSummary(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/sales/details', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSalesDetails(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/sales/by-item', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSalesByItem(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/sales/by-item-color', { preHandler: authenticateRequest }, async (req, reply) => {
    const query = q(req);
    const customerId = query.customerId?.trim();
    if (!customerId) return sendError(reply, 400, 'معرّف العميل مطلوب', 'VALIDATION');
    const dateFrom = query.dateFrom?.trim() || query.fromDate?.trim() || '1970-01-01';
    const dateTo = query.dateTo?.trim() || query.toDate?.trim() || '9999-12-31';
    const rows = await reportSalesByItemColorForCustomer(req.user!.companyId, customerId, dateFrom, dateTo);
    return reply.send({ ok: true, data: rows });
  });
  app.get('/sales/by-customer', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSalesByCustomer(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/sales/by-classification', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSalesByClassification(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/sales/by-agent', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSalesByAgent(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/sales/by-color', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSalesByColor(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/sales/margins', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSalesMargins(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/purchases/summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportPurchasesSummary(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/purchases/details', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportPurchasesDetails(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/purchases/by-supplier', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportPurchasesBySupplier(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/purchases/by-item', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportPurchasesByItem(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/purchases/by-batch', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportPurchasesByBatch(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/purchases/cost-trend', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportPurchasesCostTrend(req.user!.companyId);
    return reply.send({ ok: true, report });
  });

  app.get('/inventory/balances', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryBalances(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/valuation', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryValuation(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/by-color', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryByColor(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/aging', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryAging(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/slow-moving', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventorySlowMoving(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/negative-stock', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryNegativeStock(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/roll-level', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryRollLevel(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/batch-tracking', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryBatchTracking(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/fabric-types', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryFabricTypes(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/waste-analysis', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryWasteAnalysis(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/damaged-stock', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryDamagedStock(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/cutting-efficiency', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryCuttingEfficiency(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/inventory/remaining-lengths', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryRemainingLengths(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/customers/activity', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportCustomersActivity(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/customers/statement', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportCustomersStatement(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/customers/aging', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportCustomersAging();
    return reply.send({ ok: true, report });
  });
  app.get('/customers/by-status', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportCustomersByStatus(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/customers/summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportCustomersSummary(req.user!.companyId);
    return reply.send({ ok: true, report });
  });

  app.get('/suppliers/activity', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSuppliersActivity(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/suppliers/statement', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSuppliersStatement(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/suppliers/aging', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSuppliersAging();
    return reply.send({ ok: true, report });
  });
  app.get('/suppliers/by-status', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSuppliersByStatus(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/suppliers/summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportSuppliersSummary(req.user!.companyId);
    return reply.send({ ok: true, report });
  });

  app.get('/payroll/employees', { preHandler: [authenticateRequest, requirePayrollView] }, async (req, reply) => {
    const report = await reportPayrollEmployees(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/payroll/runs-list', { preHandler: [authenticateRequest, requirePayrollView] }, async (req, reply) => {
    const report = await reportPayrollRunsList(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
  app.get('/payroll/monthly-summary', { preHandler: [authenticateRequest, requirePayrollView] }, async (req, reply) => {
    const report = await reportPayrollMonthlySummary(req.user!.companyId);
    return reply.send({ ok: true, report });
  });

  app.get('/printing/printed-labels', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportPrintingPrintedLabels(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });
  app.get('/printing/unprinted-rolls', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportPrintingUnprintedRolls(req.user!.companyId);
    return reply.send({ ok: true, report });
  });

  app.get('/inventory/rolls', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryRolls(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/inventory/movements', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportInventoryMovements(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/inventory/by-warehouse', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportRollsByWarehouse(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/inventory/by-item-color', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportRollsByItemColor(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/purchases/import-batches', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportImportBatches(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/purchases/import-rows', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportImportRows(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/financial/cashboxes', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportCashboxes(req.user!.companyId);
    return reply.send({ ok: true, report });
  });

  app.get('/financial/cashbox-movements', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportCashboxMovements(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/financial/vouchers', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportVouchers(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  /** @deprecated prefer GET /customers/activity — kept for older clients */
  app.get('/parties/activity', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportPartyActivity(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/printing/jobs', { preHandler: authenticateRequest }, async (req, reply) => {
    const report = await reportPrintJobs(req.user!.companyId, q(req));
    return reply.send({ ok: true, report });
  });

  app.get('/payroll/summary', { preHandler: [authenticateRequest, requirePayrollView] }, async (req, reply) => {
    const report = await reportPayrollSummary(req.user!.companyId);
    return reply.send({ ok: true, report });
  });
};
