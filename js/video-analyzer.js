// Video analysis. Mediabunny reads only the container headers in plain
// JavaScript, so analysis is instant and works in every modern browser without
// downloading FFmpeg. FFprobe is used only for containers Mediabunny cannot
// read (AVI, MPEG-PS and other legacy formats).

import { loadMediabunny } from "./media-lib.js";
import { getFFmpeg, mountInputFile, releaseInputFile, terminateFFmpeg } from "./ffmpeg.js";
import { isHDRTransfer, toFFmpegColorName } from "./hdr-common.js";
import { formatBitrate, formatDuration, formatFps, parseFrameRate } from "./utils.js";

const ANALYSIS_TIMEOUT_MS = 20_000;

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    }),
  ]).finally(() => clearTimeout(timer));
}

function normalizeRotation(value) {
  const number = Math.round(Number(value) || 0);
  const rotation = ((number % 360) + 360) % 360;
  return [0, 90, 180, 270].includes(rotation) ? rotation : 0;
}

function describeCodec(codec, codecString) {
  const parts = (codecString || "").split(".");
  if (codec === "hevc") {
    const profile = Number((parts[1] || "").replace(/^[A-C]/i, ""));
    if (profile === 1) return { bitDepth: 8, pixelFormat: "yuv420p" };
    if (profile === 2) return { bitDepth: 10, pixelFormat: "yuv420p10le" };
    return { bitDepth: null, pixelFormat: "unknown" };
  }
  if (codec === "avc") {
    const profile = parseInt((parts[1] || "").slice(0, 2), 16);
    if ([66, 77, 88, 100].includes(profile)) return { bitDepth: 8, pixelFormat: "yuv420p" };
    if (profile === 110) return { bitDepth: 10, pixelFormat: "yuv420p10le" };
    return { bitDepth: null, pixelFormat: "unknown" };
  }
  if (codec === "vp9") {
    const profile = Number(parts[1]);
    const depth = Number(parts[3]) || (profile >= 2 ? 10 : 8);
    if (profile === 0) return { bitDepth: 8, pixelFormat: "yuv420p" };
    if (profile === 2) return { bitDepth: depth, pixelFormat: depth === 10 ? "yuv420p10le" : "unknown" };
    return { bitDepth: depth, pixelFormat: "unknown" };
  }
  if (codec === "av1") {
    const profile = Number(parts[1]);
    const depth = Number(parts[3]) || null;
    if (profile === 0 && depth === 8) return { bitDepth: 8, pixelFormat: "yuv420p" };
    if (profile === 0 && depth === 10) return { bitDepth: 10, pixelFormat: "yuv420p10le" };
    return { bitDepth: depth, pixelFormat: "unknown" };
  }
  if (codec === "vp8") return { bitDepth: 8, pixelFormat: "yuv420p" };
  if (codec === "prores") return { bitDepth: 10, pixelFormat: "unknown" };
  return { bitDepth: null, pixelFormat: "unknown" };
}

function classify({ colorPrimaries, colorTransfer, colorSpace, bitDepth, hdrFlag }) {
  const isHDR = Boolean(hdrFlag)
    || isHDRTransfer(colorTransfer)
    || (colorPrimaries === "bt2020" && (bitDepth || 0) >= 10);
  const isSDR = !isHDR;
  const colorMetadataInferred = isSDR
    && [colorPrimaries, colorTransfer, colorSpace].some((value) => !value || value === "unknown");
  return { isHDR, isSDR, colorMetadataInferred };
}

