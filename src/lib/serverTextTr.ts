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
  m = /^حالته «(.+)»$/.exec(reason);
  if (m) return `durumu «${STATUSES[m[1]] ?? m[1]}»`;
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

const CASHBOX_MOVEMENT_PATTERNS: Array<[RegExp, string]> = [
  [/^رصيد افتتاحي$/, 'Açılış bakiyesi'],
  [/^تحصيل شيك افتتاحي (\S+)$/, 'Açılış çeki tahsili $1'],
  [/^تحصيل شيك (\S+)$/, 'Çek tahsili $1'],
  [/^ارتجاع شيك افتتاحي (\S+)$/, 'Açılış çeki iadesi $1'],
  [/^ارتجاع شيك (\S+)$/, 'Çek iadesi $1'],
  [/^عمولة تحصيل شيك (\S+?)( — .*)?$/s, 'Çek tahsil komisyonu $1$2'],
  [/^رسم ارتجاع شيك (\S+) — يتحمّله الشركة( — .*)?$/s, 'Çek iade masrafı $1 — şirket öder$2'],
  [/^رسم ارتجاع شيك (\S+) — يتحمّله العميل( — .*)?$/s, 'Çek iade masrafı $1 — müşteri öder$2'],
  [/^رسم ارتجاع شيك (\S+) — يتحمّله المورد( — .*)?$/s, 'Çek iade masrafı $1 — tedarikçi öder$2'],
  [/^دفعة \/ تسوية فاتورة — تظهير شيك (?:رقم )?(.+?) — المستلم: (.+)$/s, 'Ödeme / fatura kapama — çek cirosu $1 — Teslim alan: $2'],
  [/^دفعة \/ تسوية فاتورة — تظهير شيك (?:رقم )?(.+)$/, 'Ödeme / fatura kapama — çek cirosu $1'],
  [/^دفعة \/ تسوية فاتورة( — .*)?$/s, 'Ödeme / fatura kapama$1'],
  [/^رد عربون( — .*)?$/s, 'Kapora iadesi$1'],
  [/^عربون( — .*)?$/s, 'Kapora$1'],
  [/^تعويض \/ عطل وضرر( — .*)?$/s, 'Tazminat / hasar$1'],
  [/^أخرى( — .*)?$/s, 'Diğer$1'],
  [/^عكس سند ملغى (\S+)$/, 'İptal edilen fişin geri alınması $1'],
  [/^رد نقدي — مرتجع (\S+)$/, 'Nakit iade — iade $1'],
  [/^استرداد نقدي — مرتجع (\S+)$/, 'Nakit geri alım — iade $1'],
  [/^عكس رد نقدي — إلغاء مرتجع (\S+)$/, 'Nakit iadenin geri alınması — iptal edilen iade $1'],
  [/^عكس استرداد نقدي — إلغاء مرتجع (\S+)$/, 'Nakit geri alımın iptali — iptal edilen iade $1'],
  [/^قبض — فاتورة مبيعات (\S+)$/, 'Tahsilat — satış faturası $1'],
  [/^صرف — فاتورة مشتريات (\S+)$/, 'Ödeme — alış faturası $1'],
  [/^مناقلة صادرة إلى (.+) - (\S+)$/, '$1 kasasına transfer - $2'],
  [/^مناقلة واردة من (.+) - (\S+)$/, '$1 kasasından transfer - $2'],
  [/^عكس مناقلة واردة إلى (.+) - (\S+)$/, 'İptal edilen transferin iadesi, $1 - $2'],
  [/^عكس مناقلة صادرة من (.+) - (\S+)$/, 'İptal edilen transferin çıkışı, $1 - $2'],
];

