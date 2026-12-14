// The last step of each picture: the camera, the hits, the light and the display curve.
// `root` is the picture of the show. [[../lisp/compile.ts]] writes it.

@fragment
fn fs(@builtin(position) frag: vec4f) -> @location(0) vec4f {
  let res = u.res_time.xy;
  var p = (frag.xy - 0.5 * res) / res.y * 2.0;
  p.y = -p.y;
  let screen = p;
  let t = u.res_time.z;
  let real = u.res_time.w;
  let kick = u.hits.x;
  let warp = u.look.z;
  // The colour control: 0.5 is the usual picture. Above it the colours get deeper and the contrast goes up.
  let punch = clamp((u.look.y - 0.5) * 2.0, 0.0, 1.0);
  let rise = u.fx.z;
  let drop = u.fx.w;

  // The camera. It pushes in on each kick. In a rise it moves in and shakes. On the drop it jumps back.
  // With the warp control at 0 the camera is still, so a text over the picture is easy to read.
  p *= 1.0 - (0.07 * kick + 0.12 * rise) * warp * 1.3 + 0.14 * drop * min(warp * 4.0, 1.0);
  p = rot((0.03 * sin(t * 0.21) + 0.035 * kick * sin(real * 0.7)) * warp * 1.3) * p;
  p += rise * rise * 0.014 * min(warp * 4.0, 1.0) * vec2f(sin(real * 61.0), cos(real * 53.0));

  var col = root(p);
  // On a hit the red light comes apart from the other colours, from the centre out.
  let split = 0.02 * kick * u.look.w + 0.04 * drop + 0.008 * rise;
  if (split > 0.002) {
    col.r = root(p * (1.0 - split)).r;
  }

  col *= 1.0 + u.look.w * kick * 1.1;
  col += u.col2.rgb * u.hits.y * 0.07;
  // The rise: brighter, with a fast flicker. The drop: a flash, and a ring of light that leaves the centre.
  col *= 1.0 + rise * (0.5 - 0.45 * step(0.5, fract(real * 8.0)));
  let shock = exp(-abs(length(screen) - (1.0 - drop) * 2.8) * 5.0) * drop;
  col += u.col3.rgb * (drop * drop * 0.9 + shock * 1.3);
  col *= 0.2 + u.look.x * 0.95;
  // Deeper colour, and dark corners.
  let grey = dot(col, vec3f(0.2126, 0.7152, 0.0722));
  col = max(mix(vec3f(grey), col, 1.3 + 0.9 * punch), vec3f(0.0));
  col *= 1.0 - 0.6 * smoothstep(0.45, 1.85, length(screen));

  let strobe = u.fx.x * step(0.5, fract(u.res_time.w * 11.0));
  col = mix(col, u.col3.rgb * 1.2, strobe);
  col *= 1.0 - u.fx.y;

  // Soft limit, then the display curve, then a little grain against colour bands.
  col = col / (vec3f(1.0) + col * mix(0.45, 0.1, punch));
  col = clamp(pow(max(col, vec3f(0.0)), vec3f(1.0 / 2.2)), vec3f(0.0), vec3f(1.0));
  col = mix(col, col * col * (vec3f(3.0) - 2.0 * col), 0.75 * punch);
  col += vec3f((hash21(frag.xy + vec2f(u.res_time.w)) - 0.5) / 255.0);

  // The last frame stays under the new one: trails, and the change from one scene to the next.
  // At a change the old picture melts, flies toward us or turns away, by the kind of the change.
  let change = u.change.x;
  let kind = i32(u.change.y + 0.5);
  let stay = clamp(max(u.trail.x, change * 0.94), 0.0, 0.985);
  if (stay > 0.004) {
    var melt = u.trail.y;
    var grow = u.trail.z;
    var turn = u.trail.w;
    if (kind == 1) { melt += change * 1.6; }
    if (kind == 2) { grow += change * 0.07; }
    if (kind == 3) { turn += change * 0.09; grow += change * 0.02; }
    var q = (frag.xy / res - vec2f(0.5)) * vec2f(res.x / res.y, 1.0);
    q = rot(turn) * q / max(1.0 + grow, 0.2);
    q += melt * 0.012 * (vec2f(vnoise(q * 3.0 + vec2f(real * 0.3, 0.0)), vnoise(q * 3.0 + vec2f(7.0, -real * 0.3))) - vec2f(0.5));
    let old = textureSampleLevel(lastFrame, imageSampler, q / vec2f(res.x / res.y, 1.0) + vec2f(0.5), 0.0).rgb;
    col = mix(col, old, stay);
  }
  return vec4f(col, 1.0);
}
