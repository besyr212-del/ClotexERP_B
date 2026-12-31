type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };

const refuse = (message: string): never => { throw Object.assign(new Error(message), { code: 'VALIDATION' }); };

/**
 * عميل السند أو مورده، وكل صندوق فيه (الرأس والبنود)، من فرع المستخدم نفسه. وإلا رفض برسالة لا تذكر الفروع الأخرى.
 * السند باسم يدوي (بلا partyId) مقبول، والطرف المعطّل يبقى على سلوكه. الشريك والحساب المباشر لهما فحصهما الخاص.
 */
export async function assertVoucherPartyAndCashboxes(
  db: Db,
  companyId: string,
  v: { partyType?: string | null; partyId?: string | null; cashboxIds: Array<string | null | undefined> },
): Promise<void> {
  if (v.partyId && (v.partyType === 'CUSTOMER' || v.partyType === 'SUPPLIER')) {
    const customer = v.partyType === 'CUSTOMER';
    const found = await db.query(`SELECT 1 FROM ${customer ? 'customers' : 'suppliers'} WHERE id=$1 AND company_id=$2`, [v.partyId, companyId]);
    if (!found.rows.length) refuse(customer ? 'العميل المحدد غير موجود' : 'المورد المحدد غير موجود');
  }
  const boxes = [...new Set(v.cashboxIds.filter((id): id is string => Boolean(id)))];
  if (!boxes.length) return;
  const found = await db.query('SELECT id FROM cashboxes WHERE company_id=$1 AND id=ANY($2::uuid[])', [companyId, boxes]);
  if (found.rows.length !== boxes.length) refuse('الصندوق المحدد غير موجود');
}
