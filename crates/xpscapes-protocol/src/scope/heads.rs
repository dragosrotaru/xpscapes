//! Count signatures on a list of current grants using the newest merged
//! records. A signature on a release has a different namespace and lifetime.
use super::{decode_head, Form, ScopeHead, HEAD_NAMESPACE};
use crate::devices::{independent_with, Devices};
use crate::release_policy::{HeadSigners, LogState, ReleaseSignature};
use crate::sshsig::{read_public_key, verify_signature, SshSigPolicy, SshSigResult};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, PartialEq, Eq)]
pub struct HeadCount {
    pub head: ScopeHead,
    pub counted: BTreeSet<String>,
    /// One independently verified proof for each counted person, in person order.
    pub signatures: Vec<ReleaseSignature>,
    pub missing: BTreeSet<String>,
    pub unsupported: BTreeSet<String>,
}

/// The caller applies the threshold and the exclusion of delegate owners
/// for the selected scope after this count. Never count a retained device.
/// Without a root policy the default ban on guardian histories applies.
pub fn counted_signers(
    bytes: &[u8],
    signatures: &[ReleaseSignature],
    logs: &BTreeMap<String, LogState>,
    eligible: &HeadSigners,
) -> Form<HeadCount> {
    counted_with_policy(bytes, signatures, logs, eligible, true)
}

pub(super) fn counted_with_policy(
    bytes: &[u8],
    signatures: &[ReleaseSignature],
    logs: &BTreeMap<String, LogState>,
    eligible: &HeadSigners,
    forbid_guardians: bool,
) -> Form<HeadCount> {
    let head = decode_head(bytes, signatures)?;
    let items: BTreeMap<_, _> = signatures.iter().map(|s| (item_key(s), s)).collect();
    Ok(count(
        head,
        bytes,
        items.into_values(),
        logs,
        eligible,
        forbid_guardians,
    ))
}

// Use indices into the reader's immutable input. A retained copy never
// takes ownership of an unbounded list of unverified proofs.
#[derive(Debug)]
pub(super) struct PooledHead {
    head: ScopeHead,
    file: usize,
    items: Vec<(usize, usize)>,
}

fn item_key(s: &ReleaseSignature) -> (&str, &str, &str) {
    (&s.person, &s.key, &s.signature)
}

