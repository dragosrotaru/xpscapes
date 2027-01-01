//! Verify a single version 2 key history. The form parser runs before any
//! authorization checks. Each accepted entry supplies the rules for the next.

mod guardians;

pub const GUARDIAN_RECOVER_NAMESPACE: &str = "xpscapes-guardian-recover@1";

use crate::attestation::{
    verify_sk_attestation, AttestationOptions, AttestationResult, AttestationRoot,
    ClientDataHashMode,
};
use crate::codec::encode_base64;
use crate::keylog_form::{decode_keylog_entry, KeylogEntry};
use crate::release_policy::{
    KEYLOG_NAMESPACE, MAX_ENTRY_BYTES, MAX_ENTRY_DEVICES, MAX_ENTRY_NEXT, MAX_ENTRY_SIGNATURES,
    MAX_ENTRY_SIGNATURE_CHARS, MAX_ENTRY_SIGNATURE_TEXT_TOTAL, MAX_ENTRY_SUITES, MAX_LOG_ENTRIES,
    MAX_ROTATION_SIGNATURES,
};
use crate::sha256::keylog_id;
use crate::sha512::sha384_id;
use crate::sshsig::{
    read_public_key, signature_envelope, verify_signature_with_rp_ids, SshSigPolicy, SshSigResult,
    XPSCAPES_APPLICATION,
};
use crate::suites::{has_hardware, suite_info, Suite};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone)]
pub struct SignedKeylogEntry {
    pub bytes: Vec<u8>,
    pub signatures: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct VerifiedKeylogEntry {
    pub id: String,
    pub entry: KeylogEntry,
}

#[derive(Debug, Clone)]
pub struct LogState {
    pub person: String,
    pub head: String,
    pub entries: Vec<VerifiedKeylogEntry>,
    pub ever_had_guardians: bool,
    pub attested_devices: BTreeSet<String>,
    pub unrecognized_attestations: BTreeSet<String>,
}

pub(crate) fn guardian_history(entries: &[VerifiedKeylogEntry]) -> bool {
    entries
        .iter()
        .any(|row| row.entry.guardians.is_some() || row.entry.kind == "guardian-rotation")
}

impl LogState {
    pub fn has_guardian_history(&self) -> bool {
        self.ever_had_guardians || guardian_history(&self.entries)
    }
    pub fn is_device_attested(&self, key: &str) -> bool {
        suite_info(key)
            .is_some_and(|suite| suite.custody_tier(self.attested_devices.contains(key)) == 3)
    }
}

/// Trust choices are local. The signed entry supplies its own previous ID.
pub struct EnrollmentPolicy<'a> {
    pub roots: &'a [AttestationRoot],
    pub client_data_hash_mode: ClientDataHashMode,
    pub strict_root_policy: bool,
}

#[derive(Default)]
pub struct VerifyLogOptions<'a> {
    pub allowed_webauthn_rp_ids: &'a [&'a str],
    pub enrollment: Option<EnrollmentPolicy<'a>>,
    /// Verified guardian histories, indexed by person. The reader never
    /// obtains a new history from the recovery record itself.
    pub guardian_logs: Option<&'a BTreeMap<String, LogState>>,
    /// Locally unavailable guardian signature providers. A missing provider
    /// can only turn a check into CannotVerify, never authorize a recovery.
    pub unsupported_guardian_suites: &'a [&'a str],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeylogError {
    /// A caller filed a verified history under the wrong person.
    Caller(String),
    Invalid {
        at: usize,
        reason: String,
    },
    CannotVerify {
        at: usize,
        reason: String,
        missing_guardians: Vec<String>,
    },
}

impl KeylogError {
    fn unavailable(at: usize, reason: impl Into<String>) -> Self {
        Self::CannotVerify {
            at,
            reason: reason.into(),
            missing_guardians: Vec::new(),
        }
    }
    pub fn reason(&self) -> &str {
        match self {
            Self::Caller(reason)
            | Self::Invalid { reason, .. }
            | Self::CannotVerify { reason, .. } => reason,
        }
    }
}

#[derive(Default)]
struct History {
    entries: Vec<VerifiedKeylogEntry>,
    ever_had_hardware: bool,
    devices: BTreeSet<String>,
    removed: BTreeSet<String>,
    rotated: BTreeSet<String>,
    anchored: BTreeSet<String>,
    attested: BTreeSet<String>,
    unknown: BTreeSet<String>,
}