/** وصف حركة الصندوق كما يكتبه الخادم، بلغة الشاشة. ما كتبه المستخدم يبقى كما هو. */
export function cashboxMovementText(text: string, ref?: string | null): string {
  // الرقم يظهر تحت الوصف، فلا يُكرَّر بآخره
  const short = (s: string) => (ref && s.endsWith(` - ${ref}`) ? s.slice(0, -ref.length - 3) : s);
  if (!isTr() || !text) return short(text);
  for (const [re, out] of CASHBOX_MOVEMENT_PATTERNS) if (re.test(text)) return short(text.replace(re, out));
  return short(text);
}

/** سطر الجرس للمصنعيات: الخادم يكتب «المورد — 3 بند». */
export const pricingPartyText = (text: string): string => (isTr() && text ? text.replace(/ — (\d+) بند$/, ' — $1 kalem') : text);

/** اسم خزينة الشيكات وملاحظتها حين ينشئهما الخادم تلقائياً. أي اسم أو ملاحظة كتبها المستخدم تبقى كما هي. */
export const cashboxNameText = (name: string): string => (isTr() && name ? name.replace(/^خزينة الشيكات \(([A-Z]{3})\)$/, 'Çek kasası ($1)') : name);
export const cashboxNoteText = (note: string): string => (isTr() && note === 'أُنشئت تلقائياً عند أول استلام شيك بسند قبض' ? 'Tahsilat makbuzuyla ilk çek alındığında otomatik oluşturuldu' : note);

