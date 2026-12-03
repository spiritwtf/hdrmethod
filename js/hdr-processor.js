// Compatibility path: FFmpeg.wasm (zscale + libx265). Used when the browser
// has no hardware HEVC Main 10 encoder or cannot decode the source itself.

import {
  ConversionCanceledError,
  MAX_FFMPEG_INPUT_BYTES,
  getHDR10OutputDimensions,
  peakNitsFor,
  throwIfAborted,
} from "./hdr-common.js";
import {
  getFFmpeg,
  mountInputFile,
  releaseInputFile,
  terminateFFmpeg,
} from "./ffmpeg.js";
import { buildHDRCube } from "./hdr-lut.js";

export { getHDR10OutputDimensions };

const MAX_LOG_LINES = 80;
const MAX_COPY_BYTES = 512 * 1024 * 1024;
const STALL_TIMEOUT_MS = 90_000;
const MP4_COPY_AUDIO_CODECS = new Set(["aac", "mp3", "alac", "ac3", "eac3"]);
const SD_MATRICES = new Set(["bt470bg", "smpte170m"]);

export async function verifyHDR10Output(ffmpeg, outputName) {
  const verificationFile = "hdr-verify.json";
  let outputMetadata;
  try {
    await ffmpeg.ffprobe([
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=codec_name,profile,pix_fmt,bits_per_raw_sample,color_primaries,color_transfer,color_space,color_range",
      "-print_format", "json",
      outputName,
      "-o", verificationFile,
    ]);
    outputMetadata = JSON.parse(new TextDecoder().decode(await ffmpeg.readFile(verificationFile)));
  } finally {
    await ffmpeg.deleteFile(verificationFile).catch(() => {});
  }
  const outputVideo = outputMetadata.streams?.[0];
  const rawBitDepth = outputVideo?.bits_per_raw_sample;
  const bitDepth = rawBitDepth == null || rawBitDepth === "" ? null : Number(rawBitDepth);
  if (
    outputVideo?.codec_name !== "hevc"
    || !/main 10/i.test(outputVideo?.profile || "")
    || !/^yuv420p10(?:le|be)?$/i.test(outputVideo?.pix_fmt || "")
    || (bitDepth !== null && bitDepth !== 10)
    || outputVideo?.color_primaries !== "bt2020"
    || outputVideo?.color_transfer !== "smpte2084"
    || outputVideo?.color_space !== "bt2020nc"
    || outputVideo?.color_range !== "tv"
  ) {
    throw new Error(
      "The output did not verify as 10-bit HEVC Main 10 with BT.2020/PQ signaling. It will not be offered as HDR10.",
    );
  }
}

function inputMatrix(metadata, assumeBT709) {
  // Matches what browsers do for the GPU path: BT.601 for tagged or untagged
  // SD video, BT.709 otherwise.
  if (!assumeBT709 && SD_MATRICES.has(metadata.colorSpace)) return "smpte170m";
  if (!assumeBT709 && metadata.colorSpace === "unknown" && metadata.codedHeight && metadata.codedHeight < 720) {
    return "smpte170m";
  }
  return "bt709";
}

function conversionFilter(metadata, output, assumeBT709, cubePath) {
  const quarterTurn = metadata.rotation === 90 || metadata.rotation === 270;
  const rotatedWidth = quarterTurn ? metadata.codedHeight : metadata.codedWidth;
  const rotatedHeight = quarterTurn ? metadata.codedWidth : metadata.codedHeight;
  const anamorphic = rotatedWidth && rotatedHeight
    && (rotatedWidth !== metadata.width || rotatedHeight !== metadata.height);
  const resize = output.downscaled || anamorphic;
  return [
    ...(!resize && output.cropped ? [`crop=${output.width}:${output.height}:0:0`] : []),
    // YUV → 16-bit R'G'B' (and resize, when needed) in one swscale pass.
    `scale=${resize ? `${output.width}:${output.height}:` : ""}in_color_matrix=${inputMatrix(metadata, assumeBT709)}`
      + ":flags=bicubic+accurate_rnd+full_chroma_int",
    "format=gbrp16le",
    `lut3d=file=${cubePath}:interp=tetrahedral`,
    "scale=out_color_matrix=bt2020:out_range=tv:flags=bicubic+accurate_rnd",
    "format=yuv420p10le",
    "setsar=1",
  ].join(",");
}

