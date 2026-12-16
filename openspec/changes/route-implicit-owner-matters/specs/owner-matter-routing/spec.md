## ADDED Requirements

### Requirement: Semantic owner routing holds the original message before admission

An opted-in P1 gateway SHALL classify eligible unquoted owner-private text before admitting it to a selected, established named matter. Verified matter references, explicit controls and existing deterministic routing decisions SHALL retain precedence.

#### Scenario: The request clearly starts independent work

- **WHEN** a scoped classification identifies a plain request about unrelated work while the named matter has prior ordinary work
- **THEN** the gateway SHALL admit the original message once into a new matter and use the normal execution resource and permission checks
- **AND** the new matter SHALL start with an independent Codex conversation

#### Scenario: A request belongs to the selected matter

- **WHEN** the classification identifies a plain continuation of the selected matter
- **THEN** the gateway SHALL admit the original message once using the existing conversation binding

#### Scenario: A classifier result is inconclusive or loses its context

- **WHEN** classification is ambiguous, busy, times out, fails validation, loses its process, or its selection, eligible admission history or maintenance epoch changes
- **THEN** the original message SHALL remain available through a confirmed owner choice before task admission
- **AND** if a new focus was selected before the choice was projected, the new focus SHALL be available on that choice
- **AND** no model verdict SHALL itself admit a task following such a change

#### Scenario: The same Feishu message is seen again

- **WHEN** the gateway receives a duplicate message during classification or after a routing disposition
- **THEN** it SHALL retain the original routing hold or accepted request
- **AND** restart recovery SHALL expose an unresolved hold as the same choice card without restarting classification

#### Scenario: Classification has a bounded scope

- **WHEN** the gateway submits an eligible request for semantic classification
- **THEN** it SHALL provide the current request and bounded summaries of owned matter context, including the last other matter when available, and accept only the enumerated routing decision
- **AND** classification SHALL use an ephemeral, read-only Codex turn with a bounded deadline, disabled execution tools, disabled lifecycle hooks and no external notification command
- **AND** the gateway SHALL reject app-server tool or question callbacks during classification
- **AND** a classifier result SHALL NOT create a control, select an arbitrary target, change permissions or send task instructions beyond the original request
