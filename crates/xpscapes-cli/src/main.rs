//! `xpscapes-rs` — Pure-Rust CLI and benchmark harness spanning all 5 XP Scapes Pillars.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::thread;
use std::time::Duration;

use xpscapes_core::{
    inspect_scape_files, pack_scape_dir, unpack_scape, verify_scape_manifest, ScapeInventory,
};
use xpscapes_node::{NodeConfig, NodeServer};
use xpscapes_protocol::codec::{decode_base64, parse_json, JsonValue};
use xpscapes_protocol::keylog::{verify_log, SignedKeylogEntry};
use xpscapes_vault::{load_and_verify_identity, resolve_xps_home};
use xpscapes_viewer::ScapeViewerSession;

fn print_help() {
    println!(
        "\
xpscapes-rs — Pure-Rust XP Scapes CLI & Benchmark Harness (Zero External Dependencies)

COMMANDS (Grouped by the 5 Functional Pillars):

  1. VERIFICATION (xpscapes-protocol + xpscapes-core)
     verify <file.scape> [--proof <file.proof.json>] [--expected <sha256:...>] [--json]
         Offline verification of a .scape archive manifest, entry SHA-256 digests, and optional proof.

  2. VIEWING & BENCHMARKING (xpscapes-viewer)
     bench <dir-or-file.scape> [--frames 240] [--width 320] [--height 180] [--json]
         Evaluate Pal Lisp v2 controls and render deterministic headless RGBA frames with latency telemetry.

  3. STUDIO / CORE (xpscapes-core)
     inspect <dir-or-file.scape> [--json]
         Inspect title, language version, :used capabilities, scenes, tempo, and manifest SHA-256.
     pack <dir> --out <file.scape>
         Pack a Scape directory into a canonical XPSCAPE1 .scape archive.

  4. VAULT (xpscapes-vault)
     vault status [--home <dir>] [--json]
         Inspect and cryptographically verify local ~/.xpscapes identity config & KeyLog v2.

  5. NODE (xpscapes-node)
     node start [--host 127.0.0.1] [--port 0] [--data <dir>]
         Start the pure-Rust xpscapes-node@1 HTTP/1.1 server.

OPTIONS:
  -h, --help      Show this help message
  -V, --version   Show version"
    );
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("error: {msg}");
            ExitCode::FAILURE
        }
    }
}

