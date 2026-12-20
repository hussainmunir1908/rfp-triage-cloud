# RFP Triage on AWS: event-driven, autoscaled, supply-chain checked

**Course:** Cloud Computing (CE408), 7th semester, semester project

## Project members

| Name | Student ID |
|---|---|
| Hussain Munir | 2023252 |
| Muhammad Akram | 2023370 |
| Muhammad Sufyan | 2023523 |

## What this project is

"Bidlings" is a small web app that reads a Request for Proposal (RFP) PDF and returns a bid / no-bid call with the dates, must-have requirements, risk clauses and a fit score, and shows the page behind every claim. The original version is a single request-and-response app. This repository **rebuilds it as an event-driven cloud system** so that slow work no longer sits inside a web request:

```
upload -> S3 -> SQS -> containerised workers -> DynamoDB / S3 results
```

The goals, and where each one is met:

| Goal | How |
|---|---|
| Decouple upload from processing | The API stores the upload in S3; an S3 event puts a message on SQS; workers pull from the queue. |
| Scale with load, down to zero | KEDA scales worker pods from 0 to 10 on queue depth; the Cluster Autoscaler adds and removes nodes. |
| Survive failure | Visibility timeout, retries with back-off, a dead-letter queue, graceful shutdown, a content-addressed result cache. |
| Trust what runs | Every image is built in CI, scanned twice (Trivy, then Harbor), signed with cosign, and admitted to the cluster only if the signature verifies (Kyverno). |
| Reproducible and cheap to stop | All infrastructure is Terraform; the cluster and the registry each have an on/off switch. |

The UI is the original one, unchanged.

## The app

| Upload | Working | Result |
|---|---|---|
| ![Landing page](docs/images/app-landing.png) | ![Analysis in progress](docs/images/app-working.png) | ![Finished report](docs/images/app-report-top.png) |

The full report page (dates, requirements, risks, fit score and evidence tabs) is in [docs/images/app-report-full.png](docs/images/app-report-full.png).

The result above carries the banner "Saved result, no new AI call". That is the cache working: the same document text was analysed earlier, so the worker returned the stored result instead of calling the model again. The "provisional" banner is also real behaviour: when the main Gemini models are busy or out of quota the worker falls back to a lighter model and says so.

## Architecture

![Runtime architecture](docs/images/fig1-architecture.png)

Request order: (1) the API writes the upload to S3, (2) it records the job in DynamoDB, (3) S3 emits an object-created event that becomes an SQS message, (4) a worker receives it, (5) the worker records progress and the result, (6) the worker calls the model.

| Component | Technology | Role |
|---|---|---|
| Web UI and API | Next.js in a container, 2 replicas behind a load balancer | `POST /api/jobs` stores the upload and returns 202; `GET /api/jobs/:id` returns status and, when finished, the report. |
| Upload store | S3 (private, encrypted, 7-day lifecycle) | Holds uploads, finished reports and a content-addressed result cache. |
| Queue | SQS with a dead-letter queue | 120 s visibility timeout, long polling, 3 deliveries before dead-lettering. |
| Workers | Node container, one job per pod | Claim the job, run the analysis, write the report, delete the message. |
| Job state | DynamoDB (on demand, TTL) | One row per job; conditional updates make claiming safe. |
| Pod autoscaling | KEDA, `aws-sqs-queue` scaler | About one worker per two messages waiting or in flight; zero when idle. |
| Node autoscaling | Cluster Autoscaler on a managed spot node group | Adds nodes when pods cannot be scheduled, removes idle ones. |
| Registry | Harbor on one EC2 instance, Trivy scanner | Stores images, scans on push, refuses to serve vulnerable or unsigned images. |
| Admission control | Kyverno 1.20 (CEL policies) and Pod Security | Admits only signed images from our Harbor and hardened pods in the `rfp` namespace. |
| Infrastructure as code | Terraform | All AWS resources; the cluster and Harbor can each be switched off without touching the data plane. |

### How a job moves

1. The browser reads the PDF text locally and posts it. The API creates the DynamoDB row **first**, then writes `uploads/<jobId>.json` to S3.
2. The S3 notification puts a message on SQS. KEDA sees the depth and scales workers up.
3. A worker receives the message (it becomes invisible for 120 s) and claims the job with a conditional write, so two workers cannot take the same job.
4. While it works, the worker extends the visibility timeout every 60 s.
5. The worker hashes the extracted page text. A hit in `cache/<sha256>.json` returns the stored result in about a second; otherwise it runs extract, verify and judge, stores the report and the cache entry, marks the job done and deletes the message.
6. The browser polls `GET /api/jobs/:id` every 1.5 s and renders the report.

### Failure handling

| Failure | What happens |
|---|---|
| Worker crashes or is killed mid-job | The message becomes visible again after the visibility timeout and another worker finishes the job. |
| Bad input (not a real RFP, unreadable) | The job is marked failed and the message is deleted; no retry. |
| Model quota or temporary error | Job goes back to queued and the message is hidden with a back-off (20 s, or 180 s for quota); the model chain falls through six models. |
| Job fails every time ("poison" message) | After 3 attempts the job is marked failed and SQS moves the message to the dead-letter queue; a reconciler keeps the dead-letter queue quiet. |
| Pod is stopped (scale-down, node replaced) | SIGTERM finishes the current job within the grace period before exiting. |
| Same document uploaded twice | Served from the content-addressed cache, no second model call. |

## Container supply chain

![From commit to running pod](docs/images/fig2-supply-chain.png)

