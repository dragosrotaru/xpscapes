// The last step of each picture: the camera, the hits, the light and the display curve.
// `root` is the picture of the show. `compilePictureGlsl` writes it.

out vec4 outColor;

void main() {
  vec2 res = u.res_time.xy;
  // Convert WebGL 2 bottom-left `gl_FragCoord` to WebGPU top-left `frag` for grain and trail warp parity.
  vec2 frag = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);
  vec2 p = (gl_FragCoord.xy - 0.5 * res) / res.y * 2.0;
  vec2 screen = p;
  float t = u.res_time.z;
  float real = u.res_time.w;
  float kick = u.hits.x;
  float warp = u.look.z;
  // The colour control: 0.5 is the usual picture. Above it the colours get deeper and the contrast goes up.
  float punch = clamp((u.look.y - 0.5) * 2.0, 0.0, 1.0);
  float rise = u.fx.z;
  float drop = u.fx.w;

  // The camera. It pushes in on each kick. In a rise it moves in and shakes. On the drop it jumps back.
  // With the warp control at 0 the camera is still, so a text over the picture is easy to read.
  p *= 1.0 - (0.07 * kick + 0.12 * rise) * warp * 1.3 + 0.14 * drop * min(warp * 4.0, 1.0);
  p = rot((0.03 * sin(t * 0.21) + 0.035 * kick * sin(real * 0.7)) * warp * 1.3) * p;
  p += rise * rise * 0.014 * min(warp * 4.0, 1.0) * vec2(sin(real * 61.0), cos(real * 53.0));

  vec3 col = root(p);
  // On a hit the red light comes apart from the other colours, from the centre out.
  float split = 0.02 * kick * u.look.w + 0.04 * drop + 0.008 * rise;
  if (split > 0.002) {
    col.r = root(p * (1.0 - split)).r;
  }

  col *= 1.0 + u.look.w * kick * 1.1;
  col += u.col2.rgb * u.hits.y * 0.07;
  // The rise: brighter, with a fast flicker. The drop: a flash, and a ring of light that leaves the centre.
  col *= 1.0 + rise * (0.5 - 0.45 * step(0.5, fract(real * 8.0)));
  float shock = exp(-abs(length(screen) - (1.0 - drop) * 2.8) * 5.0) * drop;
  col += u.col3.rgb * (drop * drop * 0.9 + shock * 1.3);
  col *= 0.2 + u.look.x * 0.95;
  // Deeper colour, and dark corners.
  float grey = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = max(mix(vec3(grey), col, 1.3 + 0.9 * punch), vec3(0.0));
  col *= 1.0 - 0.6 * smoothstep(0.45, 1.85, length(screen));

  float strobe = u.fx.x * step(0.5, fract(u.res_time.w * 11.0));
  col = mix(col, u.col3.rgb * 1.2, strobe);
  col *= 1.0 - u.fx.y;

  // Soft limit, then the display curve, then a little grain against colour bands.
  col = col / (vec3(1.0) + col * mix(0.45, 0.1, punch));
  col = clamp(pow(max(col, vec3(0.0)), vec3(1.0 / 2.2)), vec3(0.0), vec3(1.0));
  col = mix(col, col * col * (vec3(3.0) - 2.0 * col), 0.75 * punch);
  col += vec3((hash21(frag + vec2(u.res_time.w)) - 0.5) / 255.0);

  // The last frame stays under the new one: trails, and the change from one scene to the next.
  // At a change the old picture melts, flies toward us or turns away, by the kind of the change.
  float change = u.change.x;
  int kind = int(u.change.y + 0.5);
  float stay = clamp(max(u.trail.x, change * 0.94), 0.0, 0.985);
  if (stay > 0.004) {
    float melt = u.trail.y;
    float grow = u.trail.z;
    float turn = u.trail.w;
    if (kind == 1) { melt += change * 1.6; }
    if (kind == 2) { grow += change * 0.07; }
    if (kind == 3) { turn += change * 0.09; grow += change * 0.02; }
    vec2 q = (frag / res - vec2(0.5)) * vec2(res.x / res.y, 1.0);
    q = rot(turn) * q / max(1.0 + grow, 0.2);
    q += melt * 0.012 * (vec2(vnoise(q * 3.0 + vec2(real * 0.3, 0.0)), vnoise(q * 3.0 + vec2(7.0, -real * 0.3))) - vec2(0.5));
    vec2 uv = q / vec2(res.x / res.y, 1.0) + vec2(0.5);
    // `lastFrame` lives in a WebGL 2 offscreen FBO whose origin (0, 0) is bottom-left.
    vec3 old = textureLod(lastFrame, vec2(uv.x, 1.0 - uv.y), 0.0).rgb;
    col = mix(col, old, stay);
  }
  outColor = vec4(col, 1.0);
}
