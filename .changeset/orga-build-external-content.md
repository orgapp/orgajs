---
'orga-build': minor
---

The dev server works with content outside the Vite root: it finds React for `.org` files there, picks up new and deleted files, and serves files beside them. It also works with no React installed beside the site or the content, using orga-build's own. `build`, `serve` and `orgaBuildPlugin` take `provider`, `htmlPath`, `cacheDir` (Vite's cache and the server bundle go under it, so nothing is written beside the content) and `publicDir`; `serve` returns the Vite server.
