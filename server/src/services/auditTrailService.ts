import type { Pool, PoolClient } from 'pg';

type Db = Pool | PoolClient;

/** تسميات عربية لكل حدث يسجّله النظام في audit_logs (لا تُعرض رموز إنجليزية للمستخدم). */
export const AUDIT_ACTION_LABELS: Record<string, string> = {
  GL_ACCOUNT_CREATED: 'إنشاء حساب', GL_ACCOUNT_UPDATED: 'تعديل حساب', GL_ACCOUNT_ACTIVATED: 'إعادة تفعيل الحساب', GL_ACCOUNT_DEACTIVATED: 'إيقاف الحساب',
  GL_ACCOUNT_DELETED: 'حذف حساب (بلا حركات)', GL_OPERATING_ACCOUNTS_SEEDED: 'تجهيز الحسابات التشغيلية',
  CUSTODY_PERSON_CREATED: 'إضافة شخص مستلم عهد', CUSTODY_PERSON_UPDATED: 'تعديل بيانات شخص مستلم عهد', CUSTODY_ACCOUNT_CREATED: 'إنشاء حساب عهدة الشخص',
  CUSTODY_DUE_ACCOUNT_CREATED: 'إنشاء حساب «مستحق لصاحب العهدة»', CUSTODY_CREATED: 'إنشاء العهدة', CUSTODY_UPDATED: 'تعديل بيانات العهدة',
  CUSTODY_DISBURSED: 'صرف العهدة (سند صرف)', CUSTODY_RETURNED: 'إعادة المتبقي (سند قبض)', CUSTODY_MOVEMENT_REVERSED: 'عكس حركة نقدية',
  CUSTODY_CLOSED: 'إقفال العهدة', CUSTODY_REOPENED: 'إعادة فتح العهدة', CUSTODY_CANCELLED: 'إلغاء العهدة', CUSTODY_ATTACHMENT_ADDED: 'إرفاق مستند',
  CUSTODY_SETTLEMENT_REGISTERED: 'تسجيل تسوية (مسودة)', CUSTODY_SETTLEMENT_APPROVED: 'اعتماد التسوية', CUSTODY_SETTLEMENT_CANCELLED: 'إلغاء مسودة التسوية',
  CUSTODY_SETTLEMENT_REVERSED: 'عكس التسوية (قيد عكسي)',
  INTAKE_SLIP_EDITED: 'تعديل الإرسالية', INTAKE_SLIP_VOIDED: 'إلغاء الإرسالية', INTAKE_SLIP_POSTED_TO_INVOICE: 'ترحيل الإرسالية إلى فاتورة شراء',
  STOCK_CUT_CREATED: 'تنفيذ القص المخزني', STOCK_CUT_EDITED: 'تعديل إرسالية القص المخزني', STOCK_CUT_VOIDED: 'إلغاء القص المخزني',
  INSPECTION_SENT: 'إرسال إلى الفحص والجودة', INSPECTION_SEND_VOIDED: 'إلغاء إرسالية الفحص', INSPECTION_RECEIVED: 'استلام الأتواب في قسم الفحص',
  INSPECTION_RESULT_RECORDED: 'تسجيل نتيجة الفحص', INSPECTION_RESULT_RESET: 'إلغاء نتيجة فحص للتصحيح', INSPECTION_RECEIPT_CREATED: 'إنشاء مسودة الاستلام من الفحص',
  INSPECTION_RECEIPT_EDITED: 'تعديل مسودة الاستلام من الفحص', INSPECTION_RECEIPT_SUBMITTED: 'إرسال مسودة الاستلام إلى مسؤول المخزون', INSPECTION_RECEIPT_RETURNED: 'إعادة الإرسالية للتصحيح',
  INSPECTION_RECEIPT_VERIFIED: 'التحقق من الأتواب بالمسح', INSPECTION_RECEIPT_APPROVED: 'اعتماد الاستلام من الفحص', INSPECTION_PIECE_DECIDED: 'قرار بشأن جزء معيب', INSPECTION_SCRAP_APPROVED: 'اعتماد الإعدام',
  STICKER_PRINTED: 'طباعة الستيكرات', STICKER_REPRINTED: 'إعادة طباعة الستيكرات',
  VOUCHER_CREATED: 'إنشاء السند', VOUCHER_UPDATED: 'تعديل المسودة', VOUCHER_CONFIRMED: 'اعتماد السند', VOUCHER_CANCELLED: 'إلغاء السند',
};

