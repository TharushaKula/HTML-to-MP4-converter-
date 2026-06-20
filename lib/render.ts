import { spawn } from "node:child_process";
import { mkdir, writeFile, rm, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import puppeteer from "puppeteer-core";
import { findChrome } from "./chrome";
import { parseBundle, type StageConfig } from "./bundle";
export type { StageConfig } from "./bundle";

export type Phase = "parse" | "boot" | "capture" | "encode" | "done";
export interface Progress {
  phase: Phase;
  current?: number;
  total?: number;
  message?: string;
}
export type ProgressFn = (p: Progress) => void;

export interface RenderOptions {
  html: string;
  outPath: string;
  workDir: string;
  /** Capture frame-rate. Lower = faster render / smaller file. */
  fps?: number;
  /** x264 CRF: lower = higher quality / bigger. 18 ≈ visually lossless. */
  crf?: number;
  onProgress?: ProgressFn;
  signal?: AbortSignal;
}

const pad = (n: number) => String(n).padStart(5, "0");

/**
 * Injected before any page script runs. Virtualizes EVERY clock the animation
 * might read — the requestAnimationFrame timestamp, performance.now() and
 * Date.now() — all driven by one `virtualNow` we advance per frame. The page
 * then can't tell time is passing on its own: it only moves when we call
 * __capTick(ts). Feeding ts = frameIndex * 1000/fps makes every frame perfectly
 * reproducible, no matter which time source the animation uses, and immune to
 * headless Chrome's unreliable real frame production.
 *
 * We deliberately do NOT touch setTimeout/setInterval: real timers keep the
 * bundle's async unpack, font loading, fetch and React's commit working on wall
 * time, while animation *time* is fully under our control.
 *
 * We also wipe localStorage — the Stage persists/restores its playhead there,
 * which would otherwise start a render partway through the timeline.
 *
 * Caveats:
 *  - page.waitForFunction must poll on an interval, NOT the default 'raf'
 *    policy, or it deadlocks waiting on a rAF that never auto-fires.
 *  - performance.now() is frozen at 0 during boot; React's scheduler tolerates
 *    this (it just stops time-slicing), and nothing here busy-waits on it.
 */
const CLOCK_SHIM = `(() => {
  try { localStorage.clear(); } catch (e) {}
  let virtualNow = 0, nextId = 1;
  const q = new Map();
  const dateBase = Date.now();
  try { performance.now = () => virtualNow; } catch (e) {}
  try { Date.now = () => dateBase + virtualNow; } catch (e) {}
  window.requestAnimationFrame = (cb) => { const id = nextId++; q.set(id, cb); return id; };
  window.cancelAnimationFrame = (id) => { q.delete(id); };
  window.__capPending = () => q.size;
  window.__capTick = async (ts) => {
    virtualNow = ts;
    // Run exactly the callbacks queued right now; ones they re-schedule wait
    // for the next tick (this keeps it to one clock step per frame).
    const snapshot = [...q.entries()];
    for (const [id, cb] of snapshot) { q.delete(id); try { cb(ts); } catch (e) {} }
    // Let React flush its commit (it schedules via microtask / real timers,
    // which we left untouched) so the DOM reflects this frame before capture.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // Also pin any CSS / Web-Animations to virtual time, so motion driven by
    // @keyframes or element.animate() advances deterministically too (and never
    // freezes from us disabling it). Done after commit so just-added ones count.
    try {
      document.getAnimations().forEach((a) => {
        try { a.pause(); a.currentTime = ts; } catch (e) {}
      });
    } catch (e) {}
  };
})();`;

/**
 * Find the animation canvas in the LIVE DOM (don't trust source regex for size).
 * The <Stage> renders its frame into a div with an explicit pixel width/height;
 * the real canvas is the largest such div. Returns its true size, or null.
 *
 * `probe: true` only measures (used before we resize the viewport to match).
 * Otherwise it also snaps the canvas to 1:1 at 0,0 and freezes CSS easing so
 * every captured frame reflects exactly the JS clock value.
 */
function detectCanvas(probe: boolean) {
  const isPx = (v: string) => /^\d+(\.\d+)?px$/.test(v);
  const cands = [...document.querySelectorAll<HTMLElement>("div")].filter(
    (d) => isPx(d.style.width) && isPx(d.style.height)
  );
  if (!cands.length) return null;
  cands.sort(
    (a, b) =>
      parseFloat(b.style.width) * parseFloat(b.style.height) -
      parseFloat(a.style.width) * parseFloat(a.style.height)
  );
  const canvas = cands[0];
  const width = Math.round(parseFloat(canvas.style.width));
  const height = Math.round(parseFloat(canvas.style.height));
  if (probe) return { width, height };

  // Kill the auto-scale / centering so we capture at 1:1, pinned to 0,0.
  Object.assign(canvas.style, {
    transform: "none",
    position: "fixed",
    top: "0",
    left: "0",
    margin: "0",
    zIndex: "2147483647",
    boxShadow: "none",
  });

  // Isolate the canvas: hide every sibling along the path from the canvas up to
  // <body>. This removes the Stage's playback/scrubber chrome (a flex sibling
  // "below the canvas") and any loader overlays, leaving only the frame itself —
  // without touching React's tree (display:none is a prop React doesn't manage
  // here, so it survives the per-frame re-renders).
  let node: HTMLElement = canvas;
  while (node.parentElement && node !== document.body) {
    const parent = node.parentElement;
    for (const sib of Array.from(parent.children)) {
      if (sib !== node) (sib as HTMLElement).style.display = "none";
    }
    node = parent;
  }

  // Disable CSS *transitions* only (they'd lag behind JS-set inline styles).
  // CSS *animations* are left intact but pinned to virtual time in __capTick.
  const style = document.createElement("style");
  style.textContent =
    "*{transition:none!important}" +
    "html,body{margin:0!important;padding:0!important;overflow:hidden!important;background:#000!important}";
  document.head.appendChild(style);
  return { width, height };
}

/** Probe the voiceover's real length so the video matches it (not a guess). */
function ffprobeDuration(file: string): Promise<number> {
  return new Promise((resolve) => {
    const bin = process.env.FFPROBE_PATH || "ffprobe";
    const proc = spawn(bin, [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      file,
    ]);
    let out = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.on("error", () => resolve(0));
    proc.on("close", () => {
      const n = parseFloat(out.trim());
      resolve(Number.isFinite(n) ? n : 0);
    });
  });
}

function ffmpeg(args: string[], onLine?: (line: string) => void, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const bin = process.env.FFMPEG_PATH || "ffmpeg";
    const proc = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (d: string) => {
      stderr += d;
      if (onLine) d.split(/[\r\n]+/).forEach((l) => l && onLine(l));
    });
    signal?.addEventListener("abort", () => proc.kill("SIGKILL"));
    proc.on("error", reject);
    proc.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`ffmpeg exited ${code}\n${stderr.slice(-1500)}`))
    );
  });
}