// FFmpeg.wasm has a fixed pool of 32 threads. Automatic thread counts (decoder
// threads, x265 "pools=auto", several frame threads) can exceed it on
// many-core CPUs and deadlock, so every count is explicit and small.
function threadArguments() {
  const cores = Math.max(1, Math.min(navigator.hardwareConcurrency || 4, 16));
  return {
    pre: ["-threads", "1", "-filter_threads", String(Math.min(4, Math.max(1, cores - 1)))],
    x265: `pools=${Math.min(6, Math.max(1, cores - 1))}:frame-threads=1`,
  };
}

function audioCodecFor(metadata) {
  const sourceAudio = metadata.audio || [];
  return sourceAudio.some((stream) => !MP4_COPY_AUDIO_CODECS.has(stream.codec))
    ? "aac"
    : "copy";
}

function encodingArguments({ inputPath, outputName, metadata, output, assumeBT709, cubePath }) {
  const threads = threadArguments();
  const audioCodec = audioCodecFor(metadata);
  return [
    "-hide_banner",
    "-loglevel", "error",
    ...threads.pre,
    "-i", inputPath,
    "-map", "0:v:0",
    "-map", "0:a?",
    "-map_metadata", "0",
    "-vf", conversionFilter(metadata, output, assumeBT709, cubePath),
    "-fps_mode", "passthrough",
    "-c:v", "libx265",
    // ultrafast at CRF 12 matches the quality of x265 medium at CRF 18 in
    // about 40% of the time (FFmpeg.wasm, 1080p); files are somewhat larger.
    "-preset", "ultrafast",
    "-crf", "12",
    "-profile:v", "main10",
    "-pix_fmt", "yuv420p10le",
    "-x265-params", `hdr10=1:hdr10-opt=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited:${threads.x265}:log-level=error`,
    "-color_primaries", "bt2020",
    "-color_trc", "smpte2084",
    "-colorspace", "bt2020nc",
    "-color_range", "tv",
    "-tag:v", "hvc1",
    "-c:a", audioCodec,
    ...(audioCodec === "aac" ? ["-b:a", "192k"] : []),
    "-max_muxing_queue_size", "4096",
    "-movflags", "+faststart+write_colr",
    "-progress", "pipe:1",
    "-stats_period", "0.5",
    outputName,
  ];
}

