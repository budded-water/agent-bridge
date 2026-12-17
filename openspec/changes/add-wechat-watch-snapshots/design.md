## Context

A desktop screenshot provides ordered rows and visible time anchors. The client does not expose stable message IDs through the observed accessibility tree.

## Decisions

- Codex Computer Use reads the selected conversation and supplies structured observations. The replay validates the conversation label and the requested time window. The label identifies the selected display, with account and group selection established by the operator.
- Use the latest observation as the evidence for the report. Compare the full ordered in-window rows with the previous observation only when both have a verified lower bound and latest position and their known rows form an ordered prefix. Two identical rows may represent two distinct messages.
- Report gaps in time coverage and unreadable rows explicitly. The report supplies text for Codex to extract tasks and draft replies. The replay performs no network requests, schedules no work and does not access the compose editor.

## Validation

Exercise newly added text, identical consecutive text, repeated and non-overlapping observations, wrong conversations, unreadable rows and missing time coverage. Replay one authorized live conversation using only the facts needed to report its time window.
