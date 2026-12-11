import * as XLSX from 'xlsx';
import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { perms } from './sampleFlowService.js';
import { getSample } from './sampleService.js';
import { listStudies } from './sampleStudyService.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
export const EXPORT_DOCS = ['tech', 'quote', 'cost'] as const;
export type ExportDoc = (typeof EXPORT_DOCS)[number];

const SPEC_AR: Record<string, string> = {
  fabric_type: 'نوع الخامة', composition: 'التركيبة', warp_yarn: 'خيوط السدى', weft_yarn: 'خيوط اللحمة', yarn_counts: 'نمر الخيوط', weave: 'الحياكة', density: 'الكثافة',
  width_raw: 'العرض الخام (سم)', width_final: 'العرض النهائي (سم)', gsm: 'GSM', finishing: 'التجهيز', pattern: 'الخطوط/الكارو', tech_notes: 'ملاحظات فنية',
  reed_no: 'نمرة المشط (TARAK NO)', reed_width: 'عرض المشط (TARAK ENİ) سم', ends_per_dent: 'عدد الخيوط في السن', warp_density: 'كثافة السدى (خيط/سم)', warp_ends: 'إجمالي خيوط السدى', selvedge: 'خيوط الحاشية',
  weft_density: 'كثافة اللحمة (ضربة/سم)', pick_length: 'طول اللحمة (ATKI BOYU)', gsm_raw: 'GSM خام', weight_raw_m: 'وزن المتر الخام (غ)', weight_final_m: 'وزن المتر النهائي (غ)',
  shrink_warp: 'انكماش طولي متوقع %', shrink_weft: 'انكماش عرضي متوقع %', target_values: 'القيم المستهدفة', theoretical_values: 'القيم النظرية', measured_values: 'القيم المقاسة',
  warp_report: 'راپور السدى (ÇÖZGÜ RAPORU)', weft_report: 'راپور اللحمة (ATKI RAPORU)',
};
const COUNT_AR: Record<string, string> = { Ne: 'Ne', Nm: 'Nm', DENIER: 'Denier', TEX: 'Tex', DTEX: 'dTex' };
const yarnRows = (rows: unknown) => (Array.isArray(rows) ? rows : []).map((r: Record<string, unknown>, i) => [i + 1, r.yarn ?? '', r.composition ?? '', r.pct ?? '', COUNT_AR[String(r.countSystem)] ?? r.countSystem ?? '', r.count ?? '', r.plies ?? '', r.form === 'FINAL' ? 'نهائية' : 'مفردة', r.perRepeat ?? '', r.color ?? '', r.density ?? '', r.notes ?? '']);
const YARN_HEAD = ['#', 'نوع الخيط', 'التركيبة', 'النسبة %', 'نظام النمرة', 'النمرة', 'الطيات', 'مفردة/نهائية', 'العدد في الراپور', 'اللون', 'الكثافة', 'ملاحظات'];

function sheet(rows: unknown[][]) {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = rows[0]?.map((_, c) => ({ wch: Math.min(40, Math.max(10, ...rows.map((r) => String(r[c] ?? '').length + 2))) })) ?? [];
  return ws;
}

