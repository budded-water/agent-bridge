## ADDED Requirements

### Requirement: Private preview and exact owner authorization
An explicitly enabled managed P1 installation SHALL stage a bounded draft for a verified bot-member Feishu group and publish a complete private preview to its enrolled owner. Group mention intake remains separately configured.

#### Scenario: Approve a delivered preview
- **WHEN** the enrolled owner explicitly confirms the draft in the enrolled private chat as a quote of its confirmed preview
- **THEN** the gateway verifies the original group, source revision, draft and expiry before submitting at most one reply to the original thread

#### Scenario: Stale or unauthorized approval
- **WHEN** the preview, owner, source or expiry cannot be verified
- **THEN** the gateway does not send the proposed group reply

### Requirement: Durable send authority and provider evidence
The gateway SHALL commit its send intent before requesting delivery and distinguish confirmed provider state from an unknown outcome.

#### Scenario: Duplicate approval or lost send response
- **WHEN** a confirmation is repeated or a delivery is interrupted
- **THEN** the relay does not submit a second group reply
- **AND** an already known reply ID can be checked by a bounded read-only query
- **AND** interrupted confirmation events retain a private notification path after restart
