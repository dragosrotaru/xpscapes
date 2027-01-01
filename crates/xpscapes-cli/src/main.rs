//! `xpscapes-rs` — Pure-Rust CLI and benchmark harness spanning all 5 XP Scapes Pillars.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::thread;
use std::time::Duration;

use xpscapes_core::archive::MAX_BYTES;
use xpscapes_core::{
    inspect_scape_files, pack_scape_dir, unpack_scape, validate_package_dir, verify_scape_manifest,
    ScapeInventory, ValidatedPackage,
};
use xpscapes_node::{NodeConfig, NodeServer};
use xpscapes_protocol::codec::{decode_base64, parse_json, JsonValue};
use xpscapes_protocol::keylog::{verify_log, LogState, SignedKeylogEntry};
use xpscapes_protocol::release_policy::{
    parse_policy_content_json, policy_id, verify_release, OwnerPolicy, ReleaseSignature,
    MAX_LOG_ENTRIES, MAX_RELEASE_BYTES, MAX_RELEASE_SIGNATURES,
};
use xpscapes_vault::{load_and_verify_identity, resolve_xps_home};
use xpscapes_viewer::ScapeViewerSession;

const MAX_PROOF_JSON_BYTES: u64 = 2 * 1024 * 1024;
const MAX_TRUST_JSON_BYTES: u64 = 8 * 1024 * 1024;

fn print_help() {
    println!(
        "\
xpscapes-rs — Pure-Rust XP Scapes CLI & Benchmark Harness (Zero External Dependencies)

COMMANDS (Grouped by the 5 Functional Pillars):

  1. VERIFICATION (xpscapes-protocol + xpscapes-core)
     verify <file.scape> [--proof <file.proof.json> --trust <file.trust.json>] [--expected <sha256:...>] [--json]
         Offline verification of a .scape archive manifest, entry SHA-256 digests, and signed release proof.

  2. VIEWING & BENCHMARKING (xpscapes-viewer)
     bench <dir-or-file.scape> [--frames 240] [--width 320] [--height 180] [--json]
         Evaluate Pal Lisp v2 controls and render deterministic headless RGBA frames with latency telemetry.

  3. STUDIO / CORE & PACKAGES (xpscapes-core)
     inspect <dir-or-file.scape> [--json]
         Inspect title, language version, :used capabilities, scenes, tempo, and manifest SHA-256.
     pack <dir> --out <file.scape>
         Pack a Scape directory into a canonical XPSCAPE1 .scape archive.
     pkg validate <dir> [--json]
         Validate xpscapes.pkg.json manifest, open SPDX license, references, and entrypoints.
     pkg inspect <dir> [--json]
         Inspect package metadata, attribution, references, dependencies, entrypoints, and files.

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
        "pkg" => cmd_pkg(&args[1..]),
        "bench" => cmd_bench(&args[1..]),
        "vault" => cmd_vault(&args[1..]),
        "node" => cmd_node(&args[1..]),
        other => Err(format!(
            "Unknown command \"{other}\". Run `xpscapes-rs --help`."
        )),
    }
}

fn read_bounded_bytes(path: &Path, max_bytes: u64, label: &str) -> Result<Vec<u8>, String> {
    let meta = fs::metadata(path)
        .map_err(|e| format!("Cannot stat {label} {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{label} {} is not a regular file.", path.display()));
    }
    if meta.len() > max_bytes {
        return Err(format!(
            "{label} {} exceeds maximum size ({} > {max_bytes} bytes).",
            path.display(),
            meta.len()
        ));
    }
    fs::read(path).map_err(|e| format!("Cannot read {label} {}: {e}", path.display()))
}

fn load_scape_for_read(path: &Path) -> Result<(String, ScapeInventory, Vec<u8>), String> {
    if path.is_dir() {
        let packed = pack_scape_dir(path).map_err(|e| e.to_string())?;
        let unpacked = unpack_scape(&packed.data, Some(&packed.id)).map_err(|e| e.to_string())?;
        let inv = inspect_scape_files(&unpacked.files).map_err(|e| e.to_string())?;
        Ok((packed.id, inv, packed.data))
    } else {
        let bytes = read_bounded_bytes(path, MAX_BYTES as u64, "archive")?;
        let unpacked = unpack_scape(&bytes, None).map_err(|e| e.to_string())?;
        let inv = inspect_scape_files(&unpacked.files).map_err(|e| e.to_string())?;
        Ok((unpacked.id, inv, bytes))
    }
}

