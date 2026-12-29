---
'e2e': patch
'@e2e-dev/core': patch
---

Change `e2e init` so the provider list it reads from GitHub can put a newly added provider first and add an observability question, without a CLI upgrade. Providers this release ships keep their order.

When the list names an observability reporter, the wizard asks about it after the model and adds the one you pick to `reporters` in `e2e.config.ts`. The wizard now reads the list with `--gateway` too; `--yes` still reads nothing. `E2E_API_KEY` joins the provider keys redacted from output.
