/**
 * LabelCard – fabric-roll label, redesigned to mirror the layout of the
 * industry-standard textile label (TEXTORIA / international mill labels):
 *
 *   ┌─────────────────────────────────────────────────────────┐
 *   │                CLOTEX                                   │
 *   │             CLOTHES TEXTILE                             │
 *   │ ─────────────────────────────────────────────────────── │
 *   │ Order Nr      :  …                                      │
 *   │ Customer P/O  :  …                                      │
 *   │ ─────────────────────────────────────────────────────── │
 *   │ Article Code  :  VISKON KETEN     │ Colour Cd : 11      │
 *   │ Design Nr     :  ANKA-01          │                     │
 *   │ Colour Nr     :  KASAR            │ QUALITY  :  1       │
 *   │ ─────────────────────────────────────────────────────── │
 *   │ Note          :                  ┌──────────────────┐   │
 *   │ Lot Nr        :  LOT 1           │      QR-CODE     │   │
 *   │ Meters        :  125.00 MTS.     │                  │   │
 *   │ Net Weight    :  35.20 KGS.      └──────────────────┘   │
 *   │  ║║║│║│║║│║│║║│║│║║│║│║                                 │
 *   │             30367550                                    │
 *   │ THE CLAIMS WILL NOT BE ACCEPTABLE AFTER GOODS WERE CUT  │
 *   └─────────────────────────────────────────────────────────┘
 *
 * Dimensions: 100 mm × 80 mm (10 cm × 8 cm) — overridable via props.
 *
 * Architecture: This component is intentionally pure (no router / no fetch)
 * so it can be rendered for screen preview AND fed into Electron's silent
 * `printHtml()` adapter via `buildPrintDocument()` below.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { generateQrSvgMap } from '../../lib/printing/qrGenerator';
import type { RollLabelPreviewDto } from '../../lib/api/labelsApi';
import { BRAND } from '../../branding';
import { displayLabelMaterialCode, colorLabelText } from '../../lib/importDisplay';
import { thermalBrandLogoHtml } from '../../lib/printing/thermalBrandLogo';
import { labelT } from '../../lib/labelCardI18n';

// ─── Code128 SVG generator ───────────────────────────────────────────────────

const CODE128_PATTERNS = [
  '212222','222122','222221','121223','121322','131222','122213','122312','132212','221213',
  '221312','231212','112232','122132','122231','113222','123122','123221','223211','221132',
  '221231','213212','223112','312131','311222','321122','321221','312212','322112','322211',
  '212123','212321','232121','111323','131123','131321','112313','132113','132311','211313',
  '231113','231311','112133','112331','132131','113123','113321','133121','313121','211331',
  '231131','213113','213311','213131','311123','311321','331121','312113','312311','332111',
  '314111','221411','431111','111224','111422','121124','121421','141122','141221','112214',
  '112412','122114','122411','142112','142211','241211','221114','413111','241112','134111',
  '111242','121142','121241','114212','124112','124211','411212','421112','421211','212141',
  '214121','412121','111143','111341','131141','114113','114311','411113','411311','113141',
  '114131','311141','411131','211412','211214','211232','2331112',
];

function buildCode128Svg(value: string, height = 40): string {
  const clean = String(value ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 48) || '0';
  const codes = [104, ...clean.split('').map(c => c.charCodeAt(0) - 32)];
  const checksum = codes.reduce((s, c, i) => s + c * (i === 0 ? 1 : i), 0) % 103;
  const seq = [...codes, checksum, 106];
  const mw = 2;
  let x = 0;
  const bars = seq.flatMap(code => {
    const pat = CODE128_PATTERNS[code] ?? CODE128_PATTERNS[0];
    return pat.split('').map((w, idx) => {
      const width = Number(w) * mw;
      const bar = idx % 2 === 0
        ? `<rect x="${x}" y="0" width="${width}" height="${height}" fill="#000"/>`
        : '';
      x += width;
      return bar;
    });
  }).join('');
  // preserveAspectRatio الافتراضي (xMidYMid meet) — لا "none": القالب كان يفرض
  // عرضاً ثابتاً بالـCSS بغض النظر عن طول الرقم المُرمَّز، فيضغط الأرقام
  // الطويلة (كالباركود التسلسلي الجديد 7 خانات) أفقياً ويُلصق الأعمدة ببعضها
  // (مظهر مزدحم). الآن يتمدد الصندوق المحيط ليستوعب العرض الطبيعي بدل ضغطه.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${x}" height="${height}" viewBox="0 0 ${x} ${height}" style="display:block;width:auto;height:100%">${bars}</svg>`;
}

// ─── Label config ────────────────────────────────────────────────────────────

export interface LabelConfig {
  showBrandLogo?: boolean;
  /** اتجاه نص الحقول — لا يغيّر مواقع QR/الباركود */
  textDirection?: 'rtl' | 'ltr';
  showBarcode?: boolean;
  showQr?: boolean;
  showItemName?: boolean;
  showInternalCode?: boolean;
  showSupplierCode?: boolean;
  showColorName?: boolean;
  showColorCode?: boolean;
  showLength?: boolean;
  showWidth?: boolean;
  showGsm?: boolean;
  showActualWeight?: boolean;
  showCalculatedWeight?: boolean;
  showWarehouse?: boolean;
  showBatchNo?: boolean;
  showContainerNo?: boolean;
  showPurchaseInvoiceNo?: boolean;
  brandName?: string;
  subtitle?: string;
  /** Disclaimer printed at the bottom — pass empty string to hide. */
  disclaimer?: string;
  /** Quality grade printed in the upper-right corner (defaults to 1). */
  quality?: string;
}

