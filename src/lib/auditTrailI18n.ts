import { cashboxNameText } from './serverTextTr';
import type { PayMethod } from './vouchers/paymentMeans';
import { payMethodLabel } from './vouchers/voucherMethodDisplay';

type AuditLang = 'ar' | 'tr';

function normLang(lng?: string): AuditLang {
  return String(lng ?? 'ar').toLowerCase().startsWith('tr') ? 'tr' : 'ar';
}

export interface AuditUiStrings {
  modalTitle: (title: string) => string;
  close: string;
  loading: string;
  empty: string;
  loadFailed: string;
  byPrefix: string;
  unregisteredUser: string;
  reasonLabel: string;
  colField: string;
  colBefore: string;
  colAfter: string;
}

export function getAuditUiStrings(lng?: string): AuditUiStrings {
  if (normLang(lng) === 'tr') {
    return {
      modalTitle: (title) => `İşlem Kaydı — ${title}`,
      close: 'Kapat',
      loading: 'Yükleniyor…',
      empty: 'Kayıtlı işlem bulunmuyor.',
      loadFailed: 'İşlem kaydı yüklenemedi',
      byPrefix: 'İşlemi yapan:',
      unregisteredUser: 'Kayıtsız',
      reasonLabel: 'Neden:',
      colField: 'Alan',
      colBefore: 'Önceki Değer',
      colAfter: 'Yeni Değer',
    };
  }
  return {
    modalTitle: (title) => `سجل العمليات — ${title}`,
    close: 'إغلاق',
    loading: 'جارٍ التحميل…',
    empty: 'لا توجد عمليات مسجّلة.',
    loadFailed: 'تعذّر تحميل السجل',
    byPrefix: 'بواسطة:',
    unregisteredUser: 'غير مسجّل',
    reasonLabel: 'السبب:',
    colField: 'الحقل',
    colBefore: 'القيمة السابقة',
    colAfter: 'القيمة الجديدة',
  };
}

