export const dynamic = "force-dynamic";

/** Liveness and readiness probe target. It does not touch AWS, so a brief AWS blip cannot restart the pod. */
export function GET() {
  return Response.json({ ok: true, role: "api" });
}
