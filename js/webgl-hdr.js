// WebGL2 frame converter: BT.709 SDR → BT.2020 / PQ, 10-bit 4:2:0.
//
// The whole conversion, including chroma subsampling and 10-bit packing, runs
// in one fragment shader. Each RGBA8 output pixel carries two little-endian
// 16-bit samples, laid out so a single readPixels() returns a ready-to-use
// I420P10 buffer (Y plane, then U, then V). The math mirrors the FFmpeg zscale
// path: BT.1886 (gamma 2.4) linearization, BT.709→BT.2020 primaries in linear
// light, SDR white mapped to the chosen nominal peak, SMPTE ST 2084 encoding
// and limited-range BT.2020 non-constant-luminance YCbCr.

const VERTEX_SHADER = `#version 300 es
in vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D u_source;
uniform uvec2 u_outSize;
uniform uint u_packedWidth;
uniform vec2 u_uvScale;
uniform int u_rotation;
uniform bool u_flip;
uniform float u_peak;

out vec4 outColor;

const mat3 BT709_TO_BT2020 = mat3(
  0.6274040, 0.0690970, 0.0163916,
  0.3292820, 0.9195400, 0.0880132,
  0.0433136, 0.0113612, 0.8955950
);
const vec3 LUMA = vec3(0.2627, 0.6780, 0.0593);

vec2 displayToSource(vec2 uv) {
  if (u_flip) uv.x = 1.0 - uv.x;
  if (u_rotation == 1) return vec2(uv.y, 1.0 - uv.x);
  if (u_rotation == 2) return vec2(1.0 - uv.x, 1.0 - uv.y);
  if (u_rotation == 3) return vec2(1.0 - uv.y, uv.x);
  return uv;
}

vec3 pqEncode(vec3 value) {
  const float m1 = 0.1593017578125;
  const float m2 = 78.84375;
  const float c1 = 0.8359375;
  const float c2 = 18.8515625;
  const float c3 = 18.6875;
  vec3 p = pow(clamp(value, 0.0, 1.0), vec3(m1));
  return pow((c1 + c2 * p) / (1.0 + c3 * p), vec3(m2));
}

vec3 convertPixel(uint x, uint y) {
  vec2 uv = (vec2(float(x), float(y)) + 0.5) * u_uvScale;
  vec3 sdr = clamp(texture(u_source, displayToSource(uv)).rgb, 0.0, 1.0);
  vec3 linear709 = pow(sdr, vec3(2.4));
  vec3 linear2020 = max(BT709_TO_BT2020 * linear709, 0.0);
  return pqEncode(linear2020 * u_peak);
}

float sampleCode(uint s) {
  uint width = u_outSize.x;
  uint height = u_outSize.y;
  uint lumaCount = width * height;
  if (s < lumaCount) {
    uint y = s / width;
    uint x = s - y * width;
    float luma = dot(convertPixel(x, y), LUMA);
    return clamp(floor(64.0 + 876.0 * luma + 0.5), 64.0, 940.0);
  }
  uint chromaWidth = width / 2u;
  uint chromaCount = chromaWidth * (height / 2u);
  uint c = s - lumaCount;
  bool isCr = false;
  if (c >= chromaCount) {
    c -= chromaCount;
    isCr = true;
  }
  if (c >= chromaCount) return 0.0;
  uint cy = c / chromaWidth;
  uint cx = c - cy * chromaWidth;
  uint x0 = cx * 2u;
  uint y0 = cy * 2u;
  vec3 rgb = 0.25 * (
    convertPixel(x0, y0)
    + convertPixel(x0 + 1u, y0)
    + convertPixel(x0, y0 + 1u)
    + convertPixel(x0 + 1u, y0 + 1u)
  );
  float luma = dot(rgb, LUMA);
  float chroma = isCr ? (rgb.r - luma) / 1.4746 : (rgb.b - luma) / 1.8814;
  return clamp(floor(512.0 + 896.0 * chroma + 0.5), 64.0, 960.0);
}

void main() {
  uint index = uint(gl_FragCoord.y) * u_packedWidth + uint(gl_FragCoord.x);
  float first = sampleCode(index * 2u);
  float second = sampleCode(index * 2u + 1u);
  float firstHigh = floor(first / 256.0);
  float secondHigh = floor(second / 256.0);
  outColor = vec4(first - firstHigh * 256.0, firstHigh, second - secondHigh * 256.0, secondHigh) / 255.0;
}`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`WebGL shader failed to compile: ${log}`);
  }
  return shader;
}

