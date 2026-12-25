//! Each guardian signs at a particular head. Later device changes cannot
//! affect the outcome of a check at that head.

use super::{History, KeylogEntry, KeylogError, VerifyLogOptions, GUARDIAN_RECOVER_NAMESPACE};
use crate::codec::encode_base64;
use crate::sshsig::{read_public_key, verify_signature, SshSigPolicy, SshSigResult};
use crate::suites::{suite_info, Suite};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
struct Votes {
    suites: BTreeSet<&'static str>,
    hardware: bool,
}

struct Requirement {
    person: String,
    suites: Vec<String>,
    hardware: bool,
    usable: Votes,
    shared: Votes,
}

struct Device {
    holders: Vec<usize>,
    suite: Suite,
}

#[derive(Default)]
pub(super) struct Recovery {
    required: Vec<Requirement>,
    devices: BTreeMap<Vec<u8>, Device>,
    slots: usize,
}

impl History {
    pub(super) fn resolve_guardians(
        &self,
        entry: &KeylogEntry,
        options: &VerifyLogOptions<'_>,
    ) -> Result<Recovery, KeylogError> {
        let at = self.entries.len();
        let invalid = |reason: String| KeylogError::Invalid { at, reason };
        let mut heads = Vec::new();
        let mut missing = Vec::new();
        // Collect every missing head in signer order before evaluating any
        // suite. A wrongly indexed history is a caller error, not a bad log.
        for pin in entry.guardian_signers.iter().flatten() {
            let person = &pin.person;
            let state = options.guardian_logs.and_then(|logs| logs.get(person));
            if let Some(log) = state {
                if log.person != *person {
                    return Err(KeylogError::Caller(format!(
                        "The guardian logs file the key log of {} under {person}.",
                        log.person
                    )));
                }
            }
            match state.and_then(|log| log.entries.iter().find(|item| item.id == pin.keylog)) {
                Some(head) => heads.push((person, &head.entry)),
                None => missing.push(person.clone()),
            }
        }
        if !missing.is_empty() {
            return Err(KeylogError::CannotVerify {
                at,
                reason: format!(
                    "The reader does not have the required key log head for guardian(s): {}.",
                    missing.join(", ")
                ),
                missing_guardians: missing,
            });
        }

        let mut recovery = Recovery::default();
        for (person, head) in heads {
            let mut required_hardware = false;
            for id in &head.suites {
                let Some(info) = suite_info(id).filter(|s| s.id == id) else {
                    return Err(KeylogError::unavailable(at,format!("Guardian {person} requires a suite this reader does not support: {id}.")));
                };
                if !info.allows_recovery() {
                    return Err(invalid(format!(
                        "Guardian {person} uses a suite that is not allowed for recovery: {id}."
                    )));
                }
                required_hardware |= info.is_hardware();
            }

            let index = recovery.required.len();
            let mut hardware = false;
            for key in &head.devices {
                let Ok(parsed) = read_public_key(key) else {
                    continue;
                };
                let Some(suite) = suite_info(&parsed.key_type) else {
                    continue;
                };
                // The hardware rule covers every device on the head, even
                // when a particular key cannot sign for this person.
                hardware |= suite.is_hardware();
                let line = format!("{} {}", parsed.key_type, encode_base64(&parsed.blob));
                if !suite.allows_recovery()
                    || self.devices.contains(&line)
                    || entry.devices.contains(&line)
                    || self.rotated.contains(&line)
                {
                    continue;
                }
                let device = recovery
                    .devices
                    .entry(parsed.blob)
                    .or_insert_with(|| Device {
                        holders: Vec::new(),
                        suite,
                    });
                if device.holders.last() != Some(&index) {
                    device.holders.push(index);
                }
            }
            recovery.slots += head.suites.len() + usize::from(hardware && !required_hardware);
            recovery.required.push(Requirement {
                person: person.clone(),
                suites: head.suites.clone(),
                hardware,
                usable: Votes::default(),
                shared: Votes::default(),
            });
        }
        Ok(recovery)
    }
}

impl Recovery {
    pub(super) fn slots(&self) -> usize {
        self.slots
    }

    pub(super) fn verify<'a>(
        mut self,
        at: usize,
        signatures: impl Iterator<Item = (String, Vec<u8>, &'a str)>,
        bytes: &[u8],
        options: &VerifyLogOptions<'_>,
    ) -> Result<(), KeylogError> {
        let invalid = |reason: String| KeylogError::Invalid { at, reason };
        let bad = || invalid("A signature of the entry is missing or bad.".into());
        for (namespace, blob, text) in signatures {
            if namespace != GUARDIAN_RECOVER_NAMESPACE {
                return Err(bad());
            }
            let device = self.devices.get(&blob).ok_or_else(bad)?;
            if options
                .unsupported_guardian_suites
                .contains(&device.suite.id)
            {
                return Err(KeylogError::unavailable(
                    at,
                    format!("This reader cannot check {} signatures.", device.suite.id),
                ));
            }
            let policy = SshSigPolicy::xpscapes(GUARDIAN_RECOVER_NAMESPACE, blob);
            match verify_signature(text, bytes, &policy) {
                SshSigResult::Invalid(_) => return Err(bad()),
                SshSigResult::Unsupported(why) => return Err(KeylogError::unavailable(at, why)),
                SshSigResult::Valid { .. } => {}
            }
            // Verify the signature once. A shared key never counts for any
            // holder, but keep the cause for the first unmet requirement.
            for &index in &device.holders {
                let req = &mut self.required[index];
                let votes = if device.holders.len() == 1 {
                    &mut req.usable
                } else {
                    &mut req.shared
                };
                votes.suites.insert(device.suite.id);
                votes.hardware |= device.suite.is_hardware();
            }
        }
        for req in self.required {
            let shared = || {
                invalid(format!(
                    "A key is shared between guardians and cannot sign for {}.",
                    req.person
                ))
            };
            for suite in &req.suites {
                if req.usable.suites.contains(suite.as_str()) {
                    continue;
                }
                if req.shared.suites.contains(suite.as_str()) {
                    return Err(shared());
                }
                return Err(invalid(format!(
                    "A signature from guardian {} for suite {suite} is missing or bad.",
                    req.person
                )));
            }
            if req.hardware && !req.usable.hardware {
                if req.shared.hardware {
                    return Err(shared());
                }
                return Err(invalid(format!(
                    "A hardware signature from guardian {} is missing or bad.",
                    req.person
                )));
            }
        }
        Ok(())
    }
}
