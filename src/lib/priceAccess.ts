import type { AuthUser } from './api/authApi';

/**
 * حق التسعير/الاطلاع على الأرقام المالية لفواتير بيع/شراء (يطابق canPrice بالخادم):
 * المدير دائماً؛ بوضع «مخصّص» من مُنح «تسعير» أو «اعتماد» للوحدة؛ وبوضع الدور المحاسب والمدير التشغيلي فقط.
 * الحماية الفعلية بالخادم (يخفي الأرقام ويحفظ مسودة بلا أسعار)؛ هذا لإخفاء الأعمدة وتبديل الأزرار.
 */
export function canPriceUser(user: Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'> | null | undefined, module: string): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.permMode === 'CUSTOM') {
    const m = user.permMatrix ?? [];
    return m.includes(`p:${module}.price`) || m.includes(`p:${module}.approve`);
  }
  return user.role === 'accountant' || user.role === 'manager';
}

/** اعتماد عملية (إهلاك مادي…) — يطابق canApprove بالخادم. */
export function canApproveUser(user: Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'> | null | undefined, module: string): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.permMode === 'CUSTOM') return (user.permMatrix ?? []).includes(`p:${module}.approve`);
  return user.role === 'accountant' || user.role === 'manager';
}

/** إلغاء/حذف ضمن قسم: مسارات الإلغاء على الخادم تُفحص بإجراء delete. */
export function canDeleteUser(user: Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'> | null | undefined, module: string): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.permMode === 'CUSTOM') return (user.permMatrix ?? []).includes(`p:${module}.delete`);
  return user.role === 'accountant' || user.role === 'manager';
}

/** تعديل مباشر بلا إذن (يطابق canEditDirect بالخادم): مدير/محاسب/مدير تشغيلي بالدور؛ وبالمصفوفة من مُنح «تعديل». */
export function canEditDirectUser(user: Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'> | null | undefined, module: string): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.permMode === 'CUSTOM') return (user.permMatrix ?? []).includes(`p:${module}.edit`);
  return user.role === 'accountant' || user.role === 'manager';
}

/** الاطلاع على الأمور المالية لطرف (كشف حساب/أرصدة) — يطابق canSeeFinance بالخادم. */
export function canSeeFinanceUser(user: Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'> | null | undefined, module: string): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.permMode === 'CUSTOM') return (user.permMatrix ?? []).includes(`p:${module}.costView`);
  return user.role === 'accountant' || user.role === 'manager';
}

/** «عرض المعلومات المالية للعملاء» — صلاحية مستقلة (المحاسب افتراضياً؛ أمين المستودع لا). الخادم هو المرجع الفعلي. */
export function canSeeCustomerFinanceUser(user: Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'> | null | undefined): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.permMode === 'CUSTOM') return (user.permMatrix ?? []).includes('p:customers.finance.view');
  return user.role === 'accountant' || user.role === 'manager';
}

/**
 * الاطلاع على تكلفة وأسعار شراء الأتواب (يطابق canSeeInventoryCost بالخادم حرفياً).
 * يُستخدم لإخفاء شارات/فلتر «بلا تكلفة» وتفاصيل التكلفة في نافذة «تفسير الرقم».
 */
export function canSeeInventoryCostUser(user: Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'> | null | undefined): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'viewer') return false;
  if (user.permMode !== 'CUSTOM') return user.role === 'accountant' || user.role === 'manager';
  const m = user.permMatrix ?? [];
  return m.some((code) =>
    code.startsWith('p:accounting.')
    || code.startsWith('p:treasury.')
    || code === 'p:purchases.invoices.price'
    || code === 'p:purchases.invoices.approve'
    || code === 'p:reports.finance.view'
    || code === 'p:inventory.cost.view',
  );
}

/** مبالغ المرتجع؛ وسعر مرتجع الشراء هو تكلفة الشراء فيلزمه حق رؤية التكلفة أيضاً (يطابق seesReturnMoney بالخادم). */
export function canSeeReturnMoneyUser(user: Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'> | null | undefined, returnType: 'SALES_RETURN' | 'PURCHASE_RETURN'): boolean {
  return canPriceUser(user, 'sales.returns') && (returnType === 'SALES_RETURN' || canSeeInventoryCostUser(user));
}
