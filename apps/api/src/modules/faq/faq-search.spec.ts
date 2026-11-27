import { describe, expect, it } from 'vitest';
import { faqMatchScore, faqSearchText, faqTerms } from './faq-search';

describe('guest FAQ search', () => {
  it('matches a shared FAQ from English or Spanish without counting duplicate terms', () => {
    const pool = faqSearchText('Is the swimming pool open?', 'piscina alberca natación');
    expect(faqMatchScore(pool, faqTerms('Is the pool open today?'))).toBe(1);
    expect(faqMatchScore(pool, faqTerms('¿Está abierta la piscina de NATACIÓN hoy, piscina?'))).toBe(2);
  });

  it('treats common words and unrelated topics as no evidence', () => {
    expect(faqTerms('Is it open today?')).toEqual([]);
    expect(faqMatchScore(faqSearchText('When does the pool close?', 'piscina'),
      faqTerms('Can a helicopter land on the roof?'))).toBe(0);
  });
});
