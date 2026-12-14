import type { TriageReport } from "@/lib/types";

export type JobStatus = "queued" | "processing" | "done" | "failed";
export type ErrorKind = "input" | "quota" | "internal";

/** One analysis job. Lives in DynamoDB; timestamps are epoch milliseconds. */
export interface JobRecord {
  jobId: string;
  status: JobStatus;
  fileName: string;
  pageCount: number;
  /** Last pipeline stage reported by the worker: extract | verify | judge. */
  stage?: string;
  /** Progress text per stage, shown by the UI. */
  messages: Record<string, string>;
  error?: string;
  errorKind?: ErrorKind;
  /** How many times a worker has picked this job up (SQS redeliveries included). */
  attempts: number;
  workerId?: string;
  cached?: boolean;
  model?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
  /** DynamoDB TTL, epoch seconds. */
  expiresAt: number;
}

/** What the browser (or an `aws s3 cp`) puts under uploads/<jobId>.json. */
export interface UploadPayload {
  fileName: string;
  pages: string[];
}

export interface JobStore {
  create(job: JobRecord): Promise<void>;
  get(jobId: string): Promise<JobRecord | null>;
  /**
   * Mark the job as being worked on and count the attempt. Returns null when the job already
   * finished (done or failed), which makes redelivered queue messages harmless.
   */
  claim(jobId: string, workerId: string, now: number): Promise<JobRecord | null>;
  patch(jobId: string, patch: Partial<JobRecord>): Promise<void>;
}

export interface BlobStore {
  putUpload(jobId: string, upload: UploadPayload): Promise<void>;
  getUpload(jobId: string): Promise<UploadPayload | null>;
  putReport(jobId: string, report: TriageReport): Promise<void>;
  getReport(jobId: string): Promise<TriageReport | null>;
  getCached(docKey: string): Promise<TriageReport | null>;
  putCached(docKey: string, report: TriageReport): Promise<void>;
}

export interface QueueMessage {
  id: string;
  receipt: string;
  body: string;
  /** SQS ApproximateReceiveCount: 1 on first delivery. */
  receiveCount: number;
}

export interface JobQueue {
  receive(max: number, waitSeconds: number): Promise<QueueMessage[]>;
  delete(msg: QueueMessage): Promise<void>;
  /** Set the message's remaining invisible time (seconds from now). */
  setVisibility(msg: QueueMessage, seconds: number): Promise<void>;
}

export const JOB_TTL_SECONDS = 7 * 24 * 3600;
export const UPLOAD_PREFIX = "uploads/";

export function newJob(jobId: string, fileName: string, pageCount: number, now = Date.now()): JobRecord {
  return {
    jobId,
    status: "queued",
    fileName,
    pageCount,
    messages: {},
    attempts: 0,
    createdAt: now,
    updatedAt: now,
    expiresAt: Math.floor(now / 1000) + JOB_TTL_SECONDS,
  };
}
