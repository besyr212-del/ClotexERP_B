export interface InventoryBatch {
  id: string;
  batchNumber: string;
  productionDate?: string;
  expiryDate?: string;
  initialQuantity: number;
  currentQuantity: number;
  costPrice?: number;
  materialComposition?: string;
  supplierDetails?: string;
}

export interface CategoryItem {
  id: string;
  fabricCode: string;
  colorName: string;
  colorCode: string;
}

export interface CategoryNode {
  id: string;
  name: string;
  expanded?: boolean;
  children?: CategoryNode[];
}

export interface Category {
  id: string;
  name: string;
  expanded?: boolean;
  items: CategoryItem[];
}

export interface FabricItem {
  id: string;
  qrCode: string;
  name: string;
  fabricCode: string;
  colorName: string;
  colorCode: string;
  lengthType: 'meter' | 'yard';
  length: number;
  rollWidth: number;
  weight: number;
  warehouseId?: string; // ID of the warehouse where this item is stored
  costPrice: number;
  sellingPrice: number;
  status: 'available' | 'low_stock' | 'out_of_stock';
  barcode?: string; // Optional user-defined barcode string
  imageUrl?: string;

  // Keep legacy optional for backward compatibility
  type?: string;
  yards?: number;
  meters?: number;
  rollNumber?: string;
  trackBatches?: boolean;
  batches?: InventoryBatch[];
  minStockLevel?: number;
  designNumber?: string;
  lotNumber?: string;
  supplierBarcode?: string;
  qualityGrade?: string;
  internalRollId?: string;
}

export interface Warehouse {
  id: string;
  code: string;
  name: string;
  type: 'main' | 'branch' | 'showroom';
  location: string;
  manager: string;
  phone: string;
  capacityMetric: string; // e.g., square meters or rolls
  capacityValue: number;
  status: 'active' | 'inactive';
}

export interface Customer {
  id: string;
  name: string;
  phone: string;
  address: string;
  balance: number;
}

export interface Supplier {
  id: string;
  name: string;
  phone: string;
  address?: string;
  company: string;
  balance: number;
}

export interface Invoice {
  id: string;
  date: string;
  type: 'sale' | 'purchase';
  partyId: string; // customerId or supplierId
  /** اسم العميل أو المورد من استجابة الخادم (JOIN) عند عرض فاتورة محفوظة */
  partyDisplayName?: string;
  /** الخادم أخفى أسعار الفاتورة عن هذا المستخدم: أصفارها ليست قيماً. */
  moneyHidden?: boolean;
  /** رقم هاتف العميل أو المورد من استجابة الخادم (JOIN) — لا يعتمد على تحميل قائمة العملاء/الموردين بالمتجر */
  partyPhone?: string;
  /** عنوان العميل أو المورد من استجابة الخادم (JOIN) */
  partyAddress?: string;
  invoiceNumber?: string;
  currency?: string;
  exchangeRateToUsd?: number;
  warehouse?: string;
  notes?: string;
  subtotal?: number;
  discountTotal?: number;
  taxTotal?: number;
  totalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  /** مجموع المرتجعات المؤكدة المرحّلة على فاتورة البيع. */
  returnedAmount?: number;
  subtotalUsd?: number;
  discountUsd?: number;
  taxUsd?: number;
  totalAmountUsd?: number;
  paidAmountUsd?: number;
  remainingAmountUsd?: number;
  items: InvoiceItem[];
  /** حالة الدفع (من payment_status في الخادم) — يُفضّل استخدام paymentStatus للوضوح */
  status: 'paid' | 'partial' | 'unpaid';
  /** حالة المستند: DRAFT / CONFIRMED / VOIDED */
  documentStatus?: 'DRAFT' | 'CONFIRMED' | 'VOIDED';
  /** نفس قيم status عند التحميل من API (دفع) */
  paymentStatus?: 'paid' | 'partial' | 'unpaid';
}

