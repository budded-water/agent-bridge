## ADDED Requirements

### Requirement: Project-scoped owner Codex session discovery

A managed gateway SHALL offer Codex session discovery only to the enrolled owner in the configured private chat and only for explicitly configured local discovery directories. Discovery directories SHALL confer authority to read session metadata and SHALL NOT confer task routing or queue authority.

#### Scenario: The owner searches a configured project's recent sessions

- **WHEN** the owner requests a configured project with or without a title filter
- **THEN** the gateway uses a bounded native list request for that directory and excludes archived, ephemeral and child sessions from the list
- **AND** any title filter is matched against the title before results count toward the display limit
- **AND** it shows the available title, last update and exact thread ID without conversation contents

#### Scenario: The owner requests a discovered thread by ID

- **WHEN** the owner asks for progress using the full thread ID command
- **AND** an identically spelled registered alias may refer to another session
- **THEN** the gateway verifies the returned thread identity and its membership in a configured discovery directory before reading the latest turn status
- **AND** it reports saved status and qualifies real-time activity when the server cannot observe it

#### Scenario: The requested session is outside the discovery scope

- **WHEN** another user or group invokes discovery, or an owner requests a thread outside the configured directories
- **THEN** the gateway does not return that session's metadata or progress

#### Scenario: The owner tries to queue from a discovered ID

- **WHEN** the owner supplies a discovered ID that has no explicitly registered queue alias
- **THEN** the gateway does not submit a queue request or start a native turn