function progressFromLog(message, duration) {
  if (!duration || !Number.isFinite(duration) || typeof message !== "string") return null;
  const match = /^out_time=(-?\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(message.trim());
  if (!match) return null;
  const time = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  if (!Number.isFinite(time) || time < 0) return null;
  return Math.min(0.99, time / duration);
}

function encodingError(error, logs) {
  const details = logs
    .filter((line) => line && line !== "Aborted()" && !/^[a-z_]+=/.test(line))
    .slice(-5)
    .join(" ")
    .trim();
  const text = `${error?.message || error} ${details}`;
  if (/memory access out of bounds|out of memory|aborted\s*\(\s*oom\s*\)|Cannot enlarge memory|RangeError/i.test(text)) {
    return new Error(
      "Your browser ran out of memory while converting. Try a shorter or lower-resolution clip and close other tabs.",
    );
  }
  if (/Decoder .* not found|Could not find codec parameters|Invalid data found when processing input|moov atom not found/i.test(text)) {
    return new Error("This video file could not be decoded. It may be damaged or use a codec this browser's FFmpeg build cannot read.");
  }
  return new Error(`The local HDR10 encode failed.${details ? ` ${details}` : ` ${error?.message || error}`}`);
}

export async function processHDR10FFmpeg({
  file,
  metadata,
  intensity,
  forceColorMetadata = false,
  onProgress = () => {},
  onStatus = () => {},
  signal,
}) {
  throwIfAborted(signal);
  if (!metadata?.isSDR && !forceColorMetadata) {
    throw new Error("Only SDR input can be converted to HDR10 unless force processing is enabled.");
  }
  if (file.size > MAX_FFMPEG_INPUT_BYTES) {
    throw new Error("This file is larger than the 1 GiB limit of the compatibility encoder. Try a smaller video or a browser with hardware HEVC encoding (Chrome or Edge on a desktop).");
  }
  const output = getHDR10OutputDimensions(metadata);
  if (!output.width || !output.height) throw new Error("The video dimensions are unknown, so it cannot be converted.");

  const ffmpeg = await getFFmpeg({ onStatus, requireMultithread: true });
  throwIfAborted(signal);
  const outputName = "hdr-output.mp4";
  const cubePath = "/hdr10.cube";
  const inputName = `source.${(file.name.match(/\.([a-z0-9]{1,8})$/i)?.[1] || "bin").toLowerCase()}`;
  let input = null;
  let stalled = false;
  let watchdog = null;
  const onAbort = () => terminateFFmpeg();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    input = await mountInputFile(ffmpeg, file, inputName, MAX_COPY_BYTES);
    throwIfAborted(signal);
    await ffmpeg.deleteFile(outputName).catch(() => {});
    await ffmpeg.writeFile(cubePath, new TextEncoder().encode(buildHDRCube(peakNitsFor(intensity))));
    throwIfAborted(signal);
    onStatus("Converting to 10-bit BT.2020/PQ and encoding with x265 on the CPU");

    const args = encodingArguments({
      inputPath: input.inputPath,
      outputName,
      metadata,
      output,
      assumeBT709: forceColorMetadata || !metadata.isSDR,
      cubePath,
    });
    const logs = [];
    let lastActivity = Date.now();
    const logListener = ({ message }) => {
      if (!message) return;
      lastActivity = Date.now();
      logs.push(message);
      if (logs.length > MAX_LOG_LINES) logs.shift();
      const ratio = progressFromLog(message, metadata.duration);
      if (ratio !== null) onProgress({ ratio });
    };
    ffmpeg.on("log", logListener);
    // -progress prints every 0.5 s; long silence means FFmpeg.wasm deadlocked.
    const stallPromise = new Promise((_, reject) => {
      watchdog = setInterval(() => {
        if (Date.now() - lastActivity < STALL_TIMEOUT_MS) return;
        stalled = true;
        reject(new Error("The CPU encoder stopped responding. Reload the page and try again, or try a shorter clip."));
      }, 5000);
    });
    let code;
    try {
      code = await Promise.race([ffmpeg.exec(args), stallPromise]);
    } catch (error) {
      throwIfAborted(signal);
      if (stalled) throw error;
      throw encodingError(error, logs);
    } finally {
      clearInterval(watchdog);
      ffmpeg.off("log", logListener);
    }
    throwIfAborted(signal);
    if (code !== 0) throw encodingError(new Error(`FFmpeg exited with code ${code}.`), logs);

    onStatus("Verifying 10-bit HEVC Main 10 and HDR colour signaling");
    await verifyHDR10Output(ffmpeg, outputName);
    const result = await ffmpeg.readFile(outputName);
    if (!(result instanceof Uint8Array) || result.byteLength === 0) {
      throw new Error("The HDR10 encoder produced an empty output file.");
    }
    onProgress({ ratio: 1 });
    return result;
  } catch (error) {
    if (signal?.aborted) throw new ConversionCanceledError();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // Always release the worker: it frees the WebAssembly heap (output file,
    // decoder buffers) and recovers from any FFmpeg abort.
    if (!signal?.aborted && !stalled) {
      await releaseInputFile(ffmpeg, input).catch(() => {});
      await ffmpeg.deleteFile(outputName).catch(() => {});
      await ffmpeg.deleteFile(cubePath).catch(() => {});
    }
    terminateFFmpeg();
  }
}
