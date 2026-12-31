import i18n from '../i18n/config';

/**
 * نصوص يكتبها الخادم بالعربية (أسباب منع تعطيل/تفعيل التوب، وإشعارات الحجوزات) تُعرض بالتركية عند اختيارها.
 * العربية تبقى كما هي، وأي نص غير معروف (مثل سبب كتبه المستخدم) يُعرض كما كُتب.
 */
const isTr = () => (i18n.language ?? '').startsWith('tr');

const ROLL_REASONS: Record<string, string> = {
  'مرتبط بفاتورة بيع': 'Satış faturasına bağlı',
  'مرتبط بفاتورة شراء': 'Alış faturasına bağlı',
  'مرتبط بحجز طلبية': 'Sipariş rezervasyonuna bağlı',
  'مرتبط بحجز بضاعة': 'Mal rezervasyonuna bağlı',
  'مرتبط بتحويل مخزني': 'Depo transferine bağlı',
  'مرتبط بسند هالك أو إتلاف': 'Fire veya imha fişine bağlı',
  'مرتبط بإرسالية إدخال': 'Giriş irsaliyesine bağlı',
  'مرتبط بمهمة مصنعية خارجية': 'Dış fason işine bağlı',
  'مرتبط باستلام مصنعية خارجية': 'Dış fason teslim alımına bağlı',
  'مرتبط بخدمة مصنعية خارجية': 'Dış fason hizmetine bağlı',
  'مرتبط بفوترة خدمة مصنعية': 'Fason hizmet faturasına bağlı',
  'مرتبط بتحميل تكلفة خدمة مصنعية': 'Fason hizmet maliyet yüklemesine bağlı',
  'مرتبط بتسوية تكلفة مصنعية': 'Fason maliyet düzeltmesine bağlı',
  'مرتبط بتعويض إعادة تصنيع': 'Yeniden üretim telafisine bağlı',
  'مرتبط بسجل قص أتواب': 'Top kesim kaydına bağlı',
  'مرتبط بإرسالية قص مخزني': 'Depo kesim irsaliyesine bağlı',
  'مرتبط بإرسالية فحص وجودة': 'Kalite kontrol irsaliyesine bağlı',
  'مرتبط بنتيجة فحص وجودة': 'Kalite kontrol sonucuna bağlı',
  'مرتبط بخام طلبية': 'Sipariş ham kumaşına bağlı',
  'مرتبط بتوزيع تكلفة تصنيع': 'Üretim maliyeti dağıtımına bağlı',
  'مرتبط بتكلفة إدارية لبند بيع': 'Satış kalemi idari maliyetine bağlı',
  'مرتبط بمسح جرد مخزني': 'Depo sayım okutmasına bağlı',
  'توب أصل لقطعة مقصوصة': 'Kesilmiş bir parçanın ana topu',
  'يحتوي على تكلفة مسجلة': 'Kayıtlı maliyeti var',
  'مرتبط برقم فاتورة شراء': 'Alış faturası numarasına bağlı',
  'مرتبط بمورد': 'Tedarikçiye bağlı',
  'مرتبط بعملية إدخال': 'Giriş işlemine bağlı',
  'التوب ليس في حالة «غير فعّال»': 'Top «pasif» durumda değil',
  'طول/وزن التوب يساوي صفراً — لا يمكن إعادة تفعيله': 'Topun uzunluğu/ağırlığı sıfır — yeniden etkinleştirilemez',
  'باركود التوب مؤرشف (~VOID~) ولا يمكن إعادة تفعيله مباشرة': 'Topun barkodu arşivlenmiş (~VOID~), doğrudan yeniden etkinleştirilemez',
  'يوجد توب فعّال آخر يحمل الباركود نفسه داخل الفرع': 'Şubede aynı barkodu taşıyan başka bir aktif top var',
  'الخامة المرتبطة معطّلة أو غير موجودة': 'Bağlı kumaş pasif veya mevcut değil',
  'المستودع المرتبط معطّل أو غير موجود': 'Bağlı depo pasif veya mevcut değil',
  'لا يمكن تحويل ثوب مباع إلى متاح مباشرة. يجب إنشاء إذن إرجاع أولاً.': 'Satılmış top doğrudan müsait duruma alınamaz. Önce iade fişi oluşturulmalıdır.',
};
const MOVEMENTS: Record<string, string> = {
  'بيع': 'Satış', 'حجز': 'Rezervasyon', 'فك حجز': 'Rezervasyon kaldırma', 'تحويل صادر': 'Giden transfer', 'تحويل وارد': 'Gelen transfer',
  'إرسال مصنعية خارجية': 'Dış fasona gönderim', 'استلام مصنعية خارجية': 'Dış fasondan teslim alma', 'قص': 'Kesim', 'مرتجع': 'İade',
  'استلام شراء': 'Alış teslim alımı', 'تالف/هالك': 'Hasarlı/fire', 'تسوية مخزنية': 'Stok düzeltmesi', 'إنتاج داخلي': 'İç üretim',
  'نقل موقع': 'Konum değişikliği', 'إدخال يدوي': 'Manuel giriş', 'رصيد افتتاحي غير مستورد': 'İçe aktarılmamış açılış bakiyesi', 'تغيير حالة سابق': 'Önceki durum değişikliği',
};
const STATUSES: Record<string, string> = {
  'متاح': 'Müsait', 'محجوز': 'Rezerve', 'مباع': 'Satıldı', 'تالف': 'Hasarlı', 'محوّل': 'Transfer edildi',
  'معطّل مسبقاً': 'Zaten pasif', 'قيد المصنعية الخارجية': 'Dış fasonda',
};
const movements = (list: string) => list.split('، ').map((m) => MOVEMENTS[m] ?? m).join(', ');

