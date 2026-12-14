// One end-to-end run with the REAL model on the deployed cluster, uploading an actual PDF through the public API.
//   node bench/real-gemini.mjs
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { apiUrl, here, kubectl, save, sleep } from "./lib.mjs";

const html = join(here, "sample", "rfp.html");
const pdf = join(here, "sample", "marlow-rfp.pdf");
const chrome = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
execFileSync(chrome, ["--headless=new", "--disable-gpu", "--no-pdf-header-footer", `--print-to-pdf=${pdf}`, `file:///${html.replace(/\\/g, "/")}`], { stdio: "ignore" });

const base = apiUrl();
kubectl(["-n", "rfp", "set", "env", "deploy/rfp-worker", "LLM_MODE=gemini"]);
kubectl(["-n", "rfp", "rollout", "status", "deploy/rfp-worker", "--timeout=300s"]);
let outcome;
try {
  const form = new FormData();
  form.append("file", new Blob([readFileSync(pdf)], { type: "application/pdf" }), "marlow-rfp.pdf");
  const t0 = Date.now();
  const res = await fetch(`${base}/api/jobs`, { method: "POST", body: form });
  if (!res.ok) throw new Error(`upload failed ${res.status} ${await res.text()}`);
  const { jobId } = await res.json();
  for (;;) {
    await sleep(4000);
    let j;
    try {
      j = await (await fetch(`${base}/api/jobs/${jobId}`)).json();
    } catch {
      continue; // transient network error while polling: try again
    }
    process.stdout.write(`\r+${Math.round((Date.now() - t0) / 1000)}s ${j.status} ${j.stage ?? ""}   `);
    if (j.status === "done" || j.status === "failed") {
      console.log();
      outcome = { seconds: Math.round((Date.now() - t0) / 1000), job: j };
      break;
    }
    if (Date.now() - t0 > 10 * 60_000) throw new Error("timed out");
  }
} finally {
  kubectl(["-n", "rfp", "set", "env", "deploy/rfp-worker", "LLM_MODE-"]);
}
const r = outcome.job.report;
const text = outcome.job.status === "done"
  ? `A real PDF (3 pages, a fictitious state permit-portal RFP written for this test) was uploaded through the public API with the workers switched to the real Gemini model. It finished in ${outcome.seconds} s with model <code>${r.model}</code>: decision <strong>${r.decision}</strong>, fit score ${r.fit_score}/10, ${r.requirements.length} requirements extracted, ${r.deadlines.length} dates, ${r.risks?.length ?? 0} risk clauses flagged by the rule-based scanner, and ${r.verification.verified} of ${r.verification.total} quotes verified against the PDF text. Detected proposal deadline: ${r.deadlines.filter((d) => d.kind === "proposal_due").map((d) => `${d.date}${d.superseded ? " (superseded)" : ""}`).join(", ") || "none"}. This shows the real model path works on the deployed platform; it is a single run and says nothing about throughput.`
  : `The real-model run failed: ${outcome.job.error}`;
console.log(text.replace(/<[^>]+>/g, ""));
save("real-gemini", { text, job: outcome.job, seconds: outcome.seconds });
