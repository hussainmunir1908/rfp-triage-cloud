// Deploys the platform and the app onto the EKS cluster created by Terraform.
//
//   node scripts/deploy.mjs --tag <image tag> [--llm mock|gemini] [--mock-latency 20000] [--mock-fail 0]
//                           [--min-workers 0] [--max-workers 10] [--queue-length 2]
//
// Needs: terraform, aws, kubectl, helm on PATH; .secrets/harbor-pull.json (see harbor-bootstrap.mjs);
// .env with GEMINI_API_KEY (only used for --llm gemini). Secret values never appear on a command line.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};

const tag = arg("tag", process.argv.includes("--platform-only") ? "none" : undefined);
if (!tag) throw new Error("Pass --tag <image tag> (the commit SHA CI pushed).");
const opts = {
  llm: arg("llm", "mock"),
  mockLatency: arg("mock-latency", "20000"),
  mockFail: arg("mock-fail", "0"),
  minWorkers: arg("min-workers", "0"),
  maxWorkers: arg("max-workers", "10"),
  queueLength: arg("queue-length", "2"),
};

const profile = process.env.AWS_PROFILE || "cloudproj";
const env = { ...process.env, AWS_PROFILE: profile };
const run = (cmd, args, input, quiet = false) =>
  execFileSync(cmd, args, { env, input, cwd: root, encoding: "utf8", stdio: [input ? "pipe" : "inherit", quiet ? "pipe" : "inherit", "inherit"] });
const out = (cmd, args) => execFileSync(cmd, args, { env, cwd: root, encoding: "utf8" }).trim();
const step = (msg) => console.log(`\n== ${msg}`);

// ---------------------------------------------------------------- inputs
step("Reading Terraform outputs");
const tf = JSON.parse(out("terraform", ["-chdir=terraform", "output", "-json"]));
const v = (k) => {
  const val = tf[k]?.value;
  if (val == null) throw new Error(`terraform output "${k}" is empty. Is enable_cluster=true and the apply finished?`);
  return val;
};
const region = v("region");
const cluster = v("cluster_name");
const roles = v("irsa_role_arns");
const harborHost = v("harbor_host");

const pullPath = join(root, ".secrets", "harbor-pull.json");
if (!existsSync(pullPath)) throw new Error("Missing .secrets/harbor-pull.json. Run harbor-bootstrap.mjs --write-pull-secret .secrets/harbor-pull.json");
const pull = JSON.parse(readFileSync(pullPath, "utf8"));

const readEnvFile = () => {
  const p = join(root, ".env");
  if (!existsSync(p)) return {};
  return Object.fromEntries(
    readFileSync(p, "utf8")
      .split(/\r?\n/)
      .map((l) => /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(l))
      .filter(Boolean)
      .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
  );
};
const geminiKey = readEnvFile().GEMINI_API_KEY ?? "";
if (opts.llm === "gemini" && !geminiKey) throw new Error("--llm gemini needs GEMINI_API_KEY in .env");

// ---------------------------------------------------------------- cluster access
step("Configuring kubectl");
run("aws", ["eks", "update-kubeconfig", "--name", cluster, "--region", region, "--profile", profile]);

const secretYaml = (name, namespace, type, data) =>
  JSON.stringify({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name, namespace },
    type,
    data: Object.fromEntries(Object.entries(data).map(([k, val]) => [k, Buffer.from(val).toString("base64")])),
  });
const apply = (manifest) => run("kubectl", ["apply", "-f", "-"], manifest);

// ---------------------------------------------------------------- platform (helm)
if (!process.argv.includes("--skip-platform")) {
step("Installing KEDA, Kyverno and the cluster autoscaler");
run("helm", ["repo", "add", "kedacore", "https://kedacore.github.io/charts", "--force-update"], undefined, true);
run("helm", ["repo", "add", "kyverno", "https://kyverno.github.io/kyverno/", "--force-update"], undefined, true);
run("helm", ["repo", "add", "autoscaler", "https://kubernetes.github.io/autoscaler", "--force-update"], undefined, true);
run("helm", ["repo", "update"], undefined, true);

run("helm", [
  "upgrade", "--install", "keda", "kedacore/keda", "--namespace", "keda", "--create-namespace", "--wait",
  "--set", `serviceAccount.operator.annotations.eks\\.amazonaws\\.com/role-arn=${roles["keda-operator"]}`,
]);

// Kyverno reads signatures from Harbor, so it needs credentials of its own.
apply(JSON.stringify({ apiVersion: "v1", kind: "Namespace", metadata: { name: "kyverno" } }));
apply(
  secretYaml("harbor-pull", "kyverno", "kubernetes.io/dockerconfigjson", {
    ".dockerconfigjson": JSON.stringify({
      auths: { [harborHost]: { username: pull.user, password: pull.secret, auth: Buffer.from(`${pull.user}:${pull.secret}`).toString("base64") } },
    }),
  }),
);
run("helm", [
  "upgrade", "--install", "kyverno", "kyverno/kyverno", "--namespace", "kyverno", "--wait", "--timeout", "10m",
  "--set", "admissionController.container.extraArgs.imagePullSecrets=harbor-pull",
]);

run("helm", [
  "upgrade", "--install", "cluster-autoscaler", "autoscaler/cluster-autoscaler", "--namespace", "kube-system", "--wait",
  "--set", `autoDiscovery.clusterName=${cluster}`,
  "--set", `awsRegion=${region}`,
  "--set", "rbac.serviceAccount.name=cluster-autoscaler",
  "--set", `rbac.serviceAccount.annotations.eks\\.amazonaws\\.com/role-arn=${roles["cluster-autoscaler"]}`,
  "--set", "extraArgs.balance-similar-node-groups=true",
  "--set", "extraArgs.scale-down-unneeded-time=3m",
]);

}

