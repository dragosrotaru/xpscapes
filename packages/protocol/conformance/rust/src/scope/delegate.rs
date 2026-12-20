//! Apply the limits of one publishing grant to the delegate's ownership walk.
use super::{
    history::{covering, CutSource, History},
    live::raw_delegate,
    walk::{invalid, missing},
    Failure, ScopeInput, ScopeWalk, Segment,
};
use crate::release_policy::{Checkpoint, Release};
use crate::rotation::{decode_rotation, Candidate, Need, Step, Walk};
use crate::sha256::statement_id;

pub(super) struct Delegate {
    pub steps: Vec<Step>,
    pub pending: Vec<Need>,
    pub candidates: Vec<Candidate>,
    limit: Option<(Limit, String)>,
}

enum Limit {
    /// The grant does not allow this change or any release from it onward.
    From(i64),
    /// The closing release used an earlier policy. Later versions on the
    /// raw walk cannot rewrite the closed segment.
    Versions(std::ops::RangeInclusive<i64>),
}

impl Delegate {
    pub(super) fn disallowed(&self, release: &Release) -> Option<&str> {
        let (limit, change) = self.limit.as_ref()?;
        let excluded = match limit {
            Limit::From(from) => release.sequence >= *from,
            Limit::Versions(range) => range.contains(&release.policy_version.unwrap_or(1)),
        };
        excluded.then_some(change)
    }
}

/// Keep the difference between no reset instruction and a request to clear
/// the checkpoint. A concrete reset from the plain reader needs the grant.
fn incomplete(
    walk: &ScopeWalk,
    reason: String,
    need: Vec<Need>,
    reset: Option<Option<Checkpoint>>,
) -> Failure {
    Failure::CannotVerify {
        code: "D-RELEASE",
        reason: format!("The delegate: {reason}"),
        need,
        expiry: None,
        reset: reset.map(|point| {
            point.and_then(|cp| {
                let seg = covering(walk, cp.sequence)?;
                Some(Box::new(Checkpoint {
                    segment: Some(seg.opener.clone()),
                    ..cp
                }))
            })
        }),
    }
}

/// A cut closes the delegate's authority at the version of the last
/// retained release. Changes after it cannot rewrite that segment.
pub(super) fn delegate(
    walk: &ScopeWalk,
    seg: &Segment,
    x: &ScopeInput<'_>,
    history: &History,
    cp: Option<&Checkpoint>,
) -> Result<Delegate, Failure> {
    let (steps, pending, candidates) = match raw_delegate(seg, x, cp) {
        Walk::Valid {
            steps,
            pending,
            candidates,
        } => (steps, pending, candidates),
        Walk::CannotVerify {
            reason,
            need,
            reset,
        } => return Err(incomplete(walk, reason, need, reset)),
        Walk::Invalid { reason } => {
            return Err(invalid("D-RELEASE", format!("The delegate: {reason}")))
        }
        Walk::Conflict { reason, ids, .. } => {
            return Err(Failure::Conflict {
                code: "D-RELEASE",
                reason: format!("The delegate: {reason}"),
                ids,
            })
        }
    };
    Ok(bounded(seg, x, history, steps, pending, candidates))
}

fn bounded(
    seg: &Segment,
    x: &ScopeInput<'_>,
    history: &History,
    mut steps: Vec<Step>,
    pending: Vec<Need>,
    candidates: Vec<Candidate>,
) -> Delegate {
    let last = seg
        .end_id
        .as_deref()
        .and_then(|id| history.get(id))
        .filter(|r| Some(r.sequence) == seg.end)
        .map(|r| r.policy_version.unwrap_or(1));
    let mut limit = None;
    let mut keep = 1;
    for step in steps.iter().skip(1) {
        let cut = step.cut.as_ref().expect("verified changes have a cut");
        if seg.end.is_some_and(|n| cut.from > n) {
            break;
        }
        let id = step.rotation.as_ref().expect("verified change");
        if last.is_some_and(|v| step.version > v) {
            // Versions are consecutive. Leave a version past the raw
            // walk to the release checker, which can ask for more data.
            let top = steps.last().expect("verified walk").version;
            limit = Some((Limit::Versions(step.version..=top), id.clone()));
            break;
        }
        let allowed = seg
            .grant
            .rotation
            .as_ref()
            .is_some_and(|b| b.covers(&step.policy.content))
            && cut.from >= seg.start
            && x.records
                .iter()
                .find(|raw| statement_id(raw) == *id)
                .and_then(|raw| decode_rotation(raw).ok())
                .is_some_and(|r| r.carry_delegations.is_empty());
        if !allowed {
            limit = Some((Limit::From(cut.from), id.clone()));
            break;
        }
        keep += 1;
    }
    steps.truncate(keep);
    Delegate {
        steps,
        pending,
        candidates,
        limit,
    }
}

