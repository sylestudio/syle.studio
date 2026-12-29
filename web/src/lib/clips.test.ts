import { describe, it, expect } from "vitest";
import { buildClipSources, clipGeometry, CLIP_WIDE_QUERY } from "./clips";
import type { ClipEntry, ClipVariant } from "./clips";

const variant = (
  format: ClipVariant["format"],
  width: number,
  path: string,
): ClipVariant => ({
  format,
  mime: format === "webm" ? 'video/webm; codecs="av01.0.08M.08"' : 'video/mp4; codecs="avc1.640028"',
  width,
  height: Math.round(width * 0.5625),
  bytes: width * 400,
  path,
});

describe("buildClipSources", () => {
  const variants = [
    variant("mp4", 960, "/v/h960.mp4"),
    variant("webm", 1600, "/v/a1600.webm"),
    variant("mp4", 1600, "/v/h1600.mp4"),
    variant("webm", 960, "/v/a960.webm"),
  ];

  it("puts AV1 before H.264 and the wide variant behind a media query", () => {
    expect(buildClipSources(variants).map((source) => [source.src, source.media])).toEqual([
      ["/v/a1600.webm", CLIP_WIDE_QUERY],
      ["/v/a960.webm", undefined],
      ["/v/h1600.mp4", CLIP_WIDE_QUERY],
      ["/v/h960.mp4", undefined],
    ]);
  });

  it("emits one unconditional source per format when a clip has a single width", () => {
    const single = [variant("webm", 960, "/v/a.webm"), variant("mp4", 960, "/v/h.mp4")];
    expect(buildClipSources(single)).toEqual([
      { src: "/v/a.webm", type: single[0].mime },
      { src: "/v/h.mp4", type: single[1].mime },
    ]);
  });

  it("skips a format with no variants", () => {
    expect(buildClipSources([variant("mp4", 960, "/v/h.mp4")])).toEqual([
      { src: "/v/h.mp4", type: 'video/mp4; codecs="avc1.640028"' },
    ]);
  });
});

describe("clipGeometry", () => {
  it("reserves the largest variant's box", () => {
    const entry: ClipEntry = {
      pipelineVersion: 1,
      sourceSha256: "x",
      width: 3840,
      height: 2160,
      durationMs: 8000,
      variants: [variant("webm", 960, "/v/a960.webm"), variant("webm", 1600, "/v/a1600.webm")],
    };
    expect(clipGeometry(entry)).toEqual({ width: 1600, height: 900 });
  });
});
