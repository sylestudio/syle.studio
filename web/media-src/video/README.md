# Clip sources

Short, **silent**, looping clips for inline use on the public site. Anything
with audio, or longer than 20 seconds, does not belong here — `pnpm
video:generate` refuses it, and those pieces go to Cloudflare Stream instead.

These files are committed, exactly like the stills in `../img`, because the
runner re-encodes from them on a cold cache. Commit a **mezzanine**, not the
camera master: H.264, 1080p or 1440p, trimmed to the loop, audio stripped.

```sh
ffmpeg -i master.mov -an -c:v libx264 -crf 18 -preset slow \
  -vf scale=1920:-2 -movflags +faststart loop.mp4
```

A few megabytes per clip keeps the repository sane; the build derives the AV1
and H.264 variants the site actually serves.

## Poster

Every clip needs a poster still committed under `../img`, chosen by hand — the
frame that represents the piece, not whatever frame zero happens to be. The
image pipeline gives it responsive derivatives and a ThumbHash for free, and
`Clip.astro` takes both manifest keys:

```astro
<Clip src="/video/dango/loop.mp4" poster="/img/Dango/loop-poster.jpg" label="…" />
```
