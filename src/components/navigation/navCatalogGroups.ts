import type React from 'react';
import {
  ArrowDownToLine,
  ArrowRightLeft,
  ArrowUpFromLine,
  BookOpen,
  Briefcase,
  ClipboardList,
  CreditCard,
  Factory,
  FileText,
  Handshake,
  Home,
  Layers,
  Network,
  Package,
  PackageCheck,
  PieChart,
  PlusCircle,
  Receipt,
  Scale,
  Scissors,
  ScrollText,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Tags,
  TrendingUp,
  Users,
  Wallet,
} from 'lucide-react';
import type { AuthUser } from '../../lib/api/authApi';
import { canAccessRoute } from '../../lib/permissionNav';
import { canSeeFinanceUser } from '../../lib/priceAccess';
import { pathOnly } from '../../lib/quickAccessCatalog';

export type NavGroupIcon = React.ComponentType<{ className?: string; strokeWidth?: number }>;

export interface NavCatalogItem {
  to: string;
  labelAr: string;
  descAr: string;
  iconKey: string;
  /** إن كانت الشاشة مالية وتخضع لقيد الأمور المالية للعملاء أو الموردين */
  financeScope?: 'customers' | 'suppliers';
  requiresPlatformAdmin?: boolean;
  requiresManagementView?: boolean;
  requiresUsersAdmin?: boolean;
}

export interface NavCatalogGroup {
  key: 'inventory' | 'sales' | 'purchases' | 'cartelas' | 'finance' | 'admin';
  labelAr: string;
  descAr: string;
  icon: NavGroupIcon;
  items: NavCatalogItem[];
}

export const NAV_ICON_MAP: Record<string, NavGroupIcon> = {
  home: Home,
  package: Package,
  layers: Layers,
  plus: PlusCircle,
  cart: ShoppingCart,
  file: FileText,
  down: ArrowDownToLine,
  up: ArrowUpFromLine,
  users: Users,
  trending: TrendingUp,
  wallet: Wallet,
  scroll: ScrollText,
  clipboard: ClipboardList,
  settings: Settings,
  book: BookOpen,
  factory: Factory,
  card: CreditCard,
  chart: PieChart,
  tags: Tags,
  scale: Scale,
  network: Network,
  handshake: Handshake,
  briefcase: Briefcase,
  receipt: Receipt,
  shield: ShieldCheck,
  exchange: ArrowRightLeft,
  receive: PackageCheck,
  scissors: Scissors,
};

export const navIconOf = (key?: string): NavGroupIcon => (key && NAV_ICON_MAP[key]) || FileText;

