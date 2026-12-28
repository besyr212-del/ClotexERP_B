/**
 * N-0244 — نص رسالة مشاركة كشف الحساب (واتساب/تيليغرام) — دالة صِرفة بلا واجهة أو شبكة.
 *
 * - «للطرف نفسه»: القالب الرسمي المعتمد (نص الفرع المصري حرفياً) + صيغة سورية رسمية + صيغة تركية.
 * - «لشخص آخر»: قالب محايد لا يخاطب الطرف.
 * - الصيغة تُختار حسب إعدادات الفرع: لغة الفرع التركية ← تركي؛ عملة الفرع الافتراضية EGP ← مصر؛ غير ذلك ← سوريا.
 * - المبالغ بفواصل الآلاف وخانتين عشريتين وبلا إشارة سالب؛ الاتجاه (مدين/دائن، عليكم/لحضراتكم) حسب نوع الطرف.
 * - العملات المتعددة: ملخص مستقل لكل عملة بلا جمع أو تحويل، وتُخفى العملة التي لا حركة ولا رصيد لها.
 */

export type StatementShareStyle = 'EG' | 'SY' | 'TR';
export type StatementShareRecipient = 'party' | 'other';
export type StatementPartyKind = 'customer' | 'supplier';

export interface StatementShareCurrencySummary {
  currency: string;
  /** الرصيد الافتتاحي بإشارة الكشف (عميل: موجب = مدين؛ مورد: موجب = دائن). */
  opening: number;
  debit: number;
  credit: number;
  /** الرصيد الختامي بإشارة الكشف (عميل: موجب = مدين؛ مورد: موجب = دائن). */
  closing: number;
  pendingCheques: number;
}

export interface StatementShareMessageInput {
  kind: StatementPartyKind;
  recipient: StatementShareRecipient;
  partyName: string;
  fromDate: string;
  toDate: string;
  style: StatementShareStyle;
  /** اختياري: شركة/منشأة (افتراضي)، شخص (الأستاذ الفاضل)، أو محايد عند عدم توفر التصنيف. */
  recipientKind?: 'company' | 'person' | 'neutral';
  summaries: StatementShareCurrencySummary[];
  /** رسالة بلا أي مبلغ ولا رصيد. */
  hideAmounts?: boolean;
}

const EPS = 0.005;

const CURRENCY_TEXT: Record<string, { ar: string; arAmount: string; tr: string }> = {
  EGP: { ar: 'الجنيه المصري', arAmount: 'جنيه مصري', tr: 'Mısır Lirası' },
  USD: { ar: 'الدولار الأمريكي', arAmount: 'دولار أمريكي', tr: 'ABD Doları' },
  TRY: { ar: 'الليرة التركية', arAmount: 'ليرة تركية', tr: 'Türk Lirası' },
  SYP: { ar: 'الليرة السورية', arAmount: 'ليرة سورية', tr: 'Suriye Lirası' },
};

function currencyText(code: string) {
  const c = String(code || '').toUpperCase();
  return CURRENCY_TEXT[c] ?? { ar: c, arAmount: c, tr: c };
}

/** «الجنيه المصري (EGP)» */
export function currencyDisplayName(code: string, style: StatementShareStyle = 'EG'): string {
  const c = String(code || '').toUpperCase();
  const t = currencyText(c);
  return `${style === 'TR' ? t.tr : t.ar} (${c})`;
}

/** 25775309.27 → «25,775,309.27» — بلا إشارة سالب. */
export function formatShareAmount(value: number): string {
  const n = Math.abs(Number(value) || 0);
  return new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.round(n * 100) / 100);
}

/** «2026-01-01» → «01/01/2026» */
export function formatShareDate(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(ymd || '');
}

/** صفة الرصيد كما في دفاتر الشركة: عميل موجب = مدين، مورد موجب = دائن. */
function sideLabel(kind: StatementPartyKind, signed: number, style: StatementShareStyle): string {
  const debitSide = kind === 'customer' ? signed > 0 : signed < 0;
  if (style === 'TR') return debitSide ? 'Borç' : 'Alacak';
  return debitSide ? 'مدين' : 'دائن';
}

/** هل الرصيد مستحق على الطرف (لنا) أم للطرف (علينا)؟ */
function owedByParty(kind: StatementPartyKind, closing: number): boolean {
  return kind === 'customer' ? closing > 0 : closing < 0;
}

const isZero = (n: number) => Math.abs(Number(n) || 0) < EPS;

function visibleSummaries(list: StatementShareCurrencySummary[]): StatementShareCurrencySummary[] {
  const shown = list.filter((s) => !(isZero(s.opening) && isZero(s.debit) && isZero(s.credit) && isZero(s.closing) && isZero(s.pendingCheques)));
  return shown.length ? shown : list.slice(0, 1);
}

