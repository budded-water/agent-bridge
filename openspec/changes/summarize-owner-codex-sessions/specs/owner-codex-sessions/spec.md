## ADDED Requirements

### Requirement: Owner-private summaries of saved Codex session content

For an explicitly summary-enabled discovery directory, the exact-ID command SHALL summarize a bounded set of recent visible, saved conversation messages. It SHALL verify the private owner, exact thread identity, configured directory, and recognized personal CLI or editor provenance before reading content. Unverified, managed and forked threads SHALL remain metadata-only. A metadata-only configuration SHALL continue to read status fields without loading conversation items or invoking a model.

#### Scenario: Inspect work and current blockers

- **WHEN** an authorized owner requests progress by ID for an enabled project
- **THEN** the reply describes the task, completed work, current work or next steps, and blockers or decisions documented in the sampled conversation
- **AND** it identifies the summary as derived from recent saved records and does not invent results or imply that unsaved work was observed

#### Scenario: Summarize without continuing the original session

- **WHEN** the gateway generates a summary
- **THEN** it uses a separate temporary, tool-disabled Codex session with only bounded visible text
- **AND** it excludes tool outputs, reasoning, injected Bridge references, attachments and known configured secrets, and neither resumes nor writes into the original thread

#### Scenario: Saved content or a clean summary is unavailable

- **WHEN** the saved dialogue is empty or the separate model response cannot be verified
- **THEN** the owner receives the existing saved status and a clear explanation of the missing summary
- **AND** the gateway does not return raw dialogue or automatically retry the summarization

#### Scenario: The native history window is incomplete

- **WHEN** a later item page is unavailable or the latest-turn page budget is exhausted
- **THEN** the gateway preserves the available dialogue in native message order and identifies the incomplete coverage in its reply
- **AND** progress commentary has its own budget so it cannot consume the space reserved for user requests and earlier final answers
