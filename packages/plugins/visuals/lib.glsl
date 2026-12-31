#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;

// WebGL 2 (GLSL ES 3.00) parity library for XP Scapes visual shaders.
// Concatenated as: `lib.glsl` + generated layer functions (`compilePictureGlsl`) + `post.glsl`.
//
// Uniform layout: `layout(std140) uniform U` matches `struct U` in `lib.wgsl` and `UNIFORM_FLOATS = 132`
// (33 vec4s = 528 bytes) in `apps/player/src/modules/visual/driver.ts` exact float-for-float:
//   res_time..col3: floats 0..47  (12 vec4s)
//   k[8]:           floats 48..79 (SLOTS_AT = 48)
//   img[12]:        floats 80..127 (IMAGES_AT = 80)
//   change:         floats 128..131 (CHANGE_AT = 128)
//
// Y-axis & UV convention (so WebGL 2 visuals are NEVER vertically flipped vs WebGPU):
// - Every layer function takes `vec2 p` with `p.y = +1.0` at the top edge and `p.y = -1.0` at the bottom edge,
//   and `p.x` spanning `[-aspect, +aspect]`.
// - In WebGL 2 `post.glsl`, `gl_FragCoord.xy` has origin `(0, 0)` at bottom-left (`y` increases upward),
//   whereas WebGPU `@builtin(position)` has origin `(0, 0)` at top-left (`y` increases downward).
//   Convert via `vec2 frag = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);` so `p = (frag - 0.5 * res) / res.y * 2.0; p.y = -p.y;`
//   (equivalently `p = (gl_FragCoord.xy - 0.5 * res) / res.y * 2.0;`), grain `hash21(frag + ...)`, and trail warp
//   match `post.wgsl` identically.
// - Upload image, video, 3D model, and text textures with `gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)` (WebGL 2 default)
//   so row 0 (top of the image) sits at `uv.y = 0.0`, matching `imageLayer` (`0.5 - p.y`) and `fieldLayer`
//   (`1.0 - (spot.y - ...) / height`) with zero vertical flip.
// - For `lastFrame` (rendered into an offscreen WebGL 2 FBO where bottom-left is `uv = (0, 0)`), flip the
//   top-left trail UV via `vec2(uv.x, 1.0 - uv.y)` when calling `textureLod(lastFrame, ..., 0.0)`.

layout(std140) uniform U {
  vec4 res_time; // xy: canvas pixels, z: scene time (the speed control applies), w: real seconds
  vec4 beat;     // x: phase in the beat 0..1, y: phase in the bar 0..1, z: 1 while the music plays, w: bars played
  vec4 hits;     // envelopes 0..1: kick, clap, hat, cymbala
  vec4 tones;    // x: bass envelope, y: lyre envelope, z: bass note 0..1, w: lyre note 0..1
  vec4 levels;   // loudness 0..1: all, low, mid, high
  vec4 trail;    // the last frame under the new one. x: how much stays, y: melt, z: zoom, w: turn
  vec4 look;     // x: intensity, y: colour, z: warp, w: kick flash
  vec4 fx;       // x: strobe, y: blackout (1 is dark), z: rise 0..1, w: drop envelope 0..1
  vec4 col0;     // palette, linear RGB: shadow, body, accent, highlight
  vec4 col1;
  vec4 col2;
  vec4 col3;
  vec4 k[8];     // the values of the show entries that the picture reads, by slot
  vec4 img[12];  // for each image of the picture: x is width / height, y is the number of frames
  vec4 change;   // x: 1 at a change of scene, then down to 0. y: the kind of change (1 melt, 2 zoom, 3 swirl)
} u;

// The images of the picture. A still image has one frame.
uniform highp sampler2DArray tex0;
uniform highp sampler2DArray tex1;
uniform highp sampler2DArray tex2;
uniform highp sampler2DArray tex3;
uniform highp sampler2DArray tex4;
uniform highp sampler2DArray tex5;
uniform highp sampler2DArray tex6;
uniform highp sampler2DArray tex7;
uniform highp sampler2DArray tex8;
uniform highp sampler2DArray tex9;
uniform highp sampler2DArray tex10;
uniform highp sampler2DArray tex11;
// The frame before this one, for trails and for the change from one scene to the next.
uniform highp sampler2D lastFrame;

const float TAU = 6.28318530718;

mat2 rot(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, s, -s, c);
}

float pmod(float x, float y) {
  return x - y * floor(x / y);
}

// WGSL truncated float remainder (`a % b`) parity helper, distinct from GLSL floored `mod(a, b)`.
float wgslMod(float a, float b) {
  return a - b * trunc(a / b);
}

// WGSL `smoothstep(low, high, x)` allows `low > high`, whereas GLSL ES 3.00 `smoothstep` is undefined for `edge0 >= edge1`.
float smoothstepSafe(float low, float high, float x) {
  if (low == high) {
    return (x >= low) ? 1.0 : 0.0;
  }
  float t = clamp((x - low) / (high - low), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

float remapVal(float x, float inLo, float inHi, float outLo, float outHi) {
  float span = inHi - inLo;
  if (span == 0.0) {
    return (x >= inLo) ? outHi : outLo;
  }
  float t = clamp((x - inLo) / span, 0.0, 1.0);
  return mix(outLo, outHi, t);
}

float easeIn(float t, float power) {
  float c = clamp(t, 0.0, 1.0);
  float e = max(power, 0.0);
  if (e == 0.0) {
    return 1.0;
  }
  if (c == 0.0) {
    return 0.0;
  }
  return pow(c, e);
}

float easeOut(float t, float power) {
  return 1.0 - easeIn(1.0 - t, power);
}

float quantVal(float x, float steps) {
  if (steps <= 0.0) {
    return x;
  }
  return floor(x * steps) / steps;
}

float sdCircle(vec2 p, float r) {
  return length(p) - r;
}

float sdBox(vec2 p, vec2 b) {
  vec2 d = abs(p) - b;
  return length(max(d, vec2(0.0))) + min(max(d.x, d.y), 0.0);
}

float sdRing(vec2 p, float r, float halfThick) {
  return abs(length(p) - r) - halfThick;
}

float sdSeg(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float bb = dot(ba, ba);
  if (bb == 0.0) {
    return length(pa);
  }
  float h = clamp(dot(pa, ba) / bb, 0.0, 1.0);
  return length(pa - ba * h);
}

float sminVal(float a, float b, float k) {
  if (k <= 0.0) {
    return min(a, b);
  }
  float h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}

float sdfStroke(float d, float width) {
  return 1.0 - smoothstep(0.0, max(width, 1.0e-4), abs(d));
}

float sdfFill(float d, float edge) {
  float e = max(edge, 1.0e-4);
  return 1.0 - smoothstep(-e, e, d);
}

float hash21(vec2 p) {
  vec2 q = fract(p * vec2(123.34, 456.21));
  q = q + vec2(dot(q, q + vec2(45.32)));
  return fract(q.x * q.y);
}

vec2 hash22(vec2 p) {
  float n = hash21(p);
  return vec2(n, hash21(p + vec2(n + 17.17)));
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  vec2 q = p;
  for (int i = 0; i < 5; i++) {
    v += amp * vnoise(q);
    q = rot(0.6) * q * 2.03 + vec2(11.3, 5.7);
    amp *= 0.5;
  }
  return v;
}

// The palette as one line: 0 is the shadow, 1 is the highlight.
vec3 pal(float t) {
  float x = clamp(t, 0.0, 1.0) * 3.0;
  vec3 a = mix(u.col0.rgb, u.col1.rgb, clamp(x, 0.0, 1.0));
  vec3 b = mix(a, u.col2.rgb, clamp(x - 1.0, 0.0, 1.0));
  return mix(b, u.col3.rgb, clamp(x - 2.0, 0.0, 1.0));
}

// Bright moving lines, like light through water.
float caustic(vec2 p, float t) {
  vec2 q = p;
  float v = 0.0;
  for (int n = 0; n < 3; n++) {
    q = rot(1.1) * q * 1.4 + vec2(t * 0.2, -t * 0.15);
    vec2 w = q + 0.6 * vec2(sin(q.y * 1.7 + t), cos(q.x * 1.9 - t));
    v += abs(sin(w.x) * cos(w.y));
  }
  return pow(clamp(1.0 - v / 3.0, 0.0, 1.0), 5.0);
}

float steamField(vec2 p, float t) {
  float a = fbm(p * 1.6 + vec2(t * 0.04, -t * 0.12));
  float b = fbm(p * 3.1 + vec2(-t * 0.06, -t * 0.2) + vec2(a * 1.5));
  return smoothstep(0.5, 1.0, a * 0.6 + b * 0.65);
}

// ---------------------------------------------------------------- Mosaic
// The floor of the pool, seen from above through the water. `q` is the centre of one tile.
float mosaicDesign(vec2 q, float t, float spin) {
  float r = length(q);
  float a = atan(q.y, q.x);
  float kick = u.hits.x;
  if (r < 0.34) {
    // The rosette: two rings of eight petals that turn against each other.
    if (r < 0.06 + 0.03 * kick) { return 1.0; }
    float outer = 0.19 + 0.13 * (cos(a * 8.0 + spin) * 0.5 + 0.5);
    float inner = 0.09 + 0.08 * (cos(a * 8.0 - spin * 1.5 + 3.14159) * 0.5 + 0.5);
    if (r < inner) { return 0.72; }
    if (r < outer) { return 0.42; }
    return 0.1;
  }
  if (r < 0.38) { return 0.7; }
  if (r < 0.52) {
    // The wave band.
    float crest = 0.45 + 0.04 * sin(a * 12.0 - t * 0.6);
    return (r < crest) ? 0.5 : 0.08;
  }
  if (r < 0.56) { return 0.7; }
  if (r < 0.74) {
    // A ring of points, like the rays of a sun.
    float k = fract(a / TAU * 24.0 + t * 0.015);
    float tooth = abs(k - 0.5) * 2.0;
    return ((r - 0.56) / 0.18 < tooth) ? 0.9 : 0.3;
  }
  if (r < 0.78) { return 0.7; }
  // The field: rows of scales, each row moved half a scale.
  vec2 s = q * 6.0;
  float row = floor(s.y);
  vec2 c = vec2(fract(s.x + 0.5 * pmod(row, 2.0)) - 0.5, fract(s.y));
  float d = length(c);
  if (abs(d - 0.5) < 0.07) { return 0.68; }
  return (d < 0.5) ? 0.14 : 0.3;
}

// `count` is the number of tiles from the centre to the top. `spin` turns the petals of the rosette.
vec3 mosaic(vec2 p, float count, float spin) {
  float t = u.res_time.z;
  float warp = u.look.z;
  vec2 q = p * (1.0 - 0.05 * u.tones.x * warp);
  q += warp * 0.018 * vec2(sin(q.y * 6.0 + t), cos(q.x * 6.0 - t));

  // Uneven square tiles: the nearest of nine moved grid points.
  vec2 g = q * count;
  vec2 id = floor(g);
  vec2 f = fract(g);
  float d1 = 9.0;
  float d2 = 9.0;
  vec2 best = vec2(0.0);
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 o = vec2(float(i), float(j));
      vec2 c = o + vec2(0.5) + (hash22(id + o) - vec2(0.5)) * 0.5;
      vec2 e = abs(c - f);
      float d = max(e.x, e.y) * 0.75 + length(e) * 0.25;
      if (d < d1) {
        d2 = d1;
        d1 = d;
        best = id + o;
      } else if (d < d2) {
        d2 = d;
      }
    }
  }
  vec2 centre = (best + vec2(0.5)) / count;
  float r = length(centre);

  vec3 col = pal(mosaicDesign(centre, t, spin));
  col *= 0.75 + 0.5 * hash21(best);
  col *= 0.7 + 0.3 * smoothstepSafe(0.55, 0.0, d1);
  // The grout between the tiles.
  col *= mix(0.1, 1.0, smoothstep(0.03, 0.14, d2 - d1));

  // Wet light that moves over the floor.
  float shine = pow(vnoise(centre * 4.0 + vec2(t * 0.15, -t * 0.1)), 4.0);
  col += u.col3.rgb * shine * 0.18;
  // Single tiles flash on the hat and the cymbala.
  float spark = step(0.94, hash21(best + vec2(floor(u.res_time.w * 9.0))));
  col += u.col3.rgb * spark * (u.hits.z * 0.6 + u.hits.w);
  // Some tiles get brighter on each bass note. The set changes on each 16th note.
  col *= 1.0 + 0.7 * u.tones.x * step(0.6, hash21(best + vec2(floor(u.beat.y * 16.0))));
  // A ring of light leaves the centre on each kick.
  float ringAt = (1.0 - u.hits.x) * 1.7;
  col += u.col2.rgb * exp(-abs(r - ringAt) * 9.0) * u.hits.x * 0.9;
  // The clap lights the wave band.
  col += u.col3.rgb * u.hits.y * 0.5 * smoothstepSafe(0.08, 0.0, abs(r - 0.45));

  col += pal(0.8) * caustic(p * 2.6, t * 0.9) * (0.06 + 0.3 * u.levels.y);
  return col;
}

