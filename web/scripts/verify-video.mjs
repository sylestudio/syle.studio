// Assert the committed clip manifest still matches the committed sources and
// the derivatives on disk — the gate that lets CI and the fast content rebuild
// skip ffmpeg entirely (see `scripts/generate-video.mjs`).
//
// Unlike the image verifier, a derivative's name is a digest of its encoding
// recipe rather than of its bytes, so the output cannot be re-hashed against
// its own name and this checks only that every claimed derivative is present
// and non-empty. Recording a byte length to compare against would be stricter
// but not portable: it varies with the ffmpeg build (see `generate-video.mjs`).
// The source digest is still verified exactly: a touched clip cannot ship
// without a regenerated manifest.

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceRoot = join(webRoot, "media-src", "video");
const outputRoot = join(webRoot, "public", "project-media", "video");
const manifestPath = join(webRoot, "src", "generated", "static-videos.json");
const sourceExtensions = new Set([".mov", ".mp4", ".m4v", ".mkv", ".webm"]);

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
    else if (sourceExtensions.has(extname(entry.name).toLowerCase())) output.push(path);
  }
  return output;
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const sourceFiles = await walk(sourceRoot);
const expectedKeys = new Set();

for (const sourcePath of sourceFiles) {
  const key = `/video/${relative(sourceRoot, sourcePath).split(sep).join("/")}`;
  expectedKeys.add(key);
  const entry = manifest[key];
  if (!entry) throw new Error(`Missing generated manifest entry: ${key}`);
  if (!Number.isInteger(entry.pipelineVersion) || entry.pipelineVersion < 1) {
    throw new Error(`Missing pipeline version for generated clip: ${key}`);
  }
  if (entry.sourceSha256 !== sha256(await readFile(sourcePath))) {
    throw new Error(`Source changed without regenerating clip derivatives: ${key}`);
  }
  if (!entry.width || !entry.height || !entry.variants?.length) {
    throw new Error(`Incomplete generated manifest entry: ${key}`);
  }
  if (!entry.variants.some((variant) => variant.format === "mp4")) {
    throw new Error(`Clip has no H.264 fallback: ${key}`);
  }
  for (const variant of entry.variants) {
    const prefix = "/project-media/video/";
    if (!variant.path.startsWith(prefix)) {
      throw new Error(`Unsafe generated path for ${key}: ${variant.path}`);
    }
    const filename = variant.path.slice(prefix.length);
    if (!/^[a-f0-9]{64}\.(?:webm|mp4)$/.test(filename)) {
      throw new Error(`Invalid immutable derivative name for ${key}: ${filename}`);
    }
    const stats = await stat(join(outputRoot, filename)).catch(() => null);
    if (!stats) throw new Error(`Generated derivative is missing: ${variant.path}`);
    if (!stats.size) throw new Error(`Generated derivative is empty: ${variant.path}`);
  }
}

for (const key of Object.keys(manifest)) {
  if (!expectedKeys.has(key)) throw new Error(`Stale generated manifest entry: ${key}`);
}

console.log(`Verified ${expectedKeys.size} source clips.`);
