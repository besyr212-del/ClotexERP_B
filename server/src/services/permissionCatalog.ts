/**
 * كتالوج الصلاحيات التفصيلية: وحدة (module) × إجراء (action).
 * المصدر الوحيد للواجهة (مصفوفة الصلاحيات) وللحارس المركزي بالخادم، ولربطها بأكواد الصلاحيات القديمة
 * (inventory.manage …) كي تبقى فحوصات المسارات الحالية صحيحة لمن يُضبط له وضع «مخصّص».
 *
 * القاعدة: المستخدم بوضع ROLE (الافتراضي) يسلك كما كان تماماً حسب دوره. المستخدم بوضع CUSTOM تُحصر صلاحياته
 * بما ظُلِّل له في المصفوفة فقط (والمدير admin لا يُقيَّد أبداً).
 */

export type ActionKey = 'view' | 'create' | 'edit' | 'delete' | 'approve' | 'print' | 'export' | 'price' | 'costView' | 'margin' | 'disburse' | 'review' | 'deposit' | 'collect' | 'recordReturn' | 'correct' | 'pause' | 'cancel' | 'restore' | 'substitute' | 'history' | 'endorse' | 'replace' | 'settings';

export const ACTION_LABELS: Record<ActionKey, string> = {
  correct:'تصحيح الارتباط', pause:'إيقاف', cancel:'إلغاء', restore:'استعادة', substitute:'استبدال كارتيلة',history:'السجل الرقابي',
  view: 'عرض',
  create: 'إضافة',
  edit: 'تعديل',
  delete: 'حذف / إلغاء',
  approve: 'اعتماد / ترحيل',
  print: 'طباعة',
  export: 'تصدير',
  price: 'تسعير',
  costView: 'رؤية التكلفة / الأمور المالية',
  margin: 'رؤية هامش الربح',
  disburse: 'صرف',
  review: 'مراجعة',
  deposit: 'إيداع بنكي',
  collect: 'تأكيد التحصيل',
  recordReturn: 'تسجيل ارتجاع',
  endorse: 'تظهير للمورد',
  replace: 'استبدال شيك مرتجع',
  settings: 'إعدادات حسابات الشيكات',
};

export type PermissionModule = {
  code: string;
  name: string;
  /** الاسم التركي بشاشة الصلاحيات؛ بغيابه يُعرض الاسم العربي. */
  nameTr?: string;
  group: string;
  /** بيانات مالية: تُخفى كلها بإلغاء «عرض» أو بزر «بدون بيانات مالية». */
  financial?: boolean;
  actions: ActionKey[];
  /** بادئات مسارات API التي تتبع هذه الوحدة (الأطول يربح). */
  prefixes: string[];
  /** قراءة المسارات (GET) متاحة لكل مستخدم مسجَّل — بيانات مرجعية لازمة لعمل النماذج وغير حساسة. */
  openRead?: boolean;
  /** وحدات يلزم عرضها ضمنياً عند منح أي إجراء كتابة هنا (قوائم الاختيار بالنماذج). */
  needsView?: string[];
  /** ربط إجراءات المصفوفة بأكواد الصلاحيات القديمة. */
  legacy?: Partial<Record<ActionKey, string[]>>;
  /**
   * أكواد قديمة «أساسية» (عرض/إدارة عامة) تُمنح عند أي صلاحية بالوحدة: الحارس المركزي يفرّق بين الإجراءات أصلاً،
   * فلا نترك فحصاً داخلياً قديماً (مثل attendance.manage على قراءة التنبيهات) يرفض ما سمحت به المصفوفة.
   * الإجراءات الدقيقة (اعتماد/صرف/تسعير/تكلفة) تبقى بربطها الحصري في `legacy`.
   */
  legacyAny?: string[];
  /** مسارات قراءة (GET) مفتوحة لكل مستخدم مسجَّل: قوائم الأسماء لازمة للاختيار بالنماذج ولا تحوي أرقاماً مالية. */
  openRoots?: string[];
};

const W = (...codes: string[]) => codes;

export const PERMISSION_GROUPS: { code: string; name: string }[] = [
  { code: 'general', name: 'عام' },
  { code: 'sales', name: 'المبيعات والعملاء' },
  { code: 'purchases', name: 'المشتريات والموردون' },
  { code: 'inventory', name: 'المخزون والمستودعات' },
  { code: 'yarn', name: 'مخزن الخيط' },
  { code: 'cartela', name: 'الكارتيلات' },
  { code: 'treasury', name: 'الخزينة والمالية' },
  { code: 'hr', name: 'الموارد البشرية' },
  { code: 'manufacturing', name: 'التصنيع' },
  { code: 'external', name: 'المصنعية الخارجية' },
  { code: 'partners', name: 'الشركاء' },
  { code: 'system', name: 'النظام والإدارة' },
];

