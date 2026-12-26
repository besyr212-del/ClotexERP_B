import assert from 'node:assert/strict';
import {
  IMPORT_AUDIT_BATCH_LIMIT,
  IMPORT_AUDIT_RETRY_NOTICE,
  IMPORT_AUDIT_UI_CHUNK_SIZE,
  ImportAuditChunkApplyError,
  applyImportAuditInChunks,
  buildChunkRequestKey,
  chunkImportAuditItems,
  previewImportAuditInChunks,
  type ImportAuditBatchProgress,
} from './importAuditBatchChunks';
import type { ImportAuditBatchPreviewItem } from '../api/taxonomyApi';

const mkPreviewItem = (
  itemId: string,
  eligible: boolean,
  skipKind: ImportAuditBatchPreviewItem['skipKind'] = null,
): ImportAuditBatchPreviewItem => ({
  itemId,
  itemName: `Item ${itemId}`,
  itemCode: `C-${itemId}`,
  eligible,
  skipReason: eligible ? null : 'مستبعد للمراجعة اليدوية',
  skipKind,
  previewToken: eligible ? `tok-${itemId}` : null,
  changedRolls: eligible ? 2 : 0,
  meters: eligible ? 100 : 0,
  kg: 0,
  sharedIsolations: eligible ? 1 : 0,
  treeChanges: eligible ? 1 : 0,
  cartelaChanges: 0,
  conflicts: [],
  blockers: [],
});

async function testChunkArrayBoundariesAndHardCap() {
  assert.equal(IMPORT_AUDIT_UI_CHUNK_SIZE, 50, 'UI default chunk size is 50');
  assert.equal(IMPORT_AUDIT_BATCH_LIMIT, 200, 'server hard cap remains 200');
  assert.deepEqual(chunkImportAuditItems([]), []);
  assert.equal(chunkImportAuditItems(Array.from({ length: 50 }, (_, i) => i)).length, 1);

  const chunks276 = chunkImportAuditItems(Array.from({ length: 276 }, (_, i) => i));
  assert.deepEqual(
    chunks276.map((c) => c.length),
    [50, 50, 50, 50, 50, 26],
    '276 items split into five chunks of 50 plus one chunk of 26',
  );
  assert.deepEqual(chunks276.flat(), Array.from({ length: 276 }, (_, i) => i), 'order preserved without drops');

  const chunks101 = chunkImportAuditItems(Array.from({ length: 101 }, (_, i) => i));
  assert.deepEqual(chunks101.map((c) => c.length), [50, 50, 1]);

  // Hard cap: even if caller passes >200, chunks stay <= IMPORT_AUDIT_BATCH_LIMIT (200)
  const hardCapped = chunkImportAuditItems(Array.from({ length: 276 }, (_, i) => i), 500);
  assert.deepEqual(hardCapped.map((c) => c.length), [200, 76]);
  assert.ok(hardCapped.every((c) => c.length <= IMPORT_AUDIT_BATCH_LIMIT));
}