// ---------------------------------------------------------------- Caldarium
// The hot room: three rows of arches, one behind the other, over a pool.

const float WATER_Y = -0.42;

vec3 hall(vec2 p, float heat) {
  float t = u.res_time.z;
  float flicker = 0.85 + 0.15 * vnoise(vec2(t * 3.0, 1.7)) + 0.4 * u.tones.x;
  float haze = 0.0;
  float scale = 1.0;
  for (int k = 0; k < 3; k++) {
    float fk = float(k);
    float sway = sin(t * 0.05 + fk * 1.9) * 0.12 * (fk + 1.0);
    vec2 l = vec2((p.x + sway) / scale + fk * 0.31, (p.y - WATER_Y) / scale);
    float period = 0.9;
    float open = 0.365;
    float spring = 0.62;
    float lx = pmod(l.x + period * 0.5, period) - period * 0.5;
    // The distance into the wall from the edge of the opening. It is negative in the opening.
    float edge = abs(lx) - open;
    if (l.y > spring) {
      edge = length(vec2(lx, l.y - spring)) - open;
    }
    if (edge > 0.0) {
      // Stone. Each row further back is lighter, because there is more steam in front of it.
      float shade = 0.05 + 0.05 * fbm(l * 6.0 + vec2(fk * 9.0));
      if (l.y < spring) {
        // The grooves of the column.
        shade *= 0.7 + 0.3 * cos(edge / (period * 0.5 - open) * 3.14159 * 5.0);
      }
      vec3 col = pal(shade + fk * 0.06);
      // Warm light on the edge of each arch.
      col += u.col2.rgb * exp(-edge * 42.0) * 0.4 * flicker;
      // The capital of the column.
      col += u.col2.rgb * 0.2 * smoothstepSafe(0.03, 0.0, abs(l.y - spring)) * step(l.y, spring + 0.03);
      // The key band over the arches. The clap lights it.
      float fy = (l.y - 1.08) / 0.12;
      if (fy > 0.0 && fy < 1.0) {
        float fx = fract(l.x * 9.0);
        float key = max(step(fy, 0.16) + step(0.84, fy), step(0.5, fx) * step(0.34, fy) * step(fy, 0.66));
        col += u.col2.rgb * min(key, 1.0) * (0.22 + 0.8 * u.hits.y);
      }
      col = mix(col, pal(0.5) * 0.3, clamp(haze, 0.0, 0.8));
      return col;
    }
    // Through the opening: more steam, then the next row.
    haze += (0.12 + 0.3 * fbm(p * 2.2 + vec2(t * 0.04 * (fk + 1.0), -t * 0.09) + vec2(fk * 7.3))) * 0.9;
    scale *= 0.58;
  }
  // Behind the last row: firelight.
  float fire = exp(-abs(p.y - WATER_Y - 0.05) * 3.2);
  vec3 back = mix(u.col1.rgb, u.col2.rgb, 0.55 + 0.4 * u.levels.y) * fire * flicker * (1.6 + 2.0 * u.hits.x) * heat;
  float shaft = pow(max(0.0, sin(p.x * 2.5 + t * 0.6 + p.y * 1.5)), 10.0);
  back += u.col2.rgb * shaft * (0.15 + 0.6 * u.levels.x + 0.5 * u.hits.y);
  back += u.col3.rgb * exp(-length(p - vec2(0.0, WATER_Y + 0.12)) * 5.0) * (0.5 + u.hits.x);
  return mix(back, pal(0.5) * 0.3, clamp(haze * 0.45, 0.0, 0.6));
}

// `heat` is the strength of the fire behind the last row of arches.
vec3 caldarium(vec2 p, float heat) {
  float t = u.res_time.z;
  if (p.y >= WATER_Y) {
    return hall(p, heat);
  }
  // The pool: the room upside down, moved by small waves and by a ring from each kick.
  float depth = WATER_Y - p.y;
  float ringAt = (1.0 - u.hits.x) * 1.4;
  float fromCentre = length(vec2(p.x, depth * 3.0));
  float ring = sin((fromCentre - ringAt) * 40.0) * exp(-abs(fromCentre - ringAt) * 6.0) * u.hits.x;
  float wave = sin(depth * 70.0 - t * 2.0 + p.x * 4.0) * 0.006 + ring * 0.03 * (0.4 + u.look.z);
  vec2 mirror = vec2(p.x + wave * (1.0 + depth * 4.0), WATER_Y + depth * 1.25 + wave);
  vec3 col = hall(mirror, heat) * (0.6 - depth * 0.45);
  col = mix(col, pal(0.3) * 0.35, 0.3);
  col += pal(0.8) * caustic(vec2(p.x * 3.0, depth * 9.0), t) * (0.05 + 0.3 * u.levels.y);
  col += u.col3.rgb * abs(ring) * 0.3;
  return col;
}

// ---------------------------------------------------------------- Garden
// A dark formal garden: gold vines that fold into each other, fireflies, a moon.

// `fold` and `turn` change the shape of the vines. Small changes give a new garden.
vec3 garden(vec2 p, float fold, float turn) {
  float t = u.res_time.z;
  float warp = u.look.z;
  vec2 q = p * (1.1 - 0.1 * u.hits.x * (0.3 + warp)) + vec2(0.0, 0.12);
  q.x = abs(q.x);
  vec2 c = vec2(fold + 0.04 * sin(t * 0.13) + 0.06 * warp * u.tones.x, 0.58 + 0.05 * cos(t * 0.09));
  float line = 9.0;
  float bloom = 0.0;
  for (int i = 0; i < 7; i++) {
    q = abs(q) / clamp(dot(q, q), 0.12, 4.0) - c;
    q = rot(turn + 0.05 * sin(t * 0.07) + 0.05 * u.tones.x * warp) * q;
    line = min(line, abs(q.y));
    bloom += exp(-14.0 * length(q));
  }
  float vine = smoothstepSafe(0.03, 0.0, line);
  float leaf = exp(-line * 5.0);

  vec3 col = pal(0.03 + 0.3 * leaf) * (0.25 + 0.75 * leaf);
  col += pal(0.7) * vine * (0.4 + 0.7 * u.hits.x);
  // The flowers open on each note of the lyre.
  col += mix(u.col2.rgb, u.col3.rgb, u.tones.w) * bloom * (0.05 + 1.2 * u.tones.y);

  // The moon behind the leaves.
  float moon = length(p - vec2(0.0, 0.55));
  col += u.col3.rgb * (smoothstepSafe(0.17, 0.15, moon) * 0.3 + exp(-moon * 3.5) * 0.25) * (1.0 - vine);

  // Fireflies: one in each cell of a slow grid.
  vec2 grid = p * 5.0 + vec2(t * 0.05, t * 0.03);
  vec2 cell = floor(grid);
  vec2 home = hash22(cell);
  vec2 at = vec2(0.5) + 0.3 * vec2(sin(t * 0.7 + home.x * TAU), cos(t * 0.5 + home.y * TAU));
  float fly = exp(-length(fract(grid) - at) * 22.0);
  float blink = 0.5 + 0.5 * sin(t * 1.5 + home.x * 40.0);
  col += u.col3.rgb * fly * blink * (0.5 + 1.5 * u.hits.w + u.hits.z * 0.5);
  return col;
}

