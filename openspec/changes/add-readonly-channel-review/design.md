## Design

The local command consumes a source, target and elapsed time window on stdin and returns a structured report on stdout. The operator's Codex session uses that report as evidence for draft work.

Feishu uses the existing application identity and official SDK. The inventory endpoint lists bot memberships for the explicit `all` target. The history endpoint uses bounded paging for each selected group and validates the returned chat, time and message identity. A group failure is reported alongside the remaining groups.

Follow mode snapshots the selected group memberships at startup and re-reads the elapsed watch window at a fixed cadence. It emits only newly observed group and message identities, preserves each observation’s coverage status, and aborts Feishu reads at the supplied cutoff. It reports the last emitted history upper bound.

The active Codex session captures visible browser transcript rows through its authorized browser tool. The command verifies the observed page URL and exact time window, discloses visible-only coverage and distinguishes source IDs from observation-local references.

## Authority

The command reads only. The existing Feishu ingress, execution, transport, and scheduling services run independently. Review tests use synthetic inputs; live evidence retains only the verified scope and aggregate results.
