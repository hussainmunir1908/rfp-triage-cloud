import { beforeEach, describe, expect, it, vi } from "vitest";
import { InputError, analyzeRfp } from "@/lib/analyze";
import { QuotaError } from "@/lib/gemini";
import { MemoryBlobStore, MemoryJobStore, MemoryQueue } from "../memory";
import { newJob } from "../types";
import { handleMessage, jobIdFromBody, reconcileDlq, type WorkerDeps } from "../worker";

const s3Event = (jobId: string) =>
  JSON.stringify({ Records: [{ eventName: "ObjectCreated:Put", s3: { object: { key: `uploads/${jobId}.json` } } }] });

const PAGES = [
  "The contractor must provide a web portal for citizens. The system shall support 5,000 users at once.",
  "Vendors are required to hold a current SOC 2 report. All data must be stored inside the United States.",
].map((t) => t.repeat(3));

let jobs: MemoryJobStore, blobs: MemoryBlobStore, queue: MemoryQueue;

async function upload(jobId: string, pages = PAGES) {
  await jobs.create(newJob(jobId, "rfp.pdf", pages.length));
  await blobs.putUpload(jobId, { fileName: "rfp.pdf", pages });
  return queue.push(s3Event(jobId));
}

const make = (over: Partial<WorkerDeps> = {}): WorkerDeps => ({
  jobs,
  blobs,
  queue,
  workerId: "w1",
  maxReceive: 3,
  visibilitySeconds: 120,
  heartbeatMs: 10_000,
  analyze: vi.fn(async (a) => ({ ...({} as object), file_name: a.fileName, model: "m", page_count: a.pages.length })) as unknown as typeof analyzeRfp,
  ...over,
});

beforeEach(() => {
  jobs = new MemoryJobStore();
  blobs = new MemoryBlobStore();
  queue = new MemoryQueue();
});

describe("jobIdFromBody", () => {
  it("reads the job id from an S3 event, decoding the key", () => {
    expect(jobIdFromBody(s3Event("abc-123"))).toBe("abc-123");
  });
  it("recognises the S3 test event and ignores junk", () => {
    expect(jobIdFromBody('{"Event":"s3:TestEvent"}')).toBe("test");
    expect(jobIdFromBody("not json")).toBeNull();
    expect(jobIdFromBody(JSON.stringify({ Records: [{ s3: { object: { key: "results/x.json" } } }] }))).toBeNull();
  });
});

describe("handleMessage", () => {
  it("analyses, stores the report, marks the job done and deletes the message", async () => {
    const msg = await upload("job-1");
    const deps = make();
    expect(await handleMessage(deps, msg)).toBe("done");
    const job = await jobs.get("job-1");
    expect(job?.status).toBe("done");
    expect(job?.attempts).toBe(1);
    expect(await blobs.getReport("job-1")).not.toBeNull();
    expect(queue.deleted).toContain(msg.id);
  });

  it("serves a repeated document from the cache without calling the model again", async () => {
    const deps = make();
    await handleMessage(deps, await upload("job-a"));
    expect(await handleMessage(deps, await upload("job-b"))).toBe("cached");
    expect(deps.analyze).toHaveBeenCalledTimes(1);
    expect((await jobs.get("job-b"))?.cached).toBe(true);
  });

  it("treats a redelivered message for a finished job as a no-op", async () => {
    const deps = make();
    await handleMessage(deps, await upload("job-1"));
    const again = queue.push(s3Event("job-1"), 2);
    expect(await handleMessage(deps, again)).toBe("skipped");
    expect(deps.analyze).toHaveBeenCalledTimes(1);
    expect(queue.deleted).toContain(again.id);
  });

  it("creates the job row for a file dropped straight into the bucket", async () => {
    await blobs.putUpload("direct-1", { fileName: "dropped.pdf", pages: PAGES });
    const msg = queue.push(s3Event("direct-1"));
    expect(await handleMessage(make(), msg)).toBe("done");
    expect((await jobs.get("direct-1"))?.fileName).toBe("dropped.pdf");
  });

  it("fails an unreadable document for good, without retrying", async () => {
    const msg = await upload("job-1");
    const deps = make({ analyze: vi.fn().mockRejectedValue(new InputError("No readable text")) });
    expect(await handleMessage(deps, msg)).toBe("failed");
    const job = await jobs.get("job-1");
    expect(job).toMatchObject({ status: "failed", errorKind: "input" });
    expect(queue.deleted).toContain(msg.id);
  });

  it("keeps the message and backs off after a transient failure", async () => {
    const msg = await upload("job-1");
    const deps = make({ analyze: vi.fn().mockRejectedValue(new Error("overloaded")) });
    expect(await handleMessage(deps, msg)).toBe("retry");
    expect((await jobs.get("job-1"))?.status).toBe("queued");
    expect(queue.deleted).not.toContain(msg.id);
    expect(queue.visibility.get(msg.id)).toBe(20);
  });

  it("waits longer when the model quota is exhausted", async () => {
    const msg = await upload("job-1");
    const deps = make({ analyze: vi.fn().mockRejectedValue(new QuotaError()) });
    await handleMessage(deps, msg);
    expect(queue.visibility.get(msg.id)).toBe(180);
    expect((await jobs.get("job-1"))?.errorKind).toBe("quota");
  });

  it("on the last attempt marks the job failed and leaves the message for the dead-letter queue", async () => {
    const msg = queue.push(s3Event("job-1"), 3);
    await jobs.create(newJob("job-1", "rfp.pdf", 2));
    await blobs.putUpload("job-1", { fileName: "rfp.pdf", pages: PAGES });
    const deps = make({ analyze: vi.fn().mockRejectedValue(new Error("boom")) });
    expect(await handleMessage(deps, msg)).toBe("failed");
    expect((await jobs.get("job-1"))?.status).toBe("failed");
    expect(queue.deleted).not.toContain(msg.id);
  });

  it("renews the message's visibility while a long analysis runs", async () => {
    const msg = await upload("job-1");
    const slow = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { file_name: "rfp.pdf", model: "m" };
    });
    const deps = make({ heartbeatMs: 15, analyze: slow as unknown as typeof analyzeRfp });
    await handleMessage(deps, msg);
    expect(queue.visibility.get(msg.id)).toBe(120);
  });

  it("drops S3 test events and uploads that vanished", async () => {
    const test = queue.push('{"Event":"s3:TestEvent"}');
    const ghost = queue.push(s3Event("never-uploaded"));
    const deps = make();
    expect(await handleMessage(deps, test)).toBe("skipped");
    expect(await handleMessage(deps, ghost)).toBe("skipped");
    expect(queue.deleted).toEqual([test.id, ghost.id]);
  });
});

describe("reconcileDlq", () => {
  it("marks jobs stuck behind a dead-lettered message as failed and hides the message", async () => {
    await jobs.create(newJob("stuck", "rfp.pdf", 2));
    await jobs.patch("stuck", { status: "processing" });
    const dlq = new MemoryQueue();
    const msg = dlq.push(s3Event("stuck"));
    const n = await reconcileDlq({ jobs, dlq });
    expect(n).toBe(1);
    expect((await jobs.get("stuck"))?.status).toBe("failed");
    expect(dlq.visibility.get(msg.id)).toBe(43000);
  });
});
