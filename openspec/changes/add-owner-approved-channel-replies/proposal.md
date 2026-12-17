## Why

A local Codex session can observe a group conversation and draft a reply. The enrolled owner needs to review and authorize one exact reply before the gateway writes to the group.

## What Changes

- Accept a Feishu reply draft over the managed P1 local control socket and enqueue an owner-private preview.
- Bind confirmation to the delivered preview, enrolled owner and exact group message and body.
- Read back the exact reply when Feishu returns a message ID. Preserve uncertainty without submitting a second write.
