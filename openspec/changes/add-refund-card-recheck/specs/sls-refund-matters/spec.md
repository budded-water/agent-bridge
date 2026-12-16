## ADDED Requirements

### Requirement: Present a useful incident summary and retain evidence
New owner-private refund notice cards SHALL show the incident state, observation time when available, and verified aggregate evidence. The card SHALL make the detailed historical evidence available within the same message.

#### Scenario: A refund notice contains incomplete evidence
- **WHEN** a notice has missing or insufficient evidence
- **THEN** the notice SHALL describe the gap and present independently verified observations with their original timing in the details
- **AND** the notice SHALL identify aggregate evidence as insufficient for locating an individual refund

### Requirement: Run a single owner-requested refund snapshot per notice
The enrolled owner SHALL be able to schedule a read-only aggregate snapshot from a newly delivered notice. The snapshot SHALL use the configured evidence source and the existing managed observation cycle. The snapshot SHALL NOT change the incident's automatic recovery state or submit an Agent task.

#### Scenario: The enrolled owner clicks the confirmed source card
- **WHEN** an authenticated callback identifies the enrolled owner, the confirmed card message and its incident choice
- **THEN** the observer SHALL retain one reservation about five minutes later
- **AND** subsequent presses of that card SHALL reuse the original reservation

#### Scenario: A callback has incorrect or unavailable authority
- **WHEN** a callback targets the wrong owner, chat or card identity, or the observer is paused
- **THEN** no reservation SHALL be created

#### Scenario: A due snapshot is observed after a restart
- **WHEN** an authorized reservation is due
- **THEN** the existing observer SHALL make a bounded read and persist the result including unavailable evidence
- **AND** it SHALL deliver the result as a reply to the confirmed source message in the original incident matter
- **AND** retrying projection SHALL use the same result card identity

#### Scenario: The result cannot reply to a recalled or deleted card
- **WHEN** Feishu explicitly reports that the original notice is unavailable
- **THEN** the result SHALL identify that condition and the source incident's first firing time in the original private chat
- **AND** the result SHALL retain the source matter for future quotations

#### Scenario: A reservation or result projection fails
- **WHEN** a snapshot cannot be recorded or its result cannot be queued for delivery
- **THEN** the managed cycle SHALL continue automatic observation when it still holds valid ownership and is outside maintenance

#### Scenario: An older gateway receives the new callback
- **WHEN** a gateway that predates this change receives the snapshot button's callback
- **THEN** the callback SHALL leave the selected matter unchanged

#### Scenario: A snapshot sees healthy aggregate evidence
- **WHEN** the snapshot's aggregate evidence shows no monitored issue
- **THEN** the result SHALL present that observation scoped to its sampling window
- **AND** the result SHALL leave the incident recovery decision to automatic observation