fn read_entry(signed: &SignedKeylogEntry) -> Result<KeylogEntry, String> {
    if signed.bytes.len() > MAX_ENTRY_BYTES {
        return Err("An entry of the key log is too large.".into());
    }
    if signed.signatures.len() > MAX_ENTRY_SIGNATURES {
        return Err("An entry has more than 112 signatures.".into());
    }
    let mut total = 0;
    for text in &signed.signatures {
        // JS String.length counts UTF-16 code units, even in malformed armor.
        let chars = text
            .encode_utf16()
            .take(MAX_ENTRY_SIGNATURE_CHARS + 1)
            .count();
        if chars > MAX_ENTRY_SIGNATURE_CHARS {
            return Err("A signature of the entry is too long.".into());
        }
        total += chars;
    }
    if total > MAX_ENTRY_SIGNATURE_TEXT_TOTAL {
        return Err("The signatures of the entry are too large in total.".into());
    }
    decode_keylog_entry(&signed.bytes)
}

fn device_blob(line: &str, refusal: &str) -> Result<Vec<u8>, String> {
    let public = read_public_key(line)?;
    if line != format!("{} {}", public.key_type, encode_base64(&public.blob)) {
        return Err(refusal.into());
    }
    Ok(public.blob)
}

fn check_entry(
    entry: &KeylogEntry,
    at: usize,
    history: &[VerifiedKeylogEntry],
) -> Result<(), String> {
    if entry.seq != at as i64 {
        return Err("The entry has the wrong number.".into());
    }
    if let Some(prev) = history.last() {
        if entry.kind == "guardian-rotation" {
            if entry.previous.as_ref() != Some(&prev.id)
                || entry.reveals.is_some()
                || entry.guardian_signers.is_none()
            {
                return Err("A guardian rotation must name the entry before it and list guardianSigners without reveals.".into());
            }
            if entry.anchors.is_some() {
                return Err("A guardian rotation cannot anchor records.".into());
            }
        } else if entry.kind != "rotation"
            || entry.previous.as_ref() != Some(&prev.id)
            || entry.reveals.is_none()
            || entry.guardian_signers.is_some()
        {
            return Err("A later entry must be a rotation that names the entry before it.".into());
        }
        if entry
            .guardians
            .as_ref()
            .is_some_and(|g| g.members.contains(&history[0].id))
        {
            return Err("A person cannot name themselves as a guardian.".into());
        }
    } else {
        if entry.anchors.is_some() {
            return Err("The first entry cannot anchor a record. Only a rotation key can.".into());
        }
        if entry.kind != "inception"
            || entry.previous.is_some()
            || entry.reveals.is_some()
            || entry.guardian_signers.is_some()
            || !entry.retain.is_empty()
        {
            return Err("The first entry must be an inception with nothing before it.".into());
        }
    }
    if entry.devices.is_empty()
        || (entry.next.is_empty() && entry.guardians.is_none())
        || entry.suites.is_empty()
    {
        return Err("An entry needs device keys, next rotation keys and suites.".into());
    }
    if entry.devices.len() > MAX_ENTRY_DEVICES {
        return Err("An entry names more than 16 device keys.".into());
    }
    if entry.next.len() > MAX_ENTRY_NEXT {
        return Err("An entry names more than 16 next rotation keys.".into());
    }
    if entry.suites.len() > MAX_ENTRY_SUITES {
        return Err("An entry names more than 6 suites.".into());
    }
    for suite in &entry.suites {
        if suite_info(suite).is_none_or(|s| s.id != suite) {
            return Err(format!("The suite {suite} is not known."));
        }
        let prefix = format!("{suite} ");
        if !entry.devices.iter().any(|key| key.starts_with(&prefix)) {
            return Err(format!("No device can sign the suite {suite}."));
        }
    }
    Ok(())
}

