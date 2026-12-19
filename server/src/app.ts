import { registerHeavyGate } from './services/heavyRequestGate.js';
import { entryDraftRoutes } from './routes/entryDraftRoutes.js';
import { registerRealtime } from './services/realtimeSync.js';
import {manufacturingItemSpecificationRoutes} from './routes/manufacturingItemSpecificationRoutes.js';
import { publicOrderRoutes } from './routes/publicOrderRoutes.js';
import cors from '@fastify/cors';
import Fastify from 'fastify';
import { getCorsOrigins, getEnv } from './config/env.js';
import { globalErrorHandler } from './middleware/errorHandler.js';
import { verifyAuthToken } from './middleware/auth.js';
import { requireActiveActivation } from './services/activationService.js';
import { authRoutes } from './routes/authRoutes.js';
import { activationRoutes } from './routes/activationRoutes.js';
import { companyRoutes } from './routes/companyRoutes.js';
import { customerRoutes } from './routes/customerRoutes.js';
import { customerLegacyImportRoutes } from './routes/customerLegacyImportRoutes.js';
import { fabricCategoryRoutes } from './routes/fabricCategoryRoutes.js';
import { fabricColorRoutes } from './routes/fabricColorRoutes.js';
import { fabricPatternRoutes } from './routes/fabricPatternRoutes.js';
import { fabricItemRoutes } from './routes/fabricItemRoutes.js';
import { fabricRollRoutes } from './routes/fabricRollRoutes.js';
import { yarnLotRoutes } from './routes/yarnLotRoutes.js';
import { inventoryTransferRoutes } from './routes/inventoryTransferRoutes.js';
import { inventoryWasteRoutes } from './routes/inventoryWasteRoutes.js';
import { stockImportRoutes } from './routes/stockImportRoutes.js';
import { fabricImportAuditRoutes } from './routes/fabricImportAuditRoutes.js';
import { fabricTaxonomyRoutes } from './routes/fabricTaxonomyRoutes.js';
import { rollUnitChangeRoutes } from './routes/rollUnitChangeRoutes.js';
import { purchaseImportRoutes } from './routes/purchaseImportRoutes.js';
import { labelPrintRoutes } from './routes/labelPrintRoutes.js';
import { fabricVariantRoutes } from './routes/fabricVariantRoutes.js';
import { fabricClassificationRoutes } from './routes/fabricClassificationRoutes.js';
import { healthRoutes } from './routes/healthRoutes.js';
import { supplierRoutes } from './routes/supplierRoutes.js';
import { partyMetaRoutes } from './routes/partyMetaRoutes.js';
import { systemRoutes } from './routes/systemRoutes.js';
import { telegramRoutes } from './routes/telegramRoutes.js';
import { warehouseLocationRoutes, warehouseRoutes } from './routes/warehouseRoutes.js';
import { warehouseZoneRoutes } from './routes/warehouseZoneRoutes.js';
import { yarnCategoryRoutes } from './routes/yarnCategoryRoutes.js';
import { stocktakeRoutes } from './routes/stocktakeRoutes.js';
import { returnInvoiceRoutes } from './routes/returnInvoiceRoutes.js';
import { partyActivityLogRoutes } from './routes/partyActivityLogRoutes.js';
import { cashboxRoutes } from './routes/cashboxRoutes.js';
import { cashboxTransferRoutes } from './routes/cashboxTransferRoutes.js';
import { cartelaRoutes } from './routes/cartelaRoutes.js';
import { entryConflictRoutes } from './routes/entryConflictRoutes.js';
import { cartelaCustodyRoutes } from './routes/cartelaCustodyRoutes.js';
import { exchangeRateRoutes } from './routes/exchangeRateRoutes.js';
import { voucherRoutes } from './routes/voucherRoutes.js';
import { checksRoutes } from './routes/checksRoutes.js';
import { payrollRoutes } from './routes/payrollRoutes.js';
import { leaveBalanceRoutes } from './routes/leaveBalanceRoutes.js';
import { getPool } from './db/pool.js';
import { chatRoutes } from './routes/chatRoutes.js';
import { editRequestRoutes } from './routes/editRequestRoutes.js';
import { markGrantUsed } from './services/editRequestService.js';
import { checkImagesRoutes } from './routes/checkImagesRoutes.js';
import { attendanceRoutes } from './routes/attendanceRoutes.js';
import { reportRoutes } from './routes/reportRoutes.js';
import { financeRoutes } from './routes/financeRoutes.js';
import { accountsTreeRoutes } from './routes/accountsTreeRoutes.js';
import { accountingReportsRoutes } from './routes/accountingReportsRoutes.js';
import { accountingPeriodLockRoutes } from './routes/accountingPeriodLockRoutes.js';
import { custodyRoutes, custodySettlementRoutes } from './routes/custodyRoutes.js';
import { openingBalanceRoutes } from './routes/openingBalanceRoutes.js';
import { salesInvoiceRoutes } from './routes/salesInvoiceRoutes.js';
import { purchaseInvoiceRoutes } from './routes/purchaseInvoiceRoutes.js';
import { purchaseReceivingRoutes } from './routes/purchaseReceivingRoutes.js';
import { externalJobRoutes } from './routes/externalJobRoutes.js';
import { externalBillingRoutes, externalInvoiceRevisionRoutes, supplierExternalRoutes } from './routes/externalMfgRoutes.js';
import { intakeOperationRoutes } from './routes/intakeOperationRoutes.js';
import { stockCutRoutes } from './routes/stockCutRoutes.js';
import { inspectionRoutes } from './routes/inspectionRoutes.js';
import { intakeDispatchSlipRoutes } from './routes/intakeDispatchSlipRoutes.js';
import { inventoryMovementsLogRoutes } from './routes/inventoryMovementsLogRoutes.js';
import { externalJobMatchingRoutes } from './routes/externalJobMatchingRoutes.js';
import { customerOrderRoutes } from './routes/customerOrderRoutes.js';
import { sampleRoutes } from './routes/sampleRoutes.js';
import { sampleWorkRoutes } from './routes/sampleWorkRoutes.js';
import { directMfgRoutes } from './routes/directMfgRoutes.js';
import { financialAuditRoutes } from './routes/financialAuditRoutes.js';
import { documentPdfRoutes } from './routes/documentPdfRoutes.js';
import { customerDiscountRoutes } from './routes/customerDiscountRoutes.js';
import { operatingExpenseRoutes } from './routes/operatingExpenseRoutes.js';
import { partnerAccountRoutes } from './routes/partnerAccountRoutes.js';
import { stockReservationRoutes } from './routes/stockReservationRoutes.js';
import { aiRoutes } from './routes/aiRoutes.js';
import { manufacturingReferenceRoutes } from './routes/manufacturingReferenceRoutes.js';
import { specCardRoutes } from './routes/specCardRoutes.js';
import { platformRoutes } from './routes/platformRoutes.js';
import { partyBalanceRoutes } from './routes/partyBalanceRoutes.js';
import { quickAccessRoutes } from './routes/quickAccessRoutes.js';
import { dashboardLayoutRoutes } from './routes/dashboardLayoutRoutes.js';
import { managementRoutes } from './routes/managementRoutes.js';
import {manufacturingPrintRoutes} from './routes/manufacturingPrintRoutes.js';
import { manufacturingWorkOrderRoutes } from './routes/manufacturingWorkOrderRoutes.js';
import { manufacturingWarpingRoutes } from './routes/manufacturingWarpingRoutes.js';
import { manufacturingSizingRoutes } from './routes/manufacturingSizingRoutes.js';
import { manufacturingWeavingRoutes } from './routes/manufacturingWeavingRoutes.js';
import { manufacturingQualityRoutes } from './routes/manufacturingQualityRoutes.js';
import { manufacturingCostRoutes } from './routes/manufacturingCostRoutes.js';

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
    },
    // صور بنود الطلبية تُرسل كـ base64 — الحد الافتراضي 1MB يفشل الحفظ
    bodyLimit: 12 * 1024 * 1024,
  });

  // CORS — strict allow-list in production, permissive for any local
  // dev origin (localhost / 127.0.0.1 on any port) so the desktop shell
  // and the browser can both hit the API regardless of how the user
  // resolves "localhost" on their machine.
  const isDev = getEnv().NODE_ENV !== 'production';
  const allowList = new Set(getCorsOrigins());
  await app.register(cors, {
    // In development reflect any local Vite/Electron origin — avoids false CORS blocks.
    origin: isDev
      ? true
      : (origin, cb) => {
          if (!origin) return cb(null, true);
          if (origin === 'null') return cb(null, true);
          if (allowList.has(origin)) return cb(null, true);
          cb(new Error(`Origin not allowed: ${origin}`), false);
        },
    credentials: true,
    exposedHeaders: ['x-row-version'],
  });

  app.setErrorHandler(globalErrorHandler);
  registerRealtime(app);
  registerHeavyGate(app);

  // إذن التعديل المعتمد يُستهلك مرة واحدة بعد نجاح الطلب الذي استعمله.
  app.addHook('onResponse', async (request, reply) => {
    if (request.editGrantId && reply.statusCode < 300 && request.user) {
      await markGrantUsed(getPool(), request.user.companyId, request.editGrantId).catch(() => undefined);
    }
  });

  // لا فشل صامت: كل عملية كتابة مرفوضة تُسجَّل بالمستخدم والعملية والسبب ومعرّف الطلب والباركودات المتعارضة (دون نسخ الجسم كاملاً).
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.method === 'GET' || request.method === 'OPTIONS' || reply.statusCode < 400 || reply.statusCode === 401) return payload;
    try {
      const res = typeof payload === 'string' ? JSON.parse(payload) as { code?: string; message?: string; conflicts?: Array<{ barcode: string }> } : {};
      const body = (request.body ?? {}) as { requestId?: string };
      request.log.warn({
        event: 'WRITE_FAILED', userId: request.user?.sub ?? null, username: request.user?.username ?? null, method: request.method, url: request.url.split('?')[0],
        status: reply.statusCode, code: res.code ?? null, reason: res.message ?? null, requestId: body.requestId ?? null, conflictingBarcodes: res.conflicts?.map((c) => c.barcode) ?? undefined,
      }, 'write rejected');
    } catch { /* لا يُعطّل الرد */ }
    return payload;
  });

  app.addHook('onRequest', async (request, reply) => {
    if (!getEnv().ACTIVATION_REQUIRE_ACTIVE) return;
    const url = request.url.split('?')[0];
    const allowed =
      url === '/api/health' ||
      url === '/api/health/live' ||
      url === '/api/info' ||
      url.startsWith('/api/activation') ||
      url.startsWith('/api/auth/login') ||
      url.startsWith('/api/auth/logout') ||
      url.startsWith('/api/auth/me');
    if (allowed || !url.startsWith('/api/')) return;

    let companyId: string | undefined;
    const header = request.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      try {
        companyId = verifyAuthToken(header.slice('Bearer '.length).trim()).companyId;
      } catch {
        companyId = undefined;
      }
    }

    const active = await requireActiveActivation(companyId);
    if (!active) {
      return reply.status(403).send({
        ok: false,
        code: 'SYSTEM_NOT_ACTIVATED',
        message: 'النظام غير مفعّل. يرجى إدخال مفتاح التفعيل.',
      });
    }
  });

  await app.register(healthRoutes, { prefix: '/api' });
  await app.register(publicOrderRoutes, { prefix: '/api/public' });
  await app.register(systemRoutes, { prefix: '/api/system' });
  await app.register(telegramRoutes, { prefix: '/api/telegram' });
  await app.register(activationRoutes, { prefix: '/api/activation' });
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(companyRoutes, { prefix: '/api/companies' });

  // Master data routes
  await app.register(supplierRoutes, { prefix: '/api/suppliers' });
  await app.register(customerRoutes, { prefix: '/api/customers' });
  await app.register(partyMetaRoutes('SUPPLIER'), { prefix: '/api/suppliers' });
  await app.register(partyMetaRoutes('CUSTOMER'), { prefix: '/api/customers' });
  await app.register(customerLegacyImportRoutes, { prefix: '/api/customers' });
  await app.register(warehouseRoutes, { prefix: '/api/warehouses' });
  await app.register(warehouseLocationRoutes, { prefix: '/api/warehouse-locations' });
  await app.register(warehouseZoneRoutes, { prefix: '/api/warehouse-zones' });
  await app.register(yarnCategoryRoutes, { prefix: '/api/yarn/categories' });
  await app.register(stocktakeRoutes, { prefix: '/api/stocktake' });
  await app.register(fabricCategoryRoutes, { prefix: '/api/fabric/categories' });
  await app.register(fabricItemRoutes, { prefix: '/api/fabric/items' });
  await app.register(fabricColorRoutes, { prefix: '/api/fabric/colors' });
  await app.register(fabricPatternRoutes, { prefix: '/api/fabric/patterns' });
  await app.register(fabricVariantRoutes, { prefix: '/api/fabric/variants' });
  await app.register(fabricClassificationRoutes, { prefix: '/api/inventory/fabric-classification' });
  await app.register(entryDraftRoutes, { prefix: '/api/entry-drafts' });

  // Inventory rolls engine
  await app.register(fabricRollRoutes, { prefix: '/api/inventory/rolls' });
  await app.register(yarnLotRoutes, { prefix: '/api/inventory/yarn-lots' });
  await app.register(inventoryTransferRoutes, { prefix: '/api/inventory/transfers' });
  await app.register(inventoryWasteRoutes, { prefix: '/api/inventory/waste' });
  await app.register(stockImportRoutes, { prefix: '/api/inventory/stock-import' });
  await app.register(fabricImportAuditRoutes, { prefix: '/api/inventory/import-audit' });
  await app.register(fabricTaxonomyRoutes, { prefix: '/api/inventory/taxonomy' });
  await app.register(rollUnitChangeRoutes, { prefix: '/api/inventory/roll-unit' });

  // Purchase Excel import engine
  await app.register(purchaseImportRoutes, { prefix: '/api/purchases/import' });

  // Label printing engine
  await app.register(labelPrintRoutes, { prefix: '/api/labels' });
  await app.register(cartelaRoutes, { prefix: '/api/cartela' });
  await app.register(entryConflictRoutes, { prefix: '/api/entry-conflicts' });
  await app.register(cartelaCustodyRoutes, { prefix: '/api/cartela-custody' });

  // Financial / logs / payroll / reports (MVP cloud entities)
  await app.register(returnInvoiceRoutes, { prefix: '/api/returns' });
  await app.register(partyActivityLogRoutes, { prefix: '/api/party-logs' });
  await app.register(cashboxRoutes, { prefix: '/api/cashboxes' });
  await app.register(cashboxTransferRoutes, { prefix: '/api/cashbox-transfers' });
  await app.register(exchangeRateRoutes, { prefix: '/api/exchange-rates' });
  await app.register(voucherRoutes, { prefix: '/api/vouchers' });
  await app.register(checksRoutes, { prefix: '/api/checks' });
  await app.register(payrollRoutes, { prefix: '/api/payroll' });
  await app.register(leaveBalanceRoutes, { prefix: '/api/payroll/leave-ledger' });
  await app.register(chatRoutes, { prefix: '/api/chat' });
  await app.register(editRequestRoutes, { prefix: '/api/edit-requests' });
  await app.register(checkImagesRoutes, { prefix: '/api/check-images' });
  await app.register(attendanceRoutes, { prefix: '/api/attendance' });
  await app.register(reportRoutes, { prefix: '/api/reports' });
  await app.register(financeRoutes, { prefix: '/api/finance' });
  await app.register(accountsTreeRoutes, { prefix: '/api/accounts-tree' });
  await app.register(accountingReportsRoutes, { prefix: '/api/accounting-reports' });
  await app.register(accountingPeriodLockRoutes, { prefix: '/api/accounting-period-lock' });
  await app.register(custodyRoutes, { prefix: '/api/custody' });
  await app.register(custodySettlementRoutes, { prefix: '/api/custody-settlements' });
  await app.register(openingBalanceRoutes, { prefix: '/api/finance/opening-balances' });
  await app.register(salesInvoiceRoutes, { prefix: '/api/sales-invoices' });
  await app.register(purchaseInvoiceRoutes, { prefix: '/api/purchase-invoices' });
  await app.register(purchaseReceivingRoutes, { prefix: '/api/purchase-receiving' });
  await app.register(externalJobRoutes, { prefix: '/api/external-jobs' });
  await app.register(supplierExternalRoutes, { prefix: '/api/supplier-external' });
  await app.register(externalBillingRoutes, { prefix: '/api/external-billing' });
  await app.register(externalInvoiceRevisionRoutes, { prefix: '/api/external-invoice-revisions' });
  await app.register(intakeOperationRoutes, { prefix: '/api/intake-operations' });
  await app.register(intakeDispatchSlipRoutes, { prefix: '/api/intake-dispatch-slips' });
  await app.register(stockCutRoutes, { prefix: '/api/stock-cuts' });
  await app.register(inspectionRoutes, { prefix: '/api/inspection' });
  await app.register(inventoryMovementsLogRoutes, { prefix: '/api/inventory-movements-log' });
  await app.register(externalJobMatchingRoutes, { prefix: '/api/external-job-matching' });
  await app.register(customerOrderRoutes, { prefix: '/api/customer-orders' });
  await app.register(sampleRoutes, { prefix: '/api/samples' });
  await app.register(sampleWorkRoutes, { prefix: '/api/sample-work' });
  await app.register(directMfgRoutes, { prefix: '/api/direct-mfg' });
  await app.register(financialAuditRoutes, { prefix: '/api/financial-audit' });
  await app.register(documentPdfRoutes, { prefix: '/api/documents' });
  await app.register(customerDiscountRoutes, { prefix: '/api/customer-discounts' });
  await app.register(operatingExpenseRoutes, { prefix: '/api/expenses' });
  await app.register(partnerAccountRoutes, { prefix: '/api/partner-accounts' });
  await app.register(stockReservationRoutes, { prefix: '/api/stock-reservations' });
  await app.register(aiRoutes, { prefix: '/api/ai' });
  await app.register(aiRoutes, { prefix: '/api/v1/ai' });
  await app.register(manufacturingItemSpecificationRoutes, {prefix:'/api/manufacturing'});
  await app.register(specCardRoutes, { prefix: '/api/manufacturing/spec-cards' });
  await app.register(platformRoutes, { prefix: '/api/platform' });
  await app.register(partyBalanceRoutes, { prefix: '/api/party-balances' });
  await app.register(quickAccessRoutes, { prefix: '/api/quick-access' });
  await app.register(dashboardLayoutRoutes, { prefix: '/api/dashboard-layout' });
  await app.register(managementRoutes, { prefix: '/api/management' });
  await app.register(manufacturingReferenceRoutes, { prefix: '/api/manufacturing/reference' });
  await app.register(manufacturingPrintRoutes,{prefix:'/api/manufacturing/print'});
  await app.register(manufacturingWorkOrderRoutes, { prefix: '/api/manufacturing/work-orders' });
  await app.register(manufacturingWarpingRoutes, { prefix: '/api/manufacturing/warping' });
  await app.register(manufacturingSizingRoutes, { prefix: '/api/manufacturing/sizing' });
  await app.register(manufacturingWeavingRoutes, { prefix: '/api/manufacturing/weaving' });
  await app.register(manufacturingQualityRoutes, { prefix: '/api/manufacturing/quality' });
  await app.register(manufacturingCostRoutes, { prefix: '/api/manufacturing/costing' });

  return app;
}
