// 3D LUT (.cube) for the FFmpeg path. It encodes exactly the same transform as
// the WebGL shader (BT.1886 gamma 2.4 → linear, BT.709 → BT.2020 primaries,
// SDR white → nominal peak, SMPTE ST 2084 encode), applied to R'G'B'.
// lut3d interpolates it far faster than two float zscale passes in WebAssembly.

const M = [
  [0.6274040, 0.3292820, 0.0433136],
  [0.0690970, 0.9195400, 0.0113612],
  [0.0163916, 0.0880132, 0.8955950],
];

function pqEncode(value) {
  const m1 = 0.1593017578125;
  const m2 = 78.84375;
  const c1 = 0.8359375;
  const c2 = 18.8515625;
  const c3 = 18.6875;
  const p = Math.max(0, Math.min(1, value)) ** m1;
  return ((c1 + c2 * p) / (1 + c3 * p)) ** m2;
}

export function buildHDRCube(peakNits, size = 65) {
  const scale = peakNits / 10000;
  const lines = [`LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  const linear = new Float64Array(size);
  for (let i = 0; i < size; i += 1) linear[i] = (i / (size - 1)) ** 2.4;
  // .cube order: red changes fastest, then green, then blue.
  for (let b = 0; b < size; b += 1) {
    for (let g = 0; g < size; g += 1) {
      for (let r = 0; r < size; r += 1) {
        const lr = linear[r];
        const lg = linear[g];
        const lb = linear[b];
        const out = M.map((row) => pqEncode(Math.max(0, row[0] * lr + row[1] * lg + row[2] * lb) * scale));
        lines.push(`${out[0].toFixed(6)} ${out[1].toFixed(6)} ${out[2].toFixed(6)}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}
