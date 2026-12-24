import type { PoolClient } from 'pg';
import { normalizeCartelaScanInput } from './cartelaColorService.js';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';

export function scanToken(raw: string) {
  const code = normalizeCartelaScanInput(raw);
  return code.startsWith('CLOTEX|') ? code.split('|')[3] || '' : code;
}

export async function findIssued(db: Pick<PoolClient, 'query'>, companyId: string, raw: string) {
  const token = scanToken(raw);
  if (!token) return [];
  return (
    await db.query(
      `SELECT s.recovered,
              to_jsonb(l) AS label,
              to_jsonb(c) AS color,
              CASE WHEN l.id IS NULL THEN 0 ELSE (
                SELECT count(*)::int FROM cartela_label_colors cc
                 WHERE cc.company_id = l.company_id AND cc.cartela_label_id = l.id
              ) END AS color_count,
              fi.name AS linked_item_name,
              CASE WHEN fi.id IS NULL THEN NULL ELSE ${commercialItemCodeSql('fi')} END AS linked_item_code,
              fi.fabric_stage AS linked_item_stage,
              rt.recovered_at
         FROM cartela_scan_candidates s
         LEFT JOIN cartela_labels l ON l.company_id = s.company_id AND l.id = s.label_id
         LEFT JOIN cartela_label_colors c ON c.company_id = s.company_id AND c.cartela_label_id = l.id AND c.id = s.color_id
         LEFT JOIN fabric_items fi ON fi.company_id = l.company_id AND fi.id = l.fabric_item_id
         LEFT JOIN cartela_recovered_tokens rt ON rt.company_id = s.company_id AND rt.token = s.token AND s.recovered IS NOT NULL
        WHERE s.company_id = $1 AND s.token = cartela_token($2)
        ORDER BY l.title, l.created_at, l.id, c.id`,
      [companyId, token],
    )
  ).rows;
}
