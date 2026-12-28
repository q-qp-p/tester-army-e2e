---
'e2e': patch
'@e2e-dev/core': patch
---

Allow `getAttribute` and `toHaveAttribute` on password fields, such as `toHaveAttribute('type', 'password')`. Only the `value` attribute still fails with `POLICY_DENIED`.