/** تجميع شاشات كلوتكس في 6 مجموعات رئيسية دون تغيير أي مسار فعلي */
export const NAV_CATALOG_GROUPS: NavCatalogGroup[] = [
  {
    key: 'inventory',
    labelAr: 'المخزون',
    descAr: 'الأتواب والمستودعات والإدخال والملصقات',
    icon: Package,
    items: [
      { to: '/inventory-hub', labelAr: 'مركز المخزون', descAr: 'نظرة سريعة على الأتواب والعمليات', iconKey: 'package' },
      { to: '/inventory', labelAr: 'أتواب الأقمشة', descAr: 'القائمة الكاملة، البحث، والحالات', iconKey: 'layers' },
      { to: '/purchases/intake-operations/new', labelAr: 'عملية إدخال جديدة', descAr: 'البوابة الموحدة للإدخال والاستلام', iconKey: 'plus' },
      { to: '/inventory/warehouses', labelAr: 'المستودعات والمناطق', descAr: 'إدارة المواقع والتخزين', iconKey: 'layers' },
      { to: '/inventory/transfers', labelAr: 'المناقلات', descAr: 'نقل الأتواب بين المستودعات', iconKey: 'exchange' },
      { to: '/inventory/stocktake', labelAr: 'الجرد', descAr: 'مطابقة الرصيد الفعلي والنظامي', iconKey: 'clipboard' },
      { to: '/inventory/roll-cut', labelAr: 'قص التوب', descAr: 'تقسيم الأتواب وإدارة البواقي', iconKey: 'layers' },
      { to: '/inventory/stock-cut', labelAr: 'قص المخزون', descAr: 'قص من توب بلا فاتورة بيع', iconKey: 'layers' },
      { to: '/inventory/inspection', labelAr: 'الفحص والجودة', descAr: 'الفرز والدرجات والملاحظات', iconKey: 'shield' },
      { to: '/inventory/reservations', labelAr: 'حجوزات البضاعة', descAr: 'متابعة الحجز للعملاء والطلبيات', iconKey: 'layers' },
      { to: '/inventory/depreciation', labelAr: 'الإهلاك والتوالف', descAr: 'مسودات واعتمادات الإهلاك', iconKey: 'trending' },
      { to: '/inventory/movements-log', labelAr: 'سجل الحركات', descAr: 'تدقيق كل حركة على المخزون', iconKey: 'book' },
      { to: '/inventory/categories', labelAr: 'شجرة التصنيفات', descAr: 'الخامات والأكواد والمواسم', iconKey: 'tags' },
      { to: '/inventory/labels', labelAr: 'طباعة الملصقات', descAr: 'باركود الأتواب والاستيكرات', iconKey: 'tags' },
      { to: '/inventory/custom-label', labelAr: 'ملصق مخصّص', descAr: 'تصميم وطباعة ملصق سريع', iconKey: 'tags' },
    ],
  },
  {
    key: 'sales',
    labelAr: 'المبيعات',
    descAr: 'الفواتير والمرتجعات والطلبيات والعملاء',
    icon: ShoppingCart,
    items: [
      { to: '/invoices/sales', labelAr: 'فواتير البيع', descAr: 'المسودات والمعتمدة والتسعير', iconKey: 'cart' },
      { to: '/invoices/sales/new', labelAr: 'فاتورة بيع جديدة', descAr: 'إنشاء فاتورة بيع مباشرة', iconKey: 'plus' },
      { to: '/invoices/returns', labelAr: 'المرتجعات', descAr: 'مرتجعات البيع والشراء والخصومات', iconKey: 'file' },
      { to: '/invoices/statement', labelAr: 'كشف الفواتير', descAr: 'استعلام وطباعة تفصيلي', iconKey: 'file' },
      { to: '/orders', labelAr: 'الطلبيات', descAr: 'حالة التحضير والتسليم للعملاء', iconKey: 'clipboard' },
      { to: '/customers', labelAr: 'العملاء', descAr: 'دليل العملاء وبيانات التواصل', iconKey: 'users' },
      { to: '/customers/balances', labelAr: 'أرصدة العملاء', descAr: 'ملخص المديونيات والمبالغ الدائنة', iconKey: 'users', financeScope: 'customers' },
      { to: '/customers/statement', labelAr: 'كشف حساب عميل', descAr: 'الحركات والرصيد التراكمي والتصدير', iconKey: 'users', financeScope: 'customers' },
      { to: '/customers/log', labelAr: 'سجل العملاء', descAr: 'تتبع تغييرات البيانات', iconKey: 'book' },
    ],
  },
  {
    key: 'purchases',
    labelAr: 'المشتريات والمصنعية',
    descAr: 'الشراء والمهام الخارجية والموردين',
    icon: Factory,
    items: [
      { to: '/invoices/purchases', labelAr: 'فواتير الشراء', descAr: 'متابعة واعتماد فواتير الموردين', iconKey: 'file' },
      { to: '/purchases/new-invoice', labelAr: 'فاتورة شراء جديدة', descAr: 'تسجيل فاتورة شراء بالعملة المعتمدة', iconKey: 'plus' },
      { to: '/purchases/intake-operations', labelAr: 'عمليات الإدخال', descAr: 'سجل عمليات IN وتفاصيلها', iconKey: 'receive' },
      { to: '/purchases/receiving', labelAr: 'استلام المشتريات', descAr: 'مطابقة الكميات المستلمة', iconKey: 'receive' },
      { to: '/inventory/intake-dispatch-slips', labelAr: 'إرساليات الإدخال', descAr: 'مستندات LX وتسليم المخزن', iconKey: 'file' },
      { to: '/purchases/operating-warehouses', labelAr: 'مستودعات التشغيل', descAr: 'الأرصدة الموجودة لدى المصانع', iconKey: 'layers' },
      { to: '/purchases/external-jobs', labelAr: 'المهام الخارجية', descAr: 'إرسال واستلام ومطابقة EJ', iconKey: 'factory' },
      { to: '/purchases/external-billing', labelAr: 'تسعير وفوترة المصنعية', descAr: 'المركز الموحد لفواتير XI', iconKey: 'receipt' },
      { to: '/purchases/intake-operations/new?mode=external-legacy', labelAr: 'استلام مصنعية قديمة', descAr: 'إدخال دفعة بدون إرسال مسبق', iconKey: 'receive' },
      { to: '/purchases/external-yarn-jobs', labelAr: 'مهام الخيوط', descAr: 'تصنيع الغزل والحياكة الخارجية', iconKey: 'factory' },
      { to: '/purchases/external-sell-buy', labelAr: 'البيع والشراء الخارجي', descAr: 'مقاصة الخامة والتصنيع', iconKey: 'exchange' },
      { to: '/purchases/external-compensations', labelAr: 'التعويضات', descAr: 'مطالبات التلف والفروقات', iconKey: 'shield' },
      { to: '/purchases/external-services', labelAr: 'خدمات المصنعية', descAr: 'تعريف الصباغة والطباعة والتشطيب', iconKey: 'tags' },
      { to: '/suppliers', labelAr: 'الموردون', descAr: 'دليل الموردين والمصانع', iconKey: 'trending' },
      { to: '/suppliers/balances', labelAr: 'أرصدة الموردين', descAr: 'المستحقات والدفعات المقدمة', iconKey: 'trending', financeScope: 'suppliers' },
      { to: '/suppliers/statement', labelAr: 'كشف حساب مورد', descAr: 'الحركات التفصيلية والتسويات', iconKey: 'trending', financeScope: 'suppliers' },
      { to: '/suppliers/log', labelAr: 'سجل الموردين', descAr: 'تتبع تغييرات البيانات', iconKey: 'book' },
    ],
  },
  {
    key: 'cartelas',
    labelAr: 'الكارتيلات والعينات',
    descAr: 'المكتبة والألوان والعهد ودورة العينات',
    icon: Layers,
    items: [
      { to: '/cartela', labelAr: 'الكارتيلات', descAr: 'المكتبة الحرارية 80×50 والاستعلام والعهد', iconKey: 'layers' },
      { to: '/cartela?inquiry=1', labelAr: 'استعلام ومسح الكارتيلات', descAr: 'مسح سريع للباركود وتوفر الألوان', iconKey: 'search' },
      { to: '/cartela/colors', labelAr: 'فهرس ألوان الكارتيلات', descAr: 'ألوان الكارتيلات وباركود الملصقات', iconKey: 'tags' },
      { to: '/cartela/stock', labelAr: 'مخزون نسخ الكارتيلات', descAr: 'سقف وأرصدة النسخ المادية (KC)', iconKey: 'package' },
      { to: '/cartela/delivery', labelAr: 'تسليم نسخ الكارتيلات', descAr: 'سندات التسليم السريع للعملاء (CV)', iconKey: 'receive' },
      { to: '/cartela/custody', labelAr: 'عهد الكارتيلات', descAr: 'متابعة النسخ بالخارج والإرجاع', iconKey: 'clipboard' },
      { to: '/samples/work/overview', labelAr: 'نظرة عامة للعينات', descAr: 'مؤشرات مسار العينات', iconKey: 'chart' },
      { to: '/samples', labelAr: 'سجل العينات', descAr: 'استعراض وبحث العينات', iconKey: 'clipboard' },
      { to: '/samples/work/tech', labelAr: 'الدراسة الفنية', descAr: 'المواصفات والوزن والعرض', iconKey: 'layers' },
      { to: '/samples/work/costing', labelAr: 'التكلفة والتسعير', descAr: 'احتساب تكلفة العينة', iconKey: 'receipt' },
      { to: '/samples/work/direct', labelAr: 'التصنيع المباشر', descAr: 'مهام DM والمتابعة', iconKey: 'factory' },
      { to: '/samples/work/library', labelAr: 'مكتبة العينات', descAr: 'العينات المعتمدة والمرجعية', iconKey: 'book' },
    ],
  },
  {
    key: 'finance',
    labelAr: 'المالية والمحاسبة',
    descAr: 'الخزينة والسندات والقيود والتقارير',
    icon: Wallet,
    items: [
      { to: '/treasury/safes', labelAr: 'الصناديق والخزينة', descAr: 'أرصدة النقد حسب العملة', iconKey: 'wallet' },
      { to: '/treasury/checks-vault', labelAr: 'حافظة الشيكات', descAr: 'الاستلام والتحصيل والتظهير والمرتجع', iconKey: 'receipt' },
      { to: '/bonds/collection', labelAr: 'سند قبض', descAr: 'تحصيل نقدي أو بشيك من عميل', iconKey: 'down' },
      { to: '/bonds/payment', labelAr: 'سند دفع', descAr: 'صرف دفعة لمورد أو مصروف', iconKey: 'up' },
      { to: '/bonds/records', labelAr: 'سجل السندات', descAr: 'مراجعة وطباعة السندات المعتمدة', iconKey: 'file' },
      { to: '/expenses', labelAr: 'المصاريف التشغيلية', descAr: 'المصاريف اليومية بالعملة المحلية', iconKey: 'card' },
      { to: '/journal', labelAr: 'دفتر اليومية', descAr: 'القيود المحاسبية وربط المستندات', iconKey: 'book' },
      { to: '/chart-of-accounts', labelAr: 'شجرة الحسابات', descAr: 'دليل الحسابات والأرصدة', iconKey: 'network' },
      { to: '/accounting-reports', labelAr: 'التقارير المحاسبية', descAr: 'ميزان المراجعة والأرباح والخسائر', iconKey: 'chart' },
      { to: '/balance-sheet', labelAr: 'الميزانية العمومية', descAr: 'الأصول والخصوم وحقوق الملكية', iconKey: 'scale' },
      { to: '/treasury/profit-details', labelAr: 'الأرباح التفصيلية', descAr: 'تحليل الهامش بعد المرتجعات', iconKey: 'chart' },
      { to: '/custody', labelAr: 'العهد المالية', descAr: 'صرف وتسوية وإرجاع العهد', iconKey: 'briefcase' },
      { to: '/partners', labelAr: 'الشركاء والتمويل', descAr: 'حركات ورأس مال الشركاء', iconKey: 'handshake' },
      { to: '/accounting-period-lock', labelAr: 'قفل الفترة المحاسبية', descAr: 'حماية الفترات المغلقة', iconKey: 'shield' },
      { to: '/reports', labelAr: 'مركز التقارير', descAr: 'تقارير التشغيل والمبيعات والمخزون', iconKey: 'chart' },
    ],
  },
  {
    key: 'admin',
    labelAr: 'الموارد والإدارة',
    descAr: 'الموظفون والرواتب والصلاحيات والإعدادات',
    icon: Settings,
    items: [
      { to: '/hr', labelAr: 'الموارد البشرية', descAr: 'لوحة شؤون الموظفين والدوام', iconKey: 'briefcase' },
      { to: '/hr/employees', labelAr: 'الموظفون', descAr: 'ملفات العاملين والعقود', iconKey: 'users' },
      { to: '/hr/attendance', labelAr: 'الحضور والانصراف', descAr: 'تسجيل الدوام والإجازات', iconKey: 'clipboard' },
      { to: '/salaries', labelAr: 'الرواتب والسلف', descAr: 'الاستحقاق والصرف وتسوية السلف', iconKey: 'wallet' },
      { to: '/manufacturing', labelAr: 'الإنتاج الداخلي', descAr: 'أوامر ودفعات التصنيع', iconKey: 'factory' },
      { to: '/platform', labelAr: 'لوحة المالك', descAr: 'نظرة موحّدة على جميع الفروع', iconKey: 'network', requiresPlatformAdmin: true },
      { to: '/management', labelAr: 'إدارة الفرع', descAr: 'المؤشرات والقرارات الإدارية', iconKey: 'network', requiresManagementView: true },
      { to: '/permissions', labelAr: 'الصلاحيات والمستخدمون', descAr: 'الأدوار والمصفوفة التفصيلية', iconKey: 'shield', requiresUsersAdmin: true },
      { to: '/approvals-center', labelAr: 'مركز الموافقات', descAr: 'طلبات إذن التعديل والاعتماد', iconKey: 'shield', requiresUsersAdmin: true },
      { to: '/settings?tab=themes', labelAr: 'المظهر والتنقل', descAr: 'حجم الخط وشكل القائمة والألوان', iconKey: 'settings' },
      { to: '/settings', labelAr: 'إعدادات النظام', descAr: 'التهيئة العامة وإعدادات الفرع', iconKey: 'settings' },
    ],
  },
];

