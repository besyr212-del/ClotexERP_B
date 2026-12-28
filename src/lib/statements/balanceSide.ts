import i18n from '../../i18n/config';
import { arAccountingCreditSide, arAccountingDebitSide } from '../i18n/arTerminology';

/** جهة الرصيد بالكلمات بجانب الرقم (العميل: موجب = مدين. المورد: موجب = دائن له)، فلا تُقرأ إشارة سالبة بمعنى مختلف بين شاشة وأخرى. */
export function balanceSideLabel(kind: 'customer' | 'supplier', value: number): string {
  if (Math.abs(value) < 0.005) return '';
  if (kind === 'customer') return value > 0 ? arAccountingDebitSide() : arAccountingCreditSide();
  return i18n.t(value > 0 ? 'accountStatement.creditToSupplier' : 'accountStatement.debitToUs', { ns: 'terminology' });
}
