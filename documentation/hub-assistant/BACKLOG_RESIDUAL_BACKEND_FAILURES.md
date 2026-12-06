# Backend regression backlog - residual failures (final acceptance 2026-12-05)

Source: full backend regression on the release-candidate head family
(f76b25c1e..bd5f88013; backend code unchanged since f76b25c1e),
7203 passed / 35 failed / 79 skipped in 52 min. Zero regressions attributable
to the integration: every entry below is classified with base evidence.

## A. Pre-existing failures (34) - reproduce identically on merge-base 4ec72fba
with zero integration code present. Not release blockers; fixing them is
out of scope of the assistant integration. Tracked here for the owning teams.

- tests/test_ai_chat_runtime.py::test_ai_chat_tools_chain_employee_search_equipment_report_format_choice
- tests/test_ai_chat_runtime.py::test_ai_chat_tools_chain_employee_search_into_equipment_lookup
- tests/test_ai_chat_runtime.py::test_ai_chat_tools_use_effective_database_context
- tests/test_ai_chat_runtime.py::test_ai_run_prompt_keeps_attachment_metadata_when_extraction_is_empty
- tests/test_ai_chat_runtime.py::test_ai_run_prompt_uses_file_summary_when_caption_is_empty
- tests/test_ai_chat_runtime.py::test_ai_tool_admin_can_target_specific_database
- tests/test_app_db_identity_services.py::test_settings_and_db_selection_work_with_app_db_backend
- tests/test_app_db_identity_services.py::test_settings_mobile_bottom_nav_items_work_with_json_fallback
- tests/test_chat_calls_migration.py::test_database_without_chat_tables_is_left_alone
- tests/test_chat_files_and_notifications_service.py::test_chat_push_subscription_receives_message_push_payload
- tests/test_chat_files_and_notifications_service.py::test_send_message_defer_push_notifications_enqueues_outbox_jobs
- tests/test_chat_runtime_split.py::test_chat_scale_pool_capacity_matches_cluster_budget
- tests/test_chat_scheduled_messages.py::test_0125_creates_the_table_when_0124_was_recorded_without_it
- tests/test_chat_scheduled_messages.py::test_0125_is_idempotent_when_0124_created_the_table
- tests/test_chat_scheduled_messages.py::test_0125_skips_a_database_without_chat_tables
- tests/test_chat_sticker_favorites.py::test_sticker_favorites_revision_is_the_single_head_descendant
- tests/test_docflow_service.py::test_api_rejects_extra_fields_and_does_not_return_password
- tests/test_e2e_ai_draft_reliability.py::test_claude_transport_keeps_recipient_arguments_through_http_worker
- tests/test_e2e_ai_smart_memory.py::test_action_state_comes_from_storage_and_cannot_become_a_personal_fact
- tests/test_e2e_ai_smart_memory.py::test_correction_replaces_fact_and_keeps_source_backed_versions
- tests/test_e2e_chat_groups.py::test_mention_all_is_limited_to_owner_and_moderators
- tests/test_e2e_route_auth_sweep.py::test_anonymous_callers_are_rejected_everywhere_except_the_reviewed_public_routes
- tests/test_my_files_storage_v2.py::test_purge_keeps_blob_file_on_rollback_and_removes_it_after_commit
- tests/test_tracked_env_files_are_sanitized.py::test_tracked_env_like_files_do_not_contain_non_agent_live_secrets
- tests/test_voice_diarization_chunk.py::test_exact_num_speakers_caps_window_but_not_registry
- tests/test_voice_diarization_chunk.py::test_invalid_chunk_config_raises
- tests/test_voice_diarization_chunk.py::test_long_audio_uses_chunked_runner_with_global_registry_params
- tests/test_voice_diarization_chunk.py::test_native_chunk_payload_calls_pipeline_and_aligns_embeddings
- tests/test_voice_diarization_chunk.py::test_native_chunk_payload_rejects_misaligned_embeddings
- tests/test_voice_diarization_chunk.py::test_short_audio_and_disabled_chunking_keep_legacy_path
- tests/test_voice_suggest_fragments.py::test_best_mapping_is_one_to_one_and_ignores_label_names
- tests/test_voice_suggest_fragments.py::test_disagreement_counts_only_real_conflicts_after_relabeling
- tests/test_voice_suggest_fragments.py::test_speech_in_only_one_run_counts_half
- tests/test_voice_video_hints.py::test_active_tile_is_the_orange_ring_not_orange_blobs_or_empty_frames

## B. Test-isolation artifact (1) - passes standalone, fails only in full-suite ordering

- tests/test_onlyoffice_branding.py::test_transient_read_failure_is_retried_before_branding_is_applied

passes 13/13 when the module runs alone; in the full suite an earlier import
of the singleton defeats the fake-clock injection. Test harness debt in the
RC-line-added test itself, not a product defect.

## Disposition

Neither category blocks the assistant release gate. Category A failures existed
before the integration branch was created; category B requires a test-isolation
fix (reset the clock patch boundary), not a product change.

## Optional post-release hardening - brokered OCR (security re-review 2026-12-06)

Separate category: these are NOT regression failures and NOT release
blockers. They are the non-blocking hardening items from the focused
security re-review of the brokered sibling-worker OCR design (verdict
APPROVE WITH DOCUMENTED RESIDUALS, zero blocking must-fix; see the status
document round-5 section). Accepted residuals documented there are
deliberate owner-visible acceptances, not items in this list.

1. Extend scratch-space accounting to the whole per-invocation workspace,
   or downgrade the post-hoc scratch-size check to a partial diagnostic.
2. Strict UTF-8 decoding in the worker JSONL parse, plus a malformed-JSONL
   regression test (fail-closed behavior is implemented; the exact decoding
   strictness and its regression coverage are not yet pinned by a test).
3. Strengthen the rogue-pipe test: native probe client asserting
   ERROR_ACCESS_DENIED on the object-specific DACL (current coverage is
   managed-level).
4. Deterministic fault-injection test for the pipe replacement retry path
   in the broker accept loop.
5. **RESOLVED / INTEGRATED in `d417afa34` (2026-12-06).** The concurrency
   regression tests
   (`ConcurrentRealBrokeredExecutorInvocationsOverlapInSeparateWorkerProcesses`,
   `ConcurrentRealBrokeredPipeInvocationsOverlapInSeparateWorkerProcesses`,
   with a `ProcessorCount < 6` guard so low-core machines skip cleanly), the
   3-page multipage fixture `fixture-scanned-3page.pdf` (SHA256
   `cde98731e7c844b814bfa7cafeb6afcf93855fb1527642459f04eaece72eedfd`),
   TestHost multipage support and the optional internal `workerSlotAcquired`
   diagnostic callback were ported from the scratch worktree
   `C:\Project\HUB-IT-ocr-hardening` into this branch. Verified on the
   integration host: focused Release suite 43/43 passed with real overlap
   evidence (executor overlap 10,738 ms, pipe overlap 10,751 ms, maximum
   simultaneous workers = 2 on slots slot0/slot1), `Hub.AgentTools.Tests`
   195/195, Release and PerfBench builds 0 warnings / 0 errors. These tests
   are the instrumented evidence (true parallel overlap on slots slot0/slot1)
   that closed the parallel-OCR investigation.
6. Lazy/cached payload provisioning to reduce the one-time ~442 MiB
   per-broker-session copy cost (measured first-copy span ~170 ms with copy
   offload; correctness is unaffected, this is a startup-cost optimization).
