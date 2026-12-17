# Demo script: intro, architecture, live demo (about 7.5 minutes)

Format: spoken words are in quotes. Lines starting with **DO** are things you do on screen.
Speak slowly. If you are running over, the cuts are marked **(cut if short)**.

---

## Before you record (15 minutes, not recorded)

**1. Screen layout.** Left half: two PowerShell windows, one on top of the other. Right half: the browser with the app. Make the terminal font large (Ctrl + mouse wheel).

**2. In both PowerShell windows:**
```
cd "C:\University\7th semester\Cloud Computing\Sem Project\rfp-triage-cloud"
$env:AWS_PROFILE="cloudproj"
```

**3. Check the workers are on real Gemini** (in window 2). It must say `LLM_MODE=gemini`:
```
kubectl -n rfp set env deploy/rfp-worker --list
```
If it says mock:
```
kubectl -n rfp set env deploy/rfp-worker LLM_MODE=gemini
```

**4. Start the dashboard** in window 1 and leave it running:
```
node scripts/watch.mjs
```

**5. Make sure the workers are at zero.** The dashboard's cluster line should say `Worker pods 0 ready`. Workers disappear about 5 minutes after the last job. You want the cold start on camera.

**6. Clear the cache again if you did any test uploads** (a dry run caches the document):
```
aws s3 rm s3://rfp-cloud-022444446608-eu-north-1/cache/ --recursive
```
Use `ashbourne-rfp.pdf` for your dry run, and keep `brightwater-rfp.pdf` untouched for the recording.

**7. Open these ready:**
- The app: `http://a994502a2432f4272b84bef18431f876-1845899041.eu-north-1.elb.amazonaws.com`
- The report PDF at Figure 1, with Figures 2, 3 and 4 nearby.
- The AWS console in Stockholm (eu-north-1) on the SQS service, signed in.
- Files in a folder you can reach quickly: `brightwater-rfp.pdf`, `poison-rfp.pdf` (both in `bench/sample`).

**Quota:** the live part uses about 2 Gemini calls. The failure part uses the mock, so it uses none.

---

## Part 1: Introduction (0:00 to 0:45)

**DO:** Show the first page of the report, or the app's landing page.

> "Hi, I'm Hussain. For my cloud computing project I took an app I'd already built, which reads an RFP, a request for proposals, and tells a company whether it's worth bidding. The original runs on Vercel and does everything inside one web request. I rebuilt it on AWS as an event-driven system.
>
> The idea is simple. When someone uploads a document, the web server doesn't do the work. It drops the job on a queue, and a pool of worker containers picks it up. The workers scale up when the queue grows and back down to zero when it's empty. On top of that, every container image goes through Harbor, our registry, where it's scanned for vulnerabilities and signed. The cluster only runs images that pass."

---

## Part 2: Architecture (0:45 to 2:15)

**DO:** Show Figure 1 (architecture diagram). Point at each box as you name it.

> "This is one request. The user's browser talks to a load balancer, which sends the request to one of two API pods. These are our own Next.js containers, running on Kubernetes on Amazon EKS.
>
> The API does two things and nothing else. It creates a job record in DynamoDB, marked queued, and it saves the upload in S3. Then it answers right away with a job id.
>
> S3 sends an event by itself into an SQS queue. Worker pods pull jobs from that queue, one job at a time. Each worker calls the Gemini model, checks every quote against the PDF, and writes the report back to S3 and marks the job done in DynamoDB. Meanwhile the browser keeps asking the API for the status, and shows the report when it's ready.
>
> Two components handle scaling. KEDA watches the queue and adds worker pods, from zero up to ten. The cluster autoscaler adds machines when pods don't fit.
>
> And if something fails, SQS hides a message while a worker holds it. If the worker dies, the message reappears and another worker takes it. After three failed attempts it goes to a dead-letter queue so one bad document can't block the others."

**DO:** Show Figure 2 (supply chain).

> "The second diagram is how an image gets to run. GitHub Actions runs the tests, builds the image, and scans it with Trivy. It pushes to Harbor, which scans it again, and then signs it with cosign. Finally, the cluster has an admission check that only lets a pod start if its image is signed and comes from our Harbor. The first build was actually rejected, with 35 vulnerabilities in npm bundled in the base image. We removed it and it passed."

---

## Part 3: Live demo (2:15 to 7:15)