function partyBlock(input: StatementShareMessageInput, s: StatementShareCurrencySummary): string[] {
  const { kind, style } = input;
  const cur = currencyText(s.currency);
  const code = String(s.currency || '').toUpperCase();
  const to = formatShareDate(input.toDate);
  const lines: string[] = [];
  if (style === 'TR') {
    lines.push(`📋 Hesap Özeti — ${cur.tr} (${code})`, '');
    if (!isZero(s.opening)) lines.push(`Devir Bakiyesi: ${formatShareAmount(s.opening)} ${sideLabel(kind, s.opening, style)}`, '');
    lines.push(`🔴 Toplam Borç: ${formatShareAmount(s.debit)}`, `🟢 Toplam Alacak: ${formatShareAmount(s.credit)}`, '');
    if (isZero(s.closing)) lines.push(`Hesap ${to} tarihi itibarıyla dengededir.`);
    else lines.push(owedByParty(kind, s.closing) ? 'Tarafınızca ödenecek net bakiye' : 'Tarafınıza ödenecek net bakiye', `${formatShareAmount(s.closing)} ${cur.tr}`);
    if (!isZero(s.pendingCheques)) lines.push('', `🔸 ${kind === 'supplier' ? 'Ödenmeyi bekleyen çekler' : 'Tahsildeki çekler'}: ${formatShareAmount(s.pendingCheques)}`);
    return lines;
  }
  lines.push(`📋 ملخص الحساب ب${cur.ar} (${code})`, '');
  if (!isZero(s.opening)) lines.push(`الرصيد الافتتاحي: ${formatShareAmount(s.opening)} ${sideLabel(kind, s.opening, style)}`, '');
  lines.push(`🔴 إجمالي المدين: ${formatShareAmount(s.debit)}`, `🟢 إجمالي الدائن: ${formatShareAmount(s.credit)}`, '');
  if (isZero(s.closing)) lines.push(`رصيد الحساب متوازن حتى تاريخ ${to}`);
  else {
    const owedTo = style === 'EG' ? 'صافي الرصيد المستحق لحضراتكم' : 'صافي الرصيد المستحق لكم';
    lines.push(owedByParty(kind, s.closing) ? 'صافي الرصيد المستحق عليكم' : owedTo, `${formatShareAmount(s.closing)} ${cur.arAmount}`);
  }
  if (!isZero(s.pendingCheques)) lines.push('', `🔸 ${kind === 'supplier' ? 'شيكات صادرة قيد الصرف' : 'شيكات قيد التحصيل'}: ${formatShareAmount(s.pendingCheques)}`);
  return lines;
}

function otherBlock(input: StatementShareMessageInput, s: StatementShareCurrencySummary, multi: boolean): string[] {
  const { kind, style } = input;
  const lines: string[] = [];
  if (style === 'TR') {
    lines.push(multi ? `📋 Hesap Özeti — ${currencyDisplayName(s.currency, style)}` : '📋 Hesap Özeti', '');
    if (!isZero(s.opening)) lines.push(`Devir Bakiyesi: ${formatShareAmount(s.opening)} ${sideLabel(kind, s.opening, style)}`, '');
    lines.push(`🔴 Toplam Borç: ${formatShareAmount(s.debit)}`, `🟢 Toplam Alacak: ${formatShareAmount(s.credit)}`, '');
    lines.push(isZero(s.closing) ? 'Net Bakiye: 0.00 — Dengede' : `Net Bakiye: ${formatShareAmount(s.closing)} — ${sideLabel(kind, s.closing, style)}`);
    if (!isZero(s.pendingCheques)) lines.push('', `🔸 ${kind === 'supplier' ? 'Ödenmeyi bekleyen çekler' : 'Tahsildeki çekler'}: ${formatShareAmount(s.pendingCheques)}`);
    return lines;
  }
  lines.push(multi ? `📋 ملخص الحساب — ${currencyDisplayName(s.currency, style)}` : '📋 ملخص الحساب', '');
  if (!isZero(s.opening)) lines.push(`الرصيد الافتتاحي: ${formatShareAmount(s.opening)} ${sideLabel(kind, s.opening, style)}`, '');
  lines.push(`🔴 إجمالي المدين: ${formatShareAmount(s.debit)}`, `🟢 إجمالي الدائن: ${formatShareAmount(s.credit)}`, '');
  lines.push(isZero(s.closing) ? 'صافي الرصيد: 0.00 — متوازن' : `صافي الرصيد: ${formatShareAmount(s.closing)} — ${sideLabel(kind, s.closing, style)}`);
  if (!isZero(s.pendingCheques)) lines.push('', `🔸 ${kind === 'supplier' ? 'شيكات صادرة قيد الصرف' : 'شيكات قيد التحصيل'}: ${formatShareAmount(s.pendingCheques)}`);
  return lines;
}

