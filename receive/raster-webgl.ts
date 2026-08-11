import { RASTER_GRID_MODULES } from "../shared/raster-profile";
import {
  RASTER_QR_QUIET_ZONE_MODULES,
  type BootstrapQrRasterBounds,
  type RasterQuadrilateral,
} from "../shared/raster-sampler";

export type RasterWebGlReadbackPath = "r8" | "rgba8";

export interface RasterWebGlTargetSize {
  readonly width: number;
  readonly height: number;
}

export interface RasterWebGlDiagnostics {
  readonly path: RasterWebGlReadbackPath;
  readonly uploadMs: number;
  readonly warpMs: number;
  readonly readbackMs: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly targetWidth: number;
  readonly targetHeight: number;
}

export interface RasterWebGlResult {
  /** Top-to-bottom, row-major, one unsigned luminance byte per output pixel. */
  readonly gray: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly diagnostics: RasterWebGlDiagnostics;
}

export interface RasterWebGlSupport {
  readonly supported: boolean;
  readonly path?: RasterWebGlReadbackPath;
  readonly reason?: string;
}

export interface RasterWebGlSamplerOptions {
  readonly canvas?: HTMLCanvasElement | OffscreenCanvas;
  readonly contextAttributes?: WebGLContextAttributes;
  /** Defaults to auto (R8 first). A fixed path is useful for fallback tests. */
  readonly readbackPath?: "auto" | RasterWebGlReadbackPath;
}

export interface RasterWarpTransform {
  /** Row-major 3x3 matrix mapping output pixel coordinates to source pixels. */
  readonly matrix: readonly [number, number, number, number, number, number, number, number, number];
  map(x: number, y: number): { readonly x: number; readonly y: number };
}

interface GlResources {
  readonly program: WebGLProgram;
  readonly vao: WebGLVertexArrayObject;
  readonly sourceTexture: WebGLTexture;
  readonly framebuffer: WebGLFramebuffer;
  outputTexture?: WebGLTexture;
  outputWidth: number;
  outputHeight: number;
}

const DEFAULT_ATTRIBUTES: WebGLContextAttributes = {
  alpha: false,
  antialias: false,
  depth: false,
  failIfMajorPerformanceCaveat: true,
  powerPreference: "high-performance",
  premultipliedAlpha: false,
  preserveDrawingBuffer: false,
  stencil: false,
};

export const RASTER_WEBGL_VERTEX_SHADER = `#version 300 es
const vec2 POSITIONS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2( 3.0, -1.0),
  vec2(-1.0,  3.0)
);
void main() {
  gl_Position = vec4(POSITIONS[gl_VertexID], 0.0, 1.0);
}`;

