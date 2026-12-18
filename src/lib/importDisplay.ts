const GENERATED_IMPORT_INTERNAL_CODE_RE = /^(IMP|AUTO)-/i;

function isGeneratedImportInternalCode(value: string | null | undefined): boolean {
  return GENERATED_IMPORT_INTERNAL_CODE_RE.test(String(value ?? '').trim());
}

/** يزيل بادئة L1_/L2_/L3_/L4_ الداخلية — لا تُعرض للمستخدم أبداً. */
export function stripImportLevelPrefix(value: string | null | undefined): string {
  const trimmed = String(value ?? '').trim();
  const match = /^L[1-4]_/i.exec(trimmed);
  return match ? trimmed.slice(match[0].length).trim() : trimmed;
}

/** كود داخلي بصيغة «اسم الخامة::الكود» (يولّده الاستيراد لتمييز الخامات) — يُعرض الكود وحده دون الاسم. */
export function stripMaterialNamePrefix(value: string | null | undefined): string {
  const v = String(value ?? '').trim();
  const i = v.lastIndexOf('::');
  return i >= 0 ? v.slice(i + 2).trim() : v;
}

/** يُعرض في المخزون بدل الحقول الفارغة (اللون، كود اللون، …). */
export const EMPTY_INVENTORY_FIELD = '0';

const EMPTY_INVENTORY_SENTINELS = new Set(['', 'بدون لون']);

export function displayOptionalInventoryField(value?: string | null): string {
  const trimmed = String(value ?? '').trim();
  if (!trimmed || EMPTY_INVENTORY_SENTINELS.has(trimmed)) return EMPTY_INVENTORY_FIELD;
  return trimmed;
}

/** كود الخامة في المخزون — internal_code هو ما يختاره المستخدم (CLO3). */
export function displayInventoryMaterialCode(roll: {
  internal_code?: string | null;
  supplier_code_item?: string | null;
}): string {
  const internal = stripMaterialNamePrefix(stripImportLevelPrefix(roll.internal_code));
  const supplier = stripImportLevelPrefix(roll.supplier_code_item);
  // Shared source codes can carry a generated suffix to keep items distinct.
  // لاحقة المرحلة (-RAW/-FIN/-RAW2) تُضاف داخلياً لفكّ تصادم الكود بين الخام والجاهز ولا تُعرض للمستخدم.
  const noStage = internal.replace(/-(RAW|FIN)\d*$/i, '');
  if (supplier && noStage.startsWith(`${supplier}-`) &&
      /^[0-9a-f]{12}$/i.test(noStage.slice(supplier.length + 1))) {
    return supplier;
  }
  if (supplier && noStage === supplier && noStage !== internal) return supplier;
  if (internal && !isGeneratedImportInternalCode(internal)) return internal;
  if (supplier) return supplier;
  // IMP-<اسم الخامة>-<الكود> (يُولَّد عند تصادم الكود بين خامتين): الكود وحده هو آخر مقطع
  const imp = /^IMP-(?!AUTO-).+-([^-]+)$/i.exec(internal);
  return imp ? imp[1].trim() : '';
}

/**
 * كود الخامة للعرض فقط: ما يخصّ الخامة فعلاً (كود المورد/الكود المُدخَل)، أما الرموز التي يولّدها النظام
 * (IMP-…/AUTO-… أو لاحقة معرّف مضافة لكود مشترك) فلا تُعرض أبداً — يبقى الحقل فارغاً إن لم يوجد كود حقيقي.
 */
export function displayItemCode(internal?: string | null, supplier?: string | null): string {
  return displayInventoryMaterialCode({ internal_code: internal, supplier_code_item: supplier });
}

/** كود الخامة على اللصاقة / DTO — نفس منطق المخزون (يتجنّب IMP-AUTO-*). */
export function displayLabelMaterialCode(input: {
  internalCode?: string | null;
  internal_code?: string | null;
  supplierCode?: string | null;
  supplier_code_item?: string | null;
}): string {
  return displayInventoryMaterialCode({
    internal_code: input.internalCode ?? input.internal_code,
    supplier_code_item: input.supplierCode ?? input.supplier_code_item,
  });
}

