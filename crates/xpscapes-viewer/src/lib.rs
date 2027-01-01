//! Pillar 2 — Pure read-only `.scape` playback and benchmark runtime.
//!
//! Provides trait boundaries (`RenderBackend`, `AudioBackend`) ready for native `wgpu`/`cpal`,
//! plus a built-in deterministic `HeadlessBackend` that evaluates Pal Lisp v2 scenes and renders
//! RGBA pixel buffers without a GPU or display.

use std::collections::BTreeMap;
use std::f64::consts::TAU;
use std::fmt;
use std::path::Path;
use std::time::Instant;

use xpscapes_core::archive::{pack_scape_dir, unpack_scape};
use xpscapes_core::eval::{eval_pal, parse_define_word, EvalContext, EvalValue};
use xpscapes_core::header::{inspect_scape_files, ScapeInventory};
use xpscapes_core::pal::{parse_pal, split_arguments, PalExpr};
use xpscapes_protocol::sha256::{sha256, to_hex};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerError(pub String);

impl fmt::Display for ViewerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ViewerError {}

/// External audio/MIDI/control inputs injected per frame.
#[derive(Debug, Clone, Default)]
pub struct SignalInput {
    pub audio_rms: f64,
    pub audio_bass: f64,
    pub audio_mid: f64,
    pub audio_high: f64,
    pub midi_cc: BTreeMap<u8, f64>,
    pub overrides: BTreeMap<String, f64>,
}

/// Live signal bus state shared between Pal evaluator, visual renderer, and audio DSP.
#[derive(Debug, Clone)]
pub struct SignalBus {
    pub time_sec: f64,
    pub dt_sec: f64,
    pub bars: f64,
    pub tempo_bpm: f64,
    pub audio_rms: f64,
    pub audio_bass: f64,
    pub audio_mid: f64,
    pub audio_high: f64,
    pub midi_cc: [f32; 128],
    pub controls: BTreeMap<String, f64>,
}

impl Default for SignalBus {
    fn default() -> Self {
        Self {
            time_sec: 0.0,
            dt_sec: 1.0 / 60.0,
            bars: 0.0,
            tempo_bpm: 120.0,
            audio_rms: 0.0,
            audio_bass: 0.0,
            audio_mid: 0.0,
            audio_high: 0.0,
            midi_cc: [0.0; 128],
            controls: BTreeMap::new(),
        }
    }
}

/// Evaluated per-frame visual uniforms extracted from the active Pal scene tree.
#[derive(Debug, Clone, PartialEq)]
pub struct SceneUniforms {
    pub time_sec: f64,
    pub bars: f64,
    pub panels: f64,
    pub eye: f64,
    pub glow: f64,
    pub mist: f64,
    pub energy: f64,
    pub custom: BTreeMap<String, f64>,
}

impl Default for SceneUniforms {
    fn default() -> Self {
        Self {
            time_sec: 0.0,
            bars: 0.0,
            panels: 12.0,
            eye: 0.2,
            glow: 0.5,
            mist: 0.25,
            energy: 0.5,
            custom: BTreeMap::new(),
        }
    }
}

/// Trait boundary for visual rendering backends (implemented by `HeadlessBackend`, future `wgpu`).
pub trait RenderBackend {
    fn resize(&mut self, width: u32, height: u32) -> Result<(), ViewerError>;
    fn dimensions(&self) -> (u32, u32);
    fn render_frame(&mut self, uniforms: &SceneUniforms) -> Result<(), ViewerError>;
    fn frame_buffer(&self) -> Option<&[u8]>;
}

/// Trait boundary for audio synthesis backends (implemented by `HeadlessAudioBackend`, future `cpal`).
pub trait AudioBackend {
    fn sample_rate(&self) -> u32;
    fn process_block(&mut self, signals: &SignalBus, interleaved_stereo: &mut [f32]);
}

