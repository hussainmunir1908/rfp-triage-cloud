// Admission-control test: try to run good and bad pods in the rfp namespace and record what the cluster says.
//   node bench/admission.mjs --tag <signed image tag>
import { arg, kubectl, save } from "./lib.mjs";
import { execFileSync } from "node:child_process";

const tag = arg("tag");
if (!tag) throw new Error("Pass --tag <tag of the signed worker image>");
const host = JSON.parse(execFileSync("terraform", ["-chdir=terraform", "output", "-json"], { encoding: "utf8" })).harbor_host.value;

const safe = { runAsNonRoot: true, runAsUser: 10001, seccompProfile: { type: "RuntimeDefault" } };
const container = (image, extra = {}) => ({
  name: "t", image, command: ["sleep", "120"],
  securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, ...extra },
});
const pod = (name, image, { podSecurity = safe, ctr = {} } = {}) => ({
  apiVersion: "v1", kind: "Pod",
  metadata: { name, namespace: "rfp", labels: { bench: "admission" } },
  spec: { imagePullSecrets: [{ name: "harbor-pull" }], securityContext: podSecurity, containers: [container(image, ctr)] },
});

const cases = [
  { name: "signed-clean", expect: "ADMITTED", why: "Signed by CI, from Harbor, hardened", pod: pod("t-signed", `${host}/rfp/worker:${tag}`) },
  { name: "unsigned-image", expect: "DENIED", why: "Clean image from Harbor but never signed", pod: pod("t-unsigned", `${host}/rfp/neg-unsigned:test`) },
  { name: "vulnerable-image", expect: "DENIED", why: "End-of-life base with known CVEs, never signed", pod: pod("t-vuln", `${host}/rfp/neg-vulnerable:test`) },
  { name: "public-registry-image", expect: "DENIED", why: "Image pulled from Docker Hub, not our Harbor", pod: pod("t-dockerhub", "nginx:1.27-alpine") },
  { name: "privileged-container", expect: "DENIED", why: "Signed image but asks for privileged mode", pod: pod("t-priv", `${host}/rfp/worker:${tag}`, { ctr: { privileged: true, allowPrivilegeEscalation: true } }) },
  { name: "runs-as-root", expect: "DENIED", why: "Signed image but forced to run as root", pod: pod("t-root", `${host}/rfp/worker:${tag}`, { podSecurity: { runAsUser: 0, seccompProfile: { type: "RuntimeDefault" } } }) },
];

const results = [];
for (const c of cases) {
  let outcome = "ADMITTED", message = "";
  try {
    kubectl(["apply", "-f", "-"], JSON.stringify(c.pod));
  } catch (e) {
    outcome = "DENIED";
    message = String(e.stderr || e.message).replace(/\s+/g, " ").trim().slice(0, 420);
  }
  const ok = outcome === c.expect;
  results.push({ case: c.name, why: c.why, expected: c.expect, outcome, correct: ok, message });
  console.log(`${ok ? "PASS" : "FAIL"}  ${c.name.padEnd(22)} ${outcome}${message ? "  :: " + message.slice(0, 160) : ""}`);
}
kubectl(["-n", "rfp", "delete", "pod", "-l", "bench=admission", "--wait=false"]);
save("admission", { tag, results });
console.log(`${results.filter((r) => r.correct).length}/${results.length} behaved as expected`);
