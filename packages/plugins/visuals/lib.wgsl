// The library of the picture: the numbers from the music, the helpers, and each layer that the show can use.
// [[../lisp/compile.ts]] writes the code that calls these. The layout of U must match [[driver.ts]].

struct U {
  res_time: vec4f, // xy: canvas pixels, z: scene time (the speed control applies), w: real seconds
  beat: vec4f,     // x: phase in the beat 0..1, y: phase in the bar 0..1, z: 1 while the music plays, w: bars played
  hits: vec4f,     // envelopes 0..1: kick, clap, hat, cymbala
  tones: vec4f,    // x: bass envelope, y: lyre envelope, z: bass note 0..1, w: lyre note 0..1
  levels: vec4f,   // loudness 0..1: all, low, mid, high
  trail: vec4f,    // the last frame under the new one. x: how much stays, y: melt, z: zoom, w: turn
  look: vec4f,     // x: intensity, y: colour, z: warp, w: kick flash
  fx: vec4f,       // x: strobe, y: blackout (1 is dark), z: rise 0..1, w: drop envelope 0..1
  col0: vec4f,     // palette, linear RGB: shadow, body, accent, highlight
  col1: vec4f,
  col2: vec4f,
  col3: vec4f,
  k: array<vec4f, 8>, // the values of the show entries that the picture reads, by slot
  img: array<vec4f, 12>, // for each image of the picture: x is width / height, y is the number of frames
  change: vec4f,   // x: 1 at a change of scene, then down to 0. y: the kind of change (1 melt, 2 zoom, 3 swirl)
}

@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var imageSampler: sampler;
// The images of the picture. A still image has one frame. [[images.ts]] loads them.
@group(0) @binding(2) var tex0: texture_2d_array<f32>;
@group(0) @binding(3) var tex1: texture_2d_array<f32>;
@group(0) @binding(4) var tex2: texture_2d_array<f32>;
@group(0) @binding(5) var tex3: texture_2d_array<f32>;
@group(0) @binding(6) var tex4: texture_2d_array<f32>;
@group(0) @binding(7) var tex5: texture_2d_array<f32>;
@group(0) @binding(8) var tex6: texture_2d_array<f32>;
@group(0) @binding(9) var tex7: texture_2d_array<f32>;
@group(0) @binding(10) var tex8: texture_2d_array<f32>;
@group(0) @binding(11) var tex9: texture_2d_array<f32>;
@group(0) @binding(12) var tex10: texture_2d_array<f32>;
@group(0) @binding(13) var tex11: texture_2d_array<f32>;
// The frame before this one, for trails and for the change from one scene to the next.
@group(0) @binding(14) var lastFrame: texture_2d<f32>;

const TAU = 6.28318530718;

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corners[index], 0.0, 1.0);
}

fn rot(a: f32) -> mat2x2f {
  let c = cos(a);
  let s = sin(a);
  return mat2x2f(c, s, -s, c);
}

fn pmod(x: f32, y: f32) -> f32 {
  return x - y * floor(x / y);
}

fn remapVal(x: f32, inLo: f32, inHi: f32, outLo: f32, outHi: f32) -> f32 {
  let span = inHi - inLo;
  if (span == 0.0) {
    return select(outLo, outHi, x >= inLo);
  }
  let t = clamp((x - inLo) / span, 0.0, 1.0);
  return mix(outLo, outHi, t);
}

fn easeIn(t: f32, power: f32) -> f32 {
  let c = clamp(t, 0.0, 1.0);
  let e = max(power, 0.0);
  if (e == 0.0) {
    return 1.0;
  }
  if (c == 0.0) {
    return 0.0;
  }
  return pow(c, e);
}

fn easeOut(t: f32, power: f32) -> f32 {
  return 1.0 - easeIn(1.0 - t, power);
}

fn quantVal(x: f32, steps: f32) -> f32 {
  if (steps <= 0.0) {
    return x;
  }
  return floor(x * steps) / steps;
}

fn sdCircle(p: vec2f, r: f32) -> f32 {
  return length(p) - r;
}

fn sdBox(p: vec2f, b: vec2f) -> f32 {
  let d = abs(p) - b;
  return length(max(d, vec2f(0.0))) + min(max(d.x, d.y), 0.0);
}

fn sdRing(p: vec2f, r: f32, halfThick: f32) -> f32 {
  return abs(length(p) - r) - halfThick;
}

fn sdSeg(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let pa = p - a;
  let ba = b - a;
  let bb = dot(ba, ba);
  if (bb == 0.0) {
    return length(pa);
  }
  let h = clamp(dot(pa, ba) / bb, 0.0, 1.0);
  return length(pa - ba * h);
}

fn sminVal(a: f32, b: f32, k: f32) -> f32 {
  if (k <= 0.0) {
    return min(a, b);
  }
  let h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}

fn sdfStroke(d: f32, width: f32) -> f32 {
  return 1.0 - smoothstep(0.0, max(width, 1.0e-4), abs(d));
}

fn sdfFill(d: f32, edge: f32) -> f32 {
  let e = max(edge, 1.0e-4);
  return 1.0 - smoothstep(-e, e, d);
}

fn hash21(p: vec2f) -> f32 {
  var q = fract(p * vec2f(123.34, 456.21));
  q = q + vec2f(dot(q, q + vec2f(45.32)));
  return fract(q.x * q.y);
}

fn hash22(p: vec2f) -> vec2f {
  let n = hash21(p);
  return vec2f(n, hash21(p + vec2f(n + 17.17)));
}

fn vnoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  let a = hash21(i);
  let b = hash21(i + vec2f(1.0, 0.0));
  let c = hash21(i + vec2f(0.0, 1.0));
  let d = hash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
}

fn fbm(p: vec2f) -> f32 {
  var v = 0.0;
  var amp = 0.5;
  var q = p;
  for (var i = 0; i < 5; i++) {
    v += amp * vnoise(q);
    q = rot(0.6) * q * 2.03 + vec2f(11.3, 5.7);
    amp *= 0.5;
  }
  return v;
}

// The palette as one line: 0 is the shadow, 1 is the highlight.
fn pal(t: f32) -> vec3f {
  let x = clamp(t, 0.0, 1.0) * 3.0;
  let a = mix(u.col0.rgb, u.col1.rgb, clamp(x, 0.0, 1.0));
  let b = mix(a, u.col2.rgb, clamp(x - 1.0, 0.0, 1.0));
  return mix(b, u.col3.rgb, clamp(x - 2.0, 0.0, 1.0));
}

// Bright moving lines, like light through water.
fn caustic(p: vec2f, t: f32) -> f32 {
  var q = p;
  var v = 0.0;
  for (var n = 0; n < 3; n++) {
    q = rot(1.1) * q * 1.4 + vec2f(t * 0.2, -t * 0.15);
    let w = q + 0.6 * vec2f(sin(q.y * 1.7 + t), cos(q.x * 1.9 - t));
    v += abs(sin(w.x) * cos(w.y));
  }
  return pow(clamp(1.0 - v / 3.0, 0.0, 1.0), 5.0);
}

fn steamField(p: vec2f, t: f32) -> f32 {
  let a = fbm(p * 1.6 + vec2f(t * 0.04, -t * 0.12));
  let b = fbm(p * 3.1 + vec2f(-t * 0.06, -t * 0.2) + vec2f(a * 1.5));
  return smoothstep(0.5, 1.0, a * 0.6 + b * 0.65);
}

// ---------------------------------------------------------------- Mosaic
// The floor of the pool, seen from above through the water. `q` is the centre of one tile.
fn mosaicDesign(q: vec2f, t: f32, spin: f32) -> f32 {
  let r = length(q);
  let a = atan2(q.y, q.x);
  let kick = u.hits.x;
  if (r < 0.34) {
    // The rosette: two rings of eight petals that turn against each other.
    if (r < 0.06 + 0.03 * kick) { return 1.0; }
    let outer = 0.19 + 0.13 * (cos(a * 8.0 + spin) * 0.5 + 0.5);
    let inner = 0.09 + 0.08 * (cos(a * 8.0 - spin * 1.5 + 3.14159) * 0.5 + 0.5);
    if (r < inner) { return 0.72; }
    if (r < outer) { return 0.42; }
    return 0.1;
  }
  if (r < 0.38) { return 0.7; }
  if (r < 0.52) {
    // The wave band.
    let crest = 0.45 + 0.04 * sin(a * 12.0 - t * 0.6);
    return select(0.08, 0.5, r < crest);
  }
  if (r < 0.56) { return 0.7; }
  if (r < 0.74) {
    // A ring of points, like the rays of a sun.
    let k = fract(a / TAU * 24.0 + t * 0.015);
    let tooth = abs(k - 0.5) * 2.0;
    return select(0.3, 0.9, (r - 0.56) / 0.18 < tooth);
  }
  if (r < 0.78) { return 0.7; }
  // The field: rows of scales, each row moved half a scale.
  let s = q * 6.0;
  let row = floor(s.y);
  let c = vec2f(fract(s.x + 0.5 * pmod(row, 2.0)) - 0.5, fract(s.y));
  let d = length(c);
  if (abs(d - 0.5) < 0.07) { return 0.68; }
  return select(0.3, 0.14, d < 0.5);
}

