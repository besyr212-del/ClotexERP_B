import {
  ArrowDownToLine, ArrowUpFromLine, BookOpen, Briefcase, ClipboardList, CreditCard, Factory, FileText, Layers, Package, PieChart,
  PlusCircle, ScrollText, Settings, ShoppingCart, Star, Tags, TrendingUp, Users, Wallet, Scale, Network, Handshake,
} from 'lucide-react';
import type React from 'react';
import { canAccessRoute } from './permissionNav';
import type { AuthUser } from './api/authApi';

export type QuickIcon = React.ComponentType<{ className?: string; strokeWidth?: number }>;
export const QUICK_ICONS: Record<string, QuickIcon> = {
  star: Star, plus: PlusCircle, package: Package, layers: Layers, cart: ShoppingCart, file: FileText, down: ArrowDownToLine, up: ArrowUpFromLine,
  users: Users, trending: TrendingUp, wallet: Wallet, scroll: ScrollText, clipboard: ClipboardList, settings: Settings, book: BookOpen, factory: Factory,
  card: CreditCard, chart: PieChart, tags: Tags, scale: Scale, network: Network, handshake: Handshake, briefcase: Briefcase,
};
export const iconOf = (key?: string | null): QuickIcon => (key && QUICK_ICONS[key]) || Star;

/** اختصار محفوظ للمستخدم. labelKey بصيغة «ns:key» (يتبع لغة الواجهة)، أو label نصي حرّ للاختصارات المخصّصة. */
export type QuickItem = { id?: string; labelKey?: string | null; label?: string | null; path: string; icon?: string | null; group?: string | null; pinned: boolean };

/** titleKey: عنوان التبويب بغير العربية حين يكون `label` عربياً فقط. */
export type CatalogEntry = { labelKey?: string; label?: string; titleKey?: string; path: string; icon: string; section: string };

/** المسار بلا الاستعلام (للفحص بحسب صلاحيات الصفحة). */
export const pathOnly = (p: string): string => p.split('?')[0].split('#')[0] || '/';

/** مسارات شاشات مُلغاة: أي تثبيت قديم لها في الشريط يُتجاهل بصمت بلا خطأ. */
export const RETIRED_QUICK_ACCESS_PATHS = new Set<string>(['/invoices/exchange']);

export const isRetiredQuickAccessPath = (p: string): boolean => RETIRED_QUICK_ACCESS_PATHS.has(pathOnly(p));

export const filterActiveQuickItems = (items: readonly QuickItem[]): QuickItem[] =>
  items.filter((item) => Boolean(item && typeof item.path === 'string') && !isRetiredQuickAccessPath(item.path));

/** الاختصارات الافتراضية (تُعرض لمن لم يخصّص بعد، ونفسها قائمة التخصيص القديم). المعرّفات القديمة محفوظة للترحيل من التخزين المحلي. */
export const LEGACY_DEFAULTS: Array<{ id: string; labelKey: string; path: string; icon: string }> = [
  { id: 'create_item', labelKey: 'dashboard:quickLinks.createItem', path: '/purchases/intake-operations/new', icon: 'plus' },
  { id: 'inventory', labelKey: 'dashboard:quickLinks.rolls', path: '/inventory', icon: 'package' },
  { id: 'warehouses', labelKey: 'dashboard:quickLinks.warehouses', path: '/inventory/warehouses', icon: 'layers' },
  { id: 'sales', labelKey: 'dashboard:quickLinks.salesInvoice', path: '/invoices/sales', icon: 'cart' },
  { id: 'purchases', labelKey: 'dashboard:quickLinks.purchaseInvoice', path: '/invoices/purchases', icon: 'file' },
  { id: 'bonds_in', labelKey: 'dashboard:quickLinks.receiptVoucher', path: '/bonds/collection', icon: 'down' },
  { id: 'bonds_out', labelKey: 'dashboard:quickLinks.paymentVoucher', path: '/bonds/payment', icon: 'up' },
  { id: 'customers', labelKey: 'dashboard:quickLinks.customers', path: '/customers', icon: 'users' },
  { id: 'suppliers', labelKey: 'dashboard:quickLinks.suppliers', path: '/suppliers', icon: 'trending' },
  { id: 'safes', labelKey: 'dashboard:quickLinks.safes', path: '/treasury/safes', icon: 'wallet' },
  { id: 'cartela', labelKey: 'dashboard:quickLinks.cartela', path: '/cartela', icon: 'scroll' },
  { id: 'orders', labelKey: 'dashboard:quickLinks.orders', path: '/orders', icon: 'clipboard' },
];
export const DEFAULT_LEGACY_IDS = ['create_item', 'inventory', 'warehouses', 'sales', 'purchases', 'bonds_in', 'bonds_out', 'cartela', 'orders'];
export const toItem = (d: { labelKey: string; path: string; icon: string }): QuickItem => ({ labelKey: d.labelKey, path: d.path, icon: d.icon, pinned: false });
const legacyDefaultItems = (): QuickItem[] => DEFAULT_LEGACY_IDS.map((id) => toItem(LEGACY_DEFAULTS.find((d) => d.id === id)!));

