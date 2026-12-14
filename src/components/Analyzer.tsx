"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { extractPages, openPdf } from "@/lib/pdf-client";
import type { TriageReport } from "@/lib/types";
import { Footer, Header } from "./Chrome";
import { EvidenceContext, type EvidenceTarget } from "./evidence-context";
import { EvidenceViewer } from "./EvidenceViewer";
import { Landing } from "./Landing";
import { Report } from "./Report";
import { STAGE_ORDER, Working, type StageKey } from "./Working";

interface WorkingPhase {
  name: "working";
  file: string;
  /** What the animation shows. It trails `target` so every stage is on screen long enough to read. */
  shown: StageKey;
  /** What has actually happened so far. */
  target: StageKey;
  total: number;
  readPages: number;
  messages: Partial<Record<StageKey, string>>;
  startedAt: number;
  /** When `shown` last changed. */
  shownAt: number;
  result: TriageReport | null;
}

type Phase =
  | { name: "idle" }
  | WorkingPhase
  | { name: "done"; report: TriageReport }
  | { name: "error"; message: string };

const MAX_FILE_BYTES = 50 * 1024 * 1024;

interface JobView {
  status: "queued" | "processing" | "done" | "failed";
  stage: string | null;
  attempts: number;
  messages?: Record<string, string>;
  error: string | null;
  report: TriageReport | null;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const id = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(id);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

/** Least time each stage stays on screen once the next one is ready. The check is quick but worth seeing. */
const DWELL: Record<StageKey, number> = { read: 250, extract: 350, verify: 2300, judge: 700, done: 900 };

export function Analyzer() {
  const [phase, setPhase] = useState<Phase>({ name: "idle" });
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [target, setTarget] = useState<{ key: number; value: EvidenceTarget } | null>(null);
  const openCount = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const update = useCallback((patch: (p: WorkingPhase) => Partial<WorkingPhase>) => {
    setPhase((p) => (p.name === "working" ? { ...p, ...patch(p) } : p));
  }, []);

  const advanceTo = useCallback(
    (stage: StageKey, message?: string) =>
      update((p) => ({
        target: STAGE_ORDER.indexOf(stage) > STAGE_ORDER.indexOf(p.target) ? stage : p.target,
        messages: message ? { ...p.messages, [stage]: message } : p.messages,
      })),
    [update],
  );

  // Walk the animation forward one stage at a time, then open the report.
  useEffect(() => {
    if (phase.name !== "working") return;
    const at = STAGE_ORDER.indexOf(phase.shown);
    const goal = STAGE_ORDER.indexOf(phase.target);
    const quick = phase.result?.cached === true;

    if (at < goal) {
      const id = setTimeout(
        () =>
          setPhase((p) =>
            p.name === "working"
              ? { ...p, shown: STAGE_ORDER[STAGE_ORDER.indexOf(p.shown) + 1], shownAt: Date.now() }
              : p,
          ),
        quick ? 120 : DWELL[phase.shown],
      );
      return () => clearTimeout(id);
    }
    if (phase.shown === "done" && phase.result) {
      const report = phase.result;
      const id = setTimeout(() => setPhase({ name: "done", report }), quick ? 250 : DWELL.done);
      return () => clearTimeout(id);
    }
  }, [phase]);

  const run = useCallback(
    async (file: File) => {
      if (!file.name.toLowerCase().endsWith(".pdf") && file.type !== "application/pdf") {
        setPhase({ name: "error", message: "Please choose a PDF file." });
        return;
      }
      if (file.size > MAX_FILE_BYTES) {
        setPhase({ name: "error", message: "That file is over 50 MB. Try a smaller RFP." });
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setTarget(null);
      setPdf(null);
      setPhase({
        name: "working",
        file: file.name,
        shown: "read",
        target: "read",
        total: 0,
        readPages: 0,
        messages: {},
        startedAt: Date.now(),
        shownAt: Date.now(),
        result: null,
      });

      try {
        const doc = await openPdf(file);
        update(() => ({ total: doc.numPages }));
        const pages = await extractPages(doc, (n, total) => update(() => ({ readPages: n, total })));
        setPdf(doc);
        advanceTo("extract");

        const submit = await fetch("/api/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileName: file.name, pages }),
          signal: controller.signal,
        });
        if (!submit.ok) {
          const data = (await submit.json().catch(() => null)) as { error?: string } | null;
          throw new Error(data?.error ?? `Request failed (${submit.status})`);
        }
        const { jobId } = (await submit.json()) as { jobId: string };
        advanceTo("extract", "Waiting in the queue for a free worker...");

        // The analysis runs on a worker behind a queue; poll until it reports back.
        let failures = 0;
        for (;;) {
          await sleep(1500, controller.signal);
          let job: JobView;
          try {
            const res = await fetch(`/api/jobs/${jobId}`, { cache: "no-store", signal: controller.signal });
            if (!res.ok) throw new Error(`Status check failed (${res.status})`);
            job = (await res.json()) as JobView;
            failures = 0;
          } catch (err) {
            if ((err as Error).name === "AbortError") throw err;
            if (++failures >= 8) throw new Error("Lost contact with the server. Please try again.");
            continue;
          }
          if (job.status === "failed") throw new Error(job.error ?? "The analysis failed. Please try again.");
          if (job.status === "done" && job.report) {
            update((p) => ({ result: job.report as TriageReport, target: "done", messages: p.messages }));
            break;
          }
          const stage = (job.status === "queued" ? "extract" : job.stage ?? "extract") as StageKey;
          if (STAGE_ORDER.includes(stage)) {
            advanceTo(
              stage,
              job.status === "queued" && job.attempts === 0
                ? "Waiting in the queue for a free worker..."
                : job.messages?.[stage],
            );
          }
        }
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        setPhase({
          name: "error",
          message: err instanceof Error ? err.message : "Something went wrong reading that file.",
        });
      }
    },
    [advanceTo, update],
  );

  const reset = () => {
    abortRef.current?.abort();
    setPhase({ name: "idle" });
    setPdf(null);
    setTarget(null);
  };

  const report = phase.name === "done" ? phase.report : null;

  return (
    <EvidenceContext.Provider
      value={{
        open: (value) => {
          openCount.current += 1;
          setTarget({ key: openCount.current, value });
        },
      }}
    >
      <div className="flex min-h-screen flex-col">
        <Header
          onNew={phase.name === "idle" || phase.name === "error" ? undefined : reset}
          busy={phase.name === "working"}
        />

        {phase.name === "idle" || phase.name === "error" ? (
          <Landing onFile={(f) => void run(f)} error={phase.name === "error" ? phase.message : null} />
        ) : null}

        {phase.name === "working" ? (
          <Working
            stage={phase.shown}
            fileName={phase.file}
            total={phase.total}
            readPages={phase.readPages}
            messages={phase.messages}
            startedAt={phase.startedAt}
            stageSince={phase.shownAt}
          />
        ) : null}

        {report ? (
          <main className="frame pb-20 pt-4 sm:pt-5">
            <Report report={report} />
          </main>
        ) : null}

        <div className="flex-1" />
        <Footer />
      </div>

      {target ? (
        <EvidenceViewer
          key={target.key}
          pdf={pdf}
          pageCount={report?.page_count ?? 0}
          target={target.value}
          onClose={() => setTarget(null)}
        />
      ) : null}
    </EvidenceContext.Provider>
  );
}
