import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { navText } from './navText';

test('every screen name in the navigation catalogues has a Turkish name', () => {
  const names = ['./navCatalogGroups.ts', '../../lib/quickAccessCatalog.ts', '../../lib/navigation/operations.ts'].flatMap((file) =>
    [...readFileSync(new URL(file, import.meta.url), 'utf8').matchAll(/(?:labelAr|descAr|label): '([^']*[\u0621-\u064a][^']*)'/g)].map((m) => m[1]));
  assert.ok(names.length > 150);
  assert.deepEqual(names.filter((name) => /[\u0621-\u064a]/.test(navText(name, 'tr'))), []);
});

test('a shortcut saved in one language follows the interface, free text stays', () => {
  assert.equal(navText('Satış faturaları', 'ar'), 'فواتير البيع');
  assert.equal(navText('فواتير البيع', 'ar'), 'فواتير البيع');
  assert.equal(navText('اختصار أبو أحمد', 'tr'), 'اختصار أبو أحمد');
});
