// Waits for Harbor's own Trivy scan of a pushed image and fails if it found HIGH or CRITICAL vulnerabilities.
// This is the same threshold the project uses to block pulls, so CI fails early with a readable summary.
//   HARBOR_HOST HARBOR_USER HARBOR_PASSWORD node scripts/harbor-scan-gate.mjs <repository> <digest>
import { appendFileSync } from "node:fs";

const [repository, digest] = process.argv.slice(2);
const { HARBOR_HOST: host, HARBOR_USER: user, HARBOR_PASSWORD: password } = process.env;
if (!repository || !digest || !host || !user || !password) {
  throw new Error("Usage: HARBOR_HOST HARBOR_USER HARBOR_PASSWORD harbor-scan-gate.mjs <repository> <digest>");
}

const auth = "Basic " + Buffer.from(`${user}:${password}`).toString("base64");
const url =
  `https://${host}/api/v2.0/projects/rfp/repositories/${encodeURIComponent(repository)}` +
  `/artifacts/${encodeURIComponent(digest)}?with_scan_overview=true`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = Date.now() + 10 * 60_000;
let overview = null;

while (Date.now() < deadline) {
  const res = await fetch(url, { headers: { Authorization: auth, Accept: "application/json" } });
  if (res.ok) {
    const artifact = await res.json();
    overview = Object.values(artifact.scan_overview ?? {})[0] ?? null;
    const status = overview?.scan_status;
    if (status === "Success") break;
    if (status === "Error") throw new Error("Harbor's scan ended with an error.");
    console.log(`scan status: ${status ?? "not started"}`);
  } else {
    console.log(`artifact not readable yet (${res.status})`);
  }
  await sleep(10_000);
}
if (overview?.scan_status !== "Success") throw new Error("Timed out waiting for Harbor's scan.");

const s = overview.summary?.summary ?? {};
const line = `${repository}@${digest.slice(0, 19)}: critical=${s.Critical ?? 0} high=${s.High ?? 0} medium=${s.Medium ?? 0} low=${s.Low ?? 0} (scanner: ${overview.scanner?.name} ${overview.scanner?.version})`;
console.log(line);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- Harbor scan, ${line}\n`);

if ((s.Critical ?? 0) + (s.High ?? 0) > 0) {
  console.error("Image has HIGH or CRITICAL vulnerabilities. Harbor will refuse to serve it.");
  process.exit(1);
}
