import type { PoolClient } from 'pg';
import { normalizeCartelaScanInput } from './cartelaColorService.js';

export function scanToken(raw: string) {
  const code = normalizeCartelaScanInput(raw);
  return code.startsWith('CLOTEX|') ? code.split('|')[3] || '' : code;
}

export async function findIssued(db: Pick<PoolClient, 'query'>, companyId: string, raw: string) {
  const token = scanToken(raw);
  if (!token) return [];
  return (
    await db.query(
      `SELECT s.recovered, to_jsonb(l) AS label,to_jsonb(c) AS color
    FROM cartela_scan_candidates s
    LEFT JOIN cartela_labels l ON l.company_id=s.company_id AND l.id=s.label_id
    LEFT JOIN cartela_label_colors c ON c.company_id=s.company_id AND c.cartela_label_id=l.id AND c.id=s.color_id
    WHERE s.company_id=$1 AND s.token=cartela_token($2)
    ORDER BY l.title,l.id,c.id`,
      [companyId, token],
    )
  ).rows;
}
