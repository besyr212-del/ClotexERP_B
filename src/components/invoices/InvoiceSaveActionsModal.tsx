import React from 'react';
import { ExportExcelButton } from '../../components/common/ExportExcelButton';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { Download, FileText, Loader2, Printer, X } from 'lucide-react';
import type { Invoice } from '../../types';
import { renderInvoiceStatementA4Html } from '../../lib/printing/renderInvoiceStatementA4';
import { AR_INVOICE_STATEMENT } from '../../lib/i18n/arTerminology';
import { ELECTRON_A4_EMBEDDED_MARGINS } from '../../lib/pdfExport';
import { exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import { buildInvoiceStatementFileName, pdfFileStem } from '../../lib/printing/documentFileNames';
import { sendTelegramInvoiceFromSavedInvoice } from '../../lib/telegramInvoice';
import { useToast } from '../NonBlockingToast';
import { A4PreviewModal } from '../printing/A4PreviewModal';
import { TelegramSendButton } from '../telegram/TelegramSendButton';

interface InvoiceSaveActionsModalProps {
  isOpen: boolean;
  invoice: Invoice | null;
  partyName: string;
  invoiceKind?: 'sale' | 'purchase';
  onClose: () => void;
}

function safeFilePart(value: unknown, fallback: string) {
  return String(value || fallback)
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim() || fallback;
}

export const InvoiceSaveActionsModal: React.FC<InvoiceSaveActionsModalProps> = ({
  isOpen,
  invoice,
  partyName,
  invoiceKind = 'sale',
  onClose,
}) => {
  const { showToast } = useToast();
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [exporting, setExporting] = React.useState(false);
  const [sendingTelegram, setSendingTelegram] = React.useState(false);

  if (!isOpen || !invoice) return null;

  const isPurchase = invoiceKind === 'purchase';
  const isDraft = invoice.documentStatus === 'DRAFT';
  const buildHtml = () =>
    renderInvoiceStatementA4Html({
      invoice,
      partyName,
      title: AR_INVOICE_STATEMENT.printTitle,
      subtitle: AR_INVOICE_STATEMENT.printSubtitle,
      isDraft,
    });

  const safeInvoiceNo = safeFilePart(invoice.invoiceNumber || invoice.id, 'كشف');
  const safePartyName = safeFilePart(partyName, isPurchase ? 'مورد' : 'عميل');
  const defaultFileName = `${buildInvoiceStatementFileName(safePartyName, safeInvoiceNo)}.pdf`;

  const handleSendTelegram = async () => {
    setSendingTelegram(true);
    try {
      await sendTelegramInvoiceFromSavedInvoice(invoice, partyName);
      showToast({
        type: 'success',
        message: 'تم إرسال مسودة الفاتورة إلى تيليغرام للمراجعة والاعتماد.',
      });
    } catch (error) {
      showToast({
        type: 'error',
        message: error instanceof Error ? error.message : 'تعذر إرسال مسودة الفاتورة إلى تيليغرام',
      });
    } finally {
      setSendingTelegram(false);
    }
  };

  const handleExportPdf = async () => {
    setExporting(true);
    try {
      const filePrefix = pdfFileStem(defaultFileName);
      const useElectronPdf =
        window.fabricApp?.isElectron === true && typeof window.fabricApp.printToPdf === 'function';

      if (useElectronPdf) {
        const result = await window.fabricApp!.printToPdf(buildHtml(), {
          pageSize: 'A4',
          defaultFileName: filePrefix,
          margins: { ...ELECTRON_A4_EMBEDDED_MARGINS },
        });
        if (result.ok) {
          showToast({ type: 'success', message: `تم حفظ PDF: ${result.filePath}` });
          onClose();
        } else {
          showToast({ type: 'error', message: result.error || 'تم إلغاء حفظ PDF' });
        }
        return;
      }

      await exportPrintHtmlToPdf(buildHtml(), filePrefix);
      showToast({ type: 'success', message: 'تم تصدير PDF بنجاح' });
      onClose();
    } catch (error) {
      showToast({ type: 'error', message: error instanceof Error ? error.message : 'تعذر تصدير PDF' });
    } finally {
      setExporting(false);
    }
  };

  const savedTitle = isPurchase ? 'تم حفظ فاتورة الشراء' : 'تم حفظ فاتورة البيع';
  const partyLabel = isPurchase ? 'المورد' : 'العميل';

  return (
    <div className="fixed inset-0 z-[1200] bg-slate-950/55 p-4 flex items-center justify-center">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h3 className="text-lg font-black text-slate-900">{savedTitle}</h3>
            <p className="mt-1 text-xs text-slate-500">اختر الإجراء المطلوب الآن لهذه الفاتورة</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-5 text-right">
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
            <div className="font-bold">الفاتورة: {invoice.invoiceNumber || invoice.id}</div>
            <div className="mt-1 text-xs">{partyLabel}: {partyName || '—'}</div>
          </div>

          <button
            type="button"
            disabled={exporting}
            onClick={() => setPreviewOpen(true)}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-3 font-bold text-white transition hover:bg-indigo-700 disabled:opacity-60"
          >
            <Printer className="h-4 w-4" />
            <span>معاينة وطباعة فاتورة A4</span>
          </button>

          <button
            type="button"
            disabled={exporting}
            onClick={() => void handleExportPdf()}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 font-bold text-white transition hover:bg-emerald-700 disabled:opacity-60"
          >
            {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            <span>{exporting ? 'جاري تجهيز PDF...' : 'تصدير PDF'}</span>
          </button>

          <ExportExcelButton disabled={exporting} className="flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-600 bg-white px-4 py-3 font-bold text-emerald-700 hover:bg-emerald-50 disabled:opacity-60" onExport={() => exportHtmlToExcel(buildHtml(), pdfFileStem(defaultFileName), savedTitle)} onError={(m) => showToast({ type: 'error', message: m })} />

          {isDraft ? (
            <TelegramSendButton
              size="toolbar"
              label="إرسال المسودة إلى تيليغرام"
              busy={sendingTelegram}
              disabled={exporting}
              onClick={handleSendTelegram}
              className="w-full justify-center py-3"
            />
          ) : null}

          <button
            type="button"
            onClick={onClose}
            disabled={exporting || sendingTelegram}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-slate-100 px-4 py-3 font-bold text-slate-700 transition hover:bg-slate-200 disabled:opacity-60"
          >
            <FileText className="h-4 w-4" />
            <span>إغلاق</span>
          </button>
        </div>
      </div>

      <A4PreviewModal
        open={previewOpen}
        title="معاينة فاتورة A4"
        html={buildHtml()}
        pageSize="A4"
        fixedPageLayout
        defaultFileName={defaultFileName}
        onClose={() => setPreviewOpen(false)}
        onPrinted={() => {
          setPreviewOpen(false);
          onClose();
        }}
        onExported={() => {
          setPreviewOpen(false);
          onClose();
        }}
      />
    </div>
  );
};
