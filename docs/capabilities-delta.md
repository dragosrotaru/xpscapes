# 15-Scape Capabilities Delta Audit

Audit of all 15 `origin/scape/*` branches against `main`, ranking the shared platform capabilities reused across Scapes.

## Top 10 Shared Platform Capabilities (Ranked by Reuse Across 15 Scapes)
1. **Dynamic Text, Typography Cards, Counters & Timed Subtitles (9/15):** `prove-you-exist*` (4), `western`, `fools-court`, `last-broadcast`, `last-king`, `inner-sea`.
2. **Composable Signal, Curve, Gate & 2D-SDF Words (`let`, `lfo`, `curve`, `gate`) (8/15):** `ebb`, `inhale`, `teutoburg`, `western`, `inner-sea`, `prove-you-exist-{crescendo,pre-dream,tuesday}`.
3. **Continuous Transport Seek, Pause/Resume & Variable-Tempo Timeline (6/15):** `inner-sea`, `prove-you-exist*` (4), `horse-dream`.
4. **Unified 3D Scene Graph, Hierarchical Rigs & Camera Scrubbing (6/15):** `prove-you-exist`, `prove-you-exist-tuesday`, `fools-court`, `last-king`, `western`, `horse-dream`.
5. **Multi-Pass Rendering, Instanced Draws (`InstancedMesh`/Ribbons) & GPU Particles (6/15):** `inner-sea`, `prove-you-exist`, `prove-you-exist-tuesday`, `last-king`, `fools-court`, `teutoburg` (plus lifting `MAX_IMAGES = 8`).
6. **Declarative Interactive Screen Runtime & Multi-Window `?tv` Sync (6/15):** `fools-court`, `inner-sea`, `last-broadcast`, `last-king`, `prove-you-exist`, `prove-you-exist-tuesday`.
7. **3D PBR Lighting, Shadows, Fog & Depth Post-Processing (DoF/SSAO/ACES) (5/15):** `prove-you-exist`, `prove-you-exist-tuesday`, `fools-court`, `last-king`, `western`.
8. **State-Transition Reducers, Pointer/Key/Text Input & Session Persistence (4/15):** `fools-court`, `last-broadcast`, `last-king`, `western`.
9. **Audio-Clock Input Judgment, Mood/Event Audio & Per-Voice Visual Signals (4/15):** `fools-court`, `inner-sea`, `last-king`, `last-broadcast`.
10. **Local Speech Synthesis (TTS) & Dialogue Timing Signals (3/15):** `last-broadcast`, `prove-you-exist`, `prove-you-exist-tuesday`.

## Key Structural Findings
- All 15 branches fork from `7c6a734` and omit `:language`/`:used`/`:requires` in `scape.pal`.
- Only 1 branch (`inner-sea`) adds code inside `harness/` (`harness/screens/sea/*`, broken against refactored `apps/player/` paths).
- 6 branches ship HTML/JS/CSS `program` screens; only `last-broadcast/app.js` is SHA-256 allowlisted in `screen-policy.ts`.
- Piece-specific art currently bundled on `main` (`mosaic`, `caldarium`, `garden`, `oculus`, `columns`, `steam`, `cymbala`, `lyre`, `bathHouseImpulse`, `field :herd/:gallop`) should split cleanly out of generic Standard Library v1 (`core/*@1`, `layer/*@1`, `scene3d/*@1`, `pass/*@1`, `voice/*@1`, `transport/*@1`, `state/*@1`, `screen/*@1`).