// `count` is the number of tiles from the centre to the top. `spin` turns the petals of the rosette.
fn mosaic(p: vec2f, count: f32, spin: f32) -> vec3f {
  let t = u.res_time.z;
  let warp = u.look.z;
  var q = p * (1.0 - 0.05 * u.tones.x * warp);
  q += warp * 0.018 * vec2f(sin(q.y * 6.0 + t), cos(q.x * 6.0 - t));

  // Uneven square tiles: the nearest of nine moved grid points.
  let g = q * count;
  let id = floor(g);
  let f = fract(g);
  var d1 = 9.0;
  var d2 = 9.0;
  var best = vec2f(0.0);
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let o = vec2f(f32(i), f32(j));
      let c = o + vec2f(0.5) + (hash22(id + o) - vec2f(0.5)) * 0.5;
      let e = abs(c - f);
      let d = max(e.x, e.y) * 0.75 + length(e) * 0.25;
      if (d < d1) {
        d2 = d1;
        d1 = d;
        best = id + o;
      } else if (d < d2) {
        d2 = d;
      }
    }
  }
  let centre = (best + vec2f(0.5)) / count;
  let r = length(centre);

  var col = pal(mosaicDesign(centre, t, spin));
  col *= 0.75 + 0.5 * hash21(best);
  col *= 0.7 + 0.3 * smoothstep(0.55, 0.0, d1);
  // The grout between the tiles.
  col *= mix(0.1, 1.0, smoothstep(0.03, 0.14, d2 - d1));

  // Wet light that moves over the floor.
  let shine = pow(vnoise(centre * 4.0 + vec2f(t * 0.15, -t * 0.1)), 4.0);
  col += u.col3.rgb * shine * 0.18;
  // Single tiles flash on the hat and the cymbala.
  let spark = step(0.94, hash21(best + vec2f(floor(u.res_time.w * 9.0))));
  col += u.col3.rgb * spark * (u.hits.z * 0.6 + u.hits.w);
  // Some tiles get brighter on each bass note. The set changes on each 16th note.
  col *= 1.0 + 0.7 * u.tones.x * step(0.6, hash21(best + vec2f(floor(u.beat.y * 16.0))));
  // A ring of light leaves the centre on each kick.
  let ringAt = (1.0 - u.hits.x) * 1.7;
  col += u.col2.rgb * exp(-abs(r - ringAt) * 9.0) * u.hits.x * 0.9;
  // The clap lights the wave band.
  col += u.col3.rgb * u.hits.y * 0.5 * smoothstep(0.08, 0.0, abs(r - 0.45));

  col += pal(0.8) * caustic(p * 2.6, t * 0.9) * (0.06 + 0.3 * u.levels.y);
  return col;
}

// ---------------------------------------------------------------- Caldarium
// The hot room: three rows of arches, one behind the other, over a pool.

const WATER_Y = -0.42;

fn hall(p: vec2f, heat: f32) -> vec3f {
  let t = u.res_time.z;
  let flicker = 0.85 + 0.15 * vnoise(vec2f(t * 3.0, 1.7)) + 0.4 * u.tones.x;
  var haze = 0.0;
  var scale = 1.0;
  for (var k = 0; k < 3; k++) {
    let fk = f32(k);
    let sway = sin(t * 0.05 + fk * 1.9) * 0.12 * (fk + 1.0);
    let l = vec2f((p.x + sway) / scale + fk * 0.31, (p.y - WATER_Y) / scale);
    let period = 0.9;
    let open = 0.365;
    let spring = 0.62;
    let lx = pmod(l.x + period * 0.5, period) - period * 0.5;
    // The distance into the wall from the edge of the opening. It is negative in the opening.
    var edge = abs(lx) - open;
    if (l.y > spring) {
      edge = length(vec2f(lx, l.y - spring)) - open;
    }
    if (edge > 0.0) {
      // Stone. Each row further back is lighter, because there is more steam in front of it.
      var shade = 0.05 + 0.05 * fbm(l * 6.0 + vec2f(fk * 9.0));
      if (l.y < spring) {
        // The grooves of the column.
        shade *= 0.7 + 0.3 * cos(edge / (period * 0.5 - open) * 3.14159 * 5.0);
      }
      var col = pal(shade + fk * 0.06);
      // Warm light on the edge of each arch.
      col += u.col2.rgb * exp(-edge * 42.0) * 0.4 * flicker;
      // The capital of the column.
      col += u.col2.rgb * 0.2 * smoothstep(0.03, 0.0, abs(l.y - spring)) * step(l.y, spring + 0.03);
      // The key band over the arches. The clap lights it.
      let fy = (l.y - 1.08) / 0.12;
      if (fy > 0.0 && fy < 1.0) {
        let fx = fract(l.x * 9.0);
        let key = max(step(fy, 0.16) + step(0.84, fy), step(0.5, fx) * step(0.34, fy) * step(fy, 0.66));
        col += u.col2.rgb * min(key, 1.0) * (0.22 + 0.8 * u.hits.y);
      }
      col = mix(col, pal(0.5) * 0.3, clamp(haze, 0.0, 0.8));
      return col;
    }
    // Through the opening: more steam, then the next row.
    haze += (0.12 + 0.3 * fbm(p * 2.2 + vec2f(t * 0.04 * (fk + 1.0), -t * 0.09) + vec2f(fk * 7.3))) * 0.9;
    scale *= 0.58;
  }
  // Behind the last row: firelight.
  let fire = exp(-abs(p.y - WATER_Y - 0.05) * 3.2);
  var back = mix(u.col1.rgb, u.col2.rgb, 0.55 + 0.4 * u.levels.y) * fire * flicker * (1.6 + 2.0 * u.hits.x) * heat;
  let shaft = pow(max(0.0, sin(p.x * 2.5 + t * 0.6 + p.y * 1.5)), 10.0);
  back += u.col2.rgb * shaft * (0.15 + 0.6 * u.levels.x + 0.5 * u.hits.y);
  back += u.col3.rgb * exp(-length(p - vec2f(0.0, WATER_Y + 0.12)) * 5.0) * (0.5 + u.hits.x);
  return mix(back, pal(0.5) * 0.3, clamp(haze * 0.45, 0.0, 0.6));
}

// `heat` is the strength of the fire behind the last row of arches.
fn caldarium(p: vec2f, heat: f32) -> vec3f {
  let t = u.res_time.z;
  if (p.y >= WATER_Y) {
    return hall(p, heat);
  }
  // The pool: the room upside down, moved by small waves and by a ring from each kick.
  let depth = WATER_Y - p.y;
  let ringAt = (1.0 - u.hits.x) * 1.4;
  let fromCentre = length(vec2f(p.x, depth * 3.0));
  let ring = sin((fromCentre - ringAt) * 40.0) * exp(-abs(fromCentre - ringAt) * 6.0) * u.hits.x;
  let wave = sin(depth * 70.0 - t * 2.0 + p.x * 4.0) * 0.006 + ring * 0.03 * (0.4 + u.look.z);
  let mirror = vec2f(p.x + wave * (1.0 + depth * 4.0), WATER_Y + depth * 1.25 + wave);
  var col = hall(mirror, heat) * (0.6 - depth * 0.45);
  col = mix(col, pal(0.3) * 0.35, 0.3);
  col += pal(0.8) * caustic(vec2f(p.x * 3.0, depth * 9.0), t) * (0.05 + 0.3 * u.levels.y);
  col += u.col3.rgb * abs(ring) * 0.3;
  return col;
}

// ---------------------------------------------------------------- Garden
// A dark formal garden: gold vines that fold into each other, fireflies, a moon.

// `fold` and `turn` change the shape of the vines. Small changes give a new garden.
fn garden(p: vec2f, fold: f32, turn: f32) -> vec3f {
  let t = u.res_time.z;
  let warp = u.look.z;
  var q = p * (1.1 - 0.1 * u.hits.x * (0.3 + warp)) + vec2f(0.0, 0.12);
  q.x = abs(q.x);
  let c = vec2f(fold + 0.04 * sin(t * 0.13) + 0.06 * warp * u.tones.x, 0.58 + 0.05 * cos(t * 0.09));
  var line = 9.0;
  var bloom = 0.0;
  for (var i = 0; i < 7; i++) {
    q = abs(q) / clamp(dot(q, q), 0.12, 4.0) - c;
    q = rot(turn + 0.05 * sin(t * 0.07) + 0.05 * u.tones.x * warp) * q;
    line = min(line, abs(q.y));
    bloom += exp(-14.0 * length(q));
  }
  let vine = smoothstep(0.03, 0.0, line);
  let leaf = exp(-line * 5.0);

  var col = pal(0.03 + 0.3 * leaf) * (0.25 + 0.75 * leaf);
  col += pal(0.7) * vine * (0.4 + 0.7 * u.hits.x);
  // The flowers open on each note of the lyre.
  col += mix(u.col2.rgb, u.col3.rgb, u.tones.w) * bloom * (0.05 + 1.2 * u.tones.y);

  // The moon behind the leaves.
  let moon = length(p - vec2f(0.0, 0.55));
  col += u.col3.rgb * (smoothstep(0.17, 0.15, moon) * 0.3 + exp(-moon * 3.5) * 0.25) * (1.0 - vine);

  // Fireflies: one in each cell of a slow grid.
  let grid = p * 5.0 + vec2f(t * 0.05, t * 0.03);
  let cell = floor(grid);
  let home = hash22(cell);
  let at = vec2f(0.5) + 0.3 * vec2f(sin(t * 0.7 + home.x * TAU), cos(t * 0.5 + home.y * TAU));
  let fly = exp(-length(fract(grid) - at) * 22.0);
  let blink = 0.5 + 0.5 * sin(t * 1.5 + home.x * 40.0);
  col += u.col3.rgb * fly * blink * (0.5 + 1.5 * u.hits.w + u.hits.z * 0.5);
  return col;
}

