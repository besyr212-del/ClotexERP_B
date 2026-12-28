interface SentLine { sent_item_id?: string | null; item_id?: string | null; item_name: string; internal_code: string }

export interface SentFabric { /** يُرسل للخادم؛ أول كود من أكواد الخامة. */ id: string; label: string; itemIds: string[] }

/** خامات المهمة للاختيار عند الاستلام: الخامة نفسها المرسلة بأكثر من كود خيار واحد (يوافق `sentFabricOf` في الخادم). */
export function sentFabrics(lines: SentLine[]): SentFabric[] {
  const byName = new Map<string, SentFabric & { codes: string[] }>();
  for (const line of lines) {
    const id = String(line.sent_item_id ?? line.item_id ?? '');
    if (!id) continue;
    const key = String(line.item_name ?? '').trim().replace(/\s+/g, ' ').toLowerCase() || id;
    const fabric = byName.get(key) ?? { id, label: '', itemIds: [], codes: [] };
    if (!fabric.itemIds.includes(id)) { fabric.itemIds.push(id); fabric.codes.push(line.internal_code); }
    fabric.label = `${line.item_name} / ${fabric.codes.join(' + ')}`;
    byName.set(key, fabric);
  }
  return [...byName.values()].map(({ id, label, itemIds }) => ({ id, label, itemIds }));
}
