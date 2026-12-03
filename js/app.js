import { canUseMultithreadCore, terminateFFmpeg } from "./ffmpeg.js";
import { analyzeVideo } from "./video-analyzer.js";
import { processHDR10FFmpeg } from "./hdr-processor.js";
import {
  FastPathUnavailableError,
  checkHardwareEncoder,
  disableFastPath,
  fastPathApisAvailable,
  getFastPathUnavailableReason,
  processHDR10Fast,
} from "./fast-processor.js";
import { MAX_INPUT_BYTES, getHDR10OutputDimensions, isCancelError } from "./hdr-common.js";
import {
  formatBytes,
  formatDuration,
  isSupportedVideoFile,
  safeOutputBaseName,
} from "./utils.js";

const elements = {
  dropzone: document.querySelector("#dropzone"),
  fileInput: document.querySelector("#file-input"),
  chooseButton: document.querySelector("#choose-button"),
  fileRow: document.querySelector("#file-row"),
  fileName: document.querySelector("#file-name"),
  fileSize: document.querySelector("#file-size"),
  removeFile: document.querySelector("#remove-file"),
  infoCard: document.querySelector("#info-card"),
  analysisStatus: document.querySelector("#analysis-status"),
  compatibilityNotice: document.querySelector("#compatibility-notice"),
  forceProcess: document.querySelector("#force-process"),
  intensity: document.querySelector("#intensity"),
  intensityValue: document.querySelector("#intensity-value"),
  originalPreview: document.querySelector("#original-preview"),
  hdrPreview: document.querySelector("#hdr-preview"),
  compareOverlay: document.querySelector("#compare-overlay"),
  compareRange: document.querySelector("#compare-range"),
  compareDivider: document.querySelector("#compare-divider"),
  compareNote: document.querySelector("#compare-note"),
  previewEmpty: document.querySelector("#preview-empty"),
  playToggle: document.querySelector("#play-toggle"),
  startButton: document.querySelector("#start-button"),
  cancelButton: document.querySelector("#cancel-button"),
  processStatus: document.querySelector("#process-status-text"),
  statusDot: document.querySelector("#status-dot"),
  progressValue: document.querySelector("#progress-value"),
  progressFill: document.querySelector("#progress-fill"),
  progressTrack: document.querySelector("#progress-track"),
  processMessage: document.querySelector("#process-message"),
  elapsedTime: document.querySelector("#elapsed-time"),
  exportCard: document.querySelector("#export-card"),
  exportPreview: document.querySelector("#export-preview"),
  outputName: document.querySelector("#output-name"),
  outputStats: document.querySelector("#output-stats"),
  downloadButton: document.querySelector("#download-button"),
  supportDialog: document.querySelector("#support-dialog"),
  supportDialogClose: document.querySelector("#support-dialog-close"),
  toast: document.querySelector("#toast"),
};

const metadataElements = {
  resolution: document.querySelector("#meta-resolution"),
  fps: document.querySelector("#meta-fps"),
  duration: document.querySelector("#meta-duration"),
  codec: document.querySelector("#meta-codec"),
  bitrate: document.querySelector("#meta-bitrate"),
  color: document.querySelector("#meta-color"),
  pixfmt: document.querySelector("#meta-pixfmt"),
  audio: document.querySelector("#meta-audio"),
};

const state = {
  file: null,
  metadata: null,
  hardwareReady: null,
  sourceUrl: null,
  outputUrl: null,
  busy: false,
  generation: 0,
  startedAt: null,
  timer: null,
  toastTimer: null,
  syncingPreview: false,
  processingAbortController: null,
  supportDialogPreviousFocus: null,
};

function showToast(message) {
  elements.toast.textContent = message;
  elements.toast.classList.remove("hidden");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => elements.toast.classList.add("hidden"), 7000);
}

function openSupportDialog() {
  state.supportDialogPreviousFocus = document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
  elements.supportDialog.classList.remove("hidden");
  elements.supportDialogClose.focus();
}

function closeSupportDialog() {
  elements.supportDialog.classList.add("hidden");
  state.supportDialogPreviousFocus?.focus();
  state.supportDialogPreviousFocus = null;
}

function setStatus(message, mode = "idle") {
  elements.processStatus.textContent = message;
  elements.statusDot.className = `status-dot${mode === "active" ? " active" : mode === "success" ? " success" : ""}`;
}

