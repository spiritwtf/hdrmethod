// Shared constants and helpers used by both conversion engines so that the
// WebCodecs fast path and the FFmpeg fallback produce the same picture.

export const BASE_PEAK_NITS = 100;
export const MAX_PEAK_NITS = 1000;
export const MAX_LANDSCAPE_WIDTH = 1920;
export const MAX_LANDSCAPE_HEIGHT = 1080;
export const MAX_INPUT_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_FFMPEG_INPUT_BYTES = 1024 * 1024 * 1024;

export const HDR10_COLOR_SPACE = Object.freeze({
  primaries: "bt2020",
  transfer: "pq",
  matrix: "bt2020-ncl",
  fullRange: false,
});

export class ConversionCanceledError extends Error {
  constructor(message = "Video processing was canceled.") {
    super(message);
    this.name = "ConversionCanceledError";
  }
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw new ConversionCanceledError();
}

export function isCancelError(error) {
  return error instanceof ConversionCanceledError
    || error?.name === "ConversionCanceledError"
    || error?.name === "AbortError";
}

/** Nominal HDR peak in nits for the 0–100 intensity slider. */
export function peakNitsFor(intensity) {
  const strength = Math.min(100, Math.max(0, Number(intensity) || 0)) / 100;
  return Math.round(BASE_PEAK_NITS + (MAX_PEAK_NITS - BASE_PEAK_NITS) * strength);
}

/**
 * Output size for the HDR10 encode. `width`/`height` are the display
 * dimensions (after rotation). Sources above 1080p are scaled to fit a
 * 1920×1080 (or 1080×1920 portrait) box; odd dimensions are cropped by one
 * pixel because 4:2:0 chroma needs even sizes.
 */
export function getHDR10OutputDimensions({ width, height }) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 2 || height < 2) {
    return { width: 0, height: 0, downscaled: false, cropped: false };
  }
  const landscape = width >= height;
  const maxWidth = landscape ? MAX_LANDSCAPE_WIDTH : MAX_LANDSCAPE_HEIGHT;
  const maxHeight = landscape ? MAX_LANDSCAPE_HEIGHT : MAX_LANDSCAPE_WIDTH;
  if (width <= maxWidth && height <= maxHeight) {
    const evenWidth = Math.floor(width / 2) * 2;
    const evenHeight = Math.floor(height / 2) * 2;
    return {
      width: evenWidth,
      height: evenHeight,
      downscaled: false,
      cropped: evenWidth !== width || evenHeight !== height,
    };
  }
  const scale = Math.min(maxWidth / width, maxHeight / height);
  return {
    width: Math.max(2, Math.floor((width * scale) / 2) * 2),
    height: Math.max(2, Math.floor((height * scale) / 2) * 2),
    downscaled: true,
    cropped: false,
  };
}

/** Normalizes WebCodecs / Mediabunny color names to FFmpeg's names. */
export function toFFmpegColorName(kind, value) {
  if (!value) return "unknown";
  const maps = {
    primaries: { bt709: "bt709", bt470bg: "bt470bg", smpte170m: "smpte170m", bt2020: "bt2020", smpte432: "smpte432" },
    transfer: {
      bt709: "bt709",
      smpte170m: "smpte170m",
      "iec61966-2-1": "iec61966-2-1",
      linear: "linear",
      pq: "smpte2084",
      hlg: "arib-std-b67",
    },
    matrix: { rgb: "gbr", bt709: "bt709", bt470bg: "bt470bg", smpte170m: "smpte170m", "bt2020-ncl": "bt2020nc" },
  };
  return maps[kind]?.[value] || value;
}

export function isHDRTransfer(transfer) {
  return /smpte2084|arib-std-b67|^pq$|^hlg$/i.test(transfer || "");
}
