# Owner-deferred Codex follow-up

An owner working in Feishu can bring a settled task back up at a specified time without composing a fresh message then. The owner supplies the exact task, delay and instruction before leaving. The P1 gateway preserves that delegation across restart and the existing scheduler wakes the gateway to release it.

Use Auto Loop for the wakeup and task dispatch. Use Bridge for Feishu identity, authorization, conversation selection, the durable delegation and notification delivery. Native Codex retains its existing tool, approval and sandbox policies.