export const PERMISSION_MODULES: PermissionModule[] = [
  { code: 'management', name: 'لوحة إدارة الفرع ومركز التنبيهات', group: 'general', financial: true, actions: ['view', 'edit'], prefixes: ['/api/management'], legacyAny: ['management.view'], legacy: { view: W('management.view'), edit: W('management.view') } },
  { code: 'dashboard', name: 'لوحة التحكم', group: 'general', actions: ['view'], prefixes: [], legacy: { view: W('dashboard.view') } },
  { code: 'dashboard.cash_totals', name: 'مجاميع الصناديق والمقبوضات والمدفوعات بالشاشة الرئيسية', nameTr: 'Ana ekranda kasa, tahsilat ve ödeme toplamları', group: 'general', financial: true, actions: ['view'], prefixes: [], legacy: { view: W('dashboard.cash_totals') } },
  { code: 'reports', name: 'التقارير', group: 'general', financial: true, actions: ['view', 'print', 'export'], prefixes: ['/api/reports'], openRoots: ['/api/reports/dashboard-summary'], legacy: { view: W('reports.view') } },

  { code: 'customers', name: 'العملاء', group: 'sales', actions: ['view', 'create', 'edit', 'delete', 'print', 'export', 'costView'], prefixes: ['/api/customers', '/api/customer-discounts', '/api/reports/customers', '/api/reports/parties'], openRoots: ['/api/customers'], legacyAny: ['customers.view', 'customers.manage'],
    legacy: { view: W('customers.view'), create: W('customers.manage'), edit: W('customers.manage'), delete: W('customers.manage') } },
  { code: 'customers.finance', name: 'عرض المعلومات المالية للعملاء (الأرصدة والمدفوعات في السجل وملف العميل والطباعة والتصدير)', group: 'sales', financial: true, actions: ['view'], prefixes: [], needsView: ['customers'] },
  { code: 'customers.balances', name: 'أرصدة العملاء ومتابعة التحصيل', group: 'sales', financial: true, actions: ['view', 'edit', 'print', 'export'], prefixes: ['/api/party-balances/customers'], needsView: ['customers'] },
  { code: 'customers.audit_log', name: 'سجل رقابة وتدقيق العملاء (للقراءة فقط)', group: 'sales', actions: ['view', 'costView', 'print', 'export'], prefixes: ['/api/party-logs/customers'], legacy: { view: W('customers.view') } },
  { code: 'orders', name: 'أوردرات العملاء', group: 'sales', actions: ['view', 'create', 'edit', 'delete', 'approve', 'print', 'export', 'price'], prefixes: ['/api/customer-orders'],
    needsView: ['customers', 'inventory.items'], legacy: { price: W('orders.price') } },
  { code: 'samples', name: 'العينات والتطوير', group: 'sales', actions: ['view', 'create', 'edit', 'delete', 'approve', 'print', 'export', 'price', 'costView', 'margin'], prefixes: ['/api/samples'],
    needsView: ['customers'], legacy: { view: W('customers.view'), create: W('customers.manage'), edit: W('customers.manage'), delete: W('customers.manage'), approve: W('customers.manage'), price: W('orders.price'), costView: W('samples.cost'), margin: W('samples.margin') } },
  // مساحات عمل العينات المستقلة (التحقق داخل مسارات /api/sample-work): المكتب الفني، التكلفة والتسعير، التنفيذ والتطوير.
  { code: 'samples.tech', name: 'العينات — المكتب الفني', group: 'sales', actions: ['view', 'approve'], prefixes: [],
    legacy: { view: W('samples.tech_view'), approve: W('samples.tech_approve') } },
  { code: 'samples.costing', name: 'العينات — التكلفة والتسعير', group: 'sales', financial: true, actions: ['view', 'edit', 'approve', 'review'], prefixes: [],
    legacy: { view: W('samples.cost'), edit: W('samples.cost_edit'), approve: W('samples.cost_approve'), review: W('samples.history') } },
  { code: 'samples.execution', name: 'العينات — التنفيذ والتطوير', group: 'sales', actions: ['view'], prefixes: [],
    legacy: { view: W('samples.execute') } },
  // التصنيع المباشر لخامة جديدة (المسارات تفحص صلاحياتها داخلياً): عرض / تسجيل / تحديث المراحل / استلام المخزن / إشراف
  { code: 'directmfg', name: 'التصنيع المباشر لخامة جديدة', group: 'sales', actions: ['view', 'create', 'edit', 'approve', 'review', 'delete'], prefixes: [],
    legacy: { view: W('directmfg.view'), create: W('directmfg.register'), edit: W('directmfg.progress'), approve: W('directmfg.receive'), review: W('directmfg.tech'), delete: W('directmfg.manage') } },
  { code: 'samples.library', name: 'العينات — المكتبة وإعادة الاستخدام', group: 'sales', actions: ['view'], prefixes: [], legacy: { view: W('samples.library') } },
  { code: 'sales.invoices', name: 'فواتير البيع', group: 'sales', financial: true, actions: ['view', 'create', 'edit', 'delete', 'approve', 'print', 'export', 'price'], prefixes: ['/api/sales-invoices', '/api/reports/sales'],
    needsView: ['customers', 'inventory.items', 'inventory.rolls', 'inventory.warehouses'], legacy: { price: W('invoices.price') } },
  { code: 'sales.returns', name: 'مرتجعات البيع', group: 'sales', financial: true, actions: ['view', 'create', 'edit', 'delete', 'approve', 'print'], prefixes: ['/api/returns'], needsView: ['customers', 'sales.invoices'] },
  { code: 'cartela', name: 'الكارتيلات (التوليد والمكتبة والألوان)', group: 'cartela', actions: ['view', 'create', 'edit', 'print', 'correct', 'pause', 'cancel', 'restore', 'substitute', 'history'], prefixes: ['/api/cartela'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['customers', 'inventory.items'] },
  { code: 'inventory.stock_cut', name: 'القص المخزني (دون بيع)', group: 'inventory', actions: ['view', 'create', 'edit', 'delete', 'approve', 'print'], prefixes: ['/api/stock-cuts'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['inventory.rolls'] },
  // إلغاء قص لم يُسعَّر: منفصل عن «إضافة» و«حذف» الأتواب، يفحصه المسار نفسه أيضاً مع مستودعات المستخدم.
  { code: 'inventory.cut_cancel', name: 'إلغاء القص قبل تسعيره (القطعة ترجع للمخزون)', nameTr: 'Fiyatlandırılmamış kesimi iptal etme (parça stoğa döner)', group: 'inventory', actions: ['cancel'], prefixes: ['/api/inventory/rolls/cut/:id/cancel'], needsView: ['inventory.rolls'],
    legacy: { cancel: W('inventory.cut_cancel') } },
  // C-046: يغيّر أرباح مبيعات سابقة وينشئ قيوداً، فهو منفصل عن رؤية التكلفة وعن تعديل الأتواب
  { code: 'inventory.general_cost', name: 'تعديل السعر العام للخامة (يغيّر تكلفة المباع والمتبقي)', nameTr: 'Kumaşın genel maliyetini değiştirme (satılan ve kalan malın maliyetini değiştirir)', group: 'inventory', financial: true, actions: ['edit'], prefixes: ['/api/inventory/rolls/general-costs/set'], needsView: ['inventory.rolls'],
    legacy: { edit: W('inventory.general_cost') } },
  { code: 'inspection.send', name: 'الفحص والجودة — الإرسال إلى الفحص (مسؤول المخزون)', group: 'inventory', actions: ['view', 'create', 'delete', 'print'], prefixes: ['/api/inspection/send'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['inventory.rolls'] },
  { code: 'inspection.work', name: 'الفحص والجودة — قسم الفحص (استلام ونتائج ومسودة الاستلام)', group: 'inventory', actions: ['view', 'create', 'edit', 'print'], prefixes: ['/api/inspection/work'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['inventory.rolls'] },
  { code: 'inspection.approve', name: 'الفحص والجودة — مراجعة واعتماد الاستلام (مسؤول مخزون الجاهز)', group: 'inventory', actions: ['view', 'create', 'approve'], prefixes: ['/api/inspection/approve'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['inventory.rolls'] },
  { code: 'inspection.disposal', name: 'الفحص والجودة — قرارات الإدارة (إعدام/مصير الأجزاء المعيبة)', group: 'inventory', actions: ['view', 'create', 'approve'], prefixes: ['/api/inspection/disposal'], legacyAny: ['inventory.manage'], needsView: ['inventory.rolls'] },
  { code: 'inspection.settings', name: 'الفحص والجودة — إدارة أنواع العيوب', group: 'inventory', actions: ['view', 'create', 'edit'], prefixes: ['/api/inspection/settings'], legacyAny: ['inventory.manage'] },
  { code: 'inspection.reports', name: 'الفحص والجودة — التقارير', group: 'inventory', actions: ['view', 'export'], prefixes: ['/api/inspection/reports'], legacyAny: ['inventory.view', 'inventory.manage'] },
  { code: 'inspection.lookups', name: 'الفحص والجودة — مراجع وتتبّع التوب', group: 'inventory', actions: ['view'], prefixes: ['/api/inspection/lookups', '/api/inspection/track'], openRead: true },
  { code: 'cartela.custody', name: 'عهدة وتسليم الكارتيلات', group: 'cartela', actions: ['view', 'create', 'edit', 'delete', 'print'], prefixes: ['/api/cartela-custody'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['customers', 'cartela'] },

  { code: 'suppliers', name: 'الموردون', group: 'purchases', actions: ['view', 'create', 'edit', 'delete', 'print', 'export', 'costView'], prefixes: ['/api/suppliers', '/api/reports/suppliers'], openRoots: ['/api/suppliers'], legacyAny: ['suppliers.view', 'suppliers.manage'],
    legacy: { view: W('suppliers.view'), create: W('suppliers.manage'), edit: W('suppliers.manage'), delete: W('suppliers.manage') } },
  { code: 'suppliers.balances', name: 'أرصدة الموردين ومتابعة السداد', group: 'purchases', financial: true, actions: ['view', 'edit', 'print', 'export'], prefixes: ['/api/party-balances/suppliers'], needsView: ['suppliers'] },
  { code: 'suppliers.audit_log', name: 'سجل رقابة وتدقيق الموردين (للقراءة فقط)', group: 'purchases', actions: ['view', 'costView', 'print', 'export'], prefixes: ['/api/party-logs/suppliers'], legacy: { view: W('suppliers.view') } },
  { code: 'purchases.invoices', name: 'فواتير الشراء', group: 'purchases', financial: true, actions: ['view', 'create', 'edit', 'delete', 'approve', 'print', 'export', 'price'], prefixes: ['/api/purchase-invoices', '/api/reports/purchases'], legacyAny: ['purchases.view', 'purchases.manage'],
    needsView: ['suppliers', 'inventory.items', 'inventory.warehouses'], legacy: { view: W('purchases.view'), create: W('purchases.manage'), edit: W('purchases.manage'), delete: W('purchases.manage'), approve: W('purchases.manage') } },
  { code: 'purchases.import', name: 'استيراد المشتريات (Excel)', group: 'purchases', financial: true, actions: ['view', 'create', 'approve'], prefixes: ['/api/purchases/import'], legacyAny: ['purchases.view', 'purchases.manage'],
    needsView: ['suppliers'], legacy: { view: W('purchases.view'), create: W('purchases.manage'), approve: W('purchases.manage') } },

  { code: 'inventory.items', name: 'تعريف الخامات والتصنيفات', group: 'inventory', actions: ['view', 'create', 'edit', 'delete', 'print', 'export'], prefixes: ['/api/fabric', '/api/inventory/fabric-classification'], legacyAny: ['inventory.view', 'inventory.manage'],
    legacy: { view: W('inventory.view'), create: W('inventory.manage'), edit: W('inventory.manage'), delete: W('inventory.manage') } },
  { code: 'inventory.rolls', name: 'الأتواب (الرولات) والجرد — «اعتماد» = تعديل تاريخ الحركة', group: 'inventory', actions: ['view', 'create', 'edit', 'delete', 'print', 'export', 'approve', 'costView'], prefixes: ['/api/inventory/rolls', '/api/stocktake', '/api/inventory/stock-import', '/api/labels', '/api/intake-operations', '/api/intake-dispatch-slips', '/api/reports/inventory', '/api/reports/inventory-summary', '/api/reports/printing'], legacyAny: ['inventory.view', 'inventory.manage'],
    needsView: ['inventory.items', 'inventory.warehouses'], legacy: { view: W('inventory.view'), create: W('inventory.manage'), edit: W('inventory.manage'), delete: W('inventory.manage') } },
  { code: 'inventory.yarn', name: 'مخزن الخيط (الدفعات والحركات)', group: 'yarn', actions: ['view', 'create', 'edit', 'delete', 'print', 'export', 'costView'], prefixes: ['/api/inventory/yarn-lots', '/api/yarn/categories'], legacyAny: ['inventory.view', 'inventory.manage'],
    legacy: { view: W('inventory.view'), create: W('inventory.manage'), edit: W('inventory.manage'), delete: W('inventory.manage'), costView: W('inventory.yarn.cost.view') } },
  { code: 'purchases.receiving', name: 'استلام المشتريات في المخازن (بلا أسعار)', group: 'inventory', actions: ['view', 'create', 'edit'], prefixes: ['/api/purchase-receiving'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['inventory.warehouses'],
    legacy: { view: W('inventory.view'), create: W('inventory.manage'), edit: W('inventory.manage') } },
  // إدارة تصنيفات الخامات: صلاحية مستقلة تُمنح/تُمنع من شاشة المستخدمين (لا تُمنح تلقائياً لأحد غير المدير).
  // عرض = تدقيق + سجل العمليات؛ تعديل = تعديل الأسماء/الأكواد + نقل/فصل الأتواب؛ اعتماد = الدمج + التصحيح الجماعي + التراجع؛
  // حذف = تعطيل التعريفات غير المستخدمة؛ مراجعة = تدقيق الاستيرادات السابقة.
  { code: 'inventory.taxonomy', name: 'إدارة تصنيفات الخامات (تعديل/دمج/نقل/تعارضات)', group: 'inventory', actions: ['view', 'edit', 'approve', 'delete', 'review'], prefixes: [],
    legacy: { view: W('taxonomy.audit', 'taxonomy.view_log'), edit: W('taxonomy.edit', 'taxonomy.move'), approve: W('taxonomy.merge', 'taxonomy.approve_bulk', 'taxonomy.undo'), delete: W('taxonomy.delete'), review: W('taxonomy.audit_imports') } },
  // N-0226 تعارضات التصنيفات: عرض = مشاهدة التعارضات ومسوداته الخاصة؛ إضافة = إنشاء مسودة وتصحيح بيانات الإدخال؛ تعديل = استكمال/تعديل مسودته؛
  // اعتماد = إضافة درجة لونية جديدة + استكمال مسودات الآخرين؛ مراجعة = مشاهدة مسودات جميع الموظفين وسجل العمليات؛ حذف = رفض/إلغاء مسودات الآخرين.
  // التراجع عن التصحيح وشجرة التصنيف تبقى بصلاحية inventory.taxonomy (لا تُكرَّر هنا).
  { code: 'inventory.entry_conflicts', name: 'تعارضات التصنيفات (مسودات وتصحيح الإدخال)', group: 'inventory', actions: ['view', 'create', 'edit', 'approve', 'review', 'delete'], prefixes: ['/api/entry-conflicts'],
    legacy: { approve: W('taxonomy.edit'), review: W('taxonomy.edit'), delete: W('taxonomy.edit') } },
  // تغيير وحدة التوب (متر/كيلو): تعديل = تغيير الوحدة؛ حذف/إلغاء = التراجع.
  { code: 'inventory.roll_unit', name: 'تغيير وحدة قياس التوب (متر/كيلو)', group: 'inventory', actions: ['view', 'edit', 'delete'], prefixes: [],
    legacy: { edit: W('inventory.change_roll_unit'), delete: W('inventory.undo_roll_unit') } },
  // إدارة حجوزات البضاعة (المخزن): عرض/إنشاء/تعديل (أتواب، ربط أوردر، تمديد)/حذف = إلغاء الحجز وحذف المسودات/طباعة/تصدير/مراجعة = سجل العمليات.
  { code: 'inventory.reservations', name: 'إدارة حجوزات البضاعة (المخزن)', group: 'inventory', actions: ['view', 'create', 'edit', 'delete', 'print', 'export', 'review'], prefixes: ['/api/stock-reservations'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['inventory.rolls', 'customers', 'inventory.warehouses'],
    legacy: { view: W('inventory.view'), create: W('inventory.manage'), edit: W('inventory.manage'), delete: W('inventory.manage') } },
  // صلاحيات فرعية مستقلة تُمنح/تُمنع بمعزل عن «إضافة/تعديل الحجز»: إرسال للمحاسبة، أتواب الحجز، ربط الأوردر، التمديد.
  { code: 'inventory.reservations_send', name: 'حجوزات البضاعة — إرسال للمحاسبة للتسعير والفوترة', group: 'inventory', actions: ['create'], prefixes: ['/api/stock-reservations/send'], needsView: ['inventory.reservations'] },
  { code: 'inventory.reservations_rolls', name: 'حجوزات البضاعة — إضافة وإزالة الأتواب', group: 'inventory', actions: ['edit'], prefixes: ['/api/stock-reservations/rolls'], needsView: ['inventory.reservations', 'inventory.rolls'] },
  { code: 'inventory.reservations_order', name: 'حجوزات البضاعة — ربط الأوردر وفك الارتباط', group: 'inventory', actions: ['edit'], prefixes: ['/api/stock-reservations/order-link'], needsView: ['inventory.reservations', 'orders'] },
  { code: 'inventory.reservations_extend', name: 'حجوزات البضاعة — تمديد المدة', group: 'inventory', actions: ['edit'], prefixes: ['/api/stock-reservations/extend'], needsView: ['inventory.reservations'] },
  // الجانب المحاسبي للحجز: عرض الطلبات المرسلة، بدء المعالجة، إعادة للمخزن، التسعير والأسعار، اعتماد البيع. لا تُمنح لموظف المخزن تلقائياً.
  { code: 'inventory.reservations_accounting', name: 'حجوزات البضاعة — التسعير والفوترة (المحاسبة)', group: 'inventory', financial: true, actions: ['view', 'edit', 'price', 'approve'], prefixes: ['/api/stock-reservations/accounting'], needsView: ['inventory.reservations', 'sales.invoices'] },
  { code: 'inventory.transfers', name: 'تحويلات المخزون', group: 'inventory', actions: ['view', 'create', 'edit', 'delete', 'approve', 'print'], prefixes: ['/api/inventory/transfers'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['inventory.rolls', 'inventory.warehouses'],
    legacy: { view: W('inventory.view'), create: W('inventory.manage'), edit: W('inventory.manage'), approve: W('inventory.manage') } },
  { code: 'inventory.waste', name: 'الهالك والإتلاف', group: 'inventory', actions: ['view', 'create', 'edit', 'delete', 'approve'], prefixes: ['/api/inventory/waste'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['inventory.rolls'],
    legacy: { view: W('inventory.view'), create: W('inventory.manage'), edit: W('inventory.manage'), approve: W('inventory.manage') } },
  { code: 'inventory.warehouses', name: 'المستودعات والمواقع والمناطق', group: 'inventory', actions: ['view', 'create', 'edit', 'delete'], prefixes: ['/api/warehouses', '/api/warehouse-locations', '/api/warehouse-zones'], legacyAny: ['inventory.view', 'inventory.manage'], openRead: true,
    legacy: { create: W('inventory.manage'), edit: W('inventory.manage'), delete: W('inventory.manage') } },
  { code: 'inventory.print_log', name: 'سجل طباعة الستيكرات', group: 'inventory', actions: ['view', 'export'], prefixes: ['/api/labels/print-log'] },
  { code: 'inventory.movements', name: 'سجل حركة المخزون', group: 'inventory', actions: ['view', 'print', 'export'], prefixes: ['/api/inventory-movements-log'] },

  { code: 'treasury.cashboxes', name: 'الصناديق والتحويلات بينها', group: 'treasury', financial: true, actions: ['view', 'create', 'edit', 'delete', 'print', 'export'], prefixes: ['/api/cashboxes', '/api/cashbox-transfers', '/api/reports/cashbox-summary'] },
  { code: 'treasury.vouchers', name: 'سندات القبض والصرف', group: 'treasury', financial: true, actions: ['view', 'create', 'edit', 'delete', 'approve', 'print', 'export'], prefixes: ['/api/vouchers', '/api/reports/vouchers-summary'], needsView: ['customers', 'suppliers', 'treasury.cashboxes'] },
  { code: 'treasury.checks', name: 'خزينة الشيكات', group: 'treasury', financial: true, actions: ['view', 'create', 'edit', 'approve', 'deposit', 'collect', 'recordReturn', 'endorse', 'replace', 'settings', 'print', 'export'], prefixes: ['/api/checks'], needsView: ['treasury.cashboxes'] },
  { code: 'treasury.check_images', name: 'صور الشيكات', group: 'treasury', financial: true, actions: ['view', 'create', 'edit', 'delete'], prefixes: ['/api/check-images'], needsView: ['treasury.checks'] },
  { code: 'treasury.exchange', name: 'أسعار الصرف', group: 'treasury', financial: true, actions: ['view', 'edit'], prefixes: ['/api/exchange-rates'], openRead: true },
  { code: 'treasury.partners', name: 'الشركاء والتمويل (حسابات جارية)', group: 'treasury', financial: true, actions: ['view', 'create', 'edit', 'delete', 'approve', 'print', 'export'], prefixes: ['/api/partner-accounts'], needsView: ['treasury.cashboxes', 'treasury.vouchers'] },
  { code: 'finance.expenses', name: 'المصاريف التشغيلية', group: 'treasury', financial: true, actions: ['view', 'create', 'edit', 'delete', 'approve', 'print', 'export'], prefixes: ['/api/expenses'], needsView: ['treasury.cashboxes'] },
  { code: 'finance.period_lock', name: 'إقفال الفترات المحاسبية (منع الحركات بتواريخ مقفلة)', group: 'treasury', financial: true, actions: ['view', 'edit'], prefixes: ['/api/accounting-period-lock'] },
  { code: 'finance.accounts', name: 'شجرة الحسابات (إنشاء وتعديل وإيقاف)', group: 'treasury', financial: true, actions: ['view', 'create', 'edit', 'delete'], prefixes: ['/api/accounts-tree'] },
  { code: 'finance.account_balances', name: 'أرصدة الحسابات وكشوفها', group: 'treasury', financial: true, actions: ['view', 'print', 'export'], prefixes: ['/api/accounts-tree/balances', '/api/accounts-tree/statement'], needsView: ['finance.accounts'] },
  { code: 'finance.direct_accounts', name: 'استخدام الحسابات المباشرة في السندات', group: 'treasury', financial: true, actions: ['view', 'create'], prefixes: ['/api/accounts-tree/usable'] },
  { code: 'finance.custody', name: 'العهد المالية (إنشاء/صرف/إعادة/إقفال)', group: 'treasury', financial: true, actions: ['view', 'create', 'edit', 'approve', 'disburse', 'delete', 'print', 'export'], prefixes: ['/api/custody'], needsView: ['treasury.cashboxes'] },
  { code: 'finance.custody_settlements', name: 'تسويات العهد (تسجيل/اعتماد/عكس)', group: 'treasury', financial: true, actions: ['view', 'create', 'approve', 'delete', 'print', 'export'], prefixes: ['/api/custody-settlements'], needsView: ['finance.custody'] },
  { code: 'finance.gl_reports', name: 'التقارير المحاسبية (ميزان المراجعة، الأرباح والخسائر، دفتر الأستاذ)', group: 'treasury', financial: true, actions: ['view', 'print', 'export'], prefixes: ['/api/accounting-reports'] },
  { code: 'finance.ledger', name: 'القيود المحاسبية والتدقيق المالي', group: 'treasury', financial: true, actions: ['view', 'create', 'approve', 'print', 'export'], prefixes: ['/api/finance', '/api/financial-audit', '/api/reports/financial'] },

  { code: 'hr.payroll', name: 'الرواتب', group: 'hr', financial: true, actions: ['view', 'create', 'edit', 'delete', 'approve', 'disburse', 'review', 'print', 'export'], prefixes: ['/api/payroll', '/api/reports/payroll', '/api/reports/payroll-summary'], legacyAny: ['payroll.view', 'payroll.manage'],
    legacy: { view: W('payroll.view'), create: W('payroll.manage'), edit: W('payroll.manage'), delete: W('payroll.manage'), approve: W('payroll.approve'), disburse: W('payroll.disburse'), review: W('payroll.review') } },
  // السلف بصلاحيات مستقلة عن الرواتب: طلب/تعديل (الموارد البشرية)، مراجعة (المراقبة)، اعتماد وصرف (المالك).
  { code: 'hr.advances', name: 'السلف والأقساط', group: 'hr', financial: true, actions: ['view', 'create', 'edit', 'approve', 'disburse', 'review', 'print', 'export'],
    prefixes: ['/api/payroll/advances', '/api/payroll/advance-installments'], needsView: ['hr.payroll'],
    legacy: { view: W('advances.view'), create: W('advances.create'), edit: W('advances.edit'), approve: W('advances.approve'), disburse: W('advances.disburse'), review: W('advances.review') } },
  // أرصدة الإجازات: عرض / استيراد (create) / تعديل / اعتماد / تراجع عن دفعة (delete) / طباعة / تصدير — مستقلة عن الرواتب.
  { code: 'hr.leave_balances', name: 'أرصدة الإجازات', group: 'hr', financial: true, actions: ['view', 'create', 'edit', 'approve', 'delete', 'print', 'export'], prefixes: ['/api/payroll/leave-ledger'], needsView: ['hr.payroll'],
    legacy: { view: W('leave_balances.view'), create: W('leave_balances.create'), edit: W('leave_balances.edit'), approve: W('leave_balances.approve'), delete: W('leave_balances.delete'), print: W('leave_balances.view'), export: W('leave_balances.view') } },
  { code: 'hr.attendance', name: 'الحضور والانصراف', group: 'hr', actions: ['view', 'create', 'edit', 'delete', 'approve', 'review', 'print', 'export'], prefixes: ['/api/attendance'], legacyAny: ['attendance.manage'],
    legacy: { create: W('attendance.manage'), edit: W('attendance.manage'), delete: W('attendance.manage'), approve: W('attendance.approve'), review: W('attendance.review') } },

  { code: 'manufacturing.dashboard', name: 'لوحة التصنيع', group: 'manufacturing', actions: ['view'], prefixes: [], legacy: { view: W('manufacturing.dashboard.view') } },
  { code: 'manufacturing.reference', name: 'تعريفات التصنيع والمواصفات', group: 'manufacturing', actions: ['view', 'create', 'edit', 'delete', 'approve'], prefixes: ['/api/manufacturing/reference', '/api/manufacturing'],
    legacy: { view: W('manufacturing.reference.view', 'manufacturing.specifications.view'), create: W('manufacturing.reference.manage', 'manufacturing.specifications.import', 'manufacturing.quality.catalog.manage'), edit: W('manufacturing.reference.manage', 'manufacturing.quality.catalog.manage'), delete: W('manufacturing.reference.manage'), approve: W('manufacturing.specifications.approve') } },
  { code: 'manufacturing.spec_cards', name: 'بطاقات المواصفات (المكتبة المرجعية)', group: 'manufacturing', actions: ['view', 'create', 'edit', 'delete', 'print', 'export'], prefixes: ['/api/manufacturing/spec-cards'], needsView: ['inventory.items'],
    legacy: { view: W('manufacturing.specifications.view'), create: W('manufacturing.specifications.import'), edit: W('manufacturing.specifications.import'), delete: W('manufacturing.specifications.approve'), print: W('manufacturing.specifications.view'), export: W('manufacturing.specifications.view') } },
  { code: 'manufacturing.workorders', name: 'أوامر الإنتاج', group: 'manufacturing', actions: ['view', 'create', 'edit', 'delete', 'approve', 'print'], prefixes: ['/api/manufacturing/work-orders'],
    legacy: { view: W('manufacturing.work_orders.view'), create: W('manufacturing.work_orders.manage'), edit: W('manufacturing.work_orders.manage'), delete: W('manufacturing.work_orders.manage'), approve: W('manufacturing.work_orders.release') } },
  { code: 'manufacturing.warping', name: 'التسدية', group: 'manufacturing', actions: ['view', 'create', 'edit', 'delete', 'approve', 'print'], prefixes: ['/api/manufacturing/warping'],
    legacy: { view: W('manufacturing.warping.view'), create: W('manufacturing.warping.manage'), edit: W('manufacturing.warping.manage'), delete: W('manufacturing.warping.manage'), approve: W('manufacturing.warping.quality', 'manufacturing.yarn_issue.approve') } },
  { code: 'manufacturing.sizing', name: 'التصميغ', group: 'manufacturing', actions: ['view', 'create', 'edit', 'delete', 'print'], prefixes: ['/api/manufacturing/sizing'],
    legacy: { view: W('manufacturing.sizing.view'), create: W('manufacturing.sizing.manage'), edit: W('manufacturing.sizing.manage'), delete: W('manufacturing.sizing.manage') } },
  { code: 'manufacturing.weaving', name: 'النسج والإنتاج', group: 'manufacturing', actions: ['view', 'create', 'edit', 'delete', 'approve', 'print'], prefixes: ['/api/manufacturing/weaving'],
    legacy: { view: W('manufacturing.weaving.view'), create: W('manufacturing.weaving.manage'), edit: W('manufacturing.weaving.manage'), delete: W('manufacturing.weaving.manage'), approve: W('manufacturing.raw_inspection.manage') } },
  { code: 'manufacturing.quality', name: 'الجودة والفحص', group: 'manufacturing', actions: ['view', 'create', 'edit', 'approve'], prefixes: ['/api/manufacturing/quality'],
    legacy: { create: W('manufacturing.raw_inspection.manage'), edit: W('manufacturing.raw_inspection.manage'), approve: W('manufacturing.raw_inspection.manage', 'manufacturing.warping.quality') } },
  { code: 'manufacturing.costing', name: 'تكاليف الإنتاج', group: 'manufacturing', financial: true, actions: ['view', 'edit', 'approve', 'print', 'export'], prefixes: ['/api/manufacturing/costing'],
    legacy: { view: W('manufacturing.cost.view'), edit: W('manufacturing.cost.manage'), approve: W('manufacturing.cost.manage') } },
  { code: 'manufacturing.reports', name: 'تقارير الإنتاج', group: 'manufacturing', actions: ['view', 'print', 'export'], prefixes: ['/api/manufacturing/print'],
    legacy: { view: W('manufacturing.reports.view'), print: W('manufacturing.reports.print'), export: W('manufacturing.reports.export') } },

  { code: 'external.jobs', name: 'مهام المصنعية الخارجية', group: 'external', actions: ['view', 'create', 'edit', 'delete', 'approve', 'price', 'print'], prefixes: ['/api/external-jobs'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['suppliers', 'inventory.rolls'], legacy: { view: W('inventory.view'), create: W('inventory.manage'), edit: W('inventory.manage') } },
  { code: 'external.entry', name: 'إدخال المصنعية الخارجية (المعالجة والاستلام)', group: 'external', actions: ['view', 'create', 'edit', 'delete', 'print'], prefixes: ['/api/external-jobs/processing', '/api/external-jobs/:id/processing', '/api/external-jobs/:id/void-processing', '/api/external-jobs/:id/receipt', '/api/external-jobs/:id/lines/:lineId/receive', '/api/supplier-external/legacy-receipt'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['external.jobs', 'suppliers', 'inventory.rolls'], legacy: { view: W('inventory.view'), create: W('inventory.manage'), edit: W('inventory.manage') } },
  { code: 'external.supplier_services', name: 'خدمات وتصنيفات موردي المصنعية (ربط الخدمات والاستلام المرحّل)', group: 'external', actions: ['view', 'edit', 'print', 'export'], prefixes: ['/api/supplier-external'], legacyAny: ['inventory.view', 'inventory.manage'], needsView: ['suppliers'], legacy: { view: W('inventory.view'), edit: W('inventory.manage') } },
  { code: 'external.service_catalog', name: 'إدارة دليل خدمات المصنعية وتصنيفات الموردين وربط خدمات الموردين (منفصلة عن استخدامها)', group: 'external', actions: ['view', 'create', 'edit'], prefixes: ['/api/external-jobs/preparation-types', '/api/supplier-external/categories', '/api/supplier-external/suppliers/:id/services', '/api/supplier-external/bulk-services', '/api/supplier-external/unlinked-suppliers'], openRead: true, legacyAny: ['inventory.view'], needsView: ['suppliers'] },
  { code: 'external.prices', name: 'أسعار خدمات موردي المصنعية', group: 'external', financial: true, actions: ['view', 'create'], prefixes: ['/api/supplier-external/suppliers/:id/prices'], needsView: ['external.supplier_services'] },
  { code: 'external.billing', name: 'مصنعيات بانتظار التسعير وفواتير خدمات المصنعية', group: 'external', financial: true, actions: ['view', 'create', 'edit', 'approve', 'print', 'export'], prefixes: ['/api/external-billing'], needsView: ['external.jobs', 'suppliers'] },
  { code: 'external.invoice_edit', name: 'تعديل فاتورة مصنعية معتمدة (بقيد تسوية مع بقاء الرقم)', group: 'external', financial: true, actions: ['edit'], prefixes: ['/api/external-invoice-revisions'], needsView: ['external.billing'] },
  { code: 'external.service_cancel', name: 'إلغاء واستعادة خدمة داخل فاتورة مصنعية معتمدة', group: 'external', financial: true, actions: ['edit'], prefixes: [], needsView: ['external.billing'] },
  { code: 'external.matching', name: 'تسوية إرساليات المصنعية', group: 'external', financial: true, actions: ['view', 'approve'], prefixes: ['/api/external-job-matching'] },

  { code: 'partners', name: 'الشركاء', group: 'partners', actions: ['view', 'create', 'edit', 'delete', 'print'], prefixes: [] },
  { code: 'system.settings', name: 'إعدادات النظام', group: 'system', actions: ['view', 'edit'], prefixes: [], legacy: { view: W('settings.view'), edit: W('settings.manage') } },
  { code: 'system.users', name: 'المستخدمون والصلاحيات', group: 'system', actions: ['view', 'create', 'edit', 'delete'], prefixes: [], legacy: { view: W('users.manage'), create: W('users.manage'), edit: W('users.manage'), delete: W('users.manage') } },
  { code: 'system.ai', name: 'المساعد الذكي', group: 'system', actions: ['view'], prefixes: ['/api/ai', '/api/v1/ai'] },
];

export const permissionCode = (moduleCode: string, action: ActionKey) => `p:${moduleCode}.${action}`;

export const ALL_MATRIX_CODES: string[] = PERMISSION_MODULES.flatMap((m) => m.actions.map((a) => permissionCode(m.code, a)));
const VALID = new Set(ALL_MATRIX_CODES);
export const isMatrixCode = (c: string) => VALID.has(c);

const byCode = new Map(PERMISSION_MODULES.map((m) => [m.code, m]));

/** يكمّل المجموعة: أي كتابة تستلزم «عرض» الوحدة نفسها وعرض الوحدات التي تحتاجها نماذجها. */
export function expandImplied(codes: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const c of codes) if (VALID.has(c)) out.add(c);
  for (const code of [...out]) {
    const [mod, action] = [code.slice(2, code.lastIndexOf('.')), code.slice(code.lastIndexOf('.') + 1)];
    const m = byCode.get(mod);
    if (!m) continue;
    if (action !== 'view' && m.actions.includes('view')) out.add(permissionCode(mod, 'view'));
    if (action !== 'view') for (const dep of m.needsView ?? []) if (byCode.get(dep)?.actions.includes('view')) out.add(permissionCode(dep, 'view'));
  }
  return out;
}

/** الأكواد القديمة التي يجب أن يحملها المستخدم ليعمل أي فحص `requirePermission` موجود بالمسارات. */
export function legacyCodesFor(codes: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const c of codes) {
    if (!VALID.has(c)) continue;
    const mod = c.slice(2, c.lastIndexOf('.'));
    const action = c.slice(c.lastIndexOf('.') + 1) as ActionKey;
    const m = byCode.get(mod);
    for (const l of m?.legacy?.[action] ?? []) out.add(l);
    for (const l of m?.legacyAny ?? []) out.add(l);
  }
  return [...out];
}

/** الأكواد التي يحملها المستخدم بوضع CUSTOM: المصفوفة بعد الاستكمال + الأكواد القديمة المقابلة. */
export function effectiveCustomPermissions(selected: Iterable<string>): string[] {
  const matrix = expandImplied(selected);
  return [...matrix, ...legacyCodesFor(matrix)];
}

const OPEN_PATH_PARTS = /\/(search|preview|lookup|resolve|calculate|calc|validate|check-duplicate|next-barcode|next-no|suggest)(\/|$|\?)/i;
const APPROVE_PARTS = /\/(confirm|approve|post|finalize|close|transition|release|resolve-defect|settlements|inventory-complete|inventory-reopen|clear|deposit|return|settle|approve-shortage|approve-charge|service-pricing|cost-allocation)(\/|$|\?)/i;
const REVIEW_PARTS = /\/review(\/|$|\?)/i;
const DISBURSE_PARTS = /\/disburse(\/|$|\?)/i;
const PRINT_PARTS = /\/(print|pdf)(\/|$|\?)/i;
const EXPORT_PARTS = /\/(export|excel|xlsx|download)(\/|$|\?)/i;
const CANCEL_PARTS = /\/(cancel|void|delete|remove)(\/|$|\?)/i;

export type RoutePolicy = { module: PermissionModule; action: ActionKey; code: string; open: boolean } | null;

function moduleFor(url: string): PermissionModule | null {
  let best: { m: PermissionModule; len: number } | null = null;
  for (const m of PERMISSION_MODULES) for (const p of m.prefixes) {
    if ((url === p || url.startsWith(p + '/') || url.startsWith(p + '?')) && (!best || p.length > best.len)) best = { m, len: p.length };
  }
  return best?.m ?? null;
}

/** يحدد الصلاحية المطلوبة لمسار + طريقة HTTP. null = غير مقيَّد مركزياً (مصادقة فقط). */
export function resolveRoutePolicy(routeUrl: string, method: string): RoutePolicy {
  const m = moduleFor(routeUrl);
  if (!m) return null;
  const prefix = m.prefixes.filter((p) => routeUrl === p || routeUrl.startsWith(p + '/')).sort((a, b) => b.length - a.length)[0] ?? '';
  const rest = routeUrl.slice(prefix.length) || '/';
  const verb = method.toUpperCase();
  let action: ActionKey;
  if(m.code==='cartela' && rest.includes('/lifecycle/')){
    const name=rest.split('/').pop();
    action=name==='items'?'correct':name as ActionKey;
  } else if (m.code === 'inventory.cut_cancel') {
    action = 'cancel';
  } else if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') {
    action = EXPORT_PARTS.test(rest) ? 'export' : PRINT_PARTS.test(rest) ? 'print' : 'view';
  } else if (OPEN_PATH_PARTS.test(rest) && verb === 'POST') {
    action = 'view';
  } else if (verb === 'DELETE' || CANCEL_PARTS.test(rest)) {
    action = 'delete';
  } else if (prefix === '/api/entry-conflicts' && /^\/shade\/?$/i.test(rest)) {
    action = 'approve';
  } else if (prefix === '/api/entry-conflicts' && /^\/drafts\/[^/]+\/(claim|release|status)\/?$/i.test(rest)) {
    action = 'edit'; // التمييز بين مسودته ومسودة غيره داخل المسار نفسه
  } else if (prefix === '/api/checks' && /^\/(accounting-settings)\/?$/i.test(rest)) {
    action = 'settings';
  } else if (prefix === '/api/checks' && /^\/[^/]+\/replace\/?$/i.test(rest)) {
    action = 'replace';
  } else if (prefix === '/api/checks' && /^\/[^/]+\/(deposit|clear|return)\/?$/i.test(rest)) {
    // CHEQUE_POLICY_V2: إيداع / تأكيد تحصيل / ارتجاع كلٌّ بصلاحيته المستقلة
    action = /\/deposit/i.test(rest) ? 'deposit' : /\/clear/i.test(rest) ? 'collect' : 'recordReturn';
  } else if (REVIEW_PARTS.test(rest)) {
    action = 'review';
  } else if (DISBURSE_PARTS.test(rest)) {
    action = 'disburse';
  } else if (prefix === '/api/external-billing' && /^\/documents\/services(\/preview)?\/?$/i.test(rest)) {
    // إضافة خدمة ناقصة بعد الاستلام (ومعاينتها) بصلاحية «تعديل» على الفوترة، مع إبقاء إصدار الفواتير وتعديل الفواتير المعتمدة مستقلّين.
    action = 'edit';
  } else if (prefix === '/api/inventory/rolls' && /^\/bulk-status\/?$/i.test(rest)) {
    // N-0234: التعطيل الجماعي وإعادة التفعيل يتبعان صلاحية «تعديل» على الأتواب (مطابقاً لـ PATCH /:id/status).
    action = 'edit';
  } else if (prefix === '/api/intake-operations' && /^\/[^/]+\/finalize\/?$/i.test(rest)) {
    // إنهاء عملية الإدخال ينشئ مسودات فقط (إرسالية/مسودة مرتجع أو بيع) يحاسب عليها المحاسب لاحقاً؛ يكفي مَن يُدخل الأتواب (قرار المالك 2026-12-19).
    action = 'create';
  } else if (APPROVE_PARTS.test(rest)) {
    action = 'approve';
  } else if (PRINT_PARTS.test(rest)) {
    action = 'print';
  } else if (EXPORT_PARTS.test(rest)) {
    action = 'export';
  } else {
    action = verb === 'POST' ? 'create' : 'edit';
  }
  // تعليم قسط سلفة مدفوعاً = اعتماد (المالك)، لا «تعديل» الموارد البشرية.
  if (m.code === 'hr.advances' && /\/mark-paid(\/|$|\?)/i.test(rest)) action = 'approve';
  // إجراء غير مُعرَّف للوحدة ← أقرب إجراء متاح.
  const fallback: Partial<Record<ActionKey, ActionKey>> = { approve: 'edit', delete: 'edit', print: 'view', export: 'view', create: 'edit', price: 'edit', costView: 'view', margin: 'view', review: 'approve', disburse: 'approve' };
  let guard = 0;
  while (!m.actions.includes(action) && fallback[action] && guard++ < 4) action = fallback[action]!;
  if (!m.actions.includes(action)) action = 'view';
  const normalized = routeUrl.length > 1 && routeUrl.endsWith('/') ? routeUrl.slice(0, -1) : routeUrl;
  const openRoot = verb === 'GET' && (m.openRoots ?? []).includes(normalized);
  return { module: m, action, code: permissionCode(m.code, action), open: (Boolean(m.openRead) && action === 'view') || openRoot };
}