Every image that can run in the cluster takes the same path (`.github/workflows/images.yml`): tests, build, **Trivy gate** (HIGH or CRITICAL findings fail the build), SBOM, push to Harbor, **Harbor scan gate**, cosign signature, signature verification. The cluster then pins images by digest and Kyverno admits only images signed by the CI key (`cosign.pub`) from our Harbor, running as non-root with a hardened pod spec. The first CI run was blocked by the scanner with 35 findings (34 HIGH, 1 CRITICAL, all from npm inside the base image); removing npm and upgrading packages fixed it.

## Measured results

Benchmarks used a deterministic mock model (`LLM_MODE=mock`) so that the model's free-tier quota would not decide the outcome. Every document was unique so the cache could not help. Raw data is in [bench/results](bench/results).

![Autoscaling under a 60-job burst](docs/images/fig3-autoscaling-run.png)

![Throughput and tail latency](docs/images/fig4-throughput.png)

| Metric | 1 fixed worker | Autoscaled (0 to 10) |
|---|---|---|
| Jobs submitted at once | 10 | 60 |
| Completed / failed | 10 / 0 | 60 / 0 |
| Throughput | 1.5 jobs/min | 13.1 jobs/min (8.5x) |
| Total latency, median / p95 | 205.9 s / 390.1 s | 196.4 s / 300.3 s |
| Peak worker pods / nodes | 1 / 2 | 10 / 5 |
| First worker ready after burst | always on | 46 s |
| Back to zero workers after | n/a | 432 s |

| Failure test | Result |
|---|---|
| Worker force-killed mid-job | Job redelivered and completed; finished 148 s after the kill (an earlier, uninstrumented run took 276 s). |
| Poison document | 3 attempts, then dead-lettered; job marked failed 108 s after upload. |
| Flaky model (30% errors) | 25 of 30 done, 17 jobs needed a retry, 5 failed after all attempts. |
| Same document 8 times | 8 of 8 served from cache in about 1 s. |
| Admission control | 6 of 6 cases behaved as required: the signed, hardened image was admitted; unsigned, vulnerable, Docker Hub, privileged and run-as-root pods were denied. |

## Limits (stated honestly)

* Load-test numbers come from the mock model. Real Gemini runs on the free tier took 67 s to 518 s per document depending on how many 503 and quota fall-backs happened, and the free tier allows only a handful of requests per minute.
* No user authentication and no HTTPS on the application load balancer; this was out of scope for the project.
* Harbor is a single EC2 instance with a Let's Encrypt certificate on an `sslip.io` name; it is not highly available, and some networks block that domain.
* Terraform state is local, not in a remote backend.
* Cluster nodes are spot instances; AWS may replace them at any time (it did, during testing, and the system healed itself).
* The full report is [docs/ProjectReport_2023252_2023370_2023523.pdf](docs/ProjectReport_2023252_2023370_2023523.pdf).

## Repository layout

| Path | Contents |
|---|---|
| `src/app/`, `src/components/` | Next.js UI and the API routes (`/api/jobs`, `/api/jobs/[id]`, `/api/health`). |
| `src/lib/` | Analysis logic: Gemini calls and model fall-back, prompts, quote verification, coverage, scoring, mock model. |
| `src/server/` | Queue, storage and worker logic: AWS clients, job claiming, caching, retry and dead-letter handling. |
| `worker/index.ts` | Worker entry point (bundled with esbuild into one file). |
| `docker/` | API and worker Dockerfiles (plus deliberately bad images for the admission tests). |
| `terraform/` | VPC, S3, SQS, DynamoDB, EKS, IAM roles for service accounts, Harbor host. |
| `k8s/` | Namespace, application, KEDA scaler, Kyverno and Pod Security policies. |
| `.github/workflows/` | CI pipeline: test, build, scan, push, sign, verify. |
| `scripts/` | Harbor bootstrap, signing-key generation, deploy by digest, scan gate, live terminal dashboard (`watch.mjs`). |
| `bench/` | Load, failure and admission benchmarks, sample RFPs, saved results. |
| `docs/` | Project report (PDF and its generator), demo script. |

## Run it

Local development (the API and worker need AWS credentials and the queue, bucket and table names from Terraform; the unit tests use in-memory stand-ins and need no AWS):

```bash
npm install
npm test                 # 87 unit tests
npm run typecheck
npm run dev              # UI and API on http://localhost:3000
npm run build:worker     # bundles the worker into dist/worker.cjs
```

The Gemini key is read from a local `.env` file (`GEMINI_API_KEY=...`), which is git-ignored. Set `LLM_MODE=mock` to use the deterministic mock model instead.

Full cloud deployment (region `eu-north-1`):

```bash
terraform -chdir=terraform apply                 # data plane, Harbor, EKS
node scripts/harbor-bootstrap.mjs --github-repo owner/repo --write-pull-secret .secrets/harbor-pull.json
node scripts/generate-signing-key.mjs --instance <harbor instance> --github-repo owner/repo
git push                                          # CI builds, scans, signs
node scripts/deploy.mjs --tag <commit sha> --llm mock
node bench/load.mjs --label autoscaled-60 --jobs 60
node bench/failures.mjs --scenario crash          # also: poison, dedupe, flaky
node bench/admission.mjs --tag <commit sha>
node scripts/watch.mjs                            # live terminal view of pods, nodes, queue and jobs
```

### Stopping cost

The cluster and Harbor are the expensive parts and each has a switch; the data plane (S3, SQS, DynamoDB) costs almost nothing when idle.

```bash
terraform -chdir=terraform apply -var enable_cluster=false    # remove EKS and its nodes
terraform -chdir=terraform apply -var enable_harbor=false     # remove Harbor (images and scan data are lost)
terraform -chdir=terraform destroy                            # remove everything
```

At the time of the last commit the cluster is switched off, so there is no public demo URL; bringing it back is `terraform apply` followed by `node scripts/deploy.mjs`.

## Original app

The single-request version this project was built from is a separate repository and was left untouched.
