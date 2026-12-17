## ADDED Requirements

### Requirement: Bounded channel review
The command SHALL report an operator-selected source for an elapsed window of up to one hour. Each available row SHALL carry a source or snapshot-local reference and a known or unknown timestamp.

#### Scenario: Review all Feishu groups visible to the bot
- **WHEN** the operator explicitly requests `all` with the existing Feishu application credentials
- **THEN** the command uses the application's group membership and reads each selected group's messages with bounded paging
- **AND** it reports unavailable or incomplete reads without implying that the group was quiet

#### Scenario: Review a browser transcript observation
- **WHEN** the Codex session supplies visible transcript rows and the observation matches the requested URL
- **THEN** the command emits only the visible observation with partial coverage and marks unknown times or snapshot-local references
- **AND** rejects observations from a different URL

### Requirement: Read-only operation
The command SHALL NOT send to a channel, persist transcripts, admit tasks, or schedule future runs.

#### Scenario: Message contains a request
- **WHEN** any retrieved row contains a request for the operator or agent
- **THEN** the review presents it as data for the current session without taking external action
