// HEVC sequence parameter set (SPS) helpers.
//
// Hardware encoders behind WebCodecs do not reliably write colour information
// into the bitstream's VUI. HDR10 players and upload pipelines read it from
// there, so the SPS is rewritten to signal BT.2020 primaries, SMPTE ST 2084 (PQ)
// transfer, BT.2020 non-constant-luminance matrix and limited range.

const NAL_SPS = 33;
const COLOUR_PRIMARIES_BT2020 = 9;
const TRANSFER_SMPTE2084 = 16;
const MATRIX_BT2020_NCL = 9;
const VIDEO_FORMAT_UNSPECIFIED = 5;

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }

  readBit() {
    const byte = this.bytes[this.pos >> 3];
    if (byte === undefined) throw new Error("SPS ended unexpectedly.");
    const bit = (byte >> (7 - (this.pos & 7))) & 1;
    this.pos += 1;
    return bit;
  }

  readBits(count) {
    let value = 0;
    for (let i = 0; i < count; i += 1) value = value * 2 + this.readBit();
    return value;
  }

  skipBits(count) {
    this.pos += count;
    if (this.pos > this.bytes.length * 8) throw new Error("SPS ended unexpectedly.");
  }

  readUE() {
    let leadingZeros = 0;
    while (this.readBit() === 0) {
      leadingZeros += 1;
      if (leadingZeros > 31) throw new Error("Invalid Exp-Golomb code in SPS.");
    }
    return 2 ** leadingZeros - 1 + this.readBits(leadingZeros);
  }

  readSE() {
    const value = this.readUE();
    return value % 2 === 0 ? -(value / 2) : (value + 1) / 2;
  }
}

class BitWriter {
  constructor(capacity) {
    this.bytes = new Uint8Array(capacity);
    this.pos = 0;
  }

  writeBit(bit) {
    const index = this.pos >> 3;
    if (index >= this.bytes.length) {
      const grown = new Uint8Array(this.bytes.length * 2 + 16);
      grown.set(this.bytes);
      this.bytes = grown;
    }
    if (bit) this.bytes[index] |= 0x80 >> (this.pos & 7);
    this.pos += 1;
  }

  writeBits(value, count) {
    for (let i = count - 1; i >= 0; i -= 1) this.writeBit(Math.floor(value / 2 ** i) & 1);
  }

  copyFrom(reader, endBit) {
    while (reader.pos < endBit) this.writeBit(reader.readBit());
  }

  finish() {
    this.writeBit(1); // rbsp_stop_one_bit
    while (this.pos & 7) this.writeBit(0);
    return this.bytes.subarray(0, this.pos >> 3);
  }
}