export const filterNavGroupsForUser = (user: AuthUser | null): NavCatalogGroup[] => {
  if (!user) return [];
  return NAV_CATALOG_GROUPS.flatMap((group) => {
    const items = group.items.filter((item) => {
      if (item.requiresPlatformAdmin && !user.isPlatformAdmin) return false;
      if (
        item.requiresManagementView &&
        !(
          user.role === 'admin' ||
          (user.permMode === 'CUSTOM'
            ? (user.permMatrix ?? []).includes('p:management.view')
            : (user.permissions ?? []).includes('management.view'))
        )
      ) {
        return false;
      }
      if (
        item.requiresUsersAdmin &&
        !(
          user.role === 'admin' ||
          user.isPlatformAdmin ||
          (user.permMode === 'CUSTOM' && (user.permMatrix ?? []).includes('p:system.users.edit'))
        )
      ) {
        return false;
      }
      if (item.financeScope === 'customers' && !canSeeFinanceUser(user, 'customers')) return false;
      if (item.financeScope === 'suppliers' && !canSeeFinanceUser(user, 'suppliers')) return false;
      return canAccessRoute(user, pathOnly(item.to));
    });
    return items.length ? [{ ...group, items }] : [];
  });
};

export interface BranchCurrencyInfo {
  branchLabel: string;
  currencyCode: 'EGP' | 'USD';
  text: string;
  isEgypt: boolean;
}

