// Generates the cosign signing key pair on the Harbor instance (through SSM, no SSH), because that machine
// downloads release binaries quickly. The private key and its password go straight into GitHub Actions secrets;
// only the public key is written into the repo (cosign.pub). The key files are shredded on the instance.
//
//   node scripts/generate-signing-key.mjs --instance i-0123 --github-repo owner/name
//
// Note: SSM keeps command output in its history, so rotate the key (rerun this script) if that matters to you.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const instance = arg("instance");
const repo = arg("github-repo");
if (!instance || !repo) throw new Error("Usage: generate-signing-key.mjs --instance <id> --github-repo <owner/name>");

const profile = process.env.AWS_PROFILE || "cloudproj";
const region = process.env.AWS_REGION || "eu-north-1";
const COSIGN_VERSION = "v2.6.6";
const aws = (args) =>
  execFileSync("aws", [...args, "--profile", profile, "--region", region, "--output", "json"], { encoding: "utf8" });

const password = randomBytes(24).toString("hex");
const script = [
  "set -e",
  "D=$(mktemp -d); cd $D",
  `curl -fsSL -o cosign https://github.com/sigstore/cosign/releases/download/${COSIGN_VERSION}/cosign-linux-amd64`,
  "chmod +x cosign",
  `COSIGN_PASSWORD=${password} ./cosign generate-key-pair >/dev/null`,
  "echo '---PUB---'; cat cosign.pub; echo '---KEY---'; cat cosign.key; echo '---END---'",
  "shred -u cosign.key cosign.pub cosign",
].join("\n");

const sent = JSON.parse(
  aws([
    "ssm", "send-command", "--instance-ids", instance, "--document-name", "AWS-RunShellScript",
    "--parameters", JSON.stringify({ commands: [script] }), "--comment", "generate cosign key pair",
  ]),
);
const commandId = sent.Command.CommandId;

let result;
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  try {
    result = JSON.parse(aws(["ssm", "get-command-invocation", "--command-id", commandId, "--instance-id", instance]));
  } catch {
    continue; // invocation not registered yet
  }
  if (["Success", "Failed", "Cancelled", "TimedOut"].includes(result.Status)) break;
}
if (result?.Status !== "Success") {
  throw new Error(`Key generation did not succeed (${result?.Status}): ${result?.StandardErrorContent?.slice(0, 300)}`);
}

const text = result.StandardOutputContent;
const pub = /---PUB---\n([\s\S]*?)---KEY---/.exec(text)?.[1]?.trim();
const key = /---KEY---\n([\s\S]*?)---END---/.exec(text)?.[1]?.trim();
if (!pub?.includes("BEGIN PUBLIC KEY") || !key?.includes("SIGSTORE PRIVATE KEY")) throw new Error("Unexpected key output.");

const setSecret = (name, value) =>
  execFileSync("gh", ["secret", "set", name, "--repo", repo], { input: value, stdio: ["pipe", "ignore", "inherit"] });
setSecret("COSIGN_PRIVATE_KEY", key + "\n");
setSecret("COSIGN_PASSWORD", password);

writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "cosign.pub"), pub + "\n");
console.log("cosign.pub written; COSIGN_PRIVATE_KEY and COSIGN_PASSWORD set as GitHub secrets.");
