---
'orga-build': minor
---

`orga-build dev <contentDir> --site <site>` and `orga-build build <contentDir> --site <site>` render a folder of `.org` files with a site defined apart from it, writing nothing into the folder. `--site` is a local folder or a git repository (`github:owner/repo[#ref]` or a git URL), shallow-cloned into `~/.cache/orga-build/sites/` and fetched again with `--refresh`; a cloned site's dependencies are installed once per commit when it needs more than orga-build and React. In dev, editing `orga.site.ts` or a file it imports restarts the server. The CLI also takes `--port` / `-p` and `--site-url`.
