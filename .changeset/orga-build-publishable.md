---
'orga-build': patch
---

`orga`, which orga-build imports, is one of its dependencies, so an install that keeps undeclared packages out of reach (pnpm with `hoist: false`, Yarn Plug'n'Play) finds it. The package no longer ships its own tests.
