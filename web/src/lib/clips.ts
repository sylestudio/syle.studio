/** Types and source ordering for the generated clip manifest. */

export interface ClipVariant {
  format: "webm" | "mp4";
  mime: string;
  width: number;
  height: number;
  bytes: number;
  path: string;
}

export interface ClipEntry {
  pipelineVersion: number;
  sourceSha256: string;
  width: number;
  height: number;
  durationMs: number;
  variants: ClipVariant[];
}

export interface ClipSource {
  src: string;
  type: string;
  media?: string;
}

/** Matches the `sizes` breakpoint the photo grid already uses. */
export const CLIP_WIDE_QUERY = "(min-width: 48rem)";

/** AV1 first so capable browsers never download the H.264 fallback. */
const FORMAT_ORDER: ClipVariant["format"][] = ["webm", "mp4"];

/**
 * Order the `<source>` list: per format, the widest variant behind a media
 * query and the narrowest without one.
 *
 * `media` on a `<video>` source is advisory — a browser that ignores it falls
 * on the first entry whose `type` it supports, i.e. the wide AV1, which is
 * correct but heavier. That graceful-either-way ordering is why the narrow
 * variant is listed second rather than gated by a `max-width` query of its own.
 */
export function buildClipSources(
  variants: ClipVariant[],
  wideQuery: string = CLIP_WIDE_QUERY,
): ClipSource[] {
  const sources: ClipSource[] = [];
  for (const format of FORMAT_ORDER) {
    const byWidth = variants
      .filter((variant) => variant.format === format)
      .sort((a, b) => b.width - a.width);
    const widest = byWidth.at(0);
    const narrowest = byWidth.at(-1);
    if (!widest || !narrowest) continue;
    if (widest !== narrowest) {
      sources.push({ src: widest.path, type: widest.mime, media: wideQuery });
    }
    sources.push({ src: narrowest.path, type: narrowest.mime });
  }
  return sources;
}

/** Largest variant — its geometry is what the element reserves to avoid CLS. */
export function clipGeometry(entry: ClipEntry): { width: number; height: number } {
  const widest = [...entry.variants].sort((a, b) => b.width - a.width).at(0);
  return widest
    ? { width: widest.width, height: widest.height }
    : { width: entry.width, height: entry.height };
}
