import fs from 'node:fs';
import i18n from '../../i18n/config';
import { renderInvoiceStatementA4Html as after } from './renderInvoiceStatementA4';
import { renderInvoiceStatementA4Html as before } from './__before_renderInvoiceStatementA4.tmp';

function invoice(materials: number, rollsPer: number) {
  const items: Array<Record<string, unknown>> = [];
  for (let m = 0; m < materials; m++) {
    for (let r = 0; r < rollsPer; r++) {
      items.push({
        fabricId: `f${m}`, quantity: 40 + r * 3, unitType: 'meter', unitPrice: 2.5, total: (40 + r * 3) * 2.5,
        materialName: `SIMLI DAMOND W-26-200${m}`, designCode: `W-26-200${m}`, colorCode: `C${r}`, colorName: `لون ${r}`,
        rollNo: `${100 + r}`, barcode: `32811${m}${r}`, weightKg: 15.6,
      });
    }
  }
  return { id: 'i', type: 'sale', invoiceNumber: 'FNR000151', date: '2026-11-30', currency: 'EGP', warehouse: 'مصر', items, documentStatus: 'CONFIRMED', total: 0 } as never;
}
await i18n.changeLanguage('ar');
const out = process.argv[2];
for (const [name, mats, rolls] of [['short', 3, 1], ['medium', 7, 1], ['long', 12, 4]] as const) {
  fs.writeFileSync(`${out}/${name}-after.html`, after({ invoice: invoice(mats, rolls), partyName: 'زبون تجريبي', title: 'إشعار تسليم تفصيلي' }));
  fs.writeFileSync(`${out}/${name}-before.html`, before({ invoice: invoice(mats, rolls), partyName: 'زبون تجريبي', title: 'إشعار تسليم تفصيلي' }));
}
console.log('written');
