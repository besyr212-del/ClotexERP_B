import type { AuthUser } from '../api/authApi';
import { canAccessRoute } from '../permissionNav';
import { canPriceUser, canSeeFinanceUser } from '../priceAccess';

type NavUser = Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'>;

export interface Operation {
  key: string;
  label: string;
  path: string;
  icon: string;
  /** كلمات يكتبها الموظف في البحث ولا ترد في الاسم. */
  words?: string;
  /** وحدة يلزم فيها حق «إنشاء» (لمن صلاحياته مخصّصة). */
  create?: string;
  finance?: 'customers' | 'suppliers';
  /** وحدة يلزم فيها حق التسعير. */
  price?: string;
}

/** العمليات بأسمائها كما يقولها الموظف: مصدر القائمة الجانبية وأول نتائج البحث. */
export const OPERATIONS: Operation[] = [
  { key: 'external', label: 'المصنعية', path: '/purchases/external-jobs', icon: 'factory', words: 'استلام مصنعية متابعة معمل صباغة fason teslim' },
  { key: 'externalSend', label: 'إرسال مصنعية جديدة', path: '/purchases/external-jobs/processing/new', icon: 'plus', words: 'معمل صباغة خارجية fason gönder', create: 'external.entry' },
  { key: 'intake', label: 'إدخال أتواب', path: '/purchases/intake-operations/new', icon: 'plus', words: 'استلام بضاعة خامة جديدة توب جديد', create: 'inventory.rolls' },
  { key: 'pricing', label: 'بانتظار التسعير', path: '/invoices/sales?wf=NEEDS_PRICING', icon: 'tags', words: 'تسعير فواتير سعر', price: 'sales.invoices' },
  { key: 'saleNew', label: 'فاتورة بيع جديدة', path: '/invoices/sales/new', icon: 'plus', words: 'بيع مباشر', create: 'sales.invoices' },
  { key: 'sales', label: 'فواتير البيع', path: '/invoices/sales', icon: 'cart' },
  { key: 'returns', label: 'المرتجعات', path: '/invoices/returns', icon: 'file', words: 'ارجاع بضاعة' },
  { key: 'returnNew', label: 'مرتجع جديد', path: '/invoices/returns/new', icon: 'plus', words: 'ارجاع بضاعة', create: 'sales.returns' },
  { key: 'collect', label: 'سند قبض', path: '/bonds/collection', icon: 'down', words: 'قبض دفعة تحصيل عميل زبون' },
  { key: 'pay', label: 'سند دفع', path: '/bonds/payment', icon: 'up', words: 'صرف دفعة مورد' },
  { key: 'rolls', label: 'أتواب الأقمشة', path: '/inventory', icon: 'layers', words: 'مخزون توب رول' },
  { key: 'transfers', label: 'المناقلات', path: '/inventory/transfers', icon: 'exchange', words: 'نقل بين المستودعات' },
  { key: 'transferNew', label: 'مناقلة جديدة', path: '/inventory/transfers/new', icon: 'plus', words: 'نقل بين المستودعات', create: 'inventory.transfers' },
  { key: 'cut', label: 'قص التوب', path: '/inventory/roll-cut', icon: 'scissors', words: 'تقسيم توب' },
  { key: 'stockCut', label: 'قص المخزون', path: '/inventory/stock-cut', icon: 'scissors', words: 'قص توب بدون بيع مخزني' },
  { key: 'stocktake', label: 'الجرد', path: '/inventory/stocktake', icon: 'clipboard' },
  { key: 'reservations', label: 'حجوزات البضاعة', path: '/inventory/reservations', icon: 'clipboard' },
  { key: 'reservationNew', label: 'حجز جديد', path: '/inventory/reservations/new', icon: 'plus', words: 'حجز بضاعة', create: 'inventory.reservations' },
  { key: 'customers', label: 'العملاء', path: '/customers', icon: 'users', words: 'زبون زبائن' },
  { key: 'customerStatement', label: 'كشف حساب عميل', path: '/customers/statement', icon: 'scroll', words: 'رصيد زبون', finance: 'customers' },
  { key: 'supplierStatement', label: 'كشف حساب مورد', path: '/suppliers/statement', icon: 'scroll', words: 'رصيد معمل', finance: 'suppliers' },
  { key: 'purchases', label: 'فواتير الشراء', path: '/invoices/purchases', icon: 'file' },
  { key: 'purchaseNew', label: 'فاتورة شراء جديدة', path: '/purchases/new-invoice', icon: 'plus', create: 'purchases.invoices' },
  { key: 'cartela', label: 'الكارتيلات', path: '/cartela', icon: 'layers' },
  { key: 'journal', label: 'دفتر اليومية', path: '/journal', icon: 'book', words: 'قيد قيود' },
  { key: 'checks', label: 'حافظة الشيكات', path: '/treasury/checks-vault', icon: 'card', words: 'شيك' },
  { key: 'labels', label: 'طباعة الملصقات', path: '/inventory/labels', icon: 'tags', words: 'باركود ستيكر لصاقة' },
  { key: 'employees', label: 'الموظفون', path: '/hr/employees', icon: 'users' },
  { key: 'attendance', label: 'الحضور والانصراف', path: '/hr/attendance', icon: 'clipboard', words: 'دوام' },
  { key: 'salaries', label: 'الرواتب', path: '/salaries', icon: 'wallet', words: 'راتب سلفة' },
];

