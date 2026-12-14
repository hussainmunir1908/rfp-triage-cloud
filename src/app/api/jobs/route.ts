import { randomUUID } from "node:crypto";
import { MAX_PAGES } from "@/lib/analyze";
import { extractPagesFromPdf } from "@/lib/pdf-server";
import { getServices } from "@/server/aws";
import { newJob } from "@/server/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PDF_BYTES = 25 * 1024 * 1024;

class BadRequest extends Error {}

/**
 * POST /api/jobs
 *  - application/json:     { fileName, pages: string[] }   (used by the web UI, which reads the PDF in the browser)
 *  - multipart/form-data:  file=<pdf>                      (scripts and other clients)
 *
 * The API does no analysis. It records the job, stores the upload in S3 and returns 202. The S3
 * "object created" event puts a message on SQS and a worker takes it from there.
 */
async function readInput(req: Request): Promise<{ pages: string[]; fileName: string }> {
  const type = req.headers.get("content-type") ?? "";

  if (type.includes("multipart/form-data")) {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new BadRequest('Attach the PDF as a form field named "file".');
    if (file.size > MAX_PDF_BYTES) throw new BadRequest("File is over the 25 MB upload limit.");
    try {
      return { pages: await extractPagesFromPdf(new Uint8Array(await file.arrayBuffer())), fileName: file.name };
    } catch {
      throw new BadRequest("Could not read that file as a PDF.");
    }
  }

  let body: { pages?: unknown; fileName?: unknown };
  try {
    body = await req.json();
  } catch {
    throw new BadRequest("Send JSON { fileName, pages } or a multipart PDF upload.");
  }
  if (!Array.isArray(body.pages) || body.pages.some((p) => typeof p !== "string")) {
    throw new BadRequest("`pages` must be an array of strings, one per PDF page.");
  }
  if (body.pages.length > MAX_PAGES) throw new BadRequest(`Too many pages (limit ${MAX_PAGES}).`);
  return {
    pages: body.pages as string[],
    fileName: typeof body.fileName === "string" && body.fileName ? body.fileName.slice(0, 200) : "document.pdf",
  };
}

export async function POST(req: Request) {
  let input: { pages: string[]; fileName: string };
  try {
    input = await readInput(req);
  } catch (err) {
    return Response.json({ error: err instanceof BadRequest ? err.message : "Invalid request." }, { status: 400 });
  }

  const { jobs, blobs } = getServices();
  const jobId = randomUUID();
  try {
    // The row first, so the worker never sees an upload without a job.
    await jobs.create(newJob(jobId, input.fileName, input.pages.length));
    await blobs.putUpload(jobId, input);
  } catch (err) {
    console.error("[jobs] could not accept upload", err);
    return Response.json({ error: "Could not accept the upload. Please try again." }, { status: 503 });
  }
  return Response.json({ jobId, status: "queued" }, { status: 202, headers: { Location: `/api/jobs/${jobId}` } });
}
