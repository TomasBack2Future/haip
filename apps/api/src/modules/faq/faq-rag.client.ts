import { readFileSync } from 'node:fs';

// A RAG Service FAQ item: it renders and stores the chunk as "Question: …\nAnswer: …",
// the same form the retrieval agent's FAQ template reads back.
export interface FaqChunk {
  external_chunk_id: string;
  question: string;
  answer: string;
  metadata: { haip_faq_id: string; haip_faq_version: number; category: string; keywords?: string };
}

export interface FaqRagJob {
  id: string;
  status: string;
  kind: string;
  payload: { revision_id?: string };
  document_id: string;
  snapshot_id: string;
  idempotency_key: string;
}

export interface FaqRagSnapshot {
  parent_snapshot_id: string | null;
  status: string;
  document_revisions: Record<string, string>;
  source_job_ids: string[];
}

const documentIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,87}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

class RagHttpError extends Error {
  constructor(readonly status: number) {
    super(`RAG returned HTTP ${status}`);
  }
}

export class FaqRagClient {
  readonly documentId: string;
  readonly jobPrefix: string;
  private readonly kbPath: string;

  constructor(
    readonly propertyId: string,
    private readonly base: URL,
    private readonly projectId: string,
    readonly kbId: string,
    private readonly apiKey: string,
    documentId = `haip-faq-${propertyId}`,
    readonly peerDocumentId?: string,
  ) {
    if (!documentIdPattern.test(documentId) || (peerDocumentId !== undefined &&
      (!documentIdPattern.test(peerDocumentId) || peerDocumentId === documentId))) {
      throw new Error('Invalid FAQ RAG document binding');
    }
    this.documentId = documentId;
    this.jobPrefix = `${this.documentId}:`;
    this.kbPath = `/v1/projects/${encodeURIComponent(projectId)}/knowledge-bases/${encodeURIComponent(kbId)}`;
  }

  static fromEnv(): FaqRagClient | undefined {
    const { FAQ_RAG_PROPERTY_ID: property, FAQ_RAG_BASE_URL: url, FAQ_RAG_PROJECT_ID: project,
      FAQ_RAG_KB_ID: kb, FAQ_RAG_API_KEY_FILE: keyFile } = process.env;
    if (!property && !url && !project && !kb && !keyFile) return;
    if (!property || !url || !project || !kb || !keyFile) {
      throw new Error('FAQ RAG configuration is incomplete');
    }
    const base = new URL(url);
    const key = readFileSync(keyFile, 'utf8').trim();
    if (!uuid.test(property) || !['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash || !key || /[\r\n]/.test(key)) {
      throw new Error('Invalid FAQ RAG connection configuration');
    }
    return new FaqRagClient(property, base, project, kb, key,
      process.env['FAQ_RAG_DOCUMENT_ID'] || undefined, process.env['FAQ_RAG_PEER_DOCUMENT_ID'] || undefined);
  }

  ownsJob(job: FaqRagJob) {
    return (job.document_id === this.documentId || job.document_id === this.peerDocumentId) &&
      job.idempotency_key?.startsWith(`${job.document_id}:`);
  }

  chunkId(id: string) {
    // Keep existing IDs for the default document. Separate deployments may
    // import the same FAQ UUID, so an explicit document also namespaces chunks.
    return this.documentId === `haip-faq-${this.propertyId}` ? `haip-faq-${id}` : `${this.documentId}-${id}`;
  }

  async knowledgeBase() {
    const kb = await this.request<{ id: string; project_id: string; source_type: string;
      active_snapshot_id: string | null; open_draft_id: string | null }>(this.kbPath);
    if (kb.body.id !== this.kbId || kb.body.project_id !== this.projectId || kb.body.source_type !== 'mineru') {
      throw new Error('FAQ RAG target did not match the configured MinerU KB');
    }
    return kb.body;
  }

  async snapshot(id: string) {
    return (await this.request<FaqRagSnapshot>(`${this.kbPath}/snapshots/${encodeURIComponent(id)}`)).body;
  }

  async job(id: string) {
    return (await this.request<FaqRagJob>(`/v1/jobs/${encodeURIComponent(id)}`)).body;
  }

  async replace(chunks: FaqChunk[], idempotencyKey: string) {
    const document = `${this.kbPath}/documents/${this.documentId}`;
    let result;
    if (chunks.length) {
      result = await this.request<{ job_id: string; snapshot_id: string }>(`${document}/chunks`, 'PUT',
        { name: this.documentId === `haip-faq-${this.propertyId}` ? 'HAIP Hotel FAQ' : `HAIP Hotel FAQ (${this.documentId})`, chunks }, { 'Idempotency-Key': idempotencyKey });
    } else {
      const { headers } = await this.request<unknown>(document);
      const etag = headers.get('ETag');
      if (!etag) throw new Error('RAG FAQ document returned no ETag');
      result = await this.request<{ job_id: string; snapshot_id: string }>(document, 'DELETE',
        undefined, { 'Idempotency-Key': idempotencyKey, 'If-Match': etag });
    }
    return result.body;
  }

  async publish(snapshot: string) {
    await this.request(`${this.kbPath}/snapshots/${encodeURIComponent(snapshot)}:publish`, 'POST');
  }

  async search(query: string) {
    try {
      const { body } = await this.request<{ hits: Array<{ document_id: string; metadata: Record<string, unknown> }> }>(
        `${this.kbPath}:query`, 'POST',
        { query, document_ids: [this.documentId], mode: 'keyword', top_k: 3, rerank: false }, {}, 1200,
      );
      return body.hits.flatMap((hit) => {
        const id = hit.metadata['haip_faq_id'];
        const version = hit.metadata['haip_faq_version'];
        return hit.document_id === this.documentId && typeof id === 'string' &&
          uuid.test(id) &&
          typeof version === 'number' && Number.isSafeInteger(version) ? [{ id, version }] : [];
      });
    } catch {
      // The database can answer during indexing lag or a RAG outage.
      return [];
    }
  }

  private async request<T>(path: string, method = 'GET', body?: unknown,
    headers: Record<string, string> = {}, timeout = 8000) {
    const response = await fetch(new URL(path, this.base), {
      method, headers: { ...headers, 'X-API-Key': this.apiKey, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout),
      redirect: 'error',
    });
    if (!response.ok) throw new RagHttpError(response.status);
    return { body: await response.json() as T, headers: response.headers };
  }
}
