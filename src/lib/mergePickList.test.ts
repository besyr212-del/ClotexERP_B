import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergePickList } from './mergePickList';

const a = { id: 'a', name: 'صندوق 1' }, b = { id: 'b', name: 'صندوق 2' }, c = { id: 'c', name: 'صندوق 3' };

test('صندوق جديد يظهر، والمختار يبقى كما هو', () => {
  assert.deepEqual(mergePickList([a, b], [a, b, c], ['b']), { rows: [a, b, c], gone: [] });
});

test('المختار الذي عُطّل يبقى ظاهراً ويُنبَّه إليه، وغير المختار يختفي', () => {
  assert.deepEqual(mergePickList([a, b], [c], ['b']), { rows: [c, b], gone: [b] });
  assert.deepEqual(mergePickList([a, b], [c], ['']), { rows: [c], gone: [] });
});

test('البيانات الجديدة للصف المختار نفسه تحل محل القديمة (مستودع صُنّف)', () => {
  const was = { id: 'w', stage: null as string | null }, now = { id: 'w', stage: 'RAW' };
  assert.deepEqual(mergePickList([was], [now], ['w']), { rows: [now], gone: [] });
});