export interface InvoiceItem {
  /** معرّف سطر الفاتورة بقاعدة البيانات (لتعديل ملاحظة السطر من الكشف) */
  lineId?: string;
  fabricId: string;
  quantity: number; // in yards or meters based on preference, or kg for yarn lines
  unitType: 'yard' | 'meter' | 'kg';
  unitPrice: number;
  lineDiscount?: number;
  total: number;
  // Textile details
  fabricName?: string;
  materialName?: string;
  designName?: string;
  designCode?: string;
  rollNumber?: string;
  rollNo?: string;
  colorCode?: string;
  colorName?: string;
  weight?: number;
  weightKg?: number;
  /** سطر مرتجع بلا وزن مسجّل: يُعرض «—» بدلاً من صفر. */
  weightDashWhenUnknown?: boolean;
  widthCm?: number;
  gsm?: number;
  barcode?: string;
  supplierBarcode?: string;
  printBarcode?: string;
  /** سطر قص: باركود التوب الأصلي الذي قُصّت منه القطعة المباعة (`barcode` هو باركود القطعة) */
  cutOriginalBarcode?: string;
  lotNumber?: string;
  qualityGrade?: string;
  internalRollId?: string;
  rawQrPayload?: string;
  rawBarcodePayload?: string;
  note?: string;
  /** عدد الأتواب (البكر) لهذا البند عند الإبلاغ عنه في الفاتورة */
  rollsCount?: number;
  /** تاريخ البند الأصلي من استيراد كشف حساب Excel */
  lineDate?: string;
  /** سعر المتر كما في ملف Excel قبل تطبيع الفاتورة */
  excelUnitPrice?: number;
  /** بند مستورد من كشف ذمم قديمة — بدون ربط مخزون */
  statementImport?: boolean;
  /** كمية هذا البند التي أُرجعت فعلياً (مرتجعات مؤكدة) — بنفس وحدة `quantity`. 0 أو undefined يعني لم يُرجع شيء. */
  returnedQuantity?: number;
}

export interface Expense {
  id: string;
  date: string;
  category: string;
  amount: number;
  description: string;
}

export interface AccountInfo {
  id: string;
  name: string;
  type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  balance: number;
  parentId?: string; // For tree structure
}

export interface Transaction {
  id: string;
  date: string;
  accountId: string;
  partyId?: string; // Links to Customer or Supplier
  type: 'debit' | 'credit';
  amount: number;
  description: string;
  referenceId?: string; // like invoice ID
}

/** طلبيات حجز خامات متوقعة (قبل وصولها للمستودع) */
export type CustomerOrderStatus =
  | 'draft'
  | 'pending_supply'
  | 'partial_ready'
  | 'ready_pickup'
  | 'completed'
  | 'cancelled';

export interface CustomerOrderLine {
  /** كمية غير موزعة على الألوان: سطر ظاهر بلا لون فعلي، يُوزَّع لاحقاً دون تغيير إجمالي الطلبية. */
  isUndistributed?: boolean;
  id: string;
  materialName: string;
  dsamNumber: string;
  rollNo: string;
  colorCode: string;
  colorName: string;
  /** إجمالي الأمتار (متر/رول × عدد الرول) */
  length: number;
  /** متر لكل رول */
  metersPerRoll?: number;
  /** عدد الرول */
  rollCount?: number;
  /** منُفّذ من فواتير مؤكدة */
  fulfilledMeters?: number;
  /** متبقٍ للتوريد */
  remainingMeters?: number;
  orderedMeters?: number;
  widthCm: number;
  gsm: number;
  weight: number;
  price: number;
  note?: string;
  /** معاينة محلية (مثلاً base64 من رفع الملف) */
  imageUrl?: string;
  /** قيمة مسح الباركود في خانة الخامة / مرجع */
  referenceBarcode?: string;
  /** وحدة الكمية في length */
  unitType?: 'meter' | 'yard' | 'kg';
}

export interface CustomerOrderMetadata {
  receivedOfficeId?: string | null;
  receivedOfficeName?: string | null;
  takenByEmployeeId?: string | null;
  takenByEmployeeName?: string | null;
  /** الآخذ للطلب كنص يدوي عند الإرسال (يحل محل takenByEmployeeId) */
  takenByName?: string | null;
  followUpEmployeeId?: string | null;
  followUpEmployeeName?: string | null;
  followUpUserId?: string | null;
  followUpUserName?: string | null;
  sampleKind?: string | null;
  sampleStatus?: 'requested' | 'received' | 'approved' | 'rejected' | null;
  sampleRequestedDate?: string | null;
  sampleReceivedDate?: string | null;
  sampleApprovedDate?: string | null;
}

export interface CustomerOrder extends CustomerOrderMetadata {
  id: string;
  orderNumber: string;
  date: string;
  customerId: string;
  currency: string;
  warehouse?: string;
  /** طريقة الشحن — تُدخل عند إنشاء الطلبية */
  shippingMethod?: string;
  notes?: string;
  items: CustomerOrderLine[];
  status: CustomerOrderStatus;
  templateId?: string;
  expectedDate?: string;
  /** دفعة مقدمة من العميل (اختياري) */
  advancePayment?: number;
  createdAt: string;
  updatedAt: string;
}

export interface OrderTemplateLine {
  materialName: string;
  dsamNumber: string;
  rollNo?: string;
  colorCode: string;
  colorName: string;
  length: number;
  widthCm: number;
  gsm: number;
  price: number;
  note?: string;
}

export interface OrderTemplate {
  id: string;
  name: string;
  description?: string;
  lines: OrderTemplateLine[];
  createdAt: string;
}