// ---------------------------------------------------------------- Oculus
// The dome from below: rings of sunk panels, and the open eye in the centre.

// `count` is the number of panels around the dome. `size` is the radius of the eye.
vec3 oculus(vec2 p, float count, float size) {
  float t = u.res_time.z;
  float r = length(p);
  float a = atan(p.y, p.x) + t * 0.03;
  float eye = size + 0.02 * u.hits.x;
  float steam = fbm(vec2(a * 2.0 + t * 0.05, r * 3.0 - t * 0.2));

  vec3 col = vec3(0.0);
  if (r < eye) {
    // The sky through the eye.
    col = u.col3.rgb * (0.9 + 0.6 * u.hits.x) * (0.7 + 0.3 * steam);
  } else {
    float lr = log(r / (eye * 1.18)) / log(1.42);
    if (lr < 0.0) {
      // The ring of bronze around the eye.
      col = pal(0.7) * (0.5 + 0.5 * u.hits.x);
    } else {
      float ringIndex = floor(lr);
      float cellA = a / TAU * count;
      vec2 cu = abs(vec2(fract(cellA), fract(lr)) - vec2(0.5)) * 2.0;
      float m = max(cu.x, cu.y);
      // Each panel has four steps down to its centre.
      float inward = (1.0 - m) * 4.0;
      float level = floor(inward) / 4.0;
      float lip = smoothstepSafe(0.18, 0.0, fract(inward)) * step(m, 0.92);
      float rib = smoothstep(0.86, 0.93, m);
      float shade = mix(0.3, 0.06, level) + rib * 0.12;
      // The panels nearest the eye get the most light.
      shade *= 1.3 - 0.18 * ringIndex;
      col = pal(shade) * (0.6 + 0.4 * u.levels.x);
      col += u.col2.rgb * lip * (0.28 - 0.04 * ringIndex);
      // The bass lights one ring. A higher note lights a ring further out.
      float lit = 1.0 - min(abs(ringIndex - floor(u.tones.z * 4.99)), 1.0);
      col += u.col2.rgb * lit * u.tones.x * (0.25 + 0.5 * level);
      // While the music plays, a ring of light runs from the eye to the edge on each beat.
      float chase = 1.0 - min(abs(ringIndex - floor(u.beat.x * 5.0)), 1.0);
      col += u.col2.rgb * chase * u.beat.z * (0.08 + 0.2 * level);
      // Single panels flash on the hat and the cymbala.
      vec2 panel = vec2(floor(cellA), ringIndex);
      float spark = step(0.965, hash21(panel + vec2(floor(u.res_time.w * 8.0))));
      col += u.col2.rgb * spark * (u.hits.z * 0.15 + u.hits.w * 0.6) * level;
      col *= smoothstepSafe(6.5, 4.5, lr);
    }
    // Beams of light through the steam.
    float beam = pow(vnoise(vec2(a * 7.0, t * 0.25)), 2.0) * exp(-(r - eye) * 2.4);
    col += u.col3.rgb * beam * (0.3 + 1.5 * u.hits.x + 0.25 * steam);
    col += u.col3.rgb * exp(-(r - eye) * 9.0) * 0.5;
  }
  return col;
}

// ---------------------------------------------------------------- Columns and mist
// A layer is a colour with a cover: rgb is already multiplied by a. A layer with a = 0 only adds light.

// One marble column with its centre at x = `cx`. `p.x` is the distance from the centre of the screen,
// so one call draws the column on the left and its twin on the right. rgb is the colour, a is the cover.
vec4 column(vec2 p, float cx, float width, float glow) {
  float y = p.y;
  // The shaft gets a little thinner to the top.
  float w = width * (1.0 - 0.05 * (y + 1.0) * 0.5);
  float shaft = 1.0;
  if (y > 0.9) {
    // The square slab on top.
    w = width * 1.5;
    shaft = 0.0;
  } else if (y > 0.8) {
    // The capital opens out to the slab.
    w = width * (1.0 + 0.45 * smoothstep(0.8, 0.9, y));
    shaft = 0.0;
  } else if (y < -0.9) {
    // The square block at the foot.
    w = width * 1.45;
    shaft = 0.0;
  } else if (y < -0.8) {
    // The round ring of the base.
    w = width * (1.1 + 0.22 * sin((y + 0.9) / 0.1 * 3.14159));
    shaft = 0.0;
  }
  float lx = (p.x - cx) / w;
  float cover = smoothstepSafe(1.0, 0.96, abs(lx));
  if (cover <= 0.0) {
    return vec4(0.0);
  }
  float turn = asin(clamp(lx, -1.0, 1.0));
  float front = cos(turn);
  // The side toward the centre of the screen gets the light of the scene.
  float lit = pow(max(0.5 - 0.5 * sin(turn), 0.0), 3.0);
  // The grooves that run up the shaft.
  float groove = mix(1.0, 0.5 + 0.5 * abs(cos(turn * 10.0)), shaft);
  float vein = fbm(vec2(p.x * 5.0 + cx * 9.0, y * 1.6));
  // Darker at the two edges, so the column looks round.
  vec3 col = pal(0.06 + 0.24 * front * groove) * (0.55 + 0.7 * vein) * (0.3 + 0.7 * front);
  col += u.col2.rgb * lit * groove * glow * (0.12 + 0.6 * u.hits.x * u.look.w + 0.35 * u.tones.x + 0.5 * u.fx.w);
  // A gold ring under the capital and one over the base.
  float ring = smoothstepSafe(0.02, 0.0, abs(y - 0.78)) + smoothstepSafe(0.02, 0.0, abs(y + 0.78));
  col += u.col2.rgb * ring * (0.25 + 0.5 * front);
  return vec4(col, cover);
}

// Mist that lies low over the floor and moves to one side.
float mistField(vec2 p, float t) {
  float low = smoothstepSafe(0.25, -1.0, p.y);
  float a = fbm(vec2(p.x * 1.3 + t * 0.12, p.y * 2.6 - t * 0.03));
  float b = fbm(vec2(p.x * 2.7 - t * 0.2, p.y * 4.0 + a * 2.0));
  return clamp(low * (0.25 + 2.6 * a * b), 0.0, 1.0);
}

// Puts the layer `top` over the layer `under`.
vec4 over(vec4 under, vec4 top) {
  return vec4(top.rgb + under.rgb * (1.0 - top.a), top.a + under.a * (1.0 - top.a));
}

// Two pairs of columns at the sides of the screen.
vec4 columnsLayer(vec2 p, float amount, float width, float glow) {
  if (amount <= 0.01) {
    return vec4(0.0);
  }
  float side = u.res_time.x / u.res_time.y;
  // The columns are nearer than the scene, so each kick moves them a little more.
  vec2 near = vec2(abs(p.x), p.y) * (1.0 - 0.03 * u.hits.x);
  float shown = smoothstep(0.0, 0.2, amount);
  vec4 inner = column(near, side - 0.66, width, glow);
  vec4 outer = column(near * 0.92, side * 0.92 - 0.14, width * 1.7, glow);
  vec4 back = vec4(inner.rgb * (0.4 + 1.2 * amount), 1.0) * inner.a * shown;
  vec4 front = vec4(outer.rgb * (0.3 + 1.0 * amount), 1.0) * outer.a * shown;
  return over(back, front);
}

// Mist over the floor. Each kick and each bass note lights it.
vec4 mistLayer(vec2 p, float amount) {
  float mist = clamp(mistField(p, u.res_time.z) * amount * (0.9 + 0.8 * u.levels.y + 0.6 * u.fx.z), 0.0, 0.92);
  vec3 light = mix(pal(0.6), u.col3.rgb, 0.4) * (0.3 + 0.35 * u.hits.x + 0.25 * u.tones.x);
  return vec4(light * mist, mist);
}

// Steam in the air. It gets thicker with the loudness.
vec4 steamLayer(vec2 p, float amount) {
  float steam = steamField(p, u.res_time.z) * amount * (0.5 + 0.9 * u.levels.x);
  float cover = clamp(steam * 0.6, 0.0, 1.0);
  return vec4(pal(0.6) * 0.28 * cover + pal(0.9) * steam * 0.05, cover);
}

// ---------------------------------------------------------------- Changes of position
// Each one takes a position and gives the position that the layer below it is read at.

vec2 kaleid(vec2 p, float n) {
  float part = TAU / max(n, 1.0);
  float a = abs(pmod(atan(p.y, p.x), part) - part * 0.5);
  return length(p) * vec2(cos(a), sin(a));
}