/** اختصارات مقترحة حسب طبيعة عمل المستخدم (تُستعمل لتكملة الافتراضي بما يملكه فعلاً، لمن لم يخصّص بعد). */
const ROLE_PROFILES: string[][] = [
  // الموارد البشرية
  ['/hr/employees', '/hr/attendance', '/hr/monthly-review', '/salaries', '/salaries/log', '/hr/annual-reports'],
  // المخازن
  ['/inventory', '/purchases/intake-operations/new', '/inventory/warehouses', '/inventory/transfers', '/inventory/roll-cut', '/inventory/stocktake', '/inventory/reservations', '/inventory/cut-dispatches', '/inventory/zones'],
  // المحاسبة والخزينة
  ['/journal', '/bonds/collection', '/bonds/payment', '/treasury/safes', '/customers/statement', '/suppliers/statement', '/expenses', '/customers/balances', '/accounting-reports', '/chart-of-accounts'],
];
const DEFAULT_TARGET = 9;
const fromCatalog = (path: string): QuickItem | null => {
  const c = SCREEN_CATALOG.find((x) => x.path === path);
  return c ? { labelKey: c.labelKey ?? null, label: c.label ?? null, path: c.path, icon: c.icon, pinned: false } : null;
};
/**
 * الافتراضي للمستخدم الذي لم يخصّص بعد: الاختصارات العامة المسموحة له فقط، وتُكمَّل بشاشات عمله الفعلي
 * (موارد بشرية/مخازن/محاسبة) حتى 9 اختصارات. بلا مستخدم: القائمة العامة كما كانت. لا يمسّ من خصّص قبلاً.
 */
export const defaultItems = (user?: AuthUser | null): QuickItem[] => {
  const base = legacyDefaultItems();
  if (!user) return base;
  const out = base.filter((i) => canAccessRoute(user, pathOnly(i.path)));
  for (const profile of ROLE_PROFILES) {
    if (out.length >= DEFAULT_TARGET) break;
    for (const p of profile) {
      if (out.length >= DEFAULT_TARGET) break;
      if (out.some((i) => pathOnly(i.path) === p) || !canAccessRoute(user, p)) continue;
      const it = fromCatalog(p);
      if (it) out.push(it);
    }
  }
  return out;
};
/** ترحيل قائمة معرّفات التخزين المحلي القديم إلى اختصارات. المعرّفات المجهولة تُهمل. */
export const itemsFromLegacyIds = (ids: unknown): QuickItem[] =>
  Array.isArray(ids) ? ids.map((id) => LEGACY_DEFAULTS.find((d) => d.id === id)).filter((d): d is NonNullable<typeof d> => Boolean(d)).map(toItem) : [];

const n = (key: string) => `nav:${key}`;
const e = (section: string, labelKey: string, path: string, icon: string): CatalogEntry => ({ section: n(section), labelKey: n(labelKey), path, icon });