const ACTION_LABELS: Record<string, { ar: string; tr: string }> = {
  GL_ACCOUNT_CREATED: { ar: 'إنشاء حساب', tr: 'Hesap oluşturma' },
  GL_ACCOUNT_UPDATED: { ar: 'تعديل حساب', tr: 'Hesap düzenleme' },
  GL_ACCOUNT_ACTIVATED: { ar: 'إعادة تفعيل الحساب', tr: 'Hesabı yeniden etkinleştirme' },
  GL_ACCOUNT_DEACTIVATED: { ar: 'إيقاف الحساب', tr: 'Hesabı devre dışı bırakma' },
  GL_ACCOUNT_DELETED: { ar: 'حذف حساب (بلا حركات)', tr: 'Hesap silme (hareketsiz)' },
  GL_OPERATING_ACCOUNTS_SEEDED: { ar: 'تجهيز الحسابات التشغيلية', tr: 'İşletme hesaplarını hazırlama' },
  CUSTODY_PERSON_CREATED: { ar: 'إضافة شخص مستلم عهد', tr: 'Emanet alıcısı ekleme' },
  CUSTODY_PERSON_UPDATED: { ar: 'تعديل بيانات شخص مستلم عهد', tr: 'Emanet alıcısı bilgilerini düzenleme' },
  CUSTODY_ACCOUNT_CREATED: { ar: 'إنشاء حساب عهدة الشخص', tr: 'Kişi emanet hesabı oluşturma' },
  CUSTODY_DUE_ACCOUNT_CREATED: { ar: 'إنشاء حساب «مستحق لصاحب العهدة»', tr: 'Emanet sahibine borç hesabı oluşturma' },
  CUSTODY_CREATED: { ar: 'إنشاء العهدة', tr: 'Emanet oluşturma' },
  CUSTODY_UPDATED: { ar: 'تعديل بيانات العهدة', tr: 'Emanet bilgilerini düzenleme' },
  CUSTODY_DISBURSED: { ar: 'صرف العهدة (سند صرف)', tr: 'Emanet ödemesi (ödeme fişi)' },
  CUSTODY_RETURNED: { ar: 'إعادة المتبقي (سند قبض)', tr: 'Kalan tutar iadesi (tahsilat fişi)' },
  CUSTODY_MOVEMENT_REVERSED: { ar: 'عكس حركة نقدية', tr: 'Nakit hareketini ters kayıtla iptal etme' },
  CUSTODY_CLOSED: { ar: 'إقفال العهدة', tr: 'Emaneti kapatma' },
  CUSTODY_REOPENED: { ar: 'إعادة فتح العهدة', tr: 'Emaneti yeniden açma' },
  CUSTODY_CANCELLED: { ar: 'إلغاء العهدة', tr: 'Emaneti iptal etme' },
  CUSTODY_ATTACHMENT_ADDED: { ar: 'إرفاق مستند', tr: 'Belge ekleme' },
  CUSTODY_SETTLEMENT_REGISTERED: { ar: 'تسجيل تسوية (مسودة)', tr: 'Mahsup kaydı (taslak)' },
  CUSTODY_SETTLEMENT_APPROVED: { ar: 'اعتماد التسوية', tr: 'Mahsubu onaylama' },
  CUSTODY_SETTLEMENT_CANCELLED: { ar: 'إلغاء مسودة التسوية', tr: 'Mahsup taslağını iptal etme' },
  CUSTODY_SETTLEMENT_REVERSED: { ar: 'عكس التسوية (قيد عكسي)', tr: 'Mahsubu ters kayıtla iptal etme' },
  INTAKE_SLIP_EDITED: { ar: 'تعديل الإرسالية', tr: 'İrsaliye düzenleme' },
  INTAKE_SLIP_VOIDED: { ar: 'إلغاء الإرسالية', tr: 'İrsaliye iptali' },
  INTAKE_SLIP_POSTED_TO_INVOICE: { ar: 'ترحيل الإرسالية إلى فاتورة شراء', tr: 'İrsaliyeyi alış faturasına aktarma' },
  STOCK_CUT_CREATED: { ar: 'تنفيذ القص المخزني', tr: 'Stok kesimi uygulama' },
  STOCK_CUT_EDITED: { ar: 'تعديل إرسالية القص المخزني', tr: 'Stok kesim irsaliyesini düzenleme' },
  STOCK_CUT_VOIDED: { ar: 'إلغاء القص المخزني', tr: 'Stok kesimini iptal etme' },
  INSPECTION_SENT: { ar: 'إرسال إلى الفحص والجودة', tr: 'Kalite kontrole gönderme' },
  INSPECTION_SEND_VOIDED: { ar: 'إلغاء إرسالية الفحص', tr: 'Kontrol irsaliyesini iptal etme' },
  INSPECTION_RECEIVED: { ar: 'استلام الأتواب في قسم الفحص', tr: 'Kontrol bölümünde topları teslim alma' },
  INSPECTION_RESULT_RECORDED: { ar: 'تسجيل نتيجة الفحص', tr: 'Kontrol sonucunu kaydetme' },
  INSPECTION_RESULT_RESET: { ar: 'إلغاء نتيجة فحص للتصحيح', tr: 'Düzeltme için kontrol sonucunu sıfırlama' },
  INSPECTION_RECEIPT_CREATED: { ar: 'إنشاء مسودة الاستلام من الفحص', tr: 'Kontrolden teslim alma taslağı oluşturma' },
  INSPECTION_RECEIPT_EDITED: { ar: 'تعديل مسودة الاستلام من الفحص', tr: 'Kontrolden teslim alma taslağını düzenleme' },
  INSPECTION_RECEIPT_SUBMITTED: { ar: 'إرسال مسودة الاستلام إلى مسؤول المخزون', tr: 'Teslim taslağını depo sorumlusuna gönderme' },
  INSPECTION_RECEIPT_RETURNED: { ar: 'إعادة الإرسالية للتصحيح', tr: 'İrsaliyeyi düzeltme için geri gönderme' },
  INSPECTION_RECEIPT_VERIFIED: { ar: 'التحقق من الأتواب بالمسح', tr: 'Topları barkodla doğrulama' },
  INSPECTION_RECEIPT_APPROVED: { ar: 'اعتماد الاستلام من الفحص', tr: 'Kontrolden teslim almayı onaylama' },
  INSPECTION_PIECE_DECIDED: { ar: 'قرار بشأن جزء معيب', tr: 'Kusurlu parça kararı' },
  INSPECTION_SCRAP_APPROVED: { ar: 'اعتماد الإعدام', tr: 'Hurdaya ayırmayı onaylama' },
  STICKER_PRINTED: { ar: 'طباعة الستيكرات', tr: 'Etiket yazdırma' },
  STICKER_REPRINTED: { ar: 'إعادة طباعة الستيكرات', tr: 'Etiket yeniden yazdırma' },
  VOUCHER_CREATED: { ar: 'إنشاء السند', tr: 'Fiş oluşturma' },
  VOUCHER_UPDATED: { ar: 'تعديل المسودة', tr: 'Taslak düzenleme' },
  VOUCHER_CONFIRMED: { ar: 'اعتماد السند', tr: 'Fiş onaylama' },
  VOUCHER_CANCELLED: { ar: 'إلغاء السند', tr: 'Fiş iptali' },
};

