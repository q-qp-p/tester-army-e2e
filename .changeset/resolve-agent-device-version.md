---
'@e2e-dev/mobile': patch
'@e2e-dev/eas': patch
---

Device providers now get the installed agent-device version in `agentDeviceVersion`, including one forced by a package-manager override. With TestMu or Revyl, the provider plugin must then match that installed version.
