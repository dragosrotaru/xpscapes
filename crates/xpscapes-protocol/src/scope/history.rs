//! Links between releases at the same place. A number alone cannot prove
//! that a release precedes an owner's chosen cut.
use super::{
    walk::{invalid, missing},
    Failure, ScopeWalk, Segment,
};
use crate::release_policy::{decode_release, Checkpoint, Freshness, Release, MAX_RELEASE_BYTES};
use crate::rotation::{Cut, Need};
use crate::sha256::statement_id;
use std::collections::{BTreeMap, BTreeSet};

pub(super) const MAX_LINKS: i64 = 1024;
// At the distance limit the other path may also need the release at
// the checkpoint's own height to identify its predecessor for a reset.
const MAX_PROOFS: usize = MAX_LINKS as usize + 1;

enum LinkError<'a> {
    Missing(&'a str),
    Wrong(String),
    TooFar,
}

impl LinkError<'_> {
    fn cut(self, message: String) -> Failure {
        match self {
            Self::Missing(id) => missing(
                "D-CUT-CHAIN",
                message,
                vec![Need::Record { id: id.to_owned() }],
            ),
            Self::Wrong(reason) => invalid("D-CUT", reason),
            Self::TooFar => missing(
                "D-CUT-CHAIN",
                "The cut is more than 1,024 releases away.",
                vec![],
            ),
        }
    }
}

#[cfg_attr(test, derive(Default))]
pub(super) struct History {
    place: String,
    by_id: BTreeMap<String, Release>,
    // Keep IDs of rejected bytes. Another fetch of those exact bytes
    // cannot repair an impossible predecessor.
    unusable: BTreeSet<String>,
}

/// A root names a last release when it closes a grant. A delegate names
/// one in a change of owners. Keep the naming record for an unusable link.
#[derive(Clone, Copy)]
pub(super) enum CutSource<'a> {
    Root { opener: &'a str, closer: &'a str },
    Delegate(&'a str),
}

/// A revoke that keeps no releases inherits the previous cut. Look up
/// the grant or revoke that actually named that release.
fn cut_namer<'a>(walk: &'a ScopeWalk, id: &str, sequence: i64) -> Option<&'a str> {
    walk.chain.iter().find_map(|record| {
        let cut = walk.records.get(record)?.valid_through.as_ref()?;
        (cut.sequence == sequence && cut.id == id).then_some(record.as_str())
    })
}

impl<'a> CutSource<'a> {
    pub(super) fn root(walk: &'a ScopeWalk, seg: &'a Segment) -> Self {
        let closer = walk
            .chain
            .windows(2)
            .find(|pair| pair[0] == seg.live)
            .map_or(seg.live.as_str(), |pair| pair[1].as_str());
        Self::Root {
            opener: &seg.opener,
            closer: seg
                .end_id
                .as_deref()
                .zip(seg.end)
                .and_then(|(id, end)| cut_namer(walk, id, end))
                .unwrap_or(closer),
        }
    }

    fn origin(self) -> &'a str {
        match self {
            Self::Root { closer, .. } => closer,
            Self::Delegate(change) => change,
        }
    }

    fn label(self) -> String {
        match self {
            Self::Root { opener, .. } => format!("the last valid release of grant {opener}"),
            Self::Delegate(_) => "where the owners of the delegate changed".into(),
        }
    }
}

impl History {
    pub(super) fn read(current: &Release, id: &str, held: &[&[u8]]) -> Self {
        let mut by_id = BTreeMap::new();
        let mut unusable = BTreeSet::new();
        // The evidence importer enforces the file limit. The reader considers
        // only the bounded prefix, then always includes the release being checked.
        for &data in held.iter().take(MAX_PROOFS) {
            let held = statement_id(data);
            if data.len() > MAX_RELEASE_BYTES {
                unusable.insert(held);
                continue;
            }
            match decode_release(data) {
                Ok(record)
                    if record.project == current.project && record.branch == current.branch =>
                {
                    by_id.insert(held, record);
                }
                _ => {
                    unusable.insert(held);
                }
            }
        }
        by_id.insert(id.to_owned(), current.clone());
        Self {
            place: format!("{} {}", current.project, current.branch),
            by_id,
            unusable,
        }
    }

    /// A grant, an unrelated record or junk in the walk is still held.
    /// Only the release input can supply a usable chain link.
    pub(super) fn with_records(mut self, walk: &ScopeWalk) -> Self {
        self.unusable.extend(
            walk.record_ids()
                .iter()
                .filter(|id| !self.by_id.contains_key(*id))
                .cloned(),
        );
        self
    }

    pub(super) fn get(&self, id: &str) -> Option<&Release> {
        self.by_id.get(id)
    }

    fn wrong_link(&self, from: &str, id: &str, n: i64) -> String {
        format!("The record {from} names {id} as release {n} of {}, but {id} is not that release. Tell the root owners.", self.place)
    }

