---
'orga-build': minor
---

Sites can live apart from their content: `defineSite` describes one in `orga.site.ts`, mapping `.org` files to routes, named views, endpoints and collections, whatever folders the files sit in. A view renders a whole page, an `.org` file's `#+layout: <name>` picks one, and pages with none get a readable built-in view whose CSS ships only when it is used. Links between `.org` files point at the routes they are mounted on, and `getCollection(name)` returns a site's named collections. `serve` and `defineSite` are exported.