/** Physical safe inset inside the sticker (content area = width−2×this × height−2×this). */
export const LABEL_SAFE_MARGIN_MM = 1;

const DEFAULT_CONFIG: Required<LabelConfig> = {
  showBrandLogo: true,
  textDirection: 'ltr',
  showBarcode: true, showQr: true,
  showItemName: true, showInternalCode: true, showSupplierCode: true,
  showColorName: true, showColorCode: true,
  showLength: true, showWidth: true, showGsm: true,
  showActualWeight: true, showCalculatedWeight: true,
  showWarehouse: true, showBatchNo: true,
  showContainerNo: true, showPurchaseInvoiceNo: true,
  brandName: BRAND.name, subtitle: BRAND.tagline,
  disclaimer: '',
  quality: '1',
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

const fmt = (v: number | null | undefined, d = 2) =>
  v !== null && v !== undefined && Number.isFinite(Number(v))
    ? Number(v).toFixed(d)
    : '';

function pickWeight(roll: RollLabelPreviewDto): string {
  const a = roll.actualWeightKg;
  const c = roll.calculatedWeightKg;
  const v = a != null && Number(a) > 0 ? a : c;
  return v != null && Number(v) > 0 ? `${fmt(v)} KG` : '';
}

function pickMeters(roll: RollLabelPreviewDto): string {
  return roll.lengthM != null && Number(roll.lengthM) > 0
    ? `${fmt(roll.lengthM)} MTS.`
    : '';
}

function pickColorName(roll: RollLabelPreviewDto): string {
  return roll.colorNameAr || roll.colorNameTr || '';
}

function pickLot(roll: RollLabelPreviewDto): string {
  // اللوط الفعلي أولاً (lot_no المستورد)، ثم batch_no للأتواب اليدوية
  const lot = String(roll.lotNo ?? roll.batchNo ?? '').trim();
  const isImportNoise = /(\.xlsx?|excel|import|استيراد|وارد|مستودعات|warehouse)/i.test(lot);
  if (!lot || isImportNoise || lot.length > 24 || /^-+$/.test(lot)) return '-';
  return /^lot\b/i.test(lot) ? lot : `LOT ${lot}`;
}

function pickPrintableBarcode(roll: RollLabelPreviewDto): string {
  const barcode = String(roll.barcode ?? '').trim();
  return barcode;
}

function pickMaterialCode(roll: RollLabelPreviewDto): string {
  return displayLabelMaterialCode({
    internalCode: roll.internalCode,
    supplierCode: roll.supplierCode,
  });
}

// ─── Fit-to-width helpers (بلا اقتطاع بالنقاط: تصغير تدريجي ثم سطران) ──────────

function escHtml(v: unknown): string {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * يختار حجم خط (mm) لنص قد يطول: أكبر حجم يتّسع بسطر واحد ضمن [minOne, max]، وإلا أكبر حجم يتّسع بسطرين،
 * وإلا الحجم الأدنى مع التفاف تلقائي (لا اقتطاع أبداً). widthMm = العرض المتاح للقيمة. 0.6em ≈ متوسط عرض
 * الحرف الغامق (اللاتيني الكبير هو الأعرض؛ العربي أضيق فيبقى هامش أمان).
 */
export function fitTextSizeMm(text: string, widthMm: number, opts: { max: number; minOneLine: number; minTwoLines: number }): { sizeMm: number; lines: 1 | 2 | 3 } {
  const len = Math.max(1, [...String(text ?? '')].length);
  const perLine = (size: number) => Math.floor(widthMm / (0.6 * size));
  for (let size = opts.max; size >= opts.minOneLine - 1e-9; size -= 0.2) {
    if (perLine(size) >= len) return { sizeMm: Math.round(size * 10) / 10, lines: 1 };
  }
  for (let size = opts.max - 0.4; size >= opts.minTwoLines - 1e-9; size -= 0.2) {
    if (perLine(size) * 2 >= len + 2) return { sizeMm: Math.round(size * 10) / 10, lines: 2 };
  }
  return { sizeMm: opts.minTwoLines, lines: 3 };
}

// ─── Field row primitive ─────────────────────────────────────────────────────

const fieldRowStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '20mm 2.5mm 1fr',
  columnGap: '0.5mm',
  alignItems: 'baseline',
  lineHeight: 1.3,
};

const labelTextStyle: React.CSSProperties = {
  fontSize: '6.5pt',
  fontWeight: 500,
  color: '#1f2937',
};

const valueTextStyle: React.CSSProperties = {
  fontSize: '7.5pt',
  fontWeight: 700,
  color: '#000',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  letterSpacing: '0.2px',
};

const FieldRow: React.FC<{
  label: string;
  value: string | null | undefined;
  emphasize?: boolean;
  textDirection?: 'rtl' | 'ltr';
  compact?: boolean;
}> = ({ label, value, emphasize, textDirection = 'ltr', compact = false }) => {
  const labelCol = compact ? '14mm' : '20mm';
  if (textDirection === 'rtl') {
    return (
      <div style={{ display: 'flex', direction: 'rtl', alignItems: 'baseline', gap: '0.5mm', width: '100%' }}>
        <span style={{ ...labelTextStyle, flex: '0 0 auto', textAlign: 'right', unicodeBidi: 'plaintext' }}>{label}</span>
        <span style={{ ...labelTextStyle, flex: '0 0 auto', textAlign: 'center' }}>:</span>
        <span style={{
          ...(emphasize ? { ...valueTextStyle, fontSize: '8pt', fontWeight: 800 } : valueTextStyle),
          flex: '0 1 auto',
          minWidth: 0,
          textAlign: 'right',
          unicodeBidi: 'plaintext',
        }}>
          {value ?? ''}
        </span>
      </div>
    );
  }
  return (
    <div style={{ ...fieldRowStyle, gridTemplateColumns: `${labelCol} 2.5mm 1fr`, direction: 'ltr' }}>
      <span style={labelTextStyle}>{label}</span>
      <span style={{ ...labelTextStyle, textAlign: 'center' }}>:</span>
      <span style={emphasize ? { ...valueTextStyle, fontSize: '8pt', fontWeight: 800 } : valueTextStyle}>
        {value ?? ''}
      </span>
    </div>
  );
};

// ─── LabelCard component (screen preview) ────────────────────────────────────

interface LabelCardProps {
  roll: RollLabelPreviewDto;
  config?: LabelConfig;
  widthMm?: number;
  heightMm?: number;
  printDate?: string;
  /** preview = on-screen (default); print = exact mm layout for debugging */
  mode?: 'preview' | 'print';
}

export const LabelCard: React.FC<LabelCardProps> = ({
  roll,
  config: configProp,
  widthMm = 100,
  heightMm = 80,
  printDate,
}) => {
  // المعاينة = مستند الطباعة نفسه (buildPrintDocument) داخل iframe: مصدر واحد للتصميم
  // فلا تختلف معاينة اللصاقة عن المطبوع.
  const [qrSvgs, setQrSvgs] = React.useState<Record<string, string>>({});
  React.useEffect(() => {
    let alive = true;
    void generateQrSvgMap([roll]).then((m) => { if (alive) setQrSvgs(m); }).catch(() => undefined);
    return () => { alive = false; };
  }, [roll]);
  const html = React.useMemo(
    () => buildPrintDocument([roll], { config: configProp, widthMm, heightMm, pageSize: 'label', printDate, qrSvgs, rollLayout: 'normal' }),
    [roll, configProp, widthMm, heightMm, printDate, qrSvgs],
  );
  return (
    <iframe
      title={`label-${roll.barcode}`}
      srcDoc={html}
      scrolling="no"
      style={{ width: `${widthMm}mm`, height: `${heightMm}mm`, border: 0, background: '#fff', display: 'block', boxShadow: '0 1px 4px rgba(0,0,0,.25)' }}
    />
  );
};

// ─── Print document builder (Electron / Web) ─────────────────────────────────

/**
 * buildPrintDocument — generates a complete standalone HTML string for printing.
 *
 * The output is a self-contained HTML document with inline styles that mirrors
 * the on-screen `<LabelCard>` exactly (10cm × 8cm by default). It is fed to:
 *   - `window.fabricApp.printHtml()`  for silent Electron printing
 *   - `window.print()`                in browser fallback mode
 *
 * QR codes must be pre-generated with `generateQrSvgMap()` and passed in
 * through `qrSvgs` (a map of `rollId` → inline SVG) so this function stays
 * pure and works in both Electron and browser contexts.
 */
/** نص العميل/الجهة (مُهرَّب HTML) أو '' — يُطبع في خانة الملاحظة. */
function destinationText(roll: RollLabelPreviewDto): string {
  return String(roll.destination ?? '').trim().slice(0, 40)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function buildPrintDocument(
  rolls: RollLabelPreviewDto[],
  opts: {
    config?: LabelConfig;
    widthMm?: number;
    heightMm?: number;
    pageSize?: 'label' | 'A4' | 'A4_SHEET_6';
    printDate?: string;
    qrSvgs?: Record<string, string>;
    /**
     * wide = تدوير 90° لطابعات الرول في Electron فقط.
     * normal = صفحة واحدة بالأبعاد الفعلية (مطلوب للمتصفح).
     * auto = wide عندما العرض > الارتفاع (افتراضي لطباعة الأتواب من المكتب).
     */
    rollLayout?: 'auto' | 'normal' | 'wide';
  } = {},
): string {
  const {
    config = {},
    widthMm = 80,
    heightMm = 60,
    pageSize = 'label',
    qrSvgs  = {},
    rollLayout = 'auto',
  } = opts;
  const cfg: Required<LabelConfig> = { ...DEFAULT_CONFIG, ...config };
  cfg.disclaimer = config.disclaimer !== undefined ? config.disclaimer : labelT('labelCard.defaultDisclaimer');
  const textDir = cfg.textDirection;

  const safeMm = LABEL_SAFE_MARGIN_MM;
  const ultraCompactLabel = pageSize === 'label' && heightMm <= 62;
  const compactLabel = pageSize === 'label' && heightMm <= 65;
  const brandLogoHmm = ultraCompactLabel ? 12 : compactLabel ? 14 : 16;
  const brandLogoMaxWmm = ultraCompactLabel ? 72 : compactLabel ? 80 : 88;
  const BARCODE_PRINT_H = ultraCompactLabel ? 28 : compactLabel ? 32 : 40;
  const singleLabel = rolls.length === 1;
  /** لصاقة أعرض من ارتفاعها: تدوير 90° — للمتصفح نستخدم normal دائماً */
  const isWideRollLabel =
    pageSize === 'label' && widthMm > heightMm && rollLayout !== 'normal';

  /** معامل تحجيم الأبعاد (كل المقاسات مصمّمة لارتفاع 80mm) — لصاقات أقصر تُصغَّر نسبياً دون تغيير المقاس الفعلي. */
  const K = pageSize === 'label' ? Math.max(0.7, Math.min(1, heightMm / 80)) : 1;
  const mm = (n: number) => `${Math.round(n * K * 100) / 100}mm`;
  const num = (n: number) => Math.round(n * K * 100) / 100;
  /** العرض المتاح لقيمة حقل = عرض اللصاقة − الهوامش − عمود عنوان الحقل. */
  const innerWidthMm = (pageSize === 'label' ? widthMm : pageSize === 'A4' ? widthMm : 94) - 2 * safeMm - 7;
  const valueWidthMm = innerWidthMm - num(15);

  /** سطر حقل: القيمة يساراً (تُقرأ كما هي) وعنوانها العربي يميناً؛ تصغير تلقائي وسطران عند الحاجة، بلا نقاط. */
  const fitField = (rawValue: string | null | undefined, hasExtra: boolean) =>
    fitTextSizeMm(String(rawValue ?? '').trim(), valueWidthMm - (hasExtra ? num(20) : 0), { max: num(4.4), minOneLine: num(3.4), minTwoLines: num(2.8) });
  const fieldLine = (label: string, rawValue: string | null | undefined, extraHtml = '') => {
    const value = String(rawValue ?? '').trim();
    const fit = fitField(value, Boolean(extraHtml));
    return `
    <div class="fl">
      <span class="fl-v" dir="auto" style="font-size:${fit.sizeMm}mm">${escHtml(value)}${extraHtml}</span>
      <span class="fl-k">${escHtml(label)}</span>
    </div>`;
  };

  const renderLabel = (roll: RollLabelPreviewDto): string => {
    const meters = pickMeters(roll);
    const weight = pickWeight(roll);
    /** توب مُدخل بالوزن: الكمية الرئيسية بالكيلو (لا أمتار على اللصاقة). */
    const weightMain = roll.entryBasis === 'WEIGHT';
    const lot    = pickLot(roll);
    const lotValue = lot === '-' ? '—' : lot.replace(/^lot\s*/i, '');
    const color  = cfg.showColorCode ? colorLabelText(pickColorName(roll), roll.colorCode) : pickColorName(roll);
    const printableBarcode = pickPrintableBarcode(roll);
    const barcodeSvg = cfg.showBarcode && printableBarcode ? buildCode128Svg(printableBarcode, BARCODE_PRINT_H) : '';
    const qrSvg = cfg.showQr ? (qrSvgs[roll.rollId] ?? '') : '';
    const colorCodeHtml = ''; // الكود التجاري صار جزءاً من نص خانة اللون («اسم — كود») بدل خانة مستقلة
    const dest = destinationText(roll);
    const mainText = weightMain ? weight : meters;
    const mainFit = fitTextSizeMm(mainText, (pageSize === 'label' ? widthMm : 94) - 2 * safeMm - (cfg.showQr ? num(25) : 4) - 8, { max: num(9.5), minOneLine: num(6), minTwoLines: num(6) });
    const secondary = weightMain ? '' : weight;

    // ميزانية الارتفاع: اللوغو يكبر قدر المتاح ويصغر تلقائياً عند أسماء طويلة (لا قصّ لأي بيانات).
    let logoHmm = brandLogoHmm;
    if (pageSize === 'label') {
      const rowH = (fit: { sizeMm: number; lines: number }) => fit.sizeMm * 1.2 * Math.min(fit.lines, 3) + num(0.3);
      const fieldsH = (cfg.showItemName ? rowH(fitField(roll.itemName, false)) : 0)
        + (cfg.showInternalCode ? rowH(fitField(pickMaterialCode(roll), false)) : 0)
        + ((cfg.showColorName || cfg.showSupplierCode) ? rowH(fitField(color, Boolean(colorCodeHtml))) : 0) + num(1.4);
      const lowerH = Math.max(cfg.showQr ? (compactLabel ? 18 : 19) : 0,
        (mainText ? mainFit.sizeMm * 1.1 + num(2) : 0) + (secondary ? num(5) * 1.1 + 0.5 : 0)) + num(0.4);
      const bcH = cfg.showBarcode && printableBarcode ? (ultraCompactLabel ? 10 : compactLabel ? 11 : 8.5) + (ultraCompactLabel ? 2.8 : compactLabel ? 3.4 : 4.2) * 1.1 + 1.0 : 0;
      const fixedH = fieldsH + num(4.6) + (dest ? num(2.4) : 0) + lowerH + bcH + (cfg.disclaimer ? num(4.5) : 0) + 2 * safeMm + 1.2 + num(3.1 + 1.6);
      logoHmm = Math.max(num(6), Math.min(brandLogoHmm, heightMm - fixedH));
    }

    const inner = `
  <div class="brand">
    ${
      cfg.showBrandLogo
        ? `${thermalBrandLogoHtml({ heightMm: logoHmm, maxWidthMm: brandLogoMaxWmm })}<div class="brand-tag">${cfg.subtitle}</div>`
        : `<div class="brand-empty" aria-hidden="true"></div>`
    }
  </div>

  <div class="block">
    ${cfg.showItemName ? fieldLine(labelT('labelCard.itemNameLabel'), roll.itemName) : ''}
    ${cfg.showInternalCode ? fieldLine(labelT('labelCard.materialCodeLabel'), pickMaterialCode(roll)) : ''}
    ${cfg.showColorName || cfg.showSupplierCode ? fieldLine(labelT('labelCard.colorNameLabel'), color, colorCodeHtml) : ''}
  </div>

  <div class="meta">
    <span class="meta-lot" dir="ltr">${escHtml(labelT('labelCard.batchNumberLabel'))}: <bdi dir="ltr">${escHtml(lotValue)}</bdi></span>
    ${dest ? `<span class="meta-dest" dir="auto"><span class="dest-k">${escHtml(labelT('labelCard.destinationLabel'))}:</span> ${dest}</span>` : ''}
    <span class="meta-q">${escHtml(labelT('labelCard.qualityLabel'))} <b>${escHtml(cfg.quality)}</b></span>
  </div>

  <div class="lower">
    <div class="lower-fields">
      ${mainText ? `<div class="main-box" style="font-size:${mainFit.sizeMm}mm" dir="ltr">${escHtml(mainText)}</div>` : ''}
      ${secondary ? `<div class="net"><span class="net-v" dir="ltr">${escHtml(secondary)}</span><span class="net-k">${escHtml(labelT('labelCard.netWeightLabel'))}</span></div>` : ''}
    </div>
    ${cfg.showQr ? `<div class="qr">${qrSvg}</div>` : ''}
  </div>

  ${cfg.showBarcode && printableBarcode ? `
  <div class="footer-bc">
    <div class="bc-svg">${barcodeSvg}</div>
    <div class="bc-text" dir="ltr">${escHtml(printableBarcode)}</div>
  </div>` : ''}

  ${cfg.disclaimer ? `<div class="disc text-${textDir}"><span class="disc-text">${cfg.disclaimer}</span></div>` : ''}`;

    if (pageSize === 'A4' || pageSize === 'A4_SHEET_6') {
      return `<div class="lbl">${inner}</div>`;
    }
    if (isWideRollLabel) {
      return `<div class="label-sheet label-sheet--wide-roll"><div class="label-page"><div class="lbl">${inner}</div></div></div>`;
    }
    return `<div class="label-page"><div class="lbl">${inner}</div></div>`;
  };

  // For A4_SHEET_6 we wrap every 6 labels in a printable "sheet" so the browser
  // / Electron PDF renderer emits one A4 page per sheet with hard page breaks
  // between sheets — exactly matching the physical 2×3 sticker sheets.
  let labelsHtml: string;
  if (pageSize === 'A4_SHEET_6') {
    const SHEET_SIZE = 6;
    const sheets: string[] = [];
    for (let i = 0; i < rolls.length; i += SHEET_SIZE) {
      const chunk = rolls.slice(i, i + SHEET_SIZE).map(renderLabel).join('\n');
      sheets.push(`<section class="a4-sheet">${chunk}</section>`);
    }
    labelsHtml = sheets.join('\n');
  } else {
    labelsHtml = rolls.map(renderLabel).join('\n');
  }

  const pageBreakAfter = singleLabel ? 'avoid' : 'always';
  const pageBreakAfterLast = singleLabel ? 'avoid' : 'auto';
  const breakAfterValue = singleLabel ? 'avoid' : 'page';
  const breakAfterLastValue = singleLabel ? 'avoid' : 'auto';
  /** Fixed height on html/body clips extra labels in Chromium/Edge print preview (shows 1 page only). */
  const singlePageShellCss = singleLabel
    ? `
        height: ${heightMm}mm;
        max-height: ${heightMm}mm;
        overflow: hidden !important;`
    : `
        height: auto !important;
        min-height: 0 !important;
        max-height: none !important;
        overflow: visible !important;`;

  const pageCssRollNormal = `
      @page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }
      html {
        margin: 0 !important;
        padding: 0 !important;
        width: ${widthMm}mm;
        background: #fff;
        ${singlePageShellCss}
      }
      body {
        margin: 0 !important;
        padding: 0 !important;
        width: ${widthMm}mm;
        max-width: ${widthMm}mm;
        background: #fff;
        ${singlePageShellCss}
      }
      @media print {
        html, body {
          margin: 0 !important;
          padding: 0 !important;
          width: ${widthMm}mm;
          ${singlePageShellCss}
        }
      }
      .label-page {
        width: ${widthMm}mm;
        height: ${heightMm}mm;
        max-width: ${widthMm}mm;
        max-height: ${heightMm}mm;
        box-sizing: border-box;
        padding: ${safeMm}mm;
        overflow: hidden !important;
        page-break-after: ${pageBreakAfter};
        break-after: ${breakAfterValue};
        page-break-inside: avoid;
        break-inside: avoid;
      }
      .label-page:last-child { page-break-after: ${pageBreakAfterLast}; break-after: ${breakAfterLastValue}; }
    `;

  /** Physical page = narrow × long (matches swapped Electron pageSize); label box rotated 90° to read horizontal on the roll */
  const pageCssRollWide = `
      @page { size: ${heightMm}mm ${widthMm}mm; margin: 0; }
      html {
        margin: 0 !important;
        padding: 0 !important;
        width: ${heightMm}mm;
        min-height: ${widthMm}mm;
        background: #fff;
      }
      body {
        margin: 0 !important;
        padding: 0 !important;
        width: ${heightMm}mm;
        min-height: ${widthMm}mm;
        background: #fff;
        overflow: visible !important;
      }
      @media screen {
        html, body { height: ${widthMm}mm; }
      }
      @media print {
        html, body {
          margin: 0 !important;
          padding: 0 !important;
          width: ${heightMm}mm;
          min-height: ${widthMm}mm;
          overflow: visible !important;
        }
      }
      .label-sheet--wide-roll {
        position: relative;
        width: ${heightMm}mm;
        height: ${widthMm}mm;
        box-sizing: border-box;
        /* hidden لا visible — أي فائض بكسري ضئيل بعد التدوير (فروق تقريب
           المتصفح) كان يدفع محرك الطباعة لفتح صفحة/لصاقة إضافية لعرضه، وهذا
           بالضبط سبب أخذ اللصاقة الواحدة حيّز لصاقتين عند الطباعة من المتصفح
           مباشرة. القصّ هنا لا يحذف شيئاً حقيقياً — المحتوى الدوّار مطابق
           لحجم هذا الصندوق تماماً أصلاً. */
        overflow: hidden;
        page-break-after: always;
        break-after: page;
        page-break-inside: avoid;
        break-inside: avoid;
      }
      .label-sheet--wide-roll:last-child { page-break-after: auto; break-after: auto; }
      .label-sheet--wide-roll .label-page {
        position: absolute;
        left: 50%;
        top: 50%;
        width: ${widthMm}mm;
        height: ${heightMm}mm;
        max-width: ${widthMm}mm;
        max-height: ${heightMm}mm;
        box-sizing: border-box;
        padding: ${safeMm}mm;
        overflow: hidden !important;
        page-break-inside: avoid;
        break-inside: avoid;
        transform: translate(-50%, -50%) rotate(90deg);
      }
    `;

  // A4_SHEET_6 layout constants
  //   A4 printable area (with 8mm margins) = 194mm × 281mm
  //   2 columns × 3 rows with 3mm gutters → ~94mm × ~91mm per label.
  const SHEET6_MARGIN_MM = 8;
  const SHEET6_GAP_MM = 3;
  const SHEET6_COLS = 2;
  const SHEET6_ROWS = 3;
  const SHEET6_CELL_W_MM =
    (210 - SHEET6_MARGIN_MM * 2 - SHEET6_GAP_MM * (SHEET6_COLS - 1)) / SHEET6_COLS;
  const SHEET6_CELL_H_MM =
    (297 - SHEET6_MARGIN_MM * 2 - SHEET6_GAP_MM * (SHEET6_ROWS - 1)) / SHEET6_ROWS;

  const pageCssA4Sheet6 = `
      @page { size: A4 portrait; margin: ${SHEET6_MARGIN_MM}mm; }
      html, body {
        margin: 0;
        padding: 0;
        background: #fff;
        color: #000;
      }
      .a4-sheet {
        display: grid;
        grid-template-columns: repeat(${SHEET6_COLS}, ${SHEET6_CELL_W_MM}mm);
        grid-template-rows: repeat(${SHEET6_ROWS}, ${SHEET6_CELL_H_MM}mm);
        grid-auto-flow: column;
        gap: ${SHEET6_GAP_MM}mm;
        width: ${SHEET6_CELL_W_MM * SHEET6_COLS + SHEET6_GAP_MM * (SHEET6_COLS - 1)}mm;
        height: ${SHEET6_CELL_H_MM * SHEET6_ROWS + SHEET6_GAP_MM * (SHEET6_ROWS - 1)}mm;
        page-break-after: always;
        break-after: page;
      }
      .a4-sheet:last-child { page-break-after: auto; break-after: auto; }
      .a4-sheet .lbl {
        width: 100%;
        height: 100%;
        page-break-inside: avoid;
        break-inside: avoid;
      }
    `;

  const pageCss = pageSize === 'A4_SHEET_6'
    ? pageCssA4Sheet6
    : pageSize === 'A4'
      ? `
      @page { size: A4; margin: 8mm; }
      body { display: flex; flex-wrap: wrap; gap: 4mm; align-content: flex-start; }
      .lbl { page-break-inside: avoid; break-inside: avoid; }
    `
      : isWideRollLabel
        ? pageCssRollWide
        : pageCssRollNormal;

  const lblBoxCss = pageSize === 'A4_SHEET_6'
    ? `
.lbl {
  padding: 2mm 3mm;
  border: 0.4mm solid #000;
  border-radius: 1mm;
  display: flex;
  flex-direction: column;
  background: #fff;
  color: #000;
  overflow: hidden;
}`
    : pageSize === 'A4'
      ? `
.lbl {
  width: ${widthMm}mm;
  height: ${heightMm}mm;
  padding: 2mm 3mm;
  border: 0.4mm solid #000;
  border-radius: 1mm;
  display: flex;
  flex-direction: column;
  background: #fff;
  color: #000;
}`
      : `
.label-page .lbl {
  width: 100%;
  height: 100%;
  min-height: 0;
  border: ${compactLabel ? '0.35mm' : '0.6mm'} solid #000;
  border-radius: ${compactLabel ? '0' : '3mm'};
  display: flex;
  flex-direction: column;
  background: #fff;
  color: #000;
  overflow: hidden;
}`;

  return `<!DOCTYPE html>
<html dir="ltr" lang="en">
<head>
<meta charset="UTF-8">
<title>Roll Labels</title>
<style>
${pageCss}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: 'Segoe UI', 'Noto Sans Arabic', Arial, sans-serif;
  font-size: 7pt;
  color: #000;
  background: #fff;
}
${lblBoxCss}

/* Brand: لوغو أكبر وهوامش أقل (نسب الصورة محفوظة: height ثابت وwidth:auto). */
.brand {
  flex-shrink: 0;
  text-align: center;
  padding: ${mm(0.2)} 0 ${mm(0.8)};
  border-bottom: 0.25mm solid #000;
}
.brand-logo { max-width: ${brandLogoMaxWmm}mm; width: auto; object-fit: contain; display: block; margin: 0 auto; }
.brand-empty { height: ${brandLogoHmm}mm; }
.brand-tag { font-size: ${mm(2.8)}; font-weight: 800; letter-spacing: ${mm(0.9)}; color: #000; margin-top: ${mm(0.3)}; text-align: center; line-height: 1.1; }

/* حقول الخامة/الكود/اللون: القيمة يساراً بكامل العرض، والعنوان العربي يميناً */
.block { padding: ${mm(0.8)} ${mm(2)} ${mm(0.6)}; border-bottom: 0.25mm solid #000; flex-shrink: 0; }
.fl { display: flex; flex-direction: row; align-items: baseline; justify-content: space-between; gap: ${mm(1.5)}; direction: ltr; line-height: 1.1; padding: ${mm(0.15)} 0; }
.fl-v { flex: 1 1 auto; min-width: 0; font-weight: 800; color: #000; text-align: start; overflow-wrap: anywhere; word-break: break-word; white-space: normal; unicode-bidi: plaintext; }
.fl-k { flex: 0 0 auto; width: ${mm(12)}; font-size: ${mm(3.6)}; font-weight: 600; color: #000; text-align: right; direction: rtl; white-space: nowrap; }
.cc { display: inline-block; margin-left: ${mm(3)}; font-size: ${mm(3)}; font-weight: 700; white-space: nowrap; direction: rtl; unicode-bidi: isolate; }
.cc-k { font-weight: 500; }

/* LOT والجودة: سطر صغير واحد؛ الملاحظة/العميل تظهر فقط عند وجودها */
.meta { display: flex; justify-content: space-between; align-items: center; padding: ${mm(0.3)} ${mm(2)} 0; font-size: ${mm(3)}; font-weight: 600; flex-shrink: 0; }
.meta-lot { direction: ltr; unicode-bidi: isolate; }
.meta-q { direction: rtl; unicode-bidi: isolate; }
.meta-q b { font-size: ${mm(3.8)}; font-weight: 900; }
.meta-dest { flex: 1 1 auto; min-width: 0; margin: 0 ${mm(2)}; font-size: ${mm(2.9)}; font-weight: 800; line-height: 1.05; text-align: center; overflow-wrap: anywhere; unicode-bidi: plaintext; }
.dest-k { font-weight: 600; }

/* الكمية الرئيسية (أمتار أو كيلو للأتواب المُدخلة بالوزن): أكبر عنصر باللصاقة */
.lower { flex: 1 1 auto; display: flex; flex-direction: row; align-items: center; gap: ${mm(1.2)}; min-height: 0; padding: ${mm(0.4)} ${mm(2)} 0; }
.lower-fields { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; justify-content: center; gap: ${mm(0.3)}; }
.main-box { border: 0.5mm solid #000; border-radius: ${mm(2)}; padding: ${mm(0.5)} ${mm(1.5)}; text-align: center; font-weight: 900; line-height: 1.1; white-space: nowrap; }
.net { display: flex; justify-content: space-between; align-items: baseline; direction: ltr; }
.net-v { font-size: ${mm(5)}; font-weight: 900; line-height: 1.1; white-space: nowrap; }
.net-k { font-size: ${mm(3.4)}; font-weight: 600; direction: rtl; white-space: nowrap; }

.footer-bc { flex-shrink: 0; text-align: center; padding: ${mm(0.3)} ${mm(2)} ${mm(0.4)}; }
.footer-bc .bc-svg {
  /* أعرض قدر ممكن مع بقاء الهوامش الهادئة اللازمة لقراءة السكنر (≥ 4mm يميناً ويساراً) */
  width: 100%;
  height: ${ultraCompactLabel ? '10mm' : compactLabel ? '11mm' : '8.5mm'};
  margin: 0 auto;
  display: flex;
  justify-content: center;
  align-items: center;
  overflow: hidden;
}
.footer-bc .bc-svg svg { width: auto !important; max-width: calc(100% - 8mm) !important; height: 100% !important; display: block; }
.footer-bc .bc-text {
  font-family: Consolas, monospace;
  font-size: ${ultraCompactLabel ? '2.8mm' : compactLabel ? '3.4mm' : '4.2mm'};
  font-weight: 900;
  letter-spacing: ${compactLabel ? '0.18mm' : '0.5mm'};
  line-height: 1.1;
  margin-top: 0.2mm;
  direction: ltr;
  unicode-bidi: isolate;
  white-space: nowrap;
}

.qr { flex: 0 0 auto; display: flex; align-items: center; justify-content: center; }
.qr svg {
  width: ${compactLabel ? '18mm' : '19mm'} !important;
  height: ${compactLabel ? '18mm' : '19mm'} !important;
  max-width: ${compactLabel ? '18mm' : '19mm'} !important;
  opacity: 1 !important;
  shape-rendering: crispEdges;
}
.qr svg path,
.qr svg rect { fill-opacity: 1 !important; opacity: 1 !important; }

.disc {
  flex-shrink: 0;
  border-top: 0.25mm solid #000;
  padding: 0.2mm 3mm 0.3mm;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: ${ultraCompactLabel ? '4.8pt' : compactLabel ? '5.2pt' : '6.6pt'};
  font-weight: 800;
  line-height: 1.2;
  color: #000;
}
.disc-text { white-space: nowrap; }
</style>
</head>
<body>${labelsHtml}</body>
</html>`;
}

/**
 * buildSingleRollPrintHtml — convenience wrapper for the "auto-print after save"
 * flow used by `CreateItem.tsx` and `CreateRoll.tsx`. Builds a one-label
 * print document directly from a plain object, without going through the
 * server-side preview API.
 *
 * The shape mirrors `RollLabelPreviewDto` so the same template code can render
 * labels for both already-persisted rolls and freshly-entered form values.
 */
export interface AdHocLabelInput {
  barcode: string;
  qrPayload?: string;
  rollNo?: string | null;
  itemName?: string | null;
  internalCode?: string | null;
  supplierCode?: string | null;
  colorNameAr?: string | null;
  colorNameTr?: string | null;
  colorCode?: string | null;
  lengthM?: number | null;
  entryBasis?: 'LENGTH' | 'WEIGHT';
  widthCm?: number | null;
  gsm?: number | null;
  actualWeightKg?: number | null;
  calculatedWeightKg?: number | null;
  warehouseName?: string | null;
  batchNo?: string | null;
  containerNo?: string | null;
  purchaseInvoiceNo?: string | null;
  supplierRollRef?: string | null;
}

export function buildSingleRollPrintHtml(
  input: AdHocLabelInput,
  opts: {
    widthMm?: number;
    heightMm?: number;
    config?: LabelConfig;
    qrSvg?: string;
    rollLayout?: 'auto' | 'normal' | 'wide';
  } = {},
): string {
  const dto: RollLabelPreviewDto = {
    rollId:            input.barcode,
    barcode:           input.barcode,
    qrPayload:         input.qrPayload ?? input.barcode,
    rollNo:            input.rollNo            ?? null,
    itemName:          input.itemName          ?? null,
    internalCode:      input.internalCode      ?? null,
    supplierCode:      input.supplierCode      ?? null,
    colorNameAr:       input.colorNameAr       ?? null,
    colorNameTr:       input.colorNameTr       ?? null,
    colorCode:         input.colorCode         ?? null,
    supplierColorCode: null,
    variantCode:       null,
    lengthM:            input.lengthM            ?? null,
    entryBasis:         input.entryBasis,
    widthCm:            input.widthCm            ?? null,
    gsm:                input.gsm                ?? null,
    calculatedWeightKg: input.calculatedWeightKg ?? null,
    actualWeightKg:     input.actualWeightKg     ?? null,
    supplierName:       null,
    warehouseName:      input.warehouseName      ?? null,
    locationName:       null,
    batchNo:            input.batchNo            ?? null,
    containerNo:        input.containerNo        ?? null,
    purchaseInvoiceNo:  input.purchaseInvoiceNo  ?? null,
    supplierRollRef:    input.supplierRollRef    ?? null,
    status:             'AVAILABLE',
    currencyCode:       null,
    unitCost:           null,
  };

  return buildPrintDocument([dto], {
    widthMm:  opts.widthMm  ?? 80,
    heightMm: opts.heightMm ?? 60,
    pageSize: 'label',
    config:   opts.config,
    qrSvgs:   opts.qrSvg ? { [dto.rollId]: opts.qrSvg } : {},
    rollLayout: opts.rollLayout ?? 'normal',
  });
}
