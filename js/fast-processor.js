// Fast path: hardware decode (WebCodecs) → WebGL2 colour conversion →
// hardware HEVC Main 10 encode (WebCodecs) → MP4 mux (Mediabunny).
// No SharedArrayBuffer, no cross-origin isolation and no FFmpeg download.

import {
  ConversionCanceledError,
  HDR10_COLOR_SPACE,
  MAX_INPUT_BYTES,
  getHDR10OutputDimensions,
  peakNitsFor,
  throwIfAborted,
} from "./hdr-common.js";
import {
  findAnnexBSps,
  parseHevcSps,
  parseHvcC,
  patchAnnexBAccessUnit,
  patchHvcCForHDR10,
  patchLengthPrefixedAccessUnit,
} from "./hevc-vui.js";
import { createHDRRenderer, isWebGL2Available } from "./webgl-hdr.js";
import { loadMediabunny } from "./media-lib.js";

export class FastPathUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "FastPathUnavailableError";
  }
}

const MP4_COPY_AUDIO_CODECS = new Set(["aac", "mp3", "ac3", "eac3"]);
const KEYFRAME_INTERVAL_US = 2_000_000;
const MAX_ENCODE_QUEUE = 8;
// Constant QP for the hardware encoder; at 1080p30 this is ~11 Mbps, at or above
// the quality of the CPU path (x265 ultrafast CRF 12) and the previous x265 medium CRF 18.
const HW_QUANTIZER = 26;
const NAL_SPS = 33;

// HEVC Main / Main 10, Main tier: max luma picture size, max luma sample rate, max bitrate (bit/s).
const HEVC_LEVELS = [
  { idc: 90, size: 552960, rate: 16588800, bitrate: 6_000_000 },
  { idc: 93, size: 983040, rate: 33177600, bitrate: 10_000_000 },
  { idc: 120, size: 2228224, rate: 66846720, bitrate: 12_000_000 },
  { idc: 123, size: 2228224, rate: 133693440, bitrate: 20_000_000 },
  { idc: 150, size: 8912896, rate: 267386880, bitrate: 25_000_000 },
  { idc: 153, size: 8912896, rate: 534773760, bitrate: 40_000_000 },
  { idc: 156, size: 8912896, rate: 1069547520, bitrate: 60_000_000 },
];

let fastPathDisabledReason = null;
let lastUnavailableReason = null;
let webgl2Available = null;
const encoderTests = new Map();

export function disableFastPath(reason) {
  fastPathDisabledReason = reason || "disabled";
}

function missingFastPathApi() {
  if (typeof VideoEncoder !== "function"
    || typeof VideoDecoder !== "function"
    || typeof VideoFrame !== "function"
    || typeof EncodedVideoChunk !== "function") {
    return "this browser has no WebCodecs video encoder";
  }
  // Probed once: creating WebGL contexts repeatedly can make the browser drop older ones.
  if (webgl2Available === null) webgl2Available = isWebGL2Available();
  if (!webgl2Available) return "WebGL2 is unavailable, so graphics acceleration is off or blocked";
  return null;
}

export function fastPathApisAvailable() {
  return !fastPathDisabledReason && !missingFastPathApi();
}

/** Why the hardware engine cannot be used, in a few words for the UI; null if it can. */
export function getFastPathUnavailableReason() {
  return fastPathDisabledReason || missingFastPathApi() || lastUnavailableReason;
}

function toBytes(source) {
  if (source instanceof Uint8Array) return source;
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  return new Uint8Array(source);
}

function chooseBitrate(width, height, frameRate) {
  const fps = Math.min(Math.max(frameRate || 30, 1), 120);
  return Math.round(Math.min(Math.max(width * height * fps * 0.3, 6_000_000), 60_000_000));
}

