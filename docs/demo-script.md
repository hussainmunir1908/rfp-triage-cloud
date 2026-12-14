# Demo video script (target 7 minutes, limit 8)

Record the screen with your voice. Keep one terminal (large font) and one browser window. Do a dry run first.
Every command below has been run for real on this project.

## Before you hit record (2 minutes of setup, not recorded)

```powershell
# AWS and Kubernetes tools on PATH, then:
$env:AWS_PROFILE = "cloudproj"
aws eks update-kubeconfig --name rfp-cloud --region eu-north-1 --profile cloudproj
kubectl -n rfp get pods          # API pods Running, no worker pods (scaled to zero) is correct
```

Open these tabs: the app (`http://<load balancer>`, get it with
`kubectl -n rfp get svc rfp-api`), the Harbor UI (`https://56-228-154-170.sslip.io`, user `admin`,
password from the SSM command in `terraform output harbor_admin_password_command`), the GitHub Actions page of the repo,
and the AWS console on SQS, DynamoDB and EKS (eu-north-1).

Optional but nicer: switch the workers to the real model so the UI report is real, not a stand-in:
`kubectl -n rfp set env deploy/rfp-worker LLM_MODE=gemini` (undo later with `LLM_MODE-`).
For the load-test part below, use the stand-in (`LLM_MODE-` to remove the override), because the free Gemini quota is tiny.

## Shot list

| Time | What is on screen | What to say |
|---|---|---|
| 0:00 - 0:30 | The architecture diagram (Figure 1 in the PDF) | "I rebuilt my RFP triage app as an event-driven system on AWS. An upload goes to S3, S3 fires an event into SQS, containerized workers pull from the queue, and DynamoDB tracks each job. The workers autoscale with the queue, and every container image goes through Harbor: scanned, signed, and only approved images can run." |
| 0:30 - 1:30 | The app in the browser. Upload `bench/sample/marlow-rfp.pdf`. Switch to a terminal running `kubectl -n rfp get pods -w` | "The UI is the same as before. When I upload, the API only stores the file and returns a job id. Watch the terminal: a worker pod appears, because the queue went from empty to one message and KEDA scaled the workers up from zero." Show the report with its evidence links when it finishes. |
| 1:30 - 2:30 | AWS console: S3 bucket (uploads/, results/), SQS queue, DynamoDB item for the job | "Here is the same job in AWS. The upload object, the queue message that S3 created on its own, and the job row with status, attempts and timestamps." |
| 2:30 - 4:00 | Terminal: `node bench/load.mjs --label demo --jobs 40 --pages 30 --drain-wait 60` (stand-in model). Next to it: `kubectl -n rfp get pods -w` and `kubectl get nodes -w` | "Now a burst of forty uploads at once. The queue fills, KEDA adds workers up to ten, and when the nodes are full the cluster autoscaler adds nodes. Each worker does one job at a time. In my measured run of sixty jobs, throughput went from 1.5 jobs a minute with one worker to 13 with autoscaling, and everything scaled back to zero afterwards." (Cut the video while it runs if it is slow; the run takes about 6 minutes.) |
| 4:00 - 5:00 | `node bench/failures.mjs --scenario crash` (cut to the output) or show the saved result. Then show the dead-letter queue in the console | "Failure handling. I killed a worker in the middle of a job. SQS hid the message while the worker was alive; when it died the message became visible again after the timeout, another worker picked it up and the job completed, attempt two. A document that always fails is retried three times, then lands in the dead-letter queue and the job is marked failed, without blocking the others." |
| 5:00 - 6:15 | GitHub Actions run (green) and the Harbor UI: project `rfp`, the two repositories, the vulnerability summary and the cosign signature on an artifact | "Every image is built in CI, scanned by Trivy before it is pushed, pushed to Harbor, scanned again by Harbor, then signed with cosign. The first run actually failed the scan: thirty-five high and critical findings in the npm that ships inside the Node base image. I removed it from the runtime image and the scan came back clean." |
| 6:15 - 7:15 | Terminal: `node bench/admission.mjs --tag <tag from the latest CI run>` | "Last, the cluster only runs what passed. I try six pods: the legitimate signed image is admitted. An unsigned image, an end-of-life vulnerable image, an image from Docker Hub, a privileged container and one running as root are all rejected, by Kyverno policies and Kubernetes pod security." |
| 7:15 - 7:45 | Terminal: `terraform -chdir=terraform output` then say the cost story | "Everything is Terraform. The expensive parts, the cluster and Harbor, have on-off switches, and one `terraform destroy` removes all of it. Thanks for watching." |

## Things that can go wrong while recording

- The load balancer takes a minute to answer after a fresh deploy. Check `curl http://<lb>/api/health` first.
- The first worker takes 20 to 45 seconds to appear when scaling from zero. Talk over it, or keep a minimum of one worker:
  `kubectl -n rfp patch scaledobject rfp-worker --type merge -p '{"spec":{"minReplicaCount":1}}'`.
- `bench/admission.mjs` needs the tag of a commit whose CI run succeeded: `git rev-parse HEAD` if the latest run is green.
- After recording, stop the billing: `terraform -chdir=terraform destroy` (everything), or
  `terraform -chdir=terraform apply -var enable_cluster=false` (keep Harbor and the data plane, drop the cluster).
