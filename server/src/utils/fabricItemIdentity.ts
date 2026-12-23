import type { PoolClient } from 'pg';
import { looksLikeUniqueDesignSku } from './importMaterialCodeResolver.js';
import { allocateUniqueInternalCode, buildAutoInternalCode } from './importItemCodes.js';

function norm(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * المرحلة جزء من الهوية: عند تحديدها لا يُطابَق إلا نفس المرحلة، أو خامة غير مصنّفة المرحلة (قديمة) لا تحوي أتواباً
 * في مستودع من المرحلة المعاكسة. بلا مرحلة ← السلوك القديم.
 */
export const stageMatchSql = (p: number) => `($P::text IS NULL OR fabric_stage = $P::text OR (fabric_stage IS NULL AND NOT EXISTS (
  SELECT 1 FROM fabric_rolls fr JOIN warehouses w ON w.id = fr.warehouse_id
   WHERE fr.item_id = fabric_items.id AND w.fabric_stage IS NOT NULL AND w.fabric_stage <> $P::text)))`.replaceAll('$P', '$' + p);

/** Safe identity: material name + design code (CLO-2 under WİNTER ≠ CLO-2 under ASTRLI). */
export async function findFabricItemByNameAndCode(
  db: Pick<PoolClient, 'query'>,
  companyId: string,
  materialName: string,
  designCode: string,
  stage?: 'RAW' | 'FINISHED' | null,
): Promise<{ id: string; internal_code: string } | null> {
  const name = materialName.trim();
  const code = designCode.trim();
  if (!name || !code) return null;

  const r = await db.query<{ id: string; internal_code: string }>(
    `SELECT id, internal_code FROM fabric_items
     WHERE company_id=$1 AND is_active=true
       AND lower(trim(name))=lower(trim($2))
       AND (
         lower(trim(internal_code))=lower(trim($3))
         OR lower(trim(coalesce(supplier_code, '')))=lower(trim($3))
       )
       AND ${stageMatchSql(4)}
     ORDER BY (fabric_stage IS NULL), created_at ASC
     LIMIT 1`,
    [companyId, name, code, stage ?? null],
  );
  return r.rows[0] ?? null;
}

/** Item that owns this design code under a different material name. */
export async function findFabricItemCodeCollision(
  db: Pick<PoolClient, 'query'>,
  companyId: string,
  materialName: string,
  designCode: string,
): Promise<{ id: string; name: string } | null> {
  const name = materialName.trim();
  const code = designCode.trim();
  if (!name || !code) return null;

  const r = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM fabric_items
     WHERE company_id=$1 AND is_active=true
       AND lower(trim(name))<>lower(trim($2))
       AND (
         lower(trim(internal_code))=lower(trim($3))
         OR lower(trim(coalesce(supplier_code, '')))=lower(trim($3))
       )
     LIMIT 1`,
    [companyId, name, code],
  );
  return r.rows[0] ?? null;
}

/** Unique internal_code for fabric_items — avoids cross-name CLO-2 collisions. */
export function buildFabricItemInternalCode(materialName: string, designCode: string): string {
  const name = materialName.trim() || 'ITEM';
  const code = designCode.trim();
  // بلا كود تجاري: معرّف تقني فقط (IMP-AUTO-…) لا يُعرض ككود خامة — لا نستعمل الاسم بديلاً عنه
  if (!code) return buildAutoInternalCode(name);
  if (looksLikeUniqueDesignSku(code)) return code;
  return `${name}::${code}`;
}

/** When plain code is taken by another name or stage, generate a unique internal_code without changing supplier_code. */
export async function resolveFabricItemInternalCode(
  db: Pick<PoolClient, 'query'>,
  companyId: string,
  materialName: string,
  designCode: string,
  stage?: 'RAW' | 'FINISHED' | null,
): Promise<string> {
  const preferred = buildFabricItemInternalCode(materialName, designCode);
  const collision = await findFabricItemCodeCollision(db, companyId, materialName, designCode);
  const slug = materialName.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 32).toUpperCase();
  const base = collision ? `IMP-${slug}-${designCode.trim().toUpperCase()}` : preferred;
  return allocateUniqueInternalCode(db, companyId, base, { stage: stage ?? null });
}
