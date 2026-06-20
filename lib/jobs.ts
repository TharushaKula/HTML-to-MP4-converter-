import path from "node:path";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  renderVideo,
  jobWorkDir,
  cleanupWorkDir,
  type Progress,
  type StageConfig,
} from "./render";

export interface Job {
  id: string;
  filename: string;
  state: "rendering" | "done" | "error";
  progress: Progress;
  error?: string;
  outPath?: string;
  stage?: StageConfig;
  createdAt: number;
}

// Persist across dev-mode module reloads by hanging the store off globalThis.
const store: Map<string, Job> =
  (globalThis as any).__html2videoJobs ?? new Map<string, Job>();
(globalThis as any).__html2videoJobs = store;

export function getJob(id: string) {
  return store.get(id);
}

export function publicJob(job: Job) {
  const { id, filename, state, progress, error, stage } = job;
  return { id, filename, state, progress, error, stage };
}

export async function startJob(
  html: string,
  filename: string,
  opts: { fps?: number; crf?: number }
): Promise<Job> {
  const id = randomUUID();
  const workDir = jobWorkDir(id);
  await mkdir(workDir, { recursive: true });
  const outPath = path.join(workDir, "output.mp4");

  const job: Job = {
    id,
    filename,
    state: "rendering",
    progress: { phase: "parse" },
    outPath,
    createdAt: Date.now(),
  };
  store.set(id, job);

  // Fire-and-forget; the client polls /api/status for progress.
  renderVideo({
    html,
    outPath,
    workDir,
    fps: opts.fps,
    crf: opts.crf,
    onProgress: (p) => {
      job.progress = p;
    },
  })
    .then((stage) => {
      job.stage = stage;
      job.state = "done";
      job.progress = { phase: "done" };
    })
    .catch((err: unknown) => {
      job.state = "error";
      job.error = err instanceof Error ? err.message : String(err);
      cleanupWorkDir(id);
    });

  return job;
}