/** كل شاشات القوائم (نفس مسارات القائمة العلوية) + شاشات مباشرة. تُفلتر عند العرض بصلاحيات المستخدم. */
export const SCREEN_CATALOG: CatalogEntry[] = [
  e('home', 'home', '/', 'star'), e('inventory', 'inventory', '/inventory-hub', 'package'),
  e('stickers', 'stickers.labels', '/inventory/labels', 'tags'), e('stickers', 'stickers.customLabel', '/inventory/custom-label', 'tags'),
  e('stickers', 'stickers.printJobs', '/inventory/print-jobs', 'tags'), e('stickers', 'stickers.printLog', '/inventory/print-log', 'tags'),
  e('cartelaMenu', 'cartelaMenu.generate', '/cartela', 'layers'), e('cartelaMenu', 'cartelaMenu.library', '/cartela/library', 'layers'),
  e('cartelaMenu', 'cartelaMenu.colors', '/cartela/colors', 'layers'), e('cartelaMenu', 'cartelaMenu.stock', '/cartela/stock', 'layers'),
  e('cartelaMenu', 'cartelaMenu.delivery', '/cartela/delivery', 'layers'), e('cartelaMenu', 'cartelaMenu.custody', '/cartela/custody', 'layers'),
  e('invoices.group.sales', 'invoices.sales', '/invoices/sales', 'cart'), e('invoices.group.sales', 'invoices.returns', '/invoices/returns', 'file'),
  e('invoices.group.sales', 'invoices.statement', '/invoices/statement', 'file'),
  e('invoices.group.purchases', 'invoices.purchases', '/invoices/purchases', 'file'), e('invoices.group.purchases', 'invoices.purchaseNew', '/purchases/new-invoice', 'plus'),
  e('invoices.group.purchases', 'invoices.purchaseReceiving', '/purchases/receiving', 'package'), e('invoices.group.purchases', 'invoices.operatingWarehouses', '/purchases/operating-warehouses', 'layers'),
  e('invoices.group.purchases', 'invoices.dispatchSlips', '/inventory/intake-dispatch-slips', 'file'),
  e('invoices.group.purchases', 'invoices.intakeOperations', '/purchases/intake-operations', 'package'),
  e('invoices.group.external', 'invoices.externalJobs', '/purchases/external-jobs', 'factory'), e('invoices.group.external', 'invoices.externalJobMatching', '/purchases/external-job-matching', 'factory'),
  e('invoices.group.external', 'invoices.externalBilling', '/purchases/external-billing', 'factory'), e('invoices.group.external', 'invoices.externalLegacyReceipt', '/purchases/external-legacy-receipt', 'factory'),
  e('invoices.group.external', 'invoices.externalYarnJobs', '/purchases/external-yarn-jobs', 'factory'), e('invoices.group.external', 'invoices.externalSellBuy', '/purchases/external-sell-buy', 'factory'),
  e('invoices.group.external', 'invoices.externalCompensations', '/purchases/external-compensations', 'factory'), e('invoices.group.external', 'invoices.externalServices', '/purchases/external-services', 'factory'),
  e('orders', 'orders', '/orders', 'clipboard'),
  e('samples', 'samples.overview', '/samples/work/overview', 'clipboard'), e('samples', 'samples.registry', '/samples', 'clipboard'), e('samples', 'samples.tech', '/samples/work/tech', 'clipboard'),
  e('samples', 'samples.costing', '/samples/work/costing', 'clipboard'), e('samples', 'samples.execution', '/samples/work/execution', 'clipboard'), e('samples', 'samples.murash', '/samples/work/murash', 'clipboard'),
  e('samples', 'samples.library', '/samples/work/library', 'clipboard'), e('samples', 'samples.reports', '/samples/work/reports', 'clipboard'), e('samples', 'samples.direct', '/samples/work/direct', 'clipboard'),
  e('parties', 'parties.customers', '/customers', 'users'), e('parties', 'parties.suppliers', '/suppliers', 'trending'), e('parties', 'parties.customersLog', '/customers/log', 'users'),
  e('parties', 'parties.suppliersLog', '/suppliers/log', 'trending'), e('parties', 'parties.customerBalances', '/customers/balances', 'users'), e('parties', 'parties.customerStatement', '/customers/statement', 'users'),
  e('parties', 'parties.supplierBalances', '/suppliers/balances', 'trending'), e('parties', 'parties.supplierStatement', '/suppliers/statement', 'trending'),
  e('treasury', 'treasury.safes', '/treasury/safes', 'wallet'), e('treasury', 'treasury.checksVault', '/treasury/checks-vault', 'wallet'), e('treasury', 'treasury.log', '/treasury/log', 'wallet'),
  e('treasury', 'treasury.profitDetails', '/treasury/profit-details', 'wallet'), e('treasury', 'treasury.settings', '/treasury/settings', 'wallet'),
  e('bonds', 'bonds.payment', '/bonds/payment', 'up'), e('bonds', 'bonds.collection', '/bonds/collection', 'down'), e('bonds', 'bonds.records', '/bonds/records', 'file'),
  e('expenses', 'expenses', '/expenses', 'card'), e('hr', 'hr', '/hr', 'briefcase'), e('reports', 'reports', '/reports', 'chart'),
  e('accountingMenu', 'chartOfAccounts', '/chart-of-accounts', 'network'), e('accountingMenu', 'journal', '/journal', 'book'), e('accountingMenu', 'accountingReports', '/accounting-reports', 'book'),
  e('accountingMenu', 'balanceSheet', '/balance-sheet', 'scale'), e('accountingMenu', 'custody', '/custody', 'briefcase'),
  e('manufacturing', 'manufacturing', '/manufacturing', 'factory'), e('partners', 'partners', '/partners', 'handshake'),
  e('adminMenu', 'branchManagement', '/management', 'network'), e('adminMenu', 'permissions', '/permissions', 'settings'), e('adminMenu', 'settings', '/settings', 'settings'),
  // بقية شاشات النظام (غير الموجودة كعناصر مباشرة في القائمة العلوية): تُفلتر دائماً بصلاحيات المستخدم عند العرض.
  { section: 'nav:inventory', label: 'الأتواب (قائمة المخزون)', titleKey: 'nav:inventory.rolls', path: '/inventory', icon: 'package' },
  { section: 'nav:inventory', label: 'المستودعات', titleKey: 'nav:inventory.warehouses', path: '/inventory/warehouses', icon: 'layers' },
  { section: 'nav:inventory', label: 'إنشاء توب جديد', titleKey: 'createRoll:pageTitle', path: '/inventory/rolls/new', icon: 'plus' },
  { section: 'nav:inventory', label: 'قص التوب', titleKey: 'nav:inventory.rollCut', path: '/inventory/roll-cut', icon: 'layers' },
  { section: 'nav:inventory', label: 'قص المخزون', titleKey: 'nav:inventory.stockCut', path: '/inventory/stock-cut', icon: 'layers' },
  { section: 'nav:inventory', label: 'تغيير وحدة التوب', path: '/inventory/roll-unit', icon: 'scale' },
  { section: 'nav:inventory', label: 'المناقلات', titleKey: 'nav:inventory.transfers', path: '/inventory/transfers', icon: 'layers' },
  { section: 'nav:inventory', label: 'الجرد', titleKey: 'nav:inventory.stocktake', path: '/inventory/stocktake', icon: 'clipboard' },
  { section: 'nav:inventory', label: 'مناطق المستودع', titleKey: 'nav:inventory.zones', path: '/inventory/zones', icon: 'layers' },
  { section: 'nav:inventory', label: 'الفحص والجودة', titleKey: 'nav:inventory.inspection', path: '/inventory/inspection', icon: 'clipboard' },
  { section: 'nav:inventory', label: 'سجل حركات المخزون', titleKey: 'nav:inventory.movementsLog', path: '/inventory/movements-log', icon: 'book' },
  { section: 'nav:inventory', label: 'التسعير الجماعي', titleKey: 'nav:inventory.bulkPricing', path: '/inventory/bulk-pricing', icon: 'tags' },
  { section: 'nav:inventory', label: 'الإهلاك', titleKey: 'nav:inventory.depreciation', path: '/inventory/depreciation', icon: 'trending' },
  { section: 'nav:inventory', label: 'تصنيفات الخامات', titleKey: 'nav:inventory.categories', path: '/inventory/categories', icon: 'tags' },
  { section: 'nav:inventory', label: 'البيانات الأساسية للأقمشة', path: '/inventory/fabric-master-data', icon: 'package' },
  { section: 'nav:inventory', label: 'التصنيف (موسم/نقشة)', path: '/inventory/taxonomy', icon: 'tags' },
  { section: 'nav:inventory', label: 'إدارة الخيوط', titleKey: 'nav:inventory.yarn', path: '/inventory/yarn', icon: 'layers' },
  { section: 'nav:inventory', label: 'تدقيق الاستيراد', path: '/inventory/import-audit', icon: 'file' },
  { section: 'nav:inventory', label: 'إعدادات المخزون', titleKey: 'nav:inventory.settings', path: '/inventory/settings', icon: 'settings' },
  { section: 'nav:invoices.group.sales', label: 'فاتورة بيع جديدة', titleKey: 'salesList:new', path: '/invoices/sales/new', icon: 'plus' },
  { section: 'nav:invoices.group.purchases', label: 'فاتورة شراء جديدة (نموذج)', titleKey: 'nav:invoices.purchaseNew', path: '/invoices/purchases/new', icon: 'plus' },
  { section: 'nav:invoices.group.purchases', label: 'دفعات الاستيراد', path: '/purchases/import-batches', icon: 'file' },
  { section: 'nav:invoices.group.purchases', label: 'استيراد Excel', path: '/purchases/import-excel', icon: 'file' },
  { section: 'nav:invoices.group.purchases', label: 'عملية إدخال جديدة', titleKey: 'nav:inventory.intakeOperationNew', path: '/purchases/intake-operations/new', icon: 'plus' },
  { section: 'nav:invoices.group.external', label: 'مصنعية خارجية جديدة', path: '/purchases/external-jobs/processing/new', icon: 'plus' },
  { section: 'nav:hr', label: 'الموظفون', path: '/hr/employees', icon: 'users' },
  { section: 'nav:hr', label: 'الحضور والانصراف', path: '/hr/attendance', icon: 'clipboard' },
  { section: 'nav:hr', label: 'المراجعة الشهرية للحضور', path: '/hr/monthly-review', icon: 'clipboard' },
  { section: 'nav:hr', label: 'التقارير السنوية', path: '/hr/annual-reports', icon: 'chart' },
  { section: 'nav:hr', label: 'الرواتب', path: '/salaries', icon: 'wallet' },
  { section: 'nav:hr', label: 'سجل الرواتب', path: '/salaries/log', icon: 'book' },
  { section: 'nav:accountingMenu', label: 'قفل الفترة المحاسبية', path: '/accounting-period-lock', icon: 'settings' },
  { section: 'nav:adminMenu', label: 'مركز الموافقات', path: '/approvals-center', icon: 'settings' },
  { section: 'nav:adminMenu', label: 'إعدادات سطح المكتب', path: '/settings/desktop', icon: 'settings' },
  // شاشات مباشرة مفيدة (إنشاء وحجوزات) غير موجودة كعناصر في القائمة العلوية
  { section: 'nav:inventory', labelKey: 'dashboard:quickLinks.createItem', path: '/purchases/intake-operations/new', icon: 'plus' },
  { section: 'nav:inventory', label: 'حجوزات البضاعة', titleKey: 'nav:inventory.reservations', path: '/inventory/reservations', icon: 'layers' },
  { section: 'nav:inventory', label: 'إرساليات القص', titleKey: 'nav:inventory.cutDispatches', path: '/inventory/cut-dispatches', icon: 'layers' },
];

/** اختصارات جاهزة مرتبطة بفلاتر (تفتح الشاشة وقد طُبّق الفلتر). */
export const FILTER_PRESETS: CatalogEntry[] = [
  { section: 'filters', label: 'مسودات فواتير البيع', path: '/invoices/sales?doc=DRAFT', icon: 'file' },
  { section: 'filters', label: 'فواتير بيع بانتظار التسعير', path: '/invoices/sales?wf=NEEDS_PRICING', icon: 'cart' },
  { section: 'filters', label: 'حجوزات بانتظار المحاسبة', path: '/inventory/reservations?pending=1', icon: 'layers' },
  { section: 'filters', label: 'حجوزات متأخرة', path: '/inventory/reservations?overdue=1', icon: 'layers' },
  { section: 'filters', label: 'حجوزات قيد التسعير والمعالجة', path: '/inventory/reservations?status=PENDING_PRICING,IN_PROCESS', icon: 'layers' },
];