/// Each file must pass its own shape and size checks before it joins a
/// pool. Partial copies of the same statement can supply different votes.
/// A bad file contributes nothing, even if another file has identical bytes.
pub(super) fn pool(files: &[super::HeadFile<'_>], root: &super::RootRef) -> Vec<PooledHead> {
    let mut pools = BTreeMap::new();
    for (i, file) in files.iter().enumerate() {
        let Ok(head) = decode_head(file.bytes, file.signatures) else {
            continue;
        };
        if head.root != *root {
            continue;
        }
        let (_, _, items) = pools
            .entry(head.id.clone())
            .or_insert_with(|| (head, i, BTreeMap::new()));
        for (j, sig) in file.signatures.iter().enumerate() {
            items.entry(item_key(sig)).or_insert((i, j));
        }
    }
    pools
        .into_values()
        .map(|(head, file, items)| PooledHead {
            head,
            file,
            items: items.into_values().collect(),
        })
        .collect()
}

pub(super) fn counts(
    w: &super::ScopeWalk,
    input: &super::ScopeInput<'_>,
    eligible: &HeadSigners,
) -> Vec<HeadCount> {
    let forbid_guardians = w
        .steps
        .last()
        .is_none_or(|top| top.policy.content.forbid_guardians != Some(false));
    w.heads
        .iter()
        .map(|pool| {
            let items = pool
                .items
                .iter()
                .map(|&(i, j)| &input.heads[i].signatures[j]);
            count(
                pool.head.clone(),
                input.heads[pool.file].bytes,
                items,
                input.logs,
                eligible,
                forbid_guardians,
            )
        })
        .collect()
}

fn count<'a>(
    head: ScopeHead,
    bytes: &[u8],
    signatures: impl Iterator<Item = &'a ReleaseSignature>,
    logs: &BTreeMap<String, LogState>,
    eligible: &HeadSigners,
    forbid_guardians: bool,
) -> HeadCount {
    let listed = |person: &String| eligible.owners.binary_search(person).is_ok();
    let mut missing = BTreeSet::new();
    let mut unsupported = BTreeSet::new();
    let mut devices = BTreeMap::<String, Devices>::new();
    let mut uncertain = BTreeSet::new();
    // Both entry points supply distinct items in UTF-8 byte order.
    let mut good = Vec::new();
    for sig in signatures {
        if !listed(&sig.person) {
            continue;
        }
        if let Some(log) = logs.get(&sig.person) {
            if log.person != sig.person
                || (forbid_guardians && log.has_guardian_history())
                || !log
                    .entries
                    .last()
                    .is_some_and(|row| row.id == log.head && row.entry.devices.contains(&sig.key))
            {
                continue;
            }
        }
        let Ok(key) = read_public_key(&sig.key) else {
            continue;
        };
        // A head is a scheduled statement from a machine. It cannot
        // authorize a release or replace the owner's approval of a grant.
        let policy = SshSigPolicy {
            namespace: HEAD_NAMESPACE.into(),
            key: key.blob,
            application: crate::sshsig::XPSCAPES_APPLICATION.into(),
            present: false,
            verified: false,
            counter_above: None,
        };
        match verify_signature(&sig.signature, bytes, &policy) {
            SshSigResult::Valid { .. } if !logs.contains_key(&sig.person) => {
                missing.insert(sig.person.clone());
                uncertain.insert(sig.key.clone());
            }
            SshSigResult::Valid { .. } => {
                good.push(sig);
                devices
                    .entry(sig.person.clone())
                    .or_default()
                    .record_alternative(&sig.key);
            }
            SshSigResult::Invalid(_) => {}
            SshSigResult::Unsupported(_) => {
                unsupported.insert(sig.person.clone());
            }
        }
    }
    let approvals = independent_with(&devices, uncertain);
    let signatures = selected(good, &approvals);
    let counted = approvals.people;
    unsupported.retain(|p| !counted.contains(p));
    HeadCount {
        head,
        signatures,
        counted,
        missing,
        unsupported,
    }
}

