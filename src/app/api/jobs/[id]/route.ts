import { getServices } from "@/server/aws";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/jobs/:id -> job status, and the report once it is done. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return Response.json({ error: "Unknown job." }, { status: 404 });

  const { jobs, blobs } = getServices();
  const job = await jobs.get(id);
  if (!job) return Response.json({ error: "Unknown job." }, { status: 404 });

  const body = {
    jobId: job.jobId,
    status: job.status,
    stage: job.stage ?? null,
    messages: job.messages,
    attempts: job.attempts,
    error: job.error ?? null,
    createdAt: job.createdAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    report: null as unknown,
  };
  if (job.status === "done") {
    body.report = await blobs.getReport(id);
    if (!body.report) return Response.json({ error: "The report is not available yet." }, { status: 503 });
  }
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}