const ERROR_TEXTS: Record<string, string> = {
  'سبب إلغاء الإرسالية إلزامي (3 أحرف على الأقل)': 'İrsaliye iptal nedeni zorunludur (en az 3 karakter)',
  'سبب إلغاء الإرسالية طويل جداً': 'İrsaliye iptal nedeni çok uzun',
  'تم ترحيل هذه الإرسالية لفاتورة شراء حقيقية — ألغِ الفاتورة من قسم المشتريات إن لزم': 'Bu irsaliye alış faturasına aktarılmış — gerekiyorsa faturayı Alışlar bölümünden iptal edin',
  'إرسالية مصنعية: لا تُلغى من هنا؛ تُدار من مهمة المصنعية': 'Fason irsaliyesi buradan iptal edilemez; fason işinden yönetilir',
  'الإرسالية ملغاة مسبقاً': 'İrsaliye zaten iptal edilmiş',
  'بدأ تسعير أسطر هذه الإرسالية — لا يمكن إلغاؤها بعد بدء التسعير': 'Bu irsaliyenin fiyatlandırması başlamış — artık iptal edilemez',
  'نتجت عن هذا الإدخال فاتورة بيع — لا يمكن إلغاء الإرسالية': 'Bu girişten satış faturası oluşmuş — irsaliye iptal edilemez',
  'هذا المستودع غير مخصّص لحسابك': 'Bu depo hesabınıza tanımlı değil',
  'تعذر تجهيز ملف PDF: متصفح الطباعة لا يعمل على الخادم. أبلغ مسؤول النظام.': 'PDF hazırlanamadı: sunucudaki yazdırma tarayıcısı çalışmıyor. Sistem yöneticisine bildirin.',
  'تعارض مع عملية أخرى على المستند نفسه في اللحظة ذاتها — لم يُحفظ شيء، أعد المحاولة بعد تحديث الشاشة': 'Aynı anda aynı belgede başka bir işlem yapıldı — hiçbir şey kaydedilmedi, ekranı yenileyip yeniden deneyin',
  'البضاعة محجوزة للفحص': 'Mal kalite kontrol için bekletiliyor',
  'البضاعة محجوزة للفحص؛ يلزم قرار مسؤول مخول': 'Mal kalite kontrol için bekletiliyor; yetkili kararı gerekir',
  'الرولة الأصلية مرتبطة باستلام مصنعية على دفعات': 'Ana top, partili bir fason teslim alımına bağlı',
  'لا يمكن إصدار تسليم أو فاتورة لكمية غير موزعة على الألوان؛ وزّعها على لون فعلي أولاً': 'Renklere dağıtılmamış miktar için teslimat veya fatura kesilemez; önce gerçek bir renge dağıtın',
  'لا يمكن حجز أتواب لكمية غير موزعة على الألوان؛ وزّعها على لون فعلي أولاً': 'Renklere dağıtılmamış miktar için top rezerve edilemez; önce gerçek bir renge dağıtın',
  'لا يمكن تغيير تتبع سطر بدأ استلامه': 'Teslim alımı başlamış satırın takibi değiştirilemez',
  'يجب اعتماد التسوية المقترحة واستلام المرتجع قبل الإغلاق': 'Kapatmadan önce önerilen düzeltme onaylanmalı ve iade teslim alınmalı',
  'افصل رولات الإنتاج المعتمدة تكلفته عن رولات الإنتاج غير المعتمدة في مهمتي مصنعية مستقلتين': 'Maliyeti onaylanmış üretim toplarını, maliyeti onaylanmamış toplardan ayırıp iki ayrı fason işe gönderin',
  'يجب اعتماد تكلفة أمر الإنتاج قبل حجز أو بيع الرولات': 'Toplar rezerve edilmeden veya satılmadan önce üretim emrinin maliyeti onaylanmalı',
  'حساب الأستاذ غير موجود': 'Defter hesabı bulunamadı',
  'الحساب يخص فرعاً آخر': 'Hesap başka bir şubeye ait',
  'لا يجوز الترحيل مباشرة إلى حساب تجميعي': 'Toplayıcı hesaba doğrudan kayıt yapılamaz',
  // الصناديق والمناقلات والشيكات
  'أحد الصناديق غير موجود': 'Kasalardan biri bulunamadı',
  'الحساب الرئيسي المحدَّد غير موجود': 'Seçilen ana kasa bulunamadı',
  'الرصيد غير كافٍ في الصندوق المصدر': 'Kaynak kasanın bakiyesi yetersiz',
  'الصندوق غير موجود أو غير نشط': 'Kasa bulunamadı veya aktif değil',
  'الصندوق غير موجود': 'Kasa bulunamadı',
  'المناقلة غير موجودة': 'Transfer bulunamadı',
  'المناقلة ملغاة مسبقاً': 'Transfer zaten iptal edilmiş',
  'عملة المناقلة لا تطابق عملة الصناديق': 'Transferin para birimi kasalarla uyuşmuyor',
  'قيمة المناقلة يجب أن تكون أكبر من صفر': 'Transfer tutarı sıfırdan büyük olmalı',
  'كود الصندوق مستخدم مسبقاً': 'Bu kasa kodu zaten kullanılıyor',
  'لا يمكن إلغاء مناقلة غير مؤكدة': 'Onaylanmamış transfer iptal edilemez',
  'لا يمكن المناقلة إلى نفس الصندوق': 'Aynı kasaya transfer yapılamaz',
  'لا يمكن المناقلة بين صناديق غير نشطة': 'Aktif olmayan kasalar arasında transfer yapılamaz',
  'لا يمكن تأكيد المناقلة في هذه الحالة': 'Bu durumdaki transfer onaylanamaz',
  'لا يمكن تأكيد مناقلة بين صناديق غير نشطة': 'Aktif olmayan kasalar arasındaki transfer onaylanamaz',
  'لا يُصرف راتب أو سلفة من خزينة الشيكات. اختر صندوقاً نقدياً أو حساباً بنكياً': 'Çek kasasından maaş veya avans ödenemez. Nakit kasa veya banka hesabı seçin',
  'لا يُصرف مصروف تشغيلي من خزينة الشيكات. اختر صندوقاً نقدياً أو حساباً بنكياً أو محفظة': 'Çek kasasından işletme gideri ödenemez. Nakit kasa, banka hesabı veya cüzdan seçin',
  'مدة الاستراحة يجب أن تكون بين 0 و480 دقيقة': 'Mola süresi 0 ile 480 dakika arasında olmalıdır',
  'سبب عكس دفعة الراتب إلزامي (3 أحرف على الأقل)': 'Maaş ödemesini geri alma nedeni zorunludur (en az 3 karakter)',
  'سبب إعادة فتح الشهر إلزامي (3 أحرف على الأقل)': 'Ayı yeniden açma nedeni zorunludur (en az 3 karakter)',
  'هذا الشهر غير معتمد لهذا الموظف': 'Bu ay bu çalışan için onaylı değil',
  'لا يمكن تنفيذ العملية بدون سعر صرف': 'Döviz kuru olmadan işlem yapılamaz',
  'لا يمكن ربط الحساب بنفسه': 'Kasa kendisine bağlanamaz',
  'لا يمكن عكس المناقلة لأن رصيد الصندوق الوجهة غير كافٍ': 'Hedef kasanın bakiyesi yetersiz olduğu için transfer iptal edilemez',
  'يجب أن تكون عملة الصندوقين متطابقة': 'İki kasanın para birimi aynı olmalı',
  'يجب اختيار الصندوق المصدر والصندوق الوجهة': 'Kaynak ve hedef kasa seçilmeli',
  'إيداع الشيك يتم في حساب بنكي فقط (وليس صندوقاً نقدياً أو خزينة شيكات)': 'Çek yalnızca banka hesabına yatırılır (nakit kasaya veya çek kasasına değil)',
  'اختر الحساب/الصندوق الذي دُفع منه رسم الارتجاع': 'İade ücretinin ödendiği hesabı veya kasayı seçin',
  'اذكر مرجع السداد (سند/شيك جديد) أو ملاحظة': 'Ödeme referansını (fiş veya yeni çek) ya da bir not yazın',
  'اسم البنك مطلوب': 'Banka adı gerekli',
  'الاستبدال لا يكون إلا لشيك مرتجع': 'Yalnızca iade edilen çek işlenebilir',
  'الحساب البنكي المحدَّد غير موجود': 'Seçilen banka hesabı bulunamadı',
  'الحساب البنكي المودَع به غير موجود': 'Çekin yatırıldığı banka hesabı bulunamadı',
  'الحساب/الصندوق الذي دُفع منه الرسم غير موجود': 'Ücretin ödendiği hesap veya kasa bulunamadı',
  'الشيك الافتتاحي لا يرتبط بسند': 'Açılış çeki fişe bağlanmaz',
  'الشيك الافتتاحي يتطلب اختيار العميل': 'Açılış çeki için müşteri seçilmeli',
  'الشيك غير موجود': 'Çek bulunamadı',
  'الشيك لم يُظهَّر لمورد؛ لا يمكن تحميل الرسم للمورد': 'Çek tedarikçiye ciro edilmedi; ücret tedarikçiye yazılamaz',
  'تاريخ استحقاق الشيك مطلوب': 'Çekin vade tarihi gerekli',
  'تعذّر تحديد الحساب الذي أُودع به الشيك': 'Çekin yatırıldığı hesap belirlenemedi',
  'تعذّر تحديد العميل لتحميله الرسم': 'Ücretin yazılacağı müşteri belirlenemedi',
  'حدّد الجهة التي تتحمل الرسم (الشركة/العميل/المورد) أو اجعل القيمة صفراً': 'Ücreti kimin karşılayacağını seçin veya tutarı sıfır yapın',
  'حدّد هل قيمة الشيك الافتتاحي مخصومة مسبقاً من رصيد العميل المستورد': 'Açılış çeki tutarının içe aktarılan müşteri bakiyesinden düşülüp düşülmediğini seçin',
  'خيار الخصم المسبق خاص بالشيك الافتتاحي فقط': 'Önceden düşme seçeneği yalnızca açılış çeki içindir',
  'رقم الشيك مطلوب': 'Çek numarası gerekli',
  'سبب الرسم مطلوب': 'Ücret nedeni gerekli',
  'سُجّلت معالجة لهذا الشيك مسبقاً': 'Bu çek için işlem zaten kaydedildi',
  'عملة الرسم يجب أن تطابق عملة الصندوق/الحساب المختار': 'Ücretin para birimi seçilen kasa veya hesapla aynı olmalı',
  'عملة الشيك يجب أن تطابق عملة الحساب البنكي المودَع به': 'Çekin para birimi banka hesabıyla aynı olmalı',
  'قيمة الرسم لا يمكن أن تكون سالبة': 'Ücret negatif olamaz',
  'لا توجد خزينة شيكات مُعرَّفة بعد — أنشئيها أولاً من شاشة الصناديق': 'Henüz çek kasası yok — önce Kasalar ekranından oluşturun',
  'لا توجد خزينة شيكات مُعرَّفة': 'Tanımlı çek kasası yok',
  'لا يمكن إيداع شيك إلا بحالة «مستلم»': 'Yalnızca elimizdeki çek bankaya yatırılabilir',
  'لا يمكن ارتجاع شيك بهذه الحالة': 'Bu durumdaki çek iade edilemez',
  'لا يمكن تأكيد التحصيل إلا لشيك مودَع أو مدفوع به': 'Yalnızca bankadaki veya ciro edilen çekin tahsili onaylanabilir',
  'مبلغ الشيك يجب أن يكون أكبر من صفر': 'Çek tutarı sıfırdan büyük olmalı',
  'الحساب المختار يجب أن يكون حساب مصروف قابلاً للترحيل': 'Seçilen hesap, kayıt yapılabilen bir gider hesabı olmalı',
  'إقفال الشيك المُعطى للمستفيد من صلاحية المحاسب أو المدير': 'Ciro edilen çeki yalnızca muhasebeci veya yönetici kapatabilir',
  'تسجيل الشيكات الافتتاحية من صلاحية المحاسب أو المدير': 'Açılış çeklerini yalnızca muhasebeci veya yönetici kaydedebilir',
  'تعديل اسم المستفيد من صلاحية المحاسب أو المدير': 'Lehtar adını yalnızca muhasebeci veya yönetici düzenleyebilir',
  'يوجد شيك بنفس الرقم والبنك مسبقاً': 'Aynı numara ve bankayla kayıtlı bir çek zaten var',
  'الشيك الافتتاحي لا يُستخدم كوسيلة دفع — حصّله أو أرجعه من شاشة الشيكات': 'Açılış çeki ödeme aracı olarak kullanılamaz — Çek Kasası ekranından tahsil edin veya iade edin',
  'لا يمكن تظهير إلا شيك بحالة «مستلم وغير محصّل»': 'Yalnızca elimizdeki çek ciro edilebilir',
  'هذا الشيك مُستخدَم بالفعل بسند دفع آخر': 'Bu çek başka bir ödeme fişinde kullanılmış',
  'تعذّر تحديد خزينة الشيكات التي تحوي هذا الشيك': 'Bu çekin bulunduğu çek kasası belirlenemedi',
  'لا يجوز تغيير طبيعة حساب عليه حركات محاسبية': 'Hareketi olan hesabın niteliği değiştirilemez',
};
const ERROR_PATTERNS: Array<[RegExp, string]> = [
  [/^لا يُعتمد الشهر: أيام غير مسجلة عددها (\d+) \((.+)\)، والشهر لم ينتهِ بعد\. .*$/, 'Ay onaylanamaz: kayıtsız gün sayısı $1 ($2), ay da henüz bitmedi. Devam etmek için onaylayıp nedenini yazın (en az 3 karakter)'],
  [/^لا يُعتمد الشهر: أيام غير مسجلة عددها (\d+) \((.+)\)\. .*$/, 'Ay onaylanamaz: kayıtsız gün sayısı $1 ($2). Devam etmek için onaylayıp nedenini yazın (en az 3 karakter)'],
  [/^لا يُعاد فتح الشهر: راتبه في المسير (\S+) المؤكد أو المدفوع\. اعكس المسير أولاً$/, 'Ay yeniden açılamaz: maaşı onaylanmış veya ödenmiş $1 bordrosunda. Önce bordroyu geri alın'],
  [/^الإجازة السنوية لهذا الموظف متاحة من (\S+)، والتاريخ (\S+) قبلها\. للمتابعة اكتب سبب الاستثناء.*$/, 'Bu çalışanın yıllık izni $1 tarihinden itibaren kullanılabilir; $2 bundan önce. Devam etmek için istisna nedenini yazın (en az 3 karakter)'],
  [/^الإجازة السنوية لهذا الموظف متاحة من (\S+)، والتاريخ (\S+) قبلها$/, 'Bu çalışanın yıllık izni $1 tarihinden itibaren kullanılabilir; $2 bundan önce'],
  [/^لا يوجد سعر صرف صالح لعملة (\S+)\. حدّث أسعار الصرف من الإعدادات أو الصناديق\.$/, '$1 için geçerli döviz kuru yok. Kurları ayarlardan veya kasalardan güncelleyin.'],
  [/^عملات الموظفين مختلفة في المسير نفسه: (.+)\. أنشئ مسيراً لكل عملة\.$/, 'Aynı bordroda çalışanların para birimleri farklı: $1. Her para birimi için ayrı bordro oluşturun.'],
  [/^لا يمكن (?:إلغاء|تعديل) الفاتورة — خامات مرتبطة ببيع أو حركة \((\S+): دفعة خيط صُرف منها أو بيعت أو نُقلت أو عُدّل وزنها\)$/, 'Faturada değişiklik yapılamaz — $1 iplik partisi kullanılmış, satılmış, transfer edilmiş veya ağırlığı değişmiş'],
  [/^بند الخيط «(.+)» يبقى بالكيلو$/, '«$1» iplik kalemi kilogram olarak kalmalı'],
  [/^كمية البند «(.+)» يجب أن تكون أكبر من صفر$/, '«$1» kaleminin miktarı sıfırdan büyük olmalı'],
  [/^كمية البند «(.+)» أقل من المستلَم فعلاً \((.+)\)$/, '«$1» kaleminin miktarı teslim alınandan ($2) az olamaz'],
  [/^لا يمكن إنقاص البند «(.+)»: صُرف من المستودع التشغيلي أكثر من المتبقي$/, '«$1» kalemi azaltılamaz: malzeme deposundan çıkışı yapılmış'],
  [/^لا يُحذف البند «(.+)» من فاتورة مؤكدة لأنه مستلَم في المخزن$/, '«$1» kalemi depoda teslim alındığı için onaylı faturadan silinemez'],
  [/^تعارض تصنيف: اللون «(.+?)» مستخدم ضمن هذه الخامة بلا كود تجاري، والوارد يحمل الكود «(.+?)».*$/s, 'Sınıflandırma çakışması: «$1» rengi bu kumaşta ticari kodsuz kullanılıyor, girilen ise «$2» kodunu taşıyor. Yeni renk oluşturmak yerine kodu, renk sınıflandırma ekranından mevcut renge bağlayın'],
  [/^تعارض تصنيف: اللون «(.+?)» مستخدم ضمن هذه الخامة بلا كود تجاري؛ اربط الكود «(.+?)».*$/s, 'Sınıflandırma çakışması: «$1» rengi bu kumaşta ticari kodsuz kullanılıyor. Yeni renk oluşturmak yerine «$2» kodunu renk sınıflandırma ekranından bu renge bağlayın'],
  [/^تعارض تصنيف: اللون «(.+?)» مستخدم ضمن هذه الخامة بكود «(.+?)» — الكود «(.+?)».*$/s, 'Sınıflandırma çakışması: «$1» rengi bu kumaşta «$2» koduyla kullanılıyor — «$3» kodu, her rengin tek kodu olması kuralına uymuyor'],
  [/^تعارض تصنيف: كود اللون «(.+?)» مستخدم ضمن هذه الخامة للون «(.+?)» — لا يجوز استخدامه للون «(.+?)»$/s, 'Sınıflandırma çakışması: «$1» renk kodu bu kumaşta «$2» rengi için kullanılıyor — «$3» rengi için kullanılamaz'],
  [/^تعارض تصنيف: اللون «(.+?)» يخالف اللون «(.+?)» المستخدم ضمن هذه الخامة.*$/s, 'Sınıflandırma çakışması: «$1» rengi, bu kumaşta kullanılan «$2» rengiyle çakışıyor (her rengin tek ticari kodu, her kodun tek renk adı olur)'],
  [/^تعارض تصنيف: (لون الكارتيلة|اللون) «(.+?)» يخالف شجرة التصنيف لهذه الخامة \(كود الشجرة: (.+?)\).*$/s, 'Sınıflandırma çakışması: «$2» rengi bu kumaşın sınıf ağacına uymuyor (ağaçtaki kod: $3). Ağaçtan onaylı rengi seçin, yeni ton ekleyin veya verileri düzeltin'],
  [/^تعذر حفظ عملية المصنعية ولم يُحفظ شيء\. رقم المتابعة (\S+)$/, 'Fason işlemi kaydedilemedi, hiçbir şey kaydedilmedi. Takip numarası $1'],
];
const STAGE_MISMATCH = /^نوع القماش المختار \((خام|جاهز)\) يختلف عن نوع المستودع «(.+)» \((خام|جاهز)\).*$/s;
const stage = (s: string) => (s === 'خام' ? 'ham' : 'mamul');