function setProgress(percent) {
  const clamped = Math.max(0, Math.min(100, percent));
  elements.progressFill.style.width = `${clamped}%`;
  elements.progressTrack.setAttribute("aria-valuenow", String(Math.round(clamped)));
  elements.progressValue.textContent = `${Math.round(clamped)}%`;
}

function setIndeterminateProgress() {
  elements.progressFill.style.width = "35%";
  elements.progressFill.classList.add("indeterminate");
  elements.progressTrack.removeAttribute("aria-valuenow");
  elements.progressValue.textContent = "…";
}

function clearIndeterminateProgress() {
  elements.progressFill.classList.remove("indeterminate");
  elements.progressFill.style.width = "0";
  elements.progressTrack.setAttribute("aria-valuenow", "0");
  elements.progressValue.textContent = "—";
}

function updateElapsed() {
  if (!state.startedAt) return;
  elements.elapsedTime.textContent = formatDuration((Date.now() - state.startedAt) / 1000);
}

function setBusy(busy) {
  state.busy = busy;
  elements.startButton.disabled = busy || !isConvertible();
  elements.chooseButton.disabled = busy;
  elements.removeFile.disabled = busy;
  elements.forceProcess.disabled = busy || !state.metadata;
  elements.cancelButton.classList.toggle("hidden", !busy);
  if (busy) {
    state.startedAt = Date.now();
    clearInterval(state.timer);
    state.timer = setInterval(updateElapsed, 500);
  } else {
    clearInterval(state.timer);
    state.timer = null;
    state.startedAt = null;
  }
}

function hasSupportedDimensions(metadata) {
  return Number.isFinite(metadata?.width)
    && metadata.width >= 16
    && Number.isFinite(metadata?.height)
    && metadata.height >= 16;
}

function isConvertible() {
  return Boolean(
    state.file
    && state.metadata
    && (state.metadata.isSDR || elements.forceProcess.checked)
    && hasSupportedDimensions(state.metadata)
    && plannedEngine(state.metadata) !== "none",
  );
}

// `?engine=ffmpeg` forces the FFmpeg encoder (for troubleshooting).
const forceFFmpegEngine = new URLSearchParams(location.search).get("engine") === "ffmpeg";

function withoutFinalPeriod(text) {
  return String(text).trim().replace(/\.+$/, "");
}

function hardwarePathLikely(metadata) {
  return Boolean(
    !forceFFmpegEngine
    && metadata?.source === "mediabunny"
    && metadata.browserCanDecode
    && state.hardwareReady !== false
    && fastPathApisAvailable(),
  );
}

/** "hardware", "cpu", or "none" when this browser has no usable encoder. */
function plannedEngine(metadata) {
  if (hardwarePathLikely(metadata)) return "hardware";
  return canUseMultithreadCore() ? "cpu" : "none";
}

function clearOutput() {
  if (state.outputUrl) URL.revokeObjectURL(state.outputUrl);
  state.outputUrl = null;
  elements.exportPreview.removeAttribute("src");
  elements.exportPreview.load();
  elements.downloadButton.removeAttribute("href");
  elements.exportCard.classList.add("hidden");
}

function renderMetadata(metadata) {
  Object.entries(metadata.display).forEach(([key, value]) => {
    if (metadataElements[key]) metadataElements[key].textContent = value;
  });
  elements.analysisStatus.textContent = "ANALYSIS COMPLETE";
  updateCompatibilityState();
}

