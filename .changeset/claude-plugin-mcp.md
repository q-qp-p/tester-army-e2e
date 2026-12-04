---
"e2e": patch
---

The Claude Code plugin registers the e2e MCP server again, like the Codex and Cursor plugins, so Claude Code and Grok Build users no longer need to register it in the project. If you registered it in the project (`e2e init --mcp`), remove that entry once the plugin is installed, or the agent sees every tool twice.
