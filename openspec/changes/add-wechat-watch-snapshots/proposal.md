## Why

The WeChat desktop pilot could identify the selected group and its last activity from a screenshot. The accessibility tree exposed the window but no message body. A repeatable replay is needed before relying on a visual read for a time-window summary.

## What Changes

- Add a standalone command that accepts one or two structured observations of a selected WeChat desktop conversation.
- Report the observed time window, unreadable rows, source references for task extraction, and the messages added since a comparable observation.
- Use Computer Use to obtain the observations and keep the replay separate from gateway admission and delivery.

## Capabilities

### New Capabilities

- `wechat-watch-snapshots`: Read-only replay of bounded WeChat desktop observations.

## Impact

The command runs locally through `npm run watch:wechat`. The default Bridge service, Feishu gateway, Auto Loop and Codex execution path keep their existing entry points.