fn position(
    walk: &ScopeWalk,
    seg: &Segment,
    x: &ScopeInput<'_>,
    history: &History,
    id: &str,
    sequence: i64,
) -> Result<Checkpoint, Failure> {
    let rotation = delegate(walk, seg, x, history, None)?
        .steps
        .into_iter()
        .rev()
        .find(|s| s.cut.as_ref().is_none_or(|c| c.from <= sequence))
        .and_then(|s| s.rotation);
    Ok(Checkpoint {
        id: id.into(),
        sequence,
        segment: Some(seg.opener.clone()),
        rotation,
    })
}

fn stale(code: &'static str, reason: String, reset: Option<Checkpoint>) -> Failure {
    let action = match &reset {
        Some(r) => format!("go back to release {}", r.sequence),
        None => "remove the checkpoint".into(),
    };
    Failure::Invalid {
        code,
        reason: format!("{reason} Run xpscapes verify --reset to {action}."),
        reset: Some(reset.map(Box::new)),
    }
}

/// Matching an end point takes only its ID. For a lower saved release we
/// must follow the selected path before we know whether a reset is needed.
#[derive(Debug, PartialEq, Eq)]
enum Saved {
    Current,
    Stale(Option<Checkpoint>),
}

fn compare_cut(
    w: &ScopeWalk,
    x: &ScopeInput<'_>,
    history: &History,
    cp: &Checkpoint,
    cut: Option<&str>,
    end: i64,
    source: CutSource<'_>,
) -> Result<Saved, Failure> {
    let Some(cut) = cut else {
        return Ok(Saved::Stale(None));
    };
    let at = history.checkpoint_link(cut, end, cp, source)?;
    let (id, sequence) = if cp.sequence < end {
        if at == cp.id {
            return Ok(Saved::Current);
        }
        if cp.sequence == 0 {
            return Ok(Saved::Stale(None));
        }
        let n = cp.sequence - 1;
        let id = history.reset_predecessor(at, cp.sequence)?;
        (id, n)
    } else if cp.sequence == end && cp.id == cut {
        return Ok(Saved::Current);
    } else {
        (cut, end)
    };
    // When no release of this grant was kept, the end belongs to the
    // previous grant. Its opener and bounded policy must travel together.
    let reset = covering(w, sequence)
        .map(|seg| position(w, seg, x, history, id, sequence))
        .transpose()?;
    Ok(Saved::Stale(reset))
}