fn run(args: &[String]) -> Result<(), String> {
    if args.is_empty() || matches!(args[0].as_str(), "-h" | "--help" | "help") {
        print_help();
        return Ok(());
    }
    if matches!(args[0].as_str(), "-V" | "--version") {
        println!("xpscapes-rs {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }

    match args[0].as_str() {
        "verify" => cmd_verify(&args[1..]),
        "inspect" => cmd_inspect(&args[1..]),
        "pack" => cmd_pack(&args[1..]),
        "bench" => cmd_bench(&args[1..]),
        "vault" => cmd_vault(&args[1..]),
        "node" => cmd_node(&args[1..]),
        other => Err(format!(
            "Unknown command \"{other}\". Run `xpscapes-rs --help`."
        )),
    }
}

fn load_scape_for_read(path: &Path) -> Result<(String, ScapeInventory, Vec<u8>), String> {
    if path.is_dir() {
        let packed = pack_scape_dir(path).map_err(|e| e.to_string())?;
        let unpacked = unpack_scape(&packed.data, Some(&packed.id)).map_err(|e| e.to_string())?;
        let inv = inspect_scape_files(&unpacked.files).map_err(|e| e.to_string())?;
        Ok((packed.id, inv, packed.data))
    } else {
        let bytes =
            fs::read(path).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
        let unpacked = unpack_scape(&bytes, None).map_err(|e| e.to_string())?;
        let inv = inspect_scape_files(&unpacked.files).map_err(|e| e.to_string())?;
        Ok((unpacked.id, inv, bytes))
    }
}

fn cmd_verify(args: &[String]) -> Result<(), String> {
    let mut target: Option<PathBuf> = None;
    let mut proof_path: Option<PathBuf> = None;
    let mut expected: Option<String> = None;
    let mut as_json = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--proof" => {
                i += 1;
                let p = args
                    .get(i)
                    .ok_or_else(|| "--proof requires a file path.".to_owned())?;
                proof_path = Some(PathBuf::from(p));
            }
            "--expected" => {
                i += 1;
                let e = args
                    .get(i)
                    .ok_or_else(|| "--expected requires a sha256:... digest.".to_owned())?;
                expected = Some(e.clone());
            }
            "--json" => as_json = true,
            flag if flag.starts_with('-') => {
                return Err(format!("Unknown flag for verify: {flag}"));
            }
            pos => {
                if target.is_some() {
                    return Err("Unexpected extra argument to verify.".into());
                }
                target = Some(PathBuf::from(pos));
            }
        }
        i += 1;
    }

    let path = target.ok_or_else(|| "Usage: xpscapes-rs verify <file.scape> [--proof <file.proof.json>]".to_owned())?;
    let bytes = fs::read(&path).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
    let (manifest_id, rows) =
        verify_scape_manifest(&bytes, expected.as_deref()).map_err(|e| e.to_string())?;

    let mut proof_verified = false;
    let mut proof_person: Option<String> = None;
    if let Some(pp) = proof_path {
        let raw = fs::read_to_string(&pp)
            .map_err(|e| format!("Cannot read proof {}: {e}", pp.display()))?;
        let val = parse_json(&raw).map_err(|e| format!("Invalid proof JSON: {e}"))?;
        if let Some(pm) = val.get("manifest").and_then(JsonValue::as_str) {
            if pm != manifest_id {
                return Err(format!(
                    "Proof manifest mismatch: proof names {pm}, archive is {manifest_id}."
                ));
            }
        }
        if let Some(log_arr) = val.get("keylog").and_then(JsonValue::as_array) {
            let mut entries = Vec::with_capacity(log_arr.len());
            for item in log_arr {
                let b64 = item
                    .get("bytes")
                    .and_then(JsonValue::as_str)
                    .ok_or_else(|| "Proof keylog entry missing bytes.".to_owned())?;
                let sigs = item
                    .get("signatures")
                    .and_then(JsonValue::as_array)
                    .ok_or_else(|| "Proof keylog entry missing signatures.".to_owned())?;
                let raw_b =
                    decode_base64(b64).map_err(|e| format!("Invalid base64 in proof: {e}"))?;
                let mut signatures = Vec::with_capacity(sigs.len());
                for s in sigs {
                    signatures.push(
                        s.as_str()
                            .ok_or_else(|| "Proof signature must be a string.".to_owned())?
                            .to_owned(),
                    );
                }
                entries.push(SignedKeylogEntry {
                    bytes: raw_b,
                    signatures,
                });
            }
            let state = verify_log(&entries)
                .map_err(|e| format!("Proof keylog failed verification: {e}"))?;
            proof_person = Some(state.person);
        }
        proof_verified = true;
    }

    if as_json {
        let person_json = match &proof_person {
            Some(p) => format!("\"{}\"", escape_json(p)),
            None => "null".into(),
        };
        println!(
            "{{\"ok\":true,\"manifest_id\":\"{}\",\"files\":{},\"bytes\":{},\"proof_verified\":{},\"person\":{}}}",
            escape_json(&manifest_id),
            rows.len(),
            bytes.len(),
            proof_verified,
            person_json,
        );
    } else {
        println!("OK — verified {}", path.display());
        println!("  Manifest: {}", manifest_id);
        println!("  Files:    {} ({} bytes)", rows.len(), bytes.len());
        if proof_verified {
            println!(
                "  Proof:    verified{}",
                proof_person
                    .as_deref()
                    .map(|p| format!(" ({p})"))
                    .unwrap_or_default()
            );
        }
    }
    Ok(())
}

fn cmd_inspect(args: &[String]) -> Result<(), String> {
    let mut target: Option<PathBuf> = None;
    let mut as_json = false;
    for arg in args {
        match arg.as_str() {
            "--json" => as_json = true,
            flag if flag.starts_with('-') => return Err(format!("Unknown flag for inspect: {flag}")),
            pos => {
                if target.is_some() {
                    return Err("Unexpected extra argument to inspect.".into());
                }
                target = Some(PathBuf::from(pos));
            }
        }
    }
    let path = target.ok_or_else(|| "Usage: xpscapes-rs inspect <dir-or-file.scape> [--json]".to_owned())?;
    let (manifest_id, inv, archive_bytes) = load_scape_for_read(&path)?;

    if as_json {
        let used_json: Vec<String> = inv
            .header
            .used
            .iter()
            .map(|u| format!("\"{}\"", escape_json(u)))
            .collect();
        let scenes_json: Vec<String> = inv
            .scenes
            .iter()
            .map(|s| format!("\"{}\"", escape_json(&s.name)))
            .collect();
        println!(
            "{{\"title\":\"{}\",\"language\":{},\"tempo_bpm\":{},\"manifest_id\":\"{}\",\"archive_bytes\":{},\"files\":{},\"used\":[{}],\"scenes\":[{}]}}",
            escape_json(&inv.header.title),
            inv.header.language,
            inv.tempo_bpm,
            escape_json(&manifest_id),
            archive_bytes.len(),
            inv.file_count,
            used_json.join(","),
            scenes_json.join(","),
        );
    } else {
        println!("Title:        {}", inv.header.title);
        println!("Language:     Pal v{}", inv.header.language);
        println!("Tempo:        {} BPM", inv.tempo_bpm);
        println!("Manifest:     {}", manifest_id);
        println!(
            "Archive:      {} files ({} bytes packed)",
            inv.file_count,
            archive_bytes.len()
        );
        println!(
            "Capabilities: {}",
            if inv.header.used.is_empty() {
                "(none declared)".into()
            } else {
                inv.header.used.join(", ")
            }
        );
        let scene_names: Vec<&str> = inv.scenes.iter().map(|s| s.name.as_str()).collect();
        println!(
            "Scenes:       {}",
            if scene_names.is_empty() {
                "(none)".into()
            } else {
                scene_names.join(", ")
            }
        );
        if !inv.controls.is_empty() {
            println!("Controls:     {}", inv.controls.join(", "));
        }
        if !inv.words.is_empty() {
            println!("Words:        {}", inv.words.join(", "));
        }
    }
    Ok(())
}

