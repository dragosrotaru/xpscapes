//! A scoped release uses one grant on one branch. Keep the grant walk,
//! saved release and offered records together for the whole check.
use super::{
    delegate::{delegate, saved_segment},
    follow_scope,
    history::{covering, CutSource, History},
    live::live_deadline,
    reader_of,
    walk::{invalid, missing},
    ClosedBy, Failure, Reader, Role, ScopeInput, ScopeWalk,
};
use crate::release_policy::{
    decode_scoped_release, verify_release_with_history, Checkpoint, ExpectedRelease, Freshness,
    OwnerPolicy, Release, ReleaseReader, ReleaseSignature, BAD_CHECKPOINT, MAX_RELEASE_BYTES,
};
use crate::rotation::Need;
use crate::sha256::{is_valid_stmt_id, statement_id};

/// Delay parsing an untrusted saved position until the role, place and
/// permission history have been checked. A broken file must not be treated
/// as permission to start again with no saved position.
pub enum SavedCheckpoint<'a> {
    Known(&'a Checkpoint),
    Json(&'a crate::codec::JsonValue),
}

impl SavedCheckpoint<'_> {
    fn read(self) -> Result<Option<Checkpoint>, Failure> {
        let saved = match self {
            Self::Known(point) => point.clone(),
            Self::Json(crate::codec::JsonValue::Null) => return Ok(None),
            Self::Json(value) => {
                Checkpoint::from_json(value).map_err(|_| invalid("D-RELEASE", BAD_CHECKPOINT))?
            }
        };
        if !saved.segment.as_deref().is_some_and(is_valid_stmt_id) || !in_segment(&saved).plain() {
            return Err(invalid("D-RELEASE", BAD_CHECKPOINT));
        }
        Ok(Some(saved))
    }
}

pub struct CheckOptions<'a> {
    pub now_ms: i64,
    pub checkpoint: Option<SavedCheckpoint<'a>>,
    /// Other release records held locally, in any order, for cuts and checkpoints.
    pub held: &'a [&'a [u8]],
    /// Ordered successors used by the ordinary release verifier for retention.
    pub later: &'a [&'a [u8]],
    pub expected: Option<&'a ExpectedRelease<'a>>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Accepted {
    pub freshness: Freshness,
    pub policy: OwnerPolicy,
    pub checkpoint: Checkpoint,
    pub usable_until: Option<i64>,
    pub warnings: Vec<String>,
}

impl Accepted {
    pub fn may_keep(&self, now_ms: i64) -> bool {
        self.usable_until.is_none_or(|end| now_ms < end)
    }
}

fn dropped(w: &ScopeWalk, change: &str, n: i64) -> Failure {
    invalid("D-DROPPED", format!("The root owners changed the owners of the root in {change} and did not keep the grants of {} {} that cover release {n}. Ask the root owners for a new grant.", w.project, w.branch))
}

fn ended(w: &ScopeWalk, change: &str) -> Failure {
    let place = format!("{} {}", w.project, w.branch);
    invalid("D-DROPPED",format!("The change of owners {change} of the root carries grants of {place} that do not follow the chain. No new release of {place} is valid. Ask the root owners for a change of owners of the root that leaves out {place}, and then a new grant."))
}

fn uncovered(w: &ScopeWalk, r: &Release, input: &ScopeInput<'_>) -> Failure {
    if let Some(change) = &w.ended {
        return ended(w, change);
    }
    let place = format!("{} {}", r.project, r.branch);
    if let Some(last) = w
        .segments
        .last()
        .filter(|s| s.closed_by == Some(ClosedBy::Revoke))
    {
        if let Some(n) = last.end.filter(|&end| r.sequence > end) {
            let id = last.end_id.as_deref().unwrap_or("none");
            return invalid("D-NOT-COVERED", format!("The root owners ended the grant for {place} at release {n} ({id}). No release after it is valid until they make a new grant."));
        }
    }
    if w.segments.is_empty() {
        let root = &w.root;
        let reason = format!(
            "This reader holds no grant of {place} under the root {} {} {}. Get it: xpscapes verify --fetch.",
            root.project, root.branch, root.chain
        );
        return missing("D-NONE", reason, w.first_grant_needs(input.logs));
    }
    if r.sequence < w.segments[0].start && !w.dropped.is_empty() {
        if let Some(id) = &w.last_omission {
            return dropped(w, id, r.sequence);
        }
    }
    invalid(
        "D-NOT-COVERED",
        format!(
            "No grant of the root covers release {} of {place}. Ask the root owners for a grant.",
            r.sequence
        ),
    )
}