function createCanvas(width, height) {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function isWebGL2Available() {
  try {
    const canvas = createCanvas(1, 1);
    const gl = canvas.getContext("webgl2");
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a reusable converter for frames of one output size.
 * `render(frame, transform)` returns a Uint8Array view over an internal
 * buffer that holds a tightly packed I420P10 frame; it is overwritten by the
 * next call, so copy it (e.g. via `new VideoFrame(...)`) before rendering again.
 */
export function createHDRRenderer({ width, height, peakNits }) {
  if (width % 2 || height % 2) throw new Error("The HDR renderer needs even output dimensions.");
  const packedWidth = width / 2;
  const totalSamples = width * height * 1.5;
  const packedHeight = Math.ceil(totalSamples / 2 / packedWidth);

  const canvas = createCanvas(1, 1);
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: "high-performance",
  });
  if (!gl) throw new Error("WebGL2 is not available.");

  const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  if (packedWidth > maxSize || packedHeight > maxSize) {
    throw new Error("The video is larger than this GPU's texture limit.");
  }

  const program = gl.createProgram();
  gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
  gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`WebGL program failed to link: ${gl.getProgramInfoLog(program)}`);
  }
  gl.useProgram(program);

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const positionLocation = gl.getAttribLocation(program, "a_position");
  gl.enableVertexAttribArray(positionLocation);
  gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);

  const sourceTexture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

  const targetTexture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, targetTexture);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, packedWidth, packedHeight);
  const framebuffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, targetTexture, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error("The WebGL render target could not be created.");
  }
  gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
  gl.viewport(0, 0, packedWidth, packedHeight);
  gl.pixelStorei(gl.PACK_ALIGNMENT, 4);

  const uniforms = {
    source: gl.getUniformLocation(program, "u_source"),
    outSize: gl.getUniformLocation(program, "u_outSize"),
    packedWidth: gl.getUniformLocation(program, "u_packedWidth"),
    uvScale: gl.getUniformLocation(program, "u_uvScale"),
    rotation: gl.getUniformLocation(program, "u_rotation"),
    flip: gl.getUniformLocation(program, "u_flip"),
    peak: gl.getUniformLocation(program, "u_peak"),
  };
  gl.uniform1i(uniforms.source, 0);
  gl.uniform2ui(uniforms.outSize, width, height);
  gl.uniform1ui(uniforms.packedWidth, packedWidth);
  gl.uniform1f(uniforms.peak, peakNits / 10000);

  const readback = new Uint8Array(packedWidth * packedHeight * 4);
  let lost = false;
  canvas.addEventListener?.("webglcontextlost", (event) => {
    event.preventDefault();
    lost = true;
  });

  return {
    width,
    height,
    byteLength: width * height * 3,
    /**
     * @param source VideoFrame (or any TexImageSource) in coded orientation.
     * @param transform { rotation: 0|90|180|270, flip: boolean,
     *   displayWidth, displayHeight (after rotation), downscaled: boolean }
     */
    render(source, { rotation = 0, flip = false, displayWidth, displayHeight, downscaled }) {
      if (lost || gl.isContextLost()) throw new Error("The WebGL context was lost.");
      gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
      // Without scaling, output pixels map 1:1 to source pixels (odd sizes
      // lose their last row/column). With scaling, the frame is resampled.
      const scaleX = downscaled ? 1 / width : 1 / displayWidth;
      const scaleY = downscaled ? 1 / height : 1 / displayHeight;
      gl.uniform2f(uniforms.uvScale, scaleX, scaleY);
      gl.uniform1i(uniforms.rotation, ((rotation % 360) + 360) % 360 / 90);
      gl.uniform1i(uniforms.flip, flip ? 1 : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.readPixels(0, 0, packedWidth, packedHeight, gl.RGBA, gl.UNSIGNED_BYTE, readback);
      const error = gl.getError();
      if (error !== gl.NO_ERROR) throw new Error(`WebGL failed to convert the frame (error ${error}).`);
      return readback.subarray(0, width * height * 3);
    },
    dispose() {
      gl.deleteTexture(sourceTexture);
      gl.deleteTexture(targetTexture);
      gl.deleteFramebuffer(framebuffer);
      gl.deleteBuffer(quad);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