    /// A named endpoint can be absent when the next release identifies
    /// it. If it is present, it must have the right place and number.
    fn back_to<'a>(
        &'a self,
        mut id: &'a str,
        mut number: i64,
        earlier: i64,
        origin: Option<&str>,
        target: Option<&str>,
    ) -> Result<&'a str, LinkError<'a>> {
        if earlier > number || number.saturating_sub(earlier) > MAX_LINKS {
            return Err(LinkError::TooFar);
        }
        let mut parent = origin;
        loop {
            // A different ID already proves a fork. Only a reset that
            // needs its predecessor must also read that other release.
            if number == earlier && target.is_some_and(|expected| expected != id) {
                return Ok(id);
            }
            let row = self.get(id);
            if self.unusable.contains(id) || row.is_some_and(|r| r.sequence != number) {
                let reason = match parent {
                    Some(from) => self.wrong_link(from, id, number),
                    None => format!("The link {id} is not release {number} of {}.", self.place),
                };
                return Err(LinkError::Wrong(reason));
            }
            if number == earlier {
                return Ok(id);
            }
            parent = Some(id);
            id = row
                .ok_or(LinkError::Missing(id))?
                .previous
                .as_deref()
                .ok_or_else(|| {
                    LinkError::Wrong(format!("Release {id} has no previous release."))
                })?;
            number -= 1;
        }
    }

    pub(super) fn holds(&self, id: &str) -> bool {
        self.by_id.contains_key(id) || self.unusable.contains(id)
    }

    /// A held release at the wrong number takes precedence over a
    /// predecessor mismatch. Check unreadable or foreign bytes last.
    pub(super) fn check_first(
        &self,
        record: &Release,
        walk: &ScopeWalk,
        seg: &Segment,
    ) -> Result<(), Failure> {
        if let Some(after) = &seg.after {
            self.check_number(after, seg.start - 1)?;
        }
        if record.previous != seg.after {
            return Err(invalid(
                "D-CUT",
                format!(
                    "The first release under grant {} must follow release {}.",
                    seg.opener,
                    seg.after.as_deref().unwrap_or("none")
                ),
            ));
        }
        if let Some(after) = seg.after.as_deref().filter(|a| self.unusable.contains(*a)) {
            let namer = cut_namer(walk, after, seg.start - 1).unwrap_or(&seg.opener);
            return Err(invalid(
                "D-CUT",
                self.wrong_link(namer, after, seg.start - 1),
            ));
        }
        Ok(())
    }

    fn check_number(&self, id: &str, n: i64) -> Result<(), Failure> {
        if let Some(r) = self.by_id.get(id).filter(|r| r.sequence != n) {
            return Err(invalid("D-CUT", format!("The grants of {} {} name release {id} as number {n}, but that release has number {}. Tell the root owners. Only a change of owners of the root that carries the record before it can replace it.", r.project, r.branch, r.sequence)));
        }
        Ok(())
    }

    pub(super) fn check_cut(
        &self,
        record: &Release,
        id: &str,
        cut: &str,
        end: i64,
        source: CutSource<'_>,
    ) -> Result<(), Failure> {
        let n = record.sequence;
        let place = format!("{} {}", record.project, record.branch);
        if matches!(source, CutSource::Root { .. }) {
            self.check_number(cut, end)?;
        }
        let label = source.label();
        if end - n > MAX_LINKS {
            let reason = format!("Release {n} is more than 1,024 releases before {cut}, {label}. No reader can verify it. Use a newer release of {place}.");
            return Err(missing("D-CUT-CHAIN", reason, vec![]));
        }
        match self.back_to(cut, end, n, Some(source.origin()), Some(id)) {
            Ok(found) if found == id => Ok(()),
            Ok(_) => Err(invalid("D-OFF-CUT", format!("Release {n} is not on the chain that ends in {cut}, {label}."))),
            Err(error) => Err(error.cut(format!("Get the releases from {} to {end} of {place}. They show if this release comes before {cut}.", n + 1))),
        }
    }

    /// Each later change can select a different path. A release can belong to
    /// the first such path and be missing from the one that follows.
    pub(super) fn check_delegate_cuts<'a>(
        &self,
        record: &Release,
        id: &str,
        cuts: impl IntoIterator<Item = (&'a Cut, &'a str)>,
    ) -> Result<(), Failure> {
        for (cut, change) in cuts {
            if cut.from > record.sequence {
                if let Some(after) = &cut.effective_after {
                    self.check_cut(record, id, after, cut.from - 1, CutSource::Delegate(change))?;
                }
            }
        }
        Ok(())
    }

    /// Follow the selected path down to a saved position. An incomplete
    /// path is neither evidence of a fork nor permission to clear a reset.
    pub(super) fn checkpoint_link<'a>(
        &'a self,
        id: &'a str,
        end: i64,
        cp: &Checkpoint,
        source: CutSource<'_>,
    ) -> Result<&'a str, Failure> {
        let place = &self.place;
        // A reset may point directly at the cut. Never propose held
        // bytes that are not the right release for this place.
        if matches!(source, CutSource::Root { .. }) {
            self.check_number(id, end)?;
        }
        if self.holds(id) && self.get(id).is_none_or(|r| r.sequence != end) {
            return Err(invalid("D-CUT", self.wrong_link(source.origin(), id, end)));
        }
        let earlier = cp.sequence.min(end);
        if end.saturating_sub(earlier) > MAX_LINKS {
            let label = source.label();
            return Err(missing("D-CUT-CHAIN", format!("Your last accepted release {earlier} is more than 1,024 releases before {id}, {label}. No reader can verify it. Move the folder of {place} aside and keep a copy. Then accept a release again."), vec![]));
        }
        let target = (earlier == 0).then_some(cp.id.as_str());
        self.back_to(id, end, earlier, Some(source.origin()), target).map_err(|err| err.cut(format!("Get the releases from {} to {end} of {place}. They show if your last accepted release comes before {id}.", earlier+1)))
    }

    /// The alternate release at the checkpoint height names the reset target.
    /// Reading it is separate from the distance between the cut and the checkpoint.
    pub(super) fn reset_predecessor<'a>(
        &'a self,
        id: &'a str,
        height: i64,
    ) -> Result<&'a str, Failure> {
        self.back_to(id, height, height - 1, None, None)
            .map_err(|err| {
                err.cut(format!(
                    "Get release {height} ({id}) of {}. It shows the release to go back to.",
                    self.place
                ))
            })
    }

    /// A missing link must stop a reset even when a lower cut exists.
    pub(super) fn saved_cut<'w>(
        &self,
        w: &'w ScopeWalk,
        cp: &Checkpoint,
    ) -> Result<Option<(&'w Segment, &'w str, i64)>, Failure> {
        let mut choices: Vec<_> = w
            .segments
            .iter()
            .flat_map(|s| {
                [
                    s.after.as_deref().map(|id| (id, s.start - 1)),
                    s.end_id.as_deref().zip(s.end),
                ]
            })
            .flatten()
            .filter(|&(id, n)| {
                n >= 0
                    && n <= cp.sequence
                    && cp.sequence - n <= MAX_LINKS
                    && !self.unusable.contains(id)
                    && self.check_number(id, n).is_ok()
            })
            .collect();
        choices.sort_by_key(|&(_, n)| std::cmp::Reverse(n));
        choices.dedup();
        for (id, n) in choices {
            let found = match self.back_to(&cp.id, cp.sequence, n, None, Some(id)) {
                Ok(found) => found,
                // This path starts at the checkpoint, not at the owners' cut.
                // An unusable link rules out every lower reset on this path.
                Err(LinkError::Wrong(_)) => return Ok(None),
                Err(err) => {
                    return Err(err.cut(format!(
                        "Get the releases from {} to {} of {} {}.",
                        n + 1,
                        cp.sequence,
                        w.project,
                        w.branch
                    )))
                }
            };
            if found == id {
                // A first grant can name its predecessor without covering it.
                // There is no valid grant to save for that earlier release.
                return Ok(covering(w, n).map(|segment| (segment, id, n)));
            }
        }
        Ok(None)
    }

    pub(super) fn freshness(
        &self,
        r: &Release,
        id: &str,
        cp: Option<&Checkpoint>,
    ) -> Result<Freshness, Failure> {
        let Some(cp) = cp else {
            return Ok(Freshness::Unknown);
        };
        if cp.id == id {
            return Ok(Freshness::Same);
        }
        if r.sequence == cp.sequence {
            return Err(invalid(
                "D-FORK",
                format!(
                    "Two releases have number {}. Tell the root owners.",
                    r.sequence
                ),
            ));
        }
        if r.sequence < cp.sequence {
            return Err(invalid(
                "D-FORK",
                "The release is older than the last release that you accepted.",
            ));
        }
        match self.back_to(id, r.sequence, cp.sequence, None, Some(&cp.id)) {
            Err(LinkError::Wrong(reason)) => Err(invalid("D-FORK",reason)),
            Err(LinkError::TooFar) => {
                let (n, m) = (cp.sequence, r.sequence);
                Err(missing("D-JUMP", format!("Release {m} is more than 1,024 releases after release {n}, the last release that you accepted. Accept a release between them first: one at most 1,024 releases after release {n}."), vec![]))
            }
            Err(LinkError::Missing(want)) => Err(missing("D-JUMP", format!("Get the releases between {} and {}.", cp.sequence, r.sequence), vec![Need::Record { id: want.into() }])),
            Ok(found) if found == cp.id => Ok(Freshness::Next),
            Ok(_) => Err(invalid("D-FORK", format!("This release does not follow the release {} that you accepted. Tell the root owners.", cp.id))),
        }
    }
}

