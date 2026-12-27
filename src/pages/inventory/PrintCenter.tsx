import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { History, Printer, Search, Sparkles, Tags } from 'lucide-react';
import { StickerPrinting } from './StickerPrinting';
import { CustomStickerPrinting } from './CustomStickerPrinting';
import { PrintJobs } from './PrintJobs';
import { StickerPrintLog } from './StickerPrintLog';
import { MaterialInquiryModal } from '../../components/inventory/MaterialInquiryModal';
import { usePermissions } from '../../hooks/usePermissions';
import { canViewModule } from '../../lib/permissionNav';

export type PrintCenterTab = 'labels' | 'custom' | 'history';
export type PrintHistoryView = 'jobs' | 'log';

interface PrintCenterProps {
  initialTab?: PrintCenterTab;
  initialHistoryView?: PrintHistoryView;
}

/**
 * مركز الطباعة الموحّد:
 * يجمع شاشات الطباعة الحالية دون إعادة كتابتها تحت ثلاثة تبويبات:
 * 1. ملصقات الأتواب (/inventory/labels مع rollId وbatchId وsilent)
 * 2. ملصق مخصّص (/inventory/custom-label)
 * 3. السجل والطابور (/inventory/print-jobs و/inventory/print-log)
 * مع زر فتح الاستعلام السريع (MaterialInquiryModal).
 */
export const PrintCenter: React.FC<PrintCenterProps> = ({
  initialTab = 'labels',
  initialHistoryView = 'jobs',
}) => {
  const navigate = useNavigate();
  const { user } = usePermissions();
  const canViewPrintLog = Boolean(user && canViewModule(user, 'inventory.print_log'));

  const [activeTab, setActiveTab] = useState<PrintCenterTab>(initialTab);
  const [historyView, setHistoryView] = useState<PrintHistoryView>(initialHistoryView);
  const [inquiryOpen, setInquiryOpen] = useState(false);

  // Sync with route changes when navigating via legacy links or browser history
  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    setHistoryView(initialHistoryView);
  }, [initialHistoryView]);

  // If user lacks inventory.print_log permission, force jobs view in history tab
  const effectiveHistoryView: PrintHistoryView =
    historyView === 'log' && canViewPrintLog ? 'log' : 'jobs';

  const switchTab = (tab: PrintCenterTab) => {
    setActiveTab(tab);
    if (tab === 'labels') {
      navigate('/inventory/labels');
    } else if (tab === 'custom') {
      navigate('/inventory/custom-label');
    } else {
      navigate(effectiveHistoryView === 'log' && canViewPrintLog ? '/inventory/print-log' : '/inventory/print-jobs');
    }
  };

  const switchHistoryView = (view: PrintHistoryView) => {
    if (view === 'log' && !canViewPrintLog) return;
    setHistoryView(view);
    navigate(view === 'log' ? '/inventory/print-log' : '/inventory/print-jobs');
  };

  return (
    <div className="max-w-7xl mx-auto space-y-5" dir="rtl" data-testid="print-center">
      <MaterialInquiryModal open={inquiryOpen} onClose={() => setInquiryOpen(false)} />

      {/* Header + Quick Inquiry button */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 shrink-0">
              <Printer className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-black text-slate-900">مركز الطباعة</h1>
              <p className="text-xs sm:text-sm text-slate-500">
                ملصقات الأتواب، الملصق المخصّص، ومتابعة طابور وسجل الطباعة من مكان واحد
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setInquiryOpen(true)}
            data-testid="print-center-inquiry-btn"
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-bold text-white shadow-sm hover:bg-emerald-700 transition self-start sm:self-auto"
          >
            <Search className="w-4 h-4" />
            الاستعلام السريع
          </button>
        </div>

        {/* 3 Main Tabs */}
        <div
          className="flex flex-wrap gap-1.5 border-t border-slate-100 pt-3"
          role="tablist"
          aria-label="تبويبات مركز الطباعة"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'labels'}
            data-testid="print-tab-labels"
            onClick={() => switchTab('labels')}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-bold transition ${
              activeTab === 'labels'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'bg-slate-50 text-slate-700 border border-slate-200 hover:bg-slate-100'
            }`}
          >
            <Tags className="w-4 h-4" />
            ملصقات الأتواب
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'custom'}
            data-testid="print-tab-custom"
            onClick={() => switchTab('custom')}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-bold transition ${
              activeTab === 'custom'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'bg-slate-50 text-slate-700 border border-slate-200 hover:bg-slate-100'
            }`}
          >
            <Sparkles className="w-4 h-4" />
            ملصق مخصّص
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'history'}
            data-testid="print-tab-history"
            onClick={() => switchTab('history')}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-bold transition ${
              activeTab === 'history'
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'bg-slate-50 text-slate-700 border border-slate-200 hover:bg-slate-100'
            }`}
          >
            <History className="w-4 h-4" />
            السجل والطابور
          </button>
        </div>
      </div>

      {/* Tab Content — reuses existing screens without rewriting */}
      {activeTab === 'labels' && <StickerPrinting embedded />}

      {activeTab === 'custom' && <CustomStickerPrinting embedded />}

      {activeTab === 'history' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 bg-white rounded-xl border border-slate-200 p-2">
            <button
              type="button"
              data-testid="history-subtab-jobs"
              onClick={() => switchHistoryView('jobs')}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-bold transition ${
                effectiveHistoryView === 'jobs'
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <Printer className="w-4 h-4" />
              طابور ومهام الطباعة
            </button>

            {canViewPrintLog && (
              <button
                type="button"
                data-testid="history-subtab-log"
                onClick={() => switchHistoryView('log')}
                className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-bold transition ${
                  effectiveHistoryView === 'log'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <History className="w-4 h-4" />
                سجل طباعة الستيكرات
              </button>
            )}
          </div>

          {effectiveHistoryView === 'log' && canViewPrintLog ? (
            <StickerPrintLog embedded />
          ) : (
            <PrintJobs embedded />
          )}
        </div>
      )}
    </div>
  );
};
