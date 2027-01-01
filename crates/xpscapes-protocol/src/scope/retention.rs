//! Decide which signed heads a holder keeps. This limit applies to storage
//! only. The release check reads every counted head before any pruning.
use super::{
    heads::counts,
    live::{latest_head_end, raw_delegate},
    segments, HeadCount, HeadEntry, ScopeHead, ScopeInput, ScopeWalk,
};
use crate::release_policy::HeadSigners;
use crate::rotation::Walk;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};

const PER_ROOT: usize = 16;

/// A reader follows one project and branch. A node must also retain
/// updates for places it serves but has not seen yet.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Holder {
    #[default]
    Reader,
    Node,
}

/// A failed root walk must not turn unverified files into counted signatures.
/// In that case leave the held files alone until the root can be checked.
pub enum HeadRetention {
    Unchanged,
    Empty,
    Counted(HeadSigners, Vec<HeadCount>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Rank {
    Unmet,
    Current,
    Stale,
}

/// An entry's tip identifies both its place and the grant in force there.
/// Index only held records so a list of unknown tips cannot trigger walks.
#[derive(Default)]
struct Places {
    holder: Holder,
    walks: BTreeMap<(String, String), Option<ScopeWalk>>,
    delegates: BTreeMap<String, Option<Vec<Option<String>>>>,
}

impl Places {
    fn entry(&mut self, entry: &HeadEntry, home: &ScopeWalk, input: &ScopeInput<'_>) -> Rank {
        let place = (&entry.project, &entry.branch);
        if !home.lists(entry) {
            return Rank::Unmet;
        }
        let local = ScopeInput {
            project: &entry.project,
            branch: &entry.branch,
            heads: &[],
            ..*input
        };
        let walk = if place == (&home.project, &home.branch) {
            home
        } else {
            let key = (entry.project.clone(), entry.branch.clone());
            let Some(walk) = self
                .walks
                .entry(key)
                .or_insert_with(|| home.other_place(local).ok())
            else {
                return Rank::Unmet;
            };
            walk
        };
        let Some(at) = walk.chain.iter().position(|id| *id == entry.tip) else {
            return Rank::Unmet;
        };
        // A revoke closes the previous grant. Its rank cannot depend on
        // later changes to the delegate of that closed grant.
        if walk.records[&entry.tip].grant.is_none() {
            return if entry.delegate_top.is_some() {
                Rank::Unmet
            } else if at + 1 == walk.chain.len() {
                Rank::Current
            } else {
                Rank::Stale
            };
        }
        let Some(seg) = segments::at(walk, at) else {
            return Rank::Unmet;
        };
        let rotations = self.delegates.entry(seg.opener.clone()).or_insert_with(|| {
            match raw_delegate(&seg, &local, None) {
                Walk::Valid { steps, .. } => Some(steps.into_iter().map(|s| s.rotation).collect()),
                _ => None,
            }
        });
        let Some(steps) = rotations else {
            // A holder must be able to judge every listed scope. A disputed
            // delegate prevents that, even for a head naming its first policy.
            return Rank::Unmet;
        };
        if !steps.contains(&entry.delegate_top) {
            Rank::Unmet
        } else if at + 1 == walk.chain.len() && steps.last() == Some(&entry.delegate_top) {
            Rank::Current
        } else {
            Rank::Stale
        }
    }

    fn rank(&mut self, head: &ScopeHead, w: &ScopeWalk, input: &ScopeInput<'_>) -> Rank {
        if !w.steps.iter().any(|step| step.rotation == head.root_top) {
            return Rank::Unmet;
        }
        // An earlier root is met on its own. Its grants may have disappeared
        // at the handover. Their absence must not evict a current head.
        if w.steps.last().is_none_or(|s| s.rotation != head.root_top) {
            return Rank::Stale;
        }
        let mut current = true;
        for entry in &head.entries {
            // A backup for another place cannot displace a notice that
            // changes the reader's own permissions.
            if self.holder == Holder::Reader
                && (entry.project != w.project || entry.branch != w.branch)
            {
                continue;
            }
            match self.entry(entry, w, input) {
                Rank::Unmet => return Rank::Unmet,
                Rank::Stale => current = false,
                Rank::Current => {}
            }
        }
        if current {
            Rank::Current
        } else {
            Rank::Stale
        }
    }
}

fn select(mut ranked: Vec<(Rank, HeadCount)>) -> Vec<HeadCount> {
    ranked.sort_unstable_by(|(a, x), (b, y)| {
        (a, Reverse(x.head.expires_ms), &x.head.id).cmp(&(
            b,
            Reverse(y.head.expires_ms),
            &y.head.id,
        ))
    });
    // A group's first appearance decides its place in both rounds. Sort
    // once globally, and store the runner-up at that group's first index.
    let mut slots = BTreeMap::<BTreeSet<String>, usize>::new();
    let mut first = Vec::new();
    let mut second: Vec<Option<HeadCount>> = Vec::new();
    for (_, copy) in ranked {
        if copy.counted.is_empty() {
            continue;
        }
        if let Some(&i) = slots.get(&copy.counted) {
            second[i].get_or_insert(copy);
        } else {
            slots.insert(copy.counted.clone(), first.len());
            first.push(copy);
            second.push(None);
            if first.len() == PER_ROOT {
                break;
            }
        }
    }
    first
        .into_iter()
        .chain(second.into_iter().flatten())
        .take(PER_ROOT)
        .collect()
}

/// Return one checked copy per retained head in storage order, using
/// the same evidence, follow choices and time as the caller's walk.
pub(super) fn keep_heads(
    w: &ScopeWalk,
    input: &ScopeInput<'_>,
    now: i64,
    holder: Holder,
) -> Option<(HeadSigners, Vec<HeadCount>)> {
    let group = w.steps.last()?.policy.content.head_signers.as_ref()?;
    let mut places = Places {
        holder,
        ..Places::default()
    };
    let ranked = counts(w, input, group)
        .into_iter()
        .filter(|copy| {
            copy.counted.len() >= group.threshold as usize
                && now < copy.head.expires_ms
                && copy.head.expires_ms <= latest_head_end(now)
        })
        .map(|copy| (places.rank(&copy.head, w, input), copy))
        .collect();
    Some((group.clone(), select(ranked)))
}

#[cfg(test)]
mod tests {
    use super::super::{live::tests::votes, walk::tests::open_walk};
    use super::*;

    #[test]
    fn a_failed_scope_does_not_discard_the_verified_root() {
        use crate::codec::parse_json;
        use crate::scope::{load_bootstrap, ScopeReader};
        use crate::sha256::from_hex;

        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/protocol/test-vectors/scope-v1.json");
        let doc = parse_json(&std::fs::read_to_string(path).unwrap()).unwrap();
        let pin = doc
            .get("bootstraps")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .find_map(|row| load_bootstrap(&from_hex(row.get("bytes")?.as_str()?).ok()?).ok())
            .unwrap();
        let input = ScopeInput {
            pin: Some(&pin),
            records: &[],
            heads: &[],
            logs: &BTreeMap::new(),
            project: "plain",
            branch: "main",
            follow: &[],
        };
        let reader = ScopeReader::new(input);
        assert!(reader.walk().is_err());
        let (group, kept) = reader.keep_heads(0, Holder::Reader).unwrap();
        assert_eq!(Some(&group), pin.first.content.head_signers.as_ref());
        assert!(kept.is_empty());
        assert!(reader.walk().is_err());
        let no_pin = ScopeReader::new(ScopeInput { pin: None, ..input });
        assert!(no_pin.keep_heads(0, Holder::Reader).is_none());
    }

    #[test]
    fn groups_keep_the_order_of_their_first_head_in_both_rounds() {
        for reverse in [false, true] {
            let mut heads = vec![
                (Rank::Current, votes("b", 200, &["two"])),
                (Rank::Stale, votes("d", 500, &["one"])),
                (Rank::Unmet, votes("a", 1, &["one"])),
                (Rank::Current, votes("c", 200, &["two"])),
                (Rank::Stale, votes("extra", 5, &["one"])),
                (Rank::Unmet, votes("unsigned", 999, &[])),
            ];
            if reverse {
                heads.reverse();
            }
            let held: Vec<_> = select(heads).into_iter().map(|copy| copy.head.id).collect();
            assert_eq!(held, ["a", "b", "d", "c"]);
        }
    }

    #[test]
    fn a_busy_group_cannot_remove_the_first_head_of_another_group() {
        let mut heads = vec![(Rank::Current, votes("extra", 50, &["0"]))];
        for i in 0..18 {
            let name = i.to_string();
            heads.push((Rank::Current, votes(&name, 100 - i, &[&name])));
        }
        let held = select(heads);
        assert_eq!(held.len(), 16);
        for (i, copy) in held.iter().enumerate() {
            assert_eq!(copy.head.id, i.to_string());
        }
    }

    #[test]
    fn old_root_heads_do_not_displace_a_current_head_with_the_same_signers() {
        let mut w = open_walk();
        let mut step = w.steps[0].clone();
        step.version += 1;
        step.rotation = Some("top".into());
        w.steps.push(step);
        let input = ScopeInput {
            pin: None,
            records: &[],
            heads: &[],
            logs: &BTreeMap::new(),
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        let mut places = Places::default();
        let mut rows = vec![];
        for (name, end, top, tip, rank) in [
            ("older", 10, None, "absent", Rank::Stale),
            ("old", 20, None, "absent", Rank::Stale),
            ("latest", 5, Some("top"), w.chain[0].as_str(), Rank::Current),
            ("unknown", 30, Some("another"), "absent", Rank::Unmet),
        ] {
            let mut copy = votes(name, end, &["reader"]);
            copy.head.root_top = top.map(str::to_owned);
            copy.head.entries.push(HeadEntry {
                project: w.project.clone(),
                branch: w.branch.clone(),
                tip: tip.into(),
                delegate_top: None,
            });
            let actual = places.rank(&copy.head, &w, &input);
            assert_eq!(actual, rank);
            if name != "unknown" {
                rows.push((actual, copy));
            }
        }
        let kept: Vec<_> = select(rows).into_iter().map(|x| x.head.id).collect();
        assert_eq!(kept, ["latest", "old"]);
    }

    #[test]
    fn two_long_lived_backups_cannot_hide_a_revocation_from_a_reader() {
        let w = open_walk();
        let input = ScopeInput {
            pin: None,
            records: &[],
            heads: &[],
            logs: &BTreeMap::new(),
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        let mut places = Places::default();
        places
            .delegates
            .insert(w.segments[0].opener.clone(), Some(vec![None]));
        let mut rows = Vec::new();
        for (name, days, tip) in [
            ("backup", 29, w.chain[0].as_str()),
            ("older", 28, w.chain[0].as_str()),
            ("withdrawal", 14, "unknown revoke"),
        ] {
            let mut copy = votes(name, days * 86_400_000, &["reporter"]);
            copy.head.entries = vec![
                HeadEntry {
                    project: "registry:other".into(),
                    branch: "main".into(),
                    tip: "unseen registry".into(),
                    delegate_top: None,
                },
                HeadEntry {
                    project: w.project.clone(),
                    branch: w.branch.clone(),
                    tip: tip.into(),
                    delegate_top: None,
                },
            ];
            rows.push((places.rank(&copy.head, &w, &input), copy));
        }
        let kept: Vec<_> = select(rows).into_iter().map(|x| x.head.id).collect();
        assert_eq!(kept, ["withdrawal", "backup"]);
    }

    #[test]
    fn only_a_node_needs_the_other_places_in_the_list() {
        let w = open_walk();
        let mut h = votes("one", 100, &["reader"]).head;
        let input = ScopeInput {
            pin: None,
            records: &[],
            heads: &[],
            logs: &BTreeMap::new(),
            project: &w.project,
            branch: &w.branch,
            follow: &[],
        };
        let mut places = Places::default();
        h.entries.push(HeadEntry {
            project: w.project.clone(),
            branch: w.branch.clone(),
            tip: w.chain[0].clone(),
            delegate_top: None,
        });
        places
            .delegates
            .insert(w.segments[0].opener.clone(), Some(vec![None]));
        assert_eq!(places.rank(&h, &w, &input), Rank::Current);
        places.delegates.insert(w.segments[0].opener.clone(), None);
        assert_eq!(places.rank(&h, &w, &input), Rank::Unmet);
        h.entries[0].delegate_top = Some("unknown".into());
        assert_eq!(places.rank(&h, &w, &input), Rank::Unmet);
        h.entries[0].delegate_top = None;
        places.delegates.insert(
            w.segments[0].opener.clone(),
            Some(vec![None, Some("new".into())]),
        );
        assert_eq!(places.rank(&h, &w, &input), Rank::Stale);
        h.entries.push(HeadEntry {
            project: "registry:other".into(),
            branch: "other".into(),
            tip: "unavailable".into(),
            delegate_top: None,
        });
        assert_eq!(places.rank(&h, &w, &input), Rank::Stale);
        assert!(places.walks.is_empty());
        places.holder = Holder::Node;
        assert_eq!(places.rank(&h, &w, &input), Rank::Unmet);
        h.entries.remove(0);
        assert_eq!(places.rank(&h, &w, &input), Rank::Unmet);
        places.holder = Holder::Reader;
        assert_eq!(places.rank(&h, &w, &input), Rank::Current);
    }
}