pub(super) fn covering(w: &ScopeWalk, number: i64) -> Option<&Segment> {
    w.segments
        .iter()
        .find(|s| s.start <= number && s.end.is_none_or(|end| number <= end))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::release_policy::{encode_release, ReleaseCommit, ReleaseSignerRef};
    use crate::sha256::{keylog_id, policy_id_from_bytes};

    pub(crate) fn release(previous: Option<&str>, sequence: i64) -> (Release, Vec<u8>, String) {
        let person = keylog_id(b"owner");
        let r = Release {
            v: 1,
            kind: "release".into(),
            project: "software:xp-cli".into(),
            branch: "main".into(),
            commit: ReleaseCommit {
                algorithm: "sha1".into(),
                id: "1".repeat(40),
            },
            manifest: format!("sha256:{}", "0".repeat(64)),
            previous: previous.map(str::to_owned),
            sequence,
            policy: policy_id_from_bytes(b"first"),
            policy_version: None,
            policy_rotation: None,
            source_tree: None,
            resolves: None,
            signers: vec![ReleaseSignerRef {
                person: person.clone(),
                keylog: person,
            }],
        };
        let data = encode_release(&r).unwrap();
        let id = statement_id(&data);
        (r, data, id)
    }

    fn saved(w: &ScopeWalk, id: &str, sequence: i64) -> Checkpoint {
        Checkpoint {
            id: id.to_owned(),
            sequence,
            rotation: None,
            segment: Some(w.segments[0].opener.clone()),
        }
    }

    fn check_saved(w: &ScopeWalk, history: &History, cp: &Checkpoint) -> Result<(), Failure> {
        let input = crate::scope::ScopeInput {
            pin: None,
            records: &[],
            heads: &[],
            logs: &BTreeMap::new(),
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        super::super::delegate::saved_segment(w, &input, history, cp).map(|_| ())
    }

    fn assert_missing(error: Failure, id: &str) {
        assert!(
            matches!(error, Failure::CannotVerify { code:"D-CUT-CHAIN", need, expiry:None, .. }
            if need == [Need::Record { id: id.to_owned() }])
        );
    }

    #[test]
    fn the_cut_and_the_checkpoint_must_match_in_both_id_and_number() {
        let mut w = super::super::walk::tests::open_walk();
        let (r, _, id) = release(Some(&statement_id(b"prior")), 1);
        w.segments[0].end = Some(1);
        w.segments[0].end_id = Some(id.clone());
        let h = History::read(&r, &id, &[]);
        let at = saved(&w, &id, 1);
        assert_eq!(check_saved(&w, &h, &at), Ok(()));
        assert!(matches!(
            check_saved(&w, &h, &saved(&w, &id, 2)),
            Err(Failure::Invalid { code: "D-STALE", reset: Some(Some(point)), .. }) if *point == at
        ));
    }

    #[test]
    fn a_fork_reset_cannot_name_a_held_predecessor_that_is_not_a_release() {
        let mut w = super::super::walk::tests::open_walk();
        let junk = b"wrong bytes";
        let zero = statement_id(junk);
        let (_, bytes, one) = release(Some(&zero), 1);
        let (r, _, two) = release(Some(&one), 2);
        w.segments[0].end = Some(2);
        w.segments[0].end_id = Some(two.clone());
        let cp = saved(&w, &statement_id(b"other branch"), 1);
        let absent = History::read(&r, &two, &[&bytes]);
        assert!(matches!(
            check_saved(&w, &absent, &cp),
            Err(Failure::Invalid { code: "D-STALE", reset: Some(Some(point)), .. })
                if *point == saved(&w, &zero, 0)
        ));
        let held = History::read(&r, &two, &[&bytes, junk]);
        assert_eq!(
            check_saved(&w, &held, &cp),
            Err(invalid("D-CUT", held.wrong_link(&one, &zero, 0)))
        );
    }

    #[test]
    fn the_saved_id_alone_cannot_prove_a_path_to_a_later_cut() {
        let mut w = super::super::walk::tests::open_walk();
        let (_, _, zero) = release(None, 0);
        let (_, bytes, one) = release(Some(&zero), 1);
        let (row, _, two) = release(Some(&one), 2);
        w.segments[0].end = Some(1);
        w.segments[0].end_id = Some(one.clone());
        let cp = saved(&w, &zero, 0);
        let partial = History::read(&row, &two, &[]);
        assert_missing(check_saved(&w, &partial, &cp).unwrap_err(), &one);
        let whole = History::read(&row, &two, &[&bytes]);
        assert_eq!(check_saved(&w, &whole, &cp), Ok(()));
    }

    #[test]
    fn a_held_revoke_is_a_scope_record_but_never_an_opener() {
        use super::super::tests::{bytes, record};
        let mut w = super::super::walk::tests::open_walk();
        let revoke = crate::scope::decode_revoke(&bytes(record(false))).unwrap();
        let (r, _, id) = release(None, 0);
        let history = History::read(&r, &id, &[]);
        let cp = Checkpoint {
            segment: Some(revoke.id.clone()),
            ..saved(&w, &id, 0)
        };
        w.records.insert(revoke.id.clone(), revoke);
        assert!(matches!(check_saved(&w, &history, &cp),
            Err(Failure::CannotVerify {code:"D-NONE", need, reset:None, ..})
            if matches!(&need[..], [Need::Keylog {..}])));
    }

    #[test]
    fn incomplete_root_history_cannot_undo_a_saved_grant() {
        let (r, _, id) = release(None, 0);
        let h = History::read(&r, &id, &[]);
        let owner = Need::Keylog {
            person: keylog_id(b"owner"),
            after: None,
        };
        for (pending, expected) in [
            (vec![], Need::Change { version: 2 }),
            (vec![owner.clone()], owner),
        ] {
            let (mut w, grant) = super::super::walk::tests::grant_ahead_of_root(pending);
            // Scope status advice is separate from the root approvals we need.
            w.pending = vec![Need::Record {
                id: statement_id(b"unrelated"),
            }];
            let cp = Checkpoint {
                id: id.clone(),
                sequence: 0,
                segment: Some(grant),
                rotation: None,
            };
            assert!(matches!(check_saved(&w, &h, &cp),
                Err(Failure::CannotVerify {code: "D-NONE", reset: None, need, ..})
                if need == [expected]));
        }
    }

    #[test]
    fn an_equal_height_rival_resets_to_the_cut_without_reading_its_parent() {
        let mut w = super::super::walk::tests::open_walk();
        let (_, _, zero) = release(None, 0);
        let (_, original, cut) = release(Some(&zero), 1);
        let (saved_release, _, rival) = release(Some(&statement_id(b"different path")), 1);
        w.segments[0].end = Some(1);
        w.segments[0].end_id = Some(cut.clone());
        let cp = saved(&w, &rival, 1);
        for other in [vec![], vec![original.as_slice()]] {
            let h = History::read(&saved_release, &rival, &other);
            assert!(matches!(check_saved(&w, &h, &cp),
                Err(Failure::Invalid {code: "D-STALE", reset: Some(Some(point)), ..})
                if *point == saved(&w, &cut, 1)));
        }
    }

    #[test]
    fn keeping_none_of_the_new_grant_restores_the_previous_grant() {
        let mut w = super::super::walk::tests::open_walk();
        let (first, bytes, zero) = release(None, 0);
        let (next, _, one) = release(Some(&zero), 1);
        let expected = saved(&w, &zero, 0);
        let new_id = statement_id(b"second grant");
        let mut second = w.segments[0].clone();
        w.segments[0].end = Some(0);
        w.segments[0].end_id = Some(zero.clone());
        second.opener = new_id.clone();
        second.live = new_id.clone();
        second.start = 1;
        second.after = Some(zero.clone());
        second.end = Some(0);
        second.end_id = Some(zero.clone());
        w.segments.push(second);
        let point = Checkpoint {
            segment: Some(new_id),
            ..saved(&w, &one, 1)
        };
        let h = History::read(&next, &one, &[&bytes]);
        let Err(Failure::Invalid {
            code: "D-STALE",
            reset: Some(Some(reset)),
            ..
        }) = check_saved(&w, &h, &point)
        else {
            panic!("the new grant kept no releases")
        };
        assert_eq!(*reset, expected);
        // A second check of the suggested release must find the same grant.
        let reopened = History::read(&first, &zero, &[]);
        assert_eq!(check_saved(&w, &reopened, &reset), Ok(()));
        assert_eq!(
            reset.segment.as_deref(),
            Some(covering(&w, reset.sequence).unwrap().opener.as_str())
        );
    }

    #[test]
    fn a_reset_needs_the_path_down_to_the_highest_matching_cut() {
        let mut w = super::super::walk::tests::open_walk();
        let (_, _, zero) = release(None, 0);
        let (_, one_bytes, one) = release(Some(&zero), 1);
        let (row, _, two) = release(Some(&one), 2);
        w.segments[0].after = Some(zero.clone());
        w.segments[0].start = 1;
        w.segments[0].end = Some(1);
        w.segments[0].end_id = Some(statement_id(b"other"));
        let cp = saved(&w, &two, 2);
        let partial = History::read(&row, &two, &[]);
        assert_missing(partial.saved_cut(&w, &cp).unwrap_err(), &one);
        let whole = History::read(&row, &two, &[&one_bytes]);
        assert!(whole.saved_cut(&w, &cp).unwrap().is_none());
        let mut earlier = w.segments[0].clone();
        earlier.opener = statement_id(b"earlier grant");
        earlier.live = earlier.opener.clone();
        earlier.start = 0;
        earlier.after = None;
        earlier.end = Some(0);
        earlier.end_id = Some(zero.clone());
        w.segments.insert(0, earlier);
        let prior = whole.saved_cut(&w, &cp).unwrap().unwrap();
        assert_eq!(prior.1, zero);
        assert_eq!(prior.0.opener, w.segments[0].opener);
        w.segments.remove(0);
        w.segments[0].end_id = Some(one.clone());
        assert_eq!(partial.saved_cut(&w, &cp).unwrap().unwrap().1, one);
    }

    #[test]
    fn a_fork_requires_the_alternate_release_before_a_reset_can_be_offered() {
        let mut w = super::super::walk::tests::open_walk();
        let (_, _, zero) = release(None, 0);
        let (_, one_bytes, one) = release(Some(&zero), 1);
        let (row, _, two) = release(Some(&one), 2);
        w.segments[0].end = Some(2);
        w.segments[0].end_id = Some(two.clone());
        let cp = saved(&w, &statement_id(b"other path"), 1);
        let partial = History::read(&row, &two, &[]);
        let error = check_saved(&w, &partial, &cp).unwrap_err();
        assert!(
            matches!(&error, Failure::CannotVerify {reason, reset: None, ..}
            if reason == &format!("Get release 1 ({one}) of software:xp-cli main. It shows the release to go back to."))
        );
        assert_missing(error, &one);
        let whole = History::read(&row, &two, &[&one_bytes]);
        assert!(matches!(check_saved(&w, &whole, &cp),
            Err(Failure::Invalid{code: "D-STALE", reset: Some(Some(point)), ..})
            if *point == saved(&w, &zero, 0)));
        w.segments[0].start = 1;
        w.segments[0].after = Some(zero);
        assert!(matches!(
            check_saved(&w, &whole, &cp),
            Err(Failure::Invalid {
                code: "D-STALE",
                reset: Some(None),
                ..
            })
        ));
    }

    #[test]
    fn at_the_distance_limit_one_extra_record_can_prove_the_reset() {
        let mut w = super::super::walk::tests::open_walk();
        let (_, _, zero) = release(None, 0);
        let (saved_release, _, saved_id) = release(Some(&statement_id(b"other path")), 1);
        let cp = saved(&w, &saved_id, 1);
        let mut previous = zero.clone();
        let mut records = Vec::new();
        for sequence in 1..=MAX_LINKS + 1 {
            let (_, bytes, id) = release(Some(&previous), sequence);
            previous = id;
            records.push(bytes);
        }
        let later: Vec<_> = records.iter().map(Vec::as_slice).collect();
        assert_eq!(later.len(), MAX_PROOFS);
        w.segments[0].end = Some(MAX_LINKS + 1);
        w.segments[0].end_id = Some(previous);
        let partial = History::read(&saved_release, &saved_id, &later[1..]);
        assert_missing(
            check_saved(&w, &partial, &cp).unwrap_err(),
            &statement_id(later[0]),
        );
        let complete = History::read(&saved_release, &saved_id, &later);
        assert!(matches!(check_saved(&w,&complete,&cp),
            Err(Failure::Invalid{code:"D-STALE",reset:Some(Some(point)),..}) if *point == saved(&w,&zero,0)));
    }

    #[test]
    fn release_zero_needs_no_predecessor_and_distance_is_bounded() {
        let mut w = super::super::walk::tests::open_walk();
        let zero = statement_id(b"first");
        let (row, _, one) = release(Some(&zero), 1);
        let history = History::read(&row, &one, &[]);
        let cp = saved(&w, &statement_id(b"another first release"), 0);
        w.segments[0].end = Some(1);
        w.segments[0].end_id = Some(one);
        assert!(matches!(
            check_saved(&w, &history, &cp),
            Err(Failure::Invalid {
                code: "D-STALE",
                reset: Some(None),
                ..
            })
        ));
        let distant = statement_id(b"cut outside held releases");
        w.segments[0].end_id = Some(distant.clone());
        w.segments[0].end = Some(MAX_LINKS);
        assert_missing(check_saved(&w, &history, &cp).unwrap_err(), &distant);
        w.segments[0].end = Some(MAX_LINKS + 1);
        assert!(matches!(check_saved(&w, &history, &cp),
            Err(Failure::CannotVerify{code: "D-CUT-CHAIN", need, reason, reset:None, ..})
            if need.is_empty() && reason.contains(&format!("release 0 is more than 1,024 releases before {distant}"))
                && reason.contains(&w.segments[0].opener) && reason.contains("keep a copy")));
    }

    #[test]
    fn too_large_a_jump_precedes_missing_links_and_has_no_fetch_or_reset() {
        let w = super::super::walk::tests::open_walk();
        let cp = saved(&w, &statement_id(b"saved"), 4);
        let previous = statement_id(b"previous");
        for distance in [MAX_LINKS, MAX_LINKS + 1] {
            let (r, _, id) = release(Some(&previous), cp.sequence + distance);
            let h = History::read(&r, &id, &[]);
            let Err(Failure::CannotVerify {
                code: "D-JUMP",
                need,
                reset: None,
                reason,
                ..
            }) = h.freshness(&r, &id, Some(&cp))
            else {
                panic!("no link to the checkpoint")
            };
            if distance == MAX_LINKS {
                assert_eq!(
                    need,
                    [Need::Record {
                        id: previous.clone()
                    }]
                );
                assert_eq!(reason, "Get the releases between 4 and 1028.");
            } else {
                assert!(need.is_empty());
                assert!(
                    reason.starts_with("Release 1029 is more than 1,024 releases after release 4,")
                );
                assert!(
                    matches!(h.checkpoint_link(&id, r.sequence, &cp, CutSource::Delegate("change")),
                    Err(Failure::CannotVerify {code:"D-CUT-CHAIN", need, reason, reset:None, ..})
                    if need.is_empty() && reason.contains("where the owners of the delegate changed"))
                );
            }
        }
    }

    #[test]
    fn the_same_bad_link_has_a_different_result_on_a_saved_path_and_a_cut_path() {
        let mut w = super::super::walk::tests::open_walk();
        let (_, _, zero) = release(None, 0);
        let (_, invalid, wrong) = release(Some(&zero), 8);
        let (_, middle, parent) = release(Some(&wrong), 2);
        let (r, _, last) = release(Some(&parent), 3);
        let h = History::read(&r, &last, &[&middle, &invalid]);
        let cp = saved(&w, &last, 3);
        w.segments[0].end = Some(0);
        w.segments[0].end_id = Some(zero.clone());
        // A link that is already held but unusable cannot lead to a lower cut.
        assert!(h.saved_cut(&w, &cp).unwrap().is_none());
        let missing = History::read(&r, &last, &[&middle]);
        assert_missing(missing.saved_cut(&w, &cp).unwrap_err(), &wrong);

        // Both other paths identify the exact record that named the wrong link.
        let earlier = saved(&w, &zero, 0);
        let message = format!("The record {parent} names {wrong} as release 1 of software:xp-cli main, but {wrong} is not that release. Tell the root owners.");
        assert!(matches!(h.freshness(&r, &last, Some(&earlier)),
            Err(Failure::Invalid{code:"D-FORK", reason, reset:None}) if reason == message));
        w.segments[0].end = Some(3);
        w.segments[0].end_id = Some(last);
        assert!(matches!(check_saved(&w,&h,&earlier),
            Err(Failure::Invalid{code:"D-CUT", reason, reset:None}) if reason == message));
    }

    #[test]
    fn a_cut_requires_the_same_path_even_for_equal_release_numbers() {
        let (r, _, a) = release(None, 0);
        let (_, b_bytes, b) = release(Some(&a), 1);
        let (_, c_bytes, c) = release(Some(&b), 2);
        let h = History::read(&r, &a, &[&c_bytes, &b_bytes, &b_bytes]);
        let grant = CutSource::Root {
            opener: "grant",
            closer: "revoke",
        };
        let change = CutSource::Delegate("change");
        assert!(h.check_cut(&r, &a, &c, 2, grant).is_ok());
        assert!(matches!(
            h.check_cut(&r, &a, &c, 3, change),
            Err(Failure::Invalid { code: "D-CUT", .. })
        ));
        let other = statement_id(b"different release");
        for (end, at) in [(&a, 0), (&c, 2)] {
            assert!(matches!(
                h.check_cut(&r, &other, end, at, grant),
                Err(Failure::Invalid {
                    code: "D-OFF-CUT",
                    ..
                })
            ));
        }
        let h = History::read(&r, &a, &[&c_bytes]);
        assert!(
            matches!(h.check_cut(&r,&a,&c,2,change),Err(Failure::CannotVerify{code:"D-CUT-CHAIN",need,..})
            if matches!(&need[..],[Need::Record{id}] if *id==b))
        );
        assert!(
            matches!(h.check_cut(&r,&a,&other,MAX_LINKS+1,change),Err(Failure::CannotVerify{code:"D-CUT-CHAIN",need,..}) if need.is_empty())
        );
    }

    #[test]
    fn first_release_checks_the_number_then_the_predecessor_then_the_held_bytes() {
        let mut w = super::super::walk::tests::open_walk();
        let mut inherited = w.segments[0].clone();
        let seg = &mut inherited;
        seg.start = 2;
        let (_, wrong_bytes, wrong_number) = release(None, 0);
        let junk = statement_id(b"junk");
        let (r, _, id) = release(Some(&junk), seg.start);
        let h = History::read(&r, &id, &[&wrong_bytes, b"junk"]);
        let namer = w.chain[0].clone();
        w.records.get_mut(&namer).unwrap().valid_through = Some(crate::scope::Through {
            id: junk.clone(),
            sequence: 1,
        });
        seg.opener = statement_id(b"grant after revoke");
        seg.after = Some(wrong_number);
        assert!(matches!(h.check_first(&r, &w, seg),
            Err(Failure::Invalid { code: "D-CUT", reason, .. }) if reason.contains("has number 0")));
        seg.after = Some(junk.clone());
        let (other, _, _) = release(Some(&statement_id(b"another path")), seg.start);
        assert!(matches!(h.check_first(&other, &w, seg),
            Err(Failure::Invalid { code: "D-CUT", reason, .. }) if reason.contains("must follow release")));
        assert_eq!(
            h.check_first(&r, &w, seg),
            Err(invalid("D-CUT", h.wrong_link(&namer, &junk, 1)))
        );
        assert!(History::read(&r, &id, &[]).check_first(&r, &w, seg).is_ok());
    }

    #[test]
    fn direct_cut_checks_precede_the_distance_limit() {
        let w = super::super::walk::tests::open_walk();
        let (first, _, id) = release(None, 0);
        let (_, bytes, cut) = release(Some(&id), MAX_LINKS);
        let h = History::read(&first, &id, &[&bytes]);
        let cp = saved(&w, &id, 0);
        let change = CutSource::Delegate("rotation");
        let root = CutSource::Root {
            opener: "first",
            closer: "revoke",
        };
        for source in [root, change] {
            for end in [MAX_LINKS + 1, MAX_LINKS - 1] {
                let held = h.checkpoint_link(&cut, end, &cp, source);
                let release = h.check_cut(&first, &id, &cut, end, source);
                let wrong = match source {
                    CutSource::Root { .. } => h.check_number(&cut, end).unwrap_err(),
                    CutSource::Delegate(change) => {
                        invalid("D-CUT", h.wrong_link(change, &cut, end))
                    }
                };
                assert_eq!(held, Err(wrong.clone()));
                if matches!(source, CutSource::Delegate(_)) && end > MAX_LINKS {
                    assert!(
                        matches!(release, Err(Failure::CannotVerify { code: "D-CUT-CHAIN", need, reset: None, .. }) if need.is_empty())
                    );
                } else {
                    assert_eq!(release, Err(wrong));
                }
            }
        }
    }

    #[test]
    fn the_record_that_names_an_unusable_cut_survives_renewal() {
        let mut w = super::super::walk::tests::open_walk();
        let renewed = statement_id(b"renewal");
        let closer = statement_id(b"revoke");
        w.segments[0].live = renewed.clone();
        w.chain.extend([renewed, closer.clone()]);
        let root = CutSource::root(&w, &w.segments[0]);
        let (first, _, id) = release(None, 0);
        let cp = saved(&w, &id, 0);
        let h = History::read(&first, &id, &[b"junk"]);
        let cut = statement_id(b"junk");
        for (source, origin) in [
            (root, closer.as_str()),
            (CutSource::Delegate("change"), "change"),
        ] {
            let expected = format!("The record {origin} names {cut} as release 2 of software:xp-cli main, but {cut} is not that release. Tell the root owners.");
            for answer in [
                h.check_cut(&first, &id, &cut, 2, source),
                h.checkpoint_link(&cut, 2, &cp, source).map(|_| ()),
            ] {
                assert!(
                    matches!(answer, Err(Failure::Invalid { code: "D-CUT", reason, reset: None }) if reason == expected)
                );
            }
        }
    }

    #[test]
    fn an_unusable_cut_is_skipped_before_asking_for_the_path_to_it() {
        let mut w = super::super::walk::tests::open_walk();
        let (r, _, id) = release(None, 0);
        let h = History::read(&r, &id, &[b"junk"]);
        w.segments[0].end = Some(1);
        w.segments[0].end_id = Some(statement_id(b"junk"));
        let cp = saved(&w, &statement_id(b"missing"), 2);
        assert_eq!(h.saved_cut(&w, &cp).unwrap(), None);
    }

    #[test]
    fn the_id_of_a_fork_is_enough_even_when_the_other_bytes_are_unusable() {
        let w = super::super::walk::tests::open_walk();
        let other = statement_id(b"junk");
        let (first, _, id) = release(None, 0);
        let (second, bytes, tip) = release(Some(&other), 1);
        let h = History::read(&first, &id, &[&bytes, b"junk"]);
        assert!(matches!(
            h.check_cut(&first, &id, &tip, 1, CutSource::Delegate("change")),
            Err(Failure::Invalid {
                code: "D-OFF-CUT",
                ..
            })
        ));
        let cp = saved(&w, &id, 0);
        assert!(matches!(
            h.freshness(&second, &tip, Some(&cp)),
            Err(Failure::Invalid { code: "D-FORK", reason, .. }) if reason.contains("does not follow")
        ));
        let at = saved(&w, &other, 0);
        assert!(matches!(
            h.freshness(&second, &tip, Some(&at)),
            Err(Failure::Invalid { code: "D-FORK", reason, .. }) if reason == h.wrong_link(&tip, &other, 0)
        ));
    }

    #[test]
    fn a_matching_first_cut_does_not_decide_a_later_cut() {
        let (_, _, first) = release(None, 0);
        let (current, _, id) = release(Some(&first), 1);
        let (_, second, second_id) = release(Some(&id), 2);
        let (_, third, third_id) = release(Some(&second_id), 3);
        let other_id = statement_id(b"other second release");
        let (_, other, other_tip) = release(Some(&other_id), 2);
        let (_, fork, fork_id) = release(Some(&other_tip), 3);
        let cut = |from, tip: &str| Cut {
            from,
            effective_after: Some(tip.to_owned()),
        };
        let earlier = cut(3, &second_id);
        let later = cut(4, &third_id);
        let rival = cut(4, &fork_id);
        let earlier = (&earlier, "first change");
        let later = (&later, "next change");
        let rival = (&rival, "other change");
        let history = History::read(&current, &id, &[&second, &third, &other, &fork]);
        assert!(history
            .check_delegate_cuts(&current, &id, [earlier, later])
            .is_ok());
        assert!(matches!(
            history.check_delegate_cuts(&current, &id, [earlier, rival]),
            Err(Failure::Invalid {
                code: "D-OFF-CUT",
                ..
            })
        ));
        let missing = History::read(&current, &id, &[&second]);
        assert!(matches!(
            missing.check_delegate_cuts(&current, &id, [earlier, later]),
            Err(Failure::CannotVerify { code: "D-CUT-CHAIN", need, .. })
                if need == vec![Need::Record { id: third_id }]
        ));
    }

    #[test]
    fn held_bytes_in_the_wrong_position_cannot_be_fixed_by_a_fetch_or_a_reset() {
        let mut w = super::super::walk::tests::open_walk();
        let (_, _, zero) = release(None, 0);
        let (_, wrong_number, _) = release(Some(&zero), 7);
        for bad in [wrong_number.as_slice(), b"not a release"] {
            let link = statement_id(bad);
            let (r, _, id) = release(Some(&link), 2);
            let h = History::read(&r, &id, &[bad]);
            w.segments[0].end = Some(2);
            w.segments[0].end_id = Some(id.clone());
            let mut cp = saved(&w, &zero, 0);
            assert!(matches!(
                h.freshness(&r, &id, Some(&cp)),
                Err(Failure::Invalid {
                    code: "D-FORK",
                    reset: None,
                    ..
                })
            ));
            assert!(matches!(
                check_saved(&w, &h, &cp),
                Err(Failure::Invalid {
                    code: "D-CUT",
                    reset: None,
                    ..
                })
            ));
            cp.segment = Some(link.clone());
            assert!(matches!(
                check_saved(&w, &h, &cp),
                Err(Failure::Invalid {
                    code: "D-RELEASE",
                    reset: None,
                    ..
                })
            ));
            let partial = History::read(&r, &id, &[]);
            assert!(
                matches!(check_saved(&w,&partial,&cp),Err(Failure::CannotVerify{code:"D-NONE",need,..}) if need == [Need::Record{id:link}])
            );
        }
    }

    #[test]
    fn another_branch_cannot_supply_the_missing_link() {
        let (_, _, a) = release(None, 0);
        let (mut middle, _, _) = release(Some(&a), 1);
        middle.branch = "other".into();
        let other = encode_release(&middle).unwrap();
        let b = statement_id(&other);
        let (r, _, c) = release(Some(&b), 2);
        let h = History::read(&r, &c, &[&other]);
        let cp = Checkpoint {
            id: a,
            sequence: 0,
            rotation: None,
            segment: Some(statement_id(b"grant")),
        };
        assert!(matches!(
            h.freshness(&r, &c, Some(&cp)),
            Err(Failure::Invalid {
                code: "D-FORK",
                reset: None,
                ..
            })
        ));
        let missing = History::read(&r, &c, &[]);
        assert!(
            matches!(missing.freshness(&r,&c,Some(&cp)), Err(Failure::CannotVerify{code:"D-JUMP",need,..}) if need==[Need::Record{id:b}])
        );
    }

    #[test]
    fn held_release_limit_counts_files_before_deduplication() {
        let (r, _, id) = release(None, 0);
        let (_, bytes, next) = release(Some(&id), 1);
        let mut held = vec![b"junk".as_slice(); MAX_PROOFS];
        held.push(&bytes);
        let history = History::read(&r, &id, &held);
        assert!(!history.holds(&next));
        assert!(history.holds(&id));
        assert!(history.holds(&statement_id(b"junk")));
        assert!(History::read(&r, &id, &held[1..]).get(&next).is_some());

        let oversized = vec![0; MAX_RELEASE_BYTES + 1];
        let history = History::read(&r, &id, &[&oversized]);
        let bad = statement_id(&oversized);
        assert!(history.holds(&bad));
        assert!(history.get(&bad).is_none());
    }

    #[test]
    fn a_checkpoint_at_the_exact_cut_needs_no_link_but_held_bytes_must_fit() {
        let mut w = super::super::walk::tests::open_walk();
        let (_, cut_bytes, cut) = release(None, 0);
        let (next, _, id) = release(Some(&cut), 1);
        w.segments[0].end = Some(0);
        w.segments[0].end_id = Some(cut.clone());
        let accepted = saved(&w, &cut, 0);
        for held in [vec![], vec![cut_bytes.as_slice()]] {
            let h = History::read(&next, &id, &held);
            assert_eq!(check_saved(&w, &h, &accepted), Ok(()));
        }
        let wrong = saved(&w, &cut, 1);
        let (later, _, tip) = release(Some(&cut), 2);
        let h = History::read(&later, &tip, &[&cut_bytes]);
        assert!(matches!(
            h.freshness(&later, &tip, Some(&wrong)),
            Err(Failure::Invalid { code: "D-FORK", .. })
        ));
    }

    #[test]
    fn a_link_naming_a_held_grant_cannot_request_the_grant_again() {
        let mut walk = super::super::walk::tests::open_walk();
        let grant = walk.chain[0].clone();
        walk.remember(grant.clone());
        let (current, _, id) = release(Some(&grant), 2);
        let history = History::read(&current, &id, &[]).with_records(&walk);
        let cp = saved(&walk, &statement_id(b"initial"), 0);
        assert!(matches!(
            history.freshness(&current, &id, Some(&cp)),
            Err(Failure::Invalid { code: "D-FORK", .. })
        ));
    }
}
