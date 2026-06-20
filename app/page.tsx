"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface Progress {
  phase: "parse" | "boot" | "capture" | "encode" | "done";
  current?: number;
  total?: number;
  message?: string;
}
interface JobState {
  id: string;
  filename: string;
  state: "rendering" | "done" | "error";
  progress: Progress;
  error?: string;
  stage?: { width: number; height: number; duration: number; fps: number };
}

const PHASE_LABEL: Record<Progress["phase"], string> = {
  parse: "Reading bundle…",
  boot: "Loading animation…",
  capture: "Capturing frames",
  encode: "Encoding video",
  done: "Done",
};

export default function Home() {
  const [file, setFile] = useState<File | null>(null);
  const [fps, setFps] = useState(30);
  const [quality, setQuality] = useState(18); // CRF
  const [job, setJob] = useState<JobState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const busy = job?.state === "rendering";

  // Poll job status while rendering.
  useEffect(() => {
    if (!job || job.state !== "rendering") return;
    const t = setInterval(async () => {
      try {
        const res = await fetch(`/api/status?id=${job.id}`);
        if (!res.ok) return;
        setJob(await res.json());
      } catch {
        /* transient */
      }
    }, 500);
    return () => clearInterval(t);
  }, [job]);

  const pickFile = (f: File | null) => {
    setError(null);
    setJob(null);
    if (f && !/\.html?$/i.test(f.name)) {
      setError("Please choose an .html file.");
      return;
    }
    setFile(f);
  };

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    pickFile(e.dataTransfer.files?.[0] ?? null);
  }, []);

  const convert = async () => {
    if (!file) return;
    setError(null);
    const fd = new FormData();
    fd.append("file", file);
    fd.append("fps", String(fps));
    fd.append("crf", String(quality));
    try {
      const res = await fetch("/api/convert", { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Conversion failed.");
        return;
      }
      setJob(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Conversion failed.");
    }
  };

  const pct = (() => {
    const p = job?.progress;
    if (!p) return 0;
    if (p.phase === "done") return 100;
    if (p.phase === "parse") return 2;
    if (p.phase === "boot") return 6;
    if (p.phase === "capture" && p.total) return 8 + (p.current! / p.total) * 72; // 8→80
    if (p.phase === "encode" && p.total) return 80 + (p.current! / p.total) * 20; // 80→100
    return 8;
  })();

  return (
    <main style={{ maxWidth: 620, margin: "0 auto", padding: "64px 24px 80px" }}>
      <h1 style={{ fontSize: 30, fontWeight: 650, margin: "0 0 8px" }}>HTML → Video</h1>
      <p style={{ color: "#9aa3b2", margin: "0 0 32px", lineHeight: 1.5 }}>
        Drop in an exported standalone HTML animation and download it as an MP4 with
        its voiceover baked in.
      </p>

      {/* Dropzone */}
      <div
        onClick={() => !busy && inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        style={{
          border: `2px dashed ${dragging ? "#5b8cff" : "#2a3242"}`,
          background: dragging ? "#121a2e" : "#11141b",
          borderRadius: 14,
          padding: "38px 24px",
          textAlign: "center",
          cursor: busy ? "default" : "pointer",
          transition: "all .15s",
        }}
      >
        <input
          ref={inputRef}
          type="file"
          accept=".html,text/html"
          hidden
          onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
        />
        <div style={{ fontSize: 15 }}>
          {file ? (
            <strong>{file.name}</strong>
          ) : (
            <>
              <span style={{ color: "#cdd3df" }}>Click to choose</span> or drag an{" "}
              <code style={{ color: "#8fb3ff" }}>.html</code> file here
            </>
          )}
        </div>
        {file && (
          <div style={{ color: "#7e8799", fontSize: 13, marginTop: 6 }}>
            {(file.size / 1024 / 1024).toFixed(1)} MB
          </div>
        )}
      </div>

      {/* Options */}
      <div style={{ display: "flex", gap: 16, marginTop: 20, flexWrap: "wrap" }}>
        <label style={fieldStyle}>
          <span style={labelStyle}>Frame rate</span>
          <select
            value={fps}
            disabled={busy}
            onChange={(e) => setFps(Number(e.target.value))}
            style={selectStyle}
          >
            <option value={24}>24 fps</option>
            <option value={30}>30 fps</option>
            <option value={60}>60 fps (slower)</option>
          </select>
        </label>
        <label style={fieldStyle}>
          <span style={labelStyle}>Quality</span>
          <select
            value={quality}
            disabled={busy}
            onChange={(e) => setQuality(Number(e.target.value))}
            style={selectStyle}
          >
            <option value={14}>High</option>
            <option value={18}>Balanced</option>
            <option value={24}>Smaller file</option>
          </select>
        </label>
      </div>

      <button
        onClick={convert}
        disabled={!file || busy}
        style={{
          marginTop: 24,
          width: "100%",
          padding: "14px 0",
          fontSize: 15,
          fontWeight: 600,
          color: "#fff",
          background: !file || busy ? "#2b3344" : "#3b6cff",
          border: "none",
          borderRadius: 10,
          cursor: !file || busy ? "default" : "pointer",
        }}
      >
        {busy ? "Converting…" : "Convert to video"}
      </button>

      {error && (
        <div
          style={{
            marginTop: 20,
            padding: "12px 16px",
            background: "#2a1316",
            border: "1px solid #5c2b2e",
            color: "#ff9a93",
            borderRadius: 10,
            fontSize: 14,
          }}
        >
          {error}
        </div>
      )}

      {job && job.state !== "error" && (
        <div style={{ marginTop: 28 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: "#9aa3b2" }}>
            <span>
              {PHASE_LABEL[job.progress.phase]}
              {job.progress.phase === "capture" && job.progress.total
                ? ` · ${job.progress.current}/${job.progress.total}`
                : ""}
            </span>
            <span>{Math.round(pct)}%</span>
          </div>
          <div
            style={{
              marginTop: 8,
              height: 8,
              background: "#1a202c",
              borderRadius: 6,
              overflow: "hidden",
            }}
          >
            <div
              style={{
                width: `${pct}%`,
                height: "100%",
                background: "linear-gradient(90deg,#3b6cff,#7be0a8)",
                transition: "width .3s ease",
              }}
            />
          </div>

          {job.state === "done" && (
            <div style={{ marginTop: 22 }}>
              <a
                href={`/api/download?id=${job.id}`}
                style={{
                  display: "block",
                  textAlign: "center",
                  padding: "13px 0",
                  background: "#1f8f4e",
                  color: "#fff",
                  fontWeight: 600,
                  borderRadius: 10,
                  textDecoration: "none",
                }}
              >
                ↓ Download MP4
              </a>
              {job.stage && (
                <p style={{ textAlign: "center", color: "#7e8799", fontSize: 12, marginTop: 10 }}>
                  {job.stage.width}×{job.stage.height} · {job.stage.duration}s · {fps} fps
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {job?.state === "error" && (
        <div
          style={{
            marginTop: 20,
            padding: "12px 16px",
            background: "#2a1316",
            border: "1px solid #5c2b2e",
            color: "#ff9a93",
            borderRadius: 10,
            fontSize: 14,
          }}
        >
          {job.error || "Rendering failed."}
        </div>
      )}
    </main>
  );
}

const fieldStyle: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 6, flex: 1, minWidth: 140 };
const labelStyle: React.CSSProperties = { fontSize: 12, color: "#9aa3b2" };
const selectStyle: React.CSSProperties = {
  padding: "10px 12px",
  background: "#11141b",
  color: "#e8eaf0",
  border: "1px solid #2a3242",
  borderRadius: 8,
  fontSize: 14,
};
