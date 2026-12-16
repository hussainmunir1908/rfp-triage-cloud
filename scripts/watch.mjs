// Live view of the whole pipeline on one screen, refreshed every second. For demos.
//   node scripts/watch.mjs            leave it running, then upload in the app
//   node scripts/watch.mjs --once     print one frame and exit
// Needs: AWS profile (cloudproj), kubectl pointed at the cluster, terraform outputs available.
// Read-only: it only lists and describes things, it never changes anything.
import { execFile, execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import https from "node:https";
import { promisify } from "node:util";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";

const run = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const once = process.argv.includes("--once");
process.env.AWS_PROFILE ||= "cloudproj";
const region = process.env.AWS_REGION || "eu-north-1";

const tf = JSON.parse(execFileSync("terraform", ["-chdir=" + join(root, "terraform"), "output", "-json"], { encoding: "utf8" }));
const cfg = { cluster: tf.cluster_name?.value, table: tf.jobs_table.value, bucket: tf.bucket.value, queue: tf.queue_url.value, dlq: tf.dlq_url.value };

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const s3 = new S3Client({ region });
const sqs = new SQSClient({ region });

// ------------------------------------------------------------------ colours
const paint = (code) => (s) => `\x1b[${code}m${s}\x1b[0m`;
const green = paint(32), yellow = paint("1;33"), red = paint(31), dim = paint(90), bold = paint(1), cyan = paint(36);

// ------------------------------------------------------------------ data
const short = (id) => (id ? id.slice(0, 8) : "-");
const clock = (t = Date.now()) => new Date(t).toTimeString().slice(0, 8);

// Talking to the Kubernetes API directly (one reused HTTPS connection, token cached for 10 minutes)
// is much faster than spawning kubectl, which takes about 2 s a call on this setup.
let k8s = null;
async function k8sInit() {
  const { stdout } = await run("aws", ["eks", "describe-cluster", "--name", cfg.cluster, "--region", region, "--query", "cluster.[endpoint,certificateAuthority.data]", "--output", "json"]);
  const [endpoint, ca] = JSON.parse(stdout);
  const ca_pem = Buffer.from(ca, "base64").toString();
  k8s = { host: new URL(endpoint).host, agent: new https.Agent({ keepAlive: true, ca: ca_pem }), token: null, tokenAt: 0 };
}
async function k8sToken() {
  if (!k8s.token || Date.now() - k8s.tokenAt > 10 * 60_000) {
    const { stdout } = await run("aws", ["eks", "get-token", "--cluster-name", cfg.cluster, "--region", region, "--query", "status.token", "--output", "text"]);
    k8s.token = stdout.trim();
    k8s.tokenAt = Date.now();
  }
  return k8s.token;
}
async function k8sGet(path) {
  if (!k8s) await k8sInit();
  const token = await k8sToken();
  return new Promise((resolve, reject) => {
    const req = https.get({ host: k8s.host, path, agent: k8s.agent, headers: { Authorization: `Bearer ${token}` }, timeout: 8000 }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => (res.statusCode === 200 ? resolve(JSON.parse(body)) : reject(new Error(`k8s ${res.statusCode}`))));
    });
    req.on("timeout", () => req.destroy(new Error("k8s timeout")));
    req.on("error", reject);
  });
}
async function kubectlJson(args) {
  const { stdout } = await run("kubectl", [...args, "-o", "json"], { maxBuffer: 8e6 });
  return JSON.parse(stdout);
}
const getJson = async (path, kubectlArgs) => {
  if (cfg.cluster) {
    try {
      return await k8sGet(path);
    } catch {
      /* fall back to kubectl below */
    }
  }
  return kubectlJson(kubectlArgs);
};
const isReady = (o) => (o.status.conditions || []).some((c) => c.type === "Ready" && c.status === "True");