/** يبني نص الرسالة النهائي (قابل للتعديل لاحقاً من المستخدم قبل الإرسال). */
export function buildStatementShareMessage(input: StatementShareMessageInput): string {
  const summaries = input.hideAmounts ? [] : visibleSummaries(input.summaries);
  const from = formatShareDate(input.fromDate);
  const to = formatShareDate(input.toDate);
  const name = String(input.partyName || '').trim();
  const out: string[] = [];

  if (input.recipient === 'other') {
    const multi = summaries.length > 1;
    const curList = summaries.map((s) => currencyDisplayName(s.currency, input.style)).join(input.style === 'TR' ? ', ' : '، ');
    if (input.style === 'TR') out.push(`📄 Hesap Ekstresi — ${name}`, '', `📅 ${from} - ${to}`, ...(curList ? [`💵 Para Birimi: ${curList}`] : []), '');
    else out.push(`📄 كشف حساب — ${name}`, '', `📅 من ${from} إلى ${to}`, ...(curList ? [`💵 العملة: ${curList}`] : []), '');
    summaries.forEach((s, i) => {
      if (i > 0) out.push('');
      out.push(...otherBlock(input, s, multi));
    });
    if (summaries.length) out.push('');
    out.push(input.style === 'TR' ? 'Detaylı hesap ekstresi ektedir.' : 'مرفق كشف الحساب التفصيلي.');
    return out.join('\n');
  }

  if (input.style === 'TR') {
    out.push('CLOTEX Tekstil', '', `Sayın ${name},`, '', `${from} - ${to} dönemine ait ekteki hesap ekstresini incelemenizi rica ederiz.`, '');
  } else {
    const salutation = input.recipientKind === 'person'
      ? `الأستاذ الفاضل / ${name}`
      : input.recipientKind === 'neutral'
        ? `السادة / ${name}`
        : `السادة / ${name} المحترمين`;
    out.push('شركة CLOTEX للأقمشة', '', salutation, 'تحية طيبة وبعد،', '');
    out.push(input.style === 'EG'
      ? `برجاء التكرم بمراجعة كشف الحساب المرفق عن الفترة من ${from} حتى ${to}.`
      : `نرجو التكرم بمراجعة كشف الحساب المرفق عن الفترة من ${from} حتى ${to}.`, '');
  }
  summaries.forEach((s, i) => {
    if (i > 0) out.push('');
    out.push(...partyBlock(input, s));
  });
  if (summaries.length) out.push('');
  if (input.style === 'TR') {
    out.push(
      'Herhangi bir sorunuz veya notunuz olması halinde bizimle iletişime geçmenizden memnuniyet duyarız.', '',
      'İş birliğiniz için teşekkür eder, ortaklığımızın devamını dileriz.', '',
      'Saygılarımızla,', '',
      'Finans Departmanı', 'CLOTEX TEXTILE',
    );
  } else if (input.style === 'EG') {
    out.push(
      'وفي حال وجود أي ملاحظات أو استفسارات، يُسعدنا تواصل حضراتكم معنا.', '',
      'شاكرين لحضراتكم حسن تعاونكم، ونتطلع دائماً لاستمرار شراكتنا.', '',
      'وتفضلوا بقبول فائق الاحترام والتقدير،', '',
      'الإدارة المالية', 'CLOTEX TEXTILE',
    );
  } else {
    out.push(
      'وفي حال وجود أي ملاحظات أو استفسارات، يسعدنا تواصلكم معنا.', '',
      'شاكرين لكم حسن تعاونكم، ونتطلع دائماً لاستمرار شراكتنا.', '',
      'وتفضلوا بقبول فائق الاحترام والتقدير،', '',
      'الإدارة المالية', 'CLOTEX TEXTILE',
    );
  }
  return out.join('\n');
}

/** عملة كشف الحساب المعتمدة لكل فرع: مصر = EGP، تركيا = USD، سوريا = USD. */
export function resolveBranchStatementCurrency(defaultCurrency?: string | null): 'EGP' | 'USD' {
  return String(defaultCurrency || '').toUpperCase() === 'EGP' ? 'EGP' : 'USD';
}

const COMPANY_NAME_RE = /(?:شركة|مؤسسة|مصنع|معمل|محلات|متجر|مكتب|مجموعة|تجارة|للتجارة|تكس|textile|tex|trading|group|company|corp|ltd|llc|inc|co\.|şti|a\.ş|san\.|tic\.)/i;