// Turns the picture, more near the centre.
vec2 swirl(vec2 p, float amount) {
  return rot(amount * exp(-length(p))) * p;
}

// Bends the picture like heat in the air.
vec2 warpBy(vec2 p, float amount) {
  float t = u.res_time.z * 0.1;
  vec2 push = vec2(fbm(p * 2.0 + vec2(t, 3.1)), fbm(p * 2.0 + vec2(7.7, -t))) - vec2(0.5);
  return p + amount * 0.6 * push;
}

vec2 tileBy(vec2 p, float n) {
  return (fract(p * n * 0.5 + vec2(0.5)) - vec2(0.5)) * 2.0;
}

vec2 pixelBy(vec2 p, float n) {
  return (floor(p * n) + vec2(0.5)) / n;
}

// ---------------------------------------------------------------- Images

// One image file of the show. It is 1 high, with its centre at the position (0, 0).
// `info` is its line of `u.img`. `copies` > 0.5 fills the screen with copies. `tint` gives it the colours of the
// palette. `ink` > 0.5 is for a drawing in dark ink on light paper: the paper becomes clear, the ink is the shadow.
vec4 imageLayer(
  vec2 p, highp sampler2DArray image, vec4 info, float frame, float copies, float tint, float ink
) {
  vec2 uv = vec2(p.x / max(info.x, 0.001) + 0.5, 0.5 - p.y);
  float inside = 1.0;
  if (copies > 0.5) {
    uv = fract(uv);
  } else {
    inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
  }
  int index = int(pmod(floor(frame), max(info.y, 1.0)));
  // The colour in the texture is already multiplied by its cover.
  vec4 c = textureLod(image, vec3(uv, float(index)), 0.0) * inside;
  float light = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722)) / max(c.a, 0.001);
  if (ink > 0.5) {
    float cover = clamp((0.85 - light) * 1.6, 0.0, 1.0) * c.a;
    return vec4(pal(0.0) * cover, cover);
  }
  return vec4(mix(c.rgb, pal(light) * c.a, clamp(tint, 0.0, 1.0)), c.a);
}

// Turns each colour around the colour wheel. 1 is one full turn.
vec3 hueTurn(vec3 c, float amount) {
  float a = amount * TAU;
  vec3 axis = vec3(0.57735);
  return c * cos(a) + cross(axis, c) * sin(a) + axis * dot(axis, c) * (1.0 - cos(a));
}

// ---------------------------------------------------------------- 3D worlds
// Each world is drawn for one ray from the camera through the pixel. x is right, y is up, z is forward.

// The direction of the ray for the pixel `p`. `look` is turn (to the right), tilt (up) and roll, in radians.
vec3 rayDirection(vec2 p, vec3 look) {
  vec2 q = rot(look.z) * p;
  vec3 d = normalize(vec3(q.x, q.y, 1.5));
  float ct = cos(look.y);
  float st = sin(look.y);
  d = vec3(d.x, d.y * ct + d.z * st, d.z * ct - d.y * st);
  float cy = cos(look.x);
  float sy = sin(look.x);
  return vec3(d.x * cy + d.z * sy, d.y, d.z * cy - d.x * sy);
}

vec3 sunDirection(float dusk) {
  return normalize(vec3(0.35, mix(0.6, 0.07, dusk), 0.8));
}

// The colour of the air: blue by day, pink and violet at dusk. No sun and no clouds, so it is fast.
vec3 airColor(float height, float dusk) {
  float up = clamp(height, 0.0, 1.0);
  vec3 day = mix(vec3(0.56, 0.80, 0.98), vec3(0.08, 0.30, 0.82), pow(up, 0.55));
  vec3 late = mix(vec3(1.0, 0.48, 0.38), vec3(0.17, 0.09, 0.44), pow(up, 0.45));
  return mix(day, late, clamp(dusk, 0.0, 1.0));
}

vec3 worldSky(vec3 rd, float dusk) {
  vec3 col = airColor(rd.y, dusk);
  float toSun = max(dot(rd, sunDirection(dusk)), 0.0);
  col += mix(vec3(1.0, 0.95, 0.8), vec3(1.0, 0.55, 0.3), dusk) * (pow(toSun, 700.0) * 5.0 + pow(toSun, 10.0) * 0.3);
  if (rd.y > 0.02) {
    // Clouds on a flat sheet high over the land. They move with the wind.
    vec2 sheet = rd.xz / rd.y * 0.55 + vec2(u.res_time.z * 0.015, 0.0);
    float cloud = smoothstep(0.48, 0.85, fbm(sheet)) * smoothstep(0.02, 0.22, rd.y);
    col = mix(col, mix(vec3(1.0), vec3(1.0, 0.72, 0.62), dusk), cloud * 0.8);
  }
  return col;
}

// The height of the grass hills at a place on the ground.
float hill(vec2 q) {
  return 2.4 * vnoise(q * 0.045) + 0.7 * vnoise(q * 0.17 + vec2(7.3, 1.1));
}

// A field of grass hills. `at` is the place of the camera on the ground and `eye` its height over the grass.
// `herd` is an image of a horse at a gallop, one frame for each part of the stride: `count` horses run with
// the camera, each at its own distance, and a hill can hide them.
vec4 fieldLayer(
  vec2 p, vec2 at, float eye, vec3 look, float dusk,
  highp sampler2DArray herd, vec4 info, float count, float gallop
) {
  vec3 ro = vec3(at.x, hill(at) + eye, at.y);
  vec3 rd = rayDirection(p, look);
  vec3 sun = sunDirection(dusk);
  vec3 warm = mix(vec3(1.0), vec3(1.0, 0.74, 0.62), clamp(dusk, 0.0, 1.0));
  vec3 haze = airColor(0.03, dusk);

  float t = 0.3;
  bool found = false;
  for (int i = 0; i < 72; i++) {
    vec3 pos = ro + rd * t;
    float d = pos.y - hill(pos.xz);
    if (d < 0.004 * t) {
      found = true;
      break;
    }
    t += max(d * 0.55, 0.012 * t);
    if (t > 240.0) {
      break;
    }
  }

  vec3 col = worldSky(rd, dusk);
  float depth = 1000.0;
  if (found) {
    depth = t;
    vec3 pos = ro + rd * t;
    float e = 0.02 * t + 0.02;
    vec3 normal = normalize(vec3(
      hill(pos.xz - vec2(e, 0.0)) - hill(pos.xz + vec2(e, 0.0)),
      2.0 * e,
      hill(pos.xz - vec2(0.0, e)) - hill(pos.xz + vec2(0.0, e))
    ));
    // The wind goes over the grass in waves.
    float wind = vnoise(pos.xz * 0.3 + vec2(u.res_time.z * 0.9, u.res_time.z * 0.3));
    float patches = vnoise(pos.xz * 0.9) * 0.6 + vnoise(pos.xz * 6.0) * 0.4;
    float blades = vnoise(vec2(pos.x * 38.0 + wind * 3.0, pos.z * 9.0));
    vec3 grass = mix(vec3(0.04, 0.27, 0.05), vec3(0.30, 0.70, 0.14), patches);
    grass = mix(grass, vec3(0.62, 0.88, 0.30), 0.4 * wind * wind + 0.25 * blades * smoothstepSafe(40.0, 2.0, t));
    // Flowers near the camera: pink, and some yellow.
    vec2 cell = floor(pos.xz * 3.0);
    float kind = hash21(cell);
    vec2 inCell = fract(pos.xz * 3.0) - vec2(0.5) - (hash22(cell + vec2(3.1)) - vec2(0.5)) * 0.6;
    float flower = step(0.86, kind) * smoothstepSafe(0.17, 0.08, length(inCell)) * smoothstepSafe(45.0, 5.0, t);
    grass = mix(grass, mix(vec3(1.0, 0.3, 0.68), vec3(1.0, 0.95, 0.45), step(0.94, kind)), flower);
    vec3 lit = grass * (0.34 + 0.9 * clamp(dot(normal, sun), 0.0, 1.0)) * warm;
    col = mix(lit, haze, 1.0 - exp(-t * 0.011));
  }

  // The herd. Each horse stands on a sheet across the line of sight, so it gets smaller with its distance.
  vec2 ahead = vec2(sin(look.x), cos(look.x));
  vec2 right = vec2(ahead.y, -ahead.x);
  float toward = dot(rd.xz, ahead);
  float frames = max(info.y, 1.0);
  for (int k = int(clamp(count, 0.0, 10.0)) - 1; k >= 0; k--) {
    float fk = float(k);
    float seed = hash21(vec2(fk, 4.7));
    float far = 4.5 + fk * 3.2 + 2.0 * seed;
    float across = (hash21(vec2(fk, 9.2)) - 0.5) * (3.0 + far * 0.9) + sin(u.res_time.w * 0.22 + fk * 2.0) * 1.3;
    vec2 feet = at + ahead * far + right * across;
    if (toward > 0.001) {
      float reach = dot(feet - ro.xz, ahead) / toward;
      if (reach > 0.0 && reach < depth) {
        vec3 spot = ro + rd * reach;
        float height = 1.8;
        float stride = gallop + seed * 3.0;
        float lift = 0.07 * abs(sin(stride * TAU));
        vec2 uv = vec2(
          dot(spot.xz - feet, right) / (height * info.x) + 0.5,
          1.0 - (spot.y - hill(feet) - lift) / height
        );
        if (uv.x > 0.0 && uv.x < 1.0 && uv.y > 0.0 && uv.y < 1.0) {
          int frame = int(pmod(floor(stride * frames), frames));
          vec4 photo = textureLod(herd, vec3(uv, float(frame)), 0.0);
          // Each horse has its own coat: bay, black, or now and then white.
          vec3 coat = mix(vec3(0.36, 0.18, 0.08), vec3(0.07, 0.05, 0.05), step(0.5, seed));
          coat = mix(coat, vec3(0.95, 0.9, 0.82), step(0.78, hash21(vec2(fk, 1.3))));
          float shade = dot(photo.rgb, vec3(0.333)) / max(photo.a, 0.001);
          vec3 horse = mix(coat * (0.4 + 1.4 * shade) * warm, haze, 1.0 - exp(-reach * 0.011));
          col = mix(col, horse, photo.a);
        }
      }
    }
  }
  return vec4(col, 1.0);
}