const SYNTHETIC_AR_LABELS_TO_TR: Record<string, string> = Object.fromEntries([
  ...Object.values(ACTION_LABELS).map((v) => [v.ar, v.tr]),
  ['إنشاء إرسالية القص المخزني', 'Stok kesim irsaliyesi oluşturma'],
  ['إجراء على المستند', 'Belge işlemi'],
]);

export function translateAuditAction(action: string | undefined, fallbackLabel: string, lng?: string): string {
  const lang = normLang(lng);
  const key = String(action ?? '').trim().toUpperCase();
  if (key && ACTION_LABELS[key]) {
    return ACTION_LABELS[key][lang];
  }
  if (lang === 'tr') {
    const trimmed = String(fallbackLabel ?? '').trim();
    return SYNTHETIC_AR_LABELS_TO_TR[trimmed] ?? (trimmed || 'Belge işlemi');
  }
  return fallbackLabel || 'إجراء على المستند';
}

const FIELD_LABELS: Record<string, { ar: string; tr: string }> = {
  code: { ar: 'رقم الحساب', tr: 'Hesap kodu' },
  name: { ar: 'الاسم', tr: 'Ad' },
  parentId: { ar: 'الحساب الأب', tr: 'Üst hesap' },
  type: { ar: 'النوع', tr: 'Tür' },
  isPosting: { ar: 'يقبل الترحيل', tr: 'Kayıt yapılabilir' },
  voucherUsable: { ar: 'متاح للسندات', tr: 'Fişlerde kullanılabilir' },
  description: { ar: 'الوصف', tr: 'Açıklama' },
  phone: { ar: 'الهاتف', tr: 'Telefon' },
  isActive: { ar: 'فعّال', tr: 'Aktif' },
  purpose: { ar: 'الغرض', tr: 'Amaç' },
  department: { ar: 'القسم', tr: 'Bölüm' },
  expected: { ar: 'تاريخ التسوية المتوقع', tr: 'Beklenen mahsup tarihi' },
  notes: { ar: 'ملاحظات', tr: 'Notlar' },
  relationType: { ar: 'الصلة بالشركة', tr: 'Şirketle ilişki' },
  movementDate: { ar: 'تاريخ الحركة', tr: 'Hareket tarihi' },
  cutReason: { ar: 'سبب القص', tr: 'Kesim nedeni' },
  supplier: { ar: 'المورد', tr: 'Tedarikçi' },
  warehouse: { ar: 'المستودع', tr: 'Depo' },
  purchaseInvoiceNo: { ar: 'فاتورة الشراء', tr: 'Alış faturası' },
  partyName: { ar: 'الجهة', tr: 'Taraf' },
  partyType: { ar: 'نوع الجهة', tr: 'Taraf türü' },
  amount: { ar: 'المبلغ', tr: 'Tutar' },
  currencyCode: { ar: 'العملة', tr: 'Para birimi' },
  paymentLines: { ar: 'وسائل الدفع', tr: 'Ödeme yöntemleri' },
  status: { ar: 'الحالة', tr: 'Durum' },
  wasStatus: { ar: 'الحالة السابقة', tr: 'Önceki durum' },
  voucherType: { ar: 'نوع السند', tr: 'Fiş türü' },
  paymentMethod: { ar: 'وسيلة الدفع', tr: 'Ödeme yöntemi' },
  voucherDate: { ar: 'تاريخ السند', tr: 'Fiş tarihi' },
  cashboxId: { ar: 'الصندوق', tr: 'Kasa' },
  referenceDocumentNo: { ar: 'المستند المرتبط', tr: 'Bağlı belge' },
};

const AR_FIELD_LABELS_TO_TR: Record<string, string> = Object.fromEntries(
  Object.values(FIELD_LABELS).map((v) => [v.ar, v.tr]),
);

