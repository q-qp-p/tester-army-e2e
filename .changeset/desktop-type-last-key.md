---
'@e2e-dev/desktop': patch
---

Typing (`keyboard.type`, `pressSequentially`, and the agent's `type`) now waits, up to the key settle time, for the app to take the last key before it answers. Before, a read right after it, such as `inputValue()`, could miss the last character.