function updateCompatibilityState() {
  const metadata = state.metadata;
  if (!metadata) return;
  elements.compatibilityNotice.classList.add("hidden");
  elements.compatibilityNotice.textContent = "";
  const engine = plannedEngine(metadata);
  if (!hasSupportedDimensions(metadata)) {
    elements.compatibilityNotice.textContent =
      "The video dimensions could not be read, so this file cannot be converted.";
    elements.compatibilityNotice.classList.remove("hidden");
  } else if (engine === "none") {
    elements.compatibilityNotice.textContent =
      "This browser can't convert videos: it has no hardware HEVC Main 10 encoder and blocks the CPU encoder. "
      + "This is common in TikTok, Instagram and Discord in-app browsers and in private windows. "
      + "Open this page directly in Chrome, Edge or Safari.";
    elements.compatibilityNotice.classList.remove("hidden");
  } else if (!metadata.isSDR && elements.forceProcess.checked) {
    elements.compatibilityNotice.textContent =
      "Forced processing assumes BT.709 SDR input. If this video is HDR or uses another color format, its converted colors and brightness may be incorrect.";
    elements.compatibilityNotice.classList.remove("hidden");
  } else if (!metadata.isSDR) {
    elements.compatibilityNotice.textContent =
      "This video is already HDR (PQ, HLG or 10-bit BT.2020). Enable force processing only if you know the source is SDR.";
    elements.compatibilityNotice.classList.remove("hidden");
  } else if (metadata.colorMetadataInferred) {
    elements.compatibilityNotice.textContent =
      "Some color tags are missing from this file (common for screen recordings and edited exports). It will be treated as standard BT.709 SDR.";
    elements.compatibilityNotice.classList.remove("hidden");
  }
  if (hasSupportedDimensions(metadata)) {
    const outputDimensions = getHDR10OutputDimensions(metadata);
    if (outputDimensions.downscaled) {
      const downscaleWarning =
        `Source exceeds 1080p. HDR10 output will be automatically downscaled to ${outputDimensions.width} × ${outputDimensions.height}, preserving aspect ratio and frame rate.`;
      elements.compatibilityNotice.textContent = [
        elements.compatibilityNotice.textContent,
        downscaleWarning,
      ].filter(Boolean).join(" ");
      elements.compatibilityNotice.classList.remove("hidden");
    }
  }
  elements.startButton.disabled = state.busy || !isConvertible();
  if (state.busy) return;
  if (!isConvertible()) {
    if (!hasSupportedDimensions(metadata)) {
      setStatus("Unsupported dimensions");
      elements.processMessage.textContent = "The video dimensions could not be read from this file.";
    } else if (engine === "none") {
      setStatus("Browser not supported");
      elements.processMessage.textContent = "Open this page in Chrome, Edge or Safari (not inside another app) to convert.";
    } else {
      setStatus("Unsupported input");
      elements.processMessage.textContent = "This video is already HDR. Enable force processing to convert it anyway.";
    }
  } else {
    const outputDimensions = getHDR10OutputDimensions(metadata);
    setStatus(metadata.isSDR ? "Ready to convert" : "Ready to force convert");
    const messages = [];
    if (!metadata.isSDR) {
      messages.push("Forced conversion will interpret the source color metadata as BT.709 SDR.");
    }
    messages.push(engine === "hardware"
      ? "Your GPU's hardware HEVC Main 10 encoder will be used for fast conversion."
      : forceFFmpegEngine
        ? "The CPU encoder was requested with ?engine=ffmpeg, so x265 will run on the CPU (slower)."
        : state.hardwareReady === false || !fastPathApisAvailable()
        ? `GPU encoding is unavailable: ${withoutFinalPeriod(getFastPathUnavailableReason() || "no hardware HEVC Main 10 encoder")}. The x265 encoder will run on the CPU (slower).`
        : "The browser can't decode this file format itself, so the x265 encoder will run on the CPU (slower).");
    if (outputDimensions.downscaled) {
      messages.push(
        `The source will be downscaled to ${outputDimensions.width} × ${outputDimensions.height} (1080p maximum).`,
      );
    }
    elements.processMessage.textContent = messages.join(" ");
  }
}

function clearFileState() {
  if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
  state.sourceUrl = null;
  elements.forceProcess.checked = false;
  elements.forceProcess.disabled = true;
  state.file = null;
  state.metadata = null;
  state.hardwareReady = null;
  elements.fileInput.value = "";
  elements.fileRow.classList.add("hidden");
  elements.infoCard.classList.add("hidden");
  elements.originalPreview.removeAttribute("src");
  elements.hdrPreview.removeAttribute("src");
  elements.originalPreview.load();
  elements.hdrPreview.load();
  elements.previewEmpty.classList.remove("hidden");
  elements.playToggle.disabled = true;
  elements.compareRange.disabled = true;
  elements.compareNote.textContent = "Complete a conversion to compare";
  elements.compareDivider.classList.add("hidden");
  elements.compareOverlay.style.clipPath = "inset(0 0 0 50%)";
  clearOutput();
  elements.compatibilityNotice.classList.add("hidden");
  elements.startButton.disabled = true;
  clearIndeterminateProgress();
  setStatus("Ready when you are");
  elements.processMessage.textContent = "Conversion runs on your device. Large files need substantial memory and processing time.";
  elements.elapsedTime.textContent = "00:00";
}

