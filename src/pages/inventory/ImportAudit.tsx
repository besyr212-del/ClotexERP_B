import { useEffect, useMemo, useState } from 'react';
import { fmtDate, fmtDateTime } from '../../lib/dateFormat';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Download, FileSearch, Loader2, Upload } from 'lucide-react';
import {
  listAuditBatches, runImportAudit,
  type AuditBatch, type AuditCategory, type AuditReport, type AuditRow, type UploadedFileRows,
} from '../../lib/api/importAuditApi';
import { parseStockWorkbook, pickDefaultSheet } from '../../lib/stockExcelImport';
import { AUDIT_CATEGORY_LABEL, AUDIT_CONF_LABEL, buildAuditWorkbook } from '../../lib/inventory/importAuditExcel';
import { todayYmd } from '../../lib/businessDate';

const CATEGORY_LABEL = AUDIT_CATEGORY_LABEL;
const CONF_LABEL = AUDIT_CONF_LABEL;

export default function ImportAudit() {
  const [batches, setBatches] = useState<AuditBatch[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [files, setFiles] = useState<UploadedFileRows[]>([]);
  const [report, setReport] = useState<AuditReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<AuditCategory | 'ALL' | 'ISSUES'>('ISSUES');

  useEffect(() => { listAuditBatches().then(setBatches).catch((e) => setError(String(e?.message ?? e))); }, []);

  const onFiles = async (list: FileList | null) => {
    if (!list) return;
    const next: UploadedFileRows[] = [...files];
    for (const f of Array.from(list)) {
      try {
        const preview = await parseStockWorkbook(f);
        const sheet = pickDefaultSheet(preview);
        next.push({
          fileName: f.name,
          rows: sheet.rows.map((r, i) => ({
            seq: i + 1, itemName: r.itemName, itemCode: r.itemCode, colorName: r.colorName, colorNameTr: r.colorNameTr,
            colorCode: r.colorCode, lotNo: r.lotNo, quantity: r.quantity, unit: r.unit, barcode: r.barcode,
          })),
        });
      } catch (e) { setError(`تعذّرت قراءة «${f.name}»: ${(e as Error).message}`); }
    }
    setFiles(next);
  };

  const run = async () => {
    setBusy(true); setError('');
    try { setReport(await runImportAudit({ batchIds: [...selected], files })); }
    catch (e) { setError((e as Error).message || 'فشل التدقيق'); }
    finally { setBusy(false); }
  };

  const shown = useMemo(() => {
    if (!report) return [] as AuditRow[];
    const rows = report.rows.filter((r) => filter === 'ALL' ? true : filter === 'ISSUES' ? r.category !== 'MATCH' : r.category === filter);
    return rows.slice(0, 500);
  }, [report, filter]);

  const exportExcel = async () => {
    if (!report) return;
    const XLSX = await import('xlsx');
    const wb = buildAuditWorkbook(XLSX as never, report);
    XLSX.writeFile(wb as never, `import-audit-${todayYmd()}.xlsx`);
  };

  const s = report?.summary;
  return (
    <div className="p-4 space-y-4" dir="rtl">
      <div className="flex flex-wrap items-center gap-2">
        <FileSearch className="w-6 h-6 text-indigo-600" />
        <h1 className="text-xl font-bold">تدقيق الاستيرادات السابقة</h1>
        <Link to="/inventory/taxonomy" className="text-sm text-blue-700 underline">معالجة التعارضات والتصحيح من «إدارة التصنيفات»</Link>
        <span className="text-xs bg-emerald-100 text-emerald-800 rounded px-2 py-0.5">قراءة فقط — لا يعدّل أي بيانات</span>
      </div>

      <div className="bg-white rounded-xl border p-3 space-y-3">
        <div className="font-bold text-sm">1) اختر دفعات الاستيراد (أو اتركها فارغة لتدقيق الكل)</div>
        <div className="max-h-48 overflow-auto border rounded">
          {batches.map((b) => (
            <label key={b.id} className="flex items-center gap-2 px-2 py-1 text-sm border-b last:border-0">
              <input type="checkbox" checked={selected.has(b.id)}
                onChange={(e) => setSelected((p) => { const n = new Set(p); if (e.target.checked) n.add(b.id); else n.delete(b.id); return n; })} />
              <span className="font-medium">{b.file_name}</span>
              <span className="text-gray-500">{fmtDateTime(new Date(b.created_at))} · {b.row_count} صف · {b.created_roll_count} توب · {b.status}</span>
            </label>
          ))}
          {batches.length === 0 && <div className="p-3 text-sm text-gray-500">لا توجد دفعات استيراد مخزون.</div>}
        </div>

        <div className="font-bold text-sm">2) (اختياري) ارفع ملفات Excel الأصلية للمقارنة بها</div>
        <label className="inline-flex items-center gap-2 px-3 py-1.5 border rounded cursor-pointer text-sm hover:bg-gray-50">
          <Upload className="w-4 h-4" /> رفع ملف أو أكثر
          <input type="file" accept=".xlsx,.xls" multiple className="hidden" onChange={(e) => { void onFiles(e.target.files); e.target.value = ''; }} />
        </label>
        {files.map((f, i) => (
          <div key={i} className="text-sm flex items-center gap-2">
            <span>{f.fileName} — {f.rows.length} صف</span>
            <select className="border rounded px-1 py-0.5 text-xs" value={f.batchId ?? ''}
              onChange={(e) => setFiles((p) => p.map((x, j) => j === i ? { ...x, batchId: e.target.value || null } : x))}>
              <option value="">ربط تلقائي باسم الملف</option>
              {batches.map((b) => <option key={b.id} value={b.id}>{b.file_name} · {fmtDate(new Date(b.created_at))}</option>)}
            </select>
            <button className="text-rose-600 text-xs" onClick={() => setFiles((p) => p.filter((_, j) => j !== i))}>إزالة</button>
          </div>
        ))}

        <button onClick={run} disabled={busy} className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm inline-flex items-center gap-2 disabled:opacity-60">
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSearch className="w-4 h-4" />} تشغيل التدقيق
        </button>
        {error && <div className="text-rose-700 text-sm">{error}</div>}
      </div>

      {report && s && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm">
            {([
              ['الأتواب المدقَّقة', s.auditedRolls, ''], ['مطابقة للمصدر', s.matched, 'text-emerald-700'],
              ['غير مطابقة (بلا تكرار)', s.affectedRolls, 'text-rose-700'],
              ['اسم خامة خاطئ', s.wrongItemName, 'text-rose-700'], ['كود خامة خاطئ', s.wrongItemCode, 'text-rose-700'],
              ['اسم لون خاطئ', s.wrongColorName, 'text-rose-700'], ['كود لون خاطئ', s.wrongColorCode, 'text-rose-700'],
              ['أكثر من مشكلة', s.multiIssue, 'text-rose-700'], ['تعذر تحديد المصدر', s.undetermined, 'text-amber-700'],
              ['اللوط مختلف', s.lotMismatch, 'text-amber-700'], ['كمية تغيّرت بعد الاستيراد (معلومة)', s.qtyChangedSinceImport, 'text-gray-600'],
              ['عليها حركات لاحقة', s.withLaterMovements, 'text-gray-600'], ['الملف يخالف السجل', s.uploadedFileMismatch, 'text-amber-700'],
            ] as Array<[string, number, string]>).map(([label, n, cls]) => (
              <div key={label} className="bg-white border rounded-lg p-2">
                <div className="text-gray-500 text-xs">{label}</div>
                <div className={`text-lg font-bold ${cls}`}>{n.toLocaleString('en')}</div>
              </div>
            ))}
          </div>
          <div className="text-xs text-gray-600">العدّادات التفصيلية (أسماء/أكواد خامات وألوان) متداخلة؛ المتأثر الدقيق = «غير مطابقة (بلا تكرار)» = حصري: اسم خامة {s.exclusive.itemNameOnly} + كود خامة {s.exclusive.itemCodeOnly} + اسم لون {s.exclusive.colorNameOnly} + كود لون {s.exclusive.colorCodeOnly} + أكثر من مشكلة {s.exclusive.multiIssue}.</div>

          <ul className="text-xs text-gray-600 list-disc pr-5">{report.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>

          <div className="bg-white border rounded-xl p-3">
            <div className="font-bold text-sm mb-2">تغطية سجلات الاستيراد ({report.coverage.length} دفعة) — {report.coverage.filter((c) => c.needsUpload).length} تحتاج رفع الملف الأصلي</div>
            <div className="overflow-auto max-h-48">
              <table className="w-full text-xs border-collapse">
                <thead className="bg-gray-100"><tr>{['الملف', 'التاريخ', 'صفوف', 'مرتبطة بتوب', 'أتواب بلا مصدر', 'التغطية', 'ملاحظة'].map((h) => <th key={h} className="border px-1 text-right">{h}</th>)}</tr></thead>
                <tbody>{report.coverage.map((c) => (
                  <tr key={c.batchId} className={c.needsUpload ? 'bg-amber-50' : ''}>
                    <td className="border px-1">{c.fileName}</td><td className="border px-1">{fmtDate(new Date(c.createdAt))}</td>
                    <td className="border px-1">{c.rows}</td><td className="border px-1">{c.rowsLinkedToRoll}</td><td className="border px-1">{c.rollsWithoutSourceRow}</td>
                    <td className="border px-1">{c.level}</td><td className="border px-1">{c.note}</td>
                  </tr>))}</tbody>
              </table>
            </div>
            <div className="text-xs text-gray-600 mt-2">تعارضات ألوان/أكواد قائمة بالمخزون: {report.conflictingClassifications.length} · خامات مكررة (اسم+كود): {report.duplicateItems.length}</div>
          </div>

          <div className="bg-white border rounded-xl p-3">
            <div className="font-bold text-sm mb-2 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600" /> خامات دُمجت خطأً ({report.mergedItems.length})
            </div>
            {report.mergedItems.length === 0 && <div className="text-sm text-emerald-700 flex items-center gap-1"><CheckCircle2 className="w-4 h-4" /> لا توجد خامات مدمجة خطأً.</div>}
            {report.mergedItems.map((g) => (
              <div key={g.itemId} className="border-b last:border-0 py-2 text-sm">
                <div><span className="font-bold">{g.itemName}</span> / {g.itemCode} — صحيحة: {g.correctRolls} · أجنبية: <span className="text-rose-700 font-bold">{g.foreignRolls}</span></div>
                <ul className="pr-5 list-disc text-gray-700">
                  {g.foreign.map((f, i) => (
                    <li key={i}>
                      يجب أن تكون «{f.expectedItemName}» / {f.expectedItemCode}: {f.rolls} توب
                      {f.meters ? ` · ${f.meters} م` : ''}{f.kg ? ` · ${f.kg} كغ` : ''}
                      {f.targetItemId ? ' (الخامة الصحيحة موجودة)' : ' (تحتاج إنشاء خامة صحيحة)'}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          <div className="bg-white border rounded-xl p-3 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <select className="border rounded px-2 py-1 text-sm" value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
                <option value="ISSUES">كل الحالات غير المطابقة</option>
                <option value="ALL">الكل</option>
                {(Object.keys(CATEGORY_LABEL) as AuditCategory[]).map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}
              </select>
              <button onClick={() => void exportExcel()} className="px-3 py-1 border rounded text-sm inline-flex items-center gap-1 hover:bg-gray-50">
                <Download className="w-4 h-4" /> تصدير Excel
              </button>
              <span className="text-xs text-gray-500">يعرض أول 500 صف؛ التصدير يشمل كل الحالات غير المطابقة.</span>
            </div>
            <div className="overflow-auto max-h-[60vh]">
              <table className="w-full text-xs border-collapse">
                <thead className="bg-gray-100 sticky top-0">
                  <tr>{['الباركود', 'الملف / الصف', 'النتيجة', 'الحالي', 'الصحيح (المصدر)', 'الكمية', 'الحالة', 'الموثوقية', 'السبب'].map((h) => <th key={h} className="border px-1 py-1 text-right">{h}</th>)}</tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={`${r.batchId}:${r.rowNo}`} className={r.category === 'MATCH' ? '' : 'bg-rose-50/40'}>
                      <td className="border px-1">{r.barcode}</td>
                      <td className="border px-1">{r.fileName} #{r.rowNo}</td>
                      <td className="border px-1">{CATEGORY_LABEL[r.category]}</td>
                      <td className="border px-1">{r.current.itemName} / {r.current.itemCode} — {r.current.colorName} / {r.current.colorCode}</td>
                      <td className="border px-1">{r.expected.itemName} / {r.expected.itemCode} — {r.expected.colorName} / {r.expected.colorCode}</td>
                      <td className="border px-1">{r.qtyOriginal}{r.qtyCurrent != null && r.qtyChanged ? ` ← ${r.qtyCurrent}` : ''} {r.expected.unit}</td>
                      <td className="border px-1">{r.rollStatus ?? '—'}{r.laterMovements ? ` (${r.laterMovements} حركة)` : ''}</td>
                      <td className="border px-1">{CONF_LABEL[r.confidence]}</td>
                      <td className="border px-1">{r.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