/// Deterministic software RGBA frame renderer (zero GPU, zero display).
#[derive(Debug, Clone)]
pub struct HeadlessBackend {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

impl HeadlessBackend {
    pub fn new(width: u32, height: u32) -> Result<Self, ViewerError> {
        let mut backend = Self {
            width: 0,
            height: 0,
            rgba: Vec::new(),
        };
        backend.resize(width, height)?;
        Ok(backend)
    }
}

impl RenderBackend for HeadlessBackend {
    fn resize(&mut self, width: u32, height: u32) -> Result<(), ViewerError> {
        if width == 0 || height == 0 || width > 4096 || height > 4096 {
            return Err(ViewerError(
                "Viewport dimensions must be between 1x1 and 4096x4096.".into(),
            ));
        }
        let len = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| ViewerError("Frame buffer size overflow.".into()))?;
        self.width = width;
        self.height = height;
        self.rgba.resize(len, 0);
        Ok(())
    }

    fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    fn render_frame(&mut self, uniforms: &SceneUniforms) -> Result<(), ViewerError> {
        let w = self.width as usize;
        let h = self.height as usize;
        let inv_w = 2.0 / (w as f32);
        let inv_h = 2.0 / (h as f32);
        let aspect = (w as f32) / (h as f32);

        let panels = (uniforms.panels as f32).clamp(3.0, 64.0);
        let eye = (uniforms.eye as f32).clamp(0.02, 0.9);
        let glow = (uniforms.glow as f32).clamp(0.0, 2.0);
        let mist = (uniforms.mist as f32).clamp(0.0, 2.0);
        let phase = (uniforms.bars * 0.5) as f32;

        for y in 0..h {
            let ny = (y as f32 + 0.5) * inv_h - 1.0;
            let row_off = y * w * 4;
            for x in 0..w {
                let nx = ((x as f32 + 0.5) * inv_w - 1.0) * aspect;
                let r = (nx * nx + ny * ny).sqrt();
                let theta = ny.atan2(nx);

                // Oculus aperture + radial panels
                let panel_wave = 0.5 + 0.5 * (theta * panels + phase).cos();
                let oculus = if r < eye {
                    0.95 * (1.0 - r / eye)
                } else {
                    (1.0 / (1.0 + (r - eye) * 4.0)) * (0.4 + 0.6 * panel_wave)
                };

                // Glowing concentric rings
                let ring_wave = (0.5 + 0.5 * ((r * 14.0 - phase * 3.0).sin())).powi(2);
                let ring_val = ring_wave * glow * (-r * 1.4).exp();

                // Atmospheric mist gradient
                let mist_val = mist * (0.35 + 0.65 * (0.5 + 0.5 * (nx * 2.0 + phase).sin()))
                    * (1.0 - (r * 0.45).min(1.0));

                let red = (0.06 + oculus * 0.90 + ring_val * 0.85 + mist_val * 0.25).clamp(0.0, 1.0);
                let green =
                    (0.08 + oculus * 0.62 + ring_val * 0.55 + mist_val * 0.40).clamp(0.0, 1.0);
                let blue =
                    (0.14 + oculus * 0.35 + ring_val * 0.95 + mist_val * 0.65).clamp(0.0, 1.0);

                let px = row_off + x * 4;
                self.rgba[px] = (red * 255.0) as u8;
                self.rgba[px + 1] = (green * 255.0) as u8;
                self.rgba[px + 2] = (blue * 255.0) as u8;
                self.rgba[px + 3] = 255;
            }
        }
        Ok(())
    }

    fn frame_buffer(&self) -> Option<&[u8]> {
        Some(&self.rgba)
    }
}

/// Deterministic headless stereo DSP synthesizer matching basic Pal `synth` voices.
#[derive(Debug, Clone)]
pub struct HeadlessAudioBackend {
    sample_rate: u32,
    phase: f64,
}

impl HeadlessAudioBackend {
    pub fn new(sample_rate: u32) -> Self {
        Self {
            sample_rate: sample_rate.max(8_000),
            phase: 0.0,
        }
    }
}

