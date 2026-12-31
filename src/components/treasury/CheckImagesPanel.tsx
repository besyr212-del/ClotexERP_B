import { useTranslation } from 'react-i18next';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ImagePlus, Loader2, Pencil, Trash2, Undo2 } from 'lucide-react';
import {
  addCheckImageApi,
  canDeleteCheckImage,
  canMatrix,
  deleteCheckImageApi,
  getCheckImageContent,
  listCheckImages,
  resetCheckImageApi,
  saveCheckImageEditApi,
  type CheckImageMeta,
  type CheckImageSide,
} from '../../lib/api/checkImagesApi';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { fileToDownscaledDataUrl } from '../../lib/image/imageFile';
import { parseEditParams } from '../../lib/image/imageEditMath';
import { ImageEditorModal, type ImageEditorResult } from '../common/ImageEditorModal';
import { useToast } from '../NonBlockingToast';
import { clearCheckImageCache } from './CheckEntryFields';

type Editing =
  | { kind: 'new'; src: string; side: CheckImageSide }
  | { kind: 'existing'; meta: CheckImageMeta; originalSrc: string };

/** صور شيك واحد (وجه/ظهر…): عرض، إضافة من الجهاز/الهاتف، تعديل (قص/تدوير) مع حفظ الأصل، إعادة للأصل، وحذف بصلاحية. */
export const CheckImagesPanel: React.FC<{ checkId: string; onChanged?: () => void }> = ({ checkId, onChanged }) => {
  const { t } = useTranslation('checksVault');
  const { showToast } = useToast();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [metas, setMetas] = useState<CheckImageMeta[]>([]);
  const [data, setData] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [newSide, setNewSide] = useState<CheckImageSide>('FRONT');
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void fetchMe().then(setUser).catch(() => setUser(null));
  }, []);

  const canView = canMatrix(user, 'treasury.check_images', 'view');
  const canAdd = canMatrix(user, 'treasury.check_images', 'create');
  const canEdit = canMatrix(user, 'treasury.check_images', 'edit');
  const canDelete = canDeleteCheckImage(user);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const list = await listCheckImages(checkId);
      setMetas(list);
      const entries = await Promise.all(list.map(async (m) => [m.id, await getCheckImageContent(m.id, 'effective')] as const));
      setData(Object.fromEntries(entries));
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('images.loadFailed') });
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkId, showToast]);

  useEffect(() => {
    if (canView) void load();
    else setLoading(false);
  }, [load, canView]);

  const changed = () => {
    clearCheckImageCache(checkId);
    onChanged?.();
  };

  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      setEditing({ kind: 'new', src: await fileToDownscaledDataUrl(file), side: newSide });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('images.readFailed') });
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const openExisting = async (meta: CheckImageMeta) => {
    setBusy(true);
    try {
      // التحرير دائماً من الأصل كي لا تتراكم الخسارة.
      setEditing({ kind: 'existing', meta, originalSrc: await getCheckImageContent(meta.id, 'original') });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('images.openFailed') });
    } finally {
      setBusy(false);
    }
  };

  const onSaveEditor = async (r: ImageEditorResult) => {
    if (!editing) return;
    try {
      if (editing.kind === 'new') {
        const created = await addCheckImageApi(checkId, editing.side, editing.src);
        if (!r.isIdentity) await saveCheckImageEditApi(created.id, r.dataUrl, r.params);
        showToast({ type: 'success', message: t('images.added') });
      } else if (r.isIdentity) {
        if (editing.meta.hasEdit) await resetCheckImageApi(editing.meta.id);
        showToast({ type: 'success', message: t('images.restored') });
      } else {
        await saveCheckImageEditApi(editing.meta.id, r.dataUrl, r.params);
        showToast({ type: 'success', message: t('images.saved') });
      }
      setEditing(null);
      changed();
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('saveFailed') });
      throw e;
    }
  };

  const reset = async (m: CheckImageMeta) => {
    setBusy(true);
    try {
      await resetCheckImageApi(m.id);
      changed();
      await load();
      showToast({ type: 'success', message: t('images.restored') });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('images.actionFailed') });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (m: CheckImageMeta) => {
    if (!window.confirm(t('images.confirmDelete'))) return;
    setBusy(true);
    try {
      await deleteCheckImageApi(m.id);
      changed();
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('images.deleteFailed') });
    } finally {
      setBusy(false);
    }
  };

  if (!canView) return <div className="p-4 text-center text-sm text-slate-400">{t('images.noPermission')}</div>;

  return (
    <div className="space-y-3">
      {loading ? (
        <div className="flex justify-center p-6 text-slate-400"><Loader2 className="h-5 w-5 animate-spin" /></div>
      ) : metas.length === 0 ? (
        <div className="p-4 text-center text-sm text-slate-400">{t('images.none')}</div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {metas.map((m) => (
            <figure key={m.id} className="space-y-2 rounded-xl border border-slate-200 p-2">
              <img src={data[m.id]} alt={t(`side.${m.side}`)} className="max-h-56 w-full rounded-lg bg-slate-50 object-contain" />
              <figcaption className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-bold text-slate-700">
                  {t(`side.${m.side}`)} {m.hasEdit && <span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-800">{t('images.edited')}</span>}
                </span>
                <span className="flex flex-wrap gap-1.5">
                  {canEdit && (
                    <button type="button" disabled={busy} onClick={() => void openExisting(m)} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                      <Pencil className="h-3.5 w-3.5" /> {t('images.edit')}
                    </button>
                  )}
                  {canEdit && m.hasEdit && (
                    <button type="button" disabled={busy} onClick={() => void reset(m)} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                      <Undo2 className="h-3.5 w-3.5" /> {t('images.original')}
                    </button>
                  )}
                  {canDelete && (
                    <button type="button" disabled={busy} onClick={() => void remove(m)} className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2 py-1 font-bold text-rose-600 hover:bg-rose-50 disabled:opacity-50">
                      <Trash2 className="h-3.5 w-3.5" /> {t('images.delete')}
                    </button>
                  )}
                </span>
              </figcaption>
            </figure>
          ))}
        </div>
      )}

      {canAdd && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed border-slate-300 p-3">
          <select value={newSide} onChange={(e) => setNewSide(e.target.value as CheckImageSide)} aria-label={t('images.sideLabel')} className="min-h-11 rounded-lg border border-slate-200 px-2 py-1.5 text-base">
            {(['FRONT', 'BACK', 'OTHER'] as CheckImageSide[]).map((s) => (
              <option key={s} value={s}>{t(`side.${s}`)}</option>
            ))}
          </select>
          <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => void pickFile(e.target.files?.[0])} />
          <button type="button" disabled={busy || metas.length >= 6} onClick={() => fileRef.current?.click()} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[#DDD3F1] bg-[#F1EDFA] px-3 py-1.5 text-sm font-bold text-[#54349A] hover:border-[#54349A] disabled:opacity-50">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImagePlus className="h-4 w-4" />}
            {t('images.add')}
          </button>
        </div>
      )}

      {editing && (
        <ImageEditorModal
          title={editing.kind === 'new' ? t('images.addTitle', { side: t(`side.${editing.side}`) }) : t('images.editTitle', { side: t(`side.${editing.meta.side}`) })}
          originalSrc={editing.kind === 'new' ? editing.src : editing.originalSrc}
          initialParams={editing.kind === 'existing' ? parseEditParams(editing.meta.editParams) : null}
          onSave={onSaveEditor}
          onCancel={() => setEditing(null)}
        />
      )}
    </div>
  );
};
