import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

function canonicalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const out: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    out[key] = canonicalize(record[key]);
  }
  return out;
}

export function computeClientRequestHash(operation: string, payload: Record<string, unknown>): string {
  const normalized = canonicalize({ operation, payload });
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * Serializes concurrent requests carrying the same (companyId, clientRequestId) within a transaction
 * so a second concurrent request waits until the first commits and then returns the single saved row.
 */
export async function acquireClientRequestLock(
  client: Pick<PoolClient, 'query'>,
  tableScope: string,
  companyId: string,
  clientRequestId: string,
): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
    `${tableScope}:${companyId}`,
    clientRequestId.trim().toLowerCase(),
  ]);
}

export function assertMatchingClientRequestHash(
  storedHash: string | null | undefined,
  incomingHash: string,
  message = 'استُخدم معرّف الطلب مع بيانات مختلفة عن العملية المحفوظة',
): void {
  if (storedHash !== incomingHash) {
    throw Object.assign(new Error(message), { code: 'REQUEST_CONFLICT', statusCode: 409 });
  }
}