function hevcMain10Codec(width, height, frameRate, bitrate) {
  const size = width * height;
  const rate = size * Math.min(Math.max(frameRate || 30, 1), 120);
  const level = HEVC_LEVELS.find((candidate) =>
    size <= candidate.size && rate <= candidate.rate && bitrate <= candidate.bitrate,
  ) || HEVC_LEVELS[HEVC_LEVELS.length - 1];
  return `hvc1.2.4.L${level.idc}.B0`;
}

function encoderConfigFor(output, frameRate, bitrateMode) {
  const bitrate = chooseBitrate(output.width, output.height, frameRate);
  return {
    codec: hevcMain10Codec(output.width, output.height, frameRate, bitrate),
    width: output.width,
    height: output.height,
    bitrate,
    bitrateMode,
    framerate: Math.min(Math.max(frameRate || 30, 1), 120),
    latencyMode: "quality",
    hevc: { format: "hevc" },
  };
}

function encodeOptions(config, keyFrame) {
  return config.bitrateMode === "quantizer"
    ? { keyFrame, hevc: { quantizer: HW_QUANTIZER } }
    : { keyFrame };
}

/**
 * Prefers constant-QP encoding, which gives the same quality on every GPU;
 * hardware encoders treat bitrate targets very differently (some undershoot
 * a variable-bitrate target by half). Falls back to variable bitrate.
 */
async function selectEncoderConfig(output, frameRate) {
  const variable = encoderConfigFor(output, frameRate, "variable");
  // Last resort: only the fields every implementation understands.
  const { latencyMode, framerate, ...minimal } = variable;
  const candidates = [encoderConfigFor(output, frameRate, "quantizer"), variable, minimal];
  let firstError = null;
  for (const config of candidates) {
    try {
      await testEncoder(config);
      return config;
    } catch (error) {
      if (!(error instanceof FastPathUnavailableError)) throw error;
      firstError ||= error;
    }
  }
  if (firstError.unsupportedConfig) {
    throw new FastPathUnavailableError(await diagnoseMissingEncoder(output));
  }
  throw firstError;
}

/** Explains why no HEVC Main 10 encoder was offered, by probing simpler encoders. */
async function diagnoseMissingEncoder(output) {
  const probe = async (codec, extra) => {
    try {
      const support = await VideoEncoder.isConfigSupported({
        codec,
        width: output.width,
        height: output.height,
        bitrate: 8_000_000,
        framerate: 30,
        hardwareAcceleration: "prefer-hardware",
        ...extra,
      });
      return support?.supported === true;
    } catch {
      return false;
    }
  };
  if (await probe("hvc1.1.6.L123.B0", { hevc: { format: "hevc" } })) {
    return "the GPU encoder offers only 8-bit HEVC, and HDR10 needs 10-bit";
  }
  if (await probe("avc1.640028", { avc: { format: "avc" } })) {
    return "the browser offers no HEVC hardware encoder on this device (H.264 only)";
  }
  return "the browser offers no hardware video encoder; check graphics acceleration and the GPU driver";
}

function firstSpsFromDescription(description) {
  const record = parseHvcC(description);
  return record.arrays.find((array) => array.type === NAL_SPS)?.nalUnits[0] || null;
}

function waitForDequeue(encoder) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 50);
    if ("ondequeue" in encoder) {
      encoder.addEventListener("dequeue", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    }
  });
}

/**
 * Encodes one grey 10-bit frame to make sure the browser really has an
 * HEVC Main 10 encoder for this size (isConfigSupported alone is not reliable).
 */
async function testEncoder(config) {
  const key = JSON.stringify(config);
  if (!encoderTests.has(key)) {
    encoderTests.set(key, runEncoderTest(config).catch((error) => {
      encoderTests.delete(key);
      throw error;
    }));
  }
  return encoderTests.get(key);
}

