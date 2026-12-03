---
'@e2e-dev/core': patch
---

Cached taps, hovers, and drags at a point recorded inside a control wait until the point lands inside that control on screen, so a drag waits for a late or hidden drop target, and a drag that waits for one end stops if a control named like the other end appears meanwhile, or leaves while the recorded point has to pick between them. A point placed inside one of several same-named controls hands off when a sibling overlaps it at that pixel. While replay waits for a control it found by test ID, it never falls back to a same-named control without that ID, and a drag whose drop point is ambiguous stops even while a source already on screen is still loading (hidden, without a box, or out of view); a source not on screen yet still waits.