const FIELD_LABELS: Record<string, string> = {
  code: 'رقم الحساب', name: 'الاسم', parentId: 'الحساب الأب', type: 'النوع', isPosting: 'يقبل الترحيل', voucherUsable: 'متاح للسندات', description: 'الوصف',
  phone: 'الهاتف', isActive: 'فعّال', purpose: 'الغرض', department: 'القسم', expected: 'تاريخ التسوية المتوقع', notes: 'ملاحظات', relationType: 'الصلة بالشركة',
  movementDate: 'تاريخ الحركة', cutReason: 'سبب القص', supplier: 'المورد', warehouse: 'المستودع', purchaseInvoiceNo: 'فاتورة الشراء',
  partyName: 'الجهة', amount: 'المبلغ', currencyCode: 'العملة', paymentLines: 'وسائل الدفع',
};
const PAYMENT_TEXT: Record<string, string> = { CASH: 'نقدي', BANK: 'حوالة بنكية', WALLET: 'محفظة', CHECK: 'شيك', INSTAPAY: 'إنستا باي' };
/** وسائل دفع السند قبل التعديل وبعده، سطر لكل وسيلة. الشكل الخام يُرسل معه ليترجمه العرض. */
const paymentLinesText = (v: unknown): string => (!Array.isArray(v) || !v.length ? '—' : (v as Array<Record<string, any>>).map((l) => [
  PAYMENT_TEXT[l.channel ?? l.method] ?? l.method, l.cashbox, `${Number(l.amount).toFixed(2)} ${l.currencyCode ?? ''}`.trim(), l.checkNo ? `شيك ${l.checkNo}` : null, l.reference, l.date,
].filter(Boolean).join(' · ')).join(' | '));
const DETAIL_LABELS: Record<string, string> = {
  custodyNo: 'العهدة', settlementNo: 'التسوية', voucherNo: 'السند', total: 'الإجمالي', amount: 'المبلغ', excess: 'المستحق للموظف', currencyCode: 'العملة', code: 'الرقم', name: 'الاسم', reason: 'السبب',
};

const fmtVal = (v: unknown): string => {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? 'نعم' : 'لا';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};

export interface AuditEntry {
  id: string; at: string; action: string; label: string; userId: string | null; userName: string | null; entityType: string; reason: string | null;
  summary: string; changes: Array<{ field: string; label: string; before: string; after: string; raw?: { before: unknown; after: unknown } }>;
}

/** سجل العمليات لمستند/كيان (وكيانات مرتبطة به): من فعل ماذا ومتى، مع القيم السابقة والجديدة والسبب. */
export async function getAuditTrail(db: Db, companyId: string, refs: Array<{ type: string; id: string }>): Promise<AuditEntry[]> {
  const keys = refs.filter((r) => r.id).map((r) => `${r.type}:${r.id}`);
  if (!keys.length) return [];
  const r = await db.query(
    `SELECT al.id, al.action, al.entity_type, al.details, al.created_at, al.user_id, COALESCE(NULLIF(btrim(u.full_name),''), u.username) AS user_name
       FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id
      WHERE al.company_id = $1 AND (al.entity_type || ':' || al.entity_id::text) = ANY($2::text[])
      ORDER BY al.created_at, al.id`, [companyId, keys]);
  return r.rows.map((x) => {
    const d = (x.details ?? {}) as Record<string, any>;
    const before = (d.before ?? null) as Record<string, unknown> | null;
    const after = (d.after ?? null) as Record<string, unknown> | null;
    const changes: AuditEntry['changes'] = [];
    if (before && after) {
      for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (JSON.stringify(before[k]) === JSON.stringify(after[k])) continue;
        if (k === 'paymentLines') {
          changes.push({ field: k, label: FIELD_LABELS[k], before: paymentLinesText(before[k]), after: paymentLinesText(after[k]), raw: { before: before[k] ?? [], after: after[k] ?? [] } });
          continue;
        }
        changes.push({ field: k, label: k.startsWith('roll:') ? `التوب ${k.slice(5).replace('|', ' — ')}` : (FIELD_LABELS[k] ?? k), before: fmtVal(before[k]), after: fmtVal(after[k]) });
      }
    }
    const summary = typeof d.text === 'string' ? d.text : Object.keys(DETAIL_LABELS).filter((k) => d[k] !== undefined && d[k] !== null && typeof d[k] !== 'object' && k !== 'reason').slice(0, 4).map((k) => `${DETAIL_LABELS[k]}: ${d[k]}`).join(' — ');
    return {
      id: x.id as string, at: new Date(x.created_at).toISOString(), action: x.action as string, label: AUDIT_ACTION_LABELS[x.action as string] ?? 'إجراء على المستند',
      userId: (x.user_id as string | null) ?? null, userName: (x.user_name as string | null) ?? null, entityType: x.entity_type as string,
      reason: typeof d.reason === 'string' ? d.reason : null, summary, changes,
    };
  });
}
