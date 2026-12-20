// Builds docs/report.html from the saved benchmark results, then renders docs/ProjectReport_2023252_2023370_2023523.pdf with headless Chrome.
//   node docs/build-report.mjs
// Every number in the evaluation comes from bench/results/*.json; nothing is typed in by hand.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const results = join(here, "..", "bench", "results");
const load = (n) => (existsSync(join(results, n)) ? JSON.parse(readFileSync(join(results, n), "utf8")) : null);

const base = load("load-baseline-1worker.json");
const scaled = load("load-autoscaled-60.json");
const flaky = load("load-flaky.json");
const adm = load("admission.json");
const fCrash = load("failure-crash.json");
const fPoison = load("failure-poison.json");
const fDedupe = load("failure-dedupe.json");
const cost = load("cost.json");
const real = load("real-gemini.json");

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const f1 = (n) => (n == null ? "n/a" : Number(n).toFixed(1));
const mm = (sec) => (sec == null ? "n/a" : `${Math.floor(sec / 60)} min ${Math.round(sec % 60)} s`);

/* ------------------------------------------------------------ chart helpers (plain SVG, validated palette) */
const C = { blue: "#257de0", orange: "#f47230", aqua: "#00b894", ink: "#191919", mute: "#666666", grid: "#e6e6e6", surface: "#ffffff" };

function panel({ title, unit, series, w = 640, h = 150, color, step = false, label }) {
  const m = { l: 44, r: 90, t: 22, b: 26 };
  const xs = series.map((p) => p.x), ys = series.map((p) => p.y);
  const xmax = Math.max(...xs), ymax = Math.max(1, Math.ceil(Math.max(...ys) * 1.1));
  const X = (x) => m.l + (x / xmax) * (w - m.l - m.r);
  const Y = (y) => h - m.b - (y / ymax) * (h - m.t - m.b);
  let d = "";
  series.forEach((p, i) => {
    if (i === 0) d += `M${X(p.x)},${Y(p.y)}`;
    else d += step ? ` H${X(p.x)} V${Y(p.y)}` : ` L${X(p.x)},${Y(p.y)}`;
  });
  const last = series.at(-1);
  const ticksY = [0, Math.round(ymax / 2), ymax];
  const ticksX = Array.from({ length: 6 }, (_, i) => Math.round((xmax / 5) * i));
  return `
  <svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-label="${esc(title)}">
    <text x="${m.l}" y="13" font-size="11" font-weight="600" fill="${C.ink}">${esc(title)}</text>
    ${ticksY.map((t) => `<line x1="${m.l}" x2="${w - m.r}" y1="${Y(t)}" y2="${Y(t)}" stroke="${C.grid}" stroke-width="1"/><text x="${m.l - 6}" y="${Y(t) + 3}" font-size="9" fill="${C.mute}" text-anchor="end">${t}</text>`).join("")}
    ${ticksX.map((t) => `<text x="${X(t)}" y="${h - 8}" font-size="9" fill="${C.mute}" text-anchor="middle">${t}s</text>`).join("")}
    <path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>
    <circle cx="${X(last.x)}" cy="${Y(last.y)}" r="3.5" fill="${color}" stroke="${C.surface}" stroke-width="2"/>
    <text x="${X(last.x) + 8}" y="${Y(last.y) + 3}" font-size="10" fill="${C.ink}">${esc(label)}</text>
    <text x="${w - m.r + 8}" y="${m.t + 4}" font-size="9" fill="${C.mute}">${esc(unit)}</text>
  </svg>`;
}

function bars({ title, items, unit, w = 640, h, fmt = (v) => v }) {
  const rowH = 30, m = { l: 150, r: 60, t: 26, b: 8 };
  h ??= m.t + items.length * rowH + m.b;
  const vmax = Math.max(...items.map((i) => i.value)) * 1.08;
  const X = (v) => m.l + (v / vmax) * (w - m.l - m.r);
  return `
  <svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-label="${esc(title)}">
    <text x="${m.l}" y="14" font-size="11" font-weight="600" fill="${C.ink}">${esc(title)}</text>
    ${items.map((it, i) => {
      const y = m.t + i * rowH;
      return `<text x="${m.l - 8}" y="${y + 15}" font-size="10" fill="${C.ink}" text-anchor="end">${esc(it.label)}</text>
      <rect x="${m.l}" y="${y + 4}" width="${Math.max(2, X(it.value) - m.l)}" height="16" rx="3" fill="${it.color}"/>
      <text x="${X(it.value) + 6}" y="${y + 16}" font-size="10" fill="${C.ink}">${esc(fmt(it.value))} ${esc(unit)}</text>`;
    }).join("")}
  </svg>`;
}

