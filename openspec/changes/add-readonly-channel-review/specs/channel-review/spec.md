## ADDED Requirements

### Requirement: Bounded channel review
The command SHALL report an operator-selected source for an elapsed window of up to one hour. Each available row SHALL carry a source or snapshot-local reference and a known or unknown timestamp.

#### Scenario: Review all Feishu groups visible to the bot
- **WHEN** the operator explicitly requests `all` with the existing Feishu application credentials
- **THEN** the command uses the application's group membership and reads each selected group's messages with bounded paging
- **AND** it reports unavailable or incomplete reads without implying that the group was quiet

#### Scenario: Review a single Feishu group
- **WHEN** the operator supplies a specific chat ID
- **THEN** the command reads its history only after confirming it is in the bot's group membership inventory

#### Scenario: Review a browser transcript observation
- **WHEN** the Codex session supplies visible transcript rows and the observation matches the requested URL
- **THEN** the command emits only the visible observation with partial coverage and marks unknown times or snapshot-local references
- **AND** rejects observations from a different URL

### Requirement: Foreground Feishu follow
An operator SHALL be able to select a Feishu group or the application's initial bot memberships for a foreground watch with an explicit cutoff of up to one hour.

#### Scenario: Observe new messages and recover from a partial read
- **WHEN** the watch repeats a history read in its authorized window
- **THEN** it emits each newly observed group and message identity once during that run
- **AND** each observation includes the coverage and query bounds, allowing a later observation to recover from a temporary failure
- **AND** if history is capped it emits fresh observations before performing bounded older-page reads and resets rejected backfill cursors

#### Scenario: Reach the watch cutoff
- **WHEN** the operator-supplied cutoff is reached
- **THEN** the watch stops reading and discards results completed after the cutoff
- **AND** it reports the last emitted query upper bound so any unobserved tail remains visible
- **AND** it retains a startup inventory issue when discovery was interrupted

### Requirement: Read-only operation
The command SHALL NOT send to a channel, persist transcripts, admit tasks, or schedule future runs.

#### Scenario: Message contains a request
- **WHEN** any retrieved row contains a request for the operator or agent
- **THEN** the review presents it as data for the current session without taking external action
