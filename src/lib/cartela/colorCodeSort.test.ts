import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareColorCodes, sortColorEntries } from './colorCodeSort';

test('natural numeric sort: V1..V12 ascending and descending', () => {
  const input = ['V1', 'V10', 'V11', 'V2', 'V12', 'V3', 'V9', 'V4'];
  const asc = sortColorEntries(input, (c) => c, () => '', 'CODE_ASC');
  assert.deepEqual(asc, ['V1', 'V2', 'V3', 'V4', 'V9', 'V10', 'V11', 'V12']);
  const desc = sortColorEntries(input, (c) => c, () => '', 'CODE_DESC');
  assert.deepEqual(desc, ['V12', 'V11', 'V10', 'V9', 'V4', 'V3', 'V2', 'V1']);
});

test('RUTINA 0021 exact sequence without inventing V5 or V11', () => {
  const scrambled = ['V10', 'V1', 'V51', 'V12', 'V2', 'V16', 'V3', 'V9', 'V13', 'V4', 'V15', 'V6', 'V14', 'V7', 'V8'];
  const expected = ['V1', 'V2', 'V3', 'V4', 'V6', 'V7', 'V8', 'V9', 'V10', 'V12', 'V13', 'V14', 'V15', 'V16', 'V51'];
  const sorted = sortColorEntries(scrambled, (c) => c, () => '', 'CODE_ASC');
  assert.deepEqual(sorted, expected);
  assert.equal(sorted.includes('V5'), false);
  assert.equal(sorted.includes('V11'), false);
  assert.equal(sorted.length, 15);
});

test('treats V and v identically, preserves leading zeros like V01, never merges duplicates', () => {
  const rows = [
    { id: '1', code: 'v10', name: 'أ' },
    { id: '2', code: 'V2', name: 'ب' },
    { id: '3', code: 'V01', name: 'ج' },
    { id: '4', code: 'V1', name: 'د' },
    { id: '5', code: 'v2', name: 'هـ' },
  ];
  const sorted = sortColorEntries(rows, (r) => r.code, (r) => r.name, 'CODE_ASC', (r) => r.id);
  assert.equal(sorted.length, 5);
  assert.deepEqual(sorted.map((r) => r.code), ['V01', 'V1', 'v2', 'V2', 'v10']);
  assert.ok(sorted.some((r) => r.code === 'V01'));
  assert.ok(sorted.some((r) => r.code === 'V1'));
  assert.ok(sorted.some((r) => r.code === 'v2'));
  assert.ok(sorted.some((r) => r.code === 'V2'));
});

test('empty and missing codes always sort last in both ASC and DESC', () => {
  const rows = [
    { id: 'a', code: '', name: 'بدون كود ١' },
    { id: 'b', code: 'V10', name: 'أزرق' },
    { id: 'c', code: null as string | null, name: 'بدون كود ٢' },
    { id: 'd', code: 'V2', name: 'بيج' },
    { id: 'e', code: '   ', name: 'بدون كود ٣' },
  ];
  const asc = sortColorEntries(rows, (r) => r.code, (r) => r.name, 'CODE_ASC', (r) => r.id);
  assert.deepEqual(asc.slice(0, 2).map((r) => r.code), ['V2', 'V10']);
  assert.deepEqual(asc.slice(2).map((r) => r.id), ['a', 'c', 'e']);

  const desc = sortColorEntries(rows, (r) => r.code, (r) => r.name, 'CODE_DESC', (r) => r.id);
  assert.deepEqual(desc.slice(0, 2).map((r) => r.code), ['V10', 'V2']);
  assert.deepEqual(desc.slice(2).map((r) => r.id), ['a', 'c', 'e']);
});

test('supports non-V codes and alphabetical name sort', () => {
  const mixed = [
    { id: '1', code: 'C10', name: 'لبني' },
    { id: '2', code: 'C2', name: 'أبيض' },
    { id: '3', code: '100', name: 'أسود' },
    { id: '4', code: '20', name: 'بيج' },
    { id: '5', code: 'RED-12', name: 'خمري' },
    { id: '6', code: 'RED-3', name: 'أحمر' },
  ];
  const asc = sortColorEntries(mixed, (r) => r.code, (r) => r.name, 'CODE_ASC');
  assert.deepEqual(asc.map((r) => r.code), ['20', '100', 'C2', 'C10', 'RED-3', 'RED-12']);

  const byName = sortColorEntries(mixed, (r) => r.code, (r) => r.name, 'NAME_ASC');
  assert.equal(byName[0].name, 'أبيض');
  assert.equal(byName[byName.length - 1].name, 'لبني');
  assert.equal(compareColorCodes('V3', 'V3'), 0);
});