### 3a. Set the scene (2:15 to 2:45)
**DO:** Switch to the screen with the terminal and the app.

> "On the left is a live view of the whole pipeline that I wrote for this demo. The top row is the same steps as the diagram: the API, S3, the queue, a worker pod, the result, and the browser. Below it you can see the pods, the queue depth, and a log of what just happened. Right now there are no worker pods, because the system is idle and scaled to zero."

### 3b. A fresh analysis (2:45 to 4:15)
**DO:** In the app, upload `brightwater-rfp.pdf`. Keep your eyes on the terminal.

Narrate each thing as it appears:
> "The upload is accepted, and the first steps turn green, the API and S3. The queue now holds one message. Nothing is running yet, so KEDA starts a worker pod. That takes about twenty seconds, because it's starting from zero. [pod starting, then ready] There's the worker. Now it's analyzing: the extract stage, and then the judge stage. Those are two real Gemini calls."

**DO:** When it finishes, show the report briefly: the decision, the requirements, the dates, and a risky clause.

> "And here's the report: the decision, the requirements, the deadlines, and the risks. Every quote is checked against the original text. This document was brand new to the system, so nothing came from a cache."

### 3c. The cache (4:15 to 4:40) **(cut if short)**
**DO:** Upload `brightwater-rfp.pdf` again.

> "Same document again, and it's done in about a second. The system recognizes the document's fingerprint, so it doesn't call the model again."

### 3d. Failure and security together (4:40 to 6:45)
> "Now what happens when something goes wrong. A real model can't be made to fail on demand, so for this part I switch the workers to a test model that refuses one specific document. Everything else is the real system."

**DO:** In window 2:
```
kubectl -n rfp set env deploy/rfp-worker LLM_MODE=mock
```
**DO:** Upload `poison-rfp.pdf`. Then, while it retries, start the security test in window 2:
```
node bench/admission.mjs --tag 561f4daccc19e2c1348abfb8ffa751c669106e21
```

Narrate:
> "The job fails and goes back on the queue. You can see the attempts count go up: one, two, three. While it retries, I'll show the admission control. This test tries to start six pods in the cluster. The legitimate signed image is admitted. The unsigned image, the vulnerable image, the one from Docker Hub, a privileged container and one running as root are all refused."

When it shows **failed** (about 2 minutes after the upload):
> "After three attempts the job is marked failed, and the message moves to the dead-letter queue, so it can't block anything else."

**DO:** Open the SQS console and the `rfp-cloud-jobs-dlq` queue. Point at **Messages in flight**. (Do not click "Poll for messages", the parked messages are hidden on purpose.)

**DO:** Switch back:
```
kubectl -n rfp set env deploy/rfp-worker LLM_MODE=gemini
```

### 3e. Scaling evidence (6:45 to 7:15)
**DO:** Show Figure 3 and Figure 4 in the report.

> "I can't show a sixty-job test live, because it takes five minutes and would use up the free Gemini quota, so here's the measured result. We uploaded sixty documents at once. The workers went from zero to ten in about a minute, the machines followed, and the whole batch took about five minutes, against about thirty-nine with one worker. That's roughly eight and a half times the throughput. Afterwards everything scaled back to zero."

---

## Part 4: Close (7:15 to 7:45)

> "To sum up: uploads are queued instead of processed inside a request, workers scale with the queue, failures are retried and then isolated, and nothing runs unless it was scanned, signed and approved. All of the infrastructure is Terraform, and the expensive parts have an on and off switch. One thing I want to be clear about is that the load tests used a stand-in for the model, because of the free-tier limits. They measure the platform, not Gemini's speed. Thank you."

---

## If something goes wrong while recording
| Problem | What to do |
|---|---|
| Report takes long, or says "busy" | Gemini is overloaded. Wait, or say so and move on to 3c using a cached document |
| "Free AI quota is used up" | Say that's the free tier's limit. Skip to 3d |
| No worker pod appears | A worker might already be running (check the dashboard). Otherwise wait 30 seconds |
| The dashboard shows a red Kubernetes error | Check `$env:AWS_PROFILE="cloudproj"` and try again |
| Running over 8 minutes | Cut 3c, then the admission test in 3d |

## After recording
Tell Claude, and the cluster gets turned off to stop the cost (about $7.50 a day while it runs).