fn cmd_pack(args: &[String]) -> Result<(), String> {
    let mut dir: Option<PathBuf> = None;
    let mut out: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--out" | "-o" => {
                i += 1;
                let p = args
                    .get(i)
                    .ok_or_else(|| "--out requires an output file path.".to_owned())?;
                out = Some(PathBuf::from(p));
            }
            flag if flag.starts_with('-') => return Err(format!("Unknown flag for pack: {flag}")),
            pos => {
                if dir.is_some() {
                    return Err("Unexpected extra argument to pack.".into());
                }
                dir = Some(PathBuf::from(pos));
            }
        }
        i += 1;
    }
    let dir = dir.ok_or_else(|| "Usage: xpscapes-rs pack <dir> --out <file.scape>".to_owned())?;
    let out = out.ok_or_else(|| "Usage: xpscapes-rs pack <dir> --out <file.scape>".to_owned())?;
    let packed = pack_scape_dir(&dir).map_err(|e| e.to_string())?;
    fs::write(&out, &packed.data)
        .map_err(|e| format!("Cannot write {}: {e}", out.display()))?;
    println!(
        "Packed {} ({} files, {} bytes) -> {}",
        packed.id,
        packed.rows.len(),
        packed.data.len(),
        out.display()
    );
    Ok(())
}

fn cmd_bench(args: &[String]) -> Result<(), String> {
    let mut target: Option<PathBuf> = None;
    let mut frames: usize = 240;
    let mut width: u32 = 320;
    let mut height: u32 = 180;
    let mut as_json = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--frames" => {
                i += 1;
                let v = args
                    .get(i)
                    .ok_or_else(|| "--frames requires a positive integer.".to_owned())?;
                frames = v
                    .parse::<usize>()
                    .map_err(|_| "Invalid --frames integer.".to_owned())?;
            }
            "--width" => {
                i += 1;
                let v = args
                    .get(i)
                    .ok_or_else(|| "--width requires an integer.".to_owned())?;
                width = v
                    .parse::<u32>()
                    .map_err(|_| "Invalid --width integer.".to_owned())?;
            }
            "--height" => {
                i += 1;
                let v = args
                    .get(i)
                    .ok_or_else(|| "--height requires an integer.".to_owned())?;
                height = v
                    .parse::<u32>()
                    .map_err(|_| "Invalid --height integer.".to_owned())?;
            }
            "--json" => as_json = true,
            flag if flag.starts_with('-') => return Err(format!("Unknown flag for bench: {flag}")),
            pos => {
                if target.is_some() {
                    return Err("Unexpected extra argument to bench.".into());
                }
                target = Some(PathBuf::from(pos));
            }
        }
        i += 1;
    }

    let path = target.ok_or_else(|| {
        "Usage: xpscapes-rs bench <dir-or-file.scape> [--frames 240] [--width 320] [--height 180] [--json]".to_owned()
    })?;
    let mut session = if path.is_dir() {
        ScapeViewerSession::from_scape_dir(&path, width, height).map_err(|e| e.to_string())?
    } else {
        let bytes =
            fs::read(&path).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
        ScapeViewerSession::from_scape_bytes(&bytes, None, width, height)
            .map_err(|e| e.to_string())?
    };

    let report = session
        .benchmark(frames, 1.0 / 60.0)
        .map_err(|e| e.to_string())?;
    if as_json {
        println!("{}", report.to_json());
    } else {
        println!("Benchmark: {} ({}x{}, {} frames)", report.title, report.width, report.height, report.frames);
        println!("  Manifest: {}", report.manifest_id);
        println!("  Scene:    {}", report.scene);
        println!(
            "  Latency:  min={:.2}us  p50={:.2}us  p95={:.2}us  p99={:.2}us  max={:.2}us",
            report.min_us, report.p50_us, report.p95_us, report.p99_us, report.max_us
        );
        println!("  FPS:      {:.2} (total {:.2} ms)", report.effective_fps, report.total_ms);
        println!("  Checksum: {}", report.frame_checksum);
    }
    Ok(())
}

