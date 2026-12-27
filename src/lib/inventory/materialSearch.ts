import type { ApiCategory } from '../api/fabricCategoriesApi';

export interface MaterialMatch {
  root: ApiCategory;
  /** غير موجود: السطر للخامة نفسها، ويُختار دسانها بعدها. */
  design: ApiCategory | null;
}

const normalize = (value: string) => value.trim().toLowerCase();

/**
 * بحث واحد باسم الخامة أو كود الدسان داخل شجرة مرحلة العملية (خام أو جاهز)، فلا تظهر خامة من المرحلة الأخرى.
 * الخامات المطابقة بالاسم أولاً، ثم الدسانات.
 */
export function searchMaterials(tree: readonly ApiCategory[], query: string, limit = 12): MaterialMatch[] {
  const roots = tree.filter((c) => c.is_active !== false);
  const words = normalize(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return roots.slice(0, limit).map((root) => ({ root, design: null }));
  const matches = (text: string) => words.every((word) => text.includes(word));
  const materials: MaterialMatch[] = [];
  const designs: MaterialMatch[] = [];
  for (const root of roots) {
    const rootText = normalize(`${root.name} ${root.code}`);
    if (matches(rootText)) materials.push({ root, design: null });
    for (const design of root.children ?? []) {
      if (design.is_active === false) continue;
      if (matches(`${rootText} ${normalize(`${design.code} ${design.name}`)}`)) designs.push({ root, design });
    }
  }
  return [...materials, ...designs].slice(0, limit);
}