export const RASTER_WEBGL_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D u_source;
uniform vec2 u_source_size;
uniform mat3 u_target_to_source;
out vec4 out_color;
void main() {
  vec3 projected = u_target_to_source * vec3(gl_FragCoord.xy, 1.0);
  vec2 source_pixel = projected.xy / projected.z;
  vec4 color = texture(u_source, source_pixel / u_source_size);
  float luminance = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
  float gray = luminance * color.a + (1.0 - color.a);
  out_color = vec4(gray, 0.0, 0.0, 1.0);
}`;

/**
 * Builds the exact matrix uploaded to the fragment shader. Output row zero is
 * deliberately assigned to framebuffer row zero, so readPixels already has
 * the top-to-bottom order expected by the TypeScript raster pipeline.
 */
export function buildRasterWarpTransform(
  quadrilateral: RasterQuadrilateral,
  targetSize: RasterWebGlTargetSize | number = RASTER_GRID_MODULES,
  sourceBounds: Pick<BootstrapQrRasterBounds, "min" | "max"> = {
    min: RASTER_QR_QUIET_ZONE_MODULES,
    max: RASTER_GRID_MODULES - RASTER_QR_QUIET_ZONE_MODULES,
  },
): RasterWarpTransform {
  const target = normalizeTargetSize(targetSize);
  const minX = target.width * sourceBounds.min / RASTER_GRID_MODULES;
  const minY = target.height * sourceBounds.min / RASTER_GRID_MODULES;
  const maxX = target.width * sourceBounds.max / RASTER_GRID_MODULES;
  const maxY = target.height * sourceBounds.max / RASTER_GRID_MODULES;
  return createProjectiveTransform(
    [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: minX, y: maxY },
      { x: maxX, y: maxY },
    ],
    [
      quadrilateral.topLeft,
      quadrilateral.topRight,
      quadrilateral.bottomLeft,
      quadrilateral.bottomRight,
    ],
  );
}

export function detectRasterWebGlSupport(
  canvas?: HTMLCanvasElement | OffscreenCanvas,
): RasterWebGlSupport {
  try {
    const sampler = new RasterWebGlSampler({ canvas });
    const path = sampler.path;
    sampler.dispose();
    return { supported: true, path };
  } catch (error) {
    return {
      supported: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export class RasterWebGlSampler {
  private readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  private readonly gl: WebGL2RenderingContext;
  private resources: GlResources | undefined;
  private readbackPath: RasterWebGlReadbackPath | undefined;
  private contextLost = false;
  private restoreError: Error | undefined;
  private disposed = false;
  private readonly requestedReadbackPath: "auto" | RasterWebGlReadbackPath;

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.contextLost = true;
    this.resources = undefined;
  };

  private readonly handleContextRestored = (): void => {
    this.contextLost = false;
    this.restoreError = undefined;
    try {
      this.initialize();
    } catch (error) {
      this.restoreError = error instanceof Error ? error : new Error(String(error));
    }
  };

  constructor(options: RasterWebGlSamplerOptions = {}) {
    this.requestedReadbackPath = options.readbackPath ?? "auto";
    const attributes = {
      ...DEFAULT_ATTRIBUTES,
      ...options.contextAttributes,
    };
    const context = createWebGl2Context(options.canvas, attributes);
    this.canvas = context.canvas;
    this.gl = context.gl;
    const target = this.canvas as unknown as EventTarget;
    target.addEventListener("webglcontextlost", this.handleContextLost);
    target.addEventListener("webglcontextrestored", this.handleContextRestored);
    try {
      this.initialize();
    } catch (error) {
      target.removeEventListener("webglcontextlost", this.handleContextLost);
      target.removeEventListener("webglcontextrestored", this.handleContextRestored);
      throw error;
    }
  }

  get path(): RasterWebGlReadbackPath {
    if (this.readbackPath === undefined) throw new Error("WebGL raster sampler is not initialized.");
    return this.readbackPath;
  }

  get lost(): boolean {
    return this.contextLost || this.gl.isContextLost();
  }

  sample(
    source: TexImageSource,
    quadrilateral: RasterQuadrilateral,
    targetSize: RasterWebGlTargetSize | number = RASTER_GRID_MODULES,
    sourceBounds?: Pick<BootstrapQrRasterBounds, "min" | "max">,
  ): RasterWebGlResult {
    this.assertReady();
    const gl = this.gl;
    const resources = this.resources!;
    const path = this.readbackPath!;
    const sourceSize = texImageSourceSize(source);
    const target = normalizeTargetSize(targetSize);
    const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (
      sourceSize.width > maxTextureSize || sourceSize.height > maxTextureSize ||
      target.width > maxTextureSize || target.height > maxTextureSize
    ) throw new RangeError(`Raster WebGL texture exceeds MAX_TEXTURE_SIZE (${maxTextureSize}).`);

    const transform = buildRasterWarpTransform(quadrilateral, target, sourceBounds);
    const matrix = transform.matrix;
    this.ensureOutput(target.width, target.height);
    const startedUpload = now();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, resources.sourceTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    const uploadMs = now() - startedUpload;
    throwOnGlError(gl, "upload");

    const startedWarp = now();
    gl.bindFramebuffer(gl.FRAMEBUFFER, resources.framebuffer);
    gl.viewport(0, 0, target.width, target.height);
    gl.useProgram(resources.program);
    gl.bindVertexArray(resources.vao);
    gl.uniform1i(requiredUniform(gl, resources.program, "u_source"), 0);
    gl.uniform2f(requiredUniform(gl, resources.program, "u_source_size"), sourceSize.width, sourceSize.height);
    gl.uniformMatrix3fv(
      requiredUniform(gl, resources.program, "u_target_to_source"),
      false,
      new Float32Array([
        matrix[0], matrix[3], matrix[6],
        matrix[1], matrix[4], matrix[7],
        matrix[2], matrix[5], matrix[8],
      ]),
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const warpMs = now() - startedWarp;
    throwOnGlError(gl, "warp");

    const startedReadback = now();
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    let gray: Uint8Array;
    if (path === "r8") {
      gray = new Uint8Array(target.width * target.height);
      gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      gl.readPixels(0, 0, target.width, target.height, gl.RED, gl.UNSIGNED_BYTE, gray);
    } else {
      const rgba = new Uint8Array(target.width * target.height * 4);
      gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
      gl.readPixels(0, 0, target.width, target.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      gray = new Uint8Array(target.width * target.height);
      for (let index = 0; index < gray.length; index++) gray[index] = rgba[index * 4]!;
    }
    const readbackMs = now() - startedReadback;
    throwOnGlError(gl, "readback");
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    return {
      gray,
      width: target.width,
      height: target.height,
      diagnostics: {
        path,
        uploadMs,
        warpMs,
        readbackMs,
        sourceWidth: sourceSize.width,
        sourceHeight: sourceSize.height,
        targetWidth: target.width,
        targetHeight: target.height,
      },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const target = this.canvas as unknown as EventTarget;
    target.removeEventListener("webglcontextlost", this.handleContextLost);
    target.removeEventListener("webglcontextrestored", this.handleContextRestored);
    this.deleteResources();
  }

  private assertReady(): void {
    if (this.disposed) throw new Error("WebGL raster sampler has been disposed.");
    if (this.restoreError !== undefined) throw this.restoreError;
    if (this.lost || this.resources === undefined) throw new Error("WebGL raster context is lost.");
  }

  private initialize(): void {
    const gl = this.gl;
    const program = createProgram(gl, RASTER_WEBGL_VERTEX_SHADER, RASTER_WEBGL_FRAGMENT_SHADER);
    const vao = gl.createVertexArray();
    const sourceTexture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    if (vao === null || sourceTexture === null || framebuffer === null) {
      gl.deleteProgram(program);
      if (vao !== null) gl.deleteVertexArray(vao);
      if (sourceTexture !== null) gl.deleteTexture(sourceTexture);
      if (framebuffer !== null) gl.deleteFramebuffer(framebuffer);
      throw new Error("Unable to allocate WebGL raster resources.");
    }
    this.resources = { program, vao, sourceTexture, framebuffer, outputWidth: 0, outputHeight: 0 };
    gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    const candidates: readonly RasterWebGlReadbackPath[] = this.requestedReadbackPath === "auto"
      ? ["r8", "rgba8"]
      : [this.requestedReadbackPath];
    this.readbackPath = candidates.find((path) => probeReadbackPath(gl, path));
    if (this.readbackPath === undefined) {
      this.deleteResources();
      throw new Error(`WebGL2 has no usable ${candidates.join(" or ").toUpperCase()} readback framebuffer.`);
    }
  }

  private ensureOutput(width: number, height: number): void {
    const gl = this.gl;
    const resources = this.resources!;
    if (
      resources.outputTexture !== undefined &&
      resources.outputWidth === width && resources.outputHeight === height
    ) return;
    if (resources.outputTexture !== undefined) gl.deleteTexture(resources.outputTexture);
    const texture = gl.createTexture();
    if (texture === null) throw new Error("Unable to allocate WebGL raster output texture.");
    resources.outputTexture = texture;
    resources.outputWidth = width;
    resources.outputHeight = height;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (this.readbackPath === "r8") {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, null);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, resources.framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`WebGL ${this.readbackPath} raster framebuffer is incomplete.`);
    }
  }

  private deleteResources(): void {
    const resources = this.resources;
    this.resources = undefined;
    if (resources === undefined || this.gl.isContextLost()) return;
    if (resources.outputTexture !== undefined) this.gl.deleteTexture(resources.outputTexture);
    this.gl.deleteFramebuffer(resources.framebuffer);
    this.gl.deleteTexture(resources.sourceTexture);
    this.gl.deleteVertexArray(resources.vao);
    this.gl.deleteProgram(resources.program);
  }
}

function createWebGl2Context(
  suppliedCanvas: HTMLCanvasElement | OffscreenCanvas | undefined,
  attributes: WebGLContextAttributes,
): { readonly canvas: HTMLCanvasElement | OffscreenCanvas; readonly gl: WebGL2RenderingContext } {
  if (suppliedCanvas !== undefined) {
    const gl = suppliedCanvas.getContext("webgl2", attributes);
    if (!isWebGl2Context(gl)) throw new Error("WebGL2 is unavailable on the supplied canvas.");
    return { canvas: suppliedCanvas, gl };
  }
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(1, 1);
    const gl = canvas.getContext("webgl2", attributes);
    if (isWebGl2Context(gl)) return { canvas, gl };
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", attributes);
    if (isWebGl2Context(gl)) return { canvas, gl };
  }
  if (typeof OffscreenCanvas === "undefined" && typeof document === "undefined") {
    throw new Error("No canvas implementation is available for WebGL2 detection.");
  }
  throw new Error("WebGL2 is unavailable.");
}

function isWebGl2Context(context: unknown): context is WebGL2RenderingContext {
  const candidate = context as Partial<WebGL2RenderingContext> | null;
  return candidate !== null &&
    typeof candidate.createVertexArray === "function" &&
    typeof candidate.readBuffer === "function" &&
    typeof candidate.R8 === "number";
}

function normalizeTargetSize(size: RasterWebGlTargetSize | number): RasterWebGlTargetSize {
  const width = typeof size === "number" ? size : size.width;
  const height = typeof size === "number" ? size : size.height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError("Raster WebGL target size must contain positive integer dimensions.");
  }
  return { width, height };
}

function texImageSourceSize(source: TexImageSource): RasterWebGlTargetSize {
  const candidate = source as unknown as Record<string, unknown>;
  const pairs: readonly (readonly [string, string])[] = [
    ["videoWidth", "videoHeight"],
    ["displayWidth", "displayHeight"],
    ["naturalWidth", "naturalHeight"],
    ["width", "height"],
  ];
  for (const [widthKey, heightKey] of pairs) {
    const width = candidate[widthKey];
    const height = candidate[heightKey];
    if (typeof width === "number" && typeof height === "number" && width > 0 && height > 0) {
      return { width, height };
    }
  }
  throw new RangeError("TexImageSource has no decoded pixel dimensions.");
}

function createProjectiveTransform(
  source: readonly { readonly x: number; readonly y: number }[],
  target: readonly { readonly x: number; readonly y: number }[],
): RasterWarpTransform {
  if (source.length !== 4 || target.length !== 4) throw new RangeError("Projective transform needs four points.");
  const rows: number[][] = [];
  for (let index = 0; index < 4; index++) {
    const from = source[index]!;
    const to = target[index]!;
    if (![from.x, from.y, to.x, to.y].every(Number.isFinite)) {
      throw new RangeError("Raster quadrilateral coordinates must be finite.");
    }
    rows.push([from.x, from.y, 1, 0, 0, 0, -to.x * from.x, -to.x * from.y, to.x]);
    rows.push([0, 0, 0, from.x, from.y, 1, -to.y * from.x, -to.y * from.y, to.y]);
  }
  for (let column = 0; column < 8; column++) {
    let pivot = column;
    for (let row = column + 1; row < 8; row++) {
      if (Math.abs(rows[row]![column]!) > Math.abs(rows[pivot]![column]!)) pivot = row;
    }
    if (Math.abs(rows[pivot]![column]!) < 1e-10) throw new Error("Raster quadrilateral is degenerate.");
    [rows[column], rows[pivot]] = [rows[pivot]!, rows[column]!];
    const divisor = rows[column]![column]!;
    for (let entry = column; entry <= 8; entry++) rows[column]![entry] = rows[column]![entry]! / divisor;
    for (let row = 0; row < 8; row++) {
      if (row === column) continue;
      const factor = rows[row]![column]!;
      for (let entry = column; entry <= 8; entry++) {
        rows[row]![entry] = rows[row]![entry]! - factor * rows[column]![entry]!;
      }
    }
  }
  const solved = rows.map((row) => row[8]!);
  const matrix: RasterWarpTransform["matrix"] = [
    solved[0]!, solved[1]!, solved[2]!,
    solved[3]!, solved[4]!, solved[5]!,
    solved[6]!, solved[7]!, 1,
  ];
  return {
    matrix,
    map(x, y) {
      const denominator = matrix[6] * x + matrix[7] * y + matrix[8];
      if (Math.abs(denominator) < 1e-9) throw new Error("Raster transform maps outside its domain.");
      return {
        x: (matrix[0] * x + matrix[1] * y + matrix[2]) / denominator,
        y: (matrix[3] * x + matrix[4] * y + matrix[5]) / denominator,
      };
    },
  };
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (shader === null) throw new Error("Unable to allocate WebGL raster shader.");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "unknown shader error";
    gl.deleteShader(shader);
    throw new Error(`WebGL raster shader failed to compile: ${log}`);
  }
  return shader;
}

function createProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  if (program === null) {
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    throw new Error("Unable to allocate WebGL raster program.");
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? "unknown link error";
    gl.deleteProgram(program);
    throw new Error(`WebGL raster program failed to link: ${log}`);
  }
  return program;
}

function requiredUniform(gl: WebGL2RenderingContext, program: WebGLProgram, name: string): WebGLUniformLocation {
  const location = gl.getUniformLocation(program, name);
  if (location === null) throw new Error(`WebGL raster uniform ${name} is unavailable.`);
  return location;
}

function probeReadbackPath(gl: WebGL2RenderingContext, path: RasterWebGlReadbackPath): boolean {
  while (gl.getError() !== gl.NO_ERROR) { /* drain errors from optional pixel-store state */ }
  const texture = gl.createTexture();
  const framebuffer = gl.createFramebuffer();
  if (texture === null || framebuffer === null) {
    if (texture !== null) gl.deleteTexture(texture);
    if (framebuffer !== null) gl.deleteFramebuffer(framebuffer);
    return false;
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  if (path === "r8") gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, null);
  else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  if (complete) {
    gl.clearColor(0.5, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const bytes = new Uint8Array(path === "r8" ? 1 : 4);
    gl.readPixels(0, 0, 1, 1, path === "r8" ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, bytes);
  }
  const valid = complete && gl.getError() === gl.NO_ERROR;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(framebuffer);
  gl.deleteTexture(texture);
  return valid;
}

function throwOnGlError(gl: WebGL2RenderingContext, operation: string): void {
  const error = gl.getError();
  if (error !== gl.NO_ERROR) throw new Error(`WebGL raster ${operation} failed (0x${error.toString(16)}).`);
}

function now(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}