#[derive(Debug)]
struct VerifiedProofSummary {
    release_id: String,
    policy_id: String,
    owners: Vec<String>,
}

fn parse_signed_log_array(arr: &[JsonValue]) -> Result<Vec<SignedKeylogEntry>, String> {
    if arr.is_empty() || arr.len() > MAX_LOG_ENTRIES {
        return Err("Key log must contain between 1 and 128 entries.".into());
    }
    let mut entries = Vec::with_capacity(arr.len());
    for item in arr {
        let b64 = item
            .get("bytes")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Key log entry missing base64 `bytes`.".to_owned())?;
        let sigs = item
            .get("signatures")
            .and_then(JsonValue::as_array)
            .ok_or_else(|| "Key log entry missing `signatures` array.".to_owned())?;
        let raw_b = decode_base64(b64).map_err(|e| format!("Invalid keylog base64: {e}"))?;
        let mut signatures = Vec::with_capacity(sigs.len());
        for s in sigs {
            signatures.push(
                s.as_str()
                    .ok_or_else(|| "Key log signature must be a string.".to_owned())?
                    .to_owned(),
            );
        }
        entries.push(SignedKeylogEntry {
            bytes: raw_b,
            signatures,
        });
    }
    Ok(entries)
}

/// Real cryptographic verification of a `.proof.json` (`{ bytes, signatures }`) against a `.trust.json`
/// (`{ policy, logs }`) using `xpscapes_protocol::release_policy::verify_release`.
/// Strictly fail-closed on empty/missing fields, untrusted signers, invalid signatures, or manifest mismatch.
fn verify_proof_against_manifest(
    proof_json: &str,
    trust_json: &str,
    expected_manifest_id: &str,
) -> Result<VerifiedProofSummary, String> {
    let proof_val =
        parse_json(proof_json).map_err(|e| format!("Invalid proof JSON: {e}"))?;
    let bytes_b64 = proof_val
        .get("bytes")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "Proof JSON missing required base64 `bytes` of signed release record.".to_owned())?;
    let record_bytes = decode_base64(bytes_b64)
        .map_err(|e| format!("Invalid base64 in proof `bytes`: {e}"))?;
    if record_bytes.is_empty() || record_bytes.len() > MAX_RELEASE_BYTES {
        return Err("Proof release record bytes are empty or exceed 64 KiB.".into());
    }

    let sigs_arr = proof_val
        .get("signatures")
        .and_then(JsonValue::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_RELEASE_SIGNATURES)
        .ok_or_else(|| "Proof JSON missing non-empty `signatures` array.".to_owned())?;
    let mut signatures = Vec::with_capacity(sigs_arr.len());
    for s in sigs_arr {
        let person = s
            .get("person")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Proof signature missing `person`.".to_owned())?;
        let key = s
            .get("key")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Proof signature missing `key`.".to_owned())?;
        let signature = s
            .get("signature")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| "Proof signature missing `signature`.".to_owned())?;
        signatures.push(ReleaseSignature {
            person: person.to_owned(),
            key: key.to_owned(),
            signature: signature.to_owned(),
        });
    }

    // Parse & verify trust file (`{ policy, logs }`).
    let trust_val =
        parse_json(trust_json).map_err(|e| format!("Invalid trust JSON: {e}"))?;
    let policy_val = trust_val
        .get("policy")
        .ok_or_else(|| "Trust JSON missing required `policy` object.".to_owned())?;
    let policy_content = parse_policy_content_json(policy_val)
        .map_err(|e| format!("Invalid ownership policy in trust JSON: {e}"))?;
    let pid = policy_id(&policy_content)
        .map_err(|e| format!("Cannot derive policy1 ID: {e}"))?;
    let owner_policy = OwnerPolicy {
        id: pid.clone(),
        content: policy_content,
    };

    let logs_arr = trust_val
        .get("logs")
        .and_then(JsonValue::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| "Trust JSON missing non-empty `logs` array of owner key logs.".to_owned())?;
    let mut verified_logs: BTreeMap<String, LogState> = BTreeMap::new();
    for raw_log in logs_arr {
        let arr = raw_log
            .as_array()
            .ok_or_else(|| "Each entry in trust `logs` must be an array of signed keylog entries.".to_owned())?;
        let entries = parse_signed_log_array(arr)?;
        let log_state = verify_log(&entries)
            .map_err(|e| format!("Owner key log in trust JSON failed verification: {e}"))?;
        if verified_logs.contains_key(&log_state.person) {
            return Err(format!(
                "Trust JSON contains duplicate key logs for {}.",
                log_state.person
            ));
        }
        verified_logs.insert(log_state.person.clone(), log_state);
    }

    // Execute full protocol release verification (verify-before-parse SSHSIG + policy quorum + device checks).
    let check = verify_release(
        &record_bytes,
        &signatures,
        &verified_logs,
        &owner_policy,
        None,
        None,
    );
    if check.status != "verified" {
        return Err(format!(
            "Release proof verification FAILED ({}): {}",
            check.status,
            check.reason.unwrap_or_else(|| "unknown reason".into())
        ));
    }

    let signed_manifest = check
        .manifest
        .as_deref()
        .ok_or_else(|| "Verified release record contained no manifest digest.".to_owned())?;
    if signed_manifest != expected_manifest_id {
        return Err(format!(
            "Release proof manifest mismatch: proof signs {signed_manifest}, archive is {expected_manifest_id}."
        ));
    }

    Ok(VerifiedProofSummary {
        release_id: check.id.unwrap_or_default(),
        policy_id: pid,
        owners: owner_policy.content.owners,
    })
}

