import XpScapes

/-!
# Axiom & Soundness Audit

Prints the exact axiom dependencies of every mechanized protocol safety theorem in `XpScapes`.
Every theorem must depend only on standard Lean 4 core axioms (at most `propext`, `Classical.choice`,
`Quot.sound`), never `sorryAx` and never any custom `axiom`.
-/

-- XpScapes.Checkpoint (8 theorems)
#print axioms XpScapes.Checkpoint.checkpoint_reaccept_idempotent
#print axioms XpScapes.Checkpoint.checkpoint_sequence_monotone
#print axioms XpScapes.Checkpoint.checkpoint_no_rollback
#print axioms XpScapes.Checkpoint.checkpoint_no_gap
#print axioms XpScapes.Checkpoint.checkpoint_fork_rejected_same_seq
#print axioms XpScapes.Checkpoint.checkpoint_fork_settlement_binds_old_id
#print axioms XpScapes.Checkpoint.checkpoint_chain_monotone
#print axioms XpScapes.Checkpoint.checkpoint_chain_bounded_advance

-- XpScapes.KeyLog (15 theorems)
#print axioms XpScapes.KeyLog.keylog_genesis_pins_person_id
#print axioms XpScapes.KeyLog.keylog_length_bounded
#print axioms XpScapes.KeyLog.keylog_revoked_disjoint_active
#print axioms XpScapes.KeyLog.keylog_revoked_never_reactivated
#print axioms XpScapes.KeyLog.keylog_revoked_cannot_sign_later
#print axioms XpScapes.KeyLog.keylog_recovery_disjoint_devices
#print axioms XpScapes.KeyLog.keylog_device_compromise_cannot_forge_recovery
#print axioms XpScapes.KeyLog.keylog_role_unambiguous
#print axioms XpScapes.KeyLog.keylog_ever_had_guardians_monotone
#print axioms XpScapes.KeyLog.keylog_ever_had_guardians_iff_history
#print axioms XpScapes.KeyLog.keylog_empty_next_requires_guardians
#print axioms XpScapes.KeyLog.keylog_guardian_roster_valid_and_no_self
#print axioms XpScapes.KeyLog.keylog_guardian_rotation_requires_quorum
#print axioms XpScapes.KeyLog.keylog_guardian_rotation_cannot_reactivate_revoked
#print axioms XpScapes.KeyLog.keylog_empty_recovery_blocks_key_rotation

-- XpScapes.Policy (8 theorems)
#print axioms XpScapes.Policy.policy_threshold_bounds
#print axioms XpScapes.Policy.policy_owners_nodup_and_bounded
#print axioms XpScapes.Policy.policy_handover_requires_old_quorum
#print axioms XpScapes.Policy.policy_chain_preserves_first
#print axioms XpScapes.Policy.policy_chain_version_monotone
#print axioms XpScapes.Policy.policy_step_version_monotone
#print axioms XpScapes.Policy.policy_chain_prev_binding
#print axioms XpScapes.Policy.policy_step_prev_binding

-- XpScapes.Scope (19 theorems)
#print axioms XpScapes.Scope.scope_checkpoint_segment_proceeds
#print axioms XpScapes.Scope.scope_withholding_never_resets
#print axioms XpScapes.Scope.scope_checkpoint_partial_view_cannot_verify
#print axioms XpScapes.Scope.scope_checkpoint_missing_record_cannot_verify
#print axioms XpScapes.Scope.scope_checkpoint_non_scope_bytes_invalid
#print axioms XpScapes.Scope.scope_checkpoint_only_dropped_emits_reset
#print axioms XpScapes.Scope.scope_head_pool_one_vote_per_person
#print axioms XpScapes.Scope.scope_single_person_cannot_meet_two_threshold
#print axioms XpScapes.Scope.scope_shared_key_disqualified
#print axioms XpScapes.Scope.scope_missing_keylog_signer_excluded
#print axioms XpScapes.Scope.scope_missing_keylog_never_increases_count
#print axioms XpScapes.Scope.scope_shared_key_active_and_missing_disqualified
#print axioms XpScapes.Scope.scope_holder_ignores_foreign_scopes
#print axioms XpScapes.Scope.scope_foreign_scopes_preserve_keepHeads
#print axioms XpScapes.Scope.scope_unmet_outranks_current_and_stale
#print axioms XpScapes.Scope.scope_unmet_not_evicted_by_old_heads
#print axioms XpScapes.Scope.scope_two_old_heads_cannot_evict_unmet
#print axioms XpScapes.Scope.scope_keepHeads_per_set_bounded
#print axioms XpScapes.Scope.scope_keepHeads_per_root_bounded