export async function renderVideo(opts: RenderOptions): Promise<StageConfig> {
  const { html, outPath, workDir, onProgress, signal } = opts;
  const progress: ProgressFn = onProgress ?? (() => {});
  const throwIfAborted = () => {
    if (signal?.aborted) throw new Error("Render cancelled");
  };

  progress({ phase: "parse", message: "Reading bundle" });
  const { audio, stage } = parseBundle(html);
  const fps = opts.fps ?? Math.min(stage.fps || 30, 30);
  const crf = opts.crf ?? 18;

  const framesDir = path.join(workDir, "frames");
  await mkdir(framesDir, { recursive: true });
  const pageFile = path.join(workDir, "page.html");
  await writeFile(pageFile, html, "utf8");

  // Write the voiceover up front so we can read its TRUE length. The animation
  // is locked to the voiceover, so the audio is the most reliable source for the
  // video length — far better than guessing from the source.
  let audioFile: string | null = null;
  let audioDuration = 0;
  if (audio) {
    const ext = audio.mime.includes("mpeg") ? "mp3" : audio.mime.split("/")[1] || "mp3";
    audioFile = path.join(workDir, `voiceover.${ext}`);
    await writeFile(audioFile, audio.bytes);
    audioDuration = await ffprobeDuration(audioFile);
  }

  // Length = the longer of voiceover and Stage timeline, so nothing is cut off
  // (a longer voiceover just loops the visuals, exactly as the live page does).
  // Never silently fall back to a fixed number.
  const duration = Math.max(audioDuration, stage.duration ?? 0);
  if (!duration || !Number.isFinite(duration)) {
    throw new Error(
      "Couldn't determine the video length — no voiceover track and no readable " +
        "duration in the animation source."
    );
  }
  const MAX_FRAMES = 60 * 60 * 10; // ~10 min at 60fps, runaway guard
  const totalFrames = Math.min(MAX_FRAMES, Math.max(1, Math.round(duration * fps)));

  // Real canvas size is read from the live DOM below; these are just the initial
  // viewport hint.
  let width = stage.width || 1920;
  let height = stage.height || 1080;

  progress({ phase: "boot", message: "Launching browser" });
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
    protocolTimeout: 180_000,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--force-color-profile=srgb",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.evaluateOnNewDocument(CLOCK_SHIM);

    await page.goto("file://" + pageFile, { waitUntil: "networkidle0", timeout: 120_000 });

    // Wait for the animation to mount — i.e. for the pixel-sized canvas div to
    // appear — then for fonts to settle.
    // polling:250 (interval), NOT the default 'raf': our rAF queue never
    // auto-fires, so raf-based polling would deadlock here.
    progress({ phase: "boot", message: "Waiting for animation to load" });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll("div")].some((d) => {
          const s = (d as HTMLElement).style;
          return /^\d+(\.\d+)?px$/.test(s.width) && /^\d+(\.\d+)?px$/.test(s.height);
        }),
      { timeout: 60_000, polling: 250 }
    );
    await page.evaluate(() => (document as any).fonts?.ready);

    // Read the real canvas size from the DOM, resize the viewport to match, let
    // the resize-driven re-render settle, THEN pin the canvas to 1:1 (so React's
    // scale transform isn't re-applied over ours on subsequent frames).
    const probe = await page.evaluate(detectCanvas, true);
    if (!probe) throw new Error("Could not locate the animation canvas to capture.");
    width = probe.width;
    height = probe.height;
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.evaluate(() => new Promise((r) => setTimeout(r, 60)));
    if (!(await page.evaluate(detectCanvas, false)))
      throw new Error("Could not prepare the animation canvas.");

    // Pick how we drive the timeline:
    //  • SEEK mode — newer exports expose window.__seek(t) for direct, frame-exact
    //    positioning. Most reliable; no playback needed. (Docker/MCP-style.)
    //  • PUMP mode — older exports drive a rAF step loop gated by a `playing`
    //    flag; we feed our virtual clock. We must first get it playing.
    const hasSeek = await page.evaluate(() => typeof (window as any).__seek === "function");

    if (!hasSeek) {
      // Start playback if it isn't already (pending rAF > 0 means the step loop
      // is live). Try Space, then a click on the canvas — different exports use
      // one or the other — re-checking between so we never toggle twice and pause
      // an autoplaying one.
      const running = async () => (await page.evaluate(() => (window as any).__capPending())) > 0;
      if (!(await running())) {
        await page.evaluate(() =>
          window.dispatchEvent(
            new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true })
          )
        );
        await page.evaluate(() => new Promise((r) => setTimeout(r, 150)));
      }
      if (!(await running())) {
        await page.mouse.click(Math.floor(width / 2), Math.floor(height / 2));
        await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
      }
    }

    // Walk the timeline frame by frame. flushFrame() applies a frame's time and
    // lets React commit before we screenshot; the WAAPI pin keeps any CSS /
    // element.animate() motion in lockstep too.
    progress({ phase: "capture", current: 0, total: totalFrames });
    const frameMs = 1000 / fps;
    for (let i = 0; i < totalFrames; i++) {
      throwIfAborted();
      if (hasSeek) {
        await page.evaluate(async (t: number) => {
          (window as any).__seek(t);
          await new Promise((r) => setTimeout(r, 0));
          await new Promise((r) => setTimeout(r, 0));
          try {
            (document as any).getAnimations?.().forEach((a: any) => {
              try { a.pause(); a.currentTime = t * 1000; } catch (e) {}
            });
          } catch (e) {}
        }, i / fps);
      } else {
        await page.evaluate((ts: number) => (window as any).__capTick(ts), i * frameMs);
      }
      await page.screenshot({
        path: path.join(framesDir, `frame-${pad(i)}.png`) as `${string}.png`,
        clip: { x: 0, y: 0, width, height },
        optimizeForSpeed: true,
      });
      if (i % 10 === 0 || i === totalFrames - 1)
        progress({ phase: "capture", current: i + 1, total: totalFrames });
    }
  } finally {
    await browser.close();
  }

  // --- sanity: did the visuals actually move? ------------------------------
  // If several frames spread across the timeline are byte-identical, the page's
  // clock never advanced (e.g. an animation driven by some time source we don't
  // control, or that never started). Fail loudly instead of shipping a video
  // that's silently frozen under the voiceover.
  if (totalFrames >= 4) {
    const idxs = [...new Set([
      0,
      Math.floor(totalFrames / 3),
      Math.floor((2 * totalFrames) / 3),
      totalFrames - 1,
    ])];
    const bufs = await Promise.all(
      idxs.map((i) => readFile(path.join(framesDir, `frame-${pad(i)}.png`)))
    );
    if (bufs.every((b) => b.equals(bufs[0]))) {
      throw new Error(
        "The animation didn't advance — every captured frame is identical, so " +
          "the video would be frozen under the voiceover. This animation may " +
          "drive its timeline in a way this tool can't control yet; please share " +
          "the file so it can be supported."
      );
    }
  }

  // --- mux frames + voiceover into an MP4 ----------------------------------
  throwIfAborted();
  progress({ phase: "encode", message: "Encoding video" });

  // The voiceover file was already written (and probed) before capture.
  const args = ["-y", "-framerate", String(fps), "-start_number", "0", "-i",
    path.join(framesDir, "frame-%05d.png")];
  if (audioFile) args.push("-i", audioFile);

  args.push(
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-preset", "medium",
    "-crf", String(crf),
    "-movflags", "+faststart"
  );
  // No -shortest: the frame count already spans the full duration, so we keep
  // the whole video even if the voiceover happens to be a touch shorter.
  if (audioFile) args.push("-c:a", "aac", "-b:a", "192k");
  args.push(outPath);

  await ffmpeg(
    args,
    (line) => {
      const m = line.match(/frame=\s*(\d+)/);
      if (m) progress({ phase: "encode", current: Number(m[1]), total: totalFrames });
    },
    signal
  );

  // Reclaim the frame PNGs (can be hundreds of MB); keep only the output mp4.
  await rm(framesDir, { recursive: true, force: true }).catch(() => {});

  progress({ phase: "done" });
  // Report the values actually used (real canvas size + resolved length).
  return { width, height, duration, fps };
}

/** Convenience: render to a job dir under the OS temp folder. */
export function jobWorkDir(jobId: string) {
  return path.join(os.tmpdir(), "html2video", jobId);
}
export async function cleanupWorkDir(jobId: string) {
  await rm(jobWorkDir(jobId), { recursive: true, force: true }).catch(() => {});
}
