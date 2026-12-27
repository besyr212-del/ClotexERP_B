/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import PublicOrderStatus from './pages/share/PublicOrderStatus';
import { useEffect, useRef } from 'react';
import { BrowserRouter, HashRouter, Routes, Route, useLocation, useNavigate, useNavigationType, Navigate } from 'react-router-dom';

/**
 * In Electron production (file:// protocol), BrowserRouter cannot handle
 * history-based routing because there is no web server to serve sub-paths.
 * HashRouter uses /#/path format which works with file:// and survives app restarts.
 * In normal browser mode, BrowserRouter is used for clean URLs.
 */
const RouterComponent =
  typeof window !== 'undefined' && window.fabricApp?.isElectron
    ? HashRouter
    : BrowserRouter;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName.toLowerCase();
  return (
    tagName === 'input'
    || tagName === 'textarea'
    || tagName === 'select'
    || target.isContentEditable
    || Boolean(target.closest('[contenteditable="true"]'))
  );
}

function hasOpenModal(): boolean {
  return Boolean(document.querySelector('[role="dialog"], [aria-modal="true"]'));
}

function EscapeBackNavigation() {
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape'
        || event.repeat
        || event.defaultPrevented
        || event.altKey
        || event.ctrlKey
        || event.metaKey
        || event.shiftKey
        || location.pathname === '/login'
        || isEditableTarget(event.target)
        || hasOpenModal()
      ) {
        return;
      }

      event.preventDefault();
      if (window.history.length > 1) {
        navigate(-1);
      } else if (location.pathname !== '/') {
        navigate('/');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [location.pathname, navigate]);

  return null;
}

const SESSION_ROUTE_TRAIL_KEY = 'clotex:route-trail:v1';

function currentRoute(location: ReturnType<typeof useLocation>): string {
  return `${location.pathname}${location.search}${location.hash}`;
}

function readRouteTrail(): string[] {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(SESSION_ROUTE_TRAIL_KEY) || '[]');
    return Array.isArray(parsed) && parsed.every((entry) => typeof entry === 'string') ? parsed : [];
  } catch {
    return [];
  }
}

function writeRouteTrail(trail: string[]): void {
  try {
    sessionStorage.setItem(SESSION_ROUTE_TRAIL_KEY, JSON.stringify(trail.slice(-30)));
  } catch {
    // Browsing must continue normally if the browser blocks session storage.
  }
}

/** The top navigation has dropdown sections. A direct submenu visit still needs
 * a useful Back destination when a mobile browser drops its SPA history entry. */
