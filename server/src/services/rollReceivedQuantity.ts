/**
 * ما خرج من التوب بعد إدخاله (C-118): قص وبيع وإتلاف وقص مخزني وقص بالفحص وإرسال مصنعية، مطروحاً منه ما رجع إليه بالإلغاء أو المرتجع.
 * تصحيح الطول يدوياً أو من الإرسالية ليس خروجاً، بل هو الطول المستلَم الصحيح، فلا يدخل هنا.
 */
const CONSUMING_MOVEMENT = `m.length_delta_m IS NOT NULL AND m.length_delta_m <> 0
  AND (m.movement_type IN ('CUT','SALE','DAMAGE','RETURN')
    OR m.reference_type IN ('STOCK_CUT','INSPECTION','INVENTORY_WASTE','RETURN_INVOICE','RETURN_INVOICE_REVERSAL','EXTERNAL_JOB_RETURN_BALANCE'))`;

const movementsOf = (roll: string) => `FROM inventory_movements m WHERE m.company_id=${roll}.company_id AND m.roll_id=${roll}.id AND ${CONSUMING_MOVEMENT}`;

/** صافي الكمية الخارجة بوحدة length_m (متر، أو كيلو لتوب الوزن). */
export const consumedLengthSql = (roll: string) => `GREATEST(0, COALESCE((SELECT -SUM(m.length_delta_m) ${movementsOf(roll)}), 0))`;

/** كالمستلَم بلا ما انقسم قطعاً تحمل دفعة الأصل ومورده (قص مخزني وفحص): لمن يَعُدّ تلك القطع أسطراً مستقلة، فلا تُحسب مرتين. */
export const receivedLengthWithoutSplitsSql = (roll: string) => `(${roll}.length_m + GREATEST(0, COALESCE((SELECT -SUM(m.length_delta_m) ${movementsOf(roll)} AND COALESCE(m.reference_type,'') NOT IN ('STOCK_CUT','INSPECTION')), 0)))`;

/** غُيّرت وحدة التوب (متر/كيلو) بعد أن خرج منه شيء: الباقي والخارج بوحدتين مختلفتين فلا يُجمعان. */
export const unitChangedAfterConsumptionSql = (roll: string) => `EXISTS (SELECT 1 FROM roll_unit_operation_rolls ur JOIN roll_unit_operations uo ON uo.id=ur.operation_id
  WHERE ur.roll_id=${roll}.id AND uo.company_id=${roll}.company_id AND uo.status='APPLIED' AND EXISTS (SELECT 1 ${movementsOf(roll)} AND m.created_at < uo.created_at))`;

/** الطول المستلَم من المورد = الباقي + الخارج. */
export const receivedLengthSql = (roll: string) => `(${roll}.length_m + ${consumedLengthSql(roll)})`;

/**
 * الوزن المستلَم. القص لا يسجّل وزنه في الحركة، فيُحسب بنسبة الطول كما يُوزَّع الوزن عند القص.
 * توب لم يبقَ منه شيء: من أوزان حركاته إن سُجّلت كلها، وإلا NULL فيكتب المستخدم الكمية.
 */
export const receivedWeightSql = (roll: string) => {
  const current = `COALESCE(${roll}.actual_weight_kg, ${roll}.calculated_weight_kg)`;
  return `(CASE
    WHEN ${roll}.entry_basis='WEIGHT' THEN ${receivedLengthSql(roll)}
    WHEN ${consumedLengthSql(roll)} = 0 THEN ${current}
    WHEN ${roll}.length_m > 0 THEN ROUND(${current} * ${receivedLengthSql(roll)} / ${roll}.length_m, 3)
    ELSE (SELECT CASE WHEN bool_and(m.weight_delta_kg IS NOT NULL) THEN NULLIF(GREATEST(0, -SUM(m.weight_delta_kg)), 0) END ${movementsOf(roll)})
  END)`;
};

/**
 * وزن سطر فاتورة الشراء للعرض والطباعة: الوزن يوم الاستلام، لا وزن ما بقي على التوب بعد قص أو فحص.
 * توب خرج كله ووزنه محسوب: من طوله المستلَم وعرضه وغرامه. ووزنه الفعلي غير المسجَّل في حركاته: NULL بدل صفر مضلل.
 */
export const purchasedWeightSql = (roll: string) => `(CASE WHEN ${unitChangedAfterConsumptionSql(roll)} THEN COALESCE(${roll}.actual_weight_kg, ${roll}.calculated_weight_kg)
  ELSE COALESCE(${receivedWeightSql(roll)}, CASE WHEN ${roll}.actual_weight_kg IS NULL THEN ROUND(${receivedLengthSql(roll)} * ${roll}.width_cm / 100.0 * ${roll}.gsm / 1000.0, 3) END) END)`;
