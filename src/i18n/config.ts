import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import arCommon from '../locales/ar/common.json';
import arDashboard from '../locales/ar/dashboard.json';
import arLogin from '../locales/ar/login.json';
import arNav from '../locales/ar/nav.json';
import arInvoices from '../locales/ar/invoices.json';
import arTerminology from '../locales/ar/terminology.json';
import arInventory from '../locales/ar/inventory.json';
import arSettings from '../locales/ar/settings.json';
import arCustomers from '../locales/ar/customers.json';
import arCreateItem from '../locales/ar/createItem.json';
import arReturns from '../locales/ar/returns.json';
import arReservationForm from '../locales/ar/reservationForm.json';
import arRollEntry from '../locales/ar/rollEntry.json';
import arSalesList from '../locales/ar/salesList.json';
import arWorkspace from '../locales/ar/workspace.json';
import arAppearance from '../locales/ar/appearance.json';
import arCustomerStatement from '../locales/ar/customerStatement.json';
import arSupplierStatement from '../locales/ar/supplierStatement.json';
import arStatements from '../locales/ar/statements.json';
import arPurchaseImport from '../locales/ar/purchaseImport.json';
import arStockImport from '../locales/ar/stockImport.json';
import arStickerPrinting from '../locales/ar/stickerPrinting.json';
import arExternalJobs from '../locales/ar/externalJobs.json';
import arSuppliers from '../locales/ar/suppliers.json';
import arPartiesLog from '../locales/ar/partiesLog.json';
import arCustomerStatementImportModal from '../locales/ar/customerStatementImportModal.json';
import arCustomerLegacyStatement from '../locales/ar/customerLegacyStatement.json';
import arFabricMasterData from '../locales/ar/fabricMasterData.json';
import arRollDetails from '../locales/ar/rollDetails.json';
import arTransfers from '../locales/ar/transfers.json';
import arStocktake from '../locales/ar/stocktake.json';
import arInventorySettings from '../locales/ar/inventorySettings.json';
import arWarehouses from '../locales/ar/warehouses.json';
import arPrintJobs from '../locales/ar/printJobs.json';
import arYarnManagement from '../locales/ar/yarnManagement.json';
import arCategories from '../locales/ar/categories.json';
import arCreateRoll from '../locales/ar/createRoll.json';
import arCustomStickerPrinting from '../locales/ar/customStickerPrinting.json';
import arDepreciation from '../locales/ar/depreciation.json';
import arBulkPricing from '../locales/ar/bulkPricing.json';
import arCartelaLabels from '../locales/ar/cartelaLabels.json';
import arRollCut from '../locales/ar/rollCut.json';
import arStockCut from '../locales/ar/stockCut.json';
import arRollsReport from '../locales/ar/rollsReport.json';
import arInspection from '../locales/ar/inspection.json';
import arMaterialInquiry from '../locales/ar/materialInquiry.json';
import arPartyBalances from '../locales/ar/partyBalances.json';
import arIntakeOperations from '../locales/ar/intakeOperations.json';
import arInventoryMovementsLog from '../locales/ar/inventoryMovementsLog.json';
import arExternalJobMatching from '../locales/ar/externalJobMatching.json';
import arExchangeInvoices from '../locales/ar/exchangeInvoices.json';
import arInvoiceStatement from '../locales/ar/invoiceStatement.json';
import arCustomerOrdersPage from '../locales/ar/customerOrdersPage.json';
import arOrderFormModal from '../locales/ar/orderFormModal.json';
import arOrderWorkflow from '../locales/ar/orderWorkflow.json';
import arTreasuryMain from '../locales/ar/treasuryMain.json';
import arTreasurySettings from '../locales/ar/treasurySettings.json';
import arPaymentBonds from '../locales/ar/paymentBonds.json';
import arCollectionBonds from '../locales/ar/collectionBonds.json';
import arVoucherForm from '../locales/ar/voucherForm.json';
import arSafes from '../locales/ar/safes.json';
import arChecksVault from '../locales/ar/checksVault.json';
import arTreasuryLog from '../locales/ar/treasuryLog.json';
import arBondRecords from '../locales/ar/bondRecords.json';
import arBondDetails from '../locales/ar/bondDetails.json';
import arExpenses from '../locales/ar/expenses.json';
import arProfitDetails from '../locales/ar/profitDetails.json';
import arPayrollSalaryLog from '../locales/ar/payrollSalaryLog.json';
import arSalaries from '../locales/ar/salaries.json';
import arHrEmployees from '../locales/ar/hrEmployees.json';
import arHrAttendance from '../locales/ar/hrAttendance.json';
import arHrHub from '../locales/ar/hrHub.json';
import arCartelaCustody from '../locales/ar/cartelaCustody.json';
import arWarehouseZones from '../locales/ar/warehouseZones.json';
import arReportsMain from '../locales/ar/reportsMain.json';
import arReportsCenter from '../locales/ar/reportsCenter.json';
import arJournal from '../locales/ar/journal.json';
import arAccounting from '../locales/ar/accounting.json';
import arPartners from '../locales/ar/partners.json';
import arManufacturing from '../locales/ar/manufacturing.json';
import arImportBatches from '../locales/ar/importBatches.json';
import arDocumentFileNames from '../locales/ar/documentFileNames.json';
import arLabelCard from '../locales/ar/labelCard.json';
import trCommon from '../locales/tr/common.json';
import trDashboard from '../locales/tr/dashboard.json';
import trLogin from '../locales/tr/login.json';
import trNav from '../locales/tr/nav.json';
import trInvoices from '../locales/tr/invoices.json';
import trTerminology from '../locales/tr/terminology.json';
import trInventory from '../locales/tr/inventory.json';
import trSettings from '../locales/tr/settings.json';
import trCustomers from '../locales/tr/customers.json';
import trCreateItem from '../locales/tr/createItem.json';
import trReturns from '../locales/tr/returns.json';
import trReservationForm from '../locales/tr/reservationForm.json';
import trRollEntry from '../locales/tr/rollEntry.json';
import trSalesList from '../locales/tr/salesList.json';
import trWorkspace from '../locales/tr/workspace.json';
import trAppearance from '../locales/tr/appearance.json';
import trCustomerStatement from '../locales/tr/customerStatement.json';
import trSupplierStatement from '../locales/tr/supplierStatement.json';
import trStatements from '../locales/tr/statements.json';
import trPurchaseImport from '../locales/tr/purchaseImport.json';
import trStockImport from '../locales/tr/stockImport.json';
import trStickerPrinting from '../locales/tr/stickerPrinting.json';
import trExternalJobs from '../locales/tr/externalJobs.json';
import trSuppliers from '../locales/tr/suppliers.json';
import trPartiesLog from '../locales/tr/partiesLog.json';
import trCustomerStatementImportModal from '../locales/tr/customerStatementImportModal.json';
import trCustomerLegacyStatement from '../locales/tr/customerLegacyStatement.json';
import trFabricMasterData from '../locales/tr/fabricMasterData.json';
import trRollDetails from '../locales/tr/rollDetails.json';
import trTransfers from '../locales/tr/transfers.json';
import trStocktake from '../locales/tr/stocktake.json';
import trInventorySettings from '../locales/tr/inventorySettings.json';
import trWarehouses from '../locales/tr/warehouses.json';
import trPrintJobs from '../locales/tr/printJobs.json';
import trYarnManagement from '../locales/tr/yarnManagement.json';
import trCategories from '../locales/tr/categories.json';
import trCreateRoll from '../locales/tr/createRoll.json';
import trCustomStickerPrinting from '../locales/tr/customStickerPrinting.json';
import trDepreciation from '../locales/tr/depreciation.json';
import trBulkPricing from '../locales/tr/bulkPricing.json';
import trCartelaLabels from '../locales/tr/cartelaLabels.json';
import trRollCut from '../locales/tr/rollCut.json';
import trStockCut from '../locales/tr/stockCut.json';
import trRollsReport from '../locales/tr/rollsReport.json';
import trInspection from '../locales/tr/inspection.json';
import trMaterialInquiry from '../locales/tr/materialInquiry.json';
import trPartyBalances from '../locales/tr/partyBalances.json';
import trIntakeOperations from '../locales/tr/intakeOperations.json';
import trInventoryMovementsLog from '../locales/tr/inventoryMovementsLog.json';
import trExternalJobMatching from '../locales/tr/externalJobMatching.json';
import trExchangeInvoices from '../locales/tr/exchangeInvoices.json';
import trInvoiceStatement from '../locales/tr/invoiceStatement.json';
import trCustomerOrdersPage from '../locales/tr/customerOrdersPage.json';
import trOrderFormModal from '../locales/tr/orderFormModal.json';
import trOrderWorkflow from '../locales/tr/orderWorkflow.json';
import trTreasuryMain from '../locales/tr/treasuryMain.json';
import trTreasurySettings from '../locales/tr/treasurySettings.json';
import trPaymentBonds from '../locales/tr/paymentBonds.json';
import trCollectionBonds from '../locales/tr/collectionBonds.json';
import trVoucherForm from '../locales/tr/voucherForm.json';
import trSafes from '../locales/tr/safes.json';
import trChecksVault from '../locales/tr/checksVault.json';
import trTreasuryLog from '../locales/tr/treasuryLog.json';
import trBondRecords from '../locales/tr/bondRecords.json';
import trBondDetails from '../locales/tr/bondDetails.json';
import trExpenses from '../locales/tr/expenses.json';
import trProfitDetails from '../locales/tr/profitDetails.json';
import trPayrollSalaryLog from '../locales/tr/payrollSalaryLog.json';
import trSalaries from '../locales/tr/salaries.json';
import trHrEmployees from '../locales/tr/hrEmployees.json';
import trHrAttendance from '../locales/tr/hrAttendance.json';
import trHrHub from '../locales/tr/hrHub.json';
import trCartelaCustody from '../locales/tr/cartelaCustody.json';
import trWarehouseZones from '../locales/tr/warehouseZones.json';
import trReportsMain from '../locales/tr/reportsMain.json';
import trReportsCenter from '../locales/tr/reportsCenter.json';
import trJournal from '../locales/tr/journal.json';
import trAccounting from '../locales/tr/accounting.json';
import trPartners from '../locales/tr/partners.json';
import trManufacturing from '../locales/tr/manufacturing.json';
import trImportBatches from '../locales/tr/importBatches.json';
import trDocumentFileNames from '../locales/tr/documentFileNames.json';
import trLabelCard from '../locales/tr/labelCard.json';
import { applyDocumentLanguage, DEFAULT_LANGUAGE, readStoredLanguage } from './constants';