fn selected(
    items: Vec<&ReleaseSignature>,
    approvals: &crate::devices::Approvals,
) -> Vec<ReleaseSignature> {
    let mut result = BTreeMap::new();
    for sig in items {
        if approvals.people.contains(&sig.person) && approvals.independent_key(&sig.key) {
            result.entry(&sig.person).or_insert(sig);
        }
    }
    result.into_values().cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sha256::from_hex;

    fn examples() -> crate::codec::JsonValue {
        use crate::codec::parse_json;

        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/protocol/test-vectors/scope-v1.json");
        parse_json(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn example() -> (Vec<u8>, Vec<ReleaseSignature>) {
        use crate::scope::head_signatures;
        let doc = examples();
        let row = doc
            .get("heads")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row.get("id").and_then(|v| v.as_str()).is_some())
            .unwrap();
        let raw = from_hex(row.get("bytes").unwrap().as_str().unwrap()).unwrap();
        (
            raw,
            head_signatures(row.get("signatures").unwrap()).unwrap(),
        )
    }

    #[test]
    fn pooling_deduplicates_valid_files_and_discards_whole_malformed_copies() {
        use super::super::HeadFile;
        let (raw, items) = example();
        let head = decode_head(&raw, &items).unwrap();
        let original = HeadFile {
            bytes: &raw,
            signatures: &items[..1],
        };
        let mut other = items[0].clone();
        other.signature.clear();
        let second = HeadFile {
            bytes: &raw,
            signatures: std::slice::from_ref(&other),
        };
        let mut bad = items[0].clone();
        bad.signature.push('x');
        let too_many = vec![bad; 17];
        let invalid = HeadFile {
            bytes: &raw,
            signatures: &too_many,
        };
        let groups = pool(&[invalid, original, second, original], &head.root);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].file, 1);
        assert_eq!(groups[0].items, [(2, 0), (1, 0)]);
        assert!(pool(
            &[original],
            &super::super::RootRef {
                branch: format!("{}-other", head.root.branch),
                ..head.root
            }
        )
        .is_empty());
    }

    #[test]
    fn only_a_valid_proof_can_request_an_eligible_persons_missing_log() {
        let (raw, mut items) = example();
        let head = decode_head(&raw, &items).unwrap();
        let eligible = HeadSigners {
            owners: head.signers,
            threshold: 1,
        };
        items.truncate(1);
        let logs = BTreeMap::new();
        let valid = counted_signers(&raw, &items, &logs, &eligible).unwrap();
        assert!(valid.counted.is_empty());
        assert!(valid.missing.contains(&items[0].person));
        assert_eq!(valid.missing.len(), 1);

        // A change of owners can replace every signer. A proof from
        // the old group cannot justify fetching that person's history.
        let replacement = HeadSigners {
            owners: vec![crate::sha256::keylog_id(b"new owner")],
            threshold: 1,
        };
        let former = counted_signers(&raw, &items, &logs, &replacement).unwrap();
        assert!(former.counted.is_empty() && former.missing.is_empty());

        items[0].signature.clear();
        let invalid = counted_signers(&raw, &items, &logs, &eligible).unwrap();
        assert!(invalid.missing.is_empty());
        assert!(invalid.counted.is_empty());
    }

    #[test]
    fn guardian_history_excludes_a_head_signer_only_under_the_default_policy() {
        use super::super::walk::first_choice;
        use crate::scope::load_bootstrap;

        let (raw, proof) = example();
        let head = decode_head(&raw, &proof).unwrap();
        let doc = examples();
        let row = doc
            .get("bootstraps")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row.get("chain").and_then(|v| v.as_str()) == Some(head.root.chain.as_str()))
            .unwrap();
        let pin = load_bootstrap(&from_hex(row.get("bytes").unwrap().as_str().unwrap()).unwrap())
            .unwrap();
        let mut policy = pin.first;
        let group = policy.content.head_signers.as_ref().unwrap();
        let mut logs: BTreeMap<_, _> = pin
            .logs
            .into_iter()
            .map(|log| (log.person.clone(), log))
            .collect();
        let person = &proof[0].person;
        assert!(counted_signers(&raw, &proof, &logs, group)
            .unwrap()
            .counted
            .contains(person));

        // Keep the signed proof unchanged. Only the merged history differs.
        logs.get_mut(person).unwrap().ever_had_guardians = true;
        let denied = counted_signers(&raw, &proof, &logs, group).unwrap();
        assert!(
            denied.counted.is_empty() && denied.signatures.is_empty() && denied.missing.is_empty()
        );
        assert_eq!(
            first_choice(&logs[person], "unsettled", &policy),
            Some(None)
        );

        policy.content.forbid_guardians = Some(false);
        let accepted = counted_with_policy(
            &raw,
            &proof,
            &logs,
            group,
            policy.content.forbid_guardians != Some(false),
        )
        .unwrap();
        assert!(accepted.counted.contains(person));
        assert_eq!(first_choice(&logs[person], "unsettled", &policy), None);
    }

    #[test]
    fn only_independent_devices_count_even_if_a_log_is_missing() {
        let mut people = BTreeMap::<String, Devices>::new();
        for (device, person) in [
            ("shared", "Jane"),
            ("shared", "Ben"),
            ("alternate", "Jane"),
            ("alternate", "Jane"),
            ("unconfirmed", "Ben"),
        ] {
            people
                .entry(person.to_owned())
                .or_default()
                .record_alternative(device);
        }
        let uncertain = BTreeSet::from(["unconfirmed".to_owned()]);
        assert_eq!(
            independent_with(&people, uncertain).people,
            BTreeSet::from(["Jane".to_owned()])
        );
    }
}