// ---------------------------------------------------------------- Oculus
// The dome from below: rings of sunk panels, and the open eye in the centre.

// `count` is the number of panels around the dome. `size` is the radius of the eye.
fn oculus(p: vec2f, count: f32, size: f32) -> vec3f {
  let t = u.res_time.z;
  let r = length(p);
  let a = atan2(p.y, p.x) + t * 0.03;
  let eye = size + 0.02 * u.hits.x;
  let steam = fbm(vec2f(a * 2.0 + t * 0.05, r * 3.0 - t * 0.2));

  var col: vec3f;
  if (r < eye) {
    // The sky through the eye.
    col = u.col3.rgb * (0.9 + 0.6 * u.hits.x) * (0.7 + 0.3 * steam);
  } else {
    let lr = log(r / (eye * 1.18)) / log(1.42);
    if (lr < 0.0) {
      // The ring of bronze around the eye.
      col = pal(0.7) * (0.5 + 0.5 * u.hits.x);
    } else {
      let ringIndex = floor(lr);
      let cellA = a / TAU * count;
      let cu = abs(vec2f(fract(cellA), fract(lr)) - vec2f(0.5)) * 2.0;
      let m = max(cu.x, cu.y);
      // Each panel has four steps down to its centre.
      let inward = (1.0 - m) * 4.0;
      let level = floor(inward) / 4.0;
      let lip = smoothstep(0.18, 0.0, fract(inward)) * step(m, 0.92);
      let rib = smoothstep(0.86, 0.93, m);
      var shade = mix(0.3, 0.06, level) + rib * 0.12;
      // The panels nearest the eye get the most light.
      shade *= 1.3 - 0.18 * ringIndex;
      col = pal(shade) * (0.6 + 0.4 * u.levels.x);
      col += u.col2.rgb * lip * (0.28 - 0.04 * ringIndex);
      // The bass lights one ring. A higher note lights a ring further out.
      let lit = 1.0 - min(abs(ringIndex - floor(u.tones.z * 4.99)), 1.0);
      col += u.col2.rgb * lit * u.tones.x * (0.25 + 0.5 * level);
      // While the music plays, a ring of light runs from the eye to the edge on each beat.
      let chase = 1.0 - min(abs(ringIndex - floor(u.beat.x * 5.0)), 1.0);
      col += u.col2.rgb * chase * u.beat.z * (0.08 + 0.2 * level);
      // Single panels flash on the hat and the cymbala.
      let panel = vec2f(floor(cellA), ringIndex);
      let spark = step(0.965, hash21(panel + vec2f(floor(u.res_time.w * 8.0))));
      col += u.col2.rgb * spark * (u.hits.z * 0.15 + u.hits.w * 0.6) * level;
      col *= smoothstep(6.5, 4.5, lr);
    }
    // Beams of light through the steam.
    let beam = pow(vnoise(vec2f(a * 7.0, t * 0.25)), 2.0) * exp(-(r - eye) * 2.4);
    col += u.col3.rgb * beam * (0.3 + 1.5 * u.hits.x + 0.25 * steam);
    col += u.col3.rgb * exp(-(r - eye) * 9.0) * 0.5;
  }
  return col;
}

// ---------------------------------------------------------------- Columns and mist
// A layer is a colour with a cover: rgb is already multiplied by a. A layer with a = 0 only adds light.

// One marble column with its centre at x = `cx`. `p.x` is the distance from the centre of the screen,
// so one call draws the column on the left and its twin on the right. rgb is the colour, a is the cover.
fn column(p: vec2f, cx: f32, width: f32, glow: f32) -> vec4f {
  let y = p.y;
  // The shaft gets a little thinner to the top.
  var w = width * (1.0 - 0.05 * (y + 1.0) * 0.5);
  var shaft = 1.0;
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
  let lx = (p.x - cx) / w;
  let cover = smoothstep(1.0, 0.96, abs(lx));
  if (cover <= 0.0) {
    return vec4f(0.0);
  }
  let turn = asin(clamp(lx, -1.0, 1.0));
  let front = cos(turn);
  // The side toward the centre of the screen gets the light of the scene.
  let lit = pow(0.5 - 0.5 * sin(turn), 3.0);
  // The grooves that run up the shaft.
  let groove = mix(1.0, 0.5 + 0.5 * abs(cos(turn * 10.0)), shaft);
  let vein = fbm(vec2f(p.x * 5.0 + cx * 9.0, y * 1.6));
  // Darker at the two edges, so the column looks round.
  var col = pal(0.06 + 0.24 * front * groove) * (0.55 + 0.7 * vein) * (0.3 + 0.7 * front);
  col += u.col2.rgb * lit * groove * glow * (0.12 + 0.6 * u.hits.x * u.look.w + 0.35 * u.tones.x + 0.5 * u.fx.w);
  // A gold ring under the capital and one over the base.
  let ring = smoothstep(0.02, 0.0, abs(y - 0.78)) + smoothstep(0.02, 0.0, abs(y + 0.78));
  col += u.col2.rgb * ring * (0.25 + 0.5 * front);
  return vec4f(col, cover);
}

// Mist that lies low over the floor and moves to one side.
fn mistField(p: vec2f, t: f32) -> f32 {
  let low = smoothstep(0.25, -1.0, p.y);
  let a = fbm(vec2f(p.x * 1.3 + t * 0.12, p.y * 2.6 - t * 0.03));
  let b = fbm(vec2f(p.x * 2.7 - t * 0.2, p.y * 4.0 + a * 2.0));
  return clamp(low * (0.25 + 2.6 * a * b), 0.0, 1.0);
}


// Puts the layer `top` over the layer `under`.
fn over(under: vec4f, top: vec4f) -> vec4f {
  return vec4f(top.rgb + under.rgb * (1.0 - top.a), top.a + under.a * (1.0 - top.a));
}

// Two pairs of columns at the sides of the screen.
fn columnsLayer(p: vec2f, amount: f32, width: f32, glow: f32) -> vec4f {
  if (amount <= 0.01) {
    return vec4f(0.0);
  }
  let side = u.res_time.x / u.res_time.y;
  // The columns are nearer than the scene, so each kick moves them a little more.
  let near = vec2f(abs(p.x), p.y) * (1.0 - 0.03 * u.hits.x);
  let shown = smoothstep(0.0, 0.2, amount);
  let inner = column(near, side - 0.66, width, glow);
  let outer = column(near * 0.92, side * 0.92 - 0.14, width * 1.7, glow);
  let back = vec4f(inner.rgb * (0.4 + 1.2 * amount), 1.0) * inner.a * shown;
  let front = vec4f(outer.rgb * (0.3 + 1.0 * amount), 1.0) * outer.a * shown;
  return over(back, front);
}

// Mist over the floor. Each kick and each bass note lights it.
fn mistLayer(p: vec2f, amount: f32) -> vec4f {
  let mist = clamp(mistField(p, u.res_time.z) * amount * (0.9 + 0.8 * u.levels.y + 0.6 * u.fx.z), 0.0, 0.92);
  let light = mix(pal(0.6), u.col3.rgb, 0.4) * (0.3 + 0.35 * u.hits.x + 0.25 * u.tones.x);
  return vec4f(light * mist, mist);
}

// Steam in the air. It gets thicker with the loudness.
fn steamLayer(p: vec2f, amount: f32) -> vec4f {
  let steam = steamField(p, u.res_time.z) * amount * (0.5 + 0.9 * u.levels.x);
  let cover = clamp(steam * 0.6, 0.0, 1.0);
  return vec4f(pal(0.6) * 0.28 * cover + pal(0.9) * steam * 0.05, cover);
}

// ---------------------------------------------------------------- Changes of position
// Each one takes a position and gives the position that the layer below it is read at.

fn kaleid(p: vec2f, n: f32) -> vec2f {
  let part = TAU / max(n, 1.0);
  let a = abs(pmod(atan2(p.y, p.x), part) - part * 0.5);
  return length(p) * vec2f(cos(a), sin(a));
}

// Turns the picture, more near the centre.
fn swirl(p: vec2f, amount: f32) -> vec2f {
  return rot(amount * exp(-length(p))) * p;
}

// Bends the picture like heat in the air.
fn warpBy(p: vec2f, amount: f32) -> vec2f {
  let t = u.res_time.z * 0.1;
  let push = vec2f(fbm(p * 2.0 + vec2f(t, 3.1)), fbm(p * 2.0 + vec2f(7.7, -t))) - vec2f(0.5);
  return p + amount * 0.6 * push;
}

fn tileBy(p: vec2f, n: f32) -> vec2f {
  return (fract(p * n * 0.5 + vec2f(0.5)) - vec2f(0.5)) * 2.0;
}

fn pixelBy(p: vec2f, n: f32) -> vec2f {
  return (floor(p * n) + vec2f(0.5)) / n;
}

// ---------------------------------------------------------------- Images

