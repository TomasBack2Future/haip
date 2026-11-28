import { afterEach, describe, expect, it, vi } from 'vitest';
import { FaqRagClient } from './faq-rag.client';
import { faqChunks, type FaqRagService } from './faq-rag.service';
import { FaqService } from './faq.service';

const propertyId = 'a0000001-0000-4000-a000-000000000001';
const faqId = '10000001-0000-4000-a000-000000000001';
const current = {
  id: faqId, category: 'Facilities', question: 'Is the pool open?', answer: 'The pool is closed.',
  keywords: 'pool, piscina', version: 2, updatedAt: new Date('2026-11-28T01:00:00Z'),
  searchText: ' is the pool open piscina ',
};

describe('FAQ RAG integration', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends a stable chunk ID and revision with the guest-facing FAQ', () => {
    expect(faqChunks([current])).toEqual([{
      external_chunk_id: `haip-faq-${faqId}`,
      content: 'Category: Facilities\nQuestion: Is the pool open?\nAnswer: The pool is closed.\nKeywords: pool, piscina',
      metadata: { haip_faq_id: faqId, haip_faq_version: 2 },
    }]);
  });

  it('queries only the hotel document and rejects hits from other documents', async () => {
    const client = new FaqRagClient(propertyId, new URL('https://rag.example.test'), 'project', 'kb', 'test');
    const metadata = { haip_faq_id: faqId, haip_faq_version: 2 };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ hits: [
      { document_id: 'other-hotel', metadata },
      { document_id: client.documentId, metadata },
    ] })));
    vi.stubGlobal('fetch', fetch);
    expect(await client.search('Is the pool open?')).toEqual([{ id: faqId, version: 2 }]);
    expect(String(fetch.mock.calls[0][0])).toBe('https://rag.example.test/v1/projects/project/knowledge-bases/kb:query');
    expect(JSON.parse(fetch.mock.calls[0][1].body).document_ids).toEqual([client.documentId]);
  });

  it.each([1, 2])('reads the current HAIP answer when the RAG hit has version %s', async (version) => {
    const where = vi.fn().mockResolvedValue([current]);
    const db = { select: () => ({ from: () => ({ where }) }) };
    const rag = { search: vi.fn().mockResolvedValue([{ id: faqId, version }]) } as unknown as FaqRagService;
    const result = await new FaqService(db, rag).search(propertyId, 'pool');
    expect(result.evidence).toEqual([{ id: faqId, text: current.answer }]);
    expect(where).toHaveBeenCalledTimes(version === 2 ? 1 : 2);
  });
});
