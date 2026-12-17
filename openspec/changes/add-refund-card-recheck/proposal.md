## Why

An owner returning to a refund alert in Feishu needs the current conclusion, the evidence behind it, and a quick way to see whether the aggregate situation has changed. A new alert already has an incident matter and may arrive before any native task has acquired an execution ID.

## What changes

- Put the current observation status, usable aggregate counts and their observation time first. Fold the original diagnostic evidence into an expandable panel.
- Let the enrolled owner request one read-only snapshot about five minutes after pressing the delivered alert card's button.
- Use the managed observer's existing clock and evidence query. Persist the snapshot and one result card in the original matter with the confirmed source message as the reply target.

## Capabilities

### Modified capabilities

- `sls-refund-matters` adds a summary layout and an owner-authorized snapshot.

## Impact

The observer ledger owns the booking and immutable result. A card press binds the confirmed Feishu message to its stored incident. A single ledger row deduplicates presses for that notice. The bounded log reader runs after automatic observation with an independent completion, and the ledger keeps an outcome for incomplete evidence. The transport outbox uses the persisted result ID across projection retries. A recheck waiting for delivery retry yields to ordinary messages. Recovery decisions continue to use the automatic observer's ledger. A quoted text task takes the established Auto Loop and Codex path.