// The height of the sea at a place, at a time. The large waves come toward the shore.
float seaHeight(vec2 q, float t) {
  float h = 0.24 * sin(q.y * 0.5 + t * 0.9 + sin(q.x * 0.2) * 1.4);
  h += 0.11 * sin(dot(q, vec2(0.6, 1.1)) * 0.9 + t * 1.3);
  h += 0.05 * sin(dot(q, vec2(-0.9, 1.7)) * 1.7 + t * 1.9);
  h += 0.06 * (vnoise(q * 1.9 + vec2(t * 0.4, t * 0.2)) - 0.5);
  return h;
}

// A beach. The shore is the line z = 0: the sea is where z is more, the sand where z is less.
// `eye` is the camera: x along the shore, y its height, z how far it is out to sea.
vec4 oceanLayer(vec2 p, vec3 eye, vec3 look, float dusk, float swell) {
  vec3 rd = rayDirection(p, look);
  vec3 sun = sunDirection(dusk);
  vec3 warm = mix(vec3(1.0), vec3(1.0, 0.76, 0.64), clamp(dusk, 0.0, 1.0));
  vec3 haze = airColor(0.03, dusk);
  float t = u.res_time.z;
  vec3 col = worldSky(rd, dusk);
  if (rd.y < -0.001) {
    float level = eye.y / -rd.y;
    vec3 ground = eye + rd * level;
    // The edge of the water goes up the sand and back.
    float wash = 0.9 * sin(t * 0.7 + ground.x * 0.15) + 0.35 * sin(t * 1.3 + ground.x * 0.5);
    if (ground.z > wash) {
      float reach = max((eye.y - 0.5 * swell) / -rd.y, 0.05);
      vec3 pos = eye + rd * reach;
      // The waves are flat at the edge of the water and get their full height 6 out to sea.
      float full = 0.0;
      for (int i = 0; i < 30; i++) {
        pos = eye + rd * reach;
        full = smoothstep(0.0, 6.0, pos.z - wash) * swell;
        float d = pos.y - seaHeight(pos.xz, t) * full;
        if (d < 0.01) {
          break;
        }
        reach += max(d * 0.7, 0.015 * reach);
      }
      float e = 0.05 + 0.01 * reach;
      float dx = seaHeight(pos.xz + vec2(e, 0.0), t) - seaHeight(pos.xz - vec2(e, 0.0), t);
      float dz = seaHeight(pos.xz + vec2(0.0, e), t) - seaHeight(pos.xz - vec2(0.0, e), t);
      vec3 normal = normalize(vec3(-dx * full, 2.0 * e, -dz * full));
      vec3 mirror = reflect(rd, normal);
      float glance = pow(max(1.0 - max(dot(normal, -rd), 0.0), 0.0), 4.0);
      // Green and clear near the sand, dark blue far out.
      vec3 body = mix(vec3(0.0, 0.15, 0.25), vec3(0.03, 0.46, 0.46), smoothstepSafe(16.0, 0.0, pos.z - wash));
      vec3 water = mix(body, worldSky(vec3(mirror.x, abs(mirror.y), mirror.z), dusk), 0.12 + 0.78 * glance) * warm;
      water += mix(vec3(1.0, 0.92, 0.75), vec3(1.0, 0.6, 0.35), dusk) * pow(max(dot(mirror, sun), 0.0), 160.0) * 2.5;
      // Foam: on the tops of the waves, and where the water runs up the sand.
      float top = smoothstep(0.1, 0.24, seaHeight(pos.xz, t));
      float lace = vnoise(pos.xz * 5.0 + vec2(t * 0.5, 0.0)) * vnoise(pos.xz * 13.0 - vec2(0.0, t));
      float foam = clamp(top * lace * 3.2 * full + smoothstepSafe(1.5, 0.0, pos.z - wash) * (0.35 + lace * 2.2), 0.0, 1.0);
      water = mix(water, vec3(0.96, 0.98, 1.0) * warm, foam);
      col = mix(water, haze, 1.0 - exp(-reach * 0.009));
    } else {
      // Sand: dry far from the water, wet and like a mirror near it.
      float wet = smoothstep(-3.5, 0.0, ground.z - wash);
      float grain = vnoise(ground.xz * 40.0) * 0.5 + vnoise(ground.xz * 3.0) * 0.5;
      vec3 sand = mix(vec3(0.88, 0.76, 0.54), vec3(0.52, 0.42, 0.30), wet) * (0.8 + 0.3 * grain) * warm;
      sand = mix(sand, airColor(-rd.y, dusk), wet * 0.5);
      col = mix(sand, haze, 1.0 - exp(-level * 0.009));
    }
  }
  return vec4(col, 1.0);
}

// ---------------------------------------------------------------- generated land
// A land that the numbers of `shape` make: seed, peaks, rough, water. No file holds it. `cover` is snow, green.

// About the height of the highest peaks, for `peaks` = 1.
const float LAND_HIGH = 150.0;
const mat2 LAND_TURN = mat2(0.8, 0.6, -0.6, 0.8);

// Smooth noise with its slope: x is the value (0 to 1), yz is how fast it changes along each axis.
vec3 slopeNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 dw = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  float k = a - b - c + d;
  return vec3(a + (b - a) * w.x + (c - a) * w.y + k * w.x * w.y, dw * vec2(b - a + k * w.y, c - a + k * w.x));
}

// The height of the land at a place. Each octave adds smaller forms, but less of them where the land is
// already steep. That leaves smooth slopes under sharp ridges, as water does to a mountain.
float landHeight(vec2 q, vec4 shape, int octaves) {
  vec2 s = q * 0.003 + shape.x * vec2(1.73, 2.39);
  float gain = mix(0.34, 0.56, clamp(shape.z, 0.0, 1.0));
  float sum = 0.0;
  float amp = 1.0;
  vec2 slope = vec2(0.0);
  for (int i = 0; i < octaves; i++) {
    vec3 n = slopeNoise(s);
    slope += n.yz;
    sum += amp * n.x / (1.0 + dot(slope, slope));
    amp *= gain;
    s = LAND_TURN * s * 2.0;
  }
  return sum * 0.75 * shape.y * LAND_HIGH;
}