async function selectFile(file) {
  if (state.busy) {
    showToast("Wait for the current video operation to finish or cancel it first.");
    return;
  }
  if (!isSupportedVideoFile(file)) {
    showToast("Choose a non-empty video file (MP4, MKV, MOV, WEBM, or another FFmpeg-readable format).");
    return;
  }
  if (file.size > MAX_INPUT_BYTES) {
    showToast("This file is larger than 2 GiB. Try a shorter or smaller video.");
    return;
  }

  clearFileState();
  const generation = ++state.generation;
  state.file = file;
  state.sourceUrl = URL.createObjectURL(file);
  elements.fileName.textContent = file.name;
  elements.fileSize.textContent = formatBytes(file.size);
  elements.fileRow.classList.remove("hidden");
  elements.infoCard.classList.remove("hidden");
  elements.analysisStatus.textContent = "ANALYZING LOCALLY";
  elements.originalPreview.src = state.sourceUrl;
  elements.previewEmpty.classList.add("hidden");
  elements.playToggle.disabled = false;
  elements.playToggle.innerHTML = '<span aria-hidden="true">▶</span> Play video';
  elements.startButton.disabled = true;
  elements.processMessage.textContent = "Reading the video's details locally.";
  setIndeterminateProgress();
  setStatus("Analyzing video", "active");
  setBusy(true);

  try {
    const metadata = await analyzeVideo(file, {
      onStatus: (message) => {
        if (generation !== state.generation) return;
        elements.processMessage.textContent = message;
      },
    });
    if (generation !== state.generation) return;
    if (hardwarePathLikely(metadata)) {
      elements.processMessage.textContent = "Checking for a hardware HEVC Main 10 encoder.";
      state.hardwareReady = await checkHardwareEncoder(metadata);
      if (generation !== state.generation) return;
    }
    state.metadata = metadata;
    renderMetadata(metadata);
    const outputDimensions = getHDR10OutputDimensions(metadata);
    if (outputDimensions.downscaled) {
      showToast(
        `Source exceeds 1080p. It will be automatically downscaled to ${outputDimensions.width} × ${outputDimensions.height}.`,
      );
    }
    clearIndeterminateProgress();
  } catch (error) {
    if (generation !== state.generation) return;
    elements.analysisStatus.textContent = "ANALYSIS FAILED";
    elements.compatibilityNotice.textContent = error.message;
    elements.compatibilityNotice.classList.remove("hidden");
    elements.startButton.disabled = true;
    setStatus("Could not analyze video");
    elements.processMessage.textContent = "Check that the file is a supported video and try again.";
    clearIndeterminateProgress();
    showToast(error.message);
  } finally {
    if (generation === state.generation) {
      setBusy(false);
      if (state.metadata) updateCompatibilityState();
    }
  }
}

async function convert({ file, metadata, intensity, forceColorMetadata, signal, generation }) {
  const isCurrent = () => generation === state.generation;
  const onStatus = (message) => {
    if (isCurrent()) elements.processMessage.textContent = message;
  };
  const onProgress = ({ ratio }) => {
    if (!isCurrent() || ratio === null || !(ratio >= 0 && ratio <= 1)) return;
    elements.progressFill.classList.remove("indeterminate");
    setProgress(ratio * 100);
  };

  let hardwareError = null;
  if (hardwarePathLikely(metadata)) {
    try {
      setStatus("Processing HDR10 video (hardware)", "active");
      const output = await processHDR10Fast({ file, metadata, intensity, signal, onStatus, onProgress });
      return { output, engine: "hardware" };
    } catch (error) {
      if (isCancelError(error) || signal.aborted || !isCurrent()) throw error;
      console.warn("Hardware conversion is unavailable; switching to the FFmpeg encoder.", error);
      if (error instanceof FastPathUnavailableError && /encoder/i.test(error.message)) {
        disableFastPath(error.message);
      }
      hardwareError = withoutFinalPeriod(error?.message || error);
      clearIndeterminateProgress();
      setIndeterminateProgress();
      onStatus(`GPU encoding failed (${hardwareError}), so the CPU encoder is taking over.`);
    }
  }

  setStatus("Processing HDR10 video", "active");
  const output = await processHDR10FFmpeg({
    file,
    metadata,
    intensity,
    forceColorMetadata,
    signal,
    onStatus,
    onProgress,
  });
  return { output, engine: "ffmpeg", hardwareError };
}