/** تصدير Excel أصلي (xlsx). عرض السعر للعميل لا يحتوي تكلفة ولا هامشاً ولا مواصفات فنية، والتقارير الداخلية تتبع صلاحياتها. */
export async function exportSampleXlsx(db: PoolClient, u: JwtPayload, id: string, doc: ExportDoc): Promise<{ buffer: Buffer; fileName: string }> {
  const d = await getSample(db, u, id);
  const s = d.sample as Record<string, any>;
  const cur = d.versions[d.versions.length - 1] as Record<string, any>;
  const wb = XLSX.utils.book_new();
  if (doc === 'quote') {
    if (!(perms.priceView(u) || u.role === 'admin')) fail('لا تملك صلاحية سعر البيع', 'FORBIDDEN');
    const studies = await listStudies(db, u, id);
    const ap = studies.find((x) => x.state === 'APPROVED');
    if (!ap || ap.sellPrice == null) return fail('لا يوجد سعر بيع معتمد لهذه العينة', 'CONFLICT');
    const approvedV = (d.versions.find((v: any) => v.id === s.approved_version_id) ?? cur) as Record<string, any>;
    XLSX.utils.book_append_sheet(wb, sheet([
      ['عرض سعر'], ['رقم العينة', s.sample_no], ['العميل', s.party_name ?? ''], ['الخامة', s.material_name ?? ''],
      ['سعر البيع / متر', Number(ap.sellPrice)], ['العملة', ap.sellCurrency ?? ''], [],
      ['اللون', 'الكود', 'الكمية'], ...((approvedV.colors ?? []) as Array<Record<string, unknown>>).map((c) => [c.name ?? '', c.code ?? '', c.qty ?? '']),
    ]), 'عرض سعر');
  } else if (doc === 'tech') {
    const gen = [['رقم العينة', s.sample_no], ['العميل', s.party_name ?? ''], ['الخامة', s.material_name ?? ''], ['الحالة', s.status], ['الإصدار', `V${cur.version_no}`], ['الوصف', s.description ?? '']];
    XLSX.utils.book_append_sheet(wb, sheet([['البند', 'القيمة'], ...gen]), 'بيانات عامة');
    const spec = (cur.spec ?? {}) as Record<string, unknown>;
    XLSX.utils.book_append_sheet(wb, sheet([['المواصفة', 'القيمة'], ...Object.entries(SPEC_AR).filter(([k]) => spec[k] !== undefined && spec[k] !== '').map(([k, l]) => [l, spec[k]])]), 'المواصفات');
    XLSX.utils.book_append_sheet(wb, sheet([YARN_HEAD, ...yarnRows(spec.warp)]), 'السدى');
    XLSX.utils.book_append_sheet(wb, sheet([YARN_HEAD, ...yarnRows(spec.weft)]), 'اللحمة');
    XLSX.utils.book_append_sheet(wb, sheet([['خدمة التجهيز', 'ملاحظات'], ...((spec.finishing_services ?? []) as Array<Record<string, unknown>>).map((r) => [r.service ?? '', r.notes ?? ''])]), 'التجهيز');
    XLSX.utils.book_append_sheet(wb, sheet([['اللون', 'الكود', 'الكمية'], ...((cur.colors ?? []) as Array<Record<string, unknown>>).map((c) => [c.name ?? '', c.code ?? '', c.qty ?? ''])]), 'الألوان');
  } else {
    if (!(perms.costWorkspace(u) || u.role === 'admin')) fail('لا تملك صلاحية التكلفة', 'FORBIDDEN');
    const studies = await listStudies(db, u, id);
    const showMargin = perms.margin(u) || u.role === 'admin';
    const head = ['#', 'الحالة', 'أساس التكلفة', 'التكلفة / متر', 'عملة التكلفة', 'سعر الصرف', 'سعر البيع', 'عملة البيع', ...(showMargin ? ['الربح', 'Markup %', 'Margin %'] : []), 'ملاحظات'];
    XLSX.utils.book_append_sheet(wb, sheet([head, ...studies.map((x) => [x.studyNo, x.state === 'APPROVED' ? 'معتمدة' : x.state === 'RETURNED' ? 'مُرجعة' : 'مسودة', x.costBasis === 'RAW' ? 'خام' : 'نهائي', x.costAmount ?? '', x.costCurrency ?? '', x.fxRate ?? '', x.sellPrice ?? '', x.sellCurrency ?? '',
      ...(showMargin ? [x.profitAmount ?? '', x.effectiveMarkupPct ?? '', x.effectiveMarginPct ?? ''] : []), x.notes ?? ''])]), 'التكلفة والتسعير');
  }
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return { buffer, fileName: `${s.sample_no}-${doc}.xlsx` };
}