/** رسالة رفض من الخادم بلغة الشاشة. أسماء الألوان والمستودعات تبقى كما كُتبت، وغير المعروف يُعرض كما وصل. */
const SLIP_ROLLS_USED = /^لا يمكن إلغاء الإرسالية (\S+)، أتواب منها استُعملت بعد الإدخال: (.+)$/s;

const CHECK_MOVED = /^لا يمكن إلغاء السند: الشيك (.+) حالته (.+)\. عالجه من خزينة الشيكات$/s;
const CHECK_STATUS_TR: Record<string, string> = {
  'مستلم وغير محصّل': 'Alındı, tahsil edilmedi', 'مودَع — تحت التحصيل': 'Bankaya yatırıldı', 'محصّل': 'Tahsil edildi', 'مرتجع': 'İade edildi', 'مسلّم للمورد': 'Tedarikçiye verildi', 'ملغى': 'İptal',
};

export function serverErrorText(message: string): string {
  if (!isTr() || !message) return message;
  if (ERROR_TEXTS[message]) return ERROR_TEXTS[message];
  for (const [re, out] of ERROR_PATTERNS) if (re.test(message)) return message.replace(re, out);
  const moved = CHECK_MOVED.exec(message);
  if (moved) return `Fiş iptal edilemez: ${moved[1]} numaralı çekin durumu «${CHECK_STATUS_TR[moved[2]] ?? moved[2]}». Çek kasasından işlem yapın`;
  const used = SLIP_ROLLS_USED.exec(message);
  if (used) {
    const list = used[2].split(' | ').map((part) => {
      const roll = /^(\S+) \((.+)\)$/.exec(part);
      return roll ? `${roll[1]} (${roll[2].split('؛ ').map(rollReasonText).join('; ')})` : part.replace('وغيرها:', 've diğerleri:');
    });
    return `${used[1]} irsaliyesi iptal edilemez, bazı topları girişten sonra kullanılmış: ${list.join(' | ')}`;
  }
  const m = STAGE_MISMATCH.exec(message);
  if (m) return `Seçilen kumaş türü (${stage(m[1])}), «${m[2]}» deposunun türünden (${stage(m[3])}) farklı — işlemi tamamlamak için değişikliği açıkça onaylayın`;
  return message;
}
