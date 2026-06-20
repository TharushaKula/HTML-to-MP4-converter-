import { gunzipSync } from "node:zlib";

/**
 * Parsing for the "bundled page" format produced by the standalone exporter.
 *
 * The HTML carries three inline <script> blocks:
 *   - __bundler/manifest      : { uuid: { mime, compressed, data(base64) } }
 *   - __bundler/ext_resources : [{ id, uuid }]   (named assets, e.g. "voiceover")
 *   - __bundler/template      : JSON-encoded HTML string for the real page
 *
 * The real page is a React animation built on a custom <Stage> component:
 *   <Stage width={1080} height={1920} duration={26.4} ...>
 * with a fixed design frame-rate (`const fps = 60`). We dig those numbers out
 * of the (gzip-compressed) component JS so the renderer knows the canvas size,
 * clip length and native fps without hard-coding this one video.
 */

export interface ManifestEntry {
  mime: string;
  compressed: boolean;
  data: string; // base64
}

export interface StageConfig {
  width: number;
  height: number;
  /** Seconds, or null when it couldn't be read from the source (use audio instead). */
  duration: number | null;
  fps: number;
}

export interface ParsedBundle {
  /** Raw bytes of the voiceover track, if the bundle has one. */
  audio: { bytes: Buffer; mime: string } | null;
  stage: StageConfig;
}

function extractScript(html: string, type: string): string | null {
  // Tolerant of attribute order / whitespace around the type attribute.
  const re = new RegExp(
    `<script[^>]*type=["']${type.replace("/", "\\/")}["'][^>]*>([\\s\\S]*?)<\\/script>`,
    "i"
  );
  const m = html.match(re);
  return m ? m[1].trim() : null;
}

function decodeAsset(entry: ManifestEntry): Buffer {
  const raw = Buffer.from(entry.data, "base64");
  return entry.compressed ? gunzipSync(raw) : raw;
}

function num(re: RegExp, src: string): number | null {
  const m = src.match(re);
  return m ? Number(m[1]) : null;
}

/**
 * Pull the <Stage .../> props and the design fps out of the component source.
 *
 * These are only *hints*: the renderer reads the real canvas size from the live
 * DOM and the real length from the voiceover, so a wrong/missing value here is
 * not fatal. Crucially we scan from the Stage element across nested braces
 * (the old `{ ... }` capture stopped at the first `}`, so any object-valued prop
 * sitting before `duration:` made it silently fall back to one fixed number).
 *
 * `duration` is null when it isn't a plain literal (e.g. computed from audio).
 */
function detectStageConfig(jsSources: string[]): StageConfig {
  const all = jsSources.join("\n");

  // From the Stage element (createElement(Stage, {…} or <Stage …>) scan ahead,
  // crossing nested braces, for each prop. `[:=]\s*\{?` accepts both object
  // syntax (`duration: 26.4`) and JSX (`duration={26.4}`).
  const fromStage = (prop: string) =>
    num(
      new RegExp(
        `(?:Stage\\s*,\\s*\\{|<Stage\\b)[\\s\\S]{0,1200}?\\b${prop}\\s*[:=]\\s*\\{?\\s*(\\d+(?:\\.\\d+)?)`
      ),
      all
    );

  const width = fromStage("width") ?? 1920;
  const height = fromStage("height") ?? 1080;
  const duration = fromStage("duration"); // null if not a literal → use audio
  const fps = num(/\bfps\s*=\s*(\d+)/, all) ?? 60;

  return { width, height, duration, fps };
}

export function parseBundle(html: string): ParsedBundle {
  const manifestRaw = extractScript(html, "__bundler/manifest");
  const templateRaw = extractScript(html, "__bundler/template");
  if (!manifestRaw || !templateRaw) {
    throw new Error(
      "This file is not a recognized bundled page (missing manifest/template). " +
        "Upload an exported standalone HTML video."
    );
  }

  const manifest: Record<string, ManifestEntry> = JSON.parse(manifestRaw);
  const extRaw = extractScript(html, "__bundler/ext_resources");
  const ext: { id: string; uuid: string }[] = extRaw ? JSON.parse(extRaw) : [];

  // --- audio ---------------------------------------------------------------
  // Prefer the resource explicitly named "voiceover"; else fall back to the
  // first audio/* asset in the manifest.
  let audio: ParsedBundle["audio"] = null;
  const namedAudio = ext.find((e) => /voice|audio/i.test(e.id))?.uuid;
  const audioUuid =
    (namedAudio && manifest[namedAudio]?.mime.startsWith("audio/") && namedAudio) ||
    Object.keys(manifest).find((u) => manifest[u].mime.startsWith("audio/"));
  if (audioUuid) {
    audio = { bytes: decodeAsset(manifest[audioUuid]), mime: manifest[audioUuid].mime };
  }

  // --- Stage config from the component JS ----------------------------------
  const jsSources = Object.values(manifest)
    .filter((e) => /javascript/i.test(e.mime))
    .map((e) => decodeAsset(e).toString("utf8"));
  const stage = detectStageConfig(jsSources);

  return { audio, stage };
}
