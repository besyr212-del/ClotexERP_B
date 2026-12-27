import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCanonicalSerialMap,
  insertRollAfterId,
  moveRollById,
  moveRollDown,
  moveRollUp,
  restoreCreateItemDraftSnapshot,
  serializeCreateItemDraftSnapshot,
  summarizeDraftRolls,
} from './createItemRollOrder';

type MockRoll = {
  localId: string;
  barcode: string;
  material: string;
  color: string;
  lengthType: 'meter' | 'yard';
  length: number;
  weight: number;
  byWeight: boolean;
  receipt?: { itemId: string; defective: boolean; notes: string };
};

function makeRoll(
  n: number,
  barcode: string,
  opts: Partial<MockRoll> = {},
): MockRoll {
  return {
    localId: `roll-${n}`,
    barcode,
    material: opts.material ?? (n % 2 === 0 ? 'قطن' : 'كتان'),
    color: opts.color ?? (n % 3 === 0 ? 'أبيض' : n % 3 === 1 ? 'أسود' : 'كحلي'),
    lengthType: opts.lengthType ?? 'meter',
    length: opts.length ?? 40 + n,
    weight: opts.weight ?? 10 + n * 0.5,
    byWeight: opts.byWeight ?? false,
    ...(opts.receipt ? { receipt: opts.receipt } : {}),
  };
}

test('11 rolls with concurrent barcode gaps from another user: moving last 2 to positions 5 and 7 keeps every barcode, meters, weight, count & totals intact', () => {
  // Simulate concurrent barcode reservation gaps (another user reserved 1002, 1005, 1006, 1010, 1013)
  const reservedBarcodes = [
    'BC-1001', 'BC-1003', 'BC-1004', 'BC-1007', 'BC-1008',
    'BC-1009', 'BC-1011', 'BC-1012', 'BC-1014', 'BC-1015', 'BC-1016',
  ];
  let rolls: MockRoll[] = reservedBarcodes.map((bc, idx) =>
    makeRoll(idx + 1, bc, idx === 9 || idx === 10 ? { byWeight: true, length: 0, weight: 22.5 + idx } : {}),
  );

  const originalByLocalId = new Map(rolls.map((r) => [r.localId, { ...r }]));
  const beforeSummary = summarizeDraftRolls(rolls);
  assert.equal(beforeSummary.count, 11);

  const roll10 = rolls[9]; // 10th roll -> target position 5 (0-based index 4)
  const roll11 = rolls[10]; // 11th roll -> target position 7 (0-based index 6)

  // Move roll 10 up from index 9 to index 4 (5 steps up)
  for (let s = 0; s < 5; s += 1) {
    rolls = moveRollById(rolls, roll10.localId, 'up');
  }
  assert.equal(rolls[4].localId, roll10.localId, '10th roll must now be at position 5 (index 4)');

  // Move roll 11 up from index 10 to index 6 (4 steps up)
  for (let s = 0; s < 4; s += 1) {
    rolls = moveRollById(rolls, roll11.localId, 'up');
  }
  assert.equal(rolls[6].localId, roll11.localId, '11th roll must now be at position 7 (index 6)');

  // Verify every single roll preserved its EXACT barcode, meters, weight, and color
  assert.equal(rolls.length, 11);
  for (const r of rolls) {
    const orig = originalByLocalId.get(r.localId)!;
    assert.equal(r.barcode, orig.barcode, `barcode must never change for ${r.localId}`);
    assert.equal(r.length, orig.length);
    assert.equal(r.weight, orig.weight);
    assert.equal(r.color, orig.color);
    assert.equal(r.byWeight, orig.byWeight);
  }

  // Count and totals (meters & kg separately) MUST remain unchanged
  const afterSummary = summarizeDraftRolls(rolls);
  assert.deepEqual(afterSummary, beforeSummary);

  // Canonical serial map is strictly 1..11 by list order, independent of display sort or barcode numbers
  const serialMap = buildCanonicalSerialMap(rolls);
  assert.equal(serialMap.get(roll10.localId), 5);
  assert.equal(serialMap.get(roll11.localId), 7);

  // Display sort (newest / material / color) MUST NOT change canonical serial numbers
  const sortedNewest = [...rolls].reverse();
  const sortedMaterial = [...rolls].sort((a, b) => a.material.localeCompare(b.material, 'ar'));
  const sortedColor = [...rolls].sort((a, b) => a.color.localeCompare(b.color, 'ar'));
  for (const view of [sortedNewest, sortedMaterial, sortedColor]) {
    const r10View = view.find((r) => r.localId === roll10.localId)!;
    const r11View = view.find((r) => r.localId === roll11.localId)!;
    assert.equal(serialMap.get(r10View.localId), 5);
    assert.equal(serialMap.get(r11View.localId), 7);
  }
});

