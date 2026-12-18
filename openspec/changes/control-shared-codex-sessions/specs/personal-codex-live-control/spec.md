## ADDED Requirements

### Requirement: Exact live control of opted-in personal Codex sessions

The managed gateway SHALL allow only the enrolled private owner to use an explicitly registered live control socket. It SHALL match native thread identity, canonical directory and the explicit active turn ID before dispatching a control. The app-server SHALL enforce the same turn ID when executing the control.

#### Scenario: Owner targets a running CLI turn

- **WHEN** the owner asks for the live state of a bound session on its shared app-server
- **THEN** the gateway shows the active turn ID and copyable steer and stop commands for that turn
- **AND** a valid steer sends input to the specified native turn without creating another turn

#### Scenario: The requested turn has already ended

- **WHEN** a control names a stale turn on an otherwise valid session
- **THEN** the gateway does not target the newer turn or enqueue the input

#### Scenario: Codex accepts a stop request

- **WHEN** the app-server acknowledges the exact interrupt request
- **THEN** the gateway reports that the stop request was sent
- **AND** it reports stopped only after the same server provides interrupted terminal evidence for that turn

#### Scenario: Native outcome is uncertain

- **WHEN** acknowledgement is lost or the gateway restarts with a pending dispatch
- **THEN** the gateway reports uncertainty without replaying the Feishu message or starting a new turn
