# Third-party licenses

HDR Patcher uses the open-source components below. Each remains under its own license; the full license texts are included in this repository where the component is redistributed here.

| Component | Version | License | How it is used | License text |
| --- | --- | --- | --- | --- |
| [Mediabunny](https://github.com/Vanilagy/mediabunny) | 1.66.5 | MPL-2.0 | Redistributed, unmodified, as `js/vendor/mediabunny.min.js`. Demuxing, decoding and MP4 muxing on the hardware engine. | [js/vendor/MEDIABUNNY-LICENSE.txt](./js/vendor/MEDIABUNNY-LICENSE.txt) |
| [@ffmpeg/ffmpeg](https://github.com/ffmpegwasm/ffmpeg.wasm) (ffmpeg.wasm) | 0.12.15 | MIT | Redistributed, unmodified, in `js/vendor/ffmpeg/`. Loads and controls the FFmpeg WebAssembly core. | [js/vendor/ffmpeg/LICENSE](./js/vendor/ffmpeg/LICENSE) |
| [@ffmpeg/core-mt](https://github.com/ffmpegwasm/ffmpeg.wasm) (FFmpeg compiled to WebAssembly, including libx265) | 0.12.10 | GPL-2.0-or-later | **Not redistributed by this site.** Downloaded by the visitor's browser at runtime from jsDelivr or unpkg (the npm package), only when the CPU engine is used. | [GPL-2.0](https://www.gnu.org/licenses/old-licenses/gpl-2.0.html) |

## Notes

### Mediabunny (MPL-2.0)

Copyright © Vanilagy and Mediabunny contributors. The file is the unmodified `dist/bundles/mediabunny.min.mjs` from the npm package `mediabunny@1.66.5`, renamed to `.js` so static hosts serve it as JavaScript. Its source code is available at https://github.com/Vanilagy/mediabunny. MPL-2.0 is a file-level copyleft: it applies to that file only, not to the rest of this site.

### ffmpeg.wasm (MIT)

Copyright (c) 2019 Jerome Wu. The files in `js/vendor/ffmpeg/` are the unmodified ESM build (`dist/esm`) of the npm package `@ffmpeg/ffmpeg@0.12.15`.

### FFmpeg WebAssembly core (GPL-2.0-or-later)

`@ffmpeg/core-mt` bundles [FFmpeg](https://ffmpeg.org) and third-party libraries such as [x265](https://www.videolan.org/developers/x265.html) (GPL-2.0). Because x265 is GPL-licensed, the build as a whole is GPL-2.0-or-later. Source code and build scripts are at https://github.com/ffmpegwasm/ffmpeg.wasm. This site does not host or modify the core; it is loaded from a public CDN and runs in a separate Web Worker.

FFmpeg is a trademark of Fabrice Bellard, originator of the FFmpeg project. x265 is a trademark of MulticoreWare, Inc.

## Not third-party code

- Browser features such as WebCodecs, WebGL2, WebAssembly and service workers are provided by the visitor's browser. No library is bundled for them.
- The HDR color conversion (shader and 3D LUT), the HEVC SPS/VUI rewriter and the cross-origin-isolation service worker are this project's own code. They implement public standards (ITU-R BT.709, BT.1886 and BT.2020, SMPTE ST 2084, ITU-T H.265).
- HEVC encoding is performed by the browser's or operating system's encoder on the hardware engine and by x265 on the CPU engine. HEVC is covered by patents that are licensed separately from these software licenses.