async function podsAndNodes(withNodes) {
  const out = { api: { ready: 0, total: 0 }, workers: { ready: 0, starting: 0, stopping: 0 }, nodes: null };
  try {
    const list = await getJson("/api/v1/namespaces/rfp/pods", ["-n", "rfp", "get", "pods"]);
    for (const p of list.items) {
      const name = p.metadata.name;
      if (name.startsWith("rfp-api")) {
        out.api.total++;
        if (isReady(p)) out.api.ready++;
      } else if (name.startsWith("rfp-worker")) {
        if (p.metadata.deletionTimestamp) out.workers.stopping++;
        else if (isReady(p)) out.workers.ready++;
        else out.workers.starting++;
      }
    }
  } catch {
    out.error = "kubernetes not answering";
  }
  if (withNodes) {
    try {
      const items = (await getJson("/api/v1/nodes", ["get", "nodes"])).items;
      out.nodes = { total: items.length, ready: items.filter(isReady).length };
    } catch {
      /* keep previous */
    }
  }
  return out;
}

async function queueDepth(url) {
  try {
    const r = await sqs.send(new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"],
    }));
    return { waiting: Number(r.Attributes.ApproximateNumberOfMessages), inflight: Number(r.Attributes.ApproximateNumberOfMessagesNotVisible) };
  } catch {
    return null;
  }
}

async function latestJob() {
  try {
    let best = null;
    let key;
    do {
      const r = await ddb.send(new ScanCommand({
        TableName: cfg.table,
        ExclusiveStartKey: key,
        ProjectionExpression: "jobId, #s, stage, attempts, fileName, pageCount, createdAt, startedAt, finishedAt, cached, model, workerId, #e",
        ExpressionAttributeNames: { "#s": "status", "#e": "error" },
      }));
      for (const it of r.Items || []) if (!best || it.createdAt > best.createdAt) best = it;
      key = r.LastEvaluatedKey;
    } while (key);
    return best;
  } catch {
    return undefined;
  }
}

async function objectInfo(key) {
  try {
    const r = await s3.send(new HeadObjectCommand({ Bucket: cfg.bucket, Key: key }));
    return { exists: true, size: r.ContentLength };
  } catch {
    return { exists: false };
  }
}

const kb = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);

// ------------------------------------------------------------------ state + events
let prev = null;
const events = [];
const note = (text, tone = (s) => s) => {
  events.push(`${dim(clock())}  ${tone(text)}`);
  if (events.length > 14) events.shift();
};

function diff(cur) {
  if (!prev) return;
  if (cur.job && (!prev.job || cur.job.jobId !== prev.job.jobId)) {
    note(`New job ${short(cur.job.jobId)} for "${cur.job.fileName}": the API stored the row in DynamoDB (queued)`, cyan);
  }
  if (cur.job && prev.job && cur.job.jobId === prev.job.jobId) {
    if (cur.job.status !== prev.job.status) {
      const tone = cur.job.status === "done" ? green : cur.job.status === "failed" ? red : yellow;
      note(`DynamoDB: job status ${prev.job.status} -> ${cur.job.status}${cur.job.cached ? " (answered from cache)" : ""}`, tone);
    } else if (cur.job.stage !== prev.job.stage && cur.job.stage) {
      note(`Worker stage: ${cur.job.stage}`, yellow);
    }
    if ((cur.job.attempts || 0) > (prev.job.attempts || 0)) note(`Attempt ${cur.job.attempts} started`, yellow);
  }
  const newJob = cur.job?.jobId !== prev.job?.jobId;
  if (cur.up.exists && (newJob || !prev.up.exists)) note(`S3: uploads/${short(cur.job?.jobId)}.json stored (${kb(cur.up.size)}), S3 sends an event to SQS`, cyan);
  if (cur.res.exists && (newJob || !prev.res.exists)) note(`S3: results/${short(cur.job?.jobId)}.json written (${kb(cur.res.size)})`, green);
  if (cur.q && prev.q && (cur.q.waiting !== prev.q.waiting || cur.q.inflight !== prev.q.inflight)) {
    note(`SQS queue: ${cur.q.waiting} waiting, ${cur.q.inflight} in flight`);
  }
  if (cur.dlq && prev.dlq && cur.dlq.waiting + cur.dlq.inflight !== prev.dlq.waiting + prev.dlq.inflight) note("Dead-letter queue changed", red);
  const w = cur.pods.workers, pw = prev.pods.workers;
  if (w.ready !== pw.ready || w.starting !== pw.starting || w.stopping !== pw.stopping) {
    note(`Worker pods: ${w.ready} ready, ${w.starting} starting, ${w.stopping} stopping (KEDA)`, w.ready > pw.ready || w.starting > pw.starting ? yellow : (s) => s);
  }
  if (cur.pods.nodes && prev.pods.nodes && cur.pods.nodes.total !== prev.pods.nodes.total) {
    note(`Nodes: ${prev.pods.nodes.total} -> ${cur.pods.nodes.total} (Cluster Autoscaler)`, yellow);
  }
}

