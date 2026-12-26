import assert from 'node:assert/strict';
import {
  IMPORT_AUDIT_BATCH_LIMIT,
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
  assert.deepEqual(chunkImportAuditItems([]), []);
  assert.equal(chunkImportAuditItems(Array.from({ length: 200 }, (_, i) => i)).length, 1);

  const chunks276 = chunkImportAuditItems(Array.from({ length: 276 }, (_, i) => i));
  assert.deepEqual(chunks276.map((c) => c.length), [200, 76], '276 items split into 200 + 76');
  assert.deepEqual(chunks276.flat(), Array.from({ length: 276 }, (_, i) => i), 'order preserved without drops');

  const chunks401 = chunkImportAuditItems(Array.from({ length: 401 }, (_, i) => i));
  assert.deepEqual(chunks401.map((c) => c.length), [200, 200, 1]);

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
      assert.ok(chunkIds.length >= 1 && chunkIds.length <= 200, 'each preview payload satisfies Zod 1..200');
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

  assert.deepEqual(receivedSizes, [200, 76]);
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
  assert.equal(progressEvents[progressEvents.length - 1].completedChunks, 2);
  assert.equal(progressEvents[progressEvents.length - 1].processedItems, 276);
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
      assert.ok(chunkItems.length >= 1 && chunkItems.length <= 200, 'each apply payload satisfies Zod 1..200');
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

  assert.deepEqual(seenChunks, [200, 76]);
  assert.equal(new Set(seenKeys).size, 2, 'each chunk receives a distinct requestKey');
  assert.equal(res.chunkCount, 2);
  assert.equal(res.totalItems, 275);
  assert.equal(res.skippedCount, 1);
  assert.equal(res.totalRolls, 825);
}

async function testApplyPartialFailureReportsCommittedChunk() {
  const items = Array.from({ length: 250 }, (_, i) => ({
    itemId: `item-${i + 1}`,
    previewToken: `tok-${i + 1}`,
  }));

  await assert.rejects(
    async () =>
      applyImportAuditInChunks(
        items,
        'سبب تجريبي',
        async (chunkItems, _reason, reqKey) => {
          if (reqKey.endsWith(':c2of2')) {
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
      assert.equal(err.totalChunks, 2);
      assert.equal(err.partialResult.totalItems, 200);
      assert.equal(err.partialResult.totalRolls, 400);
      assert.match(err.message, /الدفعة 2 من 2/);
      assert.match(err.message, /200 خامة/);
      return true;
    },
  );
}

async function testRequestKeyBounds() {
  const longBase = 'k'.repeat(120);
  const k = buildChunkRequestKey(longBase, 1, 3);
  assert.ok(k.length >= 8 && k.length <= 100);
  assert.ok(k.endsWith(':c2of3'));
  assert.equal(buildChunkRequestKey('12345678-abcd', 0, 1), '12345678-abcd');
}

await testChunkArrayBoundariesAndHardCap();
await testPreview276ItemsPreservesExclusionsAndOrder();
await testPreviewAllExcludedReturnsOkFalse();
await testApply276ItemsWithDistinctValidRequestKeys();
await testApplyPartialFailureReportsCommittedChunk();
await testRequestKeyBounds();
console.log('importAuditBatchChunks tests passed');
