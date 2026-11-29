---
'orga-build': minor
---

`defineSite` takes its pages as a map keyed by route: `'/about': { view, org }` is one page, and `'/writing/{slug}': { view, org: 'writing/**/*.org', collection: 'writing' }` is a page for each file the glob matches, `{slug}` filled with the file's `#+slug:` or name and `{path}` with its path. `endpoints` is a map from route to module. `resolve(ctx)` is now optional, for pages no file stands behind. `defineSite` is typed so that a `view` missing from `views`, an unknown placeholder and a misspelt field are type errors.
