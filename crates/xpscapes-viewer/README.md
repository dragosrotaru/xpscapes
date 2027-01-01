# `xpscapes-viewer` (Pillar 2 — Pure Read-Only Playback & Benchmark Runtime)

Zero-dependency pure-Rust read-only `.scape` playback runtime:
- `RenderBackend` & `AudioBackend` traits ready for native `wgpu` / `cpal` (`TASK-1148`).
- `HeadlessBackend`: deterministic RGBA software frame renderer requiring no GPU or display.
- `ScapeViewerSession`: verifies `.scape` archives before playback, evaluates Pal Lisp v2 controls & scene uniforms per frame, supports multi-scene switching, and emits `BenchmarkReport` latency percentiles (`min`, `p50`, `p95`, `p99`, `max`, effective FPS, and deterministic frame checksum).
