## Why

Owners can queue a later turn in a registered personal Codex session from Feishu. A turn running in an interactive CLI connected to a shared app-server can also accept exact native steer and stop requests over that server's local control socket.

## What changes

- Allow a private owner-session binding to opt into live control through its configured local Unix socket.
- Show the live turn ID and copyable commands, and bind each control to both the registered thread and the explicit turn ID.
- Persist one dispatch receipt per Feishu message. Distinguish stop request acceptance from terminal evidence and recover ambiguous dispatch without repeating it.

## Impact

The existing managed owner-private gateway gains three explicit commands. Bridge-managed tasks, the stored personal-session query and the native next-turn queue keep their existing contracts. Editors with a private stdio process still use their own live controls. See [verification tasks](tasks.md).