// ------------------------------------------------------------------ drawing
function stageStates(s) {
  const j = s.job;
  const st = j?.status;
  const q = s.q || { waiting: 0, inflight: 0 };
  const idle = { mark: dim("o"), tone: dim };
  const done = { mark: green("*"), tone: green };
  const active = { mark: yellow("@"), tone: yellow };
  const fail = { mark: red("x"), tone: red };
  const w = s.pods.workers;
  return [
    { name: "API", ...(j ? done : idle), sub: j ? "row created" : "" },
    { name: "S3 upload", ...(s.up.exists ? done : j ? active : idle), sub: s.up.exists ? kb(s.up.size) : "" },
    {
      name: "SQS queue",
      ...(st === "queued" && s.up.exists ? active : st && st !== "queued" ? done : idle),
      sub: st === "queued" ? `${q.waiting} waiting` : st ? "delivered" : "",
    },
    {
      name: "Worker pod",
      ...(st === "processing" ? active : st === "done" ? done : st === "failed" ? fail : idle),
      sub: st === "processing" ? (j.stage || "starting") : st === "queued" && (w.starting || w.ready) ? (w.ready ? "picking up" : "pod starting") : "",
    },
    { name: "Result in S3", ...(s.res.exists ? done : idle), sub: s.res.exists ? kb(s.res.size) : "" },
    { name: "Browser", ...(st === "done" ? done : st === "failed" ? fail : idle), sub: st === "done" ? "report shown" : st === "failed" ? "error shown" : j ? "polling" : "" },
  ];
}

