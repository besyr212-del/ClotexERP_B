/**
 * أسطح المحتوى (بطاقات، جداول، حقول) — الوضع الفاتح المعتمد N-0265.
 */
export const LIGHT_CONTENT_SURFACES: Record<string, string> = {
  '--surface-card': '#FFFFFF',
  '--surface-card-muted': '#F4F3F8',
  '--surface-table-header': '#F4F3F8',
  '--surface-input': '#FFFFFF',
  '--surface-hover': '#F6F5FA',
  '--surface-table-row': '#FFFFFF',
  '--surface-table-row-alt': '#FAF9FC',
  '--surface-summary-gradient-end': '#F4F1FA',
};

/** احتفاظ بالتصدير للتوافق الخلفي فقط — الواجهة تعمل بالوضع الفاتح حصراً. */
export const DARK_CONTENT_SURFACES: Record<string, string> = LIGHT_CONTENT_SURFACES;
