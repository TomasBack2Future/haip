import { useId, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../lib/api';
import { useProperty } from '../context/PropertyContext';
import { useAuth } from '../context/AuthContext';
import Modal from '../components/ui/Modal';

type FaqFields = { category: string; question: string; answer: string; keywords: string };
type FaqEntry = FaqFields & { id: string; version: number };
type FaqEditor = FaqFields & { id?: string; version?: number };
const empty: FaqFields = { category: '', question: '', answer: '', keywords: '' };
const inputClass = 'mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal';
const primaryButton = 'rounded-lg bg-telivity-teal px-4 py-2 text-sm font-semibold text-white disabled:opacity-50';
const secondaryButton = 'rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium disabled:opacity-50';

export default function Faq() {
  const { t } = useTranslation();
  const { propertyId, isPortfolioMode } = useProperty();
  const { hasPermission } = useAuth();
  if (!propertyId || isPortfolioMode) return <p>{t('common.selectProperty')}</p>;
  if (!hasPermission('ops.read')) return null;
  return <PropertyFaq key={propertyId} propertyId={propertyId} canEdit={hasPermission('ops.manage')} />;
}

function PropertyFaq({ propertyId, canEdit }: { propertyId: string; canEdit: boolean }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const queryKey = ['faq', propertyId];
  const editorId = useId();
  const [draft, setDraft] = useState<FaqEditor | null>(null);
  const [pendingDelete, setPendingDelete] = useState<FaqEntry | null>(null);
  const rows = useQuery({
    queryKey,
    queryFn: async () => (await api.get<FaqEntry[]>('/v1/faq', { params: { propertyId } })).data,
  });
  const save = useMutation({
    mutationFn: (form: FaqEditor) => {
      const { id, version, category, question, answer, keywords } = form;
      const valid = { category: category.trim(), question: question.trim(), answer: answer.trim(), keywords: keywords.trim() };
      return id
        ? api.patch(`/v1/faq/${id}`, { ...valid, version }, { params: { propertyId } })
        : api.post('/v1/faq', { ...valid, propertyId }, { params: { propertyId } });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey });
      setDraft(null);
    },
    onError: () => { void queryClient.invalidateQueries({ queryKey }); },
  });
  const remove = useMutation({
    mutationFn: (row: FaqEntry) => api.delete(`/v1/faq/${row.id}`, {
      params: { propertyId, version: row.version },
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey });
      setPendingDelete(null);
    },
    onError: () => { void queryClient.invalidateQueries({ queryKey }); },
  });

  function openEditor(entry?: FaqEntry) {
    save.reset();
    setDraft(entry ? { ...entry } : { ...empty });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draft && !save.isPending) save.mutate(draft);
  }

  return (
    <section className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-telivity-navy">{t('faq.title')}</h1>
        {canEdit && <button className={primaryButton} onClick={() => openEditor()}>{t('faq.add')}</button>}
      </header>
      {rows.isPending && <p>{t('common.loading')}</p>}
      {rows.isError && <p role="alert">{t('faq.loadFailed')} <button className="underline" onClick={() => void rows.refetch()}>{t('faq.retry')}</button></p>}
      {rows.data?.length === 0 && <p className="rounded-xl border border-gray-200 bg-white p-5 text-sm text-telivity-slate">{t('faq.empty')}</p>}
      {rows.data?.map((entry) => (
        <article key={entry.id} className="rounded-xl border border-gray-200 bg-white p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-telivity-slate">{entry.category}</p>
              <h2 className="font-semibold text-telivity-navy">{entry.question}</h2>
            </div>
            {canEdit && <div className="flex gap-3 text-sm">
              <button className="underline" aria-label={`${t('common.edit')} ${entry.question}`} onClick={() => openEditor(entry)}>{t('common.edit')}</button>
              <button className="text-red-700 underline" aria-label={`${t('common.delete')} ${entry.question}`} onClick={() => { remove.reset(); setPendingDelete(entry); }}>{t('common.delete')}</button>
            </div>}
          </div>
          <p className="mt-2 whitespace-pre-wrap break-words text-sm text-telivity-slate">{entry.answer}</p>
        </article>
      ))}
      <Modal open={!!draft} title={t(draft?.id ? 'faq.edit' : 'faq.add')} onClose={() => setDraft(null)} wide closeDisabled={save.isPending}>
        {draft && <form className="space-y-4" onSubmit={submit}>
          <label className="block text-sm font-medium" htmlFor={`${editorId}-category`}>{t('faq.category')}
            <input id={`${editorId}-category`} maxLength={80} required className={inputClass} value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })} />
          </label>
          <label className="block text-sm font-medium" htmlFor={`${editorId}-question`}>{t('faq.question')}
            <input id={`${editorId}-question`} maxLength={240} required className={inputClass} value={draft.question} onChange={(e) => setDraft({ ...draft, question: e.target.value })} />
          </label>
          <label className="block text-sm font-medium" htmlFor={`${editorId}-answer`}>{t('faq.answer')}
            <textarea id={`${editorId}-answer`} rows={6} maxLength={2500} required className={inputClass} value={draft.answer} onChange={(e) => setDraft({ ...draft, answer: e.target.value })} />
          </label>
          <label className="block text-sm font-medium" htmlFor={`${editorId}-keywords`}>{t('faq.keywords')}
            <input id={`${editorId}-keywords`} maxLength={600} className={inputClass} value={draft.keywords} onChange={(e) => setDraft({ ...draft, keywords: e.target.value })} />
          </label>
          <div className="flex justify-end gap-3">
            <button type="button" className={secondaryButton} disabled={save.isPending} onClick={() => setDraft(null)}>{t('common.cancel')}</button>
            <button type="submit" className={primaryButton} disabled={save.isPending}>{t('common.save')}</button>
          </div>
        </form>}
      </Modal>
      <Modal open={!!pendingDelete} title={t('faq.deleteTitle')} onClose={() => setPendingDelete(null)} closeDisabled={remove.isPending}>
        {pendingDelete && <>
          <p className="mb-5 break-words">{pendingDelete.question}</p>
          <div className="flex justify-end gap-3">
            <button type="button" className={secondaryButton} disabled={remove.isPending} onClick={() => setPendingDelete(null)}>{t('common.cancel')}</button>
            <button type="button" className="rounded-lg bg-red-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50" disabled={remove.isPending} onClick={() => remove.mutate(pendingDelete)}>{t('common.delete')}</button>
          </div>
        </>}
      </Modal>
    </section>
  );
}