function parentSectionRoute(route: string): string | null {
  const pathname = route.split(/[?#]/, 1)[0] || '/';

  if (pathname.startsWith('/customers/')) return '/customers';
  if (pathname.startsWith('/suppliers/')) return '/suppliers';
  if (pathname.startsWith('/inventory/') || pathname === '/cartela') return '/inventory';
  if (pathname.startsWith('/treasury/')) return '/treasury';
  if (pathname.startsWith('/bonds/records/')) return '/bonds/records';
  if (pathname.startsWith('/bonds/')) return '/bonds/records';
  if (pathname.startsWith('/salaries/')) return '/salaries';
  if (pathname.startsWith('/settings/')) return '/settings';
  if (pathname.startsWith('/invoices/sales/')) return '/invoices/sales';
  if (pathname.startsWith('/invoices/purchases/')) return '/invoices/purchases';
  if (pathname.startsWith('/invoices/returns')) return '/invoices/sales';
  if (pathname.startsWith('/invoices/exchange')) return '/invoices/sales';
  if (pathname.startsWith('/invoices/statement')) return '/invoices/sales';
  if (pathname.startsWith('/purchases/import')) return '/invoices/purchases';
  return null;
}

/**
 * Some mobile browsers/PWA shells occasionally jump from an internal route to
 * the dashboard when their physical Back button has no matching SPA entry.
 * Keep a small per-tab trail so that specific jump still returns one real page.
 */
function BrowserBackNavigation() {
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const initialized = useRef(false);

  useEffect(() => {
    const route = currentRoute(location);

    if (!initialized.current) {
      initialized.current = true;
      writeRouteTrail([route]);
      return;
    }

    const trail = readRouteTrail();
    const lastRoute = trail.at(-1);

    // The only recovery case: a browser Back action skipped the internal page
    // history and landed on the dashboard. Prefer the submenu's parent section
    // (for example: customer statement -> customers) over the dashboard.
    if (navigationType === 'POP' && route === '/' && trail.length > 1 && lastRoute !== '/') {
      const previousRoute = trail.at(-2);
      const parentRoute = parentSectionRoute(lastRoute);
      const destination = parentRoute || (previousRoute && previousRoute !== '/' ? previousRoute : null);
      if (destination) {
        writeRouteTrail([...trail.slice(0, -1), destination]);
        navigate(destination, { replace: true });
        return;
      }
    }

    if (navigationType === 'PUSH') {
      if (lastRoute !== route) writeRouteTrail([...trail, route]);
      return;
    }

    if (navigationType === 'REPLACE') {
      writeRouteTrail(lastRoute ? [...trail.slice(0, -1), route] : [route]);
      return;
    }

    const knownIndex = trail.lastIndexOf(route);
    writeRouteTrail(knownIndex >= 0 ? trail.slice(0, knownIndex + 1) : [...trail, route]);
  }, [location, navigate, navigationType]);

  return null;
}
import { DashboardLayout } from './layouts/DashboardLayout';
import { NavigationManager } from './components/navigation/NavigationManager';
import { Dashboard } from './pages/Dashboard';
import { Inventory } from './pages/Inventory';
import { CreateItem } from './pages/inventory/CreateItem';
import { IntakeDispatchSlips } from './pages/inventory/IntakeDispatchSlips';
import ImportAudit from './pages/inventory/ImportAudit';
import TaxonomyManager from './pages/inventory/TaxonomyManager';
import { InventoryMovementsLog } from './pages/inventory/InventoryMovementsLog';
import { YarnManagement } from './pages/inventory/YarnManagement';
import { InventorySettings } from './pages/inventory/InventorySettings';
import { CutDispatchesList, CutDispatchDetailPage } from './pages/inventory/CutDispatches';
import { PrintCenter } from './pages/inventory/PrintCenter';
import { CartelaHub } from './pages/cartela/CartelaHub';
import { PlatformOverview } from './pages/PlatformOverview';
import { BranchManagement } from './pages/BranchManagement';
import { PurchaseReceiving } from './pages/purchases/PurchaseReceiving';
import { OperatingWarehouses } from './pages/purchases/OperatingWarehouses';
import { PurchaseReceiveLine } from './pages/purchases/PurchaseReceiveLine';
import { PurchaseInvoiceCreate } from './pages/purchases/PurchaseInvoiceCreate';
import { PartyBalancesPage } from './pages/PartyBalances';
import { RollCut } from './pages/inventory/RollCut';
import StockCut from './pages/inventory/StockCut';
import InspectionHub from './pages/inventory/InspectionHub';
import { BulkPricing } from './pages/inventory/BulkPricing';
import { Warehouses } from './pages/inventory/Warehouses';
import { WarehouseZones } from './pages/inventory/WarehouseZones';
import { StocktakeList, StocktakeDetailPage } from './pages/inventory/Stocktake';
import { Transfers } from './pages/inventory/Transfers';
import { StockReservations } from './pages/inventory/StockReservations';
import { ReservationForm } from './pages/inventory/ReservationForm';
import { Depreciation } from './pages/inventory/Depreciation';
import { Categories } from './pages/inventory/Categories';
import { FabricMasterData } from './pages/inventory/FabricMasterData';
import { CreateRoll } from './pages/inventory/CreateRoll';
import { RollDetails } from './pages/inventory/RollDetails';
import { RollUnitChange } from './pages/inventory/RollUnitChange';
import { ImportExcel } from './pages/purchases/ImportExcel';
import { ImportBatches } from './pages/purchases/ImportBatches';
import { ExternalJobs } from './pages/purchases/ExternalJobs';
import { ExternalJobReceipt } from './pages/purchases/ExternalJobReceipt';
import { ExternalJobProcessingNew } from './pages/purchases/ExternalJobProcessingNew';
import { IntakeOperationsList } from './pages/purchases/IntakeOperationsList';
import { IntakeOperationNew } from './pages/purchases/IntakeOperationNew';
import { IntakeOperationReview } from './pages/purchases/IntakeOperationReview';
import { ExternalJobMatching } from './pages/purchases/ExternalJobMatching';
import { Sales } from './pages/Sales';
import { Purchases } from './pages/Purchases';
import { ReturnInvoices } from './pages/ReturnInvoices';
import { ReturnForm } from './pages/invoices/ReturnForm';
import { InvoiceStatement } from './pages/invoices/InvoiceStatement';
import { InvoiceForm } from './pages/invoices/InvoiceForm';
import { Treasury } from './pages/Treasury';
import { Safes } from './pages/treasury/Safes';
import { ChecksVault } from './pages/treasury/ChecksVault';
import { TreasuryLog } from './pages/treasury/TreasuryLog';
import { TreasurySettings } from './pages/treasury/TreasurySettings';
import { ProfitDetails } from './pages/treasury/ProfitDetails';
import { PaymentBonds } from './pages/PaymentBonds';
import { CollectionBonds } from './pages/CollectionBonds';
import { BondRecords } from './pages/BondRecords';
import { BondDetails } from './pages/BondDetails';
import { Salaries } from './pages/Salaries';
import { Employees } from './pages/hr/Employees';
import { Attendance } from './pages/hr/Attendance';
import { MonthlyAttendanceReview } from './pages/hr/MonthlyAttendanceReview';
import { HrHome } from './pages/hr/HrHome';
import { InventoryHub } from './pages/inventory/InventoryHub';
import { ApprovalSettings } from './pages/ApprovalSettings';
import { AccountingPeriodLock } from './pages/AccountingPeriodLock';
import { Permissions } from './pages/Permissions';
import { HrAnnualReports } from './pages/hr/HrAnnualReports';
import { PayrollSalaryLog } from './pages/PayrollSalaryLog';
import { ReportsCenter } from './pages/reports/ReportsCenter';
import { Customers } from './pages/Customers';
import { Suppliers } from './pages/Suppliers';
import { CustomersLog } from './pages/customers/CustomersLog';
import { SuppliersLog } from './pages/suppliers/SuppliersLog';
import { CustomerStatement } from './pages/customers/CustomerStatement';
import { SupplierStatement } from './pages/suppliers/SupplierStatement';
import { SupplierExternalFile } from './pages/suppliers/SupplierExternalFile';
import { ExternalBilling } from './pages/purchases/ExternalBilling';
import { LegacyExternalReceipt } from './pages/purchases/LegacyExternalReceipt';
import { ExternalYarnJobs } from './pages/purchases/ExternalYarnJobs';
import { ExternalSellBuy } from './pages/purchases/ExternalSellBuy';
import { ExternalCompensations } from './pages/purchases/ExternalCompensations';
import { ExternalServicesSettings } from './pages/purchases/ExternalServicesSettings';
import { Expenses } from './pages/Expenses';
import { ChartOfAccounts } from './pages/ChartOfAccounts';
import { Custody } from './pages/Custody';
import { AccountingReports } from './pages/AccountingReports';
import { BalanceSheet } from './pages/BalanceSheet';
import { Journal } from './pages/Journal';
import { Manufacturing } from './pages/Manufacturing';
import { Partners } from './pages/Partners';
import { SystemSettings } from './pages/SystemSettings';
import { DesktopSettings } from './pages/settings/DesktopSettings';
import { CustomerOrdersPage } from './pages/orders/CustomerOrdersPage';
import { SamplesPage } from './pages/samples/SamplesPage';
import { SampleWorkspacesPage } from './pages/samples/workspaces/SampleWorkspacesPage';
import { DirectMfgPage } from './pages/samples/workspaces/DirectMfgPage';
import { ThemeApplier } from './theme/ThemeApplier';
import { Login } from './pages/Login';
import { RequireAuth } from './components/RequireAuth';
import { RequireActivation } from './components/RequireActivation';
import { StartupConnectionBanner } from './components/electron/StartupConnectionBanner';

export default function App() {
  return (
    <ThemeApplier>
      <StartupConnectionBanner />
      <RouterComponent>
        <BrowserBackNavigation />
        <EscapeBackNavigation />
        <NavigationManager />
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/share/order/:token" element={<PublicOrderStatus />} />
          <Route
            path="/"
            element={
              <RequireAuth>
                <RequireActivation>
                  <DashboardLayout />
                </RequireActivation>
              </RequireAuth>
            }
          >
            <Route index element={<Dashboard />} />

            {/* Inventory routes */}
            <Route path="inventory" element={<Inventory />} />
            <Route path="inventory/create" element={<CreateItem />} />
            <Route path="inventory/edit/:id" element={<CreateItem />} />
            <Route path="inventory/intake-dispatch-slips" element={<IntakeDispatchSlips />} />
            <Route path="inventory/import-audit" element={<ImportAudit />} />
            <Route path="inventory/taxonomy" element={<TaxonomyManager />} />
            <Route path="inventory/roll-unit" element={<RollUnitChange />} />
            <Route path="inventory/movements-log" element={<InventoryMovementsLog />} />
            <Route path="inventory/yarn" element={<YarnManagement />} />
            <Route path="inventory/settings" element={<InventorySettings />} />
            <Route path="inventory/labels" element={<PrintCenter initialTab="labels" />} />
            <Route path="inventory/roll-cut" element={<RollCut />} />
            <Route path="inventory/stock-cut" element={<StockCut />} />
            <Route path="inventory/inspection" element={<InspectionHub />} />
            <Route path="inventory/cut-dispatches" element={<CutDispatchesList />} />
            <Route path="inventory/cut-dispatches/:id" element={<CutDispatchDetailPage />} />
            <Route path="inventory/custom-label" element={<PrintCenter initialTab="custom" />} />
            <Route path="cartela" element={<CartelaHub initialTab="library" />} />
            <Route path="cartela/library" element={<CartelaHub initialTab="library" />} />
            <Route path="cartela/delivery" element={<CartelaHub initialTab="custody" initialCustodyMode="deliver" />} />
            <Route path="cartela/custody" element={<CartelaHub initialTab="custody" initialCustodyMode="registry" />} />
            <Route path="cartela/stock" element={<CartelaHub initialTab="stock" />} />
            <Route path="cartela/colors" element={<CartelaHub initialTab="colors" />} />
            <Route path="platform" element={<PlatformOverview />} />
            <Route path="management" element={<BranchManagement />} />
            <Route path="inventory/cartela" element={<Navigate to="/cartela" replace />} />
            <Route path="inventory/bulk-pricing" element={<BulkPricing />} />
            <Route path="inventory/warehouses" element={<Warehouses />} />
            <Route path="inventory/zones" element={<WarehouseZones />} />
            <Route path="inventory/stocktake" element={<StocktakeList />} />
            <Route path="inventory/stocktake/:id" element={<StocktakeDetailPage />} />
            <Route path="inventory/yarn-classes" element={<Navigate to="/inventory/yarn#yarn-classes" replace />} />
            <Route path="inventory/transfers" element={<Transfers />} />
            <Route path="inventory/reservations" element={<StockReservations />} />
            <Route path="inventory/reservations/new" element={<ReservationForm />} />
            <Route path="inventory/reservations/:id/edit" element={<ReservationForm />} />
            <Route path="inventory/depreciation" element={<Depreciation />} />
            <Route path="inventory/categories" element={<Categories />} />
            {/* "تعريفات الأقمشة" — hidden from main navigation but reachable by direct URL */}
            <Route path="inventory/fabric-master-data" element={<FabricMasterData />} />
            <Route path="inventory/rolls/new" element={<CreateRoll />} />
            <Route path="inventory/rolls/:id" element={<RollDetails />} />
            <Route path="inventory/rolls/:id/edit" element={<RollDetails />} />
            <Route path="inventory/rolls/:id/move" element={<RollDetails />} />

            {/* Purchase import routes */}
            <Route path="purchases/import-excel" element={<ImportExcel />} />
            <Route path="purchases/import-batches" element={<ImportBatches />} />
            <Route path="purchases/receiving" element={<PurchaseReceiving />} />
            <Route path="purchases/receiving/receive" element={<PurchaseReceiveLine />} />
            <Route path="purchases/operating-warehouses" element={<OperatingWarehouses />} />
            <Route path="purchases/new-invoice" element={<PurchaseInvoiceCreate />} />
            <Route path="purchases/external-jobs" element={<ExternalJobs />} />
            <Route path="purchases/external-billing" element={<ExternalBilling />} />
            <Route path="purchases/external-legacy-receipt" element={<LegacyExternalReceipt />} />
            <Route path="purchases/external-yarn-jobs" element={<ExternalYarnJobs />} />
            <Route path="purchases/external-sell-buy" element={<ExternalSellBuy />} />
            <Route path="purchases/external-compensations" element={<ExternalCompensations />} />
            <Route path="purchases/external-services" element={<ExternalServicesSettings />} />
            <Route path="purchases/external-jobs/processing/new" element={<ExternalJobProcessingNew />} />
            <Route path="purchases/intake-operations" element={<IntakeOperationsList />} />
            <Route path="purchases/intake-operations/new" element={<IntakeOperationNew />} />
            <Route path="purchases/intake-operations/:id" element={<IntakeOperationReview />} />
            <Route path="purchases/external-job-matching" element={<ExternalJobMatching />} />
            <Route path="purchases/external-jobs/:id" element={<ExternalJobReceipt />} />

            {/* Label printing routes */}
            <Route path="inventory/print-jobs" element={<PrintCenter initialTab="history" initialHistoryView="jobs" />} />
            <Route path="inventory/print-log" element={<PrintCenter initialTab="history" initialHistoryView="log" />} />

            <Route path="invoices/sales" element={<Sales />} />
            <Route path="invoices/sales/new" element={<InvoiceForm />} />
            <Route path="invoices/sales/:id/edit" element={<InvoiceForm />} />
            <Route path="invoices/purchases" element={<Purchases />} />
            <Route path="invoices/purchases/new" element={<InvoiceForm />} />
            <Route path="invoices/purchases/:id/edit" element={<InvoiceForm />} />
            <Route path="invoices/exchange" element={<Navigate to="/invoices/sales" replace />} />
            <Route path="invoices/returns" element={<ReturnInvoices />} />
            <Route path="invoices/returns/new" element={<ReturnForm />} />
            <Route path="invoices/returns/:id/edit" element={<ReturnForm />} />
            <Route path="invoices/statement" element={<InvoiceStatement />} />
            <Route path="invoices/statement/:id" element={<InvoiceStatement />} />

            <Route path="orders" element={<CustomerOrdersPage />} />
            <Route path="samples" element={<SamplesPage />} />
            <Route path="samples/work" element={<SampleWorkspacesPage />} />
            <Route path="samples/work/direct" element={<DirectMfgPage />} />
            <Route path="samples/work/:ws" element={<SampleWorkspacesPage />} />

            <Route path="treasury" element={<Safes />} />
            <Route path="treasury/safes" element={<Safes />} />
            <Route path="treasury/checks-vault" element={<ChecksVault />} />
            <Route path="treasury/log" element={<TreasuryLog />} />
            <Route path="treasury/profit-details" element={<ProfitDetails />} />
            <Route path="treasury/settings" element={<TreasurySettings />} />

            <Route path="bonds/payment" element={<PaymentBonds />} />
            <Route path="bonds/collection" element={<CollectionBonds />} />
            <Route path="bonds/records" element={<BondRecords />} />
            <Route path="bonds/records/:id" element={<BondDetails />} />

            <Route path="salaries" element={<Salaries />} />
            <Route path="hr" element={<HrHome />} />
            <Route path="inventory-hub" element={<InventoryHub />} />
            <Route path="permissions" element={<Permissions />} />
            <Route path="approvals-center" element={<ApprovalSettings />} />
            <Route path="accounting-period-lock" element={<AccountingPeriodLock />} />
            <Route path="hr/annual-reports" element={<HrAnnualReports />} />
            <Route path="hr/employees" element={<Employees />} />
            <Route path="hr/attendance" element={<Attendance />} />
            <Route path="hr/monthly-review" element={<MonthlyAttendanceReview />} />
            <Route path="salaries/log" element={<PayrollSalaryLog />} />
            <Route path="reports" element={<ReportsCenter />} />

            <Route path="customers" element={<Customers />} />
            <Route path="customers/log" element={<CustomersLog />} />
            <Route path="customers/statement" element={<CustomerStatement />} />
            <Route path="customers/balances" element={<PartyBalancesPage kind="customers" />} />
            <Route path="suppliers" element={<Suppliers />} />
            <Route path="suppliers/log" element={<SuppliersLog />} />
            <Route path="suppliers/statement" element={<SupplierStatement />} />
            <Route path="suppliers/:id/external" element={<SupplierExternalFile />} />
            <Route path="suppliers/balances" element={<PartyBalancesPage kind="suppliers" />} />

            <Route path="expenses" element={<Expenses />} />

            <Route path="chart-of-accounts" element={<ChartOfAccounts />} />
            <Route path="custody" element={<Custody />} />
            <Route path="accounting-reports" element={<AccountingReports />} />
            <Route path="balance-sheet" element={<BalanceSheet />} />
            <Route path="journal" element={<Journal />} />
            <Route path="manufacturing" element={<Manufacturing />} />
            <Route path="partners" element={<Partners />} />
            <Route path="settings" element={<SystemSettings />} />
            <Route path="settings/desktop" element={<DesktopSettings />} />
          </Route>
        </Routes>
      </RouterComponent>
    </ThemeApplier>
  );
}
