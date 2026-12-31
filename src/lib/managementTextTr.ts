import i18n from '../i18n/config';

/**
 * نصوص مركز التنبيهات ولوحة المدير بالتركية: عرض فقط.
 * التنبيهات تُحفظ بالعربية على الخادم؛ أسماء العملاء والخامات والأرقام تبقى كما كُتبت، وغير المعروف يُعرض كما وصل.
 */
const isTr = () => (i18n.language ?? '').startsWith('tr');

const TEXTS: Record<string, string> = {
  // الأقسام
  'المالية': 'Finans', 'المشتريات والمبيعات': 'Alış ve satış', 'المبيعات': 'Satış', 'التصنيع': 'Üretim', 'المخزون': 'Stok', 'الكارتيلات': 'Kartelalar', 'المرش': 'Sipariş takibi', 'العينات': 'Numuneler', 'العينات والتطوير': 'Numune ve geliştirme',
  // أنواع التنبيهات
  'شيك متأخر التحصيل': 'Tahsili geciken çek', 'شيك يستحق قريباً': 'Vadesi yaklaşan çek', 'تجاوز حد الائتمان': 'Kredi limiti aşıldı', 'تجاوز موعد التحصيل/السداد': 'Tahsilat/ödeme tarihi geçti',
  'مستند بانتظار التسعير': 'Fiyat bekleyen belge', 'مسودة فاتورة متأخرة': 'Bekleyen fatura taslağı', 'طلبية متأخرة': 'Geciken sipariş', 'مصنعية خارجية متأخرة': 'Geciken fason işi', 'أمر إنتاج متأخر': 'Geciken üretim emri',
  'اختلافات جديدة بمطابقة الكارتيلة مع المخزون بعد الاعتماد': 'Onaydan sonra kartela ile stok arasında yeni farklar', 'ألوان جديدة بالتصنيفات غير مضافة للكارتيلة': 'Kartelaya eklenmemiş yeni renkler', 'مناقلة معلّقة قديمة': 'Uzun süredir bekleyen transfer',
  'وصول بضاعة مطابقة لطلبية مفتوحة': 'Açık siparişe uygun mal geldi', 'احتمال تأخر تسليم بند': 'Kalem teslimi gecikebilir', 'مرحلة بند لم تُحدَّث منذ مدة': 'Kalem aşaması uzun süredir güncellenmedi', 'كمية بند خارج السماحية': 'Kalem miktarı tolerans dışı',
  'طلبية جديدة بانتظار مراجعة المرش': 'Takip incelemesi bekleyen yeni sipariş', 'طلب حجز من المرش بانتظار المخزن': 'Depoyu bekleyen rezervasyon talebi', 'حان موعد متابعة عينة مع العميل': 'Müşteriyle numune takip zamanı geldi', 'عينة تنتظر إجراءً': 'İşlem bekleyen numune',
  'أتواب بلا موقع تخزين (معلوماتي، اختياري)': 'Raf yeri olmayan toplar (bilgi amaçlı, isteğe bağlı)',
  // حالات العينات
  'بانتظار التحويل للتحليل': 'Analize gönderilmeyi bekliyor', 'بانتظار التحليل': 'Analiz bekliyor', 'بانتظار التسعير': 'Fiyat bekliyor', 'بانتظار التنفيذ': 'Uygulama bekliyor', 'بانتظار الفحص': 'Kontrol bekliyor',
  'بانتظار اعتماد العميل': 'Müşteri onayı bekliyor', 'بانتظار إصدار معدّل': 'Düzeltilmiş sürüm bekliyor', 'حان موعد متابعة العميل': 'Müşteri takip zamanı geldi',
  // أسباب انتظار التسعير
  'مسودة مرتجع بانتظار المراجعة والتسعير': 'İnceleme ve fiyat bekleyen iade taslağı', 'قص بلا سعر': 'Fiyatsız kesim', 'إرسالية قص بلا سعر': 'Fiyatsız kesim irsaliyesi',
  'مصنعية مستلمة جزئياً بحاجة إلى تسعير': 'Kısmen teslim alınan fason, fiyat bekliyor', 'مصنعية مستلمة بحاجة إلى تسعير': 'Teslim alınan fason, fiyat bekliyor', 'مصنعية مسعّرة بانتظار الفوترة': 'Fiyatlandırılmış fason, fatura bekliyor',
  'معلومة فقط: تحديد المواقع اختياري ولا يمنع البيع أو الحجز أو المناقلة.': 'Yalnızca bilgi: raf yeri belirlemek isteğe bağlıdır; satışı, rezervasyonu veya transferi engellemez.',
  // واجهة التنبيهات
  'عالية': 'Yüksek', 'متوسطة': 'Orta', 'منخفضة': 'Düşük', 'تم الاطلاع': 'Görüldü', 'مؤجَّل': 'Ertelendi', 'السبب': 'Neden', 'اطلعت': 'Gördüm', 'إعادة فتح': 'Yeniden aç', 'ملاحظة': 'Not', 'الملاحظة': 'Not', 'إسناد إلى': 'Ata',
  '— لا أحد —': '— Kimse —', 'تأجيل حتى': 'Şu tarihe ertele', 'تأجيل': 'Ertele', 'المسؤول': 'Sorumlu', 'مؤجَّل حتى': 'Ertelenen tarih:', 'أول ظهور': 'İlk görülme', 'آخر إجراء': 'Son işlem', 'لا تنبيهات نشطة.': 'Etkin uyarı yok.',
  'قواعد التنبيهات لهذا الفرع': 'Bu şubenin uyarı kuralları', 'أيام خمول العميل': 'Müşterinin hareketsiz gün sayısı', 'أيام ركود المخزون': 'Stoğun hareketsiz gün sayısı', 'أيام تأخر المصنعية الخارجية': 'Fason gecikme günü', 'عمر المسودة (أيام)': 'Taslak yaşı (gün)',
  'أيام قرب استحقاق الشيك': 'Çek vadesine kalan gün', 'أنواع التنبيهات (أوقف ما لا تحتاجه)': 'Uyarı türleri (gerekmeyeni kapatın)', '— مطفأ افتراضياً': '— varsayılan olarak kapalı', 'حفظ القواعد': 'Kuralları kaydet', 'كل الأهميات': 'Tüm önem dereceleri', 'كل الأقسام': 'Tüm bölümler',
  'الإسناد متاح لتنبيهات الفرع المختار فقط': 'Atama yalnızca seçili şubenin uyarıları için yapılabilir', 'التأجيل والملاحظة والاطلاع لأي فرع مباشرةً، ويُسجَّل المنفِّذ.': 'Erteleme, not ve görüldü işlemleri her şube için yapılabilir; işlemi yapan kaydedilir.',
  // القرارات
  'طلب إذن تعديل': 'Düzenleme izni talebi', 'إهلاك مادي': 'Fire kaydı', 'تسعير': 'Fiyatlandırma', 'مناقلة': 'Transfer', 'لا قرارات معلّقة.': 'Bekleyen karar yok.', 'القرار يُتخذ من شاشته الأصلية بآلية الاعتماد المعتادة (لا آلية موازية).': 'Karar, kendi ekranında olağan onay yöntemiyle verilir.',
  // السيولة
  'الأفق': 'Dönem', 'العملة': 'Para birimi', 'نقد مؤكَّد': 'Kesin nakit', 'شيكات مستحقة (مؤكَّد)': 'Vadesi gelen çekler (kesin)', 'إجمالي مؤكَّد': 'Kesin toplam', 'تحصيل متوقَّع': 'Beklenen tahsilat', 'مدفوعات متوقَّعة': 'Beklenen ödemeler', 'إجمالي متوقَّع': 'Beklenen toplam', 'يوماً': 'gün',
  'التزامات بلا تاريخ استحقاق': 'Vade tarihi olmayan borçlar',
  'المصادر: النقد = أرصدة الصناديق، الشيكات = استحقاقات الشيكات المقبوضة، المتوقَّع = ذمم العملاء/الموردين بمواعيد التحصيل/السداد المسجَّلة. اضغط الرقم للانتقال لمصدره.': 'Kaynaklar: nakit = kasa bakiyeleri, çekler = alınan çeklerin vadeleri, beklenen = müşteri/tedarikçi için kayıtlı tahsilat ve ödeme tarihleri. Kaynağa gitmek için tutara basın.',
  'المؤكد = الأرصدة النقدية الحالية + الشيكات المستلمة التي يحلّ استحقاقها ضمن الأفق (أدوات قائمة فعلاً).': 'Kesin = mevcut nakit bakiyeler + vadesi dönem içinde gelen alınmış çekler.',
  'التوقع = مبالغ موعودة بالتحصيل/السداد بتواريخ حددتها المتابعة؛ وهو تقدير لا التزام.': 'Beklenen = takipte belirlenen tarihlerde söz verilen tahsilat/ödemeler; tahmindir, taahhüt değildir.',
  'التزامات الموردين (متبقي فواتير الشراء) لا تُوزَّع على الآفاق لأنه لا توجد تواريخ استحقاق مخزَّنة؛ تُعرض إجمالاً منفصلاً.': 'Tedarikçi borçları (alış faturalarının kalanı) kayıtlı vade tarihi olmadığı için dönemlere dağıtılmaz; ayrı toplam olarak gösterilir.',
  'لا تُجمع عملات مختلفة ولا يُحوَّل بينها.': 'Farklı para birimleri toplanmaz ve birbirine çevrilmez.',
  // الملخص
  'يومي': 'Günlük', 'أسبوعي': 'Haftalık', 'شهري': 'Aylık', 'نسخ': 'Kopyala', 'واتساب': 'WhatsApp', 'تيليجرام': 'Telegram', 'تنزيل (نص)': 'İndir (metin)', 'طباعة': 'Yazdır', 'اختر فرعاً': 'Şube seçin',
  // الإشراف
  'المسؤوليات والمهام المفتوحة': 'Sorumluluklar ve açık işler', 'لا يُقاس الأداء بحالة الاتصال أو آخر نشاط وحدهما؛ انظر المهام المفتوحة والمتأخرة. تعديل الصلاحيات من شاشة': 'Performans yalnızca çevrimiçi durumuyla veya son etkinlikle ölçülmez; açık ve geciken işlere bakın. Yetkiler ilgili şubede şu ekrandan düzenlenir:',
  'الصلاحيات': 'Yetkiler', 'داخل الفرع المعني (لا تُعدَّل من هنا).': '(buradan düzenlenmez).', 'المستخدم': 'Kullanıcı', 'الفرع': 'Şube', 'الدور / النمط': 'Rol / tür', 'مسودات بيع/شراء': 'Satış/alış taslakları', 'طلبات إذن': 'İzin talepleri', 'متابعات تحصيل متأخرة': 'Geciken tahsilat takipleri',
  'تنبيهات مُسندة': 'Atanan uyarılar', 'آخر نشاط': 'Son etkinlik', 'سجل تغييرات الصلاحيات': 'Yetki değişiklikleri kaydı', 'عدّل': 'değiştirdi:', 'أُضيف': 'eklenen', 'أُزيل': 'kaldırılan', 'لا تغييرات مسجَّلة.': 'Kayıtlı değişiklik yok.', 'سجل الاستثناءات الإدارية والتعديلات الحساسة': 'Yönetim istisnaları ve hassas değişiklikler kaydı', 'لا استثناءات.': 'İstisna yok.',
};

