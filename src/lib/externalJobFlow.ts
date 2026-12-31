import type { ManufacturingOverview, ReturnLine } from './api/externalManufacturingApi';
import type { ApiCategory } from './api/fabricCategoriesApi';
import type { SentFabric } from './externalSentFabrics';
import type { GroupableRoll } from './inventory/rollGroups';

export type FlowStep = 'send' | 'receive' | 'price' | 'invoice';
export const FLOW_STEPS: FlowStep[] = ['send', 'receive', 'price', 'invoice'];

export interface FlowSale { id: string; no: string }
export interface JobFlow {
  step: FlowStep;
  /** أتواب رجعت من المصنعية وما زالت متاحة للبيع. */
  sellable: ReturnLine[];
  drafts: FlowSale[];
  invoices: FlowSale[];
}

/** أين وصلت بضاعة المهمة: من الأتواب الراجعة وفواتير بيعها. */
export function jobFlow(data: Pick<ManufacturingOverview, 'job' | 'batches'>): JobFlow {
  const rolls = data.batches.flatMap((b) => b.lines);
  const sellable = rolls.filter((r) => r.status === 'AVAILABLE' && r.barcode);
  // توب بيع ثم رجع بمرتجع متاح من جديد: فاتورته القديمة لا تخصّه
  const sold = rolls.filter((r) => r.status !== 'AVAILABLE' && r.sale_id);
  const sales = (status: ReturnLine['sale_status']) => [...new Map(sold.filter((r) => r.sale_status === status).map((r) => [r.sale_id!, { id: r.sale_id!, no: r.sale_no ?? '' }])).values()];
  const drafts = sales('DRAFT');
  const invoices = sales('CONFIRMED');
  const step: FlowStep = data.job.document_status === 'DRAFT' ? 'send'
    : rolls.length === 0 ? 'receive'
      : invoices.length > 0 && drafts.length === 0 && sellable.length === 0 ? 'invoice' : 'price';
  return { step, sellable, drafts, invoices };
}

const cleanCode = (v: string | null | undefined) => String(v ?? '').trim().replace(/-(RAW|FIN)\d*$/i, '');

export const toGroupable = (r: ReturnLine): GroupableRoll => ({
  id: r.id,
  barcode: r.barcode,
  material: r.item_name ?? '',
  design: cleanCode(r.supplier_code) || cleanCode(r.internal_code),
  color: r.result_color_name ?? '',
  colorCode: r.result_color_code ?? '',
  quantity: Number(r.current_length_m ?? r.length_m) || 0,
  unit: r.entry_basis === 'WEIGHT' ? 'kg' : 'm',
});

const norm = (v: string | null | undefined) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

interface SentCodes { item_id?: string | null; sent_item_id?: string | null; item_name: string; internal_code: string; supplier_code?: string | null; design_code?: string | null; design_no?: string | null }

/**
 * الخامة المرسلة كما هي في شجرة تصنيف الاستلام، لتُكتب وحدها كخامة ناتجة.
 * الدسان يُملأ فقط إن كان المرسل دساناً واحداً. اللون يبقى للموظف: الصباغة تغيّره.
 */
export function sentCategory(tree: readonly ApiCategory[], fabric: SentFabric, lines: readonly SentCodes[]): { l1: string; l2: string; name: string } | null {
  const own = lines.filter((l) => fabric.itemIds.includes(String(l.sent_item_id ?? l.item_id ?? '')));
  const root = own.length ? tree.find((c) => c.is_active !== false && norm(c.name) === norm(own[0].item_name)) : undefined;
  if (!root) return null;
  const designs = new Set(own.map((l) => {
    const codes = [l.supplier_code, l.design_code, l.design_no, l.internal_code].flatMap((c) => [norm(c), norm(cleanCode(c))]).filter(Boolean);
    return (root.children ?? []).find((d) => d.is_active !== false && codes.includes(norm(d.code)))?.id ?? '';
  }));
  return { l1: root.id, l2: designs.size === 1 ? [...designs][0] : '', name: root.name };
}
