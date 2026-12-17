## 1. Read-only snapshot replay

- [x] 1.1 Validate group identity and a one-hour-or-shorter window and report visible coverage.
- [x] 1.2 Compare ordered observations and preserve identical message occurrences.
- [x] 1.3 Document the local Computer Use workflow with a synthetic fixture and test its boundary cases.

## 2. Acceptance

- [x] 2.1 Replay the authorized live group using its observed time boundary and message counts, with any coverage gap reported.
- [ ] 2.2 Verify ordinary messages and deduplication on a live conversation with in-window activity before enabling scheduled reads.

The desktop read and local replay for 2.1 are recorded in [live acceptance](../../../docs/live-acceptance.md#2026-12-17-wechat-desktop-empty-window-replay). Check 2.2 remains open.

The in-window and out-of-window untimed-row regression cases fail against the initial implementation and pass with timestamp bounds and preserved source row numbers.
