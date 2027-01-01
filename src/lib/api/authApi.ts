import { clearNavState } from '../navState';
import { invalidateBranchCurrencySession } from '../branchCurrencySession';
import { apiFetch, setStoredToken } from './client';
import { setBranchPrintInfo, type BranchPrintInfo } from '../printing/branchPrintInfo';

export type AuthUser = {
  id: string;
  username: string;
  fullName: string | null;
  /** الحساب النشط حالياً (قد يختلف عن homeCompanyId بعد تبديل حساب). */
  companyId: string;
  companyCode: string;
  companyName: string;
  /** لغة الواجهة الافتراضية للفرع الحالي (سوريا=ar، تركيا=tr) — تُطبَّق تلقائياً ما لم يبدّل المستخدم يدوياً. */
  companyDefaultLanguage: 'ar' | 'tr';
  /** العملة الافتراضية للمعاملات المالية بالفرع الحالي (مصر=EGP) — قيمة ابتدائية للنماذج، وتغييرها يدوياً مسموح. USD إن لم تُضبط. */
  companyDefaultCurrency: string;
  /** عنوان/هاتف الفرع لترويسة وتذييل المطبوعات (فارغ = القيم الافتراضية). */
  branchPrint?: BranchPrintInfo;
  /** حساب المستخدم الأصلي في قاعدة البيانات — لا يتغيّر بتبديل الحساب. */
  homeCompanyId: string;
  role: string;
  permissions: string[];
  /** وضع الصلاحيات: ROLE حسب الدور، CUSTOM مصفوفة مخصّصة بصلاحيات تفصيلية. */
  permMode?: 'ROLE' | 'CUSTOM';
  /** أكواد المصفوفة الممنوحة (للوضع CUSTOM) بصيغة p:module.action. */
  permMatrix?: string[];
  /** مدير منصة clotex نفسه — منفصل عن "أدمن" أي شركة عميل. */
  isPlatformAdmin: boolean;
};

export type LoginResponse = {
  ok: true;
  token: string;
  user: AuthUser;
};

export type MeResponse = {
  ok: true;
  user: AuthUser;
};

export type PublicCompanyOption = { id: string; code: string; name: string };

/** بلا مصادقة — قائمة الفروع (سوريا/تركيا) لعرضها بشاشة تسجيل الدخول قبل إدخال بيانات الاعتماد. */
export async function listPublicCompanies(): Promise<PublicCompanyOption[]> {
  const data = await apiFetch<{ ok: boolean; data: PublicCompanyOption[] }>('/api/companies/public', {
    skipAuth: true,
  });
  return data.data;
}

export async function loginApi(username: string, password: string, companyId?: string): Promise<LoginResponse> {
  const data = await apiFetch<LoginResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password, companyId }),
    skipAuth: true,
  });
  if (data.token) {
    setStoredToken(data.token);
  }
  invalidateBranchCurrencySession();
  clearNavState();
  setBranchPrintInfo(data.user?.branchPrint);
  return data;
}

export async function logoutApi(): Promise<void> {
  try {
    await apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST', skipAuth: true });
  } finally {
    setStoredToken(null);
    invalidateBranchCurrencySession();
    clearNavState();
  }
}

export async function fetchMe(): Promise<AuthUser> {
  const data = await apiFetch<MeResponse>('/api/auth/me');
  setBranchPrintInfo(data.user.branchPrint);
  return data.user;
}

/** لمدير المنصة فقط: يُصدر توكناً جديداً لمشاهدة/العمل ضمن حساب آخر. */
export async function switchCompanyApi(companyId: string): Promise<AuthUser> {
  const data = await apiFetch<LoginResponse>('/api/auth/switch-company', {
    method: 'POST',
    body: JSON.stringify({ companyId }),
  });
  if (data.token) {
    setStoredToken(data.token);
  }
  invalidateBranchCurrencySession();
  clearNavState();
  setBranchPrintInfo(data.user.branchPrint);
  return data.user;
}

/** يُبقي الجلسة ظاهرة في «الأجهزة النشطة» أثناء بقاء المستخدم داخل النظام */
export async function pingSessionPresence(): Promise<void> {
  await apiFetch<{ ok: boolean }>('/api/auth/presence');
}