async function startProcessing() {
  if (state.busy || !isConvertible()) return;
  const generation = ++state.generation;
  const file = state.file;
  const metadata = state.metadata;
  const intensity = Number(elements.intensity.value);
  const abortController = new AbortController();
  state.processingAbortController = abortController;
  clearOutput();
  setBusy(true);
  setIndeterminateProgress();
  setStatus("Preparing HDR10 conversion", "active");
  elements.processMessage.textContent = "Preparing the local encoder.";

  try {
    const { output, engine, hardwareError } = await convert({
      file,
      metadata,
      intensity,
      forceColorMetadata: elements.forceProcess.checked,
      signal: abortController.signal,
      generation,
    });
    if (generation !== state.generation) return;
    setStatus("Finalizing output", "active");
    state.outputUrl = URL.createObjectURL(new Blob([output], { type: "video/mp4" }));
    const outputFilename = `${safeOutputBaseName(file.name)}_HDR10.mp4`;
    elements.exportPreview.src = state.outputUrl;
    elements.outputName.textContent = outputFilename;
    const outputDimensions = getHDR10OutputDimensions(metadata);
    const outputResolution = `${outputDimensions.width} × ${outputDimensions.height}`;
    elements.outputStats.textContent = `${formatBytes(output.byteLength)} · ${outputResolution} · ${metadata.display.fps}`;
    elements.downloadButton.href = state.outputUrl;
    elements.downloadButton.download = outputFilename;
    elements.exportCard.classList.remove("hidden");
    elements.hdrPreview.src = state.outputUrl;
    elements.hdrPreview.load();
    elements.compareRange.disabled = false;
    elements.compareDivider.classList.remove("hidden");
    elements.compareNote.textContent = "Drag to compare original and HDR10-compatible video";
    elements.playToggle.innerHTML = '<span aria-hidden="true">▶</span> Play preview';
    clearIndeterminateProgress();
    setProgress(100);
    setStatus("Completed", "success");
    elements.processMessage.textContent =
      `Finished in ${formatDuration((Date.now() - state.startedAt) / 1000)}${engine === "hardware" ? " with hardware encoding" : ""}. Verified as 10-bit HEVC Main 10 with BT.2020/PQ signaling; mastering-display metadata is not synthesized.${hardwareError ? ` The CPU encoder was used because GPU encoding failed: ${hardwareError}.` : ""}`;
    elements.elapsedTime.textContent = formatDuration((Date.now() - state.startedAt) / 1000);
    elements.playToggle.disabled = false;
    elements.exportCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
    openSupportDialog();
  } catch (error) {
    if (generation !== state.generation || isCancelError(error)) return;
    console.error("HDR10 conversion failed.", error);
    const message = error?.message || String(error);
    setStatus("Conversion failed");
    clearIndeterminateProgress();
    elements.processMessage.textContent = message;
    showToast(message);
  } finally {
    if (generation === state.generation) {
      setBusy(false);
      state.processingAbortController = null;
    }
  }
}

function cancelProcessing() {
  if (!state.busy) return;
  state.generation += 1;
  state.processingAbortController?.abort();
  setBusy(false);
  terminateFFmpeg();
  state.processingAbortController = null;
  clearIndeterminateProgress();
  setProgress(0);
  setStatus("Canceled");
  elements.processMessage.textContent = "Processing was canceled. Start again to retry.";
  elements.elapsedTime.textContent = "00:00";
}

function updateIntensity() {
  const value = Number(elements.intensity.value);
  elements.intensityValue.textContent = String(value);
  elements.intensity.setAttribute("aria-valuetext", `${value} percent`);
  elements.intensity.style.background = `linear-gradient(90deg, var(--accent) 0%, var(--accent) ${value}%, #303038 ${value}%, #303038 100%)`;
}