async function runEncoderTest(config) {
  let support;
  try {
    support = await VideoEncoder.isConfigSupported(config);
  } catch (error) {
    throw new FastPathUnavailableError(`The HEVC Main 10 encoder configuration was rejected: ${error.message}`);
  }
  if (!support?.supported) {
    const error = new FastPathUnavailableError("This browser has no hardware HEVC Main 10 encoder for this video size.");
    error.unsupportedConfig = true;
    throw error;
  }

  let description = null;
  let firstChunk = null;
  let encoderError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig?.description) description = toBytes(meta.decoderConfig.description).slice();
      if (!firstChunk) {
        firstChunk = new Uint8Array(chunk.byteLength);
        chunk.copyTo(firstChunk);
      }
    },
    error: (error) => {
      encoderError = error;
    },
  });
  try {
    encoder.configure(config);
    const samples = new Uint16Array(config.width * config.height * 1.5).fill(512);
    const frame = new VideoFrame(samples, {
      format: "I420P10",
      codedWidth: config.width,
      codedHeight: config.height,
      timestamp: 0,
      duration: 33_333,
      colorSpace: HDR10_COLOR_SPACE,
    });
    encoder.encode(frame, encodeOptions(config, true));
    frame.close();
    await encoder.flush();
    if (encoderError) throw encoderError;
    const sps = description ? firstSpsFromDescription(description) : firstChunk && findAnnexBSps(firstChunk);
    if (!sps) throw new Error("the encoder did not return an HEVC sequence parameter set");
    const info = parseHevcSps(sps);
    if (info.bitDepthLuma !== 10 || info.chromaFormatIdc !== 1) {
      throw new Error(`the encoder produced ${info.bitDepthLuma}-bit video instead of 10-bit 4:2:0`);
    }
  } catch (error) {
    if (error instanceof FastPathUnavailableError) throw error;
    throw new FastPathUnavailableError(`The hardware HEVC Main 10 encoder test failed: ${error?.message || error}`);
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
}

async function prepareAudio(MB, input, output) {
  const audioTracks = await input.getAudioTracks();
  if (!audioTracks.length) return { conversion: null, count: 0 };
  const codecs = new Map();
  for (const track of audioTracks) codecs.set(track, await track.getCodec());
  const needsTranscode = audioTracks.some((track) => !MP4_COPY_AUDIO_CODECS.has(codecs.get(track)));
  const canEncodeAac = needsTranscode ? await MB.canEncodeAudio("aac").catch(() => false) : false;
  const conversion = await MB.Conversion.init({
    input,
    output,
    composable: true,
    showWarnings: false,
    tracks: "all",
    video: { discard: true },
    audio: (track) => {
      if (MP4_COPY_AUDIO_CODECS.has(codecs.get(track))) return {};
      return canEncodeAac ? { codec: "aac", quality: MB.QUALITY_HIGH } : {};
    },
  });
  const lostAudio = conversion.discardedTracks.filter((entry) =>
    entry.track.isAudioTrack() && entry.reason !== "discarded_by_user",
  );
  if (lostAudio.length) {
    await conversion.cancel().catch(() => {});
    throw new FastPathUnavailableError(`The browser cannot keep this audio track (${lostAudio[0].reason}).`);
  }
  return { conversion, count: audioTracks.length };
}

async function verifyOutput(MB, bytes, expectedAudioTracks) {
  const input = new MB.Input({ source: new MB.BufferSource(bytes), formats: [MB.MP4] });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video || (await video.getCodec()) !== "hevc") throw new Error("missing HEVC video track");
    const config = await video.getDecoderConfig();
    const description = config?.description ? toBytes(config.description) : null;
    const sps = description && firstSpsFromDescription(description);
    if (!sps) throw new Error("missing HEVC parameter sets");
    const info = parseHevcSps(sps);
    const colorSpace = await video.getColorSpace();
    if (
      info.profileIdc !== 2
      || info.bitDepthLuma !== 10
      || info.chromaFormatIdc !== 1
      || info.colourPrimaries !== 9
      || info.transferCharacteristics !== 16
      || info.matrixCoefficients !== 9
      || info.fullRange
      || colorSpace.primaries !== "bt2020"
      || colorSpace.transfer !== "pq"
      || colorSpace.matrix !== "bt2020-ncl"
      || colorSpace.fullRange === true
    ) {
      throw new Error("colour signaling mismatch");
    }
    const audioTracks = await input.getAudioTracks();
    if (audioTracks.length !== expectedAudioTracks) throw new Error("audio track count mismatch");
  } catch (error) {
    throw new Error(`The output did not verify as 10-bit HEVC Main 10 with BT.2020/PQ signaling (${error.message}).`);
  } finally {
    input.dispose();
  }
}

