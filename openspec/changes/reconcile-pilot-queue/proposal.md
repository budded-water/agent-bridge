# Reconcile stopped P1 queue work

P1 already retains a Bridge permit and an independent Auto Loop event. A Worker can exit between reserve and owner publication. The Hub can also finish a queued event before any Worker gets a permit. The gateway needs a bounded way to present and recover both cases.

Use the persisted reserve time to bound the first owner's startup, and retain the guard when native effects remain uncertain. Reconcile a verified terminal Hub run through its existing source event when the admission ledger has issued no permit.
