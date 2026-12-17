## ADDED Requirements

### Requirement: Owner-private one-shot delegation

The opt-in handoff gateway SHALL accept a plain-text `/follow-up <minutes> <task-id> <instruction>` from its enrolled private-chat operator with the maintenance role. It SHALL identify the exact owned source execution, confirm its sealed completed native outcome and bind to its current conversation. The delay SHALL be 1–1440 minutes with a 15-minute window for dispatch. A conversation MAY have one pending delegation.

#### Scenario: Delegation can be viewed and revoked

- **WHEN** the owner requests `/follow-ups` or `/cancel-follow-up <schedule-id>`
- **THEN** the gateway SHALL display owner-scoped history or revoke the exact pending delegation, respectively

#### Scenario: Duplicate events and restart

- **WHEN** the Feishu command is redelivered or multiple wakeups occur across a restart
- **THEN** the retained delegation SHALL produce at most one admission, retaining the actual originating Feishu message and the exact native conversation

#### Scenario: An admission refusal survives redelivery

- **WHEN** a booking command is refused because the feature is unavailable, admission is paused or a booking already exists
- **THEN** the gateway SHALL retain the refusal by message identity and SHALL require a fresh owner message after the condition clears

### Requirement: Scheduler wakeup and bounded dispatch

An Auto Loop cron rule SHALL invoke a fixed local maintenance operation with no user content. A due delegation SHALL enter the ordinary event/Worker path only if admission is open, the owner remains authorized, the canonical project has drained, and the exact anchor is current. The admitted task SHALL keep its deadline and anchor at Worker reservation. The Worker SHALL revalidate the active permit, deadline and eligibility under its current configuration before submitting the native turn.

#### Scenario: Project busy, anchor superseded or window expired

- **WHEN** the project is busy or admission is paused
- **THEN** no follow-up SHALL be admitted during that wakeup
- **AND** a stale, revoked or expired delegation SHALL never start a native turn
- **AND** an expired request with no Worker grant SHALL leave the admission queue
- **AND** expiry during native preparation SHALL be retained in the booking status
- **AND** a confirmed unsubmitted turn SHALL preserve the previous completed conversation anchor

#### Scenario: Native approval required

- **WHEN** the delegated turn encounters a native approval or question
- **THEN** the ordinary Feishu control path SHALL preserve the real pending interaction and its existing policy
