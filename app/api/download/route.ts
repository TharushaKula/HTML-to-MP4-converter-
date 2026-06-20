import { NextRequest } from "next/server";
import { stat, readFile } from "node:fs/promises";
import { getJob } from "@/lib/jobs";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return new Response("Missing id.", { status: 400 });

  const job = getJob(id);
  if (!job || job.state !== "done" || !job.outPath) {
    return new Response("Video not ready.", { status: 404 });
  }

  try {
    await stat(job.outPath);
  } catch {
    return new Response("Video file missing.", { status: 404 });
  }

  const data = await readFile(job.outPath);
  const base = job.filename.replace(/\.html?$/i, "") || "video";
  return new Response(new Uint8Array(data), {
    headers: {
      "Content-Type": "video/mp4",
      "Content-Length": String(data.length),
      "Content-Disposition": `attachment; filename="${base}.mp4"`,
    },
  });
}
