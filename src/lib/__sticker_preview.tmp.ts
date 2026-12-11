import fs from 'node:fs';
import i18n from '../i18n/config';
import { buildPrintDocument } from '../components/labels/LabelCard';

const base = {
  rollId: 'r', barcode: '3281114', qrPayload: '3281114', rollNo: null, supplierCode: null, colorNameTr: null, supplierColorCode: null, variantCode: null,
  widthCm: 150, gsm: 200, calculatedWeightKg: 15.6, actualWeightKg: 15.6, supplierName: null, warehouseName: null, locationName: null,
  containerNo: null, purchaseInvoiceNo: null, supplierRollRef: null, status: 'AVAILABLE', currencyCode: null, unitCost: null, destination: null,
} as never as Record<string, unknown>;

const cases: Array<Record<string, unknown>> = [
  { ...base, itemName: 'PIERE DENIM TOP BOYA', internalCode: '2003-22 TOP', colorNameAr: 'BORDO', colorCode: '0', lengthM: 49, batchNo: null },
  { ...base, itemName: 'PIERE DENIM TOP BOYA PREMIUM STRETCH 12OZ WASHED INDIGO FINISH', internalCode: '2003-22 TOP BOYA ÖZEL SERİ-ABCDEF', colorNameAr: 'BORDO KOYU ÖZEL RENK', colorCode: 'C-2203', lengthM: 1234.5, batchNo: '7', destination: 'زبون تجريبي طويل الاسم للاختبار' },
  { ...base, itemName: 'قماش دنيم', internalCode: 'A1', colorNameAr: 'أزرق', colorCode: '5', lengthM: 80, batchNo: 'B12' },
  { ...base, itemName: 'VISKON KETEN', internalCode: 'K-77', colorNameAr: 'KASAR', colorCode: '', lengthM: 0, entryBasis: 'WEIGHT', actualWeightKg: 35.2, batchNo: null },
];
await i18n.changeLanguage('ar');
const sheets = cases.map((c) => buildPrintDocument([c as never], { widthMm: 100, heightMm: 80, pageSize: 'label', rollLayout: 'normal', qrSvgs: { r: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#000"/><rect x="2" y="2" width="6" height="6" fill="#fff"/></svg>' } }));
const html = `<!doctype html><meta charset="utf-8"><body style="background:#ddd;display:flex;flex-wrap:wrap;gap:8mm;padding:6mm">` +
  sheets.map((h) => `<iframe srcdoc="${h.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" style="width:100mm;height:80mm;border:0;background:#fff;box-shadow:0 0 3px #000"></iframe>`).join('') + `</body>`;
fs.writeFileSync(process.argv[2], html);
console.log('written');