impl AudioBackend for HeadlessAudioBackend {
    fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    fn process_block(&mut self, signals: &SignalBus, interleaved_stereo: &mut [f32]) {
        let glow = signals
            .controls
            .get("control/glow")
            .copied()
            .unwrap_or(0.5)
            .clamp(0.0, 1.0);
        let freq = 220.0 * (1.0 + 0.5 * glow);
        let dp = freq / (self.sample_rate as f64);

        for frame in interleaved_stereo.chunks_exact_mut(2) {
            let tri = 1.0 - 4.0 * ((self.phase + 0.25).fract() - 0.5).abs();
            let overtone = (TAU * self.phase * 2.0).sin() * glow;
            let sample = (0.35 * (0.8 * tri + 0.2 * overtone)) as f32;
            frame[0] = sample;
            frame[1] = sample;
            self.phase = (self.phase + dp).fract();
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SceneDescriptor {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone)]
pub struct FrameStats {
    pub frame_index: u64,
    pub eval_us: f64,
    pub render_us: f64,
    pub total_us: f64,
    pub uniforms: SceneUniforms,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BenchmarkReport {
    pub title: String,
    pub manifest_id: String,
    pub scene: String,
    pub width: u32,
    pub height: u32,
    pub frames: usize,
    pub total_ms: f64,
    pub min_us: f64,
    pub p50_us: f64,
    pub p95_us: f64,
    pub p99_us: f64,
    pub max_us: f64,
    pub mean_us: f64,
    pub effective_fps: f64,
    pub frame_buffer_bytes: usize,
    pub estimated_memory_bytes: usize,
    pub frame_checksum: String,
}

impl BenchmarkReport {
    /// Emits crisp JSON metrics for direct Rust vs TypeScript comparison.
    pub fn to_json(&self) -> String {
        let escaped_manifest = escape_json(&self.manifest_id);
        format!(
            concat!(
                "{{\n",
                "  \"engine\": \"rust\",\n",
                "  \"title\": \"{}\",\n",
                "  \"manifest_id\": \"{}\",\n",
                "  \"manifest_digest\": \"{}\",\n",
                "  \"scene\": \"{}\",\n",
                "  \"width\": {},\n",
                "  \"height\": {},\n",
                "  \"frames\": {},\n",
                "  \"total_ms\": {:.3},\n",
                "  \"min_us\": {:.2},\n",
                "  \"p50_us\": {:.2},\n",
                "  \"p95_us\": {:.2},\n",
                "  \"p99_us\": {:.2},\n",
                "  \"max_us\": {:.2},\n",
                "  \"mean_us\": {:.2},\n",
                "  \"fps\": {:.2},\n",
                "  \"frame_buffer_bytes\": {},\n",
                "  \"estimated_memory_bytes\": {},\n",
                "  \"frame_checksum\": \"{}\"\n",
                "}}"
            ),
            escape_json(&self.title),
            escaped_manifest,
            escaped_manifest,
            escape_json(&self.scene),
            self.width,
            self.height,
            self.frames,
            self.total_ms,
            self.min_us,
            self.p50_us,
            self.p95_us,
            self.p99_us,
            self.max_us,
            self.mean_us,
            self.effective_fps,
            self.frame_buffer_bytes,
            self.estimated_memory_bytes,
            escape_json(&self.frame_checksum),
        )
    }
}

fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

/// Verified read-only `.scape` playback session.
pub struct ScapeViewerSession<R: RenderBackend = HeadlessBackend> {
    manifest_id: String,
    inventory: ScapeInventory,
    scenes: Vec<SceneDescriptor>,
    scene_asts: BTreeMap<String, PalExpr>,
    control_asts: BTreeMap<String, PalExpr>,
    active_scene: String,
    eval_ctx: EvalContext,
    signals: SignalBus,
    backend: R,
    frame_index: u64,
    archive_bytes: usize,
}

impl ScapeViewerSession<HeadlessBackend> {
    /// Verifies raw `.scape` archive bytes via `xpscapes-core` and opens a headless playback session.
    pub fn from_scape_bytes(
        bytes: &[u8],
        expected_id: Option<&str>,
        width: u32,
        height: u32,
    ) -> Result<Self, ViewerError> {
        let backend = HeadlessBackend::new(width, height)?;
        Self::with_backend(bytes, expected_id, backend)
    }

    /// Packs and verifies a Scape directory on disk, then opens a headless playback session.
    pub fn from_scape_dir(dir: &Path, width: u32, height: u32) -> Result<Self, ViewerError> {
        let packed = pack_scape_dir(dir).map_err(|e| ViewerError(e.to_string()))?;
        Self::from_scape_bytes(&packed.data, Some(&packed.id), width, height)
    }
}

impl<R: RenderBackend> ScapeViewerSession<R> {
    /// Verifies raw `.scape` archive bytes and attaches any custom `RenderBackend`.
    pub fn with_backend(
        bytes: &[u8],
        expected_id: Option<&str>,
        backend: R,
    ) -> Result<Self, ViewerError> {
        // Always verify manifest + SHA-256 entry integrity BEFORE parsing or playback!
        let unpacked =
            unpack_scape(bytes, expected_id).map_err(|e| ViewerError(e.to_string()))?;
        let inventory =
            inspect_scape_files(&unpacked.files).map_err(|e| ViewerError(e.to_string()))?;

        let mut eval_ctx = EvalContext::new(inventory.tempo_bpm);

        // Register all `content/words/*.pal` definitions.
        for word_name in &inventory.words {
            let path = format!("content/words/{word_name}.pal");
            if let Some(raw) = unpacked.files.get(&path) {
                let src = std::str::from_utf8(raw)
                    .map_err(|_| ViewerError(format!("{path} is not valid UTF-8.")))?;
                let ast = parse_pal(src).map_err(|e| ViewerError(format!("{path}: {e}")))?;
                if let Ok(word) = parse_define_word(&ast) {
                    eval_ctx.register_word(word);
                }
            }
        }

        // Parse all `content/control/*.pal` control expressions.
        let mut control_asts = BTreeMap::new();
        for ctrl in &inventory.controls {
            let path = format!("content/{ctrl}.pal");
            if let Some(raw) = unpacked.files.get(&path) {
                let src = std::str::from_utf8(raw)
                    .map_err(|_| ViewerError(format!("{path} is not valid UTF-8.")))?;
                let ast = parse_pal(src).map_err(|e| ViewerError(format!("{path}: {e}")))?;
                control_asts.insert(ctrl.clone(), ast);
            }
        }

        // Parse scenes (`content/picture.pal` as "main" and/or `content/scenes/*.pal`).
        let mut scenes = Vec::new();
        let mut scene_asts = BTreeMap::new();
        for sc in &inventory.scenes {
            let raw = unpacked
                .files
                .get(&sc.path)
                .ok_or_else(|| ViewerError(format!("Missing scene file {}", sc.path)))?;
            let src = std::str::from_utf8(raw)
                .map_err(|_| ViewerError(format!("{} is not valid UTF-8.", sc.path)))?;
            let ast = parse_pal(src).map_err(|e| ViewerError(format!("{}: {e}", sc.path)))?;
            scenes.push(SceneDescriptor {
                name: sc.name.clone(),
                path: sc.path.clone(),
            });
            scene_asts.insert(sc.name.clone(), ast);
        }
        if scenes.is_empty() {
            scenes.push(SceneDescriptor {
                name: "default".into(),
                path: "scape.pal".into(),
            });
            scene_asts.insert(
                "default".into(),
                PalExpr::List(vec![PalExpr::Symbol("stack".into())]),
            );
        }

        let active_scene = scenes[0].name.clone();
        let signals = SignalBus {
            tempo_bpm: inventory.tempo_bpm,
            ..SignalBus::default()
        };

        Ok(Self {
            manifest_id: unpacked.id,
            inventory,
            scenes,
            scene_asts,
            control_asts,
            active_scene,
            eval_ctx,
            signals,
            backend,
            frame_index: 0,
            archive_bytes: bytes.len(),
        })
    }

    pub fn manifest_id(&self) -> &str {
        &self.manifest_id
    }

    pub fn inventory(&self) -> &ScapeInventory {
        &self.inventory
    }

    pub fn scenes(&self) -> &[SceneDescriptor] {
        &self.scenes
    }

    pub fn active_scene(&self) -> &str {
        &self.active_scene
    }

    pub fn set_scene(&mut self, name: &str) -> Result<(), ViewerError> {
        if !self.scene_asts.contains_key(name) {
            return Err(ViewerError(format!("Scene \"{name}\" not found in Scape.")));
        }
        self.active_scene = name.to_owned();
        Ok(())
    }

    pub fn signals(&self) -> &SignalBus {
        &self.signals
    }

    pub fn backend(&self) -> &R {
        &self.backend
    }

    /// Evaluates Pal controls and scene uniforms for one monotonic step, then renders a frame.
    pub fn tick(
        &mut self,
        dt_sec: f64,
        input: Option<&SignalInput>,
    ) -> Result<FrameStats, ViewerError> {
        if !dt_sec.is_finite() || !(0.0..=10.0).contains(&dt_sec) {
            return Err(ViewerError("Invalid frame delta time.".into()));
        }
        let t0 = Instant::now();
        let next_time = self.signals.time_sec + dt_sec;
        self.eval_ctx.set_time(next_time, dt_sec);
        self.signals.time_sec = next_time;
        self.signals.dt_sec = dt_sec;
        self.signals.bars = self.eval_ctx.bars;

        if let Some(ext) = input {
            self.signals.audio_rms = ext.audio_rms;
            self.signals.audio_bass = ext.audio_bass;
            self.signals.audio_mid = ext.audio_mid;
            self.signals.audio_high = ext.audio_high;
            self.eval_ctx
                .vars
                .insert("audio/rms".into(), EvalValue::Num(ext.audio_rms));
            self.eval_ctx
                .vars
                .insert("audio/bass".into(), EvalValue::Num(ext.audio_bass));
            self.eval_ctx
                .vars
                .insert("audio/mid".into(), EvalValue::Num(ext.audio_mid));
            self.eval_ctx
                .vars
                .insert("audio/high".into(), EvalValue::Num(ext.audio_high));
            for (&cc, &val) in &ext.midi_cc {
                if (cc as usize) < 128 {
                    self.signals.midi_cc[cc as usize] = val as f32;
                    self.eval_ctx
                        .vars
                        .insert(format!("midi/cc/{cc}"), EvalValue::Num(val));
                }
            }
            for (k, &v) in &ext.overrides {
                self.eval_ctx.vars.insert(k.clone(), EvalValue::Num(v));
                self.signals.controls.insert(k.clone(), v);
            }
        }

        // Evaluate all Pal control signals (e.g., `control/glow` -> `(swell)`).
        for (name, ast) in &self.control_asts {
            let val = eval_pal(ast, &mut self.eval_ctx)
                .map_err(|e| ViewerError(format!("Control {name}: {e}")))?;
            self.eval_ctx
                .vars
                .insert(name.clone(), EvalValue::Num(val));
            self.signals.controls.insert(name.clone(), val);
        }

        // Extract uniforms from active Pal scene AST.
        let scene_ast = self
            .scene_asts
            .get(&self.active_scene)
            .ok_or_else(|| ViewerError("Active scene missing.".into()))?
            .clone();
        let mut uniforms = SceneUniforms {
            time_sec: self.signals.time_sec,
            bars: self.signals.bars,
            ..SceneUniforms::default()
        };
        if let Some(&g) = self.signals.controls.get("control/glow") {
            uniforms.glow = g;
            uniforms.mist = g;
            uniforms.energy = g;
        }
        evaluate_scene_node(&scene_ast, &mut self.eval_ctx, &mut uniforms)?;

        let t1 = Instant::now();
        self.backend.render_frame(&uniforms)?;
        let t2 = Instant::now();

        let eval_us = (t1 - t0).as_secs_f64() * 1_000_000.0;
        let render_us = (t2 - t1).as_secs_f64() * 1_000_000.0;
        let total_us = (t2 - t0).as_secs_f64() * 1_000_000.0;

        let idx = self.frame_index;
        self.frame_index += 1;
        Ok(FrameStats {
            frame_index: idx,
            eval_us,
            render_us,
            total_us,
            uniforms,
        })
    }

    /// Runs `frames` ticks at `dt_sec` and returns exact latency percentiles & checksum telemetry.
    pub fn benchmark(&mut self, frames: usize, dt_sec: f64) -> Result<BenchmarkReport, ViewerError> {
        if frames == 0 {
            return Err(ViewerError("Benchmark requires at least 1 frame.".into()));
        }
        let mut samples = Vec::with_capacity(frames);
        let wall_start = Instant::now();
        for _ in 0..frames {
            let stats = self.tick(dt_sec, None)?;
            samples.push(stats.total_us);
        }
        let total_ms = wall_start.elapsed().as_secs_f64() * 1000.0;
        samples.sort_by(|a, b| a.total_cmp(b));

        let min_us = samples[0];
        let max_us = samples[samples.len() - 1];
        let p50_us = percentile(&samples, 0.50);
        let p95_us = percentile(&samples, 0.95);
        let p99_us = percentile(&samples, 0.99);
        let mean_us = samples.iter().sum::<f64>() / (samples.len() as f64);
        let effective_fps = if total_ms > 0.0 {
            (frames as f64) / (total_ms / 1000.0)
        } else {
            0.0
        };

        let (width, height) = self.backend.dimensions();
        let fb = self.backend.frame_buffer().unwrap_or(&[]);
        let frame_checksum = format!("sha256:{}", to_hex(&sha256(fb)));
        let estimated_memory_bytes = fb.len() + self.archive_bytes + 65_536;

        Ok(BenchmarkReport {
            title: self.inventory.header.title.clone(),
            manifest_id: self.manifest_id.clone(),
            scene: self.active_scene.clone(),
            width,
            height,
            frames,
            total_ms,
            min_us,
            p50_us,
            p95_us,
            p99_us,
            max_us,
            mean_us,
            effective_fps,
            frame_buffer_bytes: fb.len(),
            estimated_memory_bytes,
            frame_checksum,
        })
    }
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn evaluate_scene_node(
    expr: &PalExpr,
    ctx: &mut EvalContext,
    uniforms: &mut SceneUniforms,
) -> Result<(), ViewerError> {
    let PalExpr::List(items) = expr else {
        return Ok(());
    };
    let Some(PalExpr::Symbol(head)) = items.first() else {
        return Ok(());
    };
    match head.as_str() {
        "stack" | "group" | "scene" => {
            for child in &items[1..] {
                evaluate_scene_node(child, ctx, uniforms)?;
            }
        }
        "oculus" | "layer/oculus" => {
            let args = split_arguments(&items[1..]).map_err(|e| ViewerError(e.to_string()))?;
            if let Some(p) = args.named.get("panels") {
                uniforms.panels = eval_pal(p, ctx).map_err(|e| ViewerError(e.to_string()))?;
            }
            if let Some(e) = args.named.get("eye") {
                uniforms.eye = eval_pal(e, ctx).map_err(|e| ViewerError(e.to_string()))?;
            }
        }
        "rings" | "layer/rings" => {
            let args = split_arguments(&items[1..]).map_err(|e| ViewerError(e.to_string()))?;
            if let Some(g) = args.named.get("glow") {
                uniforms.glow = eval_pal(g, ctx).map_err(|e| ViewerError(e.to_string()))?;
            }
        }
        "mist" | "layer/mist" => {
            let args = split_arguments(&items[1..]).map_err(|e| ViewerError(e.to_string()))?;
            if let Some(m) = args.named.get("level").or_else(|| args.plain.first()) {
                uniforms.mist = eval_pal(m, ctx).map_err(|e| ViewerError(e.to_string()))?;
            }
        }
        other => {
            let args = split_arguments(&items[1..]).map_err(|e| ViewerError(e.to_string()))?;
            for (k, v) in args.named {
                if let Ok(val) = eval_pal(v, ctx) {
                    uniforms.custom.insert(format!("{other}.{k}"), val);
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn renders_first_light_deterministically_and_benchmarks() {
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let first_light = repo_root.join("examples/first-light");

        let mut s1 = ScapeViewerSession::from_scape_dir(&first_light, 160, 90).unwrap();
        let mut s2 = ScapeViewerSession::from_scape_dir(&first_light, 160, 90).unwrap();

        assert_eq!(s1.inventory().header.title, "First Light");
        assert_eq!(s1.active_scene(), "main");
        assert!(s1.set_scene("nonexistent").is_err());

        let r1 = s1.benchmark(30, 1.0 / 60.0).unwrap();
        let r2 = s2.benchmark(30, 1.0 / 60.0).unwrap();
        assert_eq!(r1.frame_checksum, r2.frame_checksum);
        assert_eq!(r1.frame_buffer_bytes, 160 * 90 * 4);
        assert!(r1.effective_fps > 0.0);
        assert!(r1.to_json().contains("\"engine\": \"rust\""));
    }

    #[test]
    fn headless_audio_generates_finite_stereo_block() {
        let mut audio = HeadlessAudioBackend::new(48_000);
        let mut bus = SignalBus::default();
        bus.controls.insert("control/glow".into(), 0.65);
        let mut buf = vec![0.0f32; 256];
        audio.process_block(&bus, &mut buf);
        assert!(buf.iter().all(|s| s.is_finite() && s.abs() <= 1.0));
        assert!(buf.iter().any(|s| s.abs() > 0.01));
    }
}