fn cmd_verify(args: &[String]) -> Result<(), String> {
    let mut target: Option<PathBuf> = None;
    let mut proof_path: Option<PathBuf> = None;
    let mut trust_path: Option<PathBuf> = None;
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
            "--trust" => {
                i += 1;
                let p = args
                    .get(i)
                    .ok_or_else(|| "--trust requires a file path.".to_owned())?;
                trust_path = Some(PathBuf::from(p));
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

    let path = target.ok_or_else(|| {
        "Usage: xpscapes-rs verify <file.scape> [--proof <file.proof.json> --trust <file.trust.json>]".to_owned()
    })?;
    let bytes = read_bounded_bytes(&path, MAX_BYTES as u64, "archive")?;
    let (manifest_id, rows) =
        verify_scape_manifest(&bytes, expected.as_deref()).map_err(|e| e.to_string())?;

    let mut verified_proof: Option<VerifiedProofSummary> = None;
    if let Some(pp) = proof_path {
        let tp = trust_path.ok_or_else(|| {
            "Verifying --proof requires --trust <file.trust.json> containing the trusted ownership policy and owner key logs (fail-closed).".to_owned()
        })?;
        let proof_bytes = read_bounded_bytes(&pp, MAX_PROOF_JSON_BYTES, "proof")?;
        let proof_raw = std::str::from_utf8(&proof_bytes)
            .map_err(|_| "Proof file is not valid UTF-8.".to_owned())?;
        let trust_bytes = read_bounded_bytes(&tp, MAX_TRUST_JSON_BYTES, "trust")?;
        let trust_raw = std::str::from_utf8(&trust_bytes)
            .map_err(|_| "Trust file is not valid UTF-8.".to_owned())?;
        verified_proof = Some(verify_proof_against_manifest(
            proof_raw,
            trust_raw,
            &manifest_id,
        )?);
    } else if trust_path.is_some() {
        return Err("--trust requires --proof <file.proof.json>.".into());
    }

    if as_json {
        let (proof_verified, release_id_json, policy_id_json) = match &verified_proof {
            Some(vp) => (
                true,
                format!("\"{}\"", escape_json(&vp.release_id)),
                format!("\"{}\"", escape_json(&vp.policy_id)),
            ),
            None => (false, "null".into(), "null".into()),
        };
        println!(
            "{{\"ok\":true,\"manifest_id\":\"{}\",\"files\":{},\"bytes\":{},\"proof_verified\":{},\"release_id\":{},\"policy_id\":{}}}",
            escape_json(&manifest_id),
            rows.len(),
            bytes.len(),
            proof_verified,
            release_id_json,
            policy_id_json,
        );
    } else {
        println!("OK — verified {}", path.display());
        println!("  Manifest: {}", manifest_id);
        println!("  Files:    {} ({} bytes)", rows.len(), bytes.len());
        if let Some(vp) = &verified_proof {
            println!("  Proof:    VERIFIED ({})", vp.release_id);
            println!("  Policy:   {} ({} owner(s))", vp.policy_id, vp.owners.len());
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
    let path = target
        .ok_or_else(|| "Usage: xpscapes-rs inspect <dir-or-file.scape> [--json]".to_owned())?;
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

fn format_pkg_inspect_json(v: &ValidatedPackage) -> String {
    let m = &v.manifest;
    let tags: Vec<String> = m
        .tags
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|t| format!("\"{}\"", escape_json(t)))
        .collect();
    let caps: Vec<String> = m
        .capabilities
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|c| format!("\"{}\"", escape_json(c)))
        .collect();
    let refs: Vec<String> = m
        .references
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|r| {
            let mut fields = vec![
                format!("\"kind\":\"{}\"", escape_json(r.kind.as_str())),
                format!("\"title\":\"{}\"", escape_json(&r.title)),
            ];
            if let Some(u) = &r.url {
                fields.push(format!("\"url\":\"{}\"", escape_json(u)));
            }
            if let Some(rf) = &r.ref_id {
                fields.push(format!("\"ref\":\"{}\"", escape_json(rf)));
            }
            if let Some(p) = &r.publisher {
                fields.push(format!("\"publisher\":\"{}\"", escape_json(p)));
            }
            if let Some(n) = &r.notes {
                fields.push(format!("\"notes\":\"{}\"", escape_json(n)));
            }
            format!("{{{}}}", fields.join(","))
        })
        .collect();
    let deps: Vec<String> = m
        .dependencies
        .iter()
        .flat_map(|d| d.iter())
        .map(|(k, val)| format!("\"{}\":\"{}\"", escape_json(k), escape_json(val)))
        .collect();
    let eps: Vec<String> = m
        .entrypoints
        .iter()
        .flat_map(|e| e.iter())
        .map(|(k, val)| format!("\"{}\":\"{}\"", escape_json(k), escape_json(val)))
        .collect();
    let sources: Vec<String> = m
        .attribution
        .sources
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|s| {
            let mut fields = vec![format!("\"label\":\"{}\"", escape_json(&s.label))];
            if let Some(a) = &s.author {
                fields.push(format!("\"author\":\"{}\"", escape_json(a)));
            }
            if let Some(u) = &s.url {
                fields.push(format!("\"url\":\"{}\"", escape_json(u)));
            }
            fields.push(format!("\"license\":\"{}\"", escape_json(&s.license)));
            format!("{{{}}}", fields.join(","))
        })
        .collect();
    let requires_json = match &m.requires {
        Some(req) => match &req.scape_core {
            Some(sc) => format!("{{\"scapeCore\":\"{}\"}}", escape_json(sc)),
            None => "{}".into(),
        },
        None => "null".into(),
    };
    let files: Vec<String> = v
        .files
        .iter()
        .map(|f| {
            format!(
                "{{\"path\":\"{}\",\"bytes\":{},\"sha256\":\"{}\"}}",
                escape_json(&f.path),
                f.bytes,
                escape_json(&f.sha256),
            )
        })
        .collect();
    let person_json = m
        .attribution
        .person
        .as_deref()
        .map(|p| format!("\"{}\"", escape_json(p)))
        .unwrap_or_else(|| "null".into());
    format!(
        "{{\"format\":\"{}\",\"name\":\"{}\",\"kind\":\"{}\",\"version\":\"{}\",\"title\":\"{}\",\"description\":\"{}\",\"runtime\":\"{}\",\"license\":\"{}\",\"author\":\"{}\",\"person\":{},\"attribution\":{{\"author\":\"{}\",\"person\":{},\"sources\":[{}]}},\"requires\":{},\"manifest_sha256\":\"{}\",\"total_bytes\":{},\"tags\":[{}],\"capabilities\":[{}],\"references\":[{}],\"dependencies\":{{{}}},\"entrypoints\":{{{}}},\"files\":[{}]}}",
        escape_json(&m.format),
        escape_json(&m.name),
        escape_json(m.kind.as_str()),
        escape_json(&m.version),
        escape_json(&m.title),
        escape_json(&m.description),
        escape_json(m.runtime.as_str()),
        escape_json(&m.license),
        escape_json(&m.attribution.author),
        person_json,
        escape_json(&m.attribution.author),
        person_json,
        sources.join(","),
        requires_json,
        escape_json(&v.manifest_sha256),
        v.total_bytes,
        tags.join(","),
        caps.join(","),
        refs.join(","),
        deps.join(","),
        eps.join(","),
        files.join(","),
    )
}