/** يستنتج صفة المخاطبة من اسم الطرف عند غياب حقل تصنيف صريح: شركة/منشأة أم صيغة محايدة. */
export function inferRecipientKind(partyName?: string | null): 'company' | 'neutral' {
  return COMPANY_NAME_RE.test(String(partyName || '')) ? 'company' : 'neutral';
}

/** صيغة الفرع: لغة تركية ← TR؛ عملة الفرع EGP ← EG؛ غير ذلك ← SY. */
export function resolveStatementShareStyle(branch: { language?: string | null; defaultCurrency?: string | null }): StatementShareStyle {
  if (String(branch.language || '').toLowerCase() === 'tr') return 'TR';
  if (String(branch.defaultCurrency || '').toUpperCase() === 'EGP') return 'EG';
  return 'SY';
}

/** اسم ملف المرفق: الطرف + الفترة + العملة. */
export function buildStatementShareFileName(kind: StatementPartyKind, partyName: string, fromDate: string, toDate: string, currency: string): string {
  const safe = (v: string) => String(v || '').replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/\s+/g, '_').slice(0, 80);
  return `${kind === 'customer' ? 'كشف_حساب' : 'كشف_حساب_مورد'}_${safe(partyName)}_${fromDate}_${toDate}_${String(currency || '').toUpperCase()}.pdf`;
}

/** رقم واتساب دولي (أرقام فقط). يُضاف رمز الدولة حسب الفرع للأرقام المحلية التي تبدأ بصفر. */
export function normalizeWhatsappPhone(raw: string | null | undefined, style: StatementShareStyle): string | null {
  let d = String(raw || '').replace(/[^\d+]/g, '');
  if (!d) return null;
  if (d.startsWith('+')) d = d.slice(1);
  else if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = `${style === 'EG' ? '20' : style === 'TR' ? '90' : '963'}${d.slice(1)}`;
  d = d.replace(/\D/g, '');
  return d.length >= 8 ? d : null;
}

export interface ShareMessageTemplateVars {
  partyName: string;
  fromDate: string;
  toDate: string;
  opening: string;
  debit: string;
  credit: string;
  closing: string;
  pendingCheques: string;
}

export function shareMessageTemplateKey(style: StatementShareStyle, kind: StatementPartyKind, recipient: StatementShareRecipient): string {
  return `clotex_share_msg_tpl:${style}:${kind}:${recipient}`;
}

export function buildShareMessageTemplateVars(input: {
  partyName: string;
  fromDate: string;
  toDate: string;
  summary: StatementShareCurrencySummary;
}): ShareMessageTemplateVars {
  return {
    partyName: String(input.partyName || '').trim(),
    fromDate: formatShareDate(input.fromDate),
    toDate: formatShareDate(input.toDate),
    opening: formatShareAmount(input.summary.opening),
    debit: formatShareAmount(input.summary.debit),
    credit: formatShareAmount(input.summary.credit),
    closing: formatShareAmount(input.summary.closing),
    pendingCheques: formatShareAmount(input.summary.pendingCheques),
  };
}

/** يحوّل نص الرسالة المعدّل إلى قالب قابل لإعادة الاستخدام باستبدال قيم الطرف الحالي بمتغيرات. */
export function templatizeShareMessage(text: string, vars: ShareMessageTemplateVars): string {
  const pairs: Array<[string, string]> = [
    [vars.partyName, '{{name}}'],
    [vars.fromDate, '{{from}}'],
    [vars.toDate, '{{to}}'],
    [vars.debit, '{{debit}}'],
    [vars.credit, '{{credit}}'],
    [vars.closing, '{{closing}}'],
    [vars.opening, '{{opening}}'],
    [vars.pendingCheques, '{{cheques}}'],
  ]
    .filter(([v]) => v && v.length >= 2 && v !== '0.00')
    .sort((a, b) => b[0].length - a[0].length) as Array<[string, string]>;
  let out = text;
  for (const [val, token] of pairs) out = out.split(val).join(token);
  return out;
}

/** يطبّق القالب المحفوظ على بيانات الطرف/الفترة/الأرصدة الحالية. */
export function applyShareMessageTemplate(template: string, vars: ShareMessageTemplateVars): string {
  return template
    .split('{{name}}').join(vars.partyName)
    .split('{{from}}').join(vars.fromDate)
    .split('{{to}}').join(vars.toDate)
    .split('{{opening}}').join(vars.opening)
    .split('{{debit}}').join(vars.debit)
    .split('{{credit}}').join(vars.credit)
    .split('{{closing}}').join(vars.closing)
    .split('{{cheques}}').join(vars.pendingCheques);
}