export const mgmtText = (ar: string): string => (isTr() ? TEXTS[ar] ?? ar : ar);

type Rule = [RegExp, (m: RegExpExecArray) => string];
const word = (s: string) => TEXTS[s] ?? s;
/** «الخامة اللون — طلبية رقم (العميل)» */
const orderLine = (s: string) => s.replace(/ — طلبية (\S+)( \(|$)/, ' — sipariş $1$2');

const ALERT_RULES: Rule[] = [
  [/^شيك متأخر (.+)$/, (m) => `Geciken çek ${m[1]}`],
  [/^شيك يستحق قريباً (.+)$/, (m) => `Vadesi yaklaşan çek ${m[1]}`],
  [/^(\S+ \S+) · الاستحقاق (\S+)(?: · مظهّر(?: إلى (.+))? \(غير محصّل بعد\))?$/, (m) => `${m[1]} · vade ${m[2]}${m[0].includes('مظهّر') ? ` · ciro edildi${m[3] ? `: ${m[3]}` : ''} (henüz tahsil edilmedi)` : ''}`],
  [/^تجاوز حد الائتمان — (.+)$/, (m) => `Kredi limiti aşıldı — ${m[1]}`],
  [/^الرصيد (.+) > الحد (.+)$/, (m) => `Bakiye ${m[1]} > limit ${m[2]}`],
  [/^تجاوز موعد (التحصيل|السداد) — (.+)$/, (m) => `${m[1] === 'التحصيل' ? 'Tahsilat' : 'Ödeme'} tarihi geçti — ${m[2]}`],
  [/^الموعد (\S+)(?: · المسؤول (.+))?$/, (m) => `Tarih ${m[1]}${m[2] ? ` · sorumlu ${m[2]}` : ''}`],
  [/^مسودة (بيع|شراء) متأخرة (.+)$/, (m) => `Bekleyen ${m[1] === 'بيع' ? 'satış' : 'alış'} taslağı ${m[2]}`],
  [/^(.*) · عمرها (\d+) يوماً$/, (m) => `${m[1]} · ${m[2]} günlük`],
  [/^طلبية متأخرة (.+)$/, (m) => `Geciken sipariş ${m[1]}`],
  [/^(.*) · الموعد (\S+) \(تأخر (\d+) يوماً\)$/, (m) => `${m[1]} · tarih ${m[2]} (${m[3]} gün gecikti)`],
  [/^مصنعية خارجية متأخرة (.+)$/, (m) => `Geciken fason işi ${m[1]}`],
  [/^(.*) · مفتوحة منذ (\d+) يوماً$/, (m) => `${m[1]} · ${m[2]} gündür açık`],
  [/^أمر إنتاج متأخر (.+)$/, (m) => `Geciken üretim emri ${m[1]}`],
  [/^النهاية المخططة (.+)$/, (m) => `Planlanan bitiş ${m[1]}`],
  [/^لون\/اختلاف جديد بالمخزون للكارتيلة (.+)$/, (m) => `${m[1]} kartelası için stokta yeni renk/fark`],
  [/^(.*) — (\d+) لون جديد بالمخزون و(\d+) اختلاف متبقٍ بعد الاعتماد$/, (m) => `${m[1]} — stokta ${m[2]} yeni renk, onaydan sonra kalan ${m[3]} fark`],
  [/^(\d+) لون جديد متاح للكارتيلة (.+)$/, (m) => `${m[2]} kartelası için ${m[1]} yeni renk var`],
  [/^(.*) — (\d+) بالمخزون و(\d+) من شجرة التصنيفات فقط$/, (m) => `${m[1]} — ${m[2]} stokta, ${m[3]} yalnızca sınıflandırmada`],
  [/^احتمال تأخر: (.+)$/, (m) => `Gecikebilir: ${orderLine(m[1])}`],
  [/^التسليم (.+) والجاهزية المتوقعة (.+)$/, (m) => `Teslim ${m[1]}, tahmini hazır ${m[2]}`],
  [/^مرحلة لم تُحدَّث: (.+)$/, (m) => `Aşama güncellenmedi: ${orderLine(m[1])}`],
  [/^آخر تحديث (.+)$/, (m) => `Son güncelleme ${m[1]}`],
  [/^كمية خارج السماحية: (.+)$/, (m) => `Miktar tolerans dışı: ${orderLine(m[1])}`],
  [/^الفرق (.+) \(سماحية (.+)%\) — يحتاج اعتماداً$/, (m) => `Fark ${m[1]} (tolerans %${m[2]}) — onay gerekir`],
  [/^وصلت بضاعة مطابقة: (.+)$/, (m) => `Uygun mal geldi: ${m[1]}`],
  [/^(\d+) توب جديد \((\d+) (كغ|م)\) و(\d+) بند مفتوح يحتاج (\d+) — لا حجز تلقائي$/, (m) => `${m[1]} yeni top (${m[2]} ${m[3] === 'كغ' ? 'kg' : 'm'}), ${m[4]} açık kalem için gereken ${m[5]} — otomatik rezervasyon yok`],
  [/^طلبية جديدة بانتظار المرش: (.+)$/, (m) => `Takip bekleyen yeni sipariş: ${m[1]}`],
  [/^طلب حجز: (.+)$/, (m) => `Rezervasyon talebi: ${orderLine(m[1])}`],
  [/^الكمية (.+)$/, (m) => `Miktar ${m[1]}`],
  [/^متابعة عينة متأخرة (.+)$/, (m) => `Geciken numune takibi ${m[1]}`],
  [/^حان موعد متابعة عينة (.+)$/, (m) => `Numune takip zamanı geldi ${m[1]}`],
  [/^(.*) — الموعد (\S+)(?: \(متأخر (\d+) يوماً\))? — المسؤول: (.+)$/, (m) => `${m[1]} — tarih ${m[2]}${m[3] ? ` (${m[3]} gün gecikti)` : ''} — sorumlu: ${m[4] === 'غير محدد' ? 'belirlenmedi' : m[4]}`],
  [/^عينة (\S+): (.+)$/, (m) => `Numune ${m[1]}: ${word(m[2])}`],
  [/^مناقلة معلّقة (.+)$/, (m) => `Bekleyen transfer ${m[1]}`],
  [/^منذ (\d+) يوماً$/, (m) => `${m[1]} gündür`],
  [/^(\d+) توب بلا موقع تخزين$/, (m) => `Raf yeri olmayan ${m[1]} top`],
  [/^طلب إذن تعديل — (.+)$/, (m) => `Düzenleme izni talebi — ${m[1]}`],
  [/^إهلاك مادي بانتظار الاعتماد (.+)$/, (m) => `Onay bekleyen fire kaydı ${m[1]}`],
  [/^مناقلة بانتظار التأكيد (.+)$/, (m) => `Onay bekleyen transfer ${m[1]}`],
  [/^(.+?) — (\S+)$/, (m) => `${word(m[1])} — ${m[2]}`],
];

/** عنوان أو تفصيل تنبيه/قرار كما خزّنه الخادم. */
export function alertText(s: string): string {
  if (!isTr() || !s) return s;
  if (TEXTS[s]) return TEXTS[s];
  for (const [re, out] of ALERT_RULES) { const m = re.exec(s); if (m) return out(m).replace(/^ · /, ''); }
  return s;
}

const SUMMARY_WORDS: Array<[RegExp, string]> = [
  [/^ملخص يومي — /, 'Günlük özet — '], [/^ملخص أسبوعي — /, 'Haftalık özet — '], [/^ملخص شهري — /, 'Aylık özet — '],
  [/^المبيعات بالمتر: /, 'Metre satışı: '], [/^المبيعات: /, 'Satış: '], [/^المشتريات: /, 'Alış: '], [/^أرصدة الصناديق: /, 'Kasa bakiyeleri: '],
  [/^ذمم العملاء المدينة: /, 'Müşterilerden alacak: '], [/ · ذمم الموردين علينا: /, ' · tedarikçilere borç: '], [/^شيكات قيد التحصيل: (\d+) \(متأخر (\d+)\)$/, 'Tahsildeki çekler: $1 (geciken $2)'],
  [/^طلبيات متأخرة: /, 'Geciken siparişler: '], [/ · مصنعية خارجية متأخرة: /, ' · geciken fason: '], [/ · أوامر إنتاج متأخرة: /, ' · geciken üretim emirleri: '],
  [/^تنبيهات: جديدة (\d+) · معالَجة (\d+) · نشطة (\d+) \(عالية (\d+)\)$/, 'Uyarılar: yeni $1 · çözülen $2 · etkin $3 (yüksek $4)'], [/^قرارات معلّقة: /, 'Bekleyen kararlar: '],
  [/\(السابق: /, '(önceki: '], [/ م \(/, ' m ('], [/ م\)/, ' m)'], [/ · بالكيلو: (.+?) كغ/, ' · kilo: $1 kg'], [/ فاتورة$/, ' fatura'],
];
/** ملخص الفرع النصّي (يومي/أسبوعي/شهري) سطراً سطراً. */
export const summaryText = (text: string): string =>
  (isTr() ? text.split('\n').map((line) => SUMMARY_WORDS.reduce((l, [re, out]) => l.replace(re, out), line)).join('\n') : text);