/** شارة الفرع والعملة الأساسية وفق سياسة N-0264 / N-0265 (مصر • EGP | سوريا • USD | تركيا • USD) */
export const getBranchCurrencyBadge = (user: AuthUser | null, lang = 'ar'): BranchCurrencyInfo => {
  const tr = lang.startsWith('tr');
  const badge = (branchLabel: string, currencyCode: 'EGP' | 'USD', isEgypt: boolean) => ({ branchLabel, currencyCode, text: `${branchLabel} • ${currencyCode}`, isEgypt });
  const code = String(user?.companyCode ?? '').trim().toUpperCase();
  const name = String(user?.companyName ?? '').trim();
  const isEgypt = code === 'EG' || code.includes('EGY') || /مصر|EGYPT/i.test(name);
  if (isEgypt) {
    return badge(tr ? 'Mısır' : 'مصر', 'EGP', true);
  }
  if (code === 'SY' || code.includes('SYR') || /سوريا|SYRIA/i.test(name)) {
    return badge(tr ? 'Suriye' : 'سوريا', 'USD', false);
  }
  if (code === 'TR' || code.includes('TUR') || /تركيا|TURKEY|TÜRKIYE/i.test(name)) {
    return badge(tr ? 'Türkiye' : 'تركيا', 'USD', false);
  }
  const currencyCode: 'EGP' | 'USD' = String(user?.companyDefaultCurrency ?? '').toUpperCase() === 'EGP' ? 'EGP' : 'USD';
  const branchLabel = name || code || (tr ? 'Şube' : 'الفرع');
  return badge(branchLabel, currencyCode, currencyCode === 'EGP');
};