const pad = (s, n) => s + " ".repeat(Math.max(0, n - s.replace(/\x1b\[[0-9;]*m/g, "").length));

function frame(s) {
  const L = [];
  L.push(`${bold(" RFP PIPELINE, LIVE")}${" ".repeat(48)}${dim(clock())}`);
  L.push("");
  const st = stageStates(s);
  L.push("  " + st.map((x) => `${x.mark} ${x.tone(pad(x.name, 14))}`).join(dim("-> ")));
  L.push("    " + st.map((x) => dim(pad(x.sub || "", 18))).join(""));
  L.push("");
  const w = s.pods.workers;
  const nodes = s.pods.nodes ? `${s.pods.nodes.ready}/${s.pods.nodes.total} ready` : "-";
  L.push(` ${bold("Cluster")}   API pods ${green(`${s.pods.api.ready}/${s.pods.api.total}`)}    Worker pods ${w.ready ? green(w.ready) : dim(w.ready)} ready` +
    `${w.starting ? yellow(`, ${w.starting} starting`) : ""}${w.stopping ? dim(`, ${w.stopping} stopping`) : ""}    Nodes ${nodes}`);
  const q = s.q, d = s.dlq;
  L.push(` ${bold("Queue")}     ${q ? `${q.waiting} waiting, ${q.inflight} in flight` : "-"}    Dead-letter: ${d ? `${d.waiting + d.inflight} parked` : "-"}`);
  if (s.job) {
    const j = s.job;
    const end = j.finishedAt || Date.now();
    const secs = Math.max(0, Math.round((end - j.createdAt) / 1000));
    const tone = j.status === "done" ? green : j.status === "failed" ? red : yellow;
    L.push(` ${bold("Latest job")} ${short(j.jobId)}  "${j.fileName}"  ${tone(j.status)}${j.stage && j.status === "processing" ? ` (${j.stage})` : ""}` +
      `  attempts ${j.attempts ?? 0}  ${secs}s${j.cached ? "  cached" : ""}${j.model ? `  ${dim(j.model)}` : ""}`);
    if (j.startedAt) {
      const waited = Math.max(0, Math.round((j.startedAt - j.createdAt) / 1000));
      const worked = Math.max(0, Math.round(((j.finishedAt || Date.now()) - j.startedAt) / 1000));
      L.push(` ${bold("Timeline")}   waited in queue ${waited}s, then processing ${worked}s${j.finishedAt ? "" : " so far"}`);
    }
    if (j.error) L.push(` ${red("Error")}      ${String(j.error).slice(0, 90)}`);
  } else {
    L.push(` ${bold("Latest job")} none yet`);
  }
  L.push("");
  L.push(` ${bold("What just happened")}`);
  if (!events.length) L.push(dim("   (waiting for activity: upload a document in the app)"));
  for (const e of events) L.push("   " + e);
  if (s.pods.error) L.push("", red(" Kubernetes is not answering: check AWS_PROFILE and your kubeconfig"));
  return L;
}

// ------------------------------------------------------------------ loop
// Each source is polled on its own loop, so the slow one (kubectl) never delays the fast ones
// (SQS, DynamoDB, S3). The screen is redrawn from the latest known values twice a second.
const state = {
  pods: { api: { ready: 0, total: 0 }, workers: { ready: 0, starting: 0, stopping: 0 }, nodes: null },
  q: null,
  dlq: null,
  job: null,
  up: { exists: false },
  res: { exists: false },
};
const seen = new Set();
let snap = null;
let primed = false;

function changed(source) {
  seen.add(source);
  const cur = { pods: state.pods, q: state.q, dlq: state.dlq, job: state.job, up: state.up, res: state.res };
  if (seen.size >= 3) {
    // The first complete picture is the baseline; only later changes become events.
    if (primed) {
      prev = snap;
      diff(cur);
    }
    primed = true;
  }
  snap = cur;
}

const loop = (source, fn, everyMs) => (async () => {
  let n = 0;
  for (;;) {
    const t0 = Date.now();
    try {
      await fn(n++);
      changed(source);
    } catch {
      /* keep the last known value and try again */
    }
    if (once) return;
    await new Promise((r) => setTimeout(r, Math.max(50, everyMs - (Date.now() - t0))));
  }
})();

async function podsStep(n) {
  const p = await podsAndNodes(n % 4 === 0);
  if (!p.nodes) p.nodes = state.pods.nodes;
  state.pods = p;
}
// SQS counters are approximate and flicker by one for a moment, so a reading is only accepted
// once the same value has been seen twice in a row.
const lastRead = {};
const settled = (name, v) => {
  if (!v) return null;
  const sig = `${v.waiting}/${v.inflight}`;
  const ok = lastRead[name] === sig;
  lastRead[name] = sig;
  return ok || !state[name === "jobs" ? "q" : "dlq"] ? v : null;
};
async function queuesStep() {
  const [q, dlq] = await Promise.all([queueDepth(cfg.queue), queueDepth(cfg.dlq)]);
  const sq = settled("jobs", q);
  const sd = settled("dlq", dlq);
  if (sq) state.q = sq;
  if (sd) state.dlq = sd;
}
async function jobStep() {
  const j = await latestJob();
  if (j === undefined) return;
  const [up, res] = j ? await Promise.all([objectInfo(`uploads/${j.jobId}.json`), objectInfo(`results/${j.jobId}.json`)]) : [{ exists: false }, { exists: false }];
  state.job = j;
  state.up = up;
  state.res = res;
}

const draw = () => {
  const lines = frame(state);
  process.stdout.write(once ? lines.join("\n") + "\n" : "\x1b[H" + lines.map((l) => l + "\x1b[K").join("\n") + "\n\x1b[J");
};

if (once) {
  await Promise.all([loop("pods", podsStep, 0), loop("queues", queuesStep, 0), loop("job", jobStep, 0)]);
  draw();
} else {
  process.stdout.write("\x1b[?25l\x1b[2J");
  const bye = () => {
    process.stdout.write("\x1b[?25h\n");
    process.exit(0);
  };
  process.on("SIGINT", bye);
  loop("pods", podsStep, 800);
  loop("queues", queuesStep, 700);
  loop("job", jobStep, 700);
  setInterval(draw, 500);
}
