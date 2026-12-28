import { commercialItemCode } from './commercialItemCode.js';

type Db = { query: <T extends object>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> };

export const ROLL_BARCODE_AS_CODE = 'هذا الرقم باركود توب وليس كود خامة — اكتب كود الخامة';

export interface RollBarcodeOwner { itemId: string; name: string; code: string }

/** من بين الأكواد المعطاة: ما هو باركود توب في الشركة نفسها (7 أرقام فأكثر)، مع خامة ذلك التوب. */
export async function rollBarcodeOwners(db: unknown, companyId: string, codes: Array<string | null | undefined>): Promise<Map<string, RollBarcodeOwner>> {
  const candidates = [...new Set(codes.map((c) => String(c ?? '').trim()).filter((c) => /^\d{7,}$/.test(c)))];
  if (!candidates.length) return new Map();
  const found = await (db as Db).query<{ barcode: string; item_id: string; name: string; internal_code: string | null; supplier_code: string | null }>(
    `SELECT r.barcode, r.item_id, i.name, i.internal_code, i.supplier_code
       FROM fabric_rolls r JOIN fabric_items i ON i.id = r.item_id
      WHERE r.company_id=$1 AND r.barcode = ANY($2::text[])`, [companyId, candidates]);
  return new Map(found.rows.map((r) => [r.barcode, { itemId: r.item_id, name: r.name, code: commercialItemCode(r.internal_code, r.supplier_code) }]));
}

/** الأكواد التي هي باركودات أتواب في الشركة. */
export async function rollBarcodesAmong(db: unknown, companyId: string, codes: Array<string | null | undefined>): Promise<Set<string>> {
  return new Set((await rollBarcodeOwners(db, companyId, codes)).keys());
}

/**
 * مستندات قديمة تحمل باركود توب مكان كود الخامة: يُستعمل الكود الحالي لخامة ذلك التوب إن كانت بالاسم نفسه.
 * رقم يطابق باركود توب من خامة أخرى قد يكون كوداً حقيقياً فيبقى كما هو.
 */
export async function resolveMaterialCode(db: unknown, companyId: string, materialName: string, code: string): Promise<string> {
  const owner = (await rollBarcodeOwners(db, companyId, [code])).get(code.trim());
  return owner && sameMaterialName(owner.name, materialName) ? owner.code : code;
}

export const sameMaterialName = (a: string, b: string) => normName(a) === normName(b);
const normName = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();
