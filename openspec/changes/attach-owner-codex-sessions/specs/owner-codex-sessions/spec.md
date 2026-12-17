## ADDED Requirements

### Requirement: Explicit private session registration
The managed gateway SHALL accept an optional private registry of aliases, exact native UUIDs and canonical directories. The enrolled private maintenance owner SHALL be the only actor who can use the registry. Commands SHALL match an explicit alias and verify the live native metadata against the registered thread and directory before reading progress or queuing. Empty configuration, unavailable directories, mismatched threads, and unauthorized actors SHALL confer no access. An unavailable directory SHALL affect only its registered alias.

#### Scenario: Query a manually opened session
- **WHEN** the owner requests a registered alias
- **THEN** the reply identifies the registered alias, the last stored update and latest turn status when available
- **AND** a thread not loaded in the query process has unverified live activity
- **AND** the query does not resume the thread, call a model or expose its transcript

### Requirement: Dispatch once and report actual native acceptance
An explicit owner command SHALL reserve its real Feishu message identity before sending text to the registered thread's native queue. Duplicate delivery and uncertain acknowledgement SHALL never replay the write. The reply SHALL distinguish native acceptance from execution and display an uncertain acknowledgement as unknown. Existing maintenance pauses and lost consumer ownership SHALL prevent new submissions. A settled receipt left unresolved by a storage error or an interrupted gateway SHALL be recovered as unknown without another native write. The operation SHALL not resume a thread, start a turn or change a running turn directly.

#### Scenario: Queue during an active Codex turn
- **WHEN** the owner submits an explicit follow-up to the registered native queue
- **THEN** the gateway acknowledges only the queue submission
- **AND** Codex owns whether and when the original thread consumes it

#### Scenario: Lost acknowledgement
- **WHEN** the native write may have succeeded but no acknowledgement reaches the gateway
- **THEN** replay of the same Feishu message does not issue another native queue write