export function rollReasonText(reason: string): string {
  if (!isTr()) return reason;
  if (ROLL_REASONS[reason]) return ROLL_REASONS[reason];
  let m = /^عليه حركات تشغيلية: (.+)$/.exec(reason);
  if (m) return `Operasyon hareketleri var: ${movements(m[1])}`;
  m = /^تعارض مع حركات سابقة: (.+)$/.exec(reason);
  if (m) return `Önceki hareketlerle çakışıyor: ${movements(m[1])}`;
  m = /^حالة التوب الحالية «(.+)» — يسمح بتعطيل الأتواب المتاحة فقط$/.exec(reason);
  if (m) return `Topun mevcut durumu «${STATUSES[m[1]] ?? m[1]}» — yalnızca müsait toplar pasife alınabilir`;
  m = /^مرتبط بسجل نظام \((.+)\)$/.exec(reason);
  if (m) return `Sistem kaydına bağlı (${m[1]})`;
  return reason;
}

const NOTICE_PATTERNS: Array<[RegExp, string]> = [
  // العناوين
  [/^تم اعتماد فاتورة البيع (\S+) — الحجز (\S+)$/, 'Satış faturası $1 onaylandı — rezervasyon $2'],
  [/^أُلغيت فاتورة البيع (\S+) — الحجز (\S+)$/, 'Satış faturası $1 iptal edildi — rezervasyon $2'],
  [/^أُلغي الحجز (\S+) ومسودته (\S+)$/, 'Rezervasyon $1 ve taslağı $2 iptal edildi'],
  [/^أُلغي الحجز (\S+)$/, 'Rezervasyon $1 iptal edildi'],
  [/^طلب إلغاء للحجز (\S+)$/, 'Rezervasyon $1 için iptal talebi'],
  [/^طلب بانتظار التسعير — الحجز (\S+)$/, 'Fiyatlandırma bekleyen talep — rezervasyon $1'],
  [/^بدأ المحاسب معالجة الحجز (\S+)$/, 'Muhasebe, rezervasyon $1 işlemine başladı'],
  [/^أُعيد الحجز (\S+) للمخزن$/, 'Rezervasyon $1 depoya iade edildi'],
  [/^حجز متأخر — (\S+)$/, 'Gecikmiş rezervasyon — $1'],
  [/^طلب استرجاع الحجز (\S+) للتعديل$/, 'Rezervasyon $1 için düzenlemek üzere geri çekme talebi'],
  [/^استرجع المخزن الحجز (\S+) للتعديل$/, 'Depo, rezervasyon $1 kaydını düzenlemek için geri çekti'],
  // التفاصيل
  [/^تحوّل الحجز بالكامل إلى بيع وأصبح جاهزاً للتسليم$/, 'Rezervasyonun tamamı satışa dönüştü ve teslime hazır'],
  [/^تحوّل جزء من الحجز إلى بيع وبقي (\d+) توب محجوزاً$/, 'Rezervasyonun bir kısmı satışa dönüştü, $1 top rezerve kaldı'],
  [/^عاد (\d+) توب إلى الحجز وتعذّر (\d+)$/, '$1 top rezervasyona döndü, $2 top dönemedi'],
  [/^عاد (\d+) توب إلى الحجز$/, '$1 top rezervasyona döndü'],
  [/^تعذّر إرجاع الأتواب للحجز$/, 'Toplar rezervasyona döndürülemedi'],
  [/^انتهى موعد الحجز (\S+) — مدّد أو ألغِ أو أرسل للمحاسبة \(لم تُحرَّر الأتواب تلقائياً\)$/, 'Rezervasyon süresi $1 tarihinde doldu — uzatın, iptal edin veya muhasebeye gönderin (toplar otomatik serbest bırakılmadı)'],
  [/^بدأت المعالجة أو حُفظ تسعير — يلزم موافقتك: استخدم «إعادة للمخزن»$/, 'İşlem başladı veya fiyat kaydedildi — onayınız gerekiyor: «Depoya iade» seçeneğini kullanın'],
  [/^أُزيل من طلبات التسعير حتى إعادة إرساله$/, 'Yeniden gönderilene kadar fiyatlandırma taleplerinden çıkarıldı'],
];

export function reservationNoticeText(text: string): string {
  if (!isTr() || !text) return text;
  for (const [re, out] of NOTICE_PATTERNS) if (re.test(text)) return text.replace(re, out);
  // «العميل: س · أوردر 12 · ملاحظة»: الأسماء والملاحظة كما هي.
  if (text.startsWith('العميل: ')) return text.replace(/^العميل: /, 'Müşteri: ').replace(' · أوردر ', ' · Sipariş ');
  return text;
}