/** استخراج كود الخامة من QR المضغوط: barcode|materialName|materialCode|… */
export function parseCompactQrMaterialCode(payload?: string | null): string {
  const raw = String(payload ?? '').trim();
  if (!raw.includes('|')) return '';
  const parts = raw.split('|').map((part) => part.trim());
  return parts.length >= 3 ? parts[2] : '';
}

/** كود الخامة للعرض في كشف الفاتورة — يتجنّب IMP-AUTO-* ويُفضّل كود المورد. */
export function resolveDisplayMaterialCode(input: {
  internalCode?: string | null;
  supplierCode?: string | null;
  rawQrPayload?: string | null;
}): string {
  const internal = String(input.internalCode ?? '').trim();
  let supplier = String(input.supplierCode ?? '').trim();
  if (!supplier) {
    const fromQr = parseCompactQrMaterialCode(input.rawQrPayload);
    if (fromQr && fromQr !== internal && !isGeneratedImportInternalCode(fromQr)) {
      supplier = fromQr;
    }
  }
  const shown = displayInventoryMaterialCode({
    internal_code: internal,
    supplier_code_item: supplier,
  });
  return shown || (isGeneratedImportInternalCode(internal) ? '' : internal);
}

/** كود الخامة كما في Excel: يُفضَّل كود المورد عند الاستيراد. */
export function displayImportedItemCode(roll: {
  internal_code?: string | null;
  supplier_code_item?: string | null;
}): string {
  const supplier = String(roll.supplier_code_item ?? '').trim();
  if (supplier) return supplier;
  const internal = String(roll.internal_code ?? '').trim();
  if (!internal || isGeneratedImportInternalCode(internal)) return '';
  return stripImportLevelPrefix(internal);
}

/** اللون — لا نعرض قيمة مكان الأخرى. */
export function displayImportedColorName(name?: string | null): string {
  return displayOptionalInventoryField(name);
}

const PLACEHOLDER_COLOR_CODES = new Set(['#000000', '#000', '000000']);

export function displayImportedColorCode(code?: string | null): string {
  const raw = String(code ?? '').trim();
  if (!raw || PLACEHOLDER_COLOR_CODES.has(raw.toLowerCase())) {
    return EMPTY_INVENTORY_FIELD;
  }
  if (/^L3_/i.test(raw)) return EMPTY_INVENTORY_FIELD;
  const trimmed = stripImportLevelPrefix(raw);
  if (!trimmed || trimmed === '0') return EMPTY_INVENTORY_FIELD;
  return trimmed;
}

/**
 * كود اللون التجاري للطباعة على اللصاقة (من شجرة التصنيفات، fabric_colors.color_code): يُعاد '' إن لم يوجد كود حقيقي —
 * أي فارغ/صفر/#000000/بادئة استيراد L3_ أو كود يكرّر اسم اللون نفسه.
 */
export function commercialColorCodeForLabel(code?: string | null, colorName?: string | null): string {
  const shown = displayImportedColorCode(code);
  if (!shown || shown === EMPTY_INVENTORY_FIELD || /^[0\s.\-#_]+$/.test(shown)) return '';
  const norm = (v: string) => v.normalize('NFKC').replace(/[\s\-_]+/g, '').toLowerCase();
  if (colorName && norm(String(colorName)) === norm(shown)) return '';
  return shown;
}

/** نص خانة اللون على اللصاقة: «اسم — كود» أو الاسم وحده عند عدم وجود كود حقيقي. */
export function colorLabelText(name?: string | null, code?: string | null): string {
  const n = String(name ?? '').trim();
  const c = commercialColorCodeForLabel(code, n);
  return n && c ? `${n} — ${c}` : n || c;
}

/**
 * كود الدسان التجاري للخامة (يطابق commercialItemCode بالخادم): supplier_code المُعرَّف بشجرة التصنيفات أولاً،
 * وإلا الكود المستخرج من internal_code بلا بادئات/معرفات تقنية. لا يُعرض internal_code الخام أبداً.
 */
export function commercialItemCode(item: { internal_code?: string | null; supplier_code?: string | null }): string {
  const sup = stripImportLevelPrefix(item.supplier_code);
  if (sup) return sup;
  return displayItemCode(item.internal_code, null);
}
