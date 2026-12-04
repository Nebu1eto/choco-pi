---
"@choco-pi/provider-synthetic": major
---

Move Synthetic settings into `/preferences` → Model → Providers → Synthetic (shortcut `/preferences providers`) and store them globally in `settings.json` under `chocoPi.synthetic`. The separate Synthetic settings command is removed, `<agentDir>/extensions/synthetic.json` is migrated once, and project `.pi/extensions/synthetic.json` files are no longer read.
