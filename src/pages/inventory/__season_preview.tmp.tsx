import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SeasonImportPanel, seasonGroupKey } from './SeasonImportPanel';

const rows = [
  ...Array.from({ length: 6 }, () => ({ itemName: 'PIERE DENIM TOP BOYA', itemCode: '2003-22' })),
  ...Array.from({ length: 3 }, () => ({ itemName: 'PIERE DENIM TOP BOYA', itemCode: '2003-23' })),
  ...Array.from({ length: 4 }, () => ({ itemName: 'VISKON KETEN', itemCode: 'K-77' })),
  ...Array.from({ length: 5 }, () => ({ itemName: 'SIMLI SANEL', itemCode: 'W-27-1902' })),
];
const value = {
  [seasonGroupKey('PIERE DENIM TOP BOYA', '2003-22')]: 'SUMMER' as const,
  [seasonGroupKey('PIERE DENIM TOP BOYA', '2003-23')]: 'SUMMER' as const,
  [seasonGroupKey('VISKON KETEN', 'K-77')]: 'WINTER' as const,
};
const html = renderToStaticMarkup(
  <SeasonImportPanel rows={rows} value={value} onChange={() => undefined} overwrite={false} onOverwriteChange={() => undefined} />,
);
fs.writeFileSync(process.argv[2], `<!doctype html><html dir="rtl" lang="ar"><meta charset="utf-8"><script src="https://cdn.tailwindcss.com"></script><body style="padding:16px;background:#f1f5f9;max-width:900px">${html}</body></html>`);
console.log('written');
