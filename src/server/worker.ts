import { InputError, analyzeRfp, documentKey } from "@/lib/analyze";
import { QuotaError } from "@/lib/gemini";
import type { TriageReport } from "@/lib/types";
import {
  UPLOAD_PREFIX,
  newJob,
  type BlobStore,
  type JobQueue,
  type JobStore,
  type QueueMessage,
} from "./types";

export interface WorkerDeps {
  jobs: JobStore;
  blobs: BlobStore;
  queue: JobQueue;
  workerId: string;
  /** SQS maxReceiveCount of the redrive policy. On the last attempt a failure parks the job as failed. */
  maxReceive: number;
  /** How long an in-flight message stays hidden, and how often the heartbeat renews it. */
  visibilitySeconds: number;
  heartbeatMs: number;
  analyze?: typeof analyzeRfp;
  now?: () => number;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export type Outcome = "done" | "cached" | "failed" | "retry" | "skipped";

/** The job id behind an S3 "object created" notification, or null if it is not one of ours. */
export function jobIdFromBody(body: string): string | "test" | null {
  let parsed: { Event?: string; Records?: { s3?: { object?: { key?: string } } }[] };
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed.Event === "s3:TestEvent") return "test";
  const rawKey = parsed.Records?.[0]?.s3?.object?.key;
  if (!rawKey) return null;
  const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
  const m = new RegExp(`^${UPLOAD_PREFIX}([A-Za-z0-9_-]+)\\.json$`).exec(key);
  return m ? m[1] : null;
}

const RETRY_DELAY_S = { quota: 180, internal: 20 } as const;

export async function handleMessage(deps: WorkerDeps, msg: QueueMessage): Promise<Outcome> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const analyze = deps.analyze ?? analyzeRfp;

  const jobId = jobIdFromBody(msg.body);
  if (jobId === "test" || jobId === null) {
    // Test notification or something that is not an upload: nothing to do, do not keep it around.
    await deps.queue.delete(msg);
    return "skipped";
  }

  const upload = await deps.blobs.getUpload(jobId);
  if (!upload) {
    log("upload_missing", { jobId });
    await deps.queue.delete(msg);
    return "skipped";
  }

  // A file dropped straight into the bucket (aws s3 cp) has no job row yet: create it.
  await deps.jobs.create(newJob(jobId, upload.fileName, upload.pages.length, now()));

  const claimed = await deps.jobs.claim(jobId, deps.workerId, now());
  if (!claimed) {
    // Already finished by an earlier delivery: acknowledge and move on.
    await deps.queue.delete(msg);
    return "skipped";
  }
  log("job_claimed", { jobId, attempt: claimed.attempts, receiveCount: msg.receiveCount, worker: deps.workerId });

  // Keep the message invisible while we work; if this process dies, SQS redelivers it.
  const heartbeat = setInterval(() => {
    deps.queue.setVisibility(msg, deps.visibilitySeconds).catch((e) => log("heartbeat_failed", { jobId, error: String(e) }));
  }, deps.heartbeatMs);
  heartbeat.unref?.();

  try {
    const key = documentKey(upload.pages);
    const messages: Record<string, string> = {};
    const hit = await deps.blobs.getCached(key);

    let report: TriageReport;
    let cached = false;
    if (hit) {
      cached = true;
      report = { ...hit, file_name: upload.fileName, cached: true };
    } else {
      report = await analyze({
        pages: upload.pages,
        fileName: upload.fileName,
        onProgress: (stage, message) => {
          messages[stage] = message;
          void deps.jobs.patch(jobId, { stage, messages: { ...messages }, updatedAt: now() }).catch(() => {});
        },
      });
      await deps.blobs.putCached(key, report);
    }

    await deps.blobs.putReport(jobId, report);
    await deps.jobs.patch(jobId, {
      status: "done",
      stage: "done",
      cached,
      model: report.model,
      finishedAt: now(),
      updatedAt: now(),
    });
    await deps.queue.delete(msg);
    log("job_done", { jobId, cached, ms: now() - claimed.createdAt });
    return cached ? "cached" : "done";
  } catch (err) {
    const message = err instanceof Error ? err.message : "Analysis failed.";

    if (err instanceof InputError) {
      // The document itself is the problem; retrying cannot help.
      await deps.jobs.patch(jobId, {
        status: "failed",
        errorKind: "input",
        error: message,
        finishedAt: now(),
        updatedAt: now(),
      });
      await deps.queue.delete(msg);
      log("job_failed", { jobId, kind: "input", message });
      return "failed";
    }

    const kind = err instanceof QuotaError ? "quota" : "internal";
    const lastAttempt = msg.receiveCount >= deps.maxReceive;
    await deps.jobs.patch(jobId, {
      status: lastAttempt ? "failed" : "queued",
      errorKind: kind,
      error: message,
      ...(lastAttempt ? { finishedAt: now() } : {}),
      updatedAt: now(),
    });
    log("job_error", { jobId, kind, message, receiveCount: msg.receiveCount, lastAttempt });
    if (!lastAttempt) {
      // Leave the message in the queue; it comes back after a back-off.
      await deps.queue.setVisibility(msg, RETRY_DELAY_S[kind]).catch(() => {});
      return "retry";
    }
    // Last attempt: leave it so SQS moves it to the dead-letter queue.
    return "failed";
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * Jobs whose message landed in the dead-letter queue (for example the worker was killed on every
 * attempt) never got a final status. Mark them failed so the UI stops waiting, and hide the message
 * for a long time so it stays in the DLQ for inspection.
 */
// SQS counts the 12 h in-flight limit from the moment of receive, so 43200 exactly is rejected.
const DLQ_HIDE_S = 43000;

export async function reconcileDlq(
  deps: Pick<WorkerDeps, "jobs" | "log" | "now"> & { dlq: JobQueue },
): Promise<number> {
  const now = deps.now ?? Date.now;
  let handled = 0;
  for (;;) {
    const batch = await deps.dlq.receive(10, 0);
    if (batch.length === 0) return handled;
    for (const msg of batch) {
      const jobId = jobIdFromBody(msg.body);
      if (jobId && jobId !== "test") {
        const job = await deps.jobs.get(jobId);
        if (job && job.status !== "done" && job.status !== "failed") {
          await deps.jobs.patch(jobId, {
            status: "failed",
            errorKind: "internal",
            error: "The analysis kept failing and was moved to the dead-letter queue.",
            finishedAt: now(),
            updatedAt: now(),
          });
          deps.log?.("job_dead_lettered", { jobId });
          handled++;
        }
      }
      await deps.dlq.setVisibility(msg, DLQ_HIDE_S);
    }
  }
}