// One image file of the show. It is 1 high, with its centre at the position (0, 0).
// `info` is its line of `u.img`. `copies` > 0.5 fills the screen with copies. `tint` gives it the colours of the
// palette. `ink` > 0.5 is for a drawing in dark ink on light paper: the paper becomes clear, the ink is the shadow.
fn imageLayer(
  p: vec2f, image: texture_2d_array<f32>, info: vec4f, frame: f32, copies: f32, tint: f32, ink: f32,
) -> vec4f {
  var uv = vec2f(p.x / max(info.x, 0.001) + 0.5, 0.5 - p.y);
  var inside = 1.0;
  if (copies > 0.5) {
    uv = fract(uv);
  } else {
    inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
  }
  let index = i32(pmod(floor(frame), max(info.y, 1.0)));
  // The colour in the texture is already multiplied by its cover.
  var c = textureSampleLevel(image, imageSampler, uv, index, 0.0) * inside;
  let light = dot(c.rgb, vec3f(0.2126, 0.7152, 0.0722)) / max(c.a, 0.001);
  if (ink > 0.5) {
    let cover = clamp((0.85 - light) * 1.6, 0.0, 1.0) * c.a;
    return vec4f(pal(0.0) * cover, cover);
  }
  return vec4f(mix(c.rgb, pal(light) * c.a, clamp(tint, 0.0, 1.0)), c.a);
}

// Turns each colour around the colour wheel. 1 is one full turn.
fn hueTurn(c: vec3f, amount: f32) -> vec3f {
  let a = amount * TAU;
  let axis = vec3f(0.57735);
  return c * cos(a) + cross(axis, c) * sin(a) + axis * dot(axis, c) * (1.0 - cos(a));
}

// ---------------------------------------------------------------- 3D worlds
// Each world is drawn for one ray from the camera through the pixel. x is right, y is up, z is forward.

// The direction of the ray for the pixel `p`. `look` is turn (to the right), tilt (up) and roll, in radians.
fn rayDirection(p: vec2f, look: vec3f) -> vec3f {
  let q = rot(look.z) * p;
  var d = normalize(vec3f(q.x, q.y, 1.5));
  let ct = cos(look.y);
  let st = sin(look.y);
  d = vec3f(d.x, d.y * ct + d.z * st, d.z * ct - d.y * st);
  let cy = cos(look.x);
  let sy = sin(look.x);
  return vec3f(d.x * cy + d.z * sy, d.y, d.z * cy - d.x * sy);
}

fn sunDirection(dusk: f32) -> vec3f {
  return normalize(vec3f(0.35, mix(0.6, 0.07, dusk), 0.8));
}

// The colour of the air: blue by day, pink and violet at dusk. No sun and no clouds, so it is fast.
fn airColor(height: f32, dusk: f32) -> vec3f {
  let up = clamp(height, 0.0, 1.0);
  let day = mix(vec3f(0.56, 0.80, 0.98), vec3f(0.08, 0.30, 0.82), pow(up, 0.55));
  let late = mix(vec3f(1.0, 0.48, 0.38), vec3f(0.17, 0.09, 0.44), pow(up, 0.45));
  return mix(day, late, clamp(dusk, 0.0, 1.0));
}

fn worldSky(rd: vec3f, dusk: f32) -> vec3f {
  var col = airColor(rd.y, dusk);
  let toSun = max(dot(rd, sunDirection(dusk)), 0.0);
  col += mix(vec3f(1.0, 0.95, 0.8), vec3f(1.0, 0.55, 0.3), dusk) * (pow(toSun, 700.0) * 5.0 + pow(toSun, 10.0) * 0.3);
  if (rd.y > 0.02) {
    // Clouds on a flat sheet high over the land. They move with the wind.
    let sheet = rd.xz / rd.y * 0.55 + vec2f(u.res_time.z * 0.015, 0.0);
    let cloud = smoothstep(0.48, 0.85, fbm(sheet)) * smoothstep(0.02, 0.22, rd.y);
    col = mix(col, mix(vec3f(1.0), vec3f(1.0, 0.72, 0.62), dusk), cloud * 0.8);
  }
  return col;
}

// The height of the grass hills at a place on the ground.
fn hill(q: vec2f) -> f32 {
  return 2.4 * vnoise(q * 0.045) + 0.7 * vnoise(q * 0.17 + vec2f(7.3, 1.1));
}

// A field of grass hills. `at` is the place of the camera on the ground and `eye` its height over the grass.
// `herd` is an image of a horse at a gallop, one frame for each part of the stride: `count` horses run with
// the camera, each at its own distance, and a hill can hide them.
fn fieldLayer(
  p: vec2f, at: vec2f, eye: f32, look: vec3f, dusk: f32,
  herd: texture_2d_array<f32>, info: vec4f, count: f32, gallop: f32,
) -> vec4f {
  let ro = vec3f(at.x, hill(at) + eye, at.y);
  let rd = rayDirection(p, look);
  let sun = sunDirection(dusk);
  let warm = mix(vec3f(1.0), vec3f(1.0, 0.74, 0.62), clamp(dusk, 0.0, 1.0));
  let haze = airColor(0.03, dusk);

  var t = 0.3;
  var found = false;
  for (var i = 0; i < 72; i++) {
    let pos = ro + rd * t;
    let d = pos.y - hill(pos.xz);
    if (d < 0.004 * t) {
      found = true;
      break;
    }
    t += max(d * 0.55, 0.012 * t);
    if (t > 240.0) {
      break;
    }
  }

  var col = worldSky(rd, dusk);
  var depth = 1000.0;
  if (found) {
    depth = t;
    let pos = ro + rd * t;
    let e = 0.02 * t + 0.02;
    let normal = normalize(vec3f(
      hill(pos.xz - vec2f(e, 0.0)) - hill(pos.xz + vec2f(e, 0.0)),
      2.0 * e,
      hill(pos.xz - vec2f(0.0, e)) - hill(pos.xz + vec2f(0.0, e)),
    ));
    // The wind goes over the grass in waves.
    let wind = vnoise(pos.xz * 0.3 + vec2f(u.res_time.z * 0.9, u.res_time.z * 0.3));
    let patches = vnoise(pos.xz * 0.9) * 0.6 + vnoise(pos.xz * 6.0) * 0.4;
    let blades = vnoise(vec2f(pos.x * 38.0 + wind * 3.0, pos.z * 9.0));
    var grass = mix(vec3f(0.04, 0.27, 0.05), vec3f(0.30, 0.70, 0.14), patches);
    grass = mix(grass, vec3f(0.62, 0.88, 0.30), 0.4 * wind * wind + 0.25 * blades * smoothstep(40.0, 2.0, t));
    // Flowers near the camera: pink, and some yellow.
    let cell = floor(pos.xz * 3.0);
    let kind = hash21(cell);
    let inCell = fract(pos.xz * 3.0) - vec2f(0.5) - (hash22(cell + vec2f(3.1)) - vec2f(0.5)) * 0.6;
    let flower = step(0.86, kind) * smoothstep(0.17, 0.08, length(inCell)) * smoothstep(45.0, 5.0, t);
    grass = mix(grass, mix(vec3f(1.0, 0.3, 0.68), vec3f(1.0, 0.95, 0.45), step(0.94, kind)), flower);
    let lit = grass * (0.34 + 0.9 * clamp(dot(normal, sun), 0.0, 1.0)) * warm;
    col = mix(lit, haze, 1.0 - exp(-t * 0.011));
  }

  // The herd. Each horse stands on a sheet across the line of sight, so it gets smaller with its distance.
  let ahead = vec2f(sin(look.x), cos(look.x));
  let right = vec2f(ahead.y, -ahead.x);
  let toward = dot(rd.xz, ahead);
  let frames = max(info.y, 1.0);
  for (var k = i32(clamp(count, 0.0, 10.0)) - 1; k >= 0; k--) {
    let fk = f32(k);
    let seed = hash21(vec2f(fk, 4.7));
    let far = 4.5 + fk * 3.2 + 2.0 * seed;
    let across = (hash21(vec2f(fk, 9.2)) - 0.5) * (3.0 + far * 0.9) + sin(u.res_time.w * 0.22 + fk * 2.0) * 1.3;
    let feet = at + ahead * far + right * across;
    if (toward > 0.001) {
      let reach = dot(feet - ro.xz, ahead) / toward;
      if (reach > 0.0 && reach < depth) {
        let spot = ro + rd * reach;
        let height = 1.8;
        let stride = gallop + seed * 3.0;
        let lift = 0.07 * abs(sin(stride * TAU));
        let uv = vec2f(
          dot(spot.xz - feet, right) / (height * info.x) + 0.5,
          1.0 - (spot.y - hill(feet) - lift) / height,
        );
        if (uv.x > 0.0 && uv.x < 1.0 && uv.y > 0.0 && uv.y < 1.0) {
          let frame = i32(pmod(floor(stride * frames), frames));
          let photo = textureSampleLevel(herd, imageSampler, uv, frame, 0.0);
          // Each horse has its own coat: bay, black, or now and then white.
          var coat = mix(vec3f(0.36, 0.18, 0.08), vec3f(0.07, 0.05, 0.05), step(0.5, seed));
          coat = mix(coat, vec3f(0.95, 0.9, 0.82), step(0.78, hash21(vec2f(fk, 1.3))));
          let shade = dot(photo.rgb, vec3f(0.333)) / max(photo.a, 0.001);
          let horse = mix(coat * (0.4 + 1.4 * shade) * warm, haze, 1.0 - exp(-reach * 0.011));
          col = mix(col, horse, photo.a);
        }
      }
    }
  }
  return vec4f(col, 1.0);
}

