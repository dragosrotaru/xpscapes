import XpScapes

/-!
# Axiom & Soundness Audit

Prints the exact axiom dependencies of every mechanized protocol safety theorem in `XpScapes`.
Every theorem must depend only on standard Lean 4 core axioms (at most `propext`, `Classical.choice`,
`Quot.sound`) — NEVER `sorryAx` and NEVER any custom `axiom`.
-/

-- XpScapes.Checkpoint
#print axioms XpScapes.Checkpoint.checkpoint_reaccept_idempotent
#print axioms XpScapes.Checkpoint.checkpoint_sequence_monotone
#print axioms XpScapes.Checkpoint.checkpoint_no_rollback
#print axioms XpScapes.Checkpoint.checkpoint_no_gap
#print axioms XpScapes.Checkpoint.checkpoint_fork_rejected_same_seq
#print axioms XpScapes.Checkpoint.checkpoint_fork_settlement_binds_old_id
#print axioms XpScapes.Checkpoint.checkpoint_chain_monotone
#print axioms XpScapes.Checkpoint.checkpoint_chain_bounded_advance

-- XpScapes.KeyLog
#print axioms XpScapes.KeyLog.keylog_genesis_pins_person_id
#print axioms XpScapes.KeyLog.keylog_length_bounded
#print axioms XpScapes.KeyLog.keylog_revoked_disjoint_active
#print axioms XpScapes.KeyLog.keylog_revoked_never_reactivated
#print axioms XpScapes.KeyLog.keylog_revoked_cannot_sign_later
#print axioms XpScapes.KeyLog.keylog_recovery_disjoint_devices
#print axioms XpScapes.KeyLog.keylog_device_compromise_cannot_forge_recovery
#print axioms XpScapes.KeyLog.keylog_role_unambiguous

-- XpScapes.Policy
#print axioms XpScapes.Policy.policy_threshold_bounds
#print axioms XpScapes.Policy.policy_owners_nodup_and_bounded
#print axioms XpScapes.Policy.policy_handover_requires_old_quorum
#print axioms XpScapes.Policy.policy_chain_preserves_first
#print axioms XpScapes.Policy.policy_chain_version_monotone
#print axioms XpScapes.Policy.policy_step_version_monotone
#print axioms XpScapes.Policy.policy_chain_prev_binding
#print axioms XpScapes.Policy.policy_step_prev_binding

-- XpScapes.Scope
#print axioms XpScapes.Scope.scope_withholding_never_resets
#print axioms XpScapes.Scope.scope_head_pool_one_vote_per_person
#print axioms XpScapes.Scope.scope_single_person_cannot_meet_two_threshold
#print axioms XpScapes.Scope.scope_shared_key_disqualified
#print axioms XpScapes.Scope.scope_single_holder_ignores_foreign_scope
#print axioms XpScapes.Scope.scope_foreign_fresher_cannot_outrank_own_scope
