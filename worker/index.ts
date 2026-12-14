import { createServer } from "node:http";
import { hostname } from "node:os";
import { DynamoJobStore, S3BlobStore, SqsJobQueue, requireEnv } from "@/server/aws";
import { handleMessage, reconcileDlq, type WorkerDeps } from "@/server/worker";

/**
 * Queue worker. Each loop takes one message at a time, so the number of jobs in flight equals
 * (pods x WORKER_CONCURRENCY) and scaling pods really scales throughput.
 */

const workerId = `${process.env.HOSTNAME || hostname()}-${process.pid}`;
const concurrency = Number(process.env.WORKER_CONCURRENCY || 1);
const visibilitySeconds = Number(process.env.VISIBILITY_SECONDS || 120);

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), event, worker: workerId, ...fields }));

const deps: WorkerDeps = {
  jobs: new DynamoJobStore(requireEnv("JOBS_TABLE")),
  blobs: new S3BlobStore(requireEnv("UPLOAD_BUCKET")),
  queue: new SqsJobQueue(requireEnv("QUEUE_URL")),
  workerId,
  maxReceive: Number(process.env.MAX_RECEIVE || 3),
  visibilitySeconds,
  heartbeatMs: (visibilitySeconds * 1000) / 2,
  log,
};

let stopping = false;
let inFlight = 0;
let lastPoll = Date.now();

async function loop(n: number) {
  while (!stopping) {
    try {
      lastPoll = Date.now();
      const [msg] = await deps.queue.receive(1, 20);
      if (!msg) continue;
      inFlight++;
      try {
        const outcome = await handleMessage(deps, msg);
        log("message_handled", { loop: n, outcome, receiveCount: msg.receiveCount });
      } finally {
        inFlight--;
      }
    } catch (err) {
      log("loop_error", { error: String(err) });
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

// Liveness: the process is alive and its poll loop has not wedged.
createServer((req, res) => {
  const healthy = Date.now() - lastPoll < (visibilitySeconds + 60) * 1000 * 3;
  res.statusCode = req.url === "/healthz" && !healthy ? 500 : 200;
  res.end(JSON.stringify({ ok: healthy, inFlight, workerId }));
}).listen(Number(process.env.PORT || 8080));

if (process.env.DLQ_URL) {
  const dlq = new SqsJobQueue(process.env.DLQ_URL);
  setInterval(() => {
    reconcileDlq({ jobs: deps.jobs, dlq, log }).catch((e) => log("dlq_reconcile_error", { error: String(e) }));
  }, 60_000).unref();
}

// SIGTERM comes from Kubernetes on scale-down or a rollout: finish the current job, then exit.
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log("shutdown", { signal, inFlight });
  const deadline = Date.now() + 300_000;
  while (inFlight > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

log("worker_started", { concurrency, model_mode: process.env.LLM_MODE || "gemini" });
void Promise.all(Array.from({ length: concurrency }, (_, i) => loop(i)));
