import {
  AlertTriangle, ArrowDownToLine, ArrowUpFromLine, ClipboardList, Clock, FileText, Layers, Package, TrendingUp, UserCheck, Users, Wallet,
} from 'lucide-react';
import type React from 'react';
import type { DashboardSummary } from './api/reportsApi';

export type WidgetKind = 'card' | 'op' | 'panel';
export type WidgetDef = {
  id: string; kind: WidgetKind; labelKey: string;
  /** وحدة الصلاحيات المطلوبة للعرض (الخادم يحجب الحقول نفسها عمّن لا يملكها). */
  module: string | string[];
  icon: React.ComponentType<{ className?: string }>;
  bg?: string; color?: string;
  /** شاشة التفصيل عند الضغط (قد تحمل فلتراً في الرابط). */
  path?: string;
  /** حقل يرسله الخادم فقط لمن يملك صلاحيته: وجوده وحده يقرر الظهور، مهما كانت وحدات الحساب ودوره. */
  field?: keyof DashboardSummary;
  /** يستخرج القيمة المعروضة؛ المبالغ لكل عملة على حدة. */
  value?: (d: Partial<DashboardSummary> & Record<string, unknown>, f: { num: (v: unknown, digits?: number) => string; money: (rows: { currency_code: string; total: string }[] | undefined) => string; noData: string }) => string;
};

type S = Partial<DashboardSummary> & Record<string, unknown>;
const c = (id: string, key: string, module: string | string[], icon: WidgetDef['icon'], bg: string, color: string, path: string | undefined, value: WidgetDef['value']): WidgetDef =>
  ({ id: `card.${id}`, kind: 'card', labelKey: `cards.${key}`, module, icon, bg, color, path, value });
const o = (id: string, module: string, path: string, value: WidgetDef['value']): WidgetDef => ({ id: `op.${id}`, kind: 'op', labelKey: `operations.${id}`, module, icon: Layers, path, value });

/** كل مؤشرات اللوحة (نفس معرّفات الخادم DASHBOARD_WIDGET_IDS) بترتيبها الافتراضي. */
export const DASHBOARD_WIDGETS: WidgetDef[] = [
  c('customers', 'customers', 'customers', Users, 'bg-indigo-50', 'text-indigo-700', '/customers', (d, f) => f.num(d.customers_count)),
  c('suppliers', 'suppliers', 'suppliers', TrendingUp, 'bg-amber-50', 'text-amber-700', '/suppliers', (d, f) => f.num(d.suppliers_count)),
  c('totalRolls', 'totalRolls', 'inventory.rolls', Package, 'bg-indigo-50', 'text-indigo-700', '/inventory', (d, f) => f.num(d.fabric_rolls_count)),
  c('activeRolls', 'activeRolls', 'inventory.rolls', Package, 'bg-indigo-50', 'text-indigo-700', '/inventory', (d, f) => f.num(d.active_fabric_rolls_count)),
  c('totalMeters', 'totalMeters', 'inventory.rolls', Layers, 'bg-indigo-50', 'text-indigo-700', '/inventory', (d, f) => f.num(d.total_roll_length_m, 2)),
  c('totalWeightKg', 'totalWeightKg', 'inventory.rolls', Layers, 'bg-indigo-50', 'text-indigo-700', '/inventory', (d, f) => f.num(d.total_roll_weight_kg, 2)),
  { ...c('receiptVouchers', 'receiptVouchers', 'treasury.vouchers', ArrowDownToLine, 'bg-green-50', 'text-green-700', '/bonds/records', (d, f) => f.money(d.receipt_by_currency)), field: 'receipt_by_currency' },
  { ...c('paymentVouchers', 'paymentVouchers', 'treasury.vouchers', ArrowUpFromLine, 'bg-rose-50', 'text-rose-700', '/bonds/records', (d, f) => f.money(d.payment_by_currency)), field: 'payment_by_currency' },
  c('reservationsActive', 'reservationsActive', 'inventory.reservations', ClipboardList, 'bg-violet-50', 'text-violet-700', '/inventory/reservations', (d, f) => f.num(d.reservations_active_count)),
  c('reservationsOverdue', 'reservationsOverdue', 'inventory.reservations', AlertTriangle, 'bg-rose-50', 'text-rose-700', '/inventory/reservations?overdue=1', (d, f) => f.num(d.reservations_overdue_count)),
  c('draftSales', 'draftSales', 'sales.invoices', FileText, 'bg-amber-50', 'text-amber-700', '/invoices/sales?doc=DRAFT', (d, f) => f.num(d.draft_sales_count)),
  o('warehouses', 'inventory.warehouses', '/inventory/warehouses', (d, f) => f.num(d.warehouses_count)),
  o('importBatches', 'inventory.rolls', '/purchases/import-batches', (d, f) => f.num(d.purchase_import_batches_count)),
  o('inventoryMovements', 'inventory.rolls', '/reports', (d, f) => f.num(d.inventory_movements_count)),
  o('vouchers', 'treasury.vouchers', '/bonds/records', (d, f) => f.num(d.vouchers_count)),
  o('returns', 'sales.returns', '/invoices/returns', (d, f) => f.num(d.return_invoices_count)),
  o('transfers', 'inventory.transfers', '/inventory/transfers', (d, f) => f.num(d.transfers_count)),
  c('hrEmployees', 'hrEmployees', ['hr.payroll', 'hr.attendance'], Users, 'bg-sky-50', 'text-sky-700', '/hr/employees', (d, f) => f.num(d.hr_active_employees_count)),
  c('hrPresentToday', 'hrPresentToday', 'hr.attendance', UserCheck, 'bg-emerald-50', 'text-emerald-700', '/hr/attendance', (d, f) => (d.hr_present_today_count == null ? f.noData : f.num(d.hr_present_today_count))),
  c('hrLateToday', 'hrLateToday', 'hr.attendance', Clock, 'bg-amber-50', 'text-amber-700', '/hr/attendance', (d, f) => (d.hr_late_today_count == null ? f.noData : f.num(d.hr_late_today_count))),
  { id: 'panel.cashboxes', kind: 'panel', labelKey: 'cashboxBalances', module: 'treasury.cashboxes', icon: Wallet, path: '/treasury/safes', field: 'total_cash_by_currency' },
  { id: 'panel.damaged', kind: 'panel', labelKey: 'damagedRolls', module: 'inventory.rolls', icon: AlertTriangle, path: '/inventory' },
];
export const WIDGET_BY_ID = new Map(DASHBOARD_WIDGETS.map((w) => [w.id, w]));

export type WidgetPref = { id: string; visible: boolean };
/**
 * يدمج التخطيط المحفوظ مع التعريف الحالي: المحفوظ أولاً بترتيبه والمعرّفات المجهولة تُهمل.
 * المؤشرات التي أُضيفت بعد الحفظ تُلحق ظاهرة لمن لم يخصّص، ومخفيّة لمن خصّص (لا يتغيّر ما اختاره؛ يفعّلها من «تخصيص»).
 */
export function resolveLayout(saved: WidgetPref[] | null | undefined, customized = false): WidgetPref[] {
  const known = new Set(DASHBOARD_WIDGETS.map((w) => w.id));
  const out: WidgetPref[] = [];
  const seen = new Set<string>();
  for (const s of saved ?? []) if (known.has(s.id) && !seen.has(s.id)) { out.push({ id: s.id, visible: s.visible !== false }); seen.add(s.id); }
  for (const w of DASHBOARD_WIDGETS) if (!seen.has(w.id)) out.push({ id: w.id, visible: !customized });
  return out;
}
