## ADDED Requirements

### Requirement: Report known faults with incomplete recovery evidence

The observer SHALL report verified fault evidence from the current incident even when newer evidence is required for a recovery decision. Each disclosed sample SHALL carry its observation time. Fault diagnostics confer no closure authority.

#### Scenario: A repeated firing follows the latest fault sample

- **WHEN** a current incident contains a fresh, in-window backlog or failed recovery sample before its latest firing
- **THEN** the observer SHALL make the known fault and its sample time available to the gateway
- **AND** the recovery assessment SHALL continue to require evidence after the latest firing

#### Scenario: The final healthy sample alone cannot confirm recovery

- **WHEN** the final observation is healthy and the incident still lacks sufficient evidence after the latest firing
- **THEN** the observer SHALL include any eligible fault evidence from the final read in the human handoff

#### Scenario: Channel-specific query counts are absent or inconsistent

- **WHEN** the recovery sample has optional channel counts whose sum or identity cannot be validated
- **THEN** the observer SHALL retain its validated aggregate outcome and omit channel attribution


#### Scenario: One evidence source returns a conflicting batch

- **WHEN** the current read contains a source conflict
- **THEN** the observer SHALL report any independently verified fault in the other source
- **AND** it SHALL leave recovery unconfirmed and exclude disputed evidence from the diagnosis
- **AND** distinct batches with an indistinguishable latest timestamp SHALL NOT be selected by row order

#### Scenario: An observed batch is contradicted

- **WHEN** one recovery batch has conflicting terminal outcomes or one backlog batch has conflicting counts for the same channel in an observed window or across retained observations of the incident
- **THEN** the observer SHALL exclude the disputed terminal or channel from diagnosis and exclude the batch from closure
- **AND** a restart SHALL preserve the dispute for the remaining incident observations
- **AND** the historical report SHALL retain each distinct sanitized sample and its timestamp from the bounded reads that contributed to the dispute

#### Scenario: Closure follows a legacy observation

- **WHEN** the earlier follow-up lacks recorded coverage of its backlog or recovery batches
- **THEN** that follow-up SHALL remain historical evidence and SHALL NOT satisfy the new two-batch closure check
- **AND** its individually validated samples within a retained primary or supplemental read window MAY contradict a later batch