export function removeEmulationPrevention(nal) {
  const output = new Uint8Array(nal.length);
  let length = 0;
  let zeros = 0;
  for (let i = 0; i < nal.length; i += 1) {
    const byte = nal[i];
    if (zeros >= 2 && byte === 0x03) {
      zeros = 0;
      continue;
    }
    output[length++] = byte;
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return output.subarray(0, length);
}

export function addEmulationPrevention(rbsp) {
  const output = new Uint8Array(rbsp.length + Math.ceil(rbsp.length / 2) + 4);
  let length = 0;
  let zeros = 0;
  for (let i = 0; i < rbsp.length; i += 1) {
    const byte = rbsp[i];
    if (zeros >= 2 && byte <= 0x03) {
      output[length++] = 0x03;
      zeros = 0;
    }
    output[length++] = byte;
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return output.subarray(0, length);
}

function skipProfileTierLevel(reader, maxSubLayersMinus1) {
  const profile = {
    profileSpace: reader.readBits(2),
    tierFlag: reader.readBits(1),
    profileIdc: reader.readBits(5),
  };
  reader.skipBits(32); // general_profile_compatibility_flags
  reader.skipBits(48); // progressive/interlaced/non-packed/frame-only + 44 reserved bits
  profile.levelIdc = reader.readBits(8);
  const subLayerProfilePresent = [];
  const subLayerLevelPresent = [];
  for (let i = 0; i < maxSubLayersMinus1; i += 1) {
    subLayerProfilePresent.push(reader.readBit());
    subLayerLevelPresent.push(reader.readBit());
  }
  if (maxSubLayersMinus1 > 0) {
    for (let i = maxSubLayersMinus1; i < 8; i += 1) reader.skipBits(2);
  }
  for (let i = 0; i < maxSubLayersMinus1; i += 1) {
    if (subLayerProfilePresent[i]) reader.skipBits(88);
    if (subLayerLevelPresent[i]) reader.skipBits(8);
  }
  return profile;
}

function skipScalingListData(reader) {
  for (let sizeId = 0; sizeId < 4; sizeId += 1) {
    for (let matrixId = 0; matrixId < 6; matrixId += sizeId === 3 ? 3 : 1) {
      if (!reader.readBit()) {
        reader.readUE(); // scaling_list_pred_matrix_id_delta
      } else {
        const coefficientCount = Math.min(64, 1 << (4 + (sizeId << 1)));
        if (sizeId > 1) reader.readSE();
        for (let i = 0; i < coefficientCount; i += 1) reader.readSE();
      }
    }
  }
}

function skipShortTermRefPicSets(reader, count) {
  const numDeltaPocs = [];
  for (let index = 0; index < count; index += 1) {
    let interPrediction = 0;
    if (index !== 0) interPrediction = reader.readBit();
    if (interPrediction) {
      reader.readBit(); // delta_rps_sign
      reader.readUE(); // abs_delta_rps_minus1
      const reference = numDeltaPocs[index - 1] ?? 0;
      let used = 0;
      for (let j = 0; j <= reference; j += 1) {
        const usedByCurrent = reader.readBit();
        const useDelta = usedByCurrent || reader.readBit();
        if (useDelta) used += 1;
      }
      numDeltaPocs[index] = used;
    } else {
      const negative = reader.readUE();
      const positive = reader.readUE();
      for (let i = 0; i < negative + positive; i += 1) {
        reader.readUE();
        reader.readBit();
      }
      numDeltaPocs[index] = negative + positive;
    }
  }
}

function lastPayloadBit(rbsp) {
  for (let i = rbsp.length - 1; i >= 0; i -= 1) {
    const byte = rbsp[i];
    if (!byte) continue;
    let bit = 0;
    while (!((byte >> bit) & 1)) bit += 1;
    return i * 8 + (7 - bit);
  }
  throw new Error("SPS has no stop bit.");
}

/**
 * Parses an SPS NAL unit (with its two-byte header, emulation prevention
 * intact) up to and including the VUI signal-type fields.
 */
export function parseHevcSps(nal) {
  const rbsp = removeEmulationPrevention(nal);
  const reader = new BitReader(rbsp);
  reader.skipBits(16); // NAL unit header
  reader.skipBits(4); // sps_video_parameter_set_id
  const maxSubLayersMinus1 = reader.readBits(3);
  reader.skipBits(1); // sps_temporal_id_nesting_flag
  const profile = skipProfileTierLevel(reader, maxSubLayersMinus1);
  reader.readUE(); // sps_seq_parameter_set_id
  const chromaFormatIdc = reader.readUE();
  if (chromaFormatIdc === 3) reader.skipBits(1);
  const width = reader.readUE();
  const height = reader.readUE();
  if (reader.readBit()) {
    reader.readUE();
    reader.readUE();
    reader.readUE();
    reader.readUE();
  }
  const bitDepthLuma = reader.readUE() + 8;
  const bitDepthChroma = reader.readUE() + 8;
  const log2MaxPocLsb = reader.readUE() + 4;
  const subLayerOrderingInfo = reader.readBit();
  for (let i = subLayerOrderingInfo ? 0 : maxSubLayersMinus1; i <= maxSubLayersMinus1; i += 1) {
    reader.readUE();
    reader.readUE();
    reader.readUE();
  }
  for (let i = 0; i < 6; i += 1) reader.readUE();
  if (reader.readBit() && reader.readBit()) skipScalingListData(reader);
  reader.skipBits(2); // amp_enabled_flag, sample_adaptive_offset_enabled_flag
  if (reader.readBit()) {
    reader.skipBits(8);
    reader.readUE();
    reader.readUE();
    reader.skipBits(1);
  }
  skipShortTermRefPicSets(reader, reader.readUE());
  if (reader.readBit()) {
    const longTermCount = reader.readUE();
    for (let i = 0; i < longTermCount; i += 1) reader.skipBits(log2MaxPocLsb + 1);
  }
  reader.skipBits(2); // sps_temporal_mvp_enabled_flag, strong_intra_smoothing_enabled_flag

  const vuiFlagBit = reader.pos;
  const vuiPresent = reader.readBit();
  const result = {
    rbsp,
    profileIdc: profile.profileIdc,
    levelIdc: profile.levelIdc,
    chromaFormatIdc,
    width,
    height,
    bitDepthLuma,
    bitDepthChroma,
    vuiFlagBit,
    vuiPresent: Boolean(vuiPresent),
    signalTypeBit: null,
    signalTypeEndBit: null,
    colourPrimaries: 2,
    transferCharacteristics: 2,
    matrixCoefficients: 2,
    fullRange: false,
  };
  if (!vuiPresent) return result;

  if (reader.readBit()) {
    if (reader.readBits(8) === 255) reader.skipBits(32);
  }
  if (reader.readBit()) reader.skipBits(1);
  result.signalTypeBit = reader.pos;
  if (reader.readBit()) {
    reader.skipBits(3);
    result.fullRange = Boolean(reader.readBit());
    if (reader.readBit()) {
      result.colourPrimaries = reader.readBits(8);
      result.transferCharacteristics = reader.readBits(8);
      result.matrixCoefficients = reader.readBits(8);
    }
  }
  result.signalTypeEndBit = reader.pos;
  return result;
}

function writeHdr10SignalType(writer) {
  writer.writeBit(1); // video_signal_type_present_flag
  writer.writeBits(VIDEO_FORMAT_UNSPECIFIED, 3);
  writer.writeBit(0); // video_full_range_flag (limited)
  writer.writeBit(1); // colour_description_present_flag
  writer.writeBits(COLOUR_PRIMARIES_BT2020, 8);
  writer.writeBits(TRANSFER_SMPTE2084, 8);
  writer.writeBits(MATRIX_BT2020_NCL, 8);
}

/** Returns a new SPS NAL unit that signals HDR10 (BT.2020 / PQ / limited). */
export function patchHevcSpsForHDR10(nal) {
  const sps = parseHevcSps(nal);
  const { rbsp } = sps;
  const payloadEnd = lastPayloadBit(rbsp);
  const reader = new BitReader(rbsp);
  const writer = new BitWriter(rbsp.length + 16);

  if (sps.vuiPresent) {
    writer.copyFrom(reader, sps.signalTypeBit);
    writeHdr10SignalType(writer);
    reader.pos = sps.signalTypeEndBit;
  } else {
    writer.copyFrom(reader, sps.vuiFlagBit);
    reader.pos = sps.vuiFlagBit + 1;
    writer.writeBit(1); // vui_parameters_present_flag
    writer.writeBit(0); // aspect_ratio_info_present_flag
    writer.writeBit(0); // overscan_info_present_flag
    writeHdr10SignalType(writer);
    writer.writeBit(0); // chroma_loc_info_present_flag
    writer.writeBit(0); // neutral_chroma_indication_flag
    writer.writeBit(0); // field_seq_flag
    writer.writeBit(0); // frame_field_info_present_flag
    writer.writeBit(0); // default_display_window_flag
    writer.writeBit(0); // vui_timing_info_present_flag
    writer.writeBit(0); // bitstream_restriction_flag
  }
  writer.copyFrom(reader, payloadEnd);
  const patched = addEmulationPrevention(writer.finish());

  const check = parseHevcSps(patched);
  if (
    check.colourPrimaries !== COLOUR_PRIMARIES_BT2020
    || check.transferCharacteristics !== TRANSFER_SMPTE2084
    || check.matrixCoefficients !== MATRIX_BT2020_NCL
    || check.fullRange
    || check.width !== sps.width
    || check.height !== sps.height
    || check.bitDepthLuma !== sps.bitDepthLuma
  ) {
    throw new Error("The HEVC colour signaling could not be written.");
  }
  return patched;
}

function toBytes(source) {
  if (source instanceof Uint8Array) return source;
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  return new Uint8Array(source);
}

/** Parses an hvcC decoder configuration record. */
export function parseHvcC(description) {
  const bytes = toBytes(description);
  if (bytes.length < 23) throw new Error("The HEVC decoder configuration is too short.");
  const lengthSize = (bytes[21] & 3) + 1;
  const arrayCount = bytes[22];
  const arrays = [];
  let offset = 23;
  for (let a = 0; a < arrayCount; a += 1) {
    const header = bytes[offset];
    const count = (bytes[offset + 1] << 8) | bytes[offset + 2];
    offset += 3;
    const nalUnits = [];
    for (let n = 0; n < count; n += 1) {
      const length = (bytes[offset] << 8) | bytes[offset + 1];
      offset += 2;
      nalUnits.push(bytes.subarray(offset, offset + length));
      offset += length;
    }
    arrays.push({ header, type: header & 0x3f, nalUnits });
  }
  return { header: bytes.subarray(0, 22), lengthSize, arrays };
}

function serializeHvcC(record) {
  let size = 23;
  for (const array of record.arrays) {
    size += 3;
    for (const nal of array.nalUnits) size += 2 + nal.length;
  }
  const output = new Uint8Array(size);
  output.set(record.header, 0);
  output[22] = record.arrays.length;
  let offset = 23;
  for (const array of record.arrays) {
    output[offset] = array.header;
    output[offset + 1] = array.nalUnits.length >> 8;
    output[offset + 2] = array.nalUnits.length & 0xff;
    offset += 3;
    for (const nal of array.nalUnits) {
      output[offset] = nal.length >> 8;
      output[offset + 1] = nal.length & 0xff;
      output.set(nal, offset + 2);
      offset += 2 + nal.length;
    }
  }
  return output;
}

/** Rewrites every SPS in an hvcC record. Returns the new record and SPS info. */
export function patchHvcCForHDR10(description) {
  const record = parseHvcC(description);
  let spsInfo = null;
  for (const array of record.arrays) {
    if (array.type !== NAL_SPS) continue;
    array.nalUnits = array.nalUnits.map((nal) => {
      const patched = patchHevcSpsForHDR10(nal);
      spsInfo ||= parseHevcSps(patched);
      return patched;
    });
  }
  if (!spsInfo) throw new Error("The HEVC decoder configuration has no SPS.");
  return { description: serializeHvcC(record), lengthSize: record.lengthSize, spsInfo };
}

function nalType(nal) {
  return (nal[0] >> 1) & 0x3f;
}

/** Rewrites in-band SPS NAL units of a length-prefixed HEVC access unit. */
export function patchLengthPrefixedAccessUnit(data, lengthSize) {
  const units = [];
  let changed = false;
  let offset = 0;
  while (offset + lengthSize <= data.length) {
    let length = 0;
    for (let i = 0; i < lengthSize; i += 1) length = length * 256 + data[offset + i];
    offset += lengthSize;
    if (length <= 0 || offset + length > data.length) return data;
    let nal = data.subarray(offset, offset + length);
    if (nalType(nal) === NAL_SPS) {
      nal = patchHevcSpsForHDR10(nal);
      changed = true;
    }
    units.push(nal);
    offset += length;
  }
  if (!changed) return data;
  const total = units.reduce((sum, nal) => sum + lengthSize + nal.length, 0);
  const output = new Uint8Array(total);
  let position = 0;
  for (const nal of units) {
    for (let i = lengthSize - 1; i >= 0; i -= 1) output[position + (lengthSize - 1 - i)] = Math.floor(nal.length / 256 ** i) & 0xff;
    output.set(nal, position + lengthSize);
    position += lengthSize + nal.length;
  }
  return output;
}

/** Rewrites in-band SPS NAL units of an Annex B HEVC access unit. */
export function patchAnnexBAccessUnit(data) {
  const starts = [];
  for (let i = 0; i + 2 < data.length; i += 1) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  }
  if (!starts.length) return data;
  const units = starts.map((start, index) => {
    let end = index + 1 < starts.length ? starts[index + 1] - 3 : data.length;
    while (end > start && data[end - 1] === 0) end -= 1;
    return data.subarray(start, end);
  });
  if (!units.some((nal) => nal.length && nalType(nal) === NAL_SPS)) return data;
  const patched = units.map((nal) => (nal.length && nalType(nal) === NAL_SPS ? patchHevcSpsForHDR10(nal) : nal));
  const total = patched.reduce((sum, nal) => sum + 4 + nal.length, 0);
  const output = new Uint8Array(total);
  let position = 0;
  for (const nal of patched) {
    output.set([0, 0, 0, 1], position);
    output.set(nal, position + 4);
    position += 4 + nal.length;
  }
  return output;
}

/** Finds and parses the first SPS of an Annex B access unit (for verification). */
export function findAnnexBSps(data) {
  for (let i = 0; i + 3 < data.length; i += 1) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && nalType(data.subarray(i + 3)) === NAL_SPS) {
      let end = i + 3;
      while (end + 2 < data.length && !(data[end] === 0 && data[end + 1] === 0 && (data[end + 2] === 1 || data[end + 2] === 0))) end += 1;
      if (end + 2 >= data.length) end = data.length;
      return data.subarray(i + 3, end);
    }
  }
  return null;
}