export function translateAuditField(field: string | undefined, fallbackLabel: string, lng?: string): string {
  const lang = normLang(lng);
  const f = String(field ?? '').trim();
  if (f.startsWith('roll:')) {
    const rest = f.slice(5).replace('|', ' — ');
    return lang === 'tr' ? `Top ${rest}` : `التوب ${rest}`;
  }
  if (f && FIELD_LABELS[f]) {
    return FIELD_LABELS[f][lang];
  }
  if (lang === 'tr') {
    const trimmed = String(fallbackLabel ?? '').trim();
    if (trimmed.startsWith('التوب ')) return `Top ${trimmed.slice(6)}`;
    return AR_FIELD_LABELS_TO_TR[trimmed] ?? (trimmed || f);
  }
  return fallbackLabel || f;
}

const KNOWN_VALUES: Record<string, { ar: string; tr: string }> = {
  نعم: { ar: 'نعم', tr: 'Evet' },
  لا: { ar: 'لا', tr: 'Hayır' },
  TRUE: { ar: 'نعم', tr: 'Evet' },
  FALSE: { ar: 'لا', tr: 'Hayır' },
  DRAFT: { ar: 'مسودة', tr: 'Taslak' },
  CONFIRMED: { ar: 'مُرحل', tr: 'Onaylandı' },
  CANCELLED: { ar: 'ملغى', tr: 'İptal edildi' },
  VOID: { ar: 'ملغى', tr: 'İptal edildi' },
  OPEN: { ar: 'مفتوحة', tr: 'Açık' },
  CLOSED: { ar: 'مقفلة', tr: 'Kapalı' },
  RECEIPT: { ar: 'قبض', tr: 'Tahsilat' },
  PAYMENT: { ar: 'دفع', tr: 'Ödeme' },
  CASH: { ar: 'نقدي', tr: 'Nakit' },
  BANK: { ar: 'حوالة بنكية', tr: 'Banka havalesi' },
  TRANSFER: { ar: 'حوالة بنكية', tr: 'Banka havalesi' },
  BANK_TRANSFER: { ar: 'حوالة بنكية', tr: 'Banka havalesi' },
  INSTAPAY: { ar: 'إنستا باي', tr: 'InstaPay' },
  WALLET: { ar: 'محفظة', tr: 'Cüzdan' },
  CHECK: { ar: 'شيك', tr: 'Çek' },
  OTHER: { ar: 'أخرى', tr: 'Diğer' },
  INVOICE_PAYMENT: { ar: 'دفعة / تسوية فاتورة', tr: 'Fatura Ödemesi / Tahsilatı' },
  ADVANCE: { ar: 'عربون / دفعة مقدمة', tr: 'Kapora / Avans' },
  ADVANCE_REFUND: { ar: 'رد عربون', tr: 'Kapora İadesi' },
  COMPENSATION: { ar: 'تعويض / عطل وضرر', tr: 'Tazminat / Hasar' },
  CUSTOMER: { ar: 'عميل', tr: 'Müşteri' },
  SUPPLIER: { ar: 'مورد', tr: 'Tedarikçi' },
  PARTNER: { ar: 'شريك', tr: 'Ortak' },
  EMPLOYEE: { ar: 'موظف', tr: 'Çalışan' },
  EXTERNAL: { ar: 'خارجي', tr: 'Harici' },
  GL_ACCOUNT: { ar: 'حساب محاسبي', tr: 'Muhasebe Hesabı' },
  ASSET: { ar: 'أصل', tr: 'Varlık' },
  LIABILITY: { ar: 'التزام', tr: 'Yükümlülük' },
  EQUITY: { ar: 'حقوق ملكية', tr: 'Özkaynak' },
  REVENUE: { ar: 'إيراد', tr: 'Gelir' },
  EXPENSE: { ar: 'مصروف', tr: 'Gider' },
};

const ENUM_FIELDS = new Set([
  'status',
  'wasStatus',
  'voucherType',
  'paymentMethod',
  'purpose',
  'partyType',
  'type',
  'relationType',
  'isPosting',
  'voucherUsable',
  'isActive',
]);

export function translateAuditScalarValue(field: string | undefined, value: string, lng?: string): string {
  const lang = normLang(lng);
  const trimmed = String(value ?? '').trim();
  if (!trimmed || trimmed === '—') return '—';
  if (trimmed === 'نعم' || trimmed === 'لا') return KNOWN_VALUES[trimmed][lang];
  if (!field || ENUM_FIELDS.has(field)) {
    const upper = trimmed.toUpperCase();
    if (KNOWN_VALUES[upper]) return KNOWN_VALUES[upper][lang];
  }
  return value;
}