impl History {
    fn added_devices(&self, entry: &KeylogEntry) -> Result<Vec<Vec<u8>>, String> {
        let mut added = Vec::new();
        for key in &entry.devices {
            let blob = device_blob(key, "A device key must be a .pub line with no comment.")?;
            if entry.next.contains(&sha384_id(&blob)) {
                return Err("A device key is also a next rotation key.".into());
            }
            if self.removed.contains(key) {
                return Err(
                    "A device key that an earlier entry removed cannot be added again.".into(),
                );
            }
            if !self.devices.contains(key) {
                added.push(blob)
            }
        }
        if entry
            .devices
            .iter()
            .any(|key| suite_info(key).is_some_and(Suite::is_passkey))
        {
            if has_hardware(&entry.devices) {
                return Err(
                    "A key log entry cannot mix WebAuthn passkeys with hardware keys.".into(),
                );
            }
            if self.ever_had_hardware {
                return Err(
                    "A key log that held a hardware key cannot add a WebAuthn passkey.".into(),
                );
            }
            if entry.anchors.is_some() {
                return Err("A key log with a WebAuthn passkey cannot anchor records.".into());
            }
        }
        for item in entry.attestations.iter().flatten() {
            if !entry.devices.contains(&item.key)
                || self.devices.contains(&item.key)
                || !suite_info(&item.key).is_some_and(Suite::is_hardware)
            {
                return Err(
                    "An attestation must name an added hardware device of this entry.".into(),
                );
            }
        }
        Ok(added)
    }

    fn recovery_keys(&self, entry: &KeylogEntry) -> Result<Vec<Vec<u8>>, String> {
        let Some(before) = self.entries.last() else {
            return Ok(vec![]);
        };
        if let Some(signers) = &entry.guardian_signers {
            let roster = before
                .entry
                .guardians
                .as_ref()
                .ok_or("A guardian rotation needs a guardian set in the entry before.")?;
            if let Some(signer) = signers.iter().find(|s| !roster.members.contains(&s.person)) {
                return Err(format!(
                    "The guardian {} is not a member of the guardian set.",
                    signer.person
                ));
            }
            if signers.len() < roster.threshold {
                return Err(format!(
                    "The guardian rotation has {} of {} required guardians.",
                    signers.len(),
                    roster.threshold
                ));
            }
            self.check_device_roles(entry)?;
            return Ok(Vec::new());
        }
        let reveals = entry.reveals.as_deref().unwrap_or_default();
        let mut blobs = Vec::with_capacity(reveals.len());
        for key in reveals {
            let blob = device_blob(key, "A rotation key must be a .pub line with no comment.")?;
            if !suite_info(key).is_some_and(Suite::allows_recovery) {
                return Err("A rotation key uses a suite that is not allowed for recovery.".into());
            }
            if !before.entry.next.contains(&sha384_id(&blob)) {
                return Err("The rotation key was not committed in the entry before. A device key cannot change the log.".into());
            }
            blobs.push(blob);
        }
        let threshold = before.entry.next_threshold.unwrap_or(1);
        if reveals.len() < threshold {
            return Err(format!(
                "The rotation revealed {} of {threshold} required recovery keys.",
                reveals.len()
            ));
        }
        for required in before.entry.next_required_suites.iter().flatten() {
            if !reveals
                .iter()
                .any(|key| suite_info(key).is_some_and(|s| s.id == required))
            {
                return Err(format!(
                    "The rotation did not reveal a recovery key of suite {required}."
                ));
            }
        }
        for key in reveals {
            if self.devices.contains(key) {
                return Err("A key that is or was a device key cannot rotate the log.".into());
            }
            if entry.devices.contains(key) {
                return Err(
                    "The rotation key of an entry cannot be one of its device keys.".into(),
                );
            }
        }
        self.check_device_roles(entry)?;
        Ok(blobs)
    }

    fn check_device_roles(&self, entry: &KeylogEntry) -> Result<(), String> {
        if entry.devices.iter().any(|key| self.rotated.contains(key)) {
            return Err("A key that rotated the log cannot be a device key.".into());
        }
        Ok(())
    }