// The height of the sea at a place, at a time. The large waves come toward the shore.
fn seaHeight(q: vec2f, t: f32) -> f32 {
  var h = 0.24 * sin(q.y * 0.5 + t * 0.9 + sin(q.x * 0.2) * 1.4);
  h += 0.11 * sin(dot(q, vec2f(0.6, 1.1)) * 0.9 + t * 1.3);
  h += 0.05 * sin(dot(q, vec2f(-0.9, 1.7)) * 1.7 + t * 1.9);
  h += 0.06 * (vnoise(q * 1.9 + vec2f(t * 0.4, t * 0.2)) - 0.5);
  return h;
}

// A beach. The shore is the line z = 0: the sea is where z is more, the sand where z is less.
// `eye` is the camera: x along the shore, y its height, z how far it is out to sea.
fn oceanLayer(p: vec2f, eye: vec3f, look: vec3f, dusk: f32, swell: f32) -> vec4f {
  let rd = rayDirection(p, look);
  let sun = sunDirection(dusk);
  let warm = mix(vec3f(1.0), vec3f(1.0, 0.76, 0.64), clamp(dusk, 0.0, 1.0));
  let haze = airColor(0.03, dusk);
  let t = u.res_time.z;
  var col = worldSky(rd, dusk);
  if (rd.y < -0.001) {
    let level = eye.y / -rd.y;
    let ground = eye + rd * level;
    // The edge of the water goes up the sand and back.
    let wash = 0.9 * sin(t * 0.7 + ground.x * 0.15) + 0.35 * sin(t * 1.3 + ground.x * 0.5);
    if (ground.z > wash) {
      var reach = max((eye.y - 0.5 * swell) / -rd.y, 0.05);
      var pos = eye + rd * reach;
      // The waves are flat at the edge of the water and get their full height 6 out to sea.
      var full = 0.0;
      for (var i = 0; i < 30; i++) {
        pos = eye + rd * reach;
        full = smoothstep(0.0, 6.0, pos.z - wash) * swell;
        let d = pos.y - seaHeight(pos.xz, t) * full;
        if (d < 0.01) {
          break;
        }
        reach += max(d * 0.7, 0.015 * reach);
      }
      let e = 0.05 + 0.01 * reach;
      let dx = seaHeight(pos.xz + vec2f(e, 0.0), t) - seaHeight(pos.xz - vec2f(e, 0.0), t);
      let dz = seaHeight(pos.xz + vec2f(0.0, e), t) - seaHeight(pos.xz - vec2f(0.0, e), t);
      let normal = normalize(vec3f(-dx * full, 2.0 * e, -dz * full));
      let mirror = reflect(rd, normal);
      let glance = pow(1.0 - max(dot(normal, -rd), 0.0), 4.0);
      // Green and clear near the sand, dark blue far out.
      let body = mix(vec3f(0.0, 0.15, 0.25), vec3f(0.03, 0.46, 0.46), smoothstep(16.0, 0.0, pos.z - wash));
      var water = mix(body, worldSky(vec3f(mirror.x, abs(mirror.y), mirror.z), dusk), 0.12 + 0.78 * glance) * warm;
      water += mix(vec3f(1.0, 0.92, 0.75), vec3f(1.0, 0.6, 0.35), dusk) * pow(max(dot(mirror, sun), 0.0), 160.0) * 2.5;
      // Foam: on the tops of the waves, and where the water runs up the sand.
      let top = smoothstep(0.1, 0.24, seaHeight(pos.xz, t));
      let lace = vnoise(pos.xz * 5.0 + vec2f(t * 0.5, 0.0)) * vnoise(pos.xz * 13.0 - vec2f(0.0, t));
      let foam = clamp(top * lace * 3.2 * full + smoothstep(1.5, 0.0, pos.z - wash) * (0.35 + lace * 2.2), 0.0, 1.0);
      water = mix(water, vec3f(0.96, 0.98, 1.0) * warm, foam);
      col = mix(water, haze, 1.0 - exp(-reach * 0.009));
    } else {
      // Sand: dry far from the water, wet and like a mirror near it.
      let wet = smoothstep(-3.5, 0.0, ground.z - wash);
      let grain = vnoise(ground.xz * 40.0) * 0.5 + vnoise(ground.xz * 3.0) * 0.5;
      var sand = mix(vec3f(0.88, 0.76, 0.54), vec3f(0.52, 0.42, 0.30), wet) * (0.8 + 0.3 * grain) * warm;
      sand = mix(sand, airColor(-rd.y, dusk), wet * 0.5);
      col = mix(sand, haze, 1.0 - exp(-level * 0.009));
    }
  }
  return vec4f(col, 1.0);
}

// ---------------------------------------------------------------- generated land
// A land that the numbers of `shape` make: seed, peaks, rough, water. No file holds it. `cover` is snow, green.

// About the height of the highest peaks, for `peaks` = 1.
const LAND_HIGH = 150.0;
const LAND_TURN = mat2x2f(0.8, 0.6, -0.6, 0.8);

// Smooth noise with its slope: x is the value (0 to 1), yz is how fast it changes along each axis.
fn slopeNoise(p: vec2f) -> vec3f {
  let i = floor(p);
  let f = fract(p);
  let w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let dw = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  let a = hash21(i);
  let b = hash21(i + vec2f(1.0, 0.0));
  let c = hash21(i + vec2f(0.0, 1.0));
  let d = hash21(i + vec2f(1.0, 1.0));
  let k = a - b - c + d;
  return vec3f(a + (b - a) * w.x + (c - a) * w.y + k * w.x * w.y, dw * vec2f(b - a + k * w.y, c - a + k * w.x));
}

// The height of the land at a place. Each octave adds smaller forms, but less of them where the land is
// already steep. That leaves smooth slopes under sharp ridges, as water does to a mountain.
fn landHeight(q: vec2f, shape: vec4f, octaves: i32) -> f32 {
  var s = q * 0.003 + shape.x * vec2f(1.73, 2.39);
  let gain = mix(0.34, 0.56, clamp(shape.z, 0.0, 1.0));
  var sum = 0.0;
  var amp = 1.0;
  var slope = vec2f(0.0);
  for (var i = 0; i < octaves; i++) {
    let n = slopeNoise(s);
    slope += n.yz;
    sum += amp * n.x / (1.0 + dot(slope, slope));
    amp *= gain;
    s = LAND_TURN * s * 2.0;
  }
  return sum * 0.75 * shape.y * LAND_HIGH;
}

