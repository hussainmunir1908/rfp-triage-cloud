import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBlobStore, MemoryJobStore, MemoryQueue } from "../memory";
import { newJob } from "../types";
import { handleMessage } from "../worker";

/** The real analysis code, with only the model call replaced by the mock. */
describe("full pipeline with the mock model", () => {
  beforeEach(() => {
    process.env.LLM_MODE = "mock";
    process.env.MOCK_LLM_LATENCY_MS = "5";
    process.env.MOCK_LLM_FAIL_RATE = "0";
  });
  afterEach(() => {
    delete process.env.LLM_MODE;
  });

  it("produces a complete report", async () => {
    const pages = Array.from({ length: 6 }, (_, i) =>
      `Section ${i + 1}. The contractor must deliver weekly status reports to the agency. ` +
      `The vendor shall maintain all records for seven years after contract end. ` +
      `Proposals are required to include three references from similar projects.`,
    );
    const jobs = new MemoryJobStore(), blobs = new MemoryBlobStore(), queue = new MemoryQueue();
    await jobs.create(newJob("j1", "sample.pdf", pages.length));
    await blobs.putUpload("j1", { fileName: "sample.pdf", pages });
    const msg = queue.push(JSON.stringify({ Records: [{ s3: { object: { key: "uploads/j1.json" } } }] }));

    const outcome = await handleMessage(
      { jobs, blobs, queue, workerId: "t", maxReceive: 3, visibilitySeconds: 60, heartbeatMs: 30_000 },
      msg,
    );
    expect(outcome).toBe("done");
    const report = await blobs.getReport("j1");
    expect(report?.model).toBe("mock-llm");
    expect(report?.requirements.length).toBeGreaterThan(0);
    expect(report?.verification.verified).toBeGreaterThan(0);
    expect(["BID", "NO_BID"]).toContain(report?.decision);
  });
});

describe("mock failure hook", () => {
  it("fails a marked document on every attempt so it ends in the dead-letter queue", async () => {
    process.env.LLM_MODE = "mock";
    process.env.MOCK_LLM_LATENCY_MS = "1";
    const pages = ["The contractor must deliver reports weekly. [[MOCK_FAIL_ALWAYS]] ".repeat(10)];
    const jobs = new MemoryJobStore(), blobs = new MemoryBlobStore(), queue = new MemoryQueue();
    await jobs.create(newJob("p1", "poison.pdf", 1));
    await blobs.putUpload("p1", { fileName: "poison.pdf", pages });
    const deps = { jobs, blobs, queue, workerId: "t", maxReceive: 3, visibilitySeconds: 60, heartbeatMs: 30_000 };
    const body = JSON.stringify({ Records: [{ s3: { object: { key: "uploads/p1.json" } } }] });

    expect(await handleMessage(deps, queue.push(body, 1))).toBe("retry");
    expect(await handleMessage(deps, queue.push(body, 2))).toBe("retry");
    expect(await handleMessage(deps, queue.push(body, 3))).toBe("failed");
    expect((await jobs.get("p1"))?.status).toBe("failed");
    delete process.env.LLM_MODE;
  });
});
