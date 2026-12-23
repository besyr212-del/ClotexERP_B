import { permissionCode, type ActionKey } from './permissionCatalog.js';

type U = { role?: string; customPerms?: boolean; matrix?: string[] } | undefined;
const roleFin = (u: U) => u?.role === 'admin' || u?.role === 'accountant';
/** وضع «مخصّص»: تُقرأ الصلاحية من مصفوفة المستخدم (يفرضها الحارس المركزي أيضاً)؛ وضع الدور: المحاسب والمدير فقط. */
const can = (u: U, module: string, action: ActionKey) => (u?.customPerms ? !!u.matrix?.includes(permissionCode(module, action)) : roleFin(u));

/** إدارة دليل الخدمات والتصنيفات وربط خدمات الموردين: صلاحية مستقلة عن استخدام الخدمات (اختيارها وتسجيل المنفَّذ). */
export const canManageCatalog = (u: U) => can(u, 'external.service_catalog', 'edit');
/** الاطلاع على التكاليف والمبالغ والفوترة. */
export const canSeeFinancial = (u: U) => can(u, 'external.billing', 'view');
/** أسعار خدمات المورد: صلاحية مالية مستقلة. */
export const canPrices = (u: U, action: 'view' | 'create') => can(u, 'external.prices', action);
/** تعديل نوع الخدمة محاسبياً أو إضافة خدمة ناقصة بعد الاستلام: صلاحية «تعديل» على مصنعيات بانتظار التسعير (يفرضها الخادم). */
export const canEditBilling = (u: U) => can(u, 'external.billing', 'edit');
/** إصدار/ترحيل فاتورة خدمات (بما فيها الفاتورة التكميلية): صلاحية «إنشاء» أو «اعتماد» على الفوترة. */
export const canCreateBillingInvoice = (u: U) => can(u, 'external.billing', 'create') || can(u, 'external.billing', 'approve');
/** تعديل فاتورة مصنعية معتمدة بقيد تسوية (صلاحية مستقلة). */
export const canReviseServiceInvoice = (u: U) => can(u, 'external.invoice_edit', 'edit');
/** إلغاء/استعادة خدمة داخل فاتورة مصنعية معتمدة (صلاحية مستقلة). */
export const canCancelInvoiceService = (u: U) => can(u, 'external.service_cancel', 'edit');