// `at` is the place of the camera on the ground and `eye` its height over the land, or over the water.
fn landLayer(p: vec2f, at: vec2f, eye: f32, look: vec3f, dusk: f32, shape: vec4f, cover: vec2f) -> vec4f {
  let high = max(shape.y, 0.001) * LAND_HIGH;
  let waterY = clamp(shape.w, 0.0, 1.0) * 0.7 * high;
  // The camera goes over the land ahead of it, so it does not fly into a hill.
  let ahead = vec2f(sin(look.x), cos(look.x));
  var ground = max(landHeight(at, shape, 5), landHeight(at + ahead * 9.0, shape, 5));
  ground = max(ground, landHeight(at + ahead * 24.0, shape, 5) - 5.0);
  let ro = vec3f(at.x, max(ground, waterY) + max(eye, 0.3), at.y);
  let rd = rayDirection(p, look);
  let sun = sunDirection(dusk);
  let late = clamp(dusk, 0.0, 1.0);
  let sunLight = mix(vec3f(1.0, 0.96, 0.88), vec3f(1.0, 0.6, 0.38), late);
  let haze = airColor(0.03, dusk);
  let far = 1500.0;

  var t = 0.5;
  var before = 0.5;
  var gap = 0.0;
  var found = false;
  for (var i = 0; i < 96; i++) {
    let pos = ro + rd * t;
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
    var above = before;
    var under = t;
    for (var i = 0; i < 5; i++) {
      let mid = 0.5 * (above + under);
      let pos = ro + rd * mid;
      if (pos.y - landHeight(pos.xz, shape, 6) < 0.0) {
        under = mid;
      } else {
        above = mid;
      }
    }
    t = 0.5 * (above + under);
  }

  var water = false;
  if (rd.y < -0.0005 && shape.w > 0.0) {
    let reach = (waterY - ro.y) / rd.y;
    if (reach > 0.0 && (!found || reach < t)) {
      water = true;
      found = false;
      t = reach;
    }
  }

  var col = worldSky(rd, dusk);
  if (found) {
    let pos = ro + rd * t;
    let e = 0.0025 * t + 0.06;
    let normal = normalize(vec3f(
      landHeight(pos.xz - vec2f(e, 0.0), shape, 8) - landHeight(pos.xz + vec2f(e, 0.0), shape, 8),
      2.0 * e,
      landHeight(pos.xz - vec2f(0.0, e), shape, 8) - landHeight(pos.xz + vec2f(0.0, e), shape, 8),
    ));
    let steep = 1.0 - normal.y;
    let h = pos.y / high;
    let wide = vnoise(pos.xz * 0.03);
    // Small detail near the camera: tufts and stones.
    let close = smoothstep(120.0, 4.0, t);
    let fine = mix(vnoise(pos.xz * 0.6), vnoise(pos.xz * 5.0), 0.5 * close);
    let green = clamp(cover.y, 0.0, 1.0);

    // Layers of stone show on a steep face.
    let strata = mix(0.5, 0.5 + 0.5 * sin(pos.y * 0.33 + wide * 7.0), smoothstep(700.0, 60.0, t));
    let stone = mix(vec3f(0.27, 0.25, 0.24), vec3f(0.47, 0.42, 0.37), fine) * (0.8 + 0.2 * strata);
    let redStone = mix(vec3f(0.55, 0.27, 0.15), vec3f(0.86, 0.56, 0.3), strata);
    let rock = mix(redStone, stone, green);
    let dust = mix(vec3f(0.82, 0.64, 0.4), vec3f(0.7, 0.45, 0.25), wide);
    // Grass, with dark woods on the low slopes and pale grass near the tree line.
    var plants = mix(vec3f(0.06, 0.28, 0.05), vec3f(0.3, 0.6, 0.13), wide * 0.6 + fine * 0.4);
    let woods = smoothstep(0.45, 0.62, vnoise(pos.xz * 0.011 + vec2f(7.0, 3.0))) * smoothstep(0.5, 0.28, h) * smoothstep(0.2, 0.08, steep);
    plants = mix(plants, vec3f(0.02, 0.13, 0.05) * (0.7 + 0.6 * fine), woods);
    plants = mix(plants, vec3f(0.47, 0.47, 0.26), smoothstep(0.35, 0.6, h));
    var surface = mix(dust, plants, green);
    surface = mix(surface, rock, smoothstep(0.1, 0.26, steep + 0.06 * fine));
    if (shape.w > 0.0) {
      surface = mix(vec3f(0.86, 0.77, 0.54), surface, smoothstep(0.2, 2.8, pos.y - waterY));
    }
    let line = clamp(cover.x, 0.0, 1.0) * high * (0.88 + 0.24 * wide);
    let snow = smoothstep(line - 2.0, line + 9.0, pos.y) * smoothstep(0.55, 0.3, steep);
    surface = mix(surface, vec3f(0.92, 0.95, 1.0), snow);

    // A peak between the place and the sun puts it in shade.
    var shade = 1.0;
    var st = 2.0 + 0.012 * t;
    for (var j = 0; j < 10; j++) {
      let sp = pos + sun * st;
      let sd = sp.y - landHeight(sp.xz, shape, 4);
      shade = min(shade, clamp(6.0 * sd / st + 0.5, 0.0, 1.0));
      if (shade < 0.02 || sp.y > high) {
        break;
      }
      st += max(sd, 4.0 + 0.02 * t);
    }
    let direct = clamp(dot(normal, sun), 0.0, 1.0) * shade;
    let sky = airColor(0.7, dusk) * (0.22 + 0.2 * normal.y);
    col = surface * (sunLight * direct * 1.15 + sky + vec3f(0.03));
    col = mix(col, haze, 1.0 - exp(-t * 0.0017));
  }
  if (water) {
    let pos = ro + rd * t;
    let calm = 1.0 / (1.0 + t * 0.012);
    let now = u.res_time.z;
    let ripple = vec2f(
      vnoise(pos.xz * 0.4 + vec2f(now * 0.5, 0.0)) - 0.5,
      vnoise(pos.xz * 0.4 + vec2f(5.2, 1.3 - now * 0.4)) - 0.5,
    ) * 0.16 * calm;
    let normal = normalize(vec3f(ripple.x, 1.0, ripple.y));
    var back = reflect(rd, normal);
    back.y = abs(back.y);
    let mirror = worldSky(back, dusk);
    let facing = 0.04 + 0.96 * pow(1.0 - clamp(dot(-rd, normal), 0.0, 1.0), 5.0);
    let below = waterY - landHeight(pos.xz, shape, 4);
    let deep = mix(vec3f(0.1, 0.45, 0.46), vec3f(0.01, 0.08, 0.2), smoothstep(0.0, 14.0, below));
    col = mix(deep * (0.35 + 0.65 * sun.y) * sunLight, mirror, facing);
    col += sunLight * pow(max(dot(back, sun), 0.0), 260.0) * 2.5;
    // Foam where the water meets the land.
    col = mix(col, vec3f(0.95), 0.55 * smoothstep(0.7, 0.0, below + 0.3 * sin(now * 1.3 + pos.x * 0.4)));
    col = mix(col, haze, 1.0 - exp(-t * 0.0017));
  }
  return vec4f(col, 1.0);
}

// ---------------------------------------------------------------- fractals

// The colours of the palette as a loop: `t` can count up with no end.
fn loopPal(t: f32) -> vec3f {
  return pal(abs(fract(t) * 2.0 - 1.0));
}

// The Mandelbrot set (`julia` = 0) or a Julia set (`julia` = 1, with the number `seed`).
// Each +1 of `zoom` makes it two times as large. `shift` moves the colours.
fn fractalLayer(p: vec2f, centre: vec2f, zoom: f32, turn: f32, seed: vec2f, julia: f32, shift: f32) -> vec4f {
  let q = rot(turn) * p * (1.4 * exp2(-zoom)) + centre;
  var z = q * julia;
  let c = mix(q, seed, julia);
  // A deeper zoom needs more steps to show the edge.
  let most = i32(clamp(80.0 + 14.0 * zoom, 80.0, 280.0));
  var n = 0;
  var near = 1.0e9;
  for (var i = 0; i < most; i++) {
    z = vec2f(z.x * z.x - z.y * z.y, 2.0 * z.x * z.y) + c;
    let size = dot(z, z);
    near = min(near, size);
    if (size > 256.0) {
      break;
    }
    n++;
  }
  if (n >= most) {
    // In the set: dark, with a soft light where the path came near the centre.
    return vec4f(pal(0.0) * (0.25 + 0.5 * sqrt(clamp(near, 0.0, 1.0))), 1.0);
  }
  let steps = f32(n) + 1.0 - log2(0.5 * log2(dot(z, z)));
  let col = loopPal(0.035 * steps + shift) * (0.35 + 0.65 * smoothstep(0.0, 6.0, steps));
  return vec4f(col, 1.0);
}

// The distance to a Mandelbulb, and how near its path came to the centre (for the colour).
fn bulbDistance(pos: vec3f, power: f32) -> vec2f {
  var z = pos;
  var dr = 1.0;
  var r = length(z);
  var near = 1.0e9;
  for (var i = 0; i < 7; i++) {
    r = length(z);
    if (r > 2.0) {
      break;
    }
    near = min(near, r);
    let safe = max(r, 1.0e-5);
    let theta = acos(clamp(z.z / safe, -1.0, 1.0)) * power;
    let phi = atan2(z.y, z.x) * power;
    dr = pow(safe, power - 1.0) * power * dr + 1.0;
    z = pow(safe, power) * vec3f(sin(theta) * cos(phi), sin(theta) * sin(phi), cos(theta)) + pos;
  }
  return vec2f(0.5 * log(max(r, 1.0e-5)) * r / dr, near);
}

// A Mandelbulb: the 3D form of the Mandelbrot set. The camera looks at it from `far` away and goes around
// it with `look` (turn, tilt). The space around it is clear, so a layer below shows.
fn bulbLayer(p: vec2f, power: f32, look: vec2f, far: f32, shift: f32) -> vec4f {
  let ct = cos(look.y);
  let st = sin(look.y);
  let cy = cos(look.x);
  let sy = sin(look.x);
  var rd = normalize(vec3f(p.x, p.y, 2.2));
  rd = vec3f(rd.x, rd.y * ct + rd.z * st, rd.z * ct - rd.y * st);
  rd = vec3f(rd.x * cy + rd.z * sy, rd.y, rd.z * cy - rd.x * sy);
  var ro = vec3f(0.0, 0.0, -max(far, 1.3));
  ro = vec3f(ro.x, ro.y * ct + ro.z * st, ro.z * ct - ro.y * st);
  ro = vec3f(ro.x * cy + ro.z * sy, ro.y, ro.z * cy - ro.x * sy);

  // Only a ray that goes through the ball around the form can meet it.
  let b = dot(ro, rd);
  let inBall = b * b - dot(ro, ro) + 1.44;
  if (inBall < 0.0) {
    return vec4f(0.0);
  }
  let exit = -b + sqrt(inBall);
  var t = max(-b - sqrt(inBall), 0.0);
  var found = false;
  var used = 0.0;
  var near = 0.0;
  for (var i = 0; i < 80; i++) {
    let d = bulbDistance(ro + rd * t, power);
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
    return vec4f(0.0);
  }
  let pos = ro + rd * t;
  let e = vec2f(1.0, -1.0) * 0.0015 * max(t, 0.4);
  let normal = normalize(
    e.xyy * bulbDistance(pos + e.xyy, power).x + e.yyx * bulbDistance(pos + e.yyx, power).x +
    e.yxy * bulbDistance(pos + e.yxy, power).x + e.xxx * bulbDistance(pos + e.xxx, power).x,
  );
  // The light is over the left shoulder of the camera.
  let lamp = normalize(-rd + vec3f(-0.5 * cy, 0.7, 0.5 * sy));
  let hollow = clamp(1.0 - used / 60.0, 0.0, 1.0);
  var col = loopPal(near * 1.3 + shift) * (0.25 + 0.95 * clamp(dot(normal, lamp), 0.0, 1.0)) * (0.35 + 0.65 * hollow);
  col += u.col3.rgb * 0.5 * pow(1.0 - clamp(dot(normal, -rd), 0.0, 1.0), 3.0) * hollow;
  return vec4f(col, 1.0);
}

