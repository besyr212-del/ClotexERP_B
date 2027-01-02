import { useTranslation } from 'react-i18next';
import { usePermissions } from '../../hooks/usePermissions';
import { canViewModule } from '../../lib/permissionNav';
import { fmtMoney } from '../../lib/accountsExport';

/** أنواع العمليات المقترحة حسب طبيعة الحساب المحاسبي المختار (تُدرج في بيان السند؛ لا تفرض «دفعة/تسوية فاتورة»). */
export const GL_OPS: Record<'PAYMENT' | 'RECEIPT', Record<string, string[]>> = {
  PAYMENT: {
    EXPENSE: ['سداد مصروف', 'مصروف مدفوع مقدماً', 'مصروف حكومي/رسوم'],
    ASSET: ['إيداع / دفعة لحساب أصل', 'تأمين مدفوع', 'سلفة / مبلغ مستحق على جهة'],
    LIABILITY: ['سداد التزام', 'سداد مستحق (مثل مستحق عهدة)', 'تسوية حساب دائن'],
    REVENUE: ['رد إيراد / تصحيح'],
    EQUITY: ['حركة حقوق ملكية'],
    _: ['عملية على حساب محاسبي'],
  },
  RECEIPT: {
    REVENUE: ['إيراد آخر', 'استرداد / إيراد متنوع'],
    ASSET: ['استرداد مبلغ من حساب أصل', 'استرداد تأمين'],
    LIABILITY: ['قبض مبلغ مستحق للغير', 'حساب دائن مقبوض'],
    EXPENSE: ['استرداد مصروف'],
    EQUITY: ['حركة حقوق ملكية'],
    _: ['عملية على حساب محاسبي'],
  },
};

const GL_OP_TR: Record<string, string> = {
  'سداد مصروف': 'Gider Ödemesi',
  'مصروف مدفوع مقدماً': 'Peşin Ödenen Gider',
  'مصروف حكومي/رسوم': 'Resmi Gider / Harçlar',
  'إيداع / دفعة لحساب أصل': 'Varlık Hesabına Yatırma / Ödeme',
  'تأمين مدفوع': 'Ödenen Depozito / Teminat',
  'سلفة / مبلغ مستحق على جهة': 'Avans / Taraftan Alacak',
  'سداد التزام': 'Yükümlülük Ödemesi',
  'سداد مستحق (مثل مستحق عهدة)': 'Tahakkuk Ödemesi (örn. Emanet Alacağı)',
  'تسوية حساب دائن': 'Alacaklı Hesap Mutabakatı',
  'رد إيراد / تصحيح': 'Gelir İadesi / Düzeltme',
  'حركة حقوق ملكية': 'Özkaynak Hareketi',
  'عملية على حساب محاسبي': 'Muhasebe Hesabı İşlemi',
  'إيراد آخر': 'Diğer Gelir',
  'استرداد / إيراد متنوع': 'İade / Çeşitli Gelir',
  'استرداد مبلغ من حساب أصل': 'Varlık Hesabından Tahsilat',
  'استرداد تأمين': 'Depozito / Teminat İadesi',
  'قبض مبلغ مستحق للغير': 'Üçüncü Taraf Adına Tahsilat',
  'حساب دائن مقبوض': 'Tahsil Edilen Alacaklı Hesap',
  'استرداد مصروف': 'Gider İadesi',
};

/**
 * لوحة سند «حساب محاسبي»: وصف الشاشة، نوع العملية حسب الحساب، اسم الدافع/المستفيد للتوثيق فقط (لا يقوم مقام الحساب)،
 * والأثر المحاسبي المتوقع قبل الاعتماد (لمن يملك صلاحية عرض الحسابات).
 */
export function GlVoucherPanel({ kind, accountType, accountLabel, cashboxName, amount, currency, op, onOp, who, onWho }: {
  kind: 'PAYMENT' | 'RECEIPT'; accountType: string; accountLabel: string; cashboxName: string; amount: number; currency: string;
  op: string; onOp: (v: string) => void; who: string; onWho: (v: string) => void;
}) {
  const { t, i18n } = useTranslation('voucherForm');
  const isTr = i18n.language.startsWith('tr');
  const { user } = usePermissions();
  const canSeeEffect = canViewModule(user, 'finance.accounts') || canViewModule(user, 'finance.account_balances') || canViewModule(user, 'finance.direct_accounts');
  const ops = GL_OPS[kind][accountType] ?? GL_OPS[kind]._;
  const pay = kind === 'PAYMENT';
  const valid = !!accountLabel && amount > 0;
  return (
    <div className="space-y-3 md:col-span-2" data-testid="gl-voucher-panel">
      <div className="text-xs bg-indigo-50 border border-indigo-100 rounded-lg p-2.5 text-indigo-900">
        {pay ? t('glPanel.paymentBanner') : t('glPanel.receiptBanner')}
      </div>
      <div className="grid md:grid-cols-2 gap-3">
        <div className="space-y-1"><label className="block text-sm font-medium text-slate-700">{t('glPanel.opTypeLabel')}</label>
          <select value={op} onChange={(e) => onOp(e.target.value)} className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg" data-testid="gl-op">
            <option value="">{t('glPanel.opPlaceholder')}</option>{ops.map((o) => <option key={o} value={o}>{isTr ? (GL_OP_TR[o] ?? o) : o}</option>)}
          </select></div>
        <div className="space-y-1"><label className="block text-sm font-medium text-slate-700">{pay ? t('glPanel.beneficiaryDocLabel') : t('glPanel.payerDocLabel')}</label>
          <input value={who} onChange={(e) => onWho(e.target.value)} className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg" /></div>
      </div>
      {canSeeEffect && (
        <div className="border border-slate-200 rounded-lg overflow-hidden text-sm" data-testid="gl-effect">
          <div className="bg-slate-100 px-3 py-1.5 font-bold text-xs">{t('glPanel.effectTitle')}</div>
          {!valid ? <div className="p-3 text-xs text-slate-500">{t('glPanel.effectEmpty')}</div> : (
            <table className="w-full text-xs"><thead><tr className="bg-slate-50"><th className="p-1.5 text-right">{t('glPanel.colAccount')}</th><th className="p-1.5 text-right">{t('glPanel.colDebit')}</th><th className="p-1.5 text-right">{t('glPanel.colCredit')}</th></tr></thead>
              <tbody>
                <tr className="border-t"><td className="p-1.5">{pay ? accountLabel : (cashboxName || t('glPanel.cashboxFallback'))}</td><td className="p-1.5 tabular-nums" dir="ltr">{fmtMoney(amount)} {currency}</td><td className="p-1.5" /></tr>
                <tr className="border-t"><td className="p-1.5">{pay ? (cashboxName || t('glPanel.cashboxFallback')) : accountLabel}</td><td className="p-1.5" /><td className="p-1.5 tabular-nums" dir="ltr">{fmtMoney(amount)} {currency}</td></tr>
              </tbody></table>
          )}
        </div>
      )}
    </div>
  );
}
