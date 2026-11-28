import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { auditLogs, faqEntries } from '@telivityhaip/database';
import { and, asc, eq, inArray, like, or } from 'drizzle-orm';
import { actorFields, type AuditActor } from '../../common/audit/audit-actor';
import { DRIZZLE } from '../../database/database.module';
import type { FaqFieldsDto, UpdateFaqDto } from './faq.dto';
import { FaqRagService } from './faq-rag.service';
import { faqMatchScore, faqSearchText, faqTerms } from './faq-search';

type Entry = typeof faqEntries.$inferSelect;

function visibleFields({ searchText: _searchText, ...entry }: Entry) {
  return entry;
}

function fields(dto: FaqFieldsDto) {
  const { category, question, answer, keywords = '' } = dto;
  return { category, question, answer, keywords, searchText: faqSearchText(question, keywords) };
}

@Injectable()
export class FaqService {
  constructor(@Inject(DRIZZLE) private readonly db: any, private readonly rag: FaqRagService) {}

  async list(propertyId: string) {
    const entries: Entry[] = await this.db.select().from(faqEntries)
      .where(eq(faqEntries.propertyId, propertyId))
      .orderBy(asc(faqEntries.category), asc(faqEntries.question), asc(faqEntries.id));
    return entries.map(visibleFields);
  }

  async search(propertyId: string, query: string) {
    const terms = faqTerms(query).slice(0, 24);
    if (!terms.length) return { matches: [], evidence: [] };
    const hits = await this.rag.search(propertyId, query);
    if (hits.length) {
      const entries: Entry[] = await this.db.select().from(faqEntries).where(and(
        eq(faqEntries.propertyId, propertyId), inArray(faqEntries.id, hits.map(({ id }) => id)),
      ));
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      const ranked = hits.map(({ id, version }) => {
        const entry = byId.get(id);
        return entry?.version === version ? entry : undefined;
      });
      // Fall back for the entire lookup while any hit has a newer local version.
      if (ranked.every((entry) => entry !== undefined)) return this.result(ranked);
    }
    const entries: Entry[] = await this.db.select().from(faqEntries).where(and(
      eq(faqEntries.propertyId, propertyId),
      or(...terms.map((term) => like(faqEntries.searchText, `% ${term} %`))),
    ));
    const ranked = entries
      .map((entry) => ({ entry, score: faqMatchScore(entry.searchText, terms) }))
      .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
      .slice(0, 3)
      .map(({ entry }) => entry);
    return this.result(ranked);
  }

  private result(entries: Entry[]) {
    const matches = entries.map(({ id, category, question, answer, updatedAt }) =>
      ({ id, category, question, answer, updated_at: updatedAt }));
    return { matches, evidence: matches.map(({ id, answer }) => ({ id, text: answer })) };
  }

  async create(propertyId: string, dto: FaqFieldsDto, actor: AuditActor) {
    return this.db.transaction(async (tx: typeof this.db) => {
      const [entry] = await tx.insert(faqEntries).values({ propertyId, ...fields(dto) }).returning();
      await this.audit(tx, 'create', entry, actor);
      return visibleFields(entry);
    });
  }

  async update(propertyId: string, id: string, dto: UpdateFaqDto, actor: AuditActor) {
    return this.db.transaction(async (tx: typeof this.db) => {
      const previous = await this.find(tx, propertyId, id, dto.version);
      const [entry] = await tx.update(faqEntries).set({
        ...fields(dto), version: dto.version + 1, updatedAt: new Date(),
      }).where(this.revision(propertyId, id, dto.version)).returning();
      if (!entry) throw new ConflictException('FAQ was changed. Reload it before saving.');
      await this.audit(tx, 'update', entry, actor, previous);
      return visibleFields(entry);
    });
  }

  async remove(propertyId: string, id: string, version: number, actor: AuditActor) {
    await this.db.transaction(async (tx: typeof this.db) => {
      const previous = await this.find(tx, propertyId, id, version);
      const [entry] = await tx.delete(faqEntries).where(this.revision(propertyId, id, version)).returning();
      if (!entry) throw new ConflictException('FAQ was changed. Reload it before deleting.');
      await this.audit(tx, 'delete', entry, actor, previous);
    });
  }

  private revision(propertyId: string, id: string, version: number) {
    return and(eq(faqEntries.propertyId, propertyId), eq(faqEntries.id, id), eq(faqEntries.version, version));
  }

  private async find(tx: typeof this.db, propertyId: string, id: string, version: number): Promise<Entry> {
    const [entry] = await tx.select().from(faqEntries)
      .where(and(eq(faqEntries.propertyId, propertyId), eq(faqEntries.id, id)));
    if (!entry) throw new NotFoundException('FAQ was not found.');
    if (entry.version !== version) throw new ConflictException('FAQ was changed. Reload it before editing.');
    return entry;
  }

  private async audit(tx: typeof this.db, action: 'create' | 'update' | 'delete',
    entry: Entry, actor: AuditActor, previous?: Entry) {
    await tx.insert(auditLogs).values({
      propertyId: entry.propertyId,
      entityType: 'faq',
      entityId: entry.id,
      action,
      previousValue: previous && visibleFields(previous),
      newValue: action === 'delete' ? null : visibleFields(entry),
      ...actorFields(actor),
    });
  }
}