interface RawAuditPaymentLine {
  method?: string | null;
  channel?: string | null;
  cashbox?: string | null;
  amount?: number | string | null;
  currencyCode?: string | null;
  checkNo?: string | null;
  reference?: string | null;
  date?: string | null;
}

function resolveAuditLineMethod(item: RawAuditPaymentLine): PayMethod {
  const ch = String(item.channel ?? '').trim().toUpperCase();
  const pm = String(item.method ?? '').trim().toUpperCase();
  if (pm === 'CHECK' || pm === 'CHEQUE' || item.checkNo) return 'CHECK';
  if (ch === 'INSTAPAY' || pm === 'INSTAPAY') return 'INSTAPAY';
  if (pm === 'WALLET') return 'WALLET';
  if (pm === 'BANK' || pm === 'TRANSFER' || pm === 'BANK_TRANSFER') return 'BANK';
  return 'CASH';
}

export function formatAuditPaymentLines(rawList: unknown, lng?: string): string {
  const lang = normLang(lng);
  if (!Array.isArray(rawList) || rawList.length === 0) return '—';
  return (rawList as RawAuditPaymentLine[])
    .map((item) => {
      const m = resolveAuditLineMethod(item);
      const mLabel = payMethodLabel(m, lang);
      const box = item.cashbox ? cashboxNameText(String(item.cashbox)) : '';
      const amtNum = Number(item.amount ?? 0);
      const amtStr = `${amtNum.toFixed(2)} ${String(item.currencyCode ?? '').trim()}`.trim();
      const chkStr = item.checkNo ? (lang === 'tr' ? `Çek ${item.checkNo}` : `شيك ${item.checkNo}`) : '';
      const refStr = item.reference ? String(item.reference).trim() : '';
      const dtStr = item.date ? String(item.date).slice(0, 10) : '';
      return [mLabel, box, amtStr, chkStr, refStr, dtStr].filter(Boolean).join(' · ');
    })
    .join('\n');
}

export function translateAuditChangePair(
  change: { field?: string; before: string; after: string; raw?: { before: unknown; after: unknown } },
  lng?: string,
): { before: string; after: string } {
  if (change.field === 'paymentLines' && change.raw) {
    return {
      before: formatAuditPaymentLines(change.raw.before, lng),
      after: formatAuditPaymentLines(change.raw.after, lng),
    };
  }
  return {
    before: translateAuditScalarValue(change.field, change.before, lng),
    after: translateAuditScalarValue(change.field, change.after, lng),
  };
}

const SUMMARY_PREFIX_AR_TO_TR: Array<[string, string]> = [
  ['العهدة:', 'Emanet:'],
  ['التسوية:', 'Mahsup:'],
  ['السند:', 'Fiş:'],
  ['الإجمالي:', 'Toplam:'],
  ['المبلغ:', 'Tutar:'],
  ['المستحق للموظف:', 'Çalışana Ödenecek:'],
  ['العملة:', 'Para Birimi:'],
  ['الرقم:', 'Kod:'],
  ['الاسم:', 'Ad:'],
  ['السبب:', 'Neden:'],
  ['تاريخ الحركة:', 'Hareket Tarihi:'],
];

export function translateAuditSummary(summary: string | null | undefined, lng?: string): string {
  const raw = String(summary ?? '').trim();
  if (!raw || normLang(lng) !== 'tr') return raw;
  return raw
    .split(' — ')
    .map((segment) => {
      const s = segment.trim();
      for (const [arPrefix, trPrefix] of SUMMARY_PREFIX_AR_TO_TR) {
        if (s.startsWith(arPrefix)) {
          return `${trPrefix}${s.slice(arPrefix.length)}`;
        }
      }
      return s;
    })
    .join(' — ');
}

const NOTE_AR_TO_TR: Record<string, string> = {
  'سند سابق لتفعيل سجل العمليات: المستخدم غير مسجّل لبعض الإجراءات.':
    'İşlem kaydı etkinleştirilmeden önceki fiş: bazı işlemler için kullanıcı kayıtlı değil.',
};

export function translateAuditNote(note: string | null | undefined, lng?: string): string | null {
  if (!note) return null;
  const trimmed = note.trim();
  if (!trimmed) return null;
  if (normLang(lng) === 'tr' && NOTE_AR_TO_TR[trimmed]) {
    return NOTE_AR_TO_TR[trimmed];
  }
  return trimmed;
}
