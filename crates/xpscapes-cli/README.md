# `xpscapes-cli` (`xpscapes-rs`)

Pure-Rust zero-dependency CLI & benchmark harness uniting all 5 XP Scapes Pillars:
1. **Verification**: `xpscapes-rs verify <file.scape> [--proof <file.proof.json>]`
2. **Viewing & Benchmarking**: `xpscapes-rs bench <path> [--frames 240] [--json]`
3. **Studio / Core**: `xpscapes-rs inspect <path>` & `xpscapes-rs pack <dir> --out <file.scape>`
4. **Vault**: `xpscapes-rs vault status [--home <dir>]`
5. **Node**: `xpscapes-rs node start [--host 127.0.0.1] [--port 0] [--data <dir>]`