fn in_segment(cp: &Checkpoint) -> Checkpoint {
    Checkpoint {
        segment: None,
        ..cp.clone()
    }
}

/// Only the first release after a change names the new policy in its
/// record. Every saved position uses the step the reader actually verified.
fn accepted_checkpoint(
    saved: Option<&Checkpoint>,
    id: String,
    sequence: i64,
    rotation: Option<String>,
    opener: &str,
) -> Result<Checkpoint, Failure> {
    let accepted = Checkpoint {
        id,
        sequence,
        rotation,
        segment: Some(opener.into()),
    };
    if saved.is_some_and(|cp| cp.id == accepted.id && cp != &accepted) {
        return Err(invalid("D-RELEASE", BAD_CHECKPOINT));
    }
    Ok(accepted)
}

/// The ordinary verifier can name a missing owner log in its explanation
/// alone. The scoped reader also tells the caller which updates to fetch.
fn release_needs(
    mut needs: Vec<Need>,
    release: &Release,
    steps: &[crate::rotation::Step],
    logs: &std::collections::BTreeMap<String, crate::release_policy::LogState>,
) -> Vec<Need> {
    let version = release.policy_version.unwrap_or(1);
    let owners = steps
        .iter()
        .find(|step| step.version == version)
        .map(|step| &step.policy.content.owners);
    let mut missing = std::collections::BTreeSet::new();
    for signer in &release.signers {
        if owners.is_some_and(|set| set.contains(&signer.person))
            && !logs.get(&signer.person).is_some_and(|log| {
                log.person == signer.person && log.entries.iter().any(|e| e.id == signer.keylog)
            })
        {
            missing.insert(&signer.person);
        }
    }
    // Keep the ordinary reader's order. Only the extra requests are sorted.
    needs.extend(missing.into_iter().map(|person| Need::Keylog {
        person: person.clone(),
        after: None,
    }));
    let mut seen = std::collections::BTreeSet::new();
    needs.retain(|item| seen.insert(crate::rotation::need_key(item)));
    needs
}

/// One immutable set of records and histories. The walk, retained
/// heads and release decision all see the same bounded input.
pub struct ScopeReader<'a> {
    input: ScopeInput<'a>,
    walked: Result<ScopeWalk, Failure>,
}

impl<'a> ScopeReader<'a> {
    pub fn new(input: ScopeInput<'a>) -> Self {
        Self {
            input,
            walked: follow_scope(input),
        }
    }

    pub fn walk(&self) -> Result<&ScopeWalk, &Failure> {
        self.walked.as_ref()
    }

    /// Return the signers of the verified root and their retained heads.
    /// A failed grant walk can still have a valid root and signed heads.
    pub fn keep_heads(
        &self,
        now_ms: i64,
        holder: super::Holder,
    ) -> Option<(crate::release_policy::HeadSigners, Vec<super::HeadCount>)> {
        match self.head_retention(now_ms, holder) {
            super::HeadRetention::Counted(group, kept) => Some((group, kept)),
            _ => None,
        }
    }

    // A failed grant walk can still leave the root verifiable. Retention
    // and rechecking must use the same current root, including its exceptions.
    fn with_holder_root<T>(&self, check: impl FnOnce(&ScopeWalk) -> T) -> Option<T> {
        match self.walk() {
            Ok(walk) => Some(check(walk)),
            Err(_) => super::walk::holder_root(self.input)
                .ok()
                .as_ref()
                .map(check),
        }
    }