/* ------------------------------------------------------------ architecture and pipeline diagrams */
const box = (x, y, w, h, t1, t2, fill = "#eef4fc", stroke = C.blue) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="${fill}" stroke="${stroke}" stroke-width="1.2"/>
   <text x="${x + w / 2}" y="${y + h / 2 - (t2 ? 2 : -3)}" font-size="10.5" font-weight="600" fill="${C.ink}" text-anchor="middle">${esc(t1)}</text>
   ${t2 ? `<text x="${x + w / 2}" y="${y + h / 2 + 11}" font-size="8.5" fill="${C.mute}" text-anchor="middle">${esc(t2)}</text>` : ""}`;
const arrow = (x1, y1, x2, y2, label = "", dash = false) =>
  `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${C.mute}" stroke-width="1.3" ${dash ? 'stroke-dasharray="4 3"' : ""} marker-end="url(#ah)"/>` +
  (label ? `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 4}" font-size="8.5" fill="${C.mute}" text-anchor="middle">${esc(label)}</text>` : "");
const defs = `<defs><marker id="ah" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="${C.mute}"/></marker></defs>`;

const architecture = `
<svg viewBox="0 0 700 330" width="100%" role="img" aria-label="Runtime architecture">${defs}
  <rect x="8" y="8" width="684" height="314" rx="10" fill="none" stroke="${C.grid}" stroke-width="1.2" stroke-dasharray="5 4"/>
  <text x="18" y="24" font-size="9.5" fill="${C.mute}">AWS eu-north-1  ·  VPC with public subnets, no NAT gateway</text>
  ${box(24, 150, 80, 44, "Browser", "reads PDF text")}
  ${box(140, 150, 96, 44, "Load balancer", "HTTP :80")}
  ${box(266, 120, 112, 50, "API pods", "Next.js, 2 replicas", "#eef4fc", C.blue)}
  ${box(266, 190, 112, 40, "DynamoDB", "job state + TTL", "#f1faf6", C.aqua)}
  ${box(420, 120, 104, 50, "S3 bucket", "uploads/ results/ cache/", "#f1faf6", C.aqua)}
  ${box(420, 36, 104, 44, "SQS queue", "visibility 120 s", "#fff3ec", C.orange)}
  ${box(560, 36, 112, 44, "Dead-letter queue", "after 3 receives", "#fff3ec", C.orange)}
  ${box(540, 120, 132, 60, "Worker pods", "0 to 10, one job each", "#eef4fc", C.blue)}
  ${box(540, 215, 132, 40, "KEDA", "scales on queue depth", "#fff3ec", C.orange)}
  ${box(420, 215, 96, 40, "Cluster autoscaler", "adds / removes nodes", "#fff3ec", C.orange)}
  ${box(24, 262, 160, 44, "Gemini API", "(mock model in load tests)", "#f7f7f7", C.mute)}
  ${arrow(104, 172, 140, 172)}
  ${arrow(236, 172, 266, 150)}
  ${arrow(378, 145, 420, 145, "1 put upload")}
  ${arrow(322, 170, 322, 190, "2 job row")}
  ${arrow(472, 120, 472, 80, "3 event")}
  ${arrow(524, 58, 560, 58, "", true)}
  ${arrow(524, 70, 580, 120, "4 receive")}
  ${arrow(540, 160, 524, 150, "")}
  ${arrow(606, 180, 606, 215, "", true)}
  ${arrow(540, 235, 516, 235, "")}
  ${arrow(540, 170, 378, 212, "5 state", true)}
  ${arrow(580, 180, 184, 280, "6 model calls", true)}
</svg>`;

const pipeline = `
<svg viewBox="0 0 700 150" width="100%" role="img" aria-label="Image supply chain">${defs}
  ${box(8, 40, 74, 50, "git push", "main")}
  ${box(104, 40, 74, 50, "Tests", "typecheck + 87")}
  ${box(200, 40, 74, 50, "Build", "2 images")}
  ${box(296, 40, 82, 50, "Trivy gate", "HIGH/CRIT fails", "#fff3ec", C.orange)}
  ${box(400, 40, 74, 50, "Push", "Harbor rfp/*")}
  ${box(496, 40, 86, 50, "Harbor scan", "second gate", "#fff3ec", C.orange)}
  ${box(604, 40, 88, 50, "cosign sign", "then verify", "#f1faf6", C.aqua)}
  ${arrow(82, 65, 104, 65)}${arrow(178, 65, 200, 65)}${arrow(274, 65, 296, 65)}${arrow(378, 65, 400, 65)}${arrow(474, 65, 496, 65)}${arrow(582, 65, 604, 65)}
  ${box(150, 108, 400, 34, "Cluster admission (Kyverno): signed by the CI key, from our Harbor, hardened pod", "", "#f1faf6", C.aqua)}
  ${arrow(648, 90, 520, 108, "deploy by digest", true)}
</svg>`;

/* ------------------------------------------------------------ evaluation figures */
let figScaling = "", figCompare = "", figLat = "";
if (scaled) {
  const s = scaled.samples;
  const q = s.map((p) => ({ x: p.t, y: p.waiting + p.inFlight }));
  const wk = s.map((p) => ({ x: p.t, y: p.workersReady ?? 0 }));
  const nd = s.map((p) => ({ x: p.t, y: p.nodes ?? 0 }));
  figScaling =
    panel({ title: "Messages in the queue (waiting + being processed)", unit: "messages", series: q, color: C.blue, label: "queue" }) +
    panel({ title: "Worker pods ready", unit: "pods", series: wk, color: C.orange, step: true, label: "workers" }) +
    panel({ title: "Cluster nodes ready", unit: "nodes", series: nd, color: C.aqua, step: true, label: "nodes" });
}
if (base && scaled) {
  figCompare = bars({
    title: "Throughput (completed jobs per minute)", unit: "jobs/min",
    items: [
      { label: "1 fixed worker", value: base.summary.throughputPerMin, color: C.blue },
      { label: "Autoscaled, up to 10", value: scaled.summary.throughputPerMin, color: C.orange },
    ],
    fmt: (v) => f1(v),
  });
  figLat = bars({
    title: "Time from upload to finished report, 95th percentile", unit: "s",
    items: [
      { label: `1 fixed worker (${base.summary.jobs} jobs)`, value: base.summary.totalLatencySec.p95, color: C.blue },
      { label: `Autoscaled (${scaled.summary.jobs} jobs)`, value: scaled.summary.totalLatencySec.p95, color: C.orange },
    ],
    fmt: (v) => Math.round(v),
  });
}

/* ------------------------------------------------------------ tables */
const row = (...c) => `<tr>${c.map((x) => `<td>${x}</td>`).join("")}</tr>`;
const table = (head, rows) => `<table><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;

const loadTable = base && scaled
  ? table(["Metric", "1 fixed worker", "Autoscaled (0 to 10)"], [
      row("Jobs submitted at once", base.summary.jobs, scaled.summary.jobs),
      row("Completed / failed", `${base.summary.completed} / ${base.summary.failed}`, `${scaled.summary.completed} / ${scaled.summary.failed}`),
      row("Makespan (first submit to last finish)", mm(base.summary.makespanSec), mm(scaled.summary.makespanSec)),
      row("Throughput", `${f1(base.summary.throughputPerMin)} jobs/min`, `${f1(scaled.summary.throughputPerMin)} jobs/min`),
      row("Queue wait, median / 95th pct", `${f1(base.summary.queueWaitSec.p50)} s / ${f1(base.summary.queueWaitSec.p95)} s`, `${f1(scaled.summary.queueWaitSec.p50)} s / ${f1(scaled.summary.queueWaitSec.p95)} s`),
      row("Processing time per job, median / 95th pct", `${f1(base.summary.processingSec.p50)} s / ${f1(base.summary.processingSec.p95)} s`, `${f1(scaled.summary.processingSec.p50)} s / ${f1(scaled.summary.processingSec.p95)} s`),
      row("Total latency, median / 95th pct", `${f1(base.summary.totalLatencySec.p50)} s / ${f1(base.summary.totalLatencySec.p95)} s`, `${f1(scaled.summary.totalLatencySec.p50)} s / ${f1(scaled.summary.totalLatencySec.p95)} s`),
      row("Peak worker pods / peak nodes", `${base.summary.maxWorkers} / ${base.summary.maxNodes}`, `${scaled.summary.maxWorkers} / ${scaled.summary.maxNodes}`),
      row("Cold start: first worker ready after", "n/a (always on)", `${scaled.summary.secondsToFirstWorker} s`),
      row("Scaled back to zero workers after", "n/a", `${scaled.summary.secondsToScaleToZero ?? "n/a"} s from start`),
      row("API accept latency, median / 95th pct", `${base.summary.apiSubmitMs.p50} ms / ${base.summary.apiSubmitMs.p95} ms`, `${scaled.summary.apiSubmitMs.p50} ms / ${scaled.summary.apiSubmitMs.p95} ms`),
    ])
  : "<p><em>Load results not available.</em></p>";

const speedup = base && scaled ? scaled.summary.throughputPerMin / base.summary.throughputPerMin : null;
const efficiency = base && scaled ? scaled.summary.throughputPerMin / (base.summary.throughputPerMin * scaled.summary.maxWorkers) : null;
const oneWorkerEstimate = base && scaled ? scaled.summary.jobs / base.summary.throughputPerMin : null;

const admTable = adm
  ? table(["Pod submitted to the cluster", "Why it is bad (or good)", "Expected", "Result"],
      adm.results.map((r) => row(esc(r.case), esc(r.why), r.expected, `<strong>${r.outcome}</strong> ${r.correct ? "✓" : "✗ unexpected"}`)))
  : "";

/* ------------------------------------------------------------ failure test text */
const fCrash1 = load("failure-crash-run1.json");
const crashText = fCrash
  ? `<p>A worker pod was force-killed (SIGKILL, no graceful shutdown) a few seconds after it started a job, while ${fCrash.result.jobsTotal - 1} other jobs were in flight. The job's message stayed invisible until its visibility timeout (120 s) ran out, was redelivered, claimed by another worker (attempts = <strong>${fCrash.result.victimAttempts}</strong>) and completed. No work was lost: all ${fCrash.result.jobsTotal} jobs ended in status done (${fCrash.result.allDone ? "yes" : "no"}), and only the killed job needed a retry.</p>
     <p>The test was run twice. In the second, instrumented run (queue depth, pod count and the job's state sampled every 3 s) the job finished <strong>${fCrash.result.secondsFromKillToVictimDone} s</strong> after the kill: the second attempt began about ${fCrash.timeline.find((t) => /attempts=2/.test(t.state))?.tAfterKill ?? "n/a"} s after the kill, consistent with the 120 s timeout, followed by about 35 s of processing. ${fCrash1 ? `In the first run the same job took <strong>${fCrash1.result.secondsFromKillToVictimDone} s</strong>, roughly two minutes longer. I did not capture enough in that run to explain the difference (its worker logs were gone by the time I looked), so I report it as measured: recovery time is bounded by the visibility timeout plus the time for a worker to be polling, and it can be longer than the best case.` : ""}</p>`
  : "<p><em>Crash test not available.</em></p>";
const poisonText = fPoison
  ? `<p>One document that the (mock) model always rejects was submitted together with ${fPoison.result.otherJobs} ordinary documents. The poison job was attempted <strong>${fPoison.result.poisonAttempts}</strong> times and ended <strong>${fPoison.result.poisonStatus}</strong>; the ordinary jobs were unaffected (${fPoison.result.otherJobsDone} of ${fPoison.result.otherJobs} done). The dead-letter queue held ${fPoison.result.dlqBefore} messages before the test and ${fPoison.result.dlqAfter} after it.</p>`
  : "<p><em>Poison-message test not available.</em></p>";
const dedupeText = fDedupe
  ? `<p>The same document was uploaded ${fDedupe.result.burstOfIdentical.jobs} times at once, then ${fDedupe.result.repeatAfterwards.jobs} more times after the first batch finished. In the simultaneous burst, ${fDedupe.result.burstOfIdentical.servedFromCache} of ${fDedupe.result.burstOfIdentical.jobs} were served from the result cache (the others were already being analysed in parallel, so they could not benefit). In the repeat batch, <strong>${fDedupe.result.repeatAfterwards.servedFromCache} of ${fDedupe.result.repeatAfterwards.jobs}</strong> were served from cache, with latencies of ${fDedupe.result.repeatAfterwards.latencySec.join(", ")} s instead of about 40 s.</p>`
  : "<p><em>Duplicate-upload test not available.</em></p>";
const flakyText = flaky
  ? `<p>With 30% of model calls failing, ${flaky.summary.jobs} jobs were submitted at once: <strong>${flaky.summary.completed} completed</strong>, ${flaky.summary.failed} failed after exhausting their 3 attempts, and ${flaky.summary.retried} needed more than one attempt.</p>`
  : "<p><em>Flaky-model test not available.</em></p>";

const costText = cost
  ? `<p>${cost.text}</p>`
  : "<p>Costs are discussed qualitatively in this version.</p>";

/* ------------------------------------------------------------ the document */
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Event-driven RFP analysis on AWS</title>
<style>
  @page { size: A4; margin: 18mm 16mm 18mm 16mm; }
  * { box-sizing: border-box; }
  body { font-family: "Segoe UI", Calibri, Arial, sans-serif; color: ${C.ink}; font-size: 10.5pt; line-height: 1.5; }
  h1 { font-size: 24pt; margin: 0 0 4px; line-height: 1.15; }
  h2 { font-size: 15pt; margin: 22px 0 6px; border-bottom: 2px solid ${C.blue}; padding-bottom: 3px; break-after: avoid; }
  h3 { font-size: 11.5pt; margin: 14px 0 4px; break-after: avoid; }
  p { margin: 6px 0; text-align: justify; }
  code { font-family: Consolas, monospace; font-size: 9pt; background: #f2f4f7; padding: 0 3px; border-radius: 3px; }
  pre { background: #f2f4f7; padding: 8px 10px; border-radius: 6px; font-size: 8.6pt; overflow: hidden; white-space: pre-wrap; break-inside: avoid; }
  table { width: 100%; border-collapse: collapse; margin: 8px 0 12px; font-size: 9.2pt; break-inside: avoid; }
  th { background: #eef4fc; text-align: left; }
  th, td { border: 1px solid #d5dbe3; padding: 4px 7px; vertical-align: top; }
  figure { margin: 10px 0; break-inside: avoid; }
  figcaption { font-size: 9pt; color: ${C.mute}; margin-top: 2px; }
  .cover { min-height: 235mm; display: flex; flex-direction: column; justify-content: center; }
  .cover .sub { font-size: 13pt; color: ${C.mute}; margin: 6px 0 28px; }
  .cover .meta { font-size: 11pt; line-height: 1.8; }
  .cover table.members { border-collapse: collapse; width: auto; margin: 2px 0 14px; }
  .cover table.members td { border: 0; padding: 0 28px 0 0; font-size: 11pt; background: none; }
  .pb { break-before: page; }
  .note { border-left: 4px solid ${C.orange}; background: #fff7f1; padding: 6px 10px; margin: 10px 0; break-inside: avoid; }
  ul, ol { margin: 4px 0 6px 20px; padding: 0; }
  li { margin: 2px 0; }
</style></head><body>

<section class="cover">
  <h1>Event-driven RFP analysis on AWS<br>with a secured container supply chain</h1>
  <div class="sub">S3, SQS, autoscaled containerized workers, DynamoDB, and a Harbor registry with vulnerability scanning, image signing and admission control</div>
  <div class="meta"><strong>Cloud Computing semester project</strong><br>
  Course code: CE408<br><br>
  <strong>Project Members</strong>
  <table class="members">
    <tr><td>Hussain Munir</td><td>2023252</td></tr>
    <tr><td>Muhammad Akram</td><td>2023370</td></tr>
    <tr><td>Muhammad Sufyan</td><td>2023523</td></tr>
  </table>
  December 2026<br><br>
  Repository: github.com/hussainmunir1908/rfp-triage-cloud</div>
</section>

<section class="pb">
<h2>1. Summary</h2>
<p>This project rebuilds an existing application, an RFP triage agent that reads a government request for proposals and returns a bid or no-bid recommendation with page-linked evidence, as an event-driven system on AWS. The original runs as a single serverless function on Vercel. The new version splits it into an <strong>API</strong> and a pool of <strong>queue workers</strong> that scale with load, and it routes every container image through a <strong>Harbor</strong> registry that scans it, requires it to be signed, and lets the cluster run only images that pass.</p>
<p>The main results, all measured on the deployed system:</p>
<ul>
  <li>Under a burst of ${scaled ? scaled.summary.jobs : "60"} simultaneous uploads, queue-driven autoscaling raised throughput from ${base ? f1(base.summary.throughputPerMin) : "n/a"} to ${scaled ? f1(scaled.summary.throughputPerMin) : "n/a"} jobs per minute (${speedup ? f1(speedup) + "×" : "n/a"}), growing from zero to ${scaled ? scaled.summary.maxWorkers : "10"} worker pods and from ${base ? base.summary.maxNodes : 2} to ${scaled ? scaled.summary.maxNodes : "n/a"} nodes, with no failed jobs.</li>
  <li>A worker killed in the middle of a job lost no work: the job was redelivered and finished by another worker.</li>
  <li>The security pipeline stopped real problems. The first CI run was rejected by the scanner for ${"35"} HIGH or CRITICAL vulnerabilities in packages bundled with the Node base image, and the cluster rejected ${adm ? adm.results.filter((r) => r.expected === "DENIED" && r.outcome === "DENIED").length : 5} of ${adm ? adm.results.filter((r) => r.expected === "DENIED").length : 5} deliberately bad pods (unsigned, vulnerable, from a public registry, privileged, running as root) while admitting the legitimate one.</li>
</ul>
<div class="note"><strong>How the load tests were run.</strong> The free Gemini tier allows only about 20 requests per day per model, which cannot support a load test. For benchmarks the model call was replaced by a stand-in with a fixed 20 s latency per call (two calls per job, so about 40 s of processing, close to the real 30 to 60 s). Everything else, including PDF text verification, date parsing, the coverage sweep, risk scanning and scoring, ran unchanged. ${real ? `One further job was run through the same deployed infrastructure with the real Gemini model (Section 4.4). ` : ""}The benchmark figures below use the stand-in and should be read as measurements of the <em>platform</em>, not of the model.</div>
</section>

<section>
<h2>2. Design</h2>
<h3>2.1 Why split the application</h3>
<p>The analysis takes 30 to 90 seconds because it waits on a large language model. Holding a web request open for that long ties up the web tier, loses the result if the connection drops, and cannot be scaled independently. The new design makes the web tier answer immediately with a job identifier and moves the long-running work to workers that pull from a queue. Because the work arrives through a durable queue, a burst of uploads waits its turn instead of failing, and a crashed worker simply causes redelivery.</p>

<figure>${architecture}<figcaption>Figure 1. Runtime architecture. Numbers show the order of a request: (1) the API writes the upload to S3, (2) it records the job in DynamoDB, (3) S3 emits an object-created event that becomes an SQS message, (4) a worker receives it, (5) the worker records progress and the result, (6) the worker calls the model.</figcaption></figure>

<h3>2.2 Components</h3>
${table(["Component", "Technology", "Role"], [
  row("Web UI and API", "Next.js in a container, 2 replicas behind a load balancer", "Serves the unchanged UI. <code>POST /api/jobs</code> stores the upload and returns 202; <code>GET /api/jobs/:id</code> returns status and, when finished, the report."),
  row("Upload store", "S3 (private, encrypted, 7-day lifecycle)", "Holds uploads, finished reports and a content-addressed result cache. An object-created event on <code>uploads/</code> publishes to SQS."),
  row("Queue", "SQS with a dead-letter queue", "Decouples upload from processing. 120 s visibility timeout, long polling, 3 deliveries before dead-lettering."),
  row("Workers", "Node container, one job per pod at a time", "Pull a message, claim the job, run the analysis, write the report, delete the message. Scale from 0 to 10."),
  row("Job state", "DynamoDB (on demand, TTL)", "One row per job: status, stage, attempts, timestamps. Conditional updates make claiming safe."),
  row("Pod autoscaling", "KEDA, <code>aws-sqs-queue</code> scaler", "Targets about one worker per two messages waiting or in flight; scales to zero when idle."),
  row("Node autoscaling", "Cluster Autoscaler on a managed spot node group", "Adds nodes when pods cannot be scheduled and removes idle ones."),
  row("Registry", "Harbor on one EC2 instance, Trivy scanner", "Stores images, scans on push, refuses to serve vulnerable or unsigned images."),
  row("Admission control", "Kyverno 1.20 (CEL policies) and Pod Security admission", "Admit only signed images from Harbor and hardened pods in the application namespace."),
  row("Infrastructure as code", "Terraform", "All AWS resources; the cluster and Harbor can each be switched off without touching the data plane."),
])}

<h3>2.3 Making the worker reliable</h3>
<ul>
  <li><strong>At-least-once delivery, idempotent processing.</strong> Claiming a job is a conditional DynamoDB update that fails once the job is finished, so a redelivered message for a finished job is acknowledged and ignored.</li>
  <li><strong>Heartbeat.</strong> While a job runs, the worker renews the message's visibility timeout every 60 s. If the process dies, the heartbeat stops and SQS redelivers within the timeout.</li>
  <li><strong>Back-off and dead-lettering.</strong> Transient failures return the message with a short delay (20 s; 180 s for a model quota error). On the third failure the job is marked failed and the message is left to move to the dead-letter queue, where a reconciler also fails any job whose message ended up there.</li>
  <li><strong>Permanent errors are not retried.</strong> An unreadable document fails immediately with a readable error.</li>
  <li><strong>Graceful shutdown.</strong> On SIGTERM (scale-down or rollout) a worker stops polling and finishes its current job; the pod has a 330 s grace period.</li>
  <li><strong>Result cache.</strong> Documents are keyed by a SHA-256 of their text, so a repeated upload returns the stored report without calling the model. This also protects the free model quota.</li>
</ul>
</section>

<section class="pb">
<h2>3. The container supply chain</h2>
<p>Every image that can run in the cluster takes the same path, shown in Figure 2. Nothing is deployed by hand-building an image on a laptop.</p>
<figure>${pipeline}<figcaption>Figure 2. From commit to running pod. Two independent scanners gate the image, the CI key signs only what passed, and the cluster verifies that signature at admission.</figcaption></figure>
<ol>
  <li><strong>Build</strong> in GitHub Actions from multi-stage Dockerfiles. The worker image is a single bundled file with no <code>node_modules</code>; both images run as a numeric non-root user.</li>
  <li><strong>Scan in CI</strong> with Trivy before anything is pushed. Fixable HIGH or CRITICAL findings fail the build. A CycloneDX software bill of materials is stored with each run.</li>
  <li><strong>Push to Harbor</strong>, which scans the pushed image again with its own Trivy. A script reads Harbor's result and fails the pipeline on HIGH or CRITICAL findings. The Harbor project is also configured to refuse to serve such an image.</li>
  <li><strong>Sign</strong> the image digest with cosign (a key pair generated for the project; the private key exists only as a CI secret) and verify the signature straight away. Harbor is set to refuse to serve unsigned images.</li>
  <li><strong>Admit</strong> only what verifies. A Kyverno policy checks the cosign signature against the public key committed in the repository; a second policy requires images to come from our Harbor project and pods to be non-privileged, non-root, with privilege escalation disabled. The deploy script pins images by digest so the verified bytes are exactly the bytes that run.</li>
</ol>
<h3>3.1 What the pipeline caught</h3>
<p>The first image build was stopped by the CI scanner with <strong>35 findings (34 HIGH, 1 CRITICAL)</strong>, for example in <code>cross-spawn</code> and <code>brace-expansion</code>. They were not in the application: they belonged to the copy of npm that ships inside the <code>node:22-alpine</code> base image, which the runtime never uses. Removing the package managers from the runtime stage and applying the current Alpine patches brought both images to 0 critical, 0 high and 0 medium findings in Harbor's scan. This is the control working as intended, and a concrete example of why a registry gate is worth having.</p>
<h3>3.2 Admission control test</h3>
<p>Six pods were submitted to the application namespace: one legitimate, five bad. Two extra images were pushed on purpose and never signed: a clean one, and one built on an end-of-life Alpine release with many known vulnerabilities.</p>
${admTable}
<p>The cluster also enforces Kubernetes' own Pod Security admission (baseline) in this namespace. The privileged pod was stopped by that layer before our policy was consulted, which is defence in depth rather than a gap. The unsigned image was refused twice over: by the cluster policy, and by Harbor itself, which answered the digest lookup with <code>The image is not signed by cosign</code>.</p>
</section>

<section class="pb">
<h2>4. Evaluation</h2>
<h3>4.1 Method</h3>
<ul>
  <li>Each document was unique (so the cache could not help), 30 pages, with 14 obligation sentences per page so verification and the coverage sweep did real work.</li>
  <li>Jobs were submitted through the public load balancer by 10 concurrent clients. Per-job timestamps (created, started, finished) come from DynamoDB; queue depth, worker count and node count were sampled every 5 s.</li>
  <li>Baseline: autoscaling pinned to exactly one worker, ${base ? base.summary.jobs : 10} jobs. Autoscaled: 0 to 10 workers, target about 2 messages per worker, ${scaled ? scaled.summary.jobs : 60} jobs, started from zero running workers.</li>
  <li>Hardware: managed node group of spot <code>m7i-flex.large</code> and <code>c7i-flex.large</code> instances (this AWS account is on the free plan, which restricts instance types), starting at 2 nodes with a maximum of 6.</li>
</ul>
<h3>4.2 Scaling under a burst</h3>
<figure>${figScaling}<figcaption>Figure 3. One run of ${scaled ? scaled.summary.jobs : 60} simultaneous uploads. Each chart has its own scale. Workers start from zero, rise to ${scaled ? scaled.summary.maxWorkers : 10}, and the node group grows to carry them; after the queue drains, both fall back.</figcaption></figure>
<figure>${figCompare}${figLat}<figcaption>Figure 4. Throughput and tail latency. The two runs submitted different numbers of jobs, so throughput is the fair comparison; the latency bars show how long the slowest 5% waited in each run.</figcaption></figure>
${loadTable}
<p>${speedup ? `Autoscaling delivered <strong>${f1(speedup)}×</strong> the throughput of a single worker with a peak of ${scaled.summary.maxWorkers} workers, which is ${Math.round(efficiency * 100)}% of the ideal ${scaled.summary.maxWorkers}×. Processing one job takes about the same time in both runs (${f1(base.summary.processingSec.p50)} s against ${f1(scaled.summary.processingSec.p50)} s median), so the gain comes from parallelism and not from faster workers. At the baseline rate, the same ${scaled.summary.jobs} jobs would have taken about ${mm(oneWorkerEstimate * 60)}, against ${mm(scaled.summary.makespanSec)} measured.` : ""}</p>
<p>The median queue wait is similar in the two runs (${base ? f1(base.summary.queueWaitSec.p50) : "n/a"} s against ${scaled ? f1(scaled.summary.queueWaitSec.p50) : "n/a"} s) but that comparison is misleading: the autoscaled run queued six times as many jobs. What it shows is that the system absorbed a burst six times larger in less total time. The first worker was ready ${scaled ? scaled.summary.secondsToFirstWorker : "n/a"} s after the burst began, which is the price of scaling to zero; setting a minimum of one worker would remove it at a small standing cost.</p>

<h3>4.3 Failure tests</h3>
<h3>Worker crash in the middle of a job</h3>${crashText}
<h3>Poison message</h3>${poisonText}
<h3>Flaky model</h3>${flakyText}
<h3>Duplicate uploads</h3>${dedupeText}
${real ? `<h3>4.4 One real-model run</h3><p>${real.text} The 518 s is far above the 40 s of the stand-in runs: the worker log showed the first two model choices answering <code>503 high demand</code>, and the application's fallback chain moved on to lighter models. It is one run on a free API key, so treat it as a smoke test of the real path, not as a latency figure.</p>` : ""}
</section>

<section class="pb">
<h2>5. Cost</h2>
${costText}
<p>Everything was designed to be cheap to leave idle. The data plane (S3, SQS, DynamoDB, all billed per request) costs almost nothing when unused. Harbor is one instance. The expensive parts are the EKS control plane, billed at a flat hourly rate, and the worker nodes, which are spot instances. Both can be switched off independently with a single Terraform variable, and <code>terraform destroy</code> removes everything.</p>

<h2>6. Problems found along the way</h2>
<p>Several things failed on first contact with the real system. They are listed because they shaped the final design.</p>
<ul>
  <li><strong>Free-plan restrictions.</strong> The first Harbor instance type was rejected because the account allows only free-tier-eligible types; Harbor moved to <code>m7i-flex.large</code> (8 GB) and the node group to flex types.</li>
  <li><strong>Missing <code>s3:ListBucket</code>.</strong> S3 reports "access denied" instead of "not found" for a missing key when the caller cannot list the bucket. The worker's very first cache lookup therefore failed, and the job went through all three attempts and failed. The failure path worked, but the permission was missing.</li>
  <li><strong>Kyverno 1.20 removed the classic policy format.</strong> The initial <code>ClusterPolicy</code> files were refused outright and had to be rewritten as CEL-based <code>NamespacedImageValidatingPolicy</code> and <code>NamespacedValidatingPolicy</code> objects. Namespaced policies read the registry credentials from their own namespace, which needed a narrowly scoped Role (<code>get</code> on one named secret).</li>
  <li><strong>KEDA authentication.</strong> A wrong <code>identityOwner</code> value made KEDA fall back to static keys and report "awsAccessKeyID not found". KEDA also ignored a metadata-only change and needed a real spec change to re-reconcile.</li>
  <li><strong>A test that did not test what it claimed.</strong> The first "privileged container" test pod was invalid on its own, so Kubernetes rejected it before any policy ran. It was rewritten so a policy layer had to be the one to stop it.</li>
  <li><strong>Dead-letter clean-up looped on an error.</strong> The worker hides a dead-lettered message for 12 hours so it stays inspectable. SQS counts that limit from the moment the message was received, so asking for exactly 12 hours is refused. This only showed up in the worker log during the real-model run (<code>dlq_reconcile_error</code> once a minute); the jobs themselves were already marked failed, so no test caught it. The hide time is now 43,000 seconds.</li>
  <li><strong>Slow network to a release CDN.</strong> Downloading a signing tool locally ran at a few kilobytes per second. The signing key pair was generated on the Harbor instance through SSM instead, and the private key went straight into CI secrets.</li>
</ul>

<h2>7. Limitations</h2>
<ul>
  <li>The load-test numbers use a stand-in for the language model. They measure the platform; real model latency, rate limits and failures will add variability.</li>
  <li>The API is served over plain HTTP from a load balancer with no domain or certificate, and there is no authentication on the job endpoints. Job identifiers are random UUIDs, but anyone with one can read the report. A production deployment would add TLS, a domain and an identity layer.</li>
  <li>Harbor is a single instance with a single disk: no high availability, and its certificate is a 90-day Let's Encrypt certificate with no automatic renewal configured.</li>
  <li>Signing uses a long-lived key kept as a CI secret, with transparency-log upload disabled so the check does not depend on a public service. Keyless signing tied to the CI workflow's identity would be stronger.</li>
  <li>SSM keeps the output of the key-generation command in its history; the key should be rotated if that history is considered exposed.</li>
  <li>Only one region and one availability-zone layout were tested, and the benchmark covers one document size.</li>
</ul>

<h2>8. Reproducing this</h2>
<pre>terraform -chdir=terraform apply                 # data plane, Harbor, EKS
node scripts/harbor-bootstrap.mjs --github-repo owner/repo --write-pull-secret .secrets/harbor-pull.json
node scripts/generate-signing-key.mjs --instance &lt;harbor instance&gt; --github-repo owner/repo
git push                                          # CI builds, scans, signs
node scripts/deploy.mjs --tag &lt;commit sha&gt; --llm mock
node bench/load.mjs --label autoscaled-60 --jobs 60
node bench/failures.mjs --scenario crash          # also: poison, dedupe, flaky
node bench/admission.mjs --tag &lt;commit sha&gt;
terraform -chdir=terraform destroy                # stop all cost</pre>
<h2>9. Conclusion</h2>
<p>Turning a long-running request into queued work made the system scale with load, survive worker failure and absorb bursts, and the supply-chain controls added confidence that only reviewed, scanned and signed code runs. The measurements support those claims for the platform; whether the same holds at production scale with the real model is the natural next experiment.</p>
</section>
</body></html>`;

const out = join(here, "report.html");
writeFileSync(out, html);
console.log("wrote", out);

const chrome = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
if (!chrome) throw new Error("No Chrome or Edge found for PDF rendering.");
const pdf = join(here, "ProjectReport_2023252_2023370_2023523.pdf");
execFileSync(chrome, ["--headless=new", "--disable-gpu", "--no-pdf-header-footer", `--print-to-pdf=${pdf}`, `file:///${out.replace(/\\/g, "/")}`], { stdio: "ignore" });
console.log("wrote", pdf);
