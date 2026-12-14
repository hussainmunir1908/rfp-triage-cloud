// Load test: submit N distinct documents at once through the API and record how the system scales and drains.
//   node bench/load.mjs --label scaled --jobs 60 [--pages 30] [--drain-wait 240]
import { apiUrl, arg, clusterShape, makeDocument, pct, queueDepth, readJobs, save, sleep, submit } from "./lib.mjs";

const label = arg("label", "run");
const n = Number(arg("jobs", 30));
const pages = Number(arg("pages", 30));
const drainWait = Number(arg("drain-wait", 240)) * 1000;
const base = apiUrl();
const seed = `${label}-${Date.now().toString(36)}`;

console.log(`[${label}] ${n} jobs x ${pages} pages -> ${base}`);
const t0 = Date.now();
const samples = [];
const sample = async () => {
  const [q, c] = [await queueDepth(), clusterShape()];
  samples.push({ t: Math.round((Date.now() - t0) / 1000), ...q, workersDesired: c.desired, workersReady: c.ready, nodes: c.nodes });
};

// Submit with modest concurrency, the way a burst of users would.
const subs = [];
const queue = Array.from({ length: n }, (_, i) => i);
await Promise.all(
  Array.from({ length: 10 }, async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) subs.push(await submit(base, makeDocument(`${seed}-${i}`, pages)));
  }),
);
const submitDone = Date.now();
console.log(`submitted in ${((submitDone - t0) / 1000).toFixed(1)}s (api p50 ${pct(subs.map((s) => s.submitMs), 50)}ms, p95 ${pct(subs.map((s) => s.submitMs), 95)}ms)`);

const ids = subs.map((s) => s.jobId);
let jobs = [];
let drainedAt = null;
for (;;) {
  await sample();
  jobs = await readJobs(ids);
  const finished = jobs.filter((j) => j.status === "done" || j.status === "failed").length;
  process.stdout.write(`\r  t=${samples.at(-1).t}s finished ${finished}/${n}  waiting=${samples.at(-1).waiting} inflight=${samples.at(-1).inFlight} workers=${samples.at(-1).workersReady} nodes=${samples.at(-1).nodes}   `);
  if (finished === n && !drainedAt) drainedAt = Date.now();
  if (drainedAt && Date.now() - drainedAt > drainWait) break; // keep sampling to watch scale-down
  if (Date.now() - t0 > 60 * 60_000) break;
  await sleep(5000);
}
console.log();

const done = jobs.filter((j) => j.status === "done");
const wait = done.map((j) => (j.startedAt - j.createdAt) / 1000);
const proc = done.map((j) => (j.finishedAt - j.startedAt) / 1000);
const total = done.map((j) => (j.finishedAt - j.createdAt) / 1000);
const firstStart = Math.min(...done.map((j) => j.startedAt));
const lastFinish = Math.max(...done.map((j) => j.finishedAt));
const firstPodAt = samples.find((s) => s.workersReady > 0)?.t ?? null;
const summary = {
  label, jobs: n, pages, completed: done.length, failed: jobs.filter((j) => j.status === "failed").length,
  retried: jobs.filter((j) => j.attempts > 1).length,
  makespanSec: Math.round((lastFinish - t0) / 1000),
  throughputPerMin: +((done.length / ((lastFinish - firstStart) / 60000)) || 0).toFixed(2),
  queueWaitSec: { p50: pct(wait, 50), p95: pct(wait, 95), max: Math.max(...wait) },
  processingSec: { p50: pct(proc, 50), p95: pct(proc, 95) },
  totalLatencySec: { p50: pct(total, 50), p95: pct(total, 95), max: Math.max(...total) },
  maxWorkers: Math.max(...samples.map((s) => s.workersReady ?? 0)),
  maxNodes: Math.max(...samples.map((s) => s.nodes ?? 0)),
  secondsToFirstWorker: firstPodAt,
  secondsToScaleToZero: samples.find((s) => s.t > (drainedAt - t0) / 1000 && s.workersReady === 0)?.t ?? null,
  apiSubmitMs: { p50: pct(subs.map((s) => s.submitMs), 50), p95: pct(subs.map((s) => s.submitMs), 95) },
  workersUsed: new Set(done.map((j) => j.workerId)).size,
};
console.log(summary);
save(`load-${label}`, { summary, samples, jobs });