async function testPreview276ItemsPreservesExclusionsAndOrder() {
  const ids = Array.from({ length: 276 }, (_, i) => `item-${String(i + 1).padStart(3, '0')}`);
  // Include duplicates to verify deduplication before chunking
  const inputWithDups = [...ids, ids[0], ids[275], ''];
  const receivedSizes: number[] = [];
  const progressEvents: ImportAuditBatchProgress[] = [];
  let inFlight = 0;

  const res = await previewImportAuditInChunks(
    inputWithDups,
    async (chunkIds) => {
      inFlight += 1;
      assert.equal(inFlight, 1, 'chunks execute sequentially');
      assert.ok(chunkIds.length >= 1 && chunkIds.length <= 50, 'each preview payload uses UI chunk size <=50');
      assert.ok(chunkIds.length <= IMPORT_AUDIT_BATCH_LIMIT, 'each preview payload satisfies Zod <=200');
      receivedSizes.push(chunkIds.length);
      const items = chunkIds.map((id) => {
        if (id === 'item-010') return mkPreviewItem(id, false, 'MISSING_DATA');
        if (id === 'item-250') return mkPreviewItem(id, false, 'UNTRUSTED_SOURCE');
        return mkPreviewItem(id, true, null);
      });
      const eligible = items.filter((it) => it.eligible);
      inFlight -= 1;
      return {
        ok: eligible.length > 0,
        items,
        eligibleCount: eligible.length,
        excludedCount: items.length - eligible.length,
        missingDataCount: items.filter((it) => it.skipKind === 'MISSING_DATA').length,
        totalRolls: eligible.length * 2,
        totalSharedIsolations: eligible.length,
      };
    },
    { onProgress: (p) => progressEvents.push(p) },
  );

  assert.deepEqual(receivedSizes, [50, 50, 50, 50, 50, 26]);
  assert.equal(res.ok, true);
  assert.equal(res.items.length, 276);
  assert.equal(res.eligibleCount, 274);
  assert.equal(res.excludedCount, 2);
  assert.equal(res.missingDataCount, 1);
  assert.equal(res.totalRolls, 548);
  assert.equal(res.totalSharedIsolations, 274);
  assert.deepEqual(res.items.map((it) => it.itemId), ids);
  assert.equal(res.items[9].eligible, false);
  assert.equal(res.items[9].skipKind, 'MISSING_DATA');
  assert.equal(res.items[249].eligible, false);
  assert.equal(res.items[249].skipKind, 'UNTRUSTED_SOURCE');
  assert.equal(progressEvents[0].completedChunks, 0);
  assert.equal(progressEvents[0].totalChunks, 6);
  assert.equal(progressEvents[progressEvents.length - 1].completedChunks, 6);
  assert.equal(progressEvents[progressEvents.length - 1].processedItems, 276);
}

async function testPreviewFirstChunkFailureIncludesRetryNotice() {
  const ids = Array.from({ length: 276 }, (_, i) => `item-${i + 1}`);
  await assert.rejects(
    async () =>
      previewImportAuditInChunks(ids, async () => {
        throw new Error('انقطع الاتصال');
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /الدفعة 1 من 6/);
      assert.ok(err.message.includes(IMPORT_AUDIT_RETRY_NOTICE));
      return true;
    },
  );
}

async function testPreviewAllExcludedReturnsOkFalse() {
  const res = await previewImportAuditInChunks(['item-1', 'item-2'], async (chunkIds) => ({
    ok: false,
    items: chunkIds.map((id) => mkPreviewItem(id, false, 'CONFLICT')),
    eligibleCount: 0,
    excludedCount: chunkIds.length,
    missingDataCount: 0,
    totalRolls: 0,
    totalSharedIsolations: 0,
  }));
  assert.equal(res.ok, false);
  assert.equal(res.eligibleCount, 0);
  assert.equal(res.excludedCount, 2);
}

async function testApply276ItemsWithDistinctValidRequestKeys() {
  const items = Array.from({ length: 276 }, (_, i) => ({
    itemId: `item-${String(i + 1).padStart(3, '0')}`,
    previewToken: `tok-${i + 1}`,
  }));
  const seenChunks: number[] = [];
  const seenKeys: string[] = [];

  const res = await applyImportAuditInChunks(
    items,
    'تصحيح جماعي معتمد',
    async (chunkItems, reason, requestKey) => {
      assert.equal(reason, 'تصحيح جماعي معتمد');
      assert.ok(chunkItems.length >= 1 && chunkItems.length <= 50, 'each apply payload uses UI chunk size <=50');
      assert.ok(chunkItems.length <= IMPORT_AUDIT_BATCH_LIMIT, 'each apply payload satisfies Zod <=200');
      assert.ok(requestKey.length >= 8 && requestKey.length <= 100, 'requestKey satisfies Zod 8..100');
      seenChunks.push(chunkItems.length);
      seenKeys.push(requestKey);
      const skipped = chunkItems.filter((x) => x.itemId === 'item-205').map((x) => ({
        itemId: x.itemId,
        reason: 'بيانات ناقصة',
        kind: 'MISSING_DATA',
      }));
      const applied = chunkItems
        .filter((x) => x.itemId !== 'item-205')
        .map((x) => ({ itemId: x.itemId, operationId: `op-${x.itemId}`, rolls: 3, isolated: 1, duplicate: false }));
      return {
        applied,
        skipped,
        totalItems: applied.length,
        skippedCount: skipped.length,
        totalRolls: applied.length * 3,
      };
    },
    { baseRequestKey: '123e4567-e89b-12d3-a456-426614174000' },
  );

  assert.deepEqual(seenChunks, [50, 50, 50, 50, 50, 26]);
  assert.equal(new Set(seenKeys).size, 6, 'each of the 6 chunks receives a distinct requestKey');
  assert.equal(res.chunkCount, 6);
  assert.equal(res.totalItems, 275);
  assert.equal(res.skippedCount, 1);
  assert.equal(res.totalRolls, 825);
}

