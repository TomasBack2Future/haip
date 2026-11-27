const commonWords = new Set(
  'a al an and are at can could cual cuando de del do does donde el en es esta for from has hay hotel how i in is it la las le los me mi my of on or para por puedo que se son su the tienen to today tu un una what when where which with you your hoy open opens closed close closes closing hours hora horas abierto abierta abrir abren abre cerrado cerrada cerrar cierran cierra please'.split(' '),
);

export function faqTerms(input: string): string[] {
  const normalized = input.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  return [...new Set((normalized.match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((word) => word.length > 1 && !commonWords.has(word)))];
}

export function faqSearchText(question: string, keywords: string): string {
  return ` ${faqTerms(`${question} ${keywords}`).join(' ')} `;
}

export function faqMatchScore(searchText: string, terms: string[]): number {
  const indexed = new Set(searchText.trim().split(' '));
  return terms.reduce((score, term) => score + Number(indexed.has(term)), 0);
}