    fn apply(
        &mut self,
        signed: &SignedKeylogEntry,
        options: &VerifyLogOptions<'_>,
    ) -> Result<(), KeylogError> {
        let at = self.entries.len();
        let invalid = |reason: String| KeylogError::Invalid { at, reason };
        let entry = read_entry(signed).map_err(invalid)?;
        check_entry(&entry, at, &self.entries).map_err(invalid)?;
        let added = self.added_devices(&entry).map_err(invalid)?;
        let mut signers = self.recovery_keys(&entry).map_err(invalid)?;
        signers.extend(added);
        for anchor in entry.anchors.iter().flatten() {
            if !self.anchored.insert(anchor.id.clone()) {
                return Err(invalid("The key log anchors one record twice.".into()));
            }
        }
        self.check_signatures(signed, &entry, signers, options)?;
        for item in entry.attestations.iter().flatten() {
            let Some(policy) = &options.enrollment else {
                return Err(KeylogError::unavailable(
                    at,
                    "This reader cannot check hardware attestations yet.",
                ));
            };
            let settings = AttestationOptions {
                previous_entry_id: entry.previous.as_deref(),
                application: XPSCAPES_APPLICATION,
                client_data_hash_mode: policy.client_data_hash_mode,
                strict_root_policy: policy.strict_root_policy,
                roots: policy.roots,
            };
            match verify_sk_attestation(&item.to_json(), &settings) {
                AttestationResult::Valid { .. } => {
                    self.attested.insert(item.key.clone());
                }
                // A configured reader that cannot establish the issuer
                // keeps the device usable but cannot count it as attested.
                AttestationResult::UnrecognizedRoot { .. }
                | AttestationResult::Unsupported { .. } => {
                    self.unknown.insert(item.key.clone());
                }
                AttestationResult::Invalid { .. } => {
                    return Err(invalid(
                        "A hardware attestation of the entry is not valid.".into(),
                    ))
                }
            }
        }
        if let Some(prev) = self.entries.last() {
            self.rotated.extend(entry.reveals.iter().flatten().cloned());
            self.removed.extend(
                prev.entry
                    .devices
                    .iter()
                    .filter(|k| !entry.devices.contains(k))
                    .cloned(),
            );
        }
        self.devices.extend(entry.devices.iter().cloned());
        self.ever_had_hardware |= has_hardware(&entry.devices);
        let id = keylog_id(&signed.bytes);
        if at == 0
            && entry
                .guardians
                .as_ref()
                .is_some_and(|set| set.members.contains(&id))
        {
            return Err(invalid(
                "A person cannot name themselves as a guardian.".into(),
            ));
        }
        self.entries.push(VerifiedKeylogEntry { id, entry });
        Ok(())
    }

    fn check_signatures(
        &self,
        signed: &SignedKeylogEntry,
        entry: &KeylogEntry,
        signers: Vec<Vec<u8>>,
        options: &VerifyLogOptions<'_>,
    ) -> Result<(), KeylogError> {
        let at = self.entries.len();
        let count = signed.signatures.len();
        let wrong_count = || KeylogError::Invalid {
            at,
            reason: "The entry has the wrong number of signatures.".into(),
        };
        // Only a lower bound is known until the pinned guardian heads are available.
        if let Some(pins) = &entry.guardian_signers {
            if count < signers.len() + pins.len() {
                return Err(wrong_count());
            }
        } else if count != signers.len()
            || (entry.kind == "rotation" && count > MAX_ROTATION_SIGNATURES)
        {
            return Err(wrong_count());
        }
        let bad = || KeylogError::Invalid {
            at,
            reason: "A signature of the entry is missing or bad.".into(),
        };
        if signed.signatures.iter().collect::<BTreeSet<_>>().len() != count {
            return Err(bad());
        }

        // Parse every envelope first. Use indices so each signature can be
        // consumed once, independently of the order it arrived in.
        let mut ordinary = BTreeMap::<Vec<u8>, Vec<usize>>::new();
        let mut envelopes = Vec::with_capacity(count);
        for (i, text) in signed.signatures.iter().enumerate() {
            let (namespace, blob) = signature_envelope(text).ok_or_else(bad)?;
            if namespace == KEYLOG_NAMESPACE {
                ordinary.entry(blob.clone()).or_default().push(i);
            }
            envelopes.push((namespace, blob));
        }
        // Check added devices before requesting any missing guardian evidence.
        let mut consumed = vec![false; count];
        let required = signers.len();
        for blob in signers {
            let candidates = ordinary.remove(&blob).ok_or_else(bad)?;
            let policy = SshSigPolicy::xpscapes(KEYLOG_NAMESPACE, blob);
            let mut matched = false;
            for i in candidates {
                match verify_signature_with_rp_ids(
                    &signed.signatures[i],
                    &signed.bytes,
                    &policy,
                    options.allowed_webauthn_rp_ids,
                ) {
                    SshSigResult::Valid { .. } => {
                        consumed[i] = true;
                        matched = true;
                        break;
                    }
                    SshSigResult::Invalid(_) => continue,
                    SshSigResult::Unsupported(reason) => {
                        return Err(KeylogError::unavailable(at, reason))
                    }
                }
            }
            if !matched {
                return Err(bad());
            }
        }
        if entry.guardian_signers.is_some() {
            let recovery = self.resolve_guardians(entry, options)?;
            if count != required + recovery.slots() {
                return Err(wrong_count());
            }
            let remaining =
                envelopes
                    .into_iter()
                    .enumerate()
                    .filter_map(|(i, (namespace, blob))| {
                        (!consumed[i]).then_some((namespace, blob, signed.signatures[i].as_str()))
                    });
            recovery.verify(at, remaining, &signed.bytes, options)?;
        }
        Ok(())
    }
}