async function testApplyFirstChunkFailureIncludesRetryNotice() {
  const items = Array.from({ length: 276 }, (_, i) => ({
    itemId: `item-${i + 1}`,
    previewToken: `tok-${i + 1}`,
  }));

  await assert.rejects(
    async () =>
      applyImportAuditInChunks(
        items,
        'سبب تجريبي',
        async () => {
          throw new Error('فشل مؤقت');
        },
        { baseRequestKey: 'req-key-first-fail-01' },
      ),
    (err: unknown) => {
      assert.ok(err instanceof ImportAuditChunkApplyError);
      assert.equal(err.failedChunkIndex, 0);
      assert.equal(err.totalChunks, 6);
      assert.equal(err.partialResult.totalItems, 0);
      assert.match(err.message, /الدفعة 1 من 6/);
      assert.ok(err.message.includes(IMPORT_AUDIT_RETRY_NOTICE));
      return true;
    },
  );
}

async function testApplyPartialFailureReportsCommittedChunkAndRetryNotice() {
  const items = Array.from({ length: 276 }, (_, i) => ({
    itemId: `item-${i + 1}`,
    previewToken: `tok-${i + 1}`,
  }));

  await assert.rejects(
    async () =>
      applyImportAuditInChunks(
        items,
        'سبب تجريبي',
        async (chunkItems, _reason, reqKey) => {
          if (reqKey.endsWith(':c2of6')) {
            throw new Error('تغيّرت البيانات منذ المعاينة');
          }
          return {
            applied: chunkItems.map((x) => ({
              itemId: x.itemId,
              operationId: `op-${x.itemId}`,
              rolls: 2,
              isolated: 0,
              duplicate: false,
            })),
            skipped: [],
            totalItems: chunkItems.length,
            skippedCount: 0,
            totalRolls: chunkItems.length * 2,
          };
        },
        { baseRequestKey: 'req-key-0123456789' },
      ),
    (err: unknown) => {
      assert.ok(err instanceof ImportAuditChunkApplyError);
      assert.equal(err.failedChunkIndex, 1);
      assert.equal(err.totalChunks, 6);
      assert.equal(err.partialResult.totalItems, 50);
      assert.equal(err.partialResult.totalRolls, 100);
      assert.match(err.message, /الدفعة 2 من 6/);
      assert.match(err.message, /50 خامة/);
      assert.ok(err.message.includes(IMPORT_AUDIT_RETRY_NOTICE));
      return true;
    },
  );
}

async function testRequestKeyBounds() {
  const longBase = 'k'.repeat(120);
  const k = buildChunkRequestKey(longBase, 1, 6);
  assert.ok(k.length >= 8 && k.length <= 100);
  assert.ok(k.endsWith(':c2of6'));
  assert.equal(buildChunkRequestKey('12345678-abcd', 0, 1), '12345678-abcd');
}

await testChunkArrayBoundariesAndHardCap();
await testPreview276ItemsPreservesExclusionsAndOrder();
await testPreviewFirstChunkFailureIncludesRetryNotice();
await testPreviewAllExcludedReturnsOkFalse();
await testApply276ItemsWithDistinctValidRequestKeys();
await testApplyFirstChunkFailureIncludesRetryNotice();
await testApplyPartialFailureReportsCommittedChunkAndRetryNotice();
await testRequestKeyBounds();
console.log('importAuditBatchChunks tests passed');