if (process.argv.includes("--platform-only")) {
  console.log("\nPlatform installed (--platform-only). Run again without it once CI has pushed the images.");
  process.exit(0);
}

// ---------------------------------------------------------------- app
step("Creating namespace and secrets");
apply(readFileSync(join(root, "k8s", "00-namespace.yaml"), "utf8"));
apply(readFileSync(join(root, "k8s", "05-kyverno-access.yaml"), "utf8"));
apply(
  secretYaml("harbor-pull", "rfp", "kubernetes.io/dockerconfigjson", {
    ".dockerconfigjson": JSON.stringify({
      auths: { [harborHost]: { username: pull.user, password: pull.secret, auth: Buffer.from(`${pull.user}:${pull.secret}`).toString("base64") } },
    }),
  }),
);
apply(secretYaml("rfp-secrets", "rfp", "Opaque", { GEMINI_API_KEY: geminiKey || "unused" }));

// Pin by digest: what Kyverno verifies is then exactly what runs, even if a tag is later moved.
async function digestOf(repo) {
  const res = await fetch(`https://${harborHost}/api/v2.0/projects/rfp/repositories/${repo}/artifacts/${encodeURIComponent(tag)}`, {
    headers: { Authorization: "Basic " + Buffer.from(`${pull.user}:${pull.secret}`).toString("base64") },
  });
  if (!res.ok) throw new Error(`Harbor has no ${repo}:${tag} (${res.status}). Did CI finish for that commit?`);
  return (await res.json()).digest;
}
// --api-digest / --worker-digest skip the lookup, for networks that block the Harbor hostname
// (a web filter that treats sslip.io as "dynamic DNS" did exactly that). Look them up on the Harbor
// instance through SSM instead; the Kubernetes nodes reach Harbor from inside AWS regardless.
const apiDigest = arg("api-digest", "") || (await digestOf("api"));
const workerDigest = arg("worker-digest", "") || (await digestOf("worker"));
console.log(`api ${apiDigest.slice(0, 19)}  worker ${workerDigest.slice(0, 19)}`);

const cosignPub = readFileSync(join(root, "cosign.pub"), "utf8").trimEnd();
const values = {
  HARBOR_HOST: harborHost,
  API_DIGEST: apiDigest,
  WORKER_DIGEST: workerDigest,
  REGION: region,
  BUCKET: v("bucket"),
  JOBS_TABLE: v("jobs_table"),
  QUEUE_URL: v("queue_url"),
  DLQ_URL: v("dlq_url"),
  ROLE_API: roles["rfp-api"],
  ROLE_WORKER: roles["rfp-worker"],
  LLM_MODE: opts.llm,
  MOCK_LATENCY_MS: opts.mockLatency,
  MOCK_FAIL_RATE: opts.mockFail,
  MIN_WORKERS: opts.minWorkers,
  MAX_WORKERS: opts.maxWorkers,
  QUEUE_LENGTH: opts.queueLength,
  COSIGN_PUB_INDENTED: cosignPub.split("\n").map((l) => " ".repeat(12) + l).join("\n"),
};
const render = (file) => {
  const text = readFileSync(join(root, "k8s", file), "utf8").replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => {
    if (!(k in values)) throw new Error(`${file}: no value for {{${k}}}`);
    return values[k];
  });
  return text;
};

step("Applying admission policies (nothing unsigned runs after this)");
apply(render("30-policies.yaml"));
step("Applying the app");
apply(render("10-app.yaml"));
apply(render("20-keda.yaml"));

step("Waiting for the API");
run("kubectl", ["-n", "rfp", "rollout", "status", "deployment/rfp-api", "--timeout=300s"]);
const lb = out("kubectl", ["-n", "rfp", "get", "svc", "rfp-api", "-o", "jsonpath={.status.loadBalancer.ingress[0].hostname}"]);
console.log(`\nAPI / UI: http://${lb || "(load balancer still provisioning)"}`);
