# Attach owner-created Codex sessions to Feishu

The operator opens work in the Codex app and wants to check it or queue a follow-up from Zhe! Bot. The managed handoff gateway currently knows only tasks admitted through Feishu. Extend the enrolled owner's private chat with explicit commands over locally registered Codex threads.

The local registry binds an alias to an exact native thread ID and canonical directory. Read-only status uses metadata and the most recent stored turn without loading the conversation. A follow-up uses Codex's native queue. Codex owns when the original session consumes the message and which permissions govern execution. This change leaves Autoloop admission, project work, policy, approvals and active-turn steering under their existing owners.

A real installed Codex 0.167.1 protocol probe with a simulated loopback model queued a follow-up through a second app-server process during an active turn. The original process consumed it in the same thread after the first turn completed. Repeating the native client message ID created a second submission in the fixture, so transport must reserve the Feishu message identity durably before dispatch and never replay an uncertain write.
