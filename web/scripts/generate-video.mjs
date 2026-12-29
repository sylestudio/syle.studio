// Generate immutable AV1/H.264 derivatives for short silent loop clips.
//
// Mirrors the responsive-image pipeline (`core/examples/optimize-static.rs`):
// sources are content-addressed, derivatives land under `public/project-media/`
// behind the 1y immutable nginx header, and a versioned manifest records what
// the pages may reference. Three differences are deliberate:
//
//   * The encoder is ffmpeg, a system binary rather than a pinned Rust crate,
//     so derivative filenames are keyed on the *recipe* (source digest +
//     pipeline version + variant spec) instead of the encoded bytes. The
//     manifest therefore stays byte-reproducible across ffmpeg versions, which
//     CI asserts with `git diff --exit-code`. Immutability holds either way:
//     any change to a source or to the recipe below mints a new URL.
//     That reproducibility is why no entry records the encoded *size*: two
//     ffmpeg builds given the same recipe agree on the filename but not on
//     the byte count, so storing it would make the assert fail on any runner
//     whose encoder differs from the author's.
//   * Posters are ordinary committed stills handled by the image pipeline, not
//     frames pulled out of the video here. The operator picks the frame, and
//     poster bytes keep the deterministic ravif path.
//   * Output lives in the `video/` subdirectory. The Rust optimizer sweeps
//     stale files from the root of `project-media/` only and skips
//     subdirectories, so the two pipelines never delete each other's work.
//
// Clips are mute by contract (`-an`). Anything with audio, or longer than
// MAX_DURATION_SECONDS, belongs in Cloudflare Stream rather than on this origin.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

const PIPELINE_VERSION = 1;
const TARGET_WIDTHS = [960, 1600];
const MAX_FPS = 30;
const MAX_DURATION_SECONDS = 20;
// What one visitor actually pays for the clip: they fetch exactly one
// variant. The AV1 path, which nearly everyone takes, lands far below this —
// the ceiling exists for the less efficient H.264 fallback.
const MAX_VARIANT_BYTES = 2_800_000;
const SOURCE_EXTENSIONS = new Set([".mov", ".mp4", ".m4v", ".mkv", ".webm"]);

// Shared by both encoders: drop audio and every scrap of container metadata so
// the output depends on the pixels alone.
const COMMON_ARGS = [
  "-an",
  "-sn",
  "-dn",
  "-map_metadata", "-1",
  "-map_chapters", "-1",
  "-fflags", "+bitexact",
  "-flags:v", "+bitexact",
  "-pix_fmt", "yuv420p",
];

// Quality is set per format, not shared: AV1 at CRF 42 is visually transparent
// on this kind of footage, while H.264 would need roughly three times the bytes
// to match it, so the fallback is tuned for "plays everywhere" rather than for
// parity with the primary path.
//
// `mime` is what the <source type> advertises. The codecs parameter is not
// decoration: Safari builds that play WebM but lack an AV1 decoder must reject
// the first source and fall through to H.264. Both strings match the encoder
// settings below — AV1 Main 8-bit level 4.0, H.264 High level 4.0 — which
// bound our largest variant (1600px) comfortably.
const FORMATS = [
  {
    format: "webm",
    extension: "webm",
    mime: 'video/webm; codecs="av01.0.08M.08"',
    encoder: "libsvtav1",
    args: ["-c:v", "libsvtav1", "-crf", "42", "-preset", "4", "-g", "48"],
  },
  {
    format: "mp4",
    extension: "mp4",
    mime: 'video/mp4; codecs="avc1.640028"',
    encoder: "libx264",
    args: [
      "-c:v", "libx264",
      "-crf", "30",
      "-preset", "slow",
      "-profile:v", "high",
      "-level", "4.0",
      "-movflags", "+faststart",
    ],
  },
];

const [sourceArg, outputArg, manifestArg] = process.argv.slice(2);
if (!sourceArg || !outputArg || !manifestArg) {
  throw new Error(
    "usage: generate-video.mjs <source-video-dir> <public-output-dir> <manifest.json>",
  );
}
if (!outputArg.split(/[\\/]/).filter(Boolean).slice(-2).join("/").endsWith("project-media/video")) {
  throw new Error("refusing to manage an output directory not named 'project-media/video'");
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const basename = (path) => path.slice(path.lastIndexOf("/") + 1);

const run = (command, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) =>
      reject(
        error.code === "ENOENT"
          ? new Error(
              `${command} is not installed. The clip pipeline needs ffmpeg ` +
                "(macOS: brew install ffmpeg — VPS: apt install ffmpeg).",
            )
          : error,
      ),
    );
    child.on("close", (code) =>
      code === 0
        ? resolve(stdout)
        : reject(new Error(`${command} exited ${code}:\n${stderr.trimEnd()}`)),
    );
  });

const walk = async (directory) => {
  const output = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return output;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    // `_`-prefixed directories hold camera masters: local, gitignored, and
    // never encoded. Only the committed mezzanines beside them are sources.
    if (entry.name.startsWith("_")) continue;
    if (entry.isDirectory()) output.push(...(await walk(path)));
    else if (SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())) output.push(path);
  }
  return output.sort();
};

/** Immutable derivative name: a digest of the recipe, not of the output bytes. */
const variantKey = (sourceSha256, format, width) =>
  sha256(
    JSON.stringify({
      pipelineVersion: PIPELINE_VERSION,
      sourceSha256,
      format: format.format,
      encoder: format.encoder,
      args: [...COMMON_ARGS, ...format.args],
      width,
      maxFps: MAX_FPS,
    }),
  );