    /// Recheck a retained head against the current root and merged logs.
    pub fn reopen_head(
        &self,
        bytes: &[u8],
        signatures: &[ReleaseSignature],
    ) -> Result<super::HeadCount, &'static str> {
        self.with_holder_root(|walk| {
            let top = walk.steps.last().ok_or("Missing root policy.")?;
            let policy = &top.policy.content;
            let group = policy
                .head_signers
                .as_ref()
                .ok_or("Missing head signers.")?;
            let result = super::heads::counted_with_policy(
                bytes,
                signatures,
                self.input.logs,
                group,
                policy.forbid_guardians != Some(false),
            )?;
            if result.head.root != walk.root {
                return Err("The retained head belongs to another root.");
            }
            Ok(result)
        })
        .ok_or("Missing verified root.")?
    }

    /// Decide what to store without treating a disputed root as approval.
    pub fn head_retention(&self, now_ms: i64, holder: super::Holder) -> super::HeadRetention {
        use super::HeadRetention;
        if self.input.pin.is_none() || self.input.heads.len() > super::walk::MAX_HEADS {
            return HeadRetention::Empty;
        }
        self.with_holder_root(|walk| {
            match super::retention::keep_heads(walk, &self.input, now_ms, holder) {
                Some((group, kept)) => HeadRetention::Counted(group, kept),
                None => HeadRetention::Empty,
            }
        })
        .unwrap_or(HeadRetention::Unchanged)
    }

    pub fn verify(
        &self,
        bytes: &[u8],
        signatures: &[ReleaseSignature],
        options: CheckOptions<'_>,
    ) -> Result<Accepted, Failure> {
        let input = self.input;
        let walked = self.walk();
        // A malformed role name never selects the ordinary reader.
        if matches!(&walked, Err(Failure::Invalid { code: "D-ROLE", .. })) {
            return Err(walked.unwrap_err().clone());
        }
        if bytes.len() > MAX_RELEASE_BYTES {
            return Err(invalid("D-RELEASE", "The release record is too large."));
        }
        let r = decode_scoped_release(bytes).map_err(|reason| invalid("D-RELEASE", reason))?;
        if r.project != input.project || r.branch != input.branch {
            return Err(invalid(
                "D-PLACE",
                format!(
                    "The release is for {} {}, not for {} {}.",
                    r.project, r.branch, input.project, input.branch
                ),
            ));
        }
        let w = walked.map_err(Clone::clone)?;
        let id = statement_id(bytes);
        let history = History::read(&r, &id, options.held).with_records(w);
        let position = options
            .checkpoint
            .map(SavedCheckpoint::read)
            .transpose()?
            .flatten();
        let cp = position.as_ref();
        let registry = reader_of(&r.project) == Reader::Scoped(Role::Registry);

        // A saved grant can be absent, missing or cut short. Check all
        // three before recognizing a release already accepted on this machine.
        if let Some(saved) = cp {
            saved_segment(w, &input, &history, saved)?;
        }
        // Only the live permission and clock checks may be skipped. A saved
        // position does not supply the signature or choose the owner's policy.
        let recheck = cp.is_some_and(|p| p.id == id) && !registry;
        // A registry can send a reader to other machines and therefore
        // needs a current grant even when the release itself has not changed.
        let seg = covering(w, r.sequence).ok_or_else(|| uncovered(w, &r, &input))?;
        let usable_until = if let Some(end) = seg.end {
            if registry {
                return Err(invalid("D-ENDED", format!("The grant {} of {} {} ended at release {end}. A registry counts only under the live grant. Get the newest registry: xpscapes verify --fetch.", seg.opener, r.project, r.branch)));
            }
            if let Some(cut) = &seg.end_id {
                history.check_cut(&r, &id, cut, end, CutSource::root(w, seg))?;
            }
            None
        } else if recheck {
            None
        } else {
            if let Some(change) = &w.ended {
                return Err(ended(w, change));
            }
            Some(live_deadline(w, seg, &input, options.now_ms, cp, &history)?)
        };

        // The first release starts exactly where the earlier grant
        // stopped. Apply only ownership changes allowed by this grant.
        if r.sequence == seg.start {
            history.check_first(&r, w, seg)?;
        }
        let local_cp = cp.filter(|point| point.segment.as_ref() == Some(&seg.opener));
        let path = delegate(w, seg, &input, &history, local_cp)?;
        if let Some(change) = path.disallowed(&r) {
            return Err(invalid("D-BOUNDS", format!("The release is under the change of owners {change} of the delegate, which grant {} does not allow.", seg.opener)));
        }
        history.check_delegate_cuts(
            &r,
            &id,
            path.steps
                .iter()
                .filter_map(|step| step.cut.as_ref().zip(step.rotation.as_deref())),
        )?;

        // Reuse the ordinary reader inside one segment. Compare the
        // release chain with the original checkpoint even across a handover.
        let position = local_cp.map(in_segment);
        let mut reader = ReleaseReader::new(input.logs, &path.steps);
        reader.pending = &path.pending;
        reader.candidates = &path.candidates;
        reader.records = input.records;
        reader.expected = options.expected;
        reader.checkpoint = position.as_ref();
        reader.later = options.later;
        let result = verify_release_with_history(bytes, signatures, reader);
        if result.status != "verified" {
            let reason = result
                .reason
                .unwrap_or_else(|| "This release cannot be checked.".to_owned());
            return Err(if result.status == "cannot-verify" {
                let need =
                    release_needs(result.need.unwrap_or_default(), &r, &path.steps, input.logs);
                missing("D-RELEASE", reason, need)
            } else {
                invalid("D-RELEASE", reason)
            });
        }
        let freshness = history.freshness(&r, &id, cp)?;
        let checkpoint = accepted_checkpoint(cp, id, r.sequence, result.rotation, &seg.opener)?;
        Ok(Accepted {
            freshness,
            policy: result
                .policy
                .ok_or_else(|| invalid("D-RELEASE", "Missing verified policy."))?,
            checkpoint,
            usable_until,
            warnings: result.warnings,
        })
    }
}
pub fn verify_scoped(
    bytes: &[u8],
    signatures: &[ReleaseSignature],
    input: ScopeInput<'_>,
    options: CheckOptions<'_>,
) -> Result<Accepted, Failure> {
    ScopeReader::new(input).verify(bytes, signatures, options)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_malformed_checkpoint_is_a_refusal_and_null_means_no_position() {
        use crate::codec::parse_json;
        for text in ["false", "0", "[]", "{}", r#"{"segment":null}"#] {
            let value = parse_json(text).unwrap();
            assert_eq!(
                SavedCheckpoint::Json(&value).read(),
                Err(invalid("D-RELEASE", BAD_CHECKPOINT))
            );
        }
        assert_eq!(
            SavedCheckpoint::Json(&crate::codec::JsonValue::Null).read(),
            Ok(None)
        );
    }

    #[test]
    fn unreadable_records_have_a_single_public_reason() {
        for bytes in [b"".as_slice(), b"unreadable", &[0xff]] {
            assert_eq!(
                decode_scoped_release(bytes).unwrap_err(),
                "The record does not have the fields of a release."
            );
        }
    }

    #[test]
    fn release_needs_name_only_owners_with_absent_or_incomplete_logs() {
        use crate::release_policy::{LogState, ReleaseSignerRef};
        use std::collections::BTreeMap;
        let (mut release, _, _) = super::super::history::tests::release(None, 0);
        release.signers = ["b", "other", "z", "a"]
            .map(|person| ReleaseSignerRef {
                person: person.into(),
                keylog: "new".into(),
            })
            .to_vec();
        let mut steps = super::super::walk::tests::open_walk().steps;
        steps[0].policy.content.owners = vec!["b".into()];
        let mut next = steps[0].clone();
        next.version = 2;
        next.policy.content.owners = vec!["a".into(), "z".into()];
        steps.push(next);
        let logs = BTreeMap::from([(
            "b".into(),
            LogState {
                person: "b".into(),
                head: "old".into(),
                entries: vec![],
                ever_had_guardians: false,
                attested_devices: Default::default(),
                unrecognized_attestations: Default::default(),
            },
        )]);
        let need = |person: &str| Need::Keylog {
            person: person.into(),
            after: None,
        };
        assert_eq!(release_needs(vec![], &release, &steps, &logs), [need("b")]);
        release.policy_version = Some(2);
        let change = Need::Change { version: 3 };
        assert_eq!(
            release_needs(vec![change.clone()], &release, &steps, &logs),
            [change.clone(), need("a"), need("z")]
        );
        assert_eq!(
            release_needs(vec![need("z"), change.clone()], &release, &steps, &logs),
            [need("z"), change.clone(), need("a")]
        );
        release.policy_version = Some(3);
        assert_eq!(
            release_needs(vec![change.clone()], &release, &steps, &logs),
            [change]
        );
    }

    #[test]
    fn later_releases_under_the_same_policy_recheck_with_the_verified_rotation() {
        let rotation = Some(statement_id(b"ownership change"));
        let opener = statement_id(b"first grant");
        let id = statement_id(b"second release after change");
        let saved = accepted_checkpoint(None, id.clone(), 3, rotation.clone(), &opener).unwrap();
        assert_eq!(
            accepted_checkpoint(Some(&saved), id.clone(), 3, rotation, &opener),
            Ok(saved.clone())
        );
        assert!(matches!(
            accepted_checkpoint(Some(&saved), id, 3, None, &opener),
            Err(Failure::Invalid {
                code: "D-RELEASE",
                reset: None,
                ..
            })
        ));
    }
}
