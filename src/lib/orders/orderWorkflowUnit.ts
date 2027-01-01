export function resolveOrderWorkflowUnitLabel(
  unit: 'meter' | 'kg' | null | undefined,
  t: (key: string) => string,
): string {
  return t(unit === 'kg' ? 'kg' : 'meters');
}