async function encodeVideo({ MB, videoTrack, renderer, output, encoderConfig, videoSource, duration, signal, onProgress }) {
  let encoderError = null;
  let lengthSize = 4;
  let annexB = false;
  let addChain = Promise.resolve();
  const fail = (error) => {
    encoderError ||= error;
  };

  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      try {
        let packetMeta;
        if (meta?.decoderConfig) {
          const decoderConfig = { ...meta.decoderConfig, colorSpace: { ...HDR10_COLOR_SPACE } };
          if (decoderConfig.description) {
            const patched = patchHvcCForHDR10(decoderConfig.description);
            if (patched.spsInfo.bitDepthLuma !== 10) throw new Error("The encoder switched away from 10-bit output.");
            decoderConfig.description = patched.description;
            lengthSize = patched.lengthSize;
            annexB = false;
          } else {
            annexB = true;
          }
          packetMeta = { decoderConfig };
        }
        let data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        if (chunk.type === "key") {
          data = annexB ? patchAnnexBAccessUnit(data) : patchLengthPrefixedAccessUnit(data, lengthSize);
        }
        const packet = new MB.EncodedPacket(data, chunk.type, chunk.timestamp / 1e6, (chunk.duration || 0) / 1e6);
        addChain = addChain.then(() => videoSource.add(packet, packetMeta));
        addChain.catch(fail);
      } catch (error) {
        fail(error);
      }
    },
    error: fail,
  });

  try {
    encoder.configure(encoderConfig);
    const sink = new MB.VideoSampleSink(videoTrack);
    let lastKeyFrame = -Infinity;
    let lastTimestamp = -1;
    let frames = 0;
    for await (const sample of sink.samples()) {
      try {
        throwIfAborted(signal);
        if (encoderError) throw encoderError;
        const durationUs = Math.max(0, Math.round(sample.duration * 1e6));
        const rawTimestamp = Math.round(sample.timestamp * 1e6);
        if (rawTimestamp + durationUs <= 0 && rawTimestamp < 0) continue;
        const timestamp = Math.max(0, rawTimestamp);
        if (timestamp <= lastTimestamp) continue;

        const quarterTurn = sample.rotation === 90 || sample.rotation === 270;
        const source = sample.toVideoFrame();
        let packed;
        try {
          packed = renderer.render(source, {
            rotation: sample.rotation,
            flip: sample.flip,
            displayWidth: quarterTurn ? sample.squarePixelHeight : sample.squarePixelWidth,
            displayHeight: quarterTurn ? sample.squarePixelWidth : sample.squarePixelHeight,
            downscaled: output.downscaled,
          });
        } finally {
          source.close();
        }
        const frame = new VideoFrame(packed, {
          format: "I420P10",
          codedWidth: output.width,
          codedHeight: output.height,
          timestamp,
          ...(durationUs > 0 ? { duration: durationUs } : {}),
          colorSpace: HDR10_COLOR_SPACE,
        });
        const keyFrame = timestamp - lastKeyFrame >= KEYFRAME_INTERVAL_US;
        if (keyFrame) lastKeyFrame = timestamp;
        encoder.encode(frame, encodeOptions(encoderConfig, keyFrame));
        frame.close();
        lastTimestamp = timestamp;
        frames += 1;

        while (encoder.encodeQueueSize > MAX_ENCODE_QUEUE && !encoderError) {
          await waitForDequeue(encoder);
        }
        if (duration > 0) onProgress({ ratio: Math.min(0.97, (sample.timestamp + sample.duration) / duration) });
      } finally {
        sample.close();
      }
    }
    throwIfAborted(signal);
    if (encoderError) throw encoderError;
    if (!frames) throw new FastPathUnavailableError("The browser decoder returned no video frames.");
    await encoder.flush();
    await addChain;
    if (encoderError) throw encoderError;
    return frames;
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
}

