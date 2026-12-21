// Configures a fresh Harbor through its API. Idempotent: safe to run again.
//   HARBOR_HOST=1-2-3-4.sslip.io HARBOR_ADMIN_PASSWORD=... node scripts/harbor-bootstrap.mjs [--github-repo owner/name]
// Secrets are never printed; with --github-repo they go straight into GitHub Actions secrets.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const host = process.env.HARBOR_HOST;
const adminPassword = process.env.HARBOR_ADMIN_PASSWORD;
if (!host || !adminPassword) throw new Error("Set HARBOR_HOST and HARBOR_ADMIN_PASSWORD.");
const repoFlag = process.argv.indexOf("--github-repo");
const githubRepo = repoFlag > -1 ? process.argv[repoFlag + 1] : null;

const pullFlag = process.argv.indexOf("--write-pull-secret");
const pullFile = pullFlag > -1 ? process.argv[pullFlag + 1] : null;

const PROJECT = "rfp";
// HARBOR_API_BASE lets the script run on the Harbor box itself (e.g. https://localhost/api/v2.0) when the
// public hostname is blocked by a web filter; HARBOR_CI_SECRET / HARBOR_PULL_SECRET let the caller choose robot secrets.
const base = process.env.HARBOR_API_BASE || `https://${host}/api/v2.0`;
const auth = "Basic " + Buffer.from(`admin:${adminPassword}`).toString("base64");

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: auth, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

// 1. Project: private, scan every push, block pulls of images with HIGH+ vulnerabilities or no cosign signature.
const metadata = {
  public: "false",
  auto_scan: "true",
  prevent_vul: "true",
  severity: "high",
  enable_content_trust_cosign: "true",
};
const existing = await api("GET", `/projects/${PROJECT}`);
if (existing.status === 200) {
  const r = await api("PUT", `/projects/${PROJECT}`, { metadata });
  if (r.status !== 200) throw new Error(`update project failed: ${r.status} ${JSON.stringify(r.data)}`);
  console.log(`project ${PROJECT}: updated`);
} else {
  const r = await api("POST", "/projects", { project_name: PROJECT, metadata });
  if (r.status !== 201) throw new Error(`create project failed: ${r.status} ${JSON.stringify(r.data)}`);
  console.log(`project ${PROJECT}: created`);
}

// 2. Robot accounts, one per job: CI may push, the cluster may only pull.
const push = [
  { resource: "repository", action: "push" },
  { resource: "repository", action: "pull" },
  { resource: "repository", action: "list" },
  { resource: "artifact", action: "read" },
  { resource: "artifact", action: "list" },
  { resource: "tag", action: "create" },
  { resource: "tag", action: "list" },
  { resource: "scan", action: "create" },
  { resource: "scan", action: "read" },
];
const pull = [
  { resource: "repository", action: "pull" },
  { resource: "artifact", action: "read" },
];

/** A password that satisfies Harbor's rules (8-128 chars with upper, lower and a digit). */
const newSecret = (name) => (name === "ci" ? process.env.HARBOR_CI_SECRET : process.env.HARBOR_PULL_SECRET) || `Aa1${randomBytes(18).toString("hex")}`;

async function ensureRobot(name, description, access) {
  const full = `robot$${PROJECT}+${name}`;
  const project = await api("GET", `/projects/${PROJECT}`);
  const query = encodeURIComponent(`Level=project,ProjectID=${project.data.project_id}`);
  const list = await api("GET", `/robots?q=${query}&page_size=100`);
  const found = (Array.isArray(list.data) ? list.data : []).find((r) => r.name === full);
  const secret = newSecret(name);
  if (found) {
    // Secrets cannot be read back, so set a fresh one instead.
    const r = await api("PATCH", `/robots/${found.id}`, { secret });
    if (r.status !== 200) throw new Error(`refresh robot ${name} failed: ${r.status} ${JSON.stringify(r.data)}`);
    console.log(`robot ${full}: secret rotated`);
    return { user: full, secret };
  }
  const r = await api("POST", "/robots", {
    name,
    description,
    duration: -1,
    level: "project",
    disable: false,
    secret,
    permissions: [{ kind: "project", namespace: PROJECT, access }],
  });
  if (r.status !== 201) throw new Error(`create robot ${name} failed: ${r.status} ${JSON.stringify(r.data)}`);
  console.log(`robot ${full}: created`);
  return { user: r.data.name, secret: r.data.secret ?? secret };
}

const ci = await ensureRobot("ci", "GitHub Actions: push images and signatures", push);
const puller = await ensureRobot("pull", "Kubernetes: pull approved images", pull);

function setSecret(name, value) {
  if (!githubRepo) return;
  execFileSync("gh", ["secret", "set", name, "--repo", githubRepo], { input: value, stdio: ["pipe", "ignore", "inherit"] });
  console.log(`github secret ${name}: set`);
}
setSecret("HARBOR_HOST", host);
setSecret("HARBOR_USER", ci.user);
setSecret("HARBOR_PASSWORD", ci.secret);
setSecret("HARBOR_PULL_USER", puller.user);
setSecret("HARBOR_PULL_PASSWORD", puller.secret);

if (pullFile) {
  // For scripts/deploy.mjs (the file is gitignored). GitHub secrets cannot be read back, so keep a local copy.
  mkdirSync(pullFile.replace(/[\\/][^\\/]*$/, "") || ".", { recursive: true });
  writeFileSync(pullFile, JSON.stringify({ host, user: puller.user, secret: puller.secret }), { mode: 0o600 });
  console.log(`pull credentials written to ${pullFile}`);
}

const info = await api("GET", `/projects/${PROJECT}`);
console.log("project metadata:", JSON.stringify(info.data.metadata));
const scanners = await api("GET", "/scanners");
console.log("scanners:", (scanners.data ?? []).map((s) => `${s.name}${s.is_default ? " (default)" : ""}`).join(", ") || "none");
