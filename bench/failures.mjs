// Failure and recovery scenarios. Each prints what happened and saves bench/results/failure-<scenario>.json.
//   node bench/failures.mjs --scenario crash|poison|dedupe|flaky
import { execFileSync } from "node:child_process";
import { apiUrl, arg, cfg, kubectl, makeDocument, queueDepth, readJobs, save, sleep, submit } from "./lib.mjs";

const scenario = arg("scenario");
const base = apiUrl();
const seed = `${scenario}-${Date.now().toString(36)}`;
const secs = (ms) => +(ms / 1000).toFixed(1);

async function waitFor(ids, pred, timeoutMs, label) {
  const t = Date.now();
  for (;;) {
    const jobs = await readJobs(ids);
    if (pred(jobs)) return jobs;
    if (Date.now() - t > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(4000);
  }
}
const finished = (j) => j.status === "done" || j.status === "failed";

if (scenario === "crash") {
  // A worker dies in the middle of a job. SQS must hand the message to another worker.
  const subs = [];
  for (let i = 0; i < 6; i++) subs.push(await submit(base, makeDocument(`${seed}-${i}`, 30)));
  const ids = subs.map((s) => s.jobId);
  const running = (await waitFor(ids, (js) => js.some((j) => j.status === "processing" && j.workerId), 240_000, "a job to start")).find(
    (j) => j.status === "processing" && j.workerId,
  );
  await sleep(8000); // let it get well into the analysis
  const pod = running.workerId.replace(/-\d+$/, "");
  const killedAt = Date.now();
  console.log(`killing pod ${pod} while it runs job ${running.jobId}`);
  kubectl(["-n", "rfp", "delete", "pod", pod, "--grace-period=0", "--force"]);
  // Sample the system while waiting, so the recovery time can be explained and not just reported.
  const timeline = [];
  let last = "";
  let jobs;
  for (;;) {
    jobs = await readJobs(ids);
    const v = jobs.find((j) => j.jobId === running.jobId);
    const q = await queueDepth();
    const replicas = JSON.parse(kubectl(["-n", "rfp", "get", "deploy", "rfp-worker", "-o", "json"])).status.readyReplicas ?? 0;
    const state = `${v.status}/attempts=${v.attempts}/q=${q.waiting}+${q.inFlight}/pods=${replicas}/done=${jobs.filter(finished).length}`;
    if (state !== last) {
      timeline.push({ tAfterKill: secs(Date.now() - killedAt), state });
      console.log(`  +${secs(Date.now() - killedAt)}s  ${state}`);
      last = state;
    }
    if (jobs.every(finished)) break;
    if (Date.now() - killedAt > 15 * 60_000) throw new Error("timed out");
    await sleep(3000);
  }
  // The surviving workers' own log lines for the victim job (they are gone once KEDA scales to zero).
  const workerLog = [];
  for (const name of kubectl(["-n", "rfp", "get", "pods", "-l", "app=rfp-worker", "-o", "name"]).split("\n").filter(Boolean)) {
    try {
      for (const line of kubectl(["-n", "rfp", "logs", name]).split("\n")) if (line.includes(running.jobId)) workerLog.push(line);
    } catch { /* pod already gone */ }
  }
  const victim = jobs.find((j) => j.jobId === running.jobId);
  const result = {
    scenario, killedPod: pod, victimJob: running.jobId,
    victimStatus: victim.status, victimAttempts: victim.attempts,
    secondsFromKillToVictimDone: secs(victim.finishedAt - killedAt),
    allDone: jobs.every((j) => j.status === "done"), jobsTotal: jobs.length,
    jobsRetried: jobs.filter((j) => j.attempts > 1).length,
  };
  console.log(result);
  save("failure-crash", { result, jobs, timeline, workerLog });
} else if (scenario === "poison") {
  // One document always fails. It must not block others, must retry, then land in the dead-letter queue.
  const dlqBefore = await queueDepth(cfg.dlqUrl);
  const poison = await submit(base, makeDocument(`${seed}-poison`, 10, "[[MOCK_FAIL_ALWAYS]]"));
  const good = [];
  for (let i = 0; i < 4; i++) good.push(await submit(base, makeDocument(`${seed}-ok${i}`, 20)));
  const ids = [poison.jobId, ...good.map((g) => g.jobId)];
  const jobs = await waitFor(ids, (js) => js.every(finished), 15 * 60_000, "all jobs");
  // The message reaches the DLQ after its last visibility timeout expires.
  let dlq = await queueDepth(cfg.dlqUrl);
  for (let i = 0; i < 40 && dlq.waiting + dlq.inFlight <= dlqBefore.waiting + dlqBefore.inFlight; i++) {
    await sleep(10_000);
    dlq = await queueDepth(cfg.dlqUrl);
  }
  const p = jobs.find((j) => j.jobId === poison.jobId);
  const result = {
    scenario,
    poisonStatus: p.status, poisonAttempts: p.attempts, poisonError: p.error,
    otherJobsDone: jobs.filter((j) => j.jobId !== poison.jobId && j.status === "done").length, otherJobs: good.length,
    dlqBefore: dlqBefore.waiting + dlqBefore.inFlight, dlqAfter: dlq.waiting + dlq.inFlight,
  };
  console.log(result);
  save("failure-poison", { result, jobs });
} else if (scenario === "dedupe") {
  // The same document uploaded many times: how many model calls do we pay for?
  const doc = makeDocument(`${seed}-same`, 30);
  const first = await Promise.all(Array.from({ length: 8 }, () => submit(base, doc)));
  const jobs1 = await waitFor(first.map((s) => s.jobId), (js) => js.every(finished), 15 * 60_000, "burst");
  const again = await Promise.all(Array.from({ length: 8 }, () => submit(base, doc)));
  const jobs2 = await waitFor(again.map((s) => s.jobId), (js) => js.every(finished), 5 * 60_000, "repeat");
  const lat = (js) => js.map((j) => secs(j.finishedAt - j.createdAt));
  const result = {
    scenario,
    burstOfIdentical: { jobs: jobs1.length, servedFromCache: jobs1.filter((j) => j.cached).length, latencySec: lat(jobs1) },
    repeatAfterwards: { jobs: jobs2.length, servedFromCache: jobs2.filter((j) => j.cached).length, latencySec: lat(jobs2) },
  };
  console.log(result);
  save("failure-dedupe", { result, jobs1, jobs2 });
} else if (scenario === "flaky") {
  // The model fails 30% of calls. Retries should absorb most of it; some jobs may exhaust 3 attempts.
  const run = (args) => execFileSync("node", ["bench/load.mjs", ...args], { stdio: "inherit" });
  kubectl(["-n", "rfp", "set", "env", "deploy/rfp-worker", "MOCK_LLM_FAIL_RATE=0.3"]);
  kubectl(["-n", "rfp", "rollout", "status", "deploy/rfp-worker", "--timeout=300s"]);
  try {
    run(["--label", "flaky", "--jobs", "30", "--pages", "20", "--drain-wait", "0"]);
  } finally {
    kubectl(["-n", "rfp", "set", "env", "deploy/rfp-worker", "MOCK_LLM_FAIL_RATE-"]);
  }
} else {
  console.error("Pass --scenario crash|poison|dedupe|flaky");
  process.exit(2);
}