/** Resolves true when the hardware HEVC Main 10 encoder works for this video's output size. */
export async function checkHardwareEncoder(metadata) {
  if (!fastPathApisAvailable()) return false;
  const output = getHDR10OutputDimensions(metadata);
  if (!output.width || !output.height) return false;
  try {
    await selectEncoderConfig(output, metadata.frameRate);
    lastUnavailableReason = null;
    return true;
  } catch (error) {
    lastUnavailableReason = String(error?.message || error);
    console.info("Hardware HEVC Main 10 encoding is unavailable.", error);
    return false;
  }
}

export async function processHDR10Fast({
  file,
  metadata,
  intensity,
  signal,
  onProgress = () => {},
  onStatus = () => {},
}) {
  throwIfAborted(signal);
  if (!fastPathApisAvailable()) {
    throw new FastPathUnavailableError("WebCodecs or WebGL2 is unavailable in this browser.");
  }
  if (file.size > MAX_INPUT_BYTES) {
    throw new FastPathUnavailableError("The file is larger than the hardware path's 2 GiB limit.");
  }
  const output = getHDR10OutputDimensions(metadata);
  if (!output.width || !output.height) throw new FastPathUnavailableError("Unknown video dimensions.");

  onStatus("Checking the hardware HEVC Main 10 encoder");
  const encoderConfig = await selectEncoderConfig(output, metadata.frameRate);
  throwIfAborted(signal);

  const MB = await loadMediabunny();
  const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
  let renderer = null;
  let mp4 = null;
  let audio = { conversion: null, count: 0 };
  let finalized = false;
  const onAbort = () => {
    audio.conversion?.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) throw new FastPathUnavailableError("No video track was found by the browser demuxer.");
    if (!(await videoTrack.canDecode())) {
      throw new FastPathUnavailableError("The browser cannot hardware-decode this video codec.");
    }
    throwIfAborted(signal);

    renderer = createHDRRenderer({
      width: output.width,
      height: output.height,
      peakNits: peakNitsFor(intensity),
    });

    const target = new MB.BufferTarget();
    mp4 = new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: "in-memory" }), target });
    const videoSource = new MB.EncodedVideoPacketSource("hevc");
    mp4.addVideoTrack(videoSource);
    audio = await prepareAudio(MB, input, mp4);
    throwIfAborted(signal);
    await mp4.start();

    onStatus("Converting on the GPU and encoding with the hardware HEVC Main 10 encoder");
    const audioDone = audio.conversion ? audio.conversion.execute() : Promise.resolve();
    audioDone.catch(() => {});
    await encodeVideo({
      MB,
      videoTrack,
      renderer,
      output,
      encoderConfig,
      videoSource,
      duration: metadata.duration,
      signal,
      onProgress,
    });
    await audioDone;
    throwIfAborted(signal);

    onStatus("Finalizing the MP4 file");
    videoSource.close?.();
    await mp4.finalize();
    finalized = true;
    const bytes = new Uint8Array(target.buffer);
    if (!bytes.byteLength) throw new Error("The hardware encoder produced an empty file.");

    onStatus("Verifying 10-bit HEVC Main 10 and HDR colour signaling");
    await verifyOutput(MB, bytes, audio.count);
    onProgress({ ratio: 1 });
    return bytes;
  } catch (error) {
    if (signal?.aborted) throw new ConversionCanceledError();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (audio.conversion && audio.conversion.state === "executing") {
      await audio.conversion.cancel().catch(() => {});
    }
    if (mp4 && !finalized && mp4.state !== "canceled") await mp4.cancel().catch(() => {});
    renderer?.dispose();
    input.dispose();
  }
}