function buildMetadata(fields) {
  const {
    width, height, codedWidth, codedHeight, rotation, duration, frameRate, bitrate,
    colorSpace, colorPrimaries, colorTransfer, colorRange, pixelFormat, bitDepth,
    videoCodec, audio, source, browserCanDecode, hdrFlag,
  } = fields;
  const classification = classify({ colorPrimaries, colorTransfer, colorSpace, bitDepth, hdrFlag });
  return {
    source,
    width,
    height,
    codedWidth,
    codedHeight,
    rotation,
    duration,
    frameRate,
    bitrate,
    colorSpace,
    colorPrimaries,
    colorTransfer,
    colorRange,
    pixelFormat,
    bitDepth,
    videoCodec,
    audio,
    browserCanDecode,
    ...classification,
    display: {
      resolution: width && height ? `${width} × ${height}` : "Unknown",
      fps: formatFps(frameRate),
      duration: formatDuration(duration),
      codec: videoCodec || "Unknown",
      bitrate: formatBitrate(bitrate),
      color: `${colorSpace} / ${colorPrimaries} / ${colorTransfer} · ${bitDepth ? `${bitDepth}-bit` : "depth unknown"}`,
      pixfmt: pixelFormat,
      audio: audio.length
        ? audio.map((stream) => `${stream.codec || "audio"}${stream.channels ? ` · ${stream.channels}ch` : ""}`).join(", ")
        : "No audio",
    },
  };
}

async function analyzeWithMediabunny(file) {
  const MB = await loadMediabunny();
  const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error("No video track found by the browser demuxer.");
    const [
      videoCodec, codecString, codedWidth, codedHeight, displayWidth, displayHeight,
      rotation, colorSpaceInit, hdrFlag, duration, stats, audioTracks, browserCanDecode,
    ] = await Promise.all([
      video.getCodec(),
      video.getCodecParameterString().catch(() => null),
      video.getCodedWidth(),
      video.getCodedHeight(),
      video.getDisplayWidth(),
      video.getDisplayHeight(),
      video.getRotation().catch(() => 0),
      video.getColorSpace().catch(() => ({})),
      video.hasHighDynamicRange().catch(() => false),
      input.computeDuration().catch(() => null),
      video.computePacketStats(240).catch(() => null),
      input.getAudioTracks(),
      video.canDecode().catch(() => false),
    ]);
    if (!videoCodec) throw new Error("The browser demuxer does not recognize this video codec.");
    const audio = await Promise.all(audioTracks.map(async (track) => ({
      codec: await track.getCodec().catch(() => null),
      channels: await track.getNumberOfChannels().catch(() => null),
    })));
    const { bitDepth, pixelFormat } = describeCodec(videoCodec, codecString);
    const frameRate = positiveNumber(stats?.averagePacketRate);
    const bitrate = Number.isFinite(stats?.averageBitrate) ? positiveNumber(stats.averageBitrate) : null;
    return buildMetadata({
      source: "mediabunny",
      width: positiveNumber(displayWidth),
      height: positiveNumber(displayHeight),
      codedWidth: positiveNumber(codedWidth),
      codedHeight: positiveNumber(codedHeight),
      rotation: normalizeRotation(rotation),
      duration: positiveNumber(duration),
      frameRate: frameRate && frameRate < 1000 ? frameRate : null,
      bitrate,
      colorSpace: toFFmpegColorName("matrix", colorSpaceInit?.matrix),
      colorPrimaries: toFFmpegColorName("primaries", colorSpaceInit?.primaries),
      colorTransfer: toFFmpegColorName("transfer", colorSpaceInit?.transfer),
      colorRange: colorSpaceInit?.fullRange === true ? "pc" : colorSpaceInit?.fullRange === false ? "tv" : "unknown",
      pixelFormat,
      bitDepth,
      videoCodec,
      audio,
      browserCanDecode: Boolean(browserCanDecode),
      hdrFlag,
    });
  } finally {
    input.dispose();
  }
}

function rotationFromFFprobe(video) {
  const matrix = (video.side_data_list || []).find((entry) => entry.rotation !== undefined);
  if (matrix) return normalizeRotation(-Number(matrix.rotation));
  if (video.tags?.rotate !== undefined) return normalizeRotation(Number(video.tags.rotate));
  return 0;
}

