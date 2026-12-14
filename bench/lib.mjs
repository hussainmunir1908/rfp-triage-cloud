// Shared helpers for the benchmark and failure-test scripts.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BatchGetItemCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";

export const here = dirname(fileURLToPath(import.meta.url));
export const region = process.env.AWS_REGION || "eu-north-1";
process.env.AWS_PROFILE ||= "cloudproj";

const tfOut = JSON.parse(
  execFileSync("terraform", ["-chdir=" + join(here, "..", "terraform"), "output", "-json"], { encoding: "utf8" }),
);
export const cfg = {
  table: tfOut.jobs_table.value,
  queueUrl: tfOut.queue_url.value,
  dlqUrl: tfOut.dlq_url.value,
};

const ddb = new DynamoDBClient({ region });
const sqs = new SQSClient({ region });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const kubectl = (args, input) =>
  execFileSync("kubectl", args, { encoding: "utf8", input, stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });

export function apiUrl() {
  const host = kubectl(["-n", "rfp", "get", "svc", "rfp-api", "-o", "jsonpath={.status.loadBalancer.ingress[0].hostname}"]).trim();
  if (!host) throw new Error("API load balancer has no hostname yet.");
  return `http://${host}`;
}

/** A unique, realistic-looking RFP: each page has obligation sentences so verification and coverage do real work. */
export function makeDocument(seed, pageCount = 30, marker = "") {
  const pages = [];
  for (let p = 1; p <= pageCount; p++) {
    const lines = [`Section ${p}. Statement of work, reference ${seed}-${p}. ${marker}`];
    for (let s = 1; s <= 14; s++) {
      lines.push(
        `The contractor must provide deliverable ${seed}-${p}-${s} to the agency within ${10 + s} business days of written request. ` +
          `Vendors shall retain supporting records for ${s + 2} years, and failure to comply will be treated as a material breach.`,
      );
    }
    pages.push(lines.join(" "));
  }
  return { fileName: `bench-${seed}.pdf`, pages };
}

export async function submit(base, doc) {
  const t = Date.now();
  const res = await fetch(`${base}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(doc),
  });
  if (!res.ok) throw new Error(`submit failed: ${res.status} ${await res.text()}`);
  const { jobId } = await res.json();
  return { jobId, submitMs: Date.now() - t, submittedAt: t };
}

/** Read job rows straight from DynamoDB (100 keys per call). */
export async function readJobs(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const keys = ids.slice(i, i + 100).map((id) => ({ jobId: { S: id } }));
    const res = await ddb.send(new BatchGetItemCommand({ RequestItems: { [cfg.table]: { Keys: keys } } }));
    for (const it of res.Responses?.[cfg.table] ?? []) {
      out.push({
        jobId: it.jobId.S,
        status: it.status.S,
        attempts: Number(it.attempts?.N ?? 0),
        cached: it.cached?.BOOL ?? false,
        errorKind: it.errorKind?.S ?? null,
        error: it.error?.S ?? null,
        workerId: it.workerId?.S ?? null,
        createdAt: Number(it.createdAt?.N ?? 0),
        startedAt: it.startedAt ? Number(it.startedAt.N) : null,
        finishedAt: it.finishedAt ? Number(it.finishedAt.N) : null,
      });
    }
  }
  return out;
}

export async function queueDepth(url = cfg.queueUrl) {
  const r = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed"],
    }),
  );
  return {
    waiting: Number(r.Attributes.ApproximateNumberOfMessages),
    inFlight: Number(r.Attributes.ApproximateNumberOfMessagesNotVisible),
  };
}

export function clusterShape() {
  try {
    const d = JSON.parse(kubectl(["-n", "rfp", "get", "deploy", "rfp-worker", "-o", "json"]));
    const nodes = JSON.parse(kubectl(["get", "nodes", "-o", "json"]));
    return {
      desired: d.spec.replicas ?? 0,
      ready: d.status.readyReplicas ?? 0,
      nodes: nodes.items.filter((n) => n.status.conditions.some((c) => c.type === "Ready" && c.status === "True")).length,
    };
  } catch {
    return { desired: null, ready: null, nodes: null };
  }
}

export const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

export function save(name, data) {
  mkdirSync(join(here, "results"), { recursive: true });
  const file = join(here, "results", `${name}.json`);
  writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(`saved ${file}`);
}

export function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}
