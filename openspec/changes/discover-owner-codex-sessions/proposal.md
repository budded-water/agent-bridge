# Discover owner Codex sessions

The local Codex server exposes session titles and thread IDs. An owner currently needs to register each session before Bridge can show its progress in Feishu. Allow discovery by project and title, with a separate directory configuration for owner-private reads.

- List recent sessions or filter titles within one configured project directory.
- Look up saved progress by the full thread ID. Use title, last update and full ID to distinguish duplicate titles.
- Keep the existing registered aliases as the authority for submitting instructions to a Codex session.

The command uses saved native Codex metadata and turn status. It may have incomplete knowledge of activity in another Codex client. A Feishu command reply is delivered through the existing transport outbox.
