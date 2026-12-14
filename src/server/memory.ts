import type { TriageReport } from "@/lib/types";
import type { BlobStore, JobQueue, JobRecord, JobStore, QueueMessage, UploadPayload } from "./types";

/** In-memory stand-ins used by tests and by `npm run dev:local`. Same contracts as the AWS classes. */

export class MemoryJobStore implements JobStore {
  readonly items = new Map<string, JobRecord>();
  async create(job: JobRecord) {
    if (!this.items.has(job.jobId)) this.items.set(job.jobId, structuredClone(job));
  }
  async get(jobId: string) {
    const j = this.items.get(jobId);
    return j ? structuredClone(j) : null;
  }
  async claim(jobId: string, workerId: string, now: number) {
    const j = this.items.get(jobId);
    if (!j || j.status === "done" || j.status === "failed") return null;
    j.status = "processing";
    j.attempts += 1;
    j.workerId = workerId;
    j.startedAt ??= now;
    j.updatedAt = now;
    delete j.error;
    delete j.errorKind;
    return structuredClone(j);
  }
  async patch(jobId: string, patch: Partial<JobRecord>) {
    const j = this.items.get(jobId);
    if (j) Object.assign(j, patch);
  }
}

export class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, unknown>();
  async putUpload(jobId: string, u: UploadPayload) {
    this.objects.set(`uploads/${jobId}.json`, u);
  }
  async getUpload(jobId: string) {
    return (this.objects.get(`uploads/${jobId}.json`) as UploadPayload | undefined) ?? null;
  }
  async putReport(jobId: string, r: TriageReport) {
    this.objects.set(`results/${jobId}.json`, r);
  }
  async getReport(jobId: string) {
    return (this.objects.get(`results/${jobId}.json`) as TriageReport | undefined) ?? null;
  }
  async getCached(k: string) {
    return (this.objects.get(`cache/${k}.json`) as TriageReport | undefined) ?? null;
  }
  async putCached(k: string, r: TriageReport) {
    this.objects.set(`cache/${k}.json`, r);
  }
}

/** A queue that records what happened to each message so tests can assert on it. */
export class MemoryQueue implements JobQueue {
  readonly deleted: string[] = [];
  readonly visibility = new Map<string, number>();
  private pending: QueueMessage[] = [];
  push(body: string, receiveCount = 1): QueueMessage {
    const msg = { id: `m${this.pending.length + this.deleted.length + 1}`, receipt: crypto.randomUUID(), body, receiveCount };
    this.pending.push(msg);
    return msg;
  }
  async receive(max: number) {
    return this.pending.splice(0, max);
  }
  async delete(msg: QueueMessage) {
    this.deleted.push(msg.id);
  }
  async setVisibility(msg: QueueMessage, seconds: number) {
    this.visibility.set(msg.id, seconds);
  }
}
