import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { faqEntries, faqRagSync, properties } from '@telivityhaip/database';
import { and, asc, eq } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { DRIZZLE } from '../../database/database.module';
import { FaqRagClient, type FaqChunk } from './faq-rag.client';

interface PendingSync {
  digest: string;
  chunks: FaqChunk[];
  key: string;
  parent: string | null;
  job?: { job_id: string; snapshot_id: string };
}

interface SyncState {
  digest?: string;
  pending?: PendingSync;
}

type FaqContent = Pick<typeof faqEntries.$inferSelect, 'id' | 'category' | 'question' | 'answer' | 'keywords' | 'version'>;

export function faqChunks(entries: FaqContent[]): FaqChunk[] {
  return entries.map((entry) => ({
    external_chunk_id: `haip-faq-${entry.id}`,
    content: [
      `Category: ${entry.category}`,
      `Question: ${entry.question}`,
      `Answer: ${entry.answer}`,
      ...(entry.keywords ? [`Keywords: ${entry.keywords}`] : []),
    ].join('\n'),
    metadata: { haip_faq_id: entry.id, haip_faq_version: entry.version },
  }));
}

@Injectable()
export class FaqRagService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly client = FaqRagClient.fromEnv();
  private readonly logger = new Logger(FaqRagService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private lastError?: string;

  constructor(@Inject(DRIZZLE) private readonly db: PostgresJsDatabase) {}

  onApplicationBootstrap() {
    if (this.client) void this.poll(this.client);
  }

  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  async search(propertyId: string, query: string) {
    if (this.client?.propertyId !== propertyId) return [];
    return this.client.search(query);
  }

  private async poll(client: FaqRagClient) {
    try {
      const published = await this.reconcile(client);
      if (published) this.logger.log(`Published FAQ RAG snapshot ${published}`);
      this.lastError = undefined;
    } catch (err) {
      // Never log upstream payloads, requests, credentials or database values.
      const message = err instanceof Error && /^(RAG returned HTTP |FAQ (RAG|sync) )/.test(err.message)
        ? err.message : 'FAQ RAG synchronization could not advance';
      if (message !== this.lastError) this.logger.warn(message);
      this.lastError = message;
    } finally {
      if (!this.stopped) this.timer = setTimeout(() => void this.poll(client), 8000).unref();
    }
  }

  private async reconcile(client: FaqRagClient) {
    const { propertyId, kbId } = client;
    const scope = and(eq(faqRagSync.propertyId, propertyId), eq(faqRagSync.kbId, kbId));
    return this.db.transaction(async (tx) => {
      const [property] = await tx.select({ id: properties.id }).from(properties).where(eq(properties.id, propertyId));
      if (!property) throw new Error('FAQ RAG property does not exist');
      await tx.insert(faqRagSync).values({ propertyId, kbId }).onConflictDoNothing();
      // Serializes publish across replicas while letting staff edit FAQs independently.
      const [binding] = await tx.select().from(faqRagSync).where(scope).for('update', { skipLocked: true });
      if (!binding) return;
      const state = binding.state as SyncState;
      const save = (next: SyncState) => tx.update(faqRagSync).set({ state: next }).where(scope);
      const pending = state.pending;
      if (!pending) {
        const rows = await tx.select().from(faqEntries).where(eq(faqEntries.propertyId, propertyId))
          .orderBy(asc(faqEntries.id));
        const chunks = faqChunks(rows);
        const digest = createHash('sha256').update(JSON.stringify(chunks)).digest('hex');
        if (state.digest === digest) return;
        const kb = await client.knowledgeBase();
        if (kb.open_draft_id) throw new Error('FAQ RAG KB has an open draft outside this sync');
        if (!chunks.length && (!kb.active_snapshot_id ||
          !(await client.snapshot(kb.active_snapshot_id)).document_revisions[client.documentId])) {
          await save({ digest });
          return;
        }
        const planned = { digest, chunks, parent: kb.active_snapshot_id, key: client.jobPrefix + randomUUID() };
        await save({ ...state, pending: planned });
        return;
      }

      const kb = await client.knowledgeBase();
      if (!pending.job) {
        if (kb.active_snapshot_id !== pending.parent && !kb.open_draft_id) {
          await save({ digest: state.digest });
          return;
        }
        if (kb.open_draft_id) {
          // Recover a lost HTTP response by looking up the recorded idempotency key.
          const draft = await client.snapshot(kb.open_draft_id);
          const [onlyJob, secondJob] = draft.source_job_ids;
          const owned = onlyJob && !secondJob ? await client.job(onlyJob) : undefined;
          if (owned?.idempotency_key !== pending.key || owned.document_id !== client.documentId) {
            throw new Error('FAQ RAG KB has an open draft outside this sync');
          }
          pending.job = { job_id: owned.id, snapshot_id: owned.snapshot_id };
        } else {
          pending.job = await client.replace(pending.chunks, pending.key);
        }
        await save(state);
        return;
      }

      const { job_id: jobId, snapshot_id: snapshotId } = pending.job;
      if (kb.active_snapshot_id === snapshotId) {
        if ((await client.snapshot(snapshotId)).status !== 'published') await client.publish(snapshotId);
        await save({ digest: pending.digest });
        return snapshotId;
      }
      if (!kb.open_draft_id) {
        await save({ digest: state.digest });
        return;
      }
      if (kb.open_draft_id !== snapshotId || kb.active_snapshot_id !== pending.parent) {
        throw new Error('FAQ RAG snapshot changed outside this sync');
      }
      const job = await client.job(jobId);
      if (['failed', 'cancelled', 'partially_ready'].includes(job.status)) {
        throw new Error(`FAQ RAG build stopped with status ${job.status}`);
      }
      if (job.status !== 'ready') return;

      const snapshot = await client.snapshot(snapshotId);
      if (snapshot.status !== 'ready' || snapshot.parent_snapshot_id !== pending.parent ||
        snapshot.source_job_ids.length !== 1 || snapshot.source_job_ids[0] !== jobId) {
        throw new Error('FAQ RAG draft contains changes outside the owned build');
      }
      // Recheck foreign document revisions in case a concurrent mutation has not yet queued a job.
      const parent = pending.parent ? await client.snapshot(pending.parent) : undefined;
      const previous = parent?.document_revisions ?? {};
      const unchanged = Object.entries(snapshot.document_revisions).filter(([id]) => id !== client.documentId);
      if (unchanged.some(([id, revision]) => previous[id] !== revision) ||
        Object.keys(previous).some((id) => id !== client.documentId && !(id in snapshot.document_revisions)) ||
        Boolean(snapshot.document_revisions[client.documentId]) !== Boolean(pending.chunks.length)) {
        throw new Error('FAQ RAG draft contains unexpected document revisions');
      }
      await client.publish(snapshotId);
      await save({ digest: pending.digest });
      return snapshotId;
    });
  }
}