fn cmd_vault(args: &[String]) -> Result<(), String> {
    if args.is_empty() || args[0] != "status" {
        return Err("Usage: xpscapes-rs vault status [--home <dir>] [--json]".into());
    }
    let mut home_override: Option<PathBuf> = None;
    let mut as_json = false;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--home" => {
                i += 1;
                let p = args
                    .get(i)
                    .ok_or_else(|| "--home requires a directory path.".to_owned())?;
                home_override = Some(PathBuf::from(p));
            }
            "--json" => as_json = true,
            flag => return Err(format!("Unknown flag for vault status: {flag}")),
        }
        i += 1;
    }

    let home = resolve_xps_home(home_override.as_deref()).map_err(|e| e.to_string())?;
    let status = load_and_verify_identity(&home).map_err(|e| e.to_string())?;
    if as_json {
        let person = status
            .verified_log
            .as_ref()
            .map(|l| l.person.as_str())
            .or_else(|| status.config.as_ref().map(|c| c.person.as_str()));
        let head = status.verified_log.as_ref().map(|l| l.head.as_str());
        println!(
            "{{\"home\":\"{}\",\"initialized\":{},\"keylog_verified\":{},\"person\":{},\"head\":{}}}",
            escape_json(&status.home_dir.to_string_lossy()),
            status.initialized,
            status.verified_log.is_some(),
            person
                .map(|p| format!("\"{}\"", escape_json(p)))
                .unwrap_or_else(|| "null".into()),
            head.map(|h| format!("\"{}\"", escape_json(h)))
                .unwrap_or_else(|| "null".into()),
        );
    } else {
        println!("Vault home:  {}", status.home_dir.display());
        println!("Initialized: {}", status.initialized);
        if let Some(cfg) = &status.config {
            println!("Person:      {} ({})", cfg.person, cfg.label);
        }
        if let Some(log) = &status.verified_log {
            println!(
                "KeyLog v2:   VERIFIED (head {}, {} entries)",
                log.head,
                log.entries.len()
            );
        } else {
            println!("KeyLog v2:   (not initialized)");
        }
    }
    Ok(())
}

fn cmd_node(args: &[String]) -> Result<(), String> {
    if args.is_empty() || args[0] != "start" {
        return Err(
            "Usage: xpscapes-rs node start [--host 127.0.0.1] [--port 0] [--data <dir>]".into(),
        );
    }
    let mut host = "127.0.0.1".to_owned();
    let mut port: u16 = 0;
    let mut data_dir = env::temp_dir().join("xpscapes-node-rs");

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--host" => {
                i += 1;
                host = args
                    .get(i)
                    .ok_or_else(|| "--host requires an address.".to_owned())?
                    .clone();
            }
            "--port" => {
                i += 1;
                port = args
                    .get(i)
                    .ok_or_else(|| "--port requires a u16 port.".to_owned())?
                    .parse::<u16>()
                    .map_err(|_| "Invalid --port number.".to_owned())?;
            }
            "--data" => {
                i += 1;
                let p = args
                    .get(i)
                    .ok_or_else(|| "--data requires a directory path.".to_owned())?;
                data_dir = PathBuf::from(p);
            }
            flag => return Err(format!("Unknown flag for node start: {flag}")),
        }
        i += 1;
    }

    let mut cfg = NodeConfig::local(data_dir);
    cfg.host = host;
    cfg.port = port;
    let server = NodeServer::bind(cfg).map_err(|e| e.to_string())?;
    println!("xpscapes-node-rs listening on {}", server.url());
    println!("Press Ctrl+C to stop.");
    loop {
        thread::sleep(Duration::from_secs(3600));
    }
}

fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_inspect_and_bench_first_light() {
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let fl = repo_root.join("examples/first-light");
        let fl_str = fl.to_string_lossy().into_owned();
        run(&["inspect".into(), fl_str.clone(), "--json".into()]).unwrap();
        run(&[
            "bench".into(),
            fl_str,
            "--frames".into(),
            "12".into(),
            "--width".into(),
            "64".into(),
            "--height".into(),
            "36".into(),
            "--json".into(),
        ])
        .unwrap();
    }
}