// `at` is the place of the camera on the ground and `eye` its height over the land, or over the water.
vec4 landLayer(vec2 p, vec2 at, float eye, vec3 look, float dusk, vec4 shape, vec2 cover) {
  float high = max(shape.y, 0.001) * LAND_HIGH;
  float waterY = clamp(shape.w, 0.0, 1.0) * 0.7 * high;
  // The camera goes over the land ahead of it, so it does not fly into a hill.
  vec2 ahead = vec2(sin(look.x), cos(look.x));
  float ground = max(landHeight(at, shape, 5), landHeight(at + ahead * 9.0, shape, 5));
  ground = max(ground, landHeight(at + ahead * 24.0, shape, 5) - 5.0);
  vec3 ro = vec3(at.x, max(ground, waterY) + max(eye, 0.3), at.y);
  vec3 rd = rayDirection(p, look);
  vec3 sun = sunDirection(dusk);
  float late = clamp(dusk, 0.0, 1.0);
  vec3 sunLight = mix(vec3(1.0, 0.96, 0.88), vec3(1.0, 0.6, 0.38), late);
  vec3 haze = airColor(0.03, dusk);
  float far = 1500.0;

  float t = 0.5;
  float before = 0.5;
  float gap = 0.0;
  bool found = false;
  for (int i = 0; i < 96; i++) {
    vec3 pos = ro + rd * t;
    gap = pos.y - landHeight(pos.xz, shape, 6);
    if (gap < 0.0015 * t) {
      found = true;
      break;
    }
    if (t > far || (rd.y > 0.0 && pos.y > high * 1.3)) {
      break;
    }
    before = t;
    t += max(gap * 0.4, 0.006 * t);
  }
  // A ray that ran out of steps close over the land is on the land.
  if (!found && t < far && gap < 0.04 * t) {
    found = true;
  }
  if (found) {
    // The last step can go a little into the land. Find the surface between the last two places.
    float above = before;
    float under = t;
    for (int i = 0; i < 5; i++) {
      float mid = 0.5 * (above + under);
      vec3 pos = ro + rd * mid;
      if (pos.y - landHeight(pos.xz, shape, 6) < 0.0) {
        under = mid;
      } else {
        above = mid;
      }
    }
    t = 0.5 * (above + under);
  }

  bool water = false;
  if (rd.y < -0.0005 && shape.w > 0.0) {
    float reach = (waterY - ro.y) / rd.y;
    if (reach > 0.0 && (!found || reach < t)) {
      water = true;
      found = false;
      t = reach;
    }
  }

  vec3 col = worldSky(rd, dusk);
  if (found) {
    vec3 pos = ro + rd * t;
    float e = 0.0025 * t + 0.06;
    vec3 normal = normalize(vec3(
      landHeight(pos.xz - vec2(e, 0.0), shape, 8) - landHeight(pos.xz + vec2(e, 0.0), shape, 8),
      2.0 * e,
      landHeight(pos.xz - vec2(0.0, e), shape, 8) - landHeight(pos.xz + vec2(0.0, e), shape, 8)
    ));
    float steep = 1.0 - normal.y;
    float h = pos.y / high;
    float wide = vnoise(pos.xz * 0.03);
    // Small detail near the camera: tufts and stones.
    float close = smoothstepSafe(120.0, 4.0, t);
    float fine = mix(vnoise(pos.xz * 0.6), vnoise(pos.xz * 5.0), 0.5 * close);
    float green = clamp(cover.y, 0.0, 1.0);

    // Layers of stone show on a steep face.
    float strata = mix(0.5, 0.5 + 0.5 * sin(pos.y * 0.33 + wide * 7.0), smoothstepSafe(700.0, 60.0, t));
    vec3 stone = mix(vec3(0.27, 0.25, 0.24), vec3(0.47, 0.42, 0.37), fine) * (0.8 + 0.2 * strata);
    vec3 redStone = mix(vec3(0.55, 0.27, 0.15), vec3(0.86, 0.56, 0.3), strata);
    vec3 rock = mix(redStone, stone, green);
    vec3 dust = mix(vec3(0.82, 0.64, 0.4), vec3(0.7, 0.45, 0.25), wide);
    // Grass, with dark woods on the low slopes and pale grass near the tree line.
    vec3 plants = mix(vec3(0.06, 0.28, 0.05), vec3(0.3, 0.6, 0.13), wide * 0.6 + fine * 0.4);
    float woods = smoothstep(0.45, 0.62, vnoise(pos.xz * 0.011 + vec2(7.0, 3.0))) * smoothstepSafe(0.5, 0.28, h) * smoothstepSafe(0.2, 0.08, steep);
    plants = mix(plants, vec3(0.02, 0.13, 0.05) * (0.7 + 0.6 * fine), woods);
    plants = mix(plants, vec3(0.47, 0.47, 0.26), smoothstep(0.35, 0.6, h));
    vec3 surface = mix(dust, plants, green);
    surface = mix(surface, rock, smoothstep(0.1, 0.26, steep + 0.06 * fine));
    if (shape.w > 0.0) {
      surface = mix(vec3(0.86, 0.77, 0.54), surface, smoothstep(0.2, 2.8, pos.y - waterY));
    }
    float line = clamp(cover.x, 0.0, 1.0) * high * (0.88 + 0.24 * wide);
    float snow = smoothstep(line - 2.0, line + 9.0, pos.y) * smoothstepSafe(0.55, 0.3, steep);
    surface = mix(surface, vec3(0.92, 0.95, 1.0), snow);

    // A peak between the place and the sun puts it in shade.
    float shade = 1.0;
    float st = 2.0 + 0.012 * t;
    for (int j = 0; j < 10; j++) {
      vec3 sp = pos + sun * st;
      float sd = sp.y - landHeight(sp.xz, shape, 4);
      shade = min(shade, clamp(6.0 * sd / st + 0.5, 0.0, 1.0));
      if (shade < 0.02 || sp.y > high) {
        break;
      }
      st += max(sd, 4.0 + 0.02 * t);
    }
    float direct = clamp(dot(normal, sun), 0.0, 1.0) * shade;
    vec3 sky = airColor(0.7, dusk) * (0.22 + 0.2 * normal.y);
    col = surface * (sunLight * direct * 1.15 + sky + vec3(0.03));
    col = mix(col, haze, 1.0 - exp(-t * 0.0017));
  }
  if (water) {
    vec3 pos = ro + rd * t;
    float calm = 1.0 / (1.0 + t * 0.012);
    float now = u.res_time.z;
    vec2 ripple = vec2(
      vnoise(pos.xz * 0.4 + vec2(now * 0.5, 0.0)) - 0.5,
      vnoise(pos.xz * 0.4 + vec2(5.2, 1.3 - now * 0.4)) - 0.5
    ) * 0.16 * calm;
    vec3 normal = normalize(vec3(ripple.x, 1.0, ripple.y));
    vec3 back = reflect(rd, normal);
    back.y = abs(back.y);
    vec3 mirror = worldSky(back, dusk);
    float facing = 0.04 + 0.96 * pow(1.0 - clamp(dot(-rd, normal), 0.0, 1.0), 5.0);
    float below = waterY - landHeight(pos.xz, shape, 4);
    vec3 deep = mix(vec3(0.1, 0.45, 0.46), vec3(0.01, 0.08, 0.2), smoothstep(0.0, 14.0, below));
    col = mix(deep * (0.35 + 0.65 * sun.y) * sunLight, mirror, facing);
    col += sunLight * pow(max(dot(back, sun), 0.0), 260.0) * 2.5;
    // Foam where the water meets the land.
    col = mix(col, vec3(0.95), 0.55 * smoothstepSafe(0.7, 0.0, below + 0.3 * sin(now * 1.3 + pos.x * 0.4)));
    col = mix(col, haze, 1.0 - exp(-t * 0.0017));
  }
  return vec4(col, 1.0);
}

// ---------------------------------------------------------------- fractals

// The colours of the palette as a loop: `t` can count up with no end.
vec3 loopPal(float t) {
  return pal(abs(fract(t) * 2.0 - 1.0));
}

// The Mandelbrot set (`julia` = 0) or a Julia set (`julia` = 1, with the number `seed`).
// Each +1 of `zoom` makes it two times as large. `shift` moves the colours.
vec4 fractalLayer(vec2 p, vec2 centre, float zoom, float turn, vec2 seed, float julia, float shift) {
  vec2 q = rot(turn) * p * (1.4 * exp2(-zoom)) + centre;
  vec2 z = q * julia;
  vec2 c = mix(q, seed, julia);
  // A deeper zoom needs more steps to show the edge.
  int most = int(clamp(80.0 + 14.0 * zoom, 80.0, 280.0));
  int n = 0;
  float near = 1.0e9;
  for (int i = 0; i < most; i++) {
    z = vec2(z.x * z.x - z.y * z.y, 2.0 * z.x * z.y) + c;
    float size = dot(z, z);
    near = min(near, size);
    if (size > 256.0) {
      break;
    }
    n++;
  }
  if (n >= most) {
    // In the set: dark, with a soft light where the path came near the centre.
    return vec4(pal(0.0) * (0.25 + 0.5 * sqrt(clamp(near, 0.0, 1.0))), 1.0);
  }
  float steps = float(n) + 1.0 - log2(0.5 * log2(dot(z, z)));
  vec3 col = loopPal(0.035 * steps + shift) * (0.35 + 0.65 * smoothstep(0.0, 6.0, steps));
  return vec4(col, 1.0);
}

// The distance to a Mandelbulb, and how near its path came to the centre (for the colour).
vec2 bulbDistance(vec3 pos, float power) {
  vec3 z = pos;
  float dr = 1.0;
  float r = length(z);
  float near = 1.0e9;
  for (int i = 0; i < 7; i++) {
    r = length(z);
    if (r > 2.0) {
      break;
    }
    near = min(near, r);
    float safe = max(r, 1.0e-5);
    float theta = acos(clamp(z.z / safe, -1.0, 1.0)) * power;
    float phi = atan(z.y, z.x) * power;
    dr = pow(safe, power - 1.0) * power * dr + 1.0;
    z = pow(safe, power) * vec3(sin(theta) * cos(phi), sin(theta) * sin(phi), cos(theta)) + pos;
  }
  return vec2(0.5 * log(max(r, 1.0e-5)) * r / dr, near);
}

// A Mandelbulb: the 3D form of the Mandelbrot set. The camera looks at it from `far` away and goes around
// it with `look` (turn, tilt). The space around it is clear, so a layer below shows.
vec4 bulbLayer(vec2 p, float power, vec2 look, float far, float shift) {
  float ct = cos(look.y);
  float st = sin(look.y);
  float cy = cos(look.x);
  float sy = sin(look.x);
  vec3 rd = normalize(vec3(p.x, p.y, 2.2));
  rd = vec3(rd.x, rd.y * ct + rd.z * st, rd.z * ct - rd.y * st);
  rd = vec3(rd.x * cy + rd.z * sy, rd.y, rd.z * cy - rd.x * sy);
  vec3 ro = vec3(0.0, 0.0, -max(far, 1.3));
  ro = vec3(ro.x, ro.y * ct + ro.z * st, ro.z * ct - ro.y * st);
  ro = vec3(ro.x * cy + ro.z * sy, ro.y, ro.z * cy - ro.x * sy);

  // Only a ray that goes through the ball around the form can meet it.
  float b = dot(ro, rd);
  float inBall = b * b - dot(ro, ro) + 1.44;
  if (inBall < 0.0) {
    return vec4(0.0);
  }
  float exit = -b + sqrt(inBall);
  float t = max(-b - sqrt(inBall), 0.0);
  bool found = false;
  float used = 0.0;
  float near = 0.0;
  for (int i = 0; i < 80; i++) {
    vec2 d = bulbDistance(ro + rd * t, power);
    if (d.x < 0.0012 * max(t, 0.4)) {
      found = true;
      near = d.y;
      break;
    }
    t += d.x;
    used += 1.0;
    if (t > exit) {
      break;
    }
  }
  if (!found) {
    return vec4(0.0);
  }
  vec3 pos = ro + rd * t;
  vec2 e = vec2(1.0, -1.0) * 0.0015 * max(t, 0.4);
  vec3 normal = normalize(
    e.xyy * bulbDistance(pos + e.xyy, power).x + e.yyx * bulbDistance(pos + e.yyx, power).x +
    e.yxy * bulbDistance(pos + e.yxy, power).x + e.xxx * bulbDistance(pos + e.xxx, power).x
  );
  // The light is over the left shoulder of the camera.
  vec3 lamp = normalize(-rd + vec3(-0.5 * cy, 0.7, 0.5 * sy));
  float hollow = clamp(1.0 - used / 60.0, 0.0, 1.0);
  vec3 col = loopPal(near * 1.3 + shift) * (0.25 + 0.95 * clamp(dot(normal, lamp), 0.0, 1.0)) * (0.35 + 0.65 * hollow);
  col += u.col3.rgb * 0.5 * pow(1.0 - clamp(dot(normal, -rd), 0.0, 1.0), 3.0) * hollow;
  return vec4(col, 1.0);
}

