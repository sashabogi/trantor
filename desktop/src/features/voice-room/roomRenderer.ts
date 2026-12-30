import { BARS } from "./voiceSound";
import { COVER_VERTEX, MOST_PARTS, SCENE_FRAGMENT, SCENE_REACH } from "./sceneShader";
import { LIGHT_REACH, THREADS, THREAD_FRAGMENT, THREAD_INSTANCES, THREAD_VERTEX } from "./threadShader";

/** One project on the outer ring: its colour (0 to 1) and its minutes at work. */
export type Part = { color: [number, number, number]; minutes: number };
export type Picture = {
  /** Seconds of movement; it stands still while this does. */
  time: number;
  voice: Float32Array;
  /** How much of the sentence is on the inner ring, 0 to 1, and how clearly it still stands there. */
  written: number; keep: number;
  /** 0 at rest, 1 while speaking. */
  lit: number;
  parts: Part[];
};
export type RoomRenderer = {
  resize: (pixels: number) => void; setBars: (bars: Float32Array) => void;
  /** The empty glass at rest and while speaking. Without them the ball stands on black. */
  setGlass: (rest: TexImageSource, speaking: TexImageSource) => void; draw: (picture: Picture) => void; dispose: () => void;
};

const COLORS = ["#8FD06A", "#D79BF2", "#F0B03E", "#3CC8F5", "#FF9A66"];
/** The glow reads the light at 1/4 to 1/64 of its size. */
const GLOW_LEVELS = 7;
const linear = (hex: string) => [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255) ** 2.2);
/** The threads are lighter than the project colours, and lean to blue, as in the drawing. */
const THREAD_COLORS = COLORS.map(hex => linear(hex).map((value, i) => (value * .55 + .36) * [.9, .92, 1.25][i]));

type Program = { use: () => void; at: (name: string) => WebGLUniformLocation | null; free: () => void };
type Target = { texture: WebGLTexture; buffer: WebGLFramebuffer; size: number };

function program(gl: WebGL2RenderingContext, vertex: string, fragment: string): Program {
  const made = gl.createProgram(), places = new Map<string, WebGLUniformLocation | null>();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type);
    if (!shader) throw new Error("The graphics card gave no shader.");
    gl.shaderSource(shader, source); gl.compileShader(shader); gl.attachShader(made, shader); gl.deleteShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(shader) ?? "A shader did not compile.");
  }
  gl.linkProgram(made);
  if (!gl.getProgramParameter(made, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(made) ?? "A shader did not link.");
  return {
    use: () => gl.useProgram(made), free: () => gl.deleteProgram(made),
    at: name => { if (!places.has(name)) places.set(name, gl.getUniformLocation(made, name)); return places.get(name) ?? null; },
  };
}

function target(gl: WebGL2RenderingContext, size: number): Target {
  const texture = gl.createTexture(), buffer = gl.createFramebuffer();
  gl.bindTexture(gl.TEXTURE_2D, texture); gl.texStorage2D(gl.TEXTURE_2D, GLOW_LEVELS, gl.RGBA16F, size, size);
  for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, key, value);
  gl.bindFramebuffer(gl.FRAMEBUFFER, buffer); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  return { texture, buffer, size };
}

function bind(gl: WebGL2RenderingContext, on: Program, textures: [string, WebGLTexture][]) {
  textures.forEach(([name, texture], unit) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, texture); gl.uniform1i(on.at(name), unit); });
}

/** Draws light in two steps: the threads into a picture of their own, then glass and rings into the canvas. Null when this machine cannot. */
export function createRoomRenderer(canvas: HTMLCanvasElement): RoomRenderer | null {
  const gl = canvas.getContext("webgl2", { alpha: true, antialias: false, depth: false, powerPreference: "high-performance" });
  if (!gl || !gl.getExtension("EXT_color_buffer_float") && !gl.getExtension("EXT_color_buffer_half_float")) return null;
  const threads = program(gl, THREAD_VERTEX, THREAD_FRAGMENT), scene = program(gl, COVER_VERTEX, SCENE_FRAGMENT);
  const bars = gl.createTexture(), vertices = gl.createVertexArray(), glass = [gl.createTexture(), gl.createTexture()];
  let light: Target | null = null;
  gl.bindVertexArray(vertices);
  const setBars = (values: Float32Array) => {
    gl.bindTexture(gl.TEXTURE_2D, bars); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, BARS, 1, 0, gl.RED, gl.UNSIGNED_BYTE, Uint8Array.from(values, value => Math.round(value * 255)));
    for (const key of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, key, gl.NEAREST);
  };
  setBars(new Float32Array(BARS));
  const fillGlass = (texture: WebGLTexture, fill: () => void) => {
    gl.bindTexture(gl.TEXTURE_2D, texture); fill();
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, key, value);
  };
  for (const texture of glass) fillGlass(texture, () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255])));
  const setGlass = (...pictures: [TexImageSource, TexImageSource]) => {
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    pictures.forEach((picture, i) => fillGlass(glass[i], () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, picture)));
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  };
  const free = () => { if (light) { gl.deleteTexture(light.texture); gl.deleteFramebuffer(light.buffer); } };
  const into = (to: Target | null) => { const size = to?.size ?? canvas.width; gl.bindFramebuffer(gl.FRAMEBUFFER, to?.buffer ?? null); gl.viewport(0, 0, size, size); };
  const resize = (pixels: number) => {
    if (light && canvas.width === pixels) return;
    canvas.width = pixels; canvas.height = pixels; free();
    light = target(gl, Math.max(128, Math.round(pixels * LIGHT_REACH / SCENE_REACH)));
  };
  const drawThreads = (to: Target, { time, voice, lit }: Picture) => {
    into(to); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); threads.use(); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    const strength = .26 + .15 * lit + .30 * voice[0] * lit;
    gl.uniform1f(threads.at("T"), time); gl.uniform1f(threads.at("WIDE"), .0052 + .0020 * lit + .0018 * voice[0] * lit); gl.uniform1f(threads.at("PX"), LIGHT_REACH * 2 / to.size); gl.uniform1fv(threads.at("V"), voice);
    gl.uniform4fv(threads.at("C"), THREAD_COLORS.slice(0, THREADS).flatMap((color, i) => [...color, strength * (1 + lit * (i ? -.2 : 1.1))]));
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, THREAD_INSTANCES); gl.disable(gl.BLEND);
    gl.bindTexture(gl.TEXTURE_2D, to.texture); gl.generateMipmap(gl.TEXTURE_2D);
  };
  const drawScene = (from: Target, { voice, written, keep, lit, parts }: Picture) => {
    into(null); scene.use(); bind(gl, scene, [["LIGHT", from.texture], ["BARS", bars], ["CALM", glass[0]], ["LOUDER", glass[1]]]);
    gl.uniform2f(scene.at("R"), canvas.width, canvas.height);
    for (const [name, value] of [["WRITTEN", written], ["KEEP", keep], ["LIT", lit], ["LOUD", voice[0]]] as const) gl.uniform1f(scene.at(name), value);
    const shown = parts.slice(0, MOST_PARTS);
    gl.uniform1i(scene.at("PARTS"), shown.length);
    if (shown.length) gl.uniform4fv(scene.at("PART"), shown.flatMap(part => [...part.color, part.minutes]));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  return {
    resize, setBars, setGlass,
    draw(picture) {
      if (!light || gl.isContextLost()) return;
      drawThreads(light, picture);
      drawScene(light, picture);
    },
    dispose() { free(); threads.free(); scene.free(); for (const texture of [bars, ...glass]) gl.deleteTexture(texture); gl.deleteVertexArray(vertices); },
  };
}
