# Vendored third-party code

| Path | Package | Version | License |
| --- | --- | --- | --- |
| `mediabunny.min.js` (published as `mediabunny.min.mjs`; renamed so every static host serves it as JavaScript) | [mediabunny](https://github.com/Vanilagy/mediabunny) | 1.66.5 | MPL-2.0 (see `MEDIABUNNY-LICENSE.txt`) |
| `ffmpeg/*.js` | [@ffmpeg/ffmpeg](https://github.com/ffmpegwasm/ffmpeg.wasm) (ESM build) | 0.12.15 | MIT (see `ffmpeg/LICENSE`) |

These files are unmodified copies of the published npm packages. They are served from the same origin so that module workers load without cross-origin restrictions.

The FFmpeg WebAssembly core (`@ffmpeg/core-mt` 0.12.10, GPL-2.0-or-later because it bundles libx265) is not vendored. It is downloaded at runtime from jsDelivr or unpkg only when the CPU engine is used.

See [THIRD_PARTY_LICENSES.md](../../THIRD_PARTY_LICENSES.md) for the full notice.