// The distance to a Menger sponge that has no end: each cube has holes, and each part of it has smaller holes.
fn spongeDistance(q: vec3f) -> vec2f {
  var d = -1.0e9;
  var s = 1.0;
  var level = 0.0;
  for (var m = 0; m < 4; m++) {
    let a = (q * s - 2.0 * floor(q * s / 2.0)) - vec3f(1.0);
    s *= 3.0;
    let r = abs(vec3f(1.0) - 3.0 * abs(a));
    let c = (min(max(r.x, r.y), min(max(r.y, r.z), max(r.z, r.x))) - 1.0) / s;
    if (c > d) {
      d = c;
      level = f32(m);
    }
  }
  return vec2f(d, level);
}

// A flight through the sponge, along one of its long holes. `twist` turns the hole around the line of flight.
fn spongeLayer(p: vec2f, forward: f32, look: vec3f, twist: f32, shift: f32) -> vec4f {
  // The long holes are at each even number of x and y.
  let ro = vec3f(0.0, 0.0, forward);
  let rd = rayDirection(p, look);
  var t = 0.02;
  var found = false;
  var used = 0.0;
  var level = 0.0;
  var glow = 0.0;
  for (var i = 0; i < 90; i++) {
    var pos = ro + rd * t;
    pos = vec3f(rot(twist * (pos.z - ro.z)) * pos.xy, pos.z);
    let d = spongeDistance(pos);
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
  let dark = pal(0.0) * 0.12;
  var col = dark;
  if (found) {
    let pos = ro + rd * t;
    let hollow = clamp(1.0 - used / 70.0, 0.0, 1.0);
    let body = loopPal(level * 0.21 + pos.z * 0.035 + shift);
    col = mix(body * (0.2 + 0.9 * hollow), dark, 1.0 - exp(-t * 0.16));
  }
  // Light collects along each edge that the ray goes near.
  col += u.col2.rgb * glow * exp(-t * 0.05);
  return vec4f(col, 1.0);
}

// ---------------------------------------------------------------- Procedural layers
// Premultiplied RGBA layers that stack cleanly with `over(under, top)`.

// Deterministic hash-seeded GPU particle swarm with depth parallax and soft radial glow.
fn particlesLayer(
  p: vec2f, count: f32, speed: f32, radius: f32, spread: f32, drift: f32, glow: f32, seedVal: f32,
) -> vec4f {
  let n = i32(clamp(floor(count + 0.5), 1.0, 96.0));
  let baseRadius = clamp(radius, 0.002, 0.35);
  let span = clamp(spread, 0.05, 4.0);
  let glowAmt = max(glow, 0.0);
  let t = u.res_time.z * speed;
  let aspect = max(u.res_time.x / max(u.res_time.y, 1.0), 0.5);
  let spanX = span * aspect;
  let spanY = span * 1.15;
  let sOff = vec2f(seedVal * 13.37, seedVal * 7.91);

  var accCol = vec3f(0.0);
  var accAlpha = 0.0;
  for (var i = 0; i < n; i++) {
    let fi = f32(i);
    let h1 = hash22(vec2f(fi * 1.13 + 0.7, 3.17) + sOff);
    let h2 = hash22(vec2f(fi * 2.41 + 5.9, 11.3) + sOff);
    let depth = mix(0.25, 1.0, h1.x);
    let sway = sin(t * (0.45 + 0.7 * h2.x) + h2.y * TAU) * drift * 0.45 * depth;
    let rawX = (h1.y * 2.0 - 1.0) * spanX + sway;
    let rawY = fract(h2.x + t * (0.08 + 0.16 * depth) + cos(t * 0.35 + fi) * 0.03 * drift) * 2.0 - 1.0;
    let pos = vec2f(pmod(rawX + spanX, max(spanX * 2.0, 0.1)) - spanX, rawY * spanY);
    let pr = max(baseRadius * (0.45 + 0.85 * depth) * (1.0 + 0.22 * u.hits.x), 0.0015);
    let d = length(p - pos);
    let core = 1.0 - smoothstep(pr * 0.15, pr, d);
    let halo = exp(-d / max(pr * 2.2, 0.003)) * glowAmt;
    let blink = 0.7 + 0.3 * sin(u.res_time.z * (1.5 + 2.5 * h2.y) + h1.y * TAU);
    let tintCol = mix(pal(mix(0.45, 0.95, h2.y)), u.col3.rgb, core * 0.55);
    let depthW = 0.35 + 0.65 * depth;
    accCol += tintCol * (core * 0.85 + halo * 0.35) * depthW * blink;
    accAlpha += (core * 0.75 + halo * 0.18) * (0.4 + 0.6 * depth) * blink;
  }
  let alpha = clamp(1.0 - exp(-accAlpha), 0.0, 1.0);
  let outCol = accCol / (vec3f(1.0) + accCol * 0.15);
  return vec4f(outCol, alpha);
}

// Multi-plane volumetric parallax starfield with optional radial hyper-warp streaks.
fn starsLayer(p: vec2f, density: f32, speed: f32, twinkle: f32, warpAmt: f32, seedVal: f32) -> vec4f {
  let dens = clamp(density, 0.05, 4.0);
  let tw = clamp(twinkle, 0.0, 2.0);
  let warpVal = clamp(warpAmt, 0.0, 2.0);
  let t = u.res_time.z * speed;
  let sOff = vec2f(seedVal * 19.73, seedVal * 31.17);
  let spawnChance = clamp(0.26 + 0.16 * dens, 0.1, 0.92);

  var accCol = vec3f(0.0);
  var accAlpha = 0.0;
  for (var k = 0; k < 4; k++) {
    let fk = f32(k);
    let phase = fract(fk * 0.25 + 0.15 - t * 0.18);
    let life = smoothstep(0.0, 0.16, phase) * (1.0 - smoothstep(0.68, 1.0, phase));
    let planeScale = mix(1.6, 10.5, phase) * (0.72 + 0.52 * dens);
    let planeShift = vec2f(fk * 17.3, fk * 9.7) + sOff;
    let g = p * planeScale + planeShift;
    let cell = floor(g);
    let local = fract(g) - vec2f(0.5);

    for (var oy = -1; oy <= 1; oy++) {
      for (var ox = -1; ox <= 1; ox++) {
        let cellOff = vec2f(f32(ox), f32(oy));
        let id = cell + cellOff;
        let h = hash22(id + vec2f(fk * 41.3, 13.7));
        if (h.x > spawnChance) {
          continue;
        }
        let h2 = hash22(id + vec2f(7.1, fk * 29.1));
        let starPos = cellOff + (h2 - vec2f(0.5)) * 0.68;
        let starWorld = id + vec2f(0.5) + (h2 - vec2f(0.5)) * 0.68 - planeShift;
        let worldLen = length(starWorld);
        let radialDir = select(vec2f(1.0, 0.0), starWorld / max(worldLen, 1.0e-4), worldLen > 1.0e-4);
        let streak = min(warpVal * (0.22 + 0.45 * worldLen / max(planeScale, 1.0)) * (1.15 - 0.5 * phase), 1.35);
        let tailPos = starPos - radialDir * streak;
        let d = sdSeg(local, starPos, tailPos);

        let starR = mix(0.032, 0.095, h.y) * (1.15 - 0.45 * phase);
        let core = 1.0 - smoothstep(starR * 0.15, starR, d);
        let halo = exp(-d / max(starR * 2.1, 0.008)) * 0.35;
        let shimmer = max(0.0, 1.0 - tw * 0.45 + tw * 0.45 * sin(u.res_time.z * (2.0 + 4.5 * h.y) + h2.x * TAU));
        let sparkle = 1.0 + 0.35 * u.hits.z + 0.45 * u.hits.w;
        let starCol = mix(pal(mix(0.55, 1.0, h.y)), u.col3.rgb, core * 0.65);
        let strength = (core + halo) * life * shimmer * sparkle;
        accCol += starCol * strength;
        accAlpha += (core * 0.85 + halo * 0.22) * life * shimmer;
      }
    }
  }

  // Extra radial hyper-warp light streaks when `:warp` is active.
  if (warpVal > 0.01) {
    let r = length(p);
    let ang = atan2(p.y, p.x);
    let sectors = floor(36.0 + 28.0 * dens);
    let sectorCoord = (ang / TAU + 0.5) * sectors;
    let sectorId = floor(sectorCoord);
    let sectorFrac = abs(fract(sectorCoord) - 0.5);
    let sh = hash22(vec2f(sectorId, 53.1) + sOff);
    let radialPhase = fract(log(max(r, 0.02)) * 1.4 - t * (1.2 + 1.4 * sh.x) + sh.y);
    let streakMask = (1.0 - smoothstep(0.015, 0.18, sectorFrac)) * smoothstep(0.45, 0.98, radialPhase) * smoothstep(0.05, 0.32, r);
    let warpGain = smoothstep(0.01, 0.5, warpVal) * warpVal * 0.75 * (0.6 + 0.4 * sh.x);
    let streakCol = mix(pal(mix(0.6, 1.0, sh.y)), u.col3.rgb, 0.55);
    accCol += streakCol * streakMask * warpGain;
    accAlpha += streakMask * warpGain * 0.55;
  }

  let alpha = clamp(1.0 - exp(-accAlpha), 0.0, 1.0);
  let outCol = accCol / (vec3f(1.0) + accCol * 0.14);
  return vec4f(outCol, alpha);
}

// Flowing multi-strand harmonic light ribbons reactive to time and audio.
fn ribbonsLayer(p: vec2f, count: f32, amp: f32, freq: f32, speed: f32, width: f32, glow: f32) -> vec4f {
  let n = i32(clamp(floor(count + 0.5), 1.0, 12.0));
  let w = clamp(width, 0.002, 0.25);
  let glowAmt = max(glow, 0.0);
  let t = u.res_time.z * speed;
  let denom = max(f32(n - 1), 1.0);

  var accCol = vec3f(0.0);
  var accAlpha = 0.0;
  for (var i = 0; i < n; i++) {
    let fi = f32(i);
    let uIdx = select(0.5, fi / denom, n > 1);
    let baseY = (uIdx - 0.5) * 0.6;
    let ph = fi * 1.17 + t * (0.85 + 0.22 * fi);
    let k1 = freq * (0.85 + 0.18 * uIdx);
    let wave1 = sin(p.x * k1 + ph);
    let wave2 = 0.42 * sin(p.x * k1 * 1.87 - ph * 1.35 + fi * 2.1);
    let wave3 = 0.18 * cos(p.x * k1 * 3.1 + t * 1.9 + fi);
    let reactiveAmp = amp * (1.0 + 0.22 * u.levels.x + 0.18 * u.tones.y);
    let yCurve = baseY + reactiveAmp * (wave1 + wave2 + wave3) * 0.65;

    let dWave1 = k1 * cos(p.x * k1 + ph);
    let dWave2 = 0.42 * k1 * 1.87 * cos(p.x * k1 * 1.87 - ph * 1.35 + fi * 2.1);
    let dWave3 = -0.18 * k1 * 3.1 * sin(p.x * k1 * 3.1 + t * 1.9 + fi);
    let slope = reactiveAmp * (dWave1 + dWave2 + dWave3) * 0.65;
    let dist = abs(p.y - yCurve) / sqrt(1.0 + slope * slope);

    let core = 1.0 - smoothstep(w * 0.18, w, dist);
    let aura = exp(-dist / max(w * 3.2, 0.006)) * glowAmt;
    let shimmer = 0.72 + 0.28 * sin(p.x * 3.0 - t * 2.4 + fi * 1.7);
    let palPos = fract(uIdx * 0.7 + 0.2 + 0.12 * sin(p.x * 0.9 + t * 0.4));
    let strandCol = mix(pal(mix(0.3, 0.9, palPos)), u.col3.rgb, core * 0.45);
    accCol += strandCol * (core * 0.9 + aura * 0.36) * shimmer;
    accAlpha += (core * 0.8 + aura * 0.2) * shimmer;
  }
  let alpha = clamp(1.0 - exp(-accAlpha), 0.0, 1.0);
  let outCol = accCol / (vec3f(1.0) + accCol * 0.18);
  return vec4f(outCol, alpha);
}

// Perspective synthwave horizon laser grid with analytical anti-aliasing and horizon glow.
fn gridLayer(p: vec2f, scale: f32, tilt: f32, speed: f32, glow: f32, width: f32) -> vec4f {
  let sc = clamp(scale, 0.25, 48.0);
  let pitchTilt = clamp(tilt, 0.08, 1.45);
  let glowAmt = max(glow, 0.0);
  let lineW = clamp(width, 0.002, 0.35);
  let t = u.res_time.z * speed;
  let horizonY = mix(0.35, -0.35, clamp((pitchTilt - 0.08) / 1.37, 0.0, 1.0));
  let horizonBase = glowAmt * (0.55 + 0.35 * u.hits.x + 0.2 * u.levels.y);

  if (p.y >= horizonY) {
    let aboveDist = max(p.y - horizonY, 0.0);
    let skyGlow = exp(-aboveDist * 11.0) * horizonBase;
    let skyAlpha = clamp(skyGlow * 0.55, 0.0, 0.85);
    let skyCol = mix(u.col2.rgb, u.col3.rgb, exp(-aboveDist * 22.0)) * skyGlow;
    return vec4f(skyCol, skyAlpha);
  }

  let dy = max(horizonY - p.y, 1.0e-4);
  let persp = mix(0.55, 1.65, clamp(pitchTilt, 0.0, 1.0));
  let gridScale = persp * sc * 0.25;
  let z = persp / dy;
  let gx = (p.x / dy) * gridScale;
  let gz = z * sc * 0.25 + t * 1.8;

  let pxStep = 2.0 / max(u.res_time.y, 1.0);
  let fwX = max((gridScale / dy) * pxStep * (1.0 + abs(p.x) / dy), 0.001);
  let fwZ = max((gridScale / (dy * dy)) * pxStep, 0.001);

  let distX = abs(fract(gx + 0.5) - 0.5);
  let distZ = abs(fract(gz + 0.5) - 0.5);
  let halfW = lineW * 0.5;
  let aaX = max(fwX * 1.35, 0.002);
  let aaZ = max(fwZ * 1.35, 0.002);
  let lineX = (1.0 - smoothstep(halfW, halfW + aaX, distX)) * (1.0 - smoothstep(0.12, 0.65, fwX));
  let lineZ = (1.0 - smoothstep(halfW, halfW + aaZ, distZ)) * (1.0 - smoothstep(0.12, 0.65, fwZ));
  let gridLine = max(lineX, lineZ);

  let haloX = exp(-distX / max(lineW * 2.4 + fwX, 0.01)) * (1.0 - smoothstep(0.18, 0.75, fwX));
  let haloZ = exp(-distZ / max(lineW * 2.4 + fwZ, 0.01)) * (1.0 - smoothstep(0.18, 0.75, fwZ));
  let lineHalo = max(haloX, haloZ) * glowAmt * 0.45;

  let distFade = exp(-z * 0.075);
  let horizonBand = exp(-dy * 14.0) * horizonBase;
  let horizonCol = mix(u.col2.rgb, u.col3.rgb, exp(-dy * 22.0)) * horizonBand;
  let beatWave = 0.78 + 0.22 * sin(gz * 0.75 - u.beat.x * TAU) + 0.25 * u.hits.x;
  let laserCol = mix(pal(0.68), u.col3.rgb, clamp(gridLine * 0.7 + horizonBand * 0.3, 0.0, 1.0));
  let floorGlaze = smoothstep(0.0, 0.25, dy) * distFade;
  let floorCol = pal(0.08) * 0.22 * floorGlaze;
  let energy = (gridLine * 1.15 + lineHalo) * distFade * beatWave;
  let col = floorCol + laserCol * energy + horizonCol;
  let alpha = clamp(max(gridLine * distFade, lineHalo * distFade * 0.65) + horizonBand * 0.55 + 0.16 * floorGlaze, 0.0, 1.0);
  return vec4f(col, alpha);
}

// ---------------------------------------------------------------- Post-FX helpers
// Composable per-layer post-FX primitives (layer/bloom@1, layer/aberration@1, layer/vignette@1, layer/grade@1, layer/strobe@1).

fn bloomExtract(c: vec3f, threshold: f32) -> vec3f {
  let luma = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  let thr = max(threshold, 0.0);
  let knee = max(thr * 0.25, 0.05);
  let contrib = smoothstep(max(thr - knee, 0.0), thr + knee, luma);
  return c * contrib;
}

fn fxVignette(c: vec4f, p: vec2f, amount: f32, softness: f32) -> vec4f {
  let amt = clamp(amount, 0.0, 1.0);
  let soft = clamp(softness, 0.05, 2.0);
  let dist = length(p);
  let inner = max(1.0 - soft * 0.85, 0.0);
  let outer = inner + soft * 1.35 + 0.05;
  let mask = 1.0 - amt * smoothstep(inner, outer, dist);
  return vec4f(c.rgb * mask, c.a);
}

fn fxGrade(c: vec4f, contrast: f32, saturation: f32, lift: f32, gamma: f32, gain: f32) -> vec4f {
  let invA = 1.0 / max(c.a, 1.0e-4);
  var col = select(vec3f(0.0), c.rgb * invA, c.a > 1.0e-4);
  col = max(col * max(gain, 0.0) + vec3f(lift), vec3f(0.0));
  let gPow = 1.0 / max(gamma, 0.05);
  col = pow(col, vec3f(gPow));
  col = max((col - vec3f(0.5)) * max(contrast, 0.0) + vec3f(0.5), vec3f(0.0));
  let luma = dot(col, vec3f(0.2126, 0.7152, 0.0722));
  col = max(mix(vec3f(luma), col, max(saturation, 0.0)), vec3f(0.0));
  return vec4f(col * c.a, c.a);
}

fn fxStrobe(c: vec4f, amount: f32, rate: f32) -> vec4f {
  let amt = clamp(amount, 0.0, 1.0);
  let hz = max(rate, 0.0);
  let pulse = step(0.5, fract(u.res_time.w * hz));
  let flashCol = u.col3.rgb * 1.25 * c.a;
  let outRgb = mix(c.rgb, max(c.rgb, flashCol), amt * pulse);
  return vec4f(outRgb, c.a);
}