async function analyzeWithFFprobe(file, { onStatus } = {}) {
  const ffmpeg = await getFFmpeg({ onStatus });
  const metadataName = "probe.json";
  const extension = (file.name.match(/\.([a-z0-9]{1,8})$/i)?.[1] || "bin").toLowerCase();
  const input = await mountInputFile(ffmpeg, file, `source.${extension}`, 512 * 1024 * 1024);
  try {
    await ffmpeg.deleteFile(metadataName).catch(() => {});
    try {
      await withTimeout(ffmpeg.ffprobe([
        "-v", "error",
        "-threads", "1",
        "-show_format",
        "-show_streams",
        "-print_format", "json",
        input.inputPath,
        "-o", metadataName,
      ]), ANALYSIS_TIMEOUT_MS * 2, "FFprobe timed out.");
    } catch (error) {
      terminateFFmpeg();
      throw new Error(`The video could not be analyzed. ${String(error?.message || error)}`);
    }
    let raw;
    try {
      raw = JSON.parse(new TextDecoder().decode(await ffmpeg.readFile(metadataName)));
    } catch {
      throw new Error("The video could not be analyzed. Its container or codec is not supported, or the file is damaged.");
    }
    const video = (raw.streams || []).find((stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1);
    if (!video) throw new Error("No video stream was found in this file.");
    const audioStreams = (raw.streams || []).filter((stream) => stream.codec_type === "audio");
    const audio = audioStreams.map((stream) => ({ codec: stream.codec_name || null, channels: stream.channels || null }));
    const codedWidth = positiveNumber(video.width);
    const codedHeight = positiveNumber(video.height);
    const rotation = rotationFromFFprobe(video);
    const [sarNum, sarDen] = String(video.sample_aspect_ratio || "1:1").split(":").map(Number);
    const sar = sarNum > 0 && sarDen > 0 ? sarNum / sarDen : 1;
    let squareWidth = codedWidth ? Math.round(codedWidth * (sar > 1 ? sar : 1)) : null;
    let squareHeight = codedHeight ? Math.round(codedHeight / (sar < 1 ? sar : 1)) : null;
    if (rotation === 90 || rotation === 270) [squareWidth, squareHeight] = [squareHeight, squareWidth];
    const duration = positiveNumber(video.duration) || positiveNumber(raw.format?.duration);
    const frameRate = parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate);
    const audioBitrate = audioStreams.reduce((total, stream) => total + (positiveNumber(stream.bit_rate) || 0), 0);
    const containerBitrate = positiveNumber(raw.format?.bit_rate);
    const bitrate = positiveNumber(video.bit_rate)
      || (containerBitrate ? Math.max(0, containerBitrate - audioBitrate) : null);
    const pixelFormat = video.pix_fmt || "unknown";
    const explicitDepth = pixelFormat.match(/p(9|10|12|14|16)(?:le|be)?$/i);
    const knownEightBit = /^(?:yuv|yuva|yuvj)\d{3,4}p$|^(?:nv12|nv21|yuyv422|uyvy422|rgb24|bgr24|rgba|bgra|gbrp)$/i.test(pixelFormat);
    const bitDepth = positiveNumber(video.bits_per_raw_sample)
      || (explicitDepth ? Number(explicitDepth[1]) : null)
      || (knownEightBit ? 8 : null);
    return buildMetadata({
      source: "ffprobe",
      width: squareWidth,
      height: squareHeight,
      codedWidth,
      codedHeight,
      rotation,
      duration,
      frameRate,
      bitrate,
      colorSpace: video.color_space || "unknown",
      colorPrimaries: video.color_primaries || "unknown",
      colorTransfer: video.color_transfer || "unknown",
      colorRange: video.color_range || (/^yuvj/.test(pixelFormat) ? "pc" : "unknown"),
      pixelFormat,
      bitDepth,
      videoCodec: video.codec_name || null,
      audio,
      browserCanDecode: false,
      hdrFlag: false,
    });
  } finally {
    await ffmpeg.deleteFile(metadataName).catch(() => {});
    await releaseInputFile(ffmpeg, input).catch(() => {});
  }
}

export async function analyzeVideo(file, { onStatus } = {}) {
  try {
    return await withTimeout(analyzeWithMediabunny(file), ANALYSIS_TIMEOUT_MS, "Browser analysis timed out.");
  } catch (error) {
    console.info("Browser-side analysis was not possible; using FFprobe instead.", error);
  }
  onStatus?.("This container needs the FFmpeg analyzer. Loading it now.");
  return analyzeWithFFprobe(file, { onStatus });
}