fn cmd_pkg(args: &[String]) -> Result<(), String> {
    if args.is_empty() {
        return Err("Usage: xpscapes-rs pkg <validate|inspect> <dir> [--json]".into());
    }
    let sub = args[0].as_str();
    if !matches!(sub, "validate" | "inspect") {
        return Err(format!(
            "Unknown pkg subcommand \"{sub}\". Usage: xpscapes-rs pkg <validate|inspect> <dir> [--json]"
        ));
    }

    let mut target: Option<PathBuf> = None;
    let mut as_json = false;
    for arg in &args[1..] {
        match arg.as_str() {
            "--json" => as_json = true,
            flag if flag.starts_with('-') => {
                return Err(format!("Unknown flag for pkg {sub}: {flag}"));
            }
            pos => {
                if target.is_some() {
                    return Err(format!("Unexpected extra argument to pkg {sub}."));
                }
                target = Some(PathBuf::from(pos));
            }
        }
    }
    let dir = target.ok_or_else(|| format!("Usage: xpscapes-rs pkg {sub} <dir> [--json]"))?;
    let validated = validate_package_dir(&dir).map_err(|e| e.to_string())?;
    let m = &validated.manifest;

    if sub == "validate" {
        if as_json {
            println!(
                "{{\"ok\":true,\"format\":\"{}\",\"name\":\"{}\",\"kind\":\"{}\",\"version\":\"{}\",\"runtime\":\"{}\",\"license\":\"{}\",\"manifest_sha256\":\"{}\",\"files\":{},\"total_bytes\":{}}}",
                escape_json(&m.format),
                escape_json(&m.name),
                escape_json(m.kind.as_str()),
                escape_json(&m.version),
                escape_json(m.runtime.as_str()),
                escape_json(&m.license),
                escape_json(&validated.manifest_sha256),
                validated.files.len(),
                validated.total_bytes,
            );
        } else {
            println!("OK — validated {}@{} ({})", m.name, m.version, dir.display());
            println!("  Kind:     {} ({})", m.kind, m.runtime);
            println!("  License:  {}", m.license);
            println!("  Manifest: {}", validated.manifest_sha256);
            println!(
                "  Files:    {} ({} bytes)",
                validated.files.len(),
                validated.total_bytes
            );
        }
        return Ok(());
    }

    // `pkg inspect`
    if as_json {
        println!("{}", format_pkg_inspect_json(&validated));
    } else {
        println!("Name:         {}@{}", m.name, m.version);
        println!("Title:        {}", m.title);
        println!("Description:  {}", m.description);
        println!("Kind:         {} (runtime: {})", m.kind, m.runtime);
        println!("License:      {}", m.license);
        println!("Author:       {}", m.attribution.author);
        if let Some(p) = &m.attribution.person {
            println!("Person:       {p}");
        }
        if let Some(sources) = &m.attribution.sources {
            if !sources.is_empty() {
                println!("Sources:      {} upstream attribution(s)", sources.len());
            }
        }
        if let Some(req) = &m.requires {
            if let Some(sc) = &req.scape_core {
                println!("Requires:     scapeCore {sc}");
            }
        }
        println!("Manifest:     {}", validated.manifest_sha256);
        println!(
            "Files:        {} ({} bytes)",
            validated.files.len(),
            validated.total_bytes
        );
        if let Some(tags) = &m.tags {
            if !tags.is_empty() {
                println!("Tags:         {}", tags.join(", "));
            }
        }
        if let Some(caps) = &m.capabilities {
            if !caps.is_empty() {
                println!("Capabilities: {}", caps.join(", "));
            }
        }
        if let Some(entrypoints) = &m.entrypoints {
            if !entrypoints.is_empty() {
                let eps: Vec<String> = entrypoints
                    .iter()
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect();
                println!("Entrypoints:  {}", eps.join(", "));
            }
        }
        if let Some(dependencies) = &m.dependencies {
            if !dependencies.is_empty() {
                let deps: Vec<String> = dependencies
                    .iter()
                    .map(|(k, v)| format!("{k} ({v})"))
                    .collect();
                println!("Dependencies: {}", deps.join(", "));
            }
        }
        if let Some(references) = &m.references {
            if !references.is_empty() {
                println!("References:   {}", references.len());
                for r in references {
                    let target = r
                        .url
                        .as_deref()
                        .or(r.ref_id.as_deref())
                        .unwrap_or("");
                    println!("  - [{}] {} -> {}", r.kind, r.title, target);
                }
            }
        }
    }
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
        let bytes = read_bounded_bytes(&path, MAX_BYTES as u64, "archive")?;
        ScapeViewerSession::from_scape_bytes(&bytes, None, width, height)
            .map_err(|e| e.to_string())?
    };

    let report = session
        .benchmark(frames, 1.0 / 60.0)
        .map_err(|e| e.to_string())?;
    if as_json {
        println!("{}", report.to_json());
    } else {
        println!(
            "Benchmark: {} ({}x{}, {} frames)",
            report.title, report.width, report.height, report.frames
        );
        println!("  Manifest: {}", report.manifest_id);
        println!("  Scene:    {}", report.scene);
        println!(
            "  Latency:  min={:.2}us  p50={:.2}us  p95={:.2}us  p99={:.2}us  max={:.2}us",
            report.min_us, report.p50_us, report.p95_us, report.p99_us, report.max_us
        );
        println!(
            "  FPS:      {:.2} (total {:.2} ms)",
            report.effective_fps, report.total_ms
        );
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

#[cfg(test)]
mod tests {
    use super::*;
    use xpscapes_protocol::codec::encode_base64;
    use xpscapes_protocol::sha256::from_hex;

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

    #[test]
    fn verify_proof_fails_closed_on_empty_or_tampered_json_and_passes_real_signed_vector() {
        let manifest_dummy = format!("sha256:{}", "0".repeat(64));

        // Empty proof `{}` MUST fail closed!
        assert!(verify_proof_against_manifest("{}", "{}", &manifest_dummy).is_err());

        // Real signed release vector from packages/protocol/test-vectors/release-signed-v1.json
        let vec_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/protocol/test-vectors/release-signed-v1.json");
        let doc = parse_json(&fs::read_to_string(&vec_path).unwrap()).unwrap();
        let cases = doc.get("cases").unwrap().as_array().unwrap();
        let valid_case = cases
            .iter()
            .find(|c| {
                c.get("name").and_then(JsonValue::as_str) == Some("one owner of one signs")
            })
            .expect("valid signed release case");

        let record_bytes = from_hex(valid_case.get("record").unwrap().as_str().unwrap()).unwrap();
        let expected_manifest = valid_case
            .get("check")
            .unwrap()
            .get("manifest")
            .unwrap()
            .as_str()
            .unwrap();
        let sigs = valid_case.get("signatures").unwrap().as_array().unwrap();
        let mut sigs_json = String::from("[");
        for (i, s) in sigs.iter().enumerate() {
            if i > 0 {
                sigs_json.push(',');
            }
            sigs_json.push_str(&format!(
                "{{\"person\":\"{}\",\"key\":\"{}\",\"signature\":\"{}\"}}",
                escape_json(s.get("person").unwrap().as_str().unwrap()),
                escape_json(s.get("key").unwrap().as_str().unwrap()),
                escape_json(s.get("signature").unwrap().as_str().unwrap()),
            ));
        }
        sigs_json.push(']');
        let proof_json = format!(
            "{{\"bytes\":\"{}\",\"signatures\":{sigs_json}}}",
            encode_base64(&record_bytes)
        );

        let policy_obj = valid_case
            .get("steps")
            .unwrap()
            .as_array()
            .unwrap()[0]
            .get("policy")
            .unwrap();
        let owners = policy_obj.get("owners").unwrap().as_array().unwrap();
        let threshold = policy_obj.get("threshold").unwrap().as_f64().unwrap() as i64;
        let owners_json: Vec<String> = owners
            .iter()
            .map(|o| format!("\"{}\"", escape_json(o.as_str().unwrap())))
            .collect();

        let log_names = valid_case.get("logs").unwrap().as_array().unwrap();
        let mut logs_json = String::from("[");
        for (i, ln) in log_names.iter().enumerate() {
            if i > 0 {
                logs_json.push(',');
            }
            let entries = doc
                .get("logs")
                .unwrap()
                .get(ln.as_str().unwrap())
                .unwrap()
                .get("entries")
                .unwrap()
                .as_array()
                .unwrap();
            logs_json.push('[');
            for (j, e) in entries.iter().enumerate() {
                if j > 0 {
                    logs_json.push(',');
                }
                let eb = from_hex(e.get("bytes").unwrap().as_str().unwrap()).unwrap();
                let es: Vec<String> = e
                    .get("signatures")
                    .unwrap()
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|s| format!("\"{}\"", escape_json(s.as_str().unwrap())))
                    .collect();
                logs_json.push_str(&format!(
                    "{{\"bytes\":\"{}\",\"signatures\":[{}]}}",
                    encode_base64(&eb),
                    es.join(",")
                ));
            }
            logs_json.push(']');
        }
        logs_json.push(']');

        let trust_json = format!(
            "{{\"policy\":{{\"owners\":[{}],\"threshold\":{threshold}}},\"logs\":{logs_json}}}",
            owners_json.join(",")
        );

        // 1. Real valid proof + trust + matching manifest MUST PASS!
        let verified =
            verify_proof_against_manifest(&proof_json, &trust_json, expected_manifest).unwrap();
        assert!(!verified.release_id.is_empty());

        // 2. Wrong archive manifest MUST FAIL!
        let err = verify_proof_against_manifest(
            &proof_json,
            &trust_json,
            &format!("sha256:{}", "f".repeat(64)),
        )
        .unwrap_err();
        assert!(err.contains("manifest mismatch"));

        // 3. Tampered release bytes MUST FAIL!
        let mut tampered_bytes = record_bytes.clone();
        tampered_bytes[0] ^= 0x01;
        let tampered_proof = format!(
            "{{\"bytes\":\"{}\",\"signatures\":{sigs_json}}}",
            encode_base64(&tampered_bytes)
        );
        assert!(
            verify_proof_against_manifest(&tampered_proof, &trust_json, expected_manifest).is_err()
        );
    }

    #[test]
    fn cli_verify_rejects_empty_proof_and_missing_trust() {
        let tmp = env::temp_dir().join(format!("xps-cli-verify-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let fl = repo_root.join("examples/first-light");
        let scape_path = tmp.join("first-light.scape");
        let empty_proof = tmp.join("empty.proof.json");
        let empty_trust = tmp.join("empty.trust.json");
        fs::write(&empty_proof, "{}").unwrap();
        fs::write(&empty_trust, "{}").unwrap();

        run(&[
            "pack".into(),
            fl.to_string_lossy().into_owned(),
            "--out".into(),
            scape_path.to_string_lossy().into_owned(),
        ])
        .unwrap();

        // Missing --trust fails closed
        assert!(run(&[
            "verify".into(),
            scape_path.to_string_lossy().into_owned(),
            "--proof".into(),
            empty_proof.to_string_lossy().into_owned(),
        ])
        .is_err());

        // Empty {} proof + {} trust fails closed
        assert!(run(&[
            "verify".into(),
            scape_path.to_string_lossy().into_owned(),
            "--proof".into(),
            empty_proof.to_string_lossy().into_owned(),
            "--trust".into(),
            empty_trust.to_string_lossy().into_owned(),
        ])
        .is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cli_pkg_validate_and_inspect_accept_valid_and_reject_unsafe_packages() {
        let base = env::temp_dir().join(format!("xps-cli-pkg-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);

        // 1. Valid skill package
        let skill_dir = base.join("skill-pkg");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(
            skill_dir.join("xpscapes.pkg.json"),
            r#"{
                "format": "xpscapes-pkg@1",
                "name": "pal-choreography",
                "kind": "skill",
                "version": "1.0.0",
                "title": "Pal Choreography",
                "description": "Skill for authoring synchronized Pal scenes.",
                "runtime": "markdown",
                "license": "CC-BY-4.0",
                "attribution": { "author": "Studio Collective" },
                "tags": ["pal", "choreography"],
                "references": [
                    {
                        "kind": "docs",
                        "title": "Pal Language Manual",
                        "url": "https://docs.example.org/pal"
                    }
                ],
                "entrypoints": { "skill": "SKILL.md" }
            }"#,
        )
        .unwrap();
        fs::write(skill_dir.join("SKILL.md"), "# Pal Choreography\nKeep tempos clean.\n").unwrap();
        let skill_str = skill_dir.to_string_lossy().into_owned();
        run(&["pkg".into(), "validate".into(), skill_str.clone()]).unwrap();
        run(&["pkg".into(), "validate".into(), skill_str.clone(), "--json".into()]).unwrap();
        run(&["pkg".into(), "inspect".into(), skill_str.clone()]).unwrap();
        run(&["pkg".into(), "inspect".into(), skill_str, "--json".into()]).unwrap();

        // 2. Valid content package
        let content_dir = base.join("content-pkg");
        fs::create_dir_all(content_dir.join("assets")).unwrap();
        fs::write(
            content_dir.join("xpscapes.pkg.json"),
            r#"{
                "format": "xpscapes-pkg@1",
                "name": "dawn-stems",
                "kind": "content",
                "version": "0.2.0",
                "title": "Dawn Stems",
                "description": "Free-to-use ambient audio loops.",
                "runtime": "data",
                "license": "CC0-1.0",
                "attribution": { "author": "Open Sound" },
                "entrypoints": { "main": "assets/loop.txt" }
            }"#,
        )
        .unwrap();
        fs::write(content_dir.join("assets/loop.txt"), "stem-data").unwrap();
        run(&[
            "pkg".into(),
            "validate".into(),
            content_dir.to_string_lossy().into_owned(),
            "--json".into(),
        ])
        .unwrap();

        // 3. Valid expression package
        let expr_dir = base.join("expr-pkg");
        fs::create_dir_all(&expr_dir).unwrap();
        fs::write(
            expr_dir.join("xpscapes.pkg.json"),
            r#"{
                "format": "xpscapes-pkg@1",
                "name": "slow-swell",
                "kind": "expression",
                "version": "1.1.0",
                "title": "Slow Swell",
                "description": "Reusable Pal Lisp envelope helper.",
                "runtime": "pal",
                "license": "MIT",
                "attribution": { "author": "Ada" },
                "entrypoints": { "pal": "swell.pal" },
                "requires": { "scapeCore": "^2.0.0" }
            }"#,
        )
        .unwrap();
        fs::write(expr_dir.join("swell.pal"), "(define (swell t) (sig/lfo 0.1 t))\n").unwrap();
        run(&[
            "pkg".into(),
            "inspect".into(),
            expr_dir.to_string_lossy().into_owned(),
            "--json".into(),
        ])
        .unwrap();

        // 4. Rejects unknown field `postinstall`
        let bad_postinstall = base.join("bad-postinstall");
        fs::create_dir_all(&bad_postinstall).unwrap();
        fs::write(
            bad_postinstall.join("xpscapes.pkg.json"),
            r#"{
                "format": "xpscapes-pkg@1",
                "name": "bad-pkg",
                "kind": "expression",
                "version": "1.0.0",
                "title": "Bad",
                "description": "Has postinstall.",
                "runtime": "pal",
                "license": "MIT",
                "attribution": { "author": "Mallory" },
                "postinstall": "echo pwned"
            }"#,
        )
        .unwrap();
        let err = run(&[
            "pkg".into(),
            "validate".into(),
            bad_postinstall.to_string_lossy().into_owned(),
        ])
        .unwrap_err();
        assert!(err.contains("postinstall"));

        // 5. Rejects `http://` reference URL
        let bad_http = base.join("bad-http");
        fs::create_dir_all(&bad_http).unwrap();
        fs::write(
            bad_http.join("xpscapes.pkg.json"),
            r#"{
                "format": "xpscapes-pkg@1",
                "name": "bad-http",
                "kind": "content",
                "version": "1.0.0",
                "title": "Bad HTTP",
                "description": "Insecure reference.",
                "runtime": "data",
                "license": "MIT",
                "attribution": { "author": "Bob" },
                "references": [
                    {
                        "kind": "docs",
                        "title": "Insecure Guide",
                        "url": "http://insecure.example.org/doc"
                    }
                ]
            }"#,
        )
        .unwrap();
        assert!(run(&[
            "pkg".into(),
            "validate".into(),
            bad_http.to_string_lossy().into_owned(),
        ])
        .is_err());

        // 6. Rejects missing declared entrypoint
        let bad_ep = base.join("bad-ep");
        fs::create_dir_all(&bad_ep).unwrap();
        fs::write(
            bad_ep.join("xpscapes.pkg.json"),
            r#"{
                "format": "xpscapes-pkg@1",
                "name": "missing-ep",
                "kind": "expression",
                "version": "1.0.0",
                "title": "Missing Entrypoint",
                "description": "Points to absent file.",
                "runtime": "pal",
                "license": "MIT",
                "attribution": { "author": "Bob" },
                "entrypoints": { "pal": "does-not-exist.pal" }
            }"#,
        )
        .unwrap();
        assert!(run(&[
            "pkg".into(),
            "validate".into(),
            bad_ep.to_string_lossy().into_owned(),
        ])
        .is_err());

        let _ = fs::remove_dir_all(&base);
    }
}
