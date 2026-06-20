import { NextRequest, NextResponse } from "next/server";
import { startJob, publicJob } from "@/lib/jobs";

export const runtime = "nodejs";
export const maxDuration = 600;

export async function POST(req: NextRequest) {
  try {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "No file uploaded." }, { status: 400 });
    }

    const html = await file.text();
    if (!/__bundler\/manifest/.test(html)) {
      return NextResponse.json(
        { error: "This doesn't look like an exported standalone video HTML." },
        { status: 400 }
      );
    }

    const fps = clampInt(form.get("fps"), 24, 60, 30);
    const crf = clampInt(form.get("crf"), 14, 32, 18);

    const job = await startJob(html, file.name, { fps, crf });
    return NextResponse.json(publicJob(job));
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to start conversion.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

function clampInt(v: FormDataEntryValue | null, min: number, max: number, dflt: number) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}
