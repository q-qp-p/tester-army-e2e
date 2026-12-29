---
'@e2e-dev/web': patch
---

Fix `web({ connect })` failing on an `http://user:password@host` CDP endpoint and printing the password in the error, `report.json`, and `trace.md`.

e2e now sends the URL credentials as basic auth to discovery and the WebSocket handshake, and reports a connection failure without the endpoint.