export type Job = 'manager' | 'warehouse' | 'sales' | 'accountant';
const JOB_MENUS: Record<Job, string[]> = {
  manager: ['external', 'intake', 'pricing', 'sales', 'collect', 'rolls', 'customers'],
  warehouse: ['intake', 'external', 'rolls', 'transfers', 'cut', 'stocktake'],
  sales: ['saleNew', 'sales', 'returns', 'reservations', 'customers', 'cartela'],
  accountant: ['pricing', 'collect', 'pay', 'customerStatement', 'supplierStatement', 'journal', 'checks'],
};
/** تُكمَّل بها قائمة من لا تكفيه صلاحياته في عمله الأساسي. */
const FILL_ORDER = [...new Set([...JOB_MENUS.manager, ...JOB_MENUS.warehouse, ...JOB_MENUS.sales, ...JOB_MENUS.accountant, 'purchases', 'employees', 'attendance', 'salaries'])];
const MIN_ITEMS = 5;

const isCustom = (user: NavUser) => user.role !== 'admin' && user.permMode === 'CUSTOM';

/** طبيعة عمل الموظف من صلاحياته الفعلية، لا من اسم وظيفته. */
export function jobOf(user: NavUser): Job {
  if (!isCustom(user)) {
    if (user.role === 'accountant') return 'accountant';
    return user.role === 'inventory' ? 'warehouse' : 'manager';
  }
  const has = (code: string) => (user.permMatrix ?? []).includes(`p:${code}`);
  const stock = has('inventory.rolls.create') || has('external.entry.view') || has('inventory.transfers.create');
  const sell = has('sales.invoices.create');
  const money = has('treasury.vouchers.view') || has('finance.ledger.view');
  if (money) return stock && sell ? 'manager' : 'accountant';
  if (stock) return 'warehouse';
  return sell ? 'sales' : 'manager';
}

export function canDoOperation(user: NavUser | null, op: Operation): boolean {
  if (!user) return false;
  if (!canAccessRoute(user, op.path.split('?')[0])) return false;
  if (op.finance && !canSeeFinanceUser(user, op.finance)) return false;
  if (op.price && !canPriceUser(user, op.price)) return false;
  return !op.create || !isCustom(user) || (user.permMatrix ?? []).includes(`p:${op.create}.create`);
}

export const operationsFor = (user: NavUser | null): Operation[] => OPERATIONS.filter((op) => canDoOperation(user, op));

/** «عملك اليومي» في القائمة الجانبية. */
export function workMenuFor(user: NavUser | null): Operation[] {
  if (!user) return [];
  const allowed = new Map(operationsFor(user).map((op) => [op.key, op]));
  const pick = (keys: string[]) => keys.flatMap((key) => allowed.get(key) ?? []);
  const own = pick(JOB_MENUS[jobOf(user)]);
  if (own.length >= MIN_ITEMS || !isCustom(user)) return own;
  return [...own, ...pick(FILL_ORDER).filter((op) => !own.includes(op))].slice(0, MIN_ITEMS);
}

/** الشاشة المطابقة للعنوان الحالي من بين عناصر القائمة: الأدق أولاً، كي لا يُضاء عنصران معاً. */
export function activeNavPath(paths: string[], pathname: string, search: string): string | null {
  // شاشة إدخال الأتواب واحدة لعمليتين: تُضاء العملية التي فُتحت منها، لا قائمة المخزون
  if (pathname === '/inventory/create') return activeNavPath(paths, search.includes('externalJobId=') ? '/purchases/external-jobs' : '/purchases/intake-operations/new', '');
  const full = pathname + search;
  if (paths.includes(full)) return full;
  if (paths.includes(pathname)) return pathname;
  return paths.filter((p) => p !== '/' && !p.includes('?') && pathname.startsWith(`${p}/`)).sort((a, b) => b.length - a.length)[0] ?? null;
}