const initialLanguage = readStoredLanguage();
applyDocumentLanguage(initialLanguage);

void i18n.use(initReactI18next).init({
  resources: {
    ar: {
      common: arCommon,
      dashboard: arDashboard,
      login: arLogin,
      nav: arNav,
      invoices: arInvoices,
      terminology: arTerminology,
      inventory: arInventory,
      settings: arSettings,
      customers: arCustomers,
      createItem: arCreateItem,
      returns: arReturns,
      reservationForm: arReservationForm,
      rollEntry: arRollEntry,
      salesList: arSalesList,
      workspace: arWorkspace,
      appearance: arAppearance,
      customerStatement: arCustomerStatement,
      supplierStatement: arSupplierStatement,
      statements: arStatements,
      purchaseImport: arPurchaseImport,
      stockImport: arStockImport,
      stickerPrinting: arStickerPrinting,
      externalJobs: arExternalJobs,
      suppliers: arSuppliers,
      partiesLog: arPartiesLog,
      customerStatementImportModal: arCustomerStatementImportModal,
      customerLegacyStatement: arCustomerLegacyStatement,
      fabricMasterData: arFabricMasterData,
      rollDetails: arRollDetails,
      transfers: arTransfers,
      stocktake: arStocktake,
      inventorySettings: arInventorySettings,
      warehouses: arWarehouses,
      printJobs: arPrintJobs,
      yarnManagement: arYarnManagement,
      categories: arCategories,
      createRoll: arCreateRoll,
      customStickerPrinting: arCustomStickerPrinting,
      depreciation: arDepreciation,
      bulkPricing: arBulkPricing,
      cartelaLabels: arCartelaLabels,
      rollCut: arRollCut,
      stockCut: arStockCut,
      rollsReport: arRollsReport,
      inspection: arInspection,
      materialInquiry: arMaterialInquiry,
      partyBalances: arPartyBalances,
      intakeOperations: arIntakeOperations,
      inventoryMovementsLog: arInventoryMovementsLog,
      externalJobMatching: arExternalJobMatching,
      exchangeInvoices: arExchangeInvoices,
      invoiceStatement: arInvoiceStatement,
      customerOrdersPage: arCustomerOrdersPage,
      orderFormModal: arOrderFormModal,
      orderWorkflow: arOrderWorkflow,
      treasuryMain: arTreasuryMain,
      treasurySettings: arTreasurySettings,
      paymentBonds: arPaymentBonds,
      collectionBonds: arCollectionBonds,
      voucherForm: arVoucherForm,
      safes: arSafes,
      checksVault: arChecksVault,
      treasuryLog: arTreasuryLog,
      bondRecords: arBondRecords,
      bondDetails: arBondDetails,
      expenses: arExpenses,
      profitDetails: arProfitDetails,
      payrollSalaryLog: arPayrollSalaryLog,
      salaries: arSalaries,
      hrEmployees: arHrEmployees,
      hrAttendance: arHrAttendance,
      hrHub: arHrHub,
      cartelaCustody: arCartelaCustody,
      warehouseZones: arWarehouseZones,
      reportsMain: arReportsMain,
      reportsCenter: arReportsCenter,
      journal: arJournal,
      accounting: arAccounting,
      partners: arPartners,
      manufacturing: arManufacturing,
      importBatches: arImportBatches,
      documentFileNames: arDocumentFileNames,
      labelCard: arLabelCard,
    },
    tr: {
      common: trCommon,
      dashboard: trDashboard,
      login: trLogin,
      nav: trNav,
      invoices: trInvoices,
      terminology: trTerminology,
      inventory: trInventory,
      settings: trSettings,
      customers: trCustomers,
      createItem: trCreateItem,
      returns: trReturns,
      reservationForm: trReservationForm,
      rollEntry: trRollEntry,
      salesList: trSalesList,
      workspace: trWorkspace,
      appearance: trAppearance,
      customerStatement: trCustomerStatement,
      supplierStatement: trSupplierStatement,
      statements: trStatements,
      purchaseImport: trPurchaseImport,
      stockImport: trStockImport,
      stickerPrinting: trStickerPrinting,
      externalJobs: trExternalJobs,
      suppliers: trSuppliers,
      partiesLog: trPartiesLog,
      customerStatementImportModal: trCustomerStatementImportModal,
      customerLegacyStatement: trCustomerLegacyStatement,
      fabricMasterData: trFabricMasterData,
      rollDetails: trRollDetails,
      transfers: trTransfers,
      stocktake: trStocktake,
      inventorySettings: trInventorySettings,
      warehouses: trWarehouses,
      printJobs: trPrintJobs,
      yarnManagement: trYarnManagement,
      categories: trCategories,
      createRoll: trCreateRoll,
      customStickerPrinting: trCustomStickerPrinting,
      depreciation: trDepreciation,
      bulkPricing: trBulkPricing,
      cartelaLabels: trCartelaLabels,
      rollCut: trRollCut,
      stockCut: trStockCut,
      rollsReport: trRollsReport,
      inspection: trInspection,
      materialInquiry: trMaterialInquiry,
      partyBalances: trPartyBalances,
      intakeOperations: trIntakeOperations,
      inventoryMovementsLog: trInventoryMovementsLog,
      externalJobMatching: trExternalJobMatching,
      exchangeInvoices: trExchangeInvoices,
      invoiceStatement: trInvoiceStatement,
      customerOrdersPage: trCustomerOrdersPage,
      orderFormModal: trOrderFormModal,
      orderWorkflow: trOrderWorkflow,
      treasuryMain: trTreasuryMain,
      treasurySettings: trTreasurySettings,
      paymentBonds: trPaymentBonds,
      collectionBonds: trCollectionBonds,
      voucherForm: trVoucherForm,
      safes: trSafes,
      checksVault: trChecksVault,
      treasuryLog: trTreasuryLog,
      bondRecords: trBondRecords,
      bondDetails: trBondDetails,
      expenses: trExpenses,
      profitDetails: trProfitDetails,
      payrollSalaryLog: trPayrollSalaryLog,
      salaries: trSalaries,
      hrEmployees: trHrEmployees,
      hrAttendance: trHrAttendance,
      hrHub: trHrHub,
      cartelaCustody: trCartelaCustody,
      warehouseZones: trWarehouseZones,
      reportsMain: trReportsMain,
      reportsCenter: trReportsCenter,
      journal: trJournal,
      accounting: trAccounting,
      partners: trPartners,
      manufacturing: trManufacturing,
      importBatches: trImportBatches,
      documentFileNames: trDocumentFileNames,
      labelCard: trLabelCard,
    },
  },
  lng: initialLanguage,
  fallbackLng: DEFAULT_LANGUAGE,
  defaultNS: 'common',
  ns: ['common', 'dashboard', 'login', 'nav', 'invoices', 'terminology', 'inventory', 'settings', 'customers', 'createItem', 'returns', 'reservationForm', 'rollEntry', 'salesList', 'workspace', 'appearance', 'customerStatement', 'supplierStatement', 'statements', 'purchaseImport', 'stockImport', 'stickerPrinting', 'externalJobs', 'suppliers', 'partiesLog', 'customerStatementImportModal', 'customerLegacyStatement', 'fabricMasterData', 'rollDetails', 'transfers', 'stocktake', 'inventorySettings', 'warehouses', 'printJobs', 'yarnManagement', 'categories', 'createRoll', 'customStickerPrinting', 'depreciation', 'bulkPricing', 'cartelaLabels', 'exchangeInvoices', 'invoiceStatement', 'customerOrdersPage', 'orderFormModal', 'treasuryMain', 'treasurySettings', 'paymentBonds', 'collectionBonds', 'voucherForm', 'safes', 'checksVault', 'treasuryLog', 'bondRecords', 'bondDetails', 'expenses', 'profitDetails', 'payrollSalaryLog', 'salaries', 'hrEmployees', 'hrAttendance', 'hrHub', 'cartelaCustody', 'warehouseZones', 'reportsMain', 'reportsCenter', 'journal', 'accounting', 'partners', 'manufacturing', 'importBatches', 'documentFileNames', 'labelCard', 'materialInquiry', 'intakeOperations', 'partyBalances', 'inventoryMovementsLog', 'externalJobMatching', 'rollCut', 'stockCut', 'inspection', 'rollsReport'],
  interpolation: {
    escapeValue: false,
  },
});

export default i18n;