/// First compare the grant and its end, then each later transfer of the
/// delegate. A release already accepted can become stale after either.
pub(super) fn saved_segment<'a>(
    w: &'a ScopeWalk,
    x: &ScopeInput<'_>,
    h: &History,
    cp: &Checkpoint,
) -> Result<&'a Segment, Failure> {
    let grant = cp
        .segment
        .as_deref()
        .ok_or_else(|| invalid("D-RELEASE", crate::release_policy::BAD_CHECKPOINT))?;
    let Some(seg) = w.segments.iter().find(|s| s.opener == grant) else {
        let Some(record) = w.records.get(grant) else {
            if w.holds(grant) || h.holds(grant) {
                return Err(invalid("D-RELEASE", crate::release_policy::BAD_CHECKPOINT));
            }
            return Err(missing("D-NONE", format!("The grant {grant} of your last accepted release is not on the chain that you hold. Get it: xpscapes verify --fetch."), vec![Need::Record { id: grant.into() }]));
        };
        // A saved grant can be newer than the root history supplied today.
        // Incomplete history cannot establish that the grant was dropped.
        if let Some(top) = w
            .steps
            .last()
            .filter(|top| record.root_version > top.version)
        {
            return Err(missing(
                "D-NONE",
                format!("The grant {grant} of your last accepted release is under a change of owners of the root that this reader does not hold. Get it: xpscapes verify --fetch."),
                w.root_needs(top.version + 1),
            ));
        }
        let need = super::walk::missing_approvals(w, record, x.logs);
        if !need.is_empty() {
            return Err(missing("D-NONE",format!("The grant {grant} of your last accepted release is not approved in the key logs that this reader holds. This reader needs a newer key log of {}. Get them: xpscapes verify --fetch.",super::walk::missing_people(&need)),need));
        }
        let reset = h
            .saved_cut(w, cp)?
            .map(|(seg, id, n)| position(w, seg, x, h, id, n))
            .transpose()?;
        let reason = format!("The grant {grant} of your last accepted release is not on the chain of the root any more. A change of owners of the root or a resolve record did not keep it.");
        return Err(stale("D-DROPPED", reason, reset));
    };
    if let Some(end) = seg.end {
        if let Saved::Stale(reset) = compare_cut(
            w,
            x,
            h,
            cp,
            seg.end_id.as_deref(),
            end,
            CutSource::root(w, seg),
        )? {
            let reason = if let Some(id) = seg.end_id.as_deref().filter(|_| end >= seg.start) {
                format!("The root owners ended grant {grant} at release {end} ({id}). You accepted release {} ({}) under it, which is not that release or before it.", cp.sequence, cp.id)
            } else {
                format!("The root owners ended grant {grant} and kept none of its releases. You accepted release {} ({}) under it.", cp.sequence, cp.id)
            };
            return Err(stale("D-STALE", reason, reset));
        }
        if seg.end_id.as_ref() == Some(&cp.id) {
            // An equal ID at the same height needs no predecessor. The
            // check above still rejects held bytes of the wrong release.
            return Ok(seg);
        }
    }
    // Missing evidence about a delegate is handled during the release
    // check. Only a confirmed cut can invalidate a saved position here.
    let Ok(path) = delegate(w, seg, x, h, None) else {
        return Ok(seg);
    };
    let Some(start) = path.steps.iter().position(|s| s.rotation == cp.rotation) else {
        return Ok(seg);
    };
    for later in path.steps.iter().skip(start + 1) {
        let cut = later.cut.as_ref().expect("verified change");
        if let Saved::Stale(reset) = compare_cut(
            w,
            x,
            h,
            cp,
            cut.effective_after.as_deref(),
            cut.from - 1,
            CutSource::Delegate(later.rotation.as_deref().expect("verified change")),
        )? {
            let reason = format!("The owners of the delegate changed the policy at release {}. You accepted release {} ({}), which is not on the chain to that change.", cut.from, cp.sequence, cp.id);
            return Err(stale("D-STALE", reason, reset));
        }
    }
    Ok(seg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_closed_grant_rejects_known_changes_after_its_last_policy() {
        let mut w = super::super::walk::tests::open_walk();
        let input = ScopeInput {
            pin: None,
            records: &[],
            heads: &[],
            logs: &std::collections::BTreeMap::new(),
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        let (mut r, _, id) =
            super::super::history::tests::release(Some(&statement_id(b"before")), 4);
        let history = History::read(&r, &id, &[]);
        let seg = &mut w.segments[0];
        seg.end = Some(4);
        seg.end_id = Some(id);
        for version in [2, 3] {
            let mut step = w.steps[0].clone();
            step.version = version;
            step.rotation = Some(format!("change-{version}"));
            step.cut = Some(crate::rotation::Cut {
                from: version,
                effective_after: Some(statement_id(b"earlier")),
            });
            w.steps.push(step);
        }
        let path = bounded(seg, &input, &history, w.steps, vec![], vec![]);
        assert_eq!(path.steps.len(), 1);
        assert_eq!(path.disallowed(&r), None);
        for version in [2, 3] {
            r.policy_version = Some(version);
            assert_eq!(path.disallowed(&r), Some("change-2"));
        }
        r.policy_version = Some(4);
        assert_eq!(path.disallowed(&r), None);
    }

    #[test]
    fn no_covering_grant_means_no_reset_target() {
        let mut walk = super::super::walk::tests::open_walk();
        walk.segments[0].start = 4;
        let cp = Checkpoint {
            id: statement_id(b"before"),
            sequence: 3,
            rotation: None,
            segment: None,
        };
        let result = incomplete(&walk, "unavailable".into(), vec![], Some(Some(cp)));
        assert!(matches!(
            result,
            Failure::CannotVerify {
                reset: Some(None),
                ..
            }
        ));
    }

    #[test]
    fn delegate_resets_keep_absence_clear_and_restore_distinct() {
        let w = super::super::walk::tests::open_walk();
        let seg = &w.segments[0];
        let cp = Checkpoint {
            id: statement_id(b"release"),
            sequence: 2,
            segment: None,
            rotation: Some(statement_id(b"change")),
        };
        for reset in [None, Some(None), Some(Some(cp.clone()))] {
            let Failure::CannotVerify { reset: scoped, .. } =
                incomplete(&w, "missing".into(), vec![], reset.clone())
            else {
                unreachable!()
            };
            match reset {
                None => assert!(scoped.is_none()),
                Some(None) => assert_eq!(scoped, Some(None)),
                Some(Some(mut point)) => {
                    point.segment = Some(seg.opener.clone());
                    assert_eq!(scoped, Some(Some(Box::new(point))));
                }
            }
        }
    }
}