pub fn verify_log_with_options(
    log: &[SignedKeylogEntry],
    options: &VerifyLogOptions<'_>,
) -> Result<LogState, KeylogError> {
    if log.len() > MAX_LOG_ENTRIES {
        return Err(KeylogError::Invalid {
            at: MAX_LOG_ENTRIES,
            reason: "The key log has more than 128 entries.".into(),
        });
    }
    let mut history = History::default();
    for signed in log {
        history.apply(signed, options)?;
    }
    let Some(last) = history.entries.last() else {
        return Err(KeylogError::Invalid {
            at: 0,
            reason: "The log is empty.".into(),
        });
    };
    Ok(LogState {
        person: history.entries[0].id.clone(),
        head: last.id.clone(),
        ever_had_guardians: guardian_history(&history.entries),
        entries: history.entries,
        attested_devices: history.attested,
        unrecognized_attestations: history.unknown,
    })
}

/// Callers needing to distinguish missing evidence from a bad log should
/// use verify_log_with_options, even when accepting the default policy.
pub fn verify_log(log: &[SignedKeylogEntry]) -> Result<LogState, String> {
    verify_log_with_options(log, &VerifyLogOptions::default())
        .map_err(|error| error.reason().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::{parse_json, JsonValue};
    use crate::sshsig::{commitment, key_line, ED25519, SK_ED25519};

    fn sample(file: &str, suite: &str) -> String {
        let doc = parse_json(file).unwrap();
        let line = doc
            .get("vectors")
            .and_then(JsonValue::as_array)
            .unwrap()
            .iter()
            .filter_map(|v| v.get("publicKey")?.as_str())
            .find(|line| line.split_once(' ').is_some_and(|(kind, _)| kind == suite))
            .expect("missing public example suite");
        key_line(line).unwrap()
    }

    fn first(device: &str) -> KeylogEntry {
        KeylogEntry {
            v: 2,
            kind: "inception".into(),
            seq: 0,
            previous: None,
            devices: vec![device.into()],
            next: vec![format!("sha384:{}", "0".repeat(96))],
            retain: vec![],
            suites: vec![suite_info(device).unwrap().id.into()],
            reveals: None,
            guardians: None,
            guardian_signers: None,
            next_threshold: None,
            next_required_suites: None,
            attestations: None,
            anchors: None,
        }
    }

    const SSH: &str = include_str!("../../../packages/protocol/test-vectors/sshsig-v1.json");
    const BROWSER: &str = include_str!("../../../packages/protocol/test-vectors/sshsig-webauthn-v1.json");

    #[test]
    fn guardian_map_errors_belong_to_the_caller_even_if_another_pin_is_missing() {
        use crate::keylog_form::GuardianSigner;
        let mut entry = first(&sample(SSH, ED25519));
        let people = ["a", "b"].map(|letter| format!("keylog1:{}", letter.repeat(64)));
        entry.guardian_signers = Some(
            people
                .iter()
                .map(|person| GuardianSigner {
                    person: person.clone(),
                    keylog: person.clone(),
                })
                .collect(),
        );
        let wrong = LogState {
            person: people[0].clone(),
            head: people[0].clone(),
            entries: vec![],
            ever_had_guardians: false,
            attested_devices: BTreeSet::new(),
            unrecognized_attestations: BTreeSet::new(),
        };
        let logs = BTreeMap::from([(people[1].clone(), wrong)]);
        let options = VerifyLogOptions {
            guardian_logs: Some(&logs),
            ..Default::default()
        };
        assert!(
            matches!(History::default().resolve_guardians(&entry,&options),
          Err(KeylogError::Caller(why)) if why.contains(&people[0]) && why.contains(&people[1]))
        );
    }

    #[test]
    fn removed_devices_cannot_rejoin_even_with_a_fresh_proof() {
        let key = sample(SSH, ED25519);
        let mut history = History::default();
        let entry = first(&key);
        assert_eq!(history.added_devices(&entry).unwrap().len(), 1);
        history.devices.insert(key.clone());
        assert!(history.added_devices(&entry).unwrap().is_empty());
        history.removed.insert(key);
        assert_eq!(
            history.added_devices(&entry).unwrap_err(),
            "A device key that an earlier entry removed cannot be added again."
        );
    }

    #[test]
    fn previous_entry_controls_threshold_and_required_suites() {
        let a = sample(SSH, ED25519);
        let b = sample(SSH, SK_ED25519);
        let mut keys = vec![a.clone(), b.clone()];
        keys.sort();
        let mut prior = first(&sample(SSH, crate::sshsig::SK_P256));
        prior.next = keys.iter().map(|k| commitment(k).unwrap()).collect();
        prior.next.sort();
        prior.next_threshold = Some(2);
        prior.next_required_suites = Some(vec![ED25519.into(), SK_ED25519.into()]);
        let mut entry = first(&sample(SSH, crate::sshsig::SK_P256));
        entry.reveals = Some(vec![a.clone()]);
        let mut history = History::default();
        history.entries.push(VerifiedKeylogEntry {
            id: keylog_id(b"prior"),
            entry: prior,
        });
        assert_eq!(
            history.recovery_keys(&entry).unwrap_err(),
            "The rotation revealed 1 of 2 required recovery keys."
        );
        history.entries[0].entry.next_threshold = None;
        assert_eq!(
            history.recovery_keys(&entry).unwrap_err(),
            format!("The rotation did not reveal a recovery key of suite {SK_ED25519}.")
        );
        entry.reveals = Some(keys);
        assert_eq!(history.recovery_keys(&entry).unwrap().len(), 2);
        history.devices.insert(a.clone());
        assert_eq!(
            history.recovery_keys(&entry).unwrap_err(),
            "A key that is or was a device key cannot rotate the log."
        );
        history.devices.clear();
        entry.devices.push(a);
        assert_eq!(
            history.recovery_keys(&entry).unwrap_err(),
            "The rotation key of an entry cannot be one of its device keys."
        );
        entry.devices.pop();
        history.rotated.insert(entry.devices[0].clone());
        assert_eq!(
            history.recovery_keys(&entry).unwrap_err(),
            "A key that rotated the log cannot be a device key."
        );
    }

    #[test]
    fn passkey_cannot_mix_with_or_follow_hardware() {
        let passkey = sample(BROWSER, crate::sshsig::WEBAUTHN_SK_P256);
        let mut history = History::default();
        let mut entry = first(&passkey);
        assert_eq!(history.added_devices(&entry).unwrap().len(), 1);
        entry.devices.push(sample(SSH, SK_ED25519));
        assert_eq!(
            history.added_devices(&entry).unwrap_err(),
            "A key log entry cannot mix WebAuthn passkeys with hardware keys."
        );
        entry.devices.pop();
        history.ever_had_hardware = true;
        assert_eq!(
            history.added_devices(&entry).unwrap_err(),
            "A key log that held a hardware key cannot add a WebAuthn passkey."
        );
    }

    #[test]
    fn failure_reports_the_index_of_the_first_excess_entry() {
        let log = vec![
            SignedKeylogEntry {
                bytes: vec![],
                signatures: vec![]
            };
            MAX_LOG_ENTRIES + 1
        ];
        assert!(matches!(
            verify_log_with_options(&log, &VerifyLogOptions::default()),
            Err(KeylogError::Invalid {
                at: MAX_LOG_ENTRIES,
                ..
            })
        ));
    }
}