test('insertRollAfterId inserts directly after target row without changing any existing barcode (regular, manual barcode & external receipt)', () => {
  const initial: MockRoll[] = [
    makeRoll(1, 'EXT-001', { receipt: { itemId: 'i1', defective: false, notes: 'ok' } }),
    makeRoll(2, 'MANUAL-XYZ-99', { receipt: { itemId: 'i1', defective: false, notes: 'manual' } }),
    makeRoll(3, 'EXT-004', { receipt: { itemId: 'i1', defective: true, notes: 'defect' } }),
  ];

  const inserted = makeRoll(4, 'MANUAL-AFTER-2', {
    length: 55.5,
    weight: 14.2,
    receipt: { itemId: 'i1', defective: false, notes: 'inserted after #2' },
  });

  const next = insertRollAfterId(initial, 'roll-2', inserted);
  assert.deepEqual(
    next.map((r) => r.barcode),
    ['EXT-001', 'MANUAL-XYZ-99', 'MANUAL-AFTER-2', 'EXT-004'],
  );
  assert.deepEqual(next[2].receipt, inserted.receipt);

  // Moving down & up preserves boundaries safely
  assert.deepEqual(moveRollUp(next, 0).map((r) => r.barcode), next.map((r) => r.barcode));
  assert.deepEqual(moveRollDown(next, next.length - 1).map((r) => r.barcode), next.map((r) => r.barcode));
});

test('draft snapshot save & restore preserves exact reordered roll sequence, barcodes, external receipt metadata, and totals', () => {
  let rolls: MockRoll[] = [
    makeRoll(1, 'R-100', { length: 50, weight: 12, receipt: { itemId: 'item-1', defective: false, notes: 'a' } }),
    makeRoll(2, 'MANUAL-777', { length: 0, weight: 30, byWeight: true, receipt: { itemId: 'item-1', defective: false, notes: 'b' } }),
    makeRoll(3, 'R-105', { length: 60, weight: 15, receipt: { itemId: 'item-1', defective: true, notes: 'c' } }),
  ];

  // Move last roll to top and insert a roll after position 1
  rolls = moveRollById(rolls, 'roll-3', 'up');
  rolls = moveRollById(rolls, 'roll-3', 'up');
  rolls = insertRollAfterId(rolls, 'roll-3', makeRoll(4, 'R-109', { length: 45, weight: 11 }));

  const beforeSummary = summarizeDraftRolls(rolls);
  assert.equal(beforeSummary.count, 4);
  assert.equal(beforeSummary.totalMeters, 155);
  assert.equal(beforeSummary.totalKg, 30);

  const raw = serializeCreateItemDraftSnapshot('draft-session-1', rolls);
  const restored = restoreCreateItemDraftSnapshot<MockRoll>(raw);
  assert.ok(restored);
  assert.equal(restored.draftId, 'draft-session-1');
  assert.deepEqual(restored.rolls, rolls);
  assert.deepEqual(summarizeDraftRolls(restored.rolls), beforeSummary);
  assert.equal(buildCanonicalSerialMap(restored.rolls).get('roll-3'), 1);
  assert.equal(buildCanonicalSerialMap(restored.rolls).get('roll-4'), 2);
});