// The distance to a Menger sponge that has no end: each cube has holes, and each part of it has smaller holes.
vec2 spongeDistance(vec3 q) {
  float d = -1.0e9;
  float s = 1.0;
  float level = 0.0;
  for (int m = 0; m < 4; m++) {
    vec3 a = (q * s - 2.0 * floor(q * s / 2.0)) - vec3(1.0);
    s *= 3.0;
    vec3 r = abs(vec3(1.0) - 3.0 * abs(a));
    float c = (min(max(r.x, r.y), min(max(r.y, r.z), max(r.z, r.x))) - 1.0) / s;
    if (c > d) {
      d = c;
      level = float(m);
    }
  }
  return vec2(d, level);
}

// A flight through the sponge, along one of its long holes. `twist` turns the hole around the line of flight.
vec4 spongeLayer(vec2 p, float forward, vec3 look, float twist, float shift) {
  // The long holes are at each even number of x and y.
  vec3 ro = vec3(0.0, 0.0, forward);
  vec3 rd = rayDirection(p, look);
  float t = 0.02;
  bool found = false;
  float used = 0.0;
  float level = 0.0;
  float glow = 0.0;
  for (int i = 0; i < 90; i++) {
    vec3 pos = ro + rd * t;
    pos = vec3(rot(twist * (pos.z - ro.z)) * pos.xy, pos.z);
    vec2 d = spongeDistance(pos);
    glow += 0.004 / (1.0 + d.x * d.x * 900.0);
    if (d.x < 0.0008 * t + 0.0004) {
      found = true;
      level = d.y;
      break;
    }
    t += d.x * 0.8;
    used += 1.0;
    if (t > 26.0) {
      break;
    }
  }
  vec3 dark = pal(0.0) * 0.12;
  vec3 col = dark;
  if (found) {
    vec3 pos = ro + rd * t;
    float hollow = clamp(1.0 - used / 70.0, 0.0, 1.0);
    vec3 body = loopPal(level * 0.21 + pos.z * 0.035 + shift);
    col = mix(body * (0.2 + 0.9 * hollow), dark, 1.0 - exp(-t * 0.16));
  }
  // Light collects along each edge that the ray goes near.
  col += u.col2.rgb * glow * exp(-t * 0.05);
  return vec4(col, 1.0);
}

// ---------------------------------------------------------------- Procedural layers
// Premultiplied RGBA layers that stack cleanly with `over(under, top)`.

// Deterministic hash-seeded GPU particle swarm with depth parallax and soft radial glow.
vec4 particlesLayer(
  vec2 p, float count, float speed, float radius, float spread, float drift, float glow, float seedVal
) {
  int n = int(clamp(floor(count + 0.5), 1.0, 96.0));
  float baseRadius = clamp(radius, 0.002, 0.35);
  float span = clamp(spread, 0.05, 4.0);
  float glowAmt = max(glow, 0.0);
  float t = u.res_time.z * speed;
  float aspect = max(u.res_time.x / max(u.res_time.y, 1.0), 0.5);
  float spanX = span * aspect;
  float spanY = span * 1.15;
  vec2 sOff = vec2(seedVal * 13.37, seedVal * 7.91);

  vec3 accCol = vec3(0.0);
  float accAlpha = 0.0;
  for (int i = 0; i < n; i++) {
    float fi = float(i);
    vec2 h1 = hash22(vec2(fi * 1.13 + 0.7, 3.17) + sOff);
    vec2 h2 = hash22(vec2(fi * 2.41 + 5.9, 11.3) + sOff);
    float depth = mix(0.25, 1.0, h1.x);
    float sway = sin(t * (0.45 + 0.7 * h2.x) + h2.y * TAU) * drift * 0.45 * depth;
    float rawX = (h1.y * 2.0 - 1.0) * spanX + sway;
    float rawY = fract(h2.x + t * (0.08 + 0.16 * depth) + cos(t * 0.35 + fi) * 0.03 * drift) * 2.0 - 1.0;
    vec2 pos = vec2(pmod(rawX + spanX, max(spanX * 2.0, 0.1)) - spanX, rawY * spanY);
    float pr = max(baseRadius * (0.45 + 0.85 * depth) * (1.0 + 0.22 * u.hits.x), 0.0015);
    float d = length(p - pos);
    float core = 1.0 - smoothstep(pr * 0.15, pr, d);
    float halo = exp(-d / max(pr * 2.2, 0.003)) * glowAmt;
    float blink = 0.7 + 0.3 * sin(u.res_time.z * (1.5 + 2.5 * h2.y) + h1.y * TAU);
    vec3 tintCol = mix(pal(mix(0.45, 0.95, h2.y)), u.col3.rgb, core * 0.55);
    float depthW = 0.35 + 0.65 * depth;
    accCol += tintCol * (core * 0.85 + halo * 0.35) * depthW * blink;
    accAlpha += (core * 0.75 + halo * 0.18) * (0.4 + 0.6 * depth) * blink;
  }
  float alpha = clamp(1.0 - exp(-accAlpha), 0.0, 1.0);
  vec3 outCol = accCol / (vec3(1.0) + accCol * 0.15);
  return vec4(outCol, alpha);
}

// Multi-plane volumetric parallax starfield with optional radial hyper-warp streaks.
vec4 starsLayer(vec2 p, float density, float speed, float twinkle, float warpAmt, float seedVal) {
  float dens = clamp(density, 0.05, 4.0);
  float tw = clamp(twinkle, 0.0, 2.0);
  float warpVal = clamp(warpAmt, 0.0, 2.0);
  float t = u.res_time.z * speed;
  vec2 sOff = vec2(seedVal * 19.73, seedVal * 31.17);
  float spawnChance = clamp(0.26 + 0.16 * dens, 0.1, 0.92);

  vec3 accCol = vec3(0.0);
  float accAlpha = 0.0;
  for (int k = 0; k < 4; k++) {
    float fk = float(k);
    float phase = fract(fk * 0.25 + 0.15 - t * 0.18);
    float life = smoothstep(0.0, 0.16, phase) * (1.0 - smoothstep(0.68, 1.0, phase));
    float planeScale = mix(1.6, 10.5, phase) * (0.72 + 0.52 * dens);
    vec2 planeShift = vec2(fk * 17.3, fk * 9.7) + sOff;
    vec2 g = p * planeScale + planeShift;
    vec2 cell = floor(g);
    vec2 local = fract(g) - vec2(0.5);

    for (int oy = -1; oy <= 1; oy++) {
      for (int ox = -1; ox <= 1; ox++) {
        vec2 cellOff = vec2(float(ox), float(oy));
        vec2 id = cell + cellOff;
        vec2 h = hash22(id + vec2(fk * 41.3, 13.7));
        if (h.x > spawnChance) {
          continue;
        }
        vec2 h2 = hash22(id + vec2(7.1, fk * 29.1));
        vec2 starPos = cellOff + (h2 - vec2(0.5)) * 0.68;
        vec2 starWorld = id + vec2(0.5) + (h2 - vec2(0.5)) * 0.68 - planeShift;
        float worldLen = length(starWorld);
        vec2 radialDir = (worldLen > 1.0e-4) ? (starWorld / max(worldLen, 1.0e-4)) : vec2(1.0, 0.0);
        float streak = min(warpVal * (0.22 + 0.45 * worldLen / max(planeScale, 1.0)) * (1.15 - 0.5 * phase), 1.35);
        vec2 tailPos = starPos - radialDir * streak;
        float d = sdSeg(local, starPos, tailPos);

        float starR = mix(0.032, 0.095, h.y) * (1.15 - 0.45 * phase);
        float core = 1.0 - smoothstep(starR * 0.15, starR, d);
        float halo = exp(-d / max(starR * 2.1, 0.008)) * 0.35;
        float shimmer = max(0.0, 1.0 - tw * 0.45 + tw * 0.45 * sin(u.res_time.z * (2.0 + 4.5 * h.y) + h2.x * TAU));
        float sparkle = 1.0 + 0.35 * u.hits.z + 0.45 * u.hits.w;
        vec3 starCol = mix(pal(mix(0.55, 1.0, h.y)), u.col3.rgb, core * 0.65);
        float strength = (core + halo) * life * shimmer * sparkle;
        accCol += starCol * strength;
        accAlpha += (core * 0.85 + halo * 0.22) * life * shimmer;
      }
    }
  }

  // Extra radial hyper-warp light streaks when `:warp` is active.
  if (warpVal > 0.01) {
    float r = length(p);
    float ang = atan(p.y, p.x);
    float sectors = floor(36.0 + 28.0 * dens);
    float sectorCoord = (ang / TAU + 0.5) * sectors;
    float sectorId = floor(sectorCoord);
    float sectorFrac = abs(fract(sectorCoord) - 0.5);
    vec2 sh = hash22(vec2(sectorId, 53.1) + sOff);
    float radialPhase = fract(log(max(r, 0.02)) * 1.4 - t * (1.2 + 1.4 * sh.x) + sh.y);
    float streakMask = (1.0 - smoothstep(0.015, 0.18, sectorFrac)) * smoothstep(0.45, 0.98, radialPhase) * smoothstep(0.05, 0.32, r);
    float warpGain = smoothstep(0.01, 0.5, warpVal) * warpVal * 0.75 * (0.6 + 0.4 * sh.x);
    vec3 streakCol = mix(pal(mix(0.6, 1.0, sh.y)), u.col3.rgb, 0.55);
    accCol += streakCol * streakMask * warpGain;
    accAlpha += streakMask * warpGain * 0.55;
  }

  float alpha = clamp(1.0 - exp(-accAlpha), 0.0, 1.0);
  vec3 outCol = accCol / (vec3(1.0) + accCol * 0.14);
  return vec4(outCol, alpha);
}

