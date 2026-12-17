## ADDED Requirements

### Requirement: Present a useful incident summary and retain evidence
New owner-private refund notice cards SHALL show the incident state, verified aggregate evidence, and its sample time or range when available. The notice SHALL separately label the observation cycle start, and the recheck summary SHALL label its completion time. The card SHALL make the detailed historical evidence available within the same message.

#### Scenario: A refund notice contains incomplete evidence
- **WHEN** a notice has missing or insufficient evidence
- **THEN** the notice SHALL describe the gap and present independently verified observations with their original timing in the details
- **AND** the notice SHALL identify aggregate evidence as insufficient for locating an individual refund

#### Scenario: A recent sample and an older fault both matter
- **WHEN** the newest verified metrics differ from an eligible historical fault in the current observation
- **THEN** the summary SHALL show the newest verified metrics
- **AND** evidence details SHALL retain the historical fault and its sample time
- **AND** when independently verified samples show different fault predicates for one channel, the details SHALL retain the latest witness and timestamp for each predicate
- **AND** evidence details SHALL identify the complete assessed samples when those differ from the latest independently verified rows

#### Scenario: The diagnostic supplement finds a newer matching sample
- **WHEN** a verified diagnostic supplement supplies a newer sample for the missing channel
- **THEN** the summary SHALL include that sample and its time in the displayed range
- **AND** the automatic assessment SHALL retain the original cutoff

#### Scenario: The evidence exceeds the legacy card body limit
- **WHEN** the full set of normalized details cannot fit in the legacy matter card text field
- **THEN** the notice SHALL remain deliverable with an abbreviated legacy body
- **AND** the current gateway SHALL retain the complete details in the expandable card and same-matter quote

### Requirement: Run a single owner-requested refund snapshot per notice
The enrolled owner SHALL be able to schedule a read-only aggregate snapshot from a newly delivered notice. The snapshot SHALL use the configured evidence source and the existing managed observation cycle. The snapshot SHALL NOT change the incident's automatic recovery state or submit an Agent task.

#### Scenario: The enrolled owner clicks the confirmed source card
- **WHEN** an authenticated callback identifies the enrolled owner, the confirmed card message and its incident choice
- **THEN** the observer SHALL retain one reservation about five minutes later
- **AND** subsequent presses of that card SHALL reuse the original reservation
- **AND** a subsequent press SHALL acknowledge the existing reservation without promising a delivery outcome

#### Scenario: A callback has incorrect or unavailable authority
- **WHEN** a callback targets the wrong owner, chat or card identity, or the observer is paused
- **THEN** no reservation SHALL be created

#### Scenario: A due snapshot is observed after a restart
- **WHEN** an authorized reservation is due
- **THEN** the existing observer SHALL make a bounded read and persist the result including unavailable evidence
- **AND** it SHALL deliver the result as a reply to the confirmed source message in the original incident matter
- **AND** retrying projection SHALL use the same result card identity

#### Scenario: The result cannot reply to a recalled or deleted card
- **WHEN** Feishu explicitly reports that the original notice is unavailable and no earlier reply attempt has an uncertain outcome
- **THEN** the result SHALL identify that condition and the source incident's first firing time in the original private chat
- **AND** the result SHALL retain the source matter for future quotations
- **AND** the outbox SHALL persist the standalone route before sending and retry that route with the same delivery identifier
- **AND** an attempt on the standalone route SHALL have its own send boundary for uncertainty
- **AND** authentication failure before the message POST SHALL leave the latest attempt unsent

#### Scenario: A reservation or result projection fails
- **WHEN** a snapshot cannot be recorded or its result cannot be queued for delivery
- **THEN** the managed cycle SHALL continue automatic observation when it still holds valid ownership and is outside maintenance

#### Scenario: An owner-requested read is slow
- **WHEN** a recheck is still reading its evidence
- **THEN** scheduled automatic observation SHALL continue on its existing cycle

#### Scenario: Multiple rechecks are overdue
- **WHEN** the active observer has several due reservations
- **THEN** a single worker SHALL drain them in sequence independently of automatic observation

#### Scenario: Feishu has not accepted a recheck reply
- **WHEN** the recheck delivery is waiting for retry after a provider error
- **THEN** the retained recheck reply SHALL yield to subsequent ordinary messages
- **AND** refund cards for the same incident SHALL preserve their delivery order
- **AND** only a confirmed missing source permits switching to standalone delivery
- **AND** unrelated quotes SHALL remain routable when the recheck is unsent or confirmed refused and no earlier delivery is uncertain

#### Scenario: A payload is permanently refused
- **WHEN** Feishu definitively rejects a refund notice or recheck card payload
- **THEN** transport SHALL retain the refusal against the card identity and settle the queued delivery
- **AND** any earlier uncertain attempt SHALL remain recorded as unconfirmed

#### Scenario: The delivery retry window expires
- **WHEN** the card's first message POST dispatch is 55 minutes old
- **THEN** transport SHALL record the expiry and settle the queue entry without sending another copy
- **AND** confirmed refusals SHALL remain distinguishable from an earlier attempt with an uncertain outcome
- **AND** a response without a message ID SHALL leave the delivery unconfirmed

#### Scenario: A newer reread contradicts a prior recheck batch
- **WHEN** a recheck for the same incident returns different observations for a batch already seen in a prior recheck
- **THEN** the new recheck SHALL exclude that batch when assessing its samples
- **AND** the prior snapshot and automatic incident state SHALL remain independent of the new assessment

#### Scenario: The previous gateway still owns queued refund deliveries
- **WHEN** a previous gateway queued a refund card without recording a send window
- **THEN** the upgrade SHALL require the previous gateway to drain that delivery before it changes the refund retry schema
- **AND** the same check SHALL apply when re-upgrading a state directory used by an older gateway

#### Scenario: A reply target disappears after an unconfirmed attempt
- **WHEN** Feishu explicitly reports that the original notice is unavailable after an earlier reply attempt with an uncertain outcome
- **THEN** transport SHALL preserve the refusal and the earlier uncertainty against the result card and settle the queue entry without sending a standalone replacement
- **AND** an unknown quoted message that could be the unconfirmed result SHALL require an explicit matter reference and allow the owner to supply it in the same message
- **AND** recorded incoming messages and confirmed matter cards SHALL remain distinguishable from an unconfirmed outgoing card

#### Scenario: Rollback would strand an accepted recheck
- **WHEN** any accepted recheck has yet to reach transport
- **THEN** closed-state rollback SHALL require the active pilot to drain those rechecks first

#### Scenario: An older gateway receives the new callback
- **WHEN** a gateway that predates this change receives the snapshot button's callback
- **THEN** the callback SHALL leave the selected matter unchanged

#### Scenario: A snapshot sees healthy aggregate evidence
- **WHEN** the snapshot's aggregate evidence shows no monitored issue
- **THEN** the result SHALL present that observation scoped to its sampling window
- **AND** evidence details SHALL show both bounds of the queried log window
- **AND** the result SHALL leave the incident recovery decision to automatic observation
