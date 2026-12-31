import i18n from '../../i18n/config';

/** ما يكتبه الخادم بالعربية في نوع الحركة وحالة الشيك. الأطول أولاً كي لا يُترجم جزء من عبارة. */
const TR: Array<[string, string]> = [
  ['فاتورة مبيعات', 'Satış faturası'],
  ['فاتورة مورد', 'Tedarikçi faturası'],
  ['بانتظار التسعير', 'fiyat bekliyor'],
  ['قص توب', 'Top kesimi'],
  ['إرسالية', 'irsaliye'],
  ['عكس تعويض مصنعية', 'Fason tazminatı iptali'],
  ['تسوية فاتورة مصنعية', 'Fason faturası düzeltmesi'],
  ['عكس فاتورة مصنعية', 'Fason faturası iptali'],
  ['شيك مظهّر مرتجع — إعادة الذمة', 'İade edilen ciro çeki — borç geri alındı'],
  ['رسم ارتجاع شيك', 'Çek iade masrafı'],
  ['قيد التحصيل (مودع بالبنك)', 'tahsilde (bankada)'],
  ['قيد التحصيل (مستلم)', 'tahsilde (elimizde)'],
  ['دفعة / تسوية فاتورة', 'ödeme / fatura kapama'],
  ['سند دفع للعميل', 'Müşteriye ödeme'],
  ['سند قبض من المورد', 'Tedarikçiden tahsilat'],
  ['تعويض / عطل وضرر', 'tazminat / hasar'],
  ['عكس تسوية عهدة', 'Emanet kapama iptali'],
  ['صادر قيد الصرف', 'ödeme bekliyor'],
  ['تسوية عهدة', 'Emanet kapama'],
  ['تسوية فاتورة', 'Fatura düzeltmesi'],
  ['فاتورة مصنعية', 'Fason faturası'],
  ['تعويض مصنعية', 'Fason tazminatı'],
  ['رصيد افتتاحي', 'Devir bakiyesi'],
  ['فاتورة شراء', 'Alış faturası'],
  ['فاتورة بيع', 'Satış faturası'],
  ['مرتجع شراء', 'Alış iadesi'],
  ['مرتجع بيع', 'Satış iadesi'],
  ['تحصيل شيك', 'Çek tahsilatı'],
  ['شيك مرتجع', 'İade edilen çek'],
  ['شيك رقم', 'çek no'],
  ['حسم عميل', 'Müşteri iskontosu'],
  ['قيد يدوي', 'Elle girilen kayıt'],
  ['قيد مالي', 'Muhasebe kaydı'],
  ['رد عربون', 'kapora iadesi'],
  ['سند قبض', 'Tahsilat makbuzu'],
  ['سند دفع', 'Ödeme makbuzu'],
  ['ما يعادل', 'karşılığı'],
  ['المستفيد', 'lehtar'],
  ['استحقاق', 'vade'],
  ['القيمة', 'tutar'],
  ['بسعر', 'kur'],
  ['محصَّل', 'tahsil edildi'],
  ['مرتجع', 'iade'],
  ['عربون', 'kapora'],
  ['أخرى', 'diğer'],
  ['تسوية', 'Düzeltme'],
  ['فاتورة', 'Fatura'],
  ['الهاتف', 'Telefon'],
  ['العنوان', 'Adres'],
  ['الاسم', 'Ad'],
  ['البنك', 'Banka'],
  ['ثوب', 'top'],
  ['توب', 'top'],
  ['آجل', 'vadeli'],
  ['قبض', 'Tahsilat'],
  ['صرف', 'Ödeme'],
  ['متر', 'metre'],
  ['يارد', 'yarda'],
  ['كغ', 'kg'],
  [' م', ' m'],
];

/** نوع الحركة كما يُعرض: بلغة الواجهة، وبلا قيمة الشيك أو مبلغ التحويل حين تُخفى المبالغ. */
export function statementTypeLabel(label: string, hideAmounts = false): string {
  let text = String(label ?? '');
  if (hideAmounts) text = text.replace(/ — ما يعادل [\d.,]+ \S+ بسعر [\d.,]+/g, '').replace(/ \/ القيمة [\d.,]+ [A-Z]{3}/g, '');
  if (i18n.language !== 'tr') return text;
  return TR.reduce((out, [ar, tr]) => out.split(ar).join(tr), text).replace(/،/g, ',');
}

/** النوع وحده («سند قبض — دفعة»)، وتفصيل الشيك لخانة البيان كي لا يتمدد السطر عمودياً. */
export function splitTypeLabel(label: string, hideAmounts = false): { type: string; cheque: string } {
  const [type, ...cheque] = String(label ?? '').split(' — شيك رقم');
  return { type: statementTypeLabel(type, hideAmounts), cheque: cheque.length ? statementTypeLabel(`شيك رقم${cheque.join(' — شيك رقم')}`, hideAmounts) : '' };
}