// Flowing multi-strand harmonic light ribbons reactive to time and audio.
vec4 ribbonsLayer(vec2 p, float count, float amp, float freq, float speed, float width, float glow) {
  int n = int(clamp(floor(count + 0.5), 1.0, 12.0));
  float w = clamp(width, 0.002, 0.25);
  float glowAmt = max(glow, 0.0);
  float t = u.res_time.z * speed;
  float denom = max(float(n - 1), 1.0);

  vec3 accCol = vec3(0.0);
  float accAlpha = 0.0;
  for (int i = 0; i < n; i++) {
    float fi = float(i);
    float uIdx = (n > 1) ? (fi / denom) : 0.5;
    float baseY = (uIdx - 0.5) * 0.6;
    float ph = fi * 1.17 + t * (0.85 + 0.22 * fi);
    float k1 = freq * (0.85 + 0.18 * uIdx);
    float wave1 = sin(p.x * k1 + ph);
    float wave2 = 0.42 * sin(p.x * k1 * 1.87 - ph * 1.35 + fi * 2.1);
    float wave3 = 0.18 * cos(p.x * k1 * 3.1 + t * 1.9 + fi);
    float reactiveAmp = amp * (1.0 + 0.22 * u.levels.x + 0.18 * u.tones.y);
    float yCurve = baseY + reactiveAmp * (wave1 + wave2 + wave3) * 0.65;

    float dWave1 = k1 * cos(p.x * k1 + ph);
    float dWave2 = 0.42 * k1 * 1.87 * cos(p.x * k1 * 1.87 - ph * 1.35 + fi * 2.1);
    float dWave3 = -0.18 * k1 * 3.1 * sin(p.x * k1 * 3.1 + t * 1.9 + fi);
    float slope = reactiveAmp * (dWave1 + dWave2 + dWave3) * 0.65;
    float dist = abs(p.y - yCurve) / sqrt(1.0 + slope * slope);

    float core = 1.0 - smoothstep(w * 0.18, w, dist);
    float aura = exp(-dist / max(w * 3.2, 0.006)) * glowAmt;
    float shimmer = 0.72 + 0.28 * sin(p.x * 3.0 - t * 2.4 + fi * 1.7);
    float palPos = fract(uIdx * 0.7 + 0.2 + 0.12 * sin(p.x * 0.9 + t * 0.4));
    vec3 strandCol = mix(pal(mix(0.3, 0.9, palPos)), u.col3.rgb, core * 0.45);
    accCol += strandCol * (core * 0.9 + aura * 0.36) * shimmer;
    accAlpha += (core * 0.8 + aura * 0.2) * shimmer;
  }
  float alpha = clamp(1.0 - exp(-accAlpha), 0.0, 1.0);
  vec3 outCol = accCol / (vec3(1.0) + accCol * 0.18);
  return vec4(outCol, alpha);
}

// Perspective synthwave horizon laser grid with analytical anti-aliasing and horizon glow.
vec4 gridLayer(vec2 p, float scale, float tilt, float speed, float glow, float width) {
  float sc = clamp(scale, 0.25, 48.0);
  float pitchTilt = clamp(tilt, 0.08, 1.45);
  float glowAmt = max(glow, 0.0);
  float lineW = clamp(width, 0.002, 0.35);
  float t = u.res_time.z * speed;
  float horizonY = mix(0.35, -0.35, clamp((pitchTilt - 0.08) / 1.37, 0.0, 1.0));
  float horizonBase = glowAmt * (0.55 + 0.35 * u.hits.x + 0.2 * u.levels.y);

  if (p.y >= horizonY) {
    float aboveDist = max(p.y - horizonY, 0.0);
    float skyGlow = exp(-aboveDist * 11.0) * horizonBase;
    float skyAlpha = clamp(skyGlow * 0.55, 0.0, 0.85);
    vec3 skyCol = mix(u.col2.rgb, u.col3.rgb, exp(-aboveDist * 22.0)) * skyGlow;
    return vec4(skyCol, skyAlpha);
  }

  float dy = max(horizonY - p.y, 1.0e-4);
  float persp = mix(0.55, 1.65, clamp(pitchTilt, 0.0, 1.0));
  float gridScale = persp * sc * 0.25;
  float z = persp / dy;
  float gx = (p.x / dy) * gridScale;
  float gz = z * sc * 0.25 + t * 1.8;

  float pxStep = 2.0 / max(u.res_time.y, 1.0);
  float fwX = max((gridScale / dy) * pxStep * (1.0 + abs(p.x) / dy), 0.001);
  float fwZ = max((gridScale / (dy * dy)) * pxStep, 0.001);

  float distX = abs(fract(gx + 0.5) - 0.5);
  float distZ = abs(fract(gz + 0.5) - 0.5);
  float halfW = lineW * 0.5;
  float aaX = max(fwX * 1.35, 0.002);
  float aaZ = max(fwZ * 1.35, 0.002);
  float lineX = (1.0 - smoothstep(halfW, halfW + aaX, distX)) * (1.0 - smoothstep(0.12, 0.65, fwX));
  float lineZ = (1.0 - smoothstep(halfW, halfW + aaZ, distZ)) * (1.0 - smoothstep(0.12, 0.65, fwZ));
  float gridLine = max(lineX, lineZ);

  float haloX = exp(-distX / max(lineW * 2.4 + fwX, 0.01)) * (1.0 - smoothstep(0.18, 0.75, fwX));
  float haloZ = exp(-distZ / max(lineW * 2.4 + fwZ, 0.01)) * (1.0 - smoothstep(0.18, 0.75, fwZ));
  float lineHalo = max(haloX, haloZ) * glowAmt * 0.45;

  float distFade = exp(-z * 0.075);
  float horizonBand = exp(-dy * 14.0) * horizonBase;
  vec3 horizonCol = mix(u.col2.rgb, u.col3.rgb, exp(-dy * 22.0)) * horizonBand;
  float beatWave = 0.78 + 0.22 * sin(gz * 0.75 - u.beat.x * TAU) + 0.25 * u.hits.x;
  vec3 laserCol = mix(pal(0.68), u.col3.rgb, clamp(gridLine * 0.7 + horizonBand * 0.3, 0.0, 1.0));
  float floorGlaze = smoothstep(0.0, 0.25, dy) * distFade;
  vec3 floorCol = pal(0.08) * 0.22 * floorGlaze;
  float energy = (gridLine * 1.15 + lineHalo) * distFade * beatWave;
  vec3 col = floorCol + laserCol * energy + horizonCol;
  float alpha = clamp(max(gridLine * distFade, lineHalo * distFade * 0.65) + horizonBand * 0.55 + 0.16 * floorGlaze, 0.0, 1.0);
  return vec4(col, alpha);
}

// ---------------------------------------------------------------- Post-FX helpers
// Composable per-layer post-FX primitives (layer/bloom@1, layer/aberration@1, layer/vignette@1, layer/grade@1, layer/strobe@1).

vec3 bloomExtract(vec3 c, float threshold) {
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float thr = max(threshold, 0.0);
  float knee = max(thr * 0.25, 0.05);
  float contrib = smoothstep(max(thr - knee, 0.0), thr + knee, luma);
  return c * contrib;
}

vec4 fxVignette(vec4 c, vec2 p, float amount, float softness) {
  float amt = clamp(amount, 0.0, 1.0);
  float soft = clamp(softness, 0.05, 2.0);
  float dist = length(p);
  float inner = max(1.0 - soft * 0.85, 0.0);
  float outer = inner + soft * 1.35 + 0.05;
  float mask = 1.0 - amt * smoothstep(inner, outer, dist);
  return vec4(c.rgb * mask, c.a);
}

vec4 fxGrade(vec4 c, float contrast, float saturation, float lift, float gamma, float gain) {
  float invA = 1.0 / max(c.a, 1.0e-4);
  vec3 col = (c.a > 1.0e-4) ? (c.rgb * invA) : vec3(0.0);
  col = max(col * max(gain, 0.0) + vec3(lift), vec3(0.0));
  float gPow = 1.0 / max(gamma, 0.05);
  col = pow(max(col, vec3(0.0)), vec3(gPow));
  col = max((col - vec3(0.5)) * max(contrast, 0.0) + vec3(0.5), vec3(0.0));
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = max(mix(vec3(luma), col, max(saturation, 0.0)), vec3(0.0));
  return vec4(col * c.a, c.a);
}

vec4 fxStrobe(vec4 c, float amount, float rate) {
  float amt = clamp(amount, 0.0, 1.0);
  float hz = max(rate, 0.0);
  float pulse = step(0.5, fract(u.res_time.w * hz));
  vec3 flashCol = u.col3.rgb * 1.25 * c.a;
  vec3 outRgb = mix(c.rgb, max(c.rgb, flashCol), amt * pulse);
  return vec4(outRgb, c.a);
}