function updateComparison() {
  const split = Number(elements.compareRange.value);
  elements.compareOverlay.style.clipPath = `inset(0 0 0 ${split}%)`;
  elements.compareDivider.style.left = `${split}%`;
}

async function togglePreviewPlayback() {
  if (elements.originalPreview.paused) {
    try {
      await elements.originalPreview.play();
      if (state.outputUrl) {
        elements.hdrPreview.currentTime = elements.originalPreview.currentTime;
        await elements.hdrPreview.play();
      }
      elements.playToggle.innerHTML = state.outputUrl
        ? '<span aria-hidden="true">Ⅱ</span> Pause preview'
        : '<span aria-hidden="true">Ⅱ</span> Pause video';
    } catch (error) {
      showToast(`Preview playback failed: ${error.message}`);
    }
  } else {
    elements.originalPreview.pause();
    elements.hdrPreview.pause();
    elements.playToggle.innerHTML = state.outputUrl
      ? '<span aria-hidden="true">▶</span> Play preview'
      : '<span aria-hidden="true">▶</span> Play video';
  }
}

elements.forceProcess.disabled = true;
elements.chooseButton.addEventListener("click", () => elements.fileInput.click());
elements.dropzone.addEventListener("click", (event) => {
  if (event.target.closest("button")) return;
  elements.fileInput.click();
});
elements.dropzone.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    elements.fileInput.click();
  }
});
elements.fileInput.addEventListener("change", (event) => {
  const [file] = event.target.files;
  if (file) selectFile(file);
});
elements.removeFile.addEventListener("click", () => {
  if (state.busy) return;
  state.generation += 1;
  clearFileState();
});
elements.startButton.addEventListener("click", startProcessing);
elements.cancelButton.addEventListener("click", cancelProcessing);
elements.supportDialogClose.addEventListener("click", closeSupportDialog);
elements.supportDialog.addEventListener("click", (event) => {
  if (event.target === elements.supportDialog) closeSupportDialog();
});
elements.supportDialog.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeSupportDialog();
    return;
  }
  if (event.key !== "Tab") return;
  const focusable = [
    elements.supportDialogClose,
    ...elements.supportDialog.querySelectorAll("a[href]"),
  ];
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});
elements.forceProcess.addEventListener("change", updateCompatibilityState);
elements.intensity.addEventListener("input", updateIntensity);
elements.compareRange.addEventListener("input", updateComparison);
elements.playToggle.addEventListener("click", togglePreviewPlayback);
elements.originalPreview.addEventListener("timeupdate", () => {
  if (state.syncingPreview || elements.hdrPreview.readyState < 2) return;
  if (Math.abs(elements.hdrPreview.currentTime - elements.originalPreview.currentTime) > 0.12) {
    state.syncingPreview = true;
    elements.hdrPreview.currentTime = elements.originalPreview.currentTime;
    state.syncingPreview = false;
  }
});
elements.originalPreview.addEventListener("ended", () => {
  elements.hdrPreview.pause();
  elements.playToggle.innerHTML = state.outputUrl
    ? '<span aria-hidden="true">▶</span> Play preview'
    : '<span aria-hidden="true">▶</span> Play video';
});
elements.originalPreview.addEventListener("error", () => {
  if (state.file) showToast("This browser cannot preview the source video codec. FFmpeg may still be able to analyze and convert it.");
});
elements.originalPreview.addEventListener("play", () => {
  if (state.outputUrl) elements.hdrPreview.play().catch(() => {});
});
elements.originalPreview.addEventListener("pause", () => elements.hdrPreview.pause());
elements.dropzone.addEventListener("dragover", (event) => {
  event.preventDefault();
  elements.dropzone.classList.add("drag-over");
});
elements.dropzone.addEventListener("dragleave", (event) => {
  if (!elements.dropzone.contains(event.relatedTarget)) elements.dropzone.classList.remove("drag-over");
});
elements.dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  elements.dropzone.classList.remove("drag-over");
  const [file] = event.dataTransfer.files;
  if (file) selectFile(file);
});
window.addEventListener("beforeunload", () => {
  clearInterval(state.timer);
  if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
  if (state.outputUrl) URL.revokeObjectURL(state.outputUrl);
  terminateFFmpeg();
});

updateIntensity();
updateComparison();