const probe = async (path) => {
  const raw = await run("ffprobe", [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height,r_frame_rate:format=duration",
    "-of", "json",
    path,
  ]);
  const parsed = JSON.parse(raw);
  const stream = parsed.streams?.[0];
  if (!stream?.width || !stream?.height) {
    throw new Error(`no decodable video stream in ${path}`);
  }
  const [numerator, denominator] = String(stream.r_frame_rate ?? "0/1").split("/");
  const fps = Number(denominator) > 0 ? Number(numerator) / Number(denominator) : 0;
  return {
    width: stream.width,
    height: stream.height,
    fps,
    durationMs: Math.round(Number(parsed.format?.duration ?? 0) * 1000),
  };
};

// Encode through a temp file and rename, so a derivative that exists under its
// final name is always complete — which is what lets the skip path below trust
// a file it finds on disk.
const encode = async (source, destination, format, width, fps) => {
  const temporary = `${destination}.${randomUUID()}.tmp.${format.extension}`;
  const filters = [`scale=${width}:-2:flags=bicubic`];
  if (fps > MAX_FPS) filters.push(`fps=${MAX_FPS}`);
  try {
    await run("ffmpeg", [
      "-nostdin",
      "-loglevel", "error",
      "-i", source,
      "-vf", filters.join(","),
      ...COMMON_ARGS,
      ...format.args,
      "-f", format.format,
      "-y", temporary,
    ]);
    const { size } = await stat(temporary);
    if (size > MAX_VARIANT_BYTES) {
      throw new Error(
        `derivative exceeds ${MAX_VARIANT_BYTES} bytes (${size}): ${source} @ ${width}px ` +
          `${format.format}. Shorten the clip, drop its frame rate, or move the piece to ` +
          "Cloudflare Stream.",
      );
    }
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
};

// Presence is the completeness test, not size: `encode` renames a temp file
// into place, so a derivative under its final name is always whole.
const variantsOnDisk = async (outputRoot, entry) => {
  if (!entry.variants?.length) return false;
  for (const variant of entry.variants) {
    const stats = await stat(join(outputRoot, basename(variant.path))).catch(() => null);
    if (!stats?.size) return false;
  }
  return true;
};

const writeIfChanged = async (path, bytes) => {
  const existing = await readFile(path).catch(() => null);
  if (existing?.equals(bytes)) return;
  await writeFile(path, bytes);
};

const sources = await walk(sourceArg);
const previous = JSON.parse(await readFile(manifestArg, "utf8").catch(() => "{}"));
const manifest = {};
const expected = new Set();
let encoded = 0;

if (sources.length > 0) await mkdir(outputArg, { recursive: true });

for (const source of sources) {
  const sourceSha256 = sha256(await readFile(source));
  const key = `/video/${relative(sourceArg, source).split(sep).join("/")}`;

  const cached = previous[key];
  if (
    cached?.pipelineVersion === PIPELINE_VERSION &&
    cached.sourceSha256 === sourceSha256 &&
    (await variantsOnDisk(outputArg, cached))
  ) {
    for (const variant of cached.variants) expected.add(basename(variant.path));
    manifest[key] = cached;
    continue;
  }

  const media = await probe(source);
  if (media.durationMs > MAX_DURATION_SECONDS * 1000) {
    throw new Error(
      `${key} runs ${(media.durationMs / 1000).toFixed(1)}s; inline clips are capped at ` +
        `${MAX_DURATION_SECONDS}s. Longer pieces belong in Cloudflare Stream.`,
    );
  }

  // Never upscale: keep the target widths that fit, and always emit at least one.
  const widths = TARGET_WIDTHS.filter((width) => width <= media.width);
  if (widths.length === 0) widths.push(media.width - (media.width % 2));

  const variants = [];
  for (const format of FORMATS) {
    for (const width of widths) {
      const filename = `${variantKey(sourceSha256, format, width)}.${format.extension}`;
      const destination = join(outputArg, filename);
      if (!(await stat(destination).catch(() => null))) {
        await encode(source, destination, format, width, media.fps);
        encoded += 1;
      }
      // Read the geometry back off the derivative instead of deriving it: the
      // scale filter's own rounding is what the browser will lay out.
      const derivative = await probe(destination);
      expected.add(filename);
      variants.push({
        format: format.format,
        mime: format.mime,
        width: derivative.width,
        height: derivative.height,
        path: `/project-media/video/${filename}`,
      });
    }
  }

  manifest[key] = {
    pipelineVersion: PIPELINE_VERSION,
    sourceSha256,
    width: media.width,
    height: media.height,
    durationMs: media.durationMs,
    variants,
  };
}

// Drop derivatives (and any temp file from a crashed run) no entry claims.
for (const entry of await readdir(outputArg, { withFileTypes: true }).catch(() => [])) {
  if (entry.isFile() && !expected.has(entry.name)) await rm(join(outputArg, entry.name));
}

const ordered = Object.fromEntries(
  Object.keys(manifest)
    .sort()
    .map((key) => [key, manifest[key]]),
);
await writeIfChanged(manifestArg, Buffer.from(`${JSON.stringify(ordered, null, 2)}\n`));
console.error(
  `clips: ${sources.length} sources, ${expected.size} immutable derivatives ` +
    `(${encoded} encoded this run)`,
);
