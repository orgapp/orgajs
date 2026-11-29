import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { globby } from 'globby'
import { getSettings } from 'orga'
import { runnerImport } from 'vite'
import {
	getContentId,
	getContentPath,
	getSlugFromContentFilePath,
	isDraft,
	setup
} from './files.js'
import { ensureDir, exists } from './fs.js'
import { realpath } from './util.js'

/**
 * @typedef {Object} SitePageFields
 * @property {string} [view]
 *   The module that renders the page, passed the `.org` file at `dataPath`,
 *   if it is one, as `children`
 * @property {Record<string, unknown>} [overrides]
 *   Metadata the site sets over the `.org` file's keywords
 */

/**
 * @typedef {import('./files.js').Page & SitePageFields} SitePage
 *   A page route
 */

/**
 * @typedef {Object} ResolvedSite
 * @property {Record<string, SitePage>} pages
 *   Page routes, keyed by slug
 * @property {Record<string, import('./files.js').EndpointRoute>} endpoints
 *   Endpoint routes, keyed by route
 * @property {Record<string, string>} layouts
 *   Layout files, keyed by the slug of the directory they wrap
 * @property {string | null} components
 *   The `_components` module, if any
 * @property {import('./files.js').ContentEntry[]} entries
 *   The `orga-build:content` manifest
 * @property {Record<string, import('./files.js').ContentEntry[]>} [collections]
 *   Named lists of `entries`, for `getCollection(name)`
 */

/**
 * Where a site's routes and content come from. `pluginFactory` turns what
 * `resolve()` returns into its virtual modules.
 *
 * @typedef {Object} SiteProvider
 * @property {'filesystem' | 'custom'} mode
 * @property {string[]} watchDirs
 *   Directories whose changes can add, remove or change routes
 * @property {() => Promise<ResolvedSite>} resolve
 *   Discover routes and content; cached until `invalidate()`
 * @property {() => void} invalidate
 *   Drop what `resolve()` cached
 * @property {((filePath: string, href: string) => string | null) | null} resolveLinkSync
 *   Slug of the page an `.org` link in `filePath` points at, or null if no
 *   page is built from it. Null here keeps orga-build's path-based resolver.
 */

/**
 * The default provider: file-based routing over `dir`, as `files.js` does it.
 *
 * @param {Object} options
 * @param {string} options.dir - Content root
 * @param {string} [options.outDir] - Output directory, left out of discovery
 * @param {string[]} [options.exclude] - Glob patterns left out of discovery
 * @param {boolean} [options.drafts] - Include pages marked `#+draft:`
 * @returns {SiteProvider}
 */
export function createFileSystemProvider({ dir, outDir, exclude, drafts }) {
	const files = setup(dir, { outDir, exclude, drafts })
	// `files.js` caches results, not pending calls: share one pending call so
	// concurrent module loads scan the folder once, and await its parts in turn.
	const shared = sharePending(async () => ({
		pages: await files.pages(),
		endpoints: await files.endpoints(),
		layouts: await files.layouts(),
		components: await files.components(),
		entries: await files.contentEntries()
	}))
	return {
		mode: 'filesystem',
		watchDirs: [path.resolve(dir)],
		resolve: shared.get,
		invalidate() {
			shared.clear()
			files.invalidate()
		},
		resolveLinkSync: null
	}
}

/**
 * One pending call to `fn`, shared by concurrent callers and kept until
 * `clear()`. A failed call is dropped, so the next one retries, e.g. once a
 * route conflict is fixed.
 * @template T
 * @param {() => Promise<T>} fn
 */
function sharePending(fn) {
	/** @type {Promise<T> | undefined} */
	let pending
	return {
		get() {
			if (pending) return pending
			const current = fn().catch((error) => {
				if (pending === current) pending = undefined
				throw error
			})
			pending = current
			return current
		},
		clear() {
			pending = undefined
		}
	}
}

// --- custom sites: `defineSite` in `orga.site.ts` ---

/**
 * An `.org` file in the content folder, as `ctx.scan()` reads it: its
 * keywords, not its body.
 *
 * @typedef {Object} OrgDoc
 * @property {string} filePath - Absolute path, symlinks resolved
 * @property {string} relativePath - Path under the content folder, `/`-separated
 * @property {string} id - The file's name as a URL segment: `portal` for
 *   `writing/portal/index.org`, `index` for the top `index.org`
 * @property {string} slug - Same as `id`, to build routes from
 * @property {string} pathSlug - The route file-based routing would give it:
 *   `/writing/portal`
 * @property {Record<string, unknown>} data - Its `#+keyword:` values, keys
 *   lowercased
 * @property {Record<string, unknown>} meta - Same as `data`
 * @property {boolean} draft - Marked `#+draft: t` (or `true`, `yes`)
 * @property {string} source - The whole file, e.g. to count words
 * @property {Record<string, unknown>} extra - What `extend` returned
 */

/**
 * @typedef {Object} ScanOptions
 * @property {string[]} [exclude] - Glob patterns to leave out
 * @property {(doc: OrgDoc) => Record<string, unknown>} [extend] - Fields
 *   derived from a file, stored as its `extra`
 * @property {(doc: OrgDoc) => boolean} [filter] - Keep only matching files,
 *   after `extend`
 */

/**
 * What `resolve(ctx)` gets to find content with.
 *
 * @typedef {Object} SiteContext
 * @property {string} contentDir - The content folder, symlinks resolved
 * @property {string} siteDir - The site folder, symlinks resolved
 * @property {boolean} drafts - Whether drafts are included (in dev)
 * @property {(patterns: string | string[], options?: ScanOptions) => Promise<OrgDoc[]>} scan
 *   The `.org` files matching glob `patterns` under `contentDir`, sorted by
 *   path. Leaves out `_` and `.` paths, and drafts unless `drafts`.
 * @property {(relativePath: string, options?: ScanOptions) => Promise<OrgDoc | null>} scanOne
 *   One `.org` file under `contentDir`, `_` files too; null when it is
 *   missing or a draft left out
 */

/**
 * A page of a custom site: an `.org` file rendered by a view, or a view alone.
 *
 * @typedef {Object} SitePageDefinition
 * @property {string} route - URL path, e.g. `/writing/portal`
 * @property {OrgDoc | null} [org] - The file passed to the view as `children`.
 *   Null is no file, so what `ctx.scanOne()` returns goes here as it is.
 * @property {string} [view] - A name in `views`, `'plain'` for orga-build's
 *   readable fallback, or a module path relative to the site folder. An
 *   `.org` file's `#+layout: <name>` takes precedence; without either,
 *   `views.default` or the fallback renders it.
 * @property {Record<string, unknown>} [data] - Metadata over the file's
 *   keywords: passed to the view, exported for `%orga.*%` placeholders and
 *   listed by `getPages()`
 */

/**
 * @typedef {Object} SiteEndpointDefinition
 * @property {string} route - Output path, e.g. `/rss.xml`
 * @property {string} module - Module exporting `GET`, relative to the site folder
 */

/**
 * @typedef {Object} SiteRoutes
 * @property {SitePageDefinition[]} [pages]
 * @property {SiteEndpointDefinition[]} [endpoints]
 * @property {Record<string, OrgDoc[]>} [collections] - Named lists of pages'
 *   files, for `getCollection(name)`; each must be a page's `org`
 */

/**
 * The page at a route with no placeholder: a view alone, or one `.org` file
 * in a view.
 *
 * @template {string} [V=string]
 * @typedef {Object} SiteRoutePage
 * @property {V | 'plain'} [view] - A name in `views`, or `'plain'` for
 *   orga-build's readable fallback; the file's `#+layout: <name>` takes
 *   precedence. Without either, `views.default` or the fallback renders it.
 * @property {string} [org] - The file's path in the content folder. A file
 *   that is not there is an error; a draft left out takes the page with it.
 * @property {Record<string, unknown>} [data] - Metadata over the file's
 *   keywords, as a `SitePageDefinition`'s
 */

/**
 * The pages at a route with a placeholder: one for each `.org` file `org`
 * matches, the placeholder filled from the file.
 *
 * @template {string} [V=string]
 * @typedef {Object} SiteRoutePages
 * @property {V | 'plain'} [view] - As a `SiteRoutePage`'s, for each page
 * @property {string | string[]} org - Glob patterns under the content
 *   folder, as `ctx.scan()` takes them
 * @property {string} [collection] - Names the list of these files for
 *   `getCollection(name)`. Routes naming one collection add to it in turn.
 * @property {string[]} [exclude] - Glob patterns to leave out
 * @property {(doc: OrgDoc) => Record<string, unknown>} [extend] - Fields
 *   derived from a file, stored as its `extra`
 * @property {(doc: OrgDoc, ctx: SiteContext) => boolean} [filter] - Keep
 *   only matching files, after `extend`. Drafts are left out before it,
 *   unless `ctx.drafts`.
 * @property {Record<string, unknown>} [data] - Metadata over each file's
 *   keywords
 */

/** The placeholders of a route: what fills each from a file. */
const placeholders = {
	/** `#+slug:`, or else the file's name: `portal` for `writing/portal/index.org`. */
	slug: (/** @type {OrgDoc} */ doc) => String(doc.data.slug ?? doc.slug),
	/** The file's path, with no extension and no `index`: `writing/portal`. */
	path: (/** @type {OrgDoc} */ doc) => doc.pathSlug.replace(/^\/+/, '')
}

/**
 * The placeholder names in a route: `'slug'` for `/writing/{slug}`.
 * @template {string} R
 * @typedef {R extends `${string}{${infer Name}}${infer Rest}` ? Name | RoutePlaceholders<Rest> : never} RoutePlaceholders
 */

/**
 * What a route in `pages` takes, by its key: a `SiteRoutePage` with no
 * placeholder, a `SiteRoutePages` with `{slug}` or `{path}`. Any other key
 * is a type that nothing fits, named for the reason.
 * @template {string} V
 * @template {string} R
 * @typedef {R extends `/${string}`
 *   ? [RoutePlaceholders<R>] extends [never]
 *     ? SiteRoutePage<V>
 *     : [RoutePlaceholders<R>] extends [keyof typeof placeholders]
 *       ? SiteRoutePages<V>
 *       : 'a placeholder is {slug} or {path}'
 *   : 'a route starts with /'} SiteRouteEntry
 */

/**
 * What a site definition carries besides its pages.
 *
 * @typedef {Object} SiteOptions
 * @property {(ctx: SiteContext) => SiteRoutes | Promise<SiteRoutes>} [resolve]
 *   Routes, endpoints and collections worked out in code, for what `pages`
 *   cannot say, e.g. a page no file stands behind for each tag. Added after
 *   those of `pages` and `endpoints`.
 * @property {string} [components] - Module whose exports `.org` files use as
 *   JSX components, relative to the site folder
 * @property {string} [html] - HTML shell, instead of the site folder's `index.html`
 * @property {string} [publicDir] - Static files, instead of the site folder's `public/`
 * @property {string[]} [styles] - Global stylesheets
 * @property {string[]} [assetKeywords] - Org keywords holding local file paths
 * @property {string} [site] - Absolute URL the site is served from
 * @property {string | string[]} [containerClass] - CSS class(es) wrapping `.org` content
 * @property {import('unified').PluggableList} [rehypePlugins]
 * @property {import('vite').PluginOption[]} [vitePlugins]
 */

/**
 * A site kept apart from its content: `orga.site.ts` default-exports one,
 * mapping a folder of `.org` files to routes and views.
 *
 * @typedef {Object} SiteMaps
 * @property {Record<string, string>} [views] - View modules by name, relative
 *   to the site folder. Each renders a whole page; none is wrapped in a
 *   layout. `default` renders `.org` pages that name no view.
 * @property {Record<string, SiteRoutePage | SiteRoutePages>} [pages] - The
 *   site's pages by route. `/about` is one page; `/writing/{slug}` is a page
 *   for each file its `org` matches, `{slug}` filled with the file's
 *   `#+slug:` or name, `{path}` with its path in the content folder.
 * @property {Record<string, string>} [endpoints] - Modules exporting `GET`,
 *   relative to the site folder, by the path each is written to: `/rss.xml`
 */

/**
 * @typedef {SiteMaps & SiteOptions} SiteDefinition
 */

/**
 * Types a site definition, for `export default defineSite({ ... })` in
 * `orga.site.ts`: a page's `view` is a name in `views`, and what a route in
 * `pages` takes follows from its key (see `SiteRouteEntry`).
 *
 * @template {Record<string, string>} const V
 * @template {string} R
 * @param {SiteOptions & {
 *   views?: V,
 *   pages?: { [K in R]: SiteRouteEntry<NoInfer<keyof V & string>, K> },
 *   endpoints?: Record<`/${string}`, string>
 * }} definition
 * @returns {SiteDefinition}
 */
export function defineSite(definition) {
	return /** @type {SiteDefinition} */ (definition)
}

const siteFiles = [
	'orga.site.ts',
	'orga.site.mts',
	'orga.site.js',
	'orga.site.mjs'
]

/**
 * Load `orga.site.{ts,mts,js,mjs}` from `siteDir` through Vite's module
 * runner, so TypeScript, relative imports and the site's own `node_modules`
 * work, with or without a `package.json`.
 *
 * @param {string} siteDir
 * @param {'serve' | 'build'} [command]
 * @returns {Promise<{ siteDef: SiteDefinition, file: string, dependencies: string[] }>}
 *   The definition, its file, and the files it imports: a dev server
 *   restarts when one changes, as the definition is not reloaded.
 */
export async function loadSiteDefinition(siteDir, command = 'build') {
	let file
	for (const name of siteFiles) {
		const candidate = path.join(siteDir, name)
		if (await exists(candidate)) {
			file = candidate
			break
		}
	}
	if (!file) {
		throw new Error(
			`orga-build: no site definition in ${siteDir}, expected one of ${siteFiles.join(', ')}`
		)
	}
	const { module, dependencies } = await runnerImport(file, {
		root: siteDir,
		mode: command === 'serve' ? 'development' : 'production',
		logLevel: 'silent',
		plugins: [selfPlugin]
	})
	const siteDef = /** @type {{ default?: SiteDefinition }} */ (module).default
	if (!siteDef?.pages && typeof siteDef?.resolve !== 'function') {
		throw new Error(
			`orga-build: ${file} must default-export defineSite({ pages: { ... } })`
		)
	}
	return { siteDef, file, dependencies }
}

const orgaBuildEntry = fileURLToPath(new URL('../index.js', import.meta.url))

/**
 * Resolves `orga-build` in a site definition to the orga-build loading it,
 * so `import { defineSite } from 'orga-build'` works in a site with no
 * `node_modules`, as a cloned site skipping installation is.
 * @type {import('vite').Plugin}
 */
const selfPlugin = {
	name: 'orga-build:self',
	enforce: 'pre',
	resolveId(id) {
		if (id === 'orga-build') return orgaBuildEntry
	}
}

/** orga-build's readable view, for pages no site view renders. */
export const fallbackView = fileURLToPath(
	new URL('./fallback.jsx', import.meta.url)
)

/** The view name that selects `fallbackView`. */
const plainView = 'plain'

/**
 * A provider for a site defined apart from its content: `siteDef.resolve()`
 * maps the `.org` files in `contentDir` to routes rendered by views in
 * `siteDir`.
 *
 * @param {Object} options
 * @param {SiteDefinition} options.siteDef
 * @param {string} options.siteDir
 * @param {string} options.contentDir
 * @param {boolean} [options.drafts] - Include `#+draft:` files (in dev)
 * @returns {SiteProvider}
 */
export function createCustomSiteProvider({
	siteDef,
	siteDir,
	contentDir,
	drafts = false
}) {
	// Vite hands plugins real paths, so link lookups by file must use them too.
	siteDir = realpath(siteDir)
	contentDir = realpath(contentDir)
	const views = siteDef.views ?? {}
	/** Route by `.org` file, from the last successful `resolve()`. */
	let linkMap = new Map()

	/**
	 * @param {string} relativePath
	 * @param {ScanOptions} options
	 * @returns {Promise<OrgDoc>}
	 */
	async function read(relativePath, { extend }) {
		relativePath = relativePath.split(path.sep).join('/')
		const filePath = path.join(contentDir, relativePath)
		const source = await fs.readFile(filePath, 'utf-8')
		const data = getSettings(source)
		const pathSlug = getSlugFromContentFilePath(relativePath)
		const id = getContentId(pathSlug)
		/** @type {OrgDoc} */
		const doc = {
			filePath,
			relativePath,
			id,
			slug: id,
			pathSlug,
			data,
			meta: data,
			draft: isDraft(data),
			source,
			extra: {}
		}
		doc.extra = extend?.(doc) ?? {}
		return doc
	}

	/** @type {SiteContext} */
	const ctx = {
		contentDir,
		siteDir,
		drafts,
		async scan(patterns, options = {}) {
			const files = await globby(
				[
					...(Array.isArray(patterns) ? patterns : [patterns]),
					'!**/_*/**',
					'!**/_*',
					'!**/.*/**',
					'!**/.*',
					'!**/node_modules/**',
					...(options.exclude ?? []).map((p) => `!${p}`)
				],
				{ cwd: contentDir }
			)
			const docs = await Promise.all(
				files
					.filter((file) => file.endsWith('.org'))
					.sort()
					.map((file) => read(file, options))
			)
			return docs.filter(
				(doc) => (drafts || !doc.draft) && (options.filter?.(doc) ?? true)
			)
		},
		async scanOne(relativePath, options = {}) {
			if (!(await exists(path.join(contentDir, relativePath)))) return null
			const doc = await read(relativePath, options)
			const keep = (drafts || !doc.draft) && (options.filter?.(doc) ?? true)
			return keep ? doc : null
		}
	}

	/**
	 * The view module for a page: the `.org` file's `#+layout:`, then the
	 * page's `view`, then `views.default`, then the fallback.
	 * @param {SitePageDefinition} page
	 */
	function viewOf(page) {
		const layout = page.org?.data.layout
		if (typeof layout === 'string' && layout) {
			if (layout === plainView) return fallbackView
			if (Object.hasOwn(views, layout))
				return path.resolve(siteDir, views[layout])
			const known = [plainView, ...Object.keys(views)].join(', ')
			throw new Error(
				`orga-build: unknown view "#+layout: ${layout}" in ${page.org?.filePath}. Known views: ${known}`
			)
		}
		const view =
			page.view ?? (page.org && views.default ? 'default' : undefined)
		if (view === undefined || view === plainView) return fallbackView
		return path.resolve(
			siteDir,
			Object.hasOwn(views, view) ? views[view] : view
		)
	}

	/**
	 * The pages, endpoints and collections of the `pages` and `endpoints`
	 * maps, as `resolve()` would return them.
	 * @returns {Promise<Required<SiteRoutes>>}
	 */
	async function expandMaps() {
		/** @type {SitePageDefinition[]} */
		const pages = []
		/** @type {Record<string, OrgDoc[]>} */
		const collections = {}
		for (const [route, entry] of Object.entries(siteDef.pages ?? {})) {
			const names = [...route.matchAll(/\{([^}]*)\}/g)].map(([, name]) => name)
			const unknown = names.find((name) => !Object.hasOwn(placeholders, name))
			if (unknown !== undefined) {
				throw new Error(
					`orga-build: unknown placeholder "{${unknown}}" in route "${route}". A placeholder is {slug} or {path}.`
				)
			}
			// What every page of the route gets.
			const shared = {
				...(entry.view !== undefined && { view: entry.view }),
				...(entry.data && { data: entry.data })
			}
			if (names.length === 0) {
				const { org, ...rest } = /** @type {SiteRoutePage} */ (entry)
				const extra = Array.isArray(org)
					? 'org: [...]'
					: Object.keys(rest).find((k) => k !== 'view' && k !== 'data')
				if (extra) {
					throw new Error(
						`orga-build: route "${route}" is one page, of at most one file: \`${extra}\` needs a route with {slug} or {path}`
					)
				}
				if (org === undefined) {
					pages.push({ route, ...shared })
					continue
				}
				if (!(await exists(path.join(contentDir, org)))) {
					throw new Error(
						`orga-build: route "${route}" names ${org}, which is not in ${contentDir}`
					)
				}
				// Null for a draft left out: its page goes with it.
				const doc = await ctx.scanOne(org)
				if (doc) pages.push({ route, org: doc, ...shared })
				continue
			}
			const { org, exclude, extend, filter, collection } =
				/** @type {SiteRoutePages} */ (entry)
			if (org === undefined) {
				throw new Error(
					`orga-build: route "${route}" has a placeholder, so it needs \`org\`: the files its pages are made from`
				)
			}
			const docs = await ctx.scan(org, {
				...(exclude && { exclude }),
				...(extend && { extend }),
				...(filter && { filter: (doc) => filter(doc, ctx) })
			})
			for (const doc of docs) {
				pages.push({
					route: route.replace(/\{([^}]*)\}/g, (_, name) =>
						placeholders[/** @type {keyof typeof placeholders} */ (name)](doc)
					),
					org: doc,
					...shared
				})
			}
			if (collection) {
				collections[collection] = [...(collections[collection] ?? []), ...docs]
			}
		}
		const endpoints = Object.entries(siteDef.endpoints ?? {}).map(
			([route, module]) => ({ route, module })
		)
		return { pages, endpoints, collections }
	}

	/** @returns {Promise<ResolvedSite>} */
	async function discover() {
		// The maps first, then what `resolve()` adds.
		const mapped = await expandMaps()
		const resolved = (await siteDef.resolve?.(ctx)) ?? {}
		const routes = {
			pages: [...mapped.pages, ...(resolved.pages ?? [])],
			endpoints: [...mapped.endpoints, ...(resolved.endpoints ?? [])],
			collections: mapped.collections
		}
		for (const [name, docs] of Object.entries(resolved.collections ?? {})) {
			routes.collections[name] = [...(routes.collections[name] ?? []), ...docs]
		}
		/** @type {ResolvedSite['pages']} */
		const pages = {}
		/** @type {ResolvedSite['endpoints']} */
		const endpoints = {}
		/** @type {import('./files.js').ContentEntry[]} */
		const entries = []
		/** @type {Map<string, string>} */
		const routeOwners = new Map()
		/** @type {Map<string, string>} */
		const routeByFile = new Map()
		/** @type {Map<string, import('./files.js').ContentEntry>} */
		const entryByFile = new Map()
		/** @type {Map<OrgDoc, import('./files.js').ContentEntry>} */
		const entryByDoc = new Map()

		/**
		 * @param {string} route
		 * @param {string} owner
		 */
		function claim(route, owner) {
			const slug = normalizeRoute(route)
			const existing = routeOwners.get(slug)
			if (existing) {
				throw new Error(
					`Route conflict detected for "${slug}"\n- ${existing}\n- ${owner}`
				)
			}
			routeOwners.set(slug, owner)
			return slug
		}

		for (const page of routes.pages ?? []) {
			if (!page.org && !page.view) {
				throw new Error(
					`orga-build: page "${page.route}" needs an \`org\` file or a \`view\``
				)
			}
			const view = viewOf(page)
			const dataPath = page.org?.filePath ?? view
			const slug = claim(page.route, `page: ${dataPath}`)
			const data = { ...page.org?.data, ...page.data }
			pages[slug] = { dataPath, data, view, overrides: page.data ?? {} }
			/** @type {import('./files.js').ContentEntry} */
			const entry = {
				id: getContentId(slug),
				slug,
				path: getContentPath(slug),
				filePath: dataPath,
				ext: page.org ? 'org' : view.endsWith('.jsx') ? 'jsx' : 'tsx',
				data,
				extra: page.org?.extra ?? {}
			}
			entries.push(entry)
			// A file at several routes is linked at the first declared. A
			// collection lists a file as the page made from the same scan of it.
			if (page.org && !entryByDoc.has(page.org)) {
				entryByDoc.set(page.org, entry)
			}
			if (page.org && !routeByFile.has(page.org.filePath)) {
				routeByFile.set(page.org.filePath, slug)
				entryByFile.set(page.org.filePath, entry)
			}
		}

		for (const endpoint of routes.endpoints ?? []) {
			const dataPath = path.resolve(siteDir, endpoint.module)
			const route = claim(endpoint.route, `endpoint: ${dataPath}`)
			endpoints[route] = { route, dataPath }
		}

		/** @type {NonNullable<ResolvedSite['collections']>} */
		const collections = {}
		for (const [name, docs] of Object.entries(routes.collections ?? {})) {
			collections[name] = docs.map((doc) => {
				const entry = entryByDoc.get(doc) ?? entryByFile.get(doc.filePath)
				if (!entry) {
					throw new Error(
						`orga-build: collection "${name}" lists ${doc.filePath}, which no page renders. Add a page with it as \`org\`, or leave it out.`
					)
				}
				return entry
			})
		}

		linkMap = routeByFile
		return {
			pages,
			endpoints,
			layouts: {},
			components: siteDef.components
				? path.resolve(siteDir, siteDef.components)
				: null,
			entries,
			collections
		}
	}

	const shared = sharePending(discover)
	return {
		mode: 'custom',
		watchDirs: [contentDir, siteDir],
		resolve: shared.get,
		invalidate: shared.clear,
		resolveLinkSync(filePath, href) {
			const target = decodeURI(href)
			const file = target.startsWith('/')
				? path.join(contentDir, target)
				: path.resolve(path.dirname(filePath), target)
			return linkMap.get(file) ?? null
		}
	}
}

/**
 * `/a/b` for `a/b/`, `/` for an empty route.
 * @param {string} route
 */
function normalizeRoute(route) {
	return `/${route.replace(/^\/+|\/+$/g, '')}`
}

// --- `--site`: where a site's folder comes from ---

const execFileAsync = promisify(execFile)

/**
 * Where orga-build keeps cloned sites and the Vite caches of `--site` runs:
 * `$XDG_CACHE_HOME/orga-build`, or `~/.cache/orga-build`.
 */
export function getCacheRoot() {
	return path.join(
		process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
		'orga-build'
	)
}

/**
 * The folder a `--site` value names. A local path is used as it is. A git
 * repository (`github:owner/repo[#ref]`, or an `https://`, `ssh://`, `git@`
 * or `file://` URL with an optional `#ref`) is shallow-cloned once into
 * `<cache root>/sites/`, through `git`, so private repositories work with the
 * credentials `git` has. `refresh` fetches the ref again into an existing
 * clone. A clone whose `package.json` needs more than orga-build and React
 * gets its dependencies installed, once per commit.
 *
 * @param {string} siteSpec
 * @param {{ refresh?: boolean | undefined }} [options]
 * @returns {Promise<{ siteDir: string, remote: boolean }>}
 */
export async function resolveSiteSource(siteSpec, { refresh = false } = {}) {
	const remote = parseRemoteSite(siteSpec)
	if (!remote) {
		const siteDir = path.resolve(siteSpec)
		const stat = await fs.stat(siteDir).catch(() => null)
		if (!stat?.isDirectory()) {
			throw new Error(`orga-build: --site folder not found: ${siteDir}`)
		}
		return { siteDir, remote: false }
	}

	const key = hash(`${remote.url}#${remote.ref ?? ''}`)
	const siteDir = path.join(getCacheRoot(), 'sites', `${remote.name}-${key}`)
	if (!(await exists(path.join(siteDir, '.git')))) {
		await ensureDir(path.dirname(siteDir))
		const branch = remote.ref ? ['--branch', remote.ref] : []
		await git(['clone', '--depth', '1', ...branch, remote.url, siteDir])
	} else if (refresh) {
		await git([
			'-C',
			siteDir,
			'fetch',
			'--depth',
			'1',
			'origin',
			remote.ref ?? 'HEAD'
		])
		await git(['-C', siteDir, 'reset', '--hard', 'FETCH_HEAD'])
	}
	await installSiteDependencies(siteDir)
	return { siteDir, remote: true }
}

/**
 * @param {string} siteSpec
 * @returns {{ url: string, ref: string | undefined, name: string } | null}
 */
function parseRemoteSite(siteSpec) {
	const hashAt = siteSpec.lastIndexOf('#')
	const base = hashAt === -1 ? siteSpec : siteSpec.slice(0, hashAt)
	const ref =
		hashAt === -1 ? undefined : siteSpec.slice(hashAt + 1) || undefined
	let url
	if (base.startsWith('github:')) {
		url = `https://github.com/${base.slice('github:'.length).replace(/\/+$/, '')}.git`
	} else if (/^(https?:\/\/|ssh:\/\/|file:\/\/|git@)/.test(base)) {
		url = base
	} else {
		return null
	}
	const name =
		path.basename(url.replace(/\/+$/, ''), '.git').replace(/[^\w.-]+/g, '-') ||
		'site'
	return { url, ref, name }
}

/** Packages orga-build brings, which a site need not install. */
const providedPackages = new Set(['orga-build', 'react', 'react-dom'])

/**
 * Install a cloned site's dependencies with its package manager, unless it
 * declares none beyond `providedPackages` or they are installed for its
 * current commit already (recorded in `node_modules/.orga-site-sha`).
 * @param {string} siteDir
 */
async function installSiteDependencies(siteDir) {
	const manifest = path.join(siteDir, 'package.json')
	if (!(await exists(manifest))) return
	const pkg = JSON.parse(await fs.readFile(manifest, 'utf-8'))
	const needed = [
		...Object.keys(pkg.dependencies ?? {}),
		...Object.keys(pkg.devDependencies ?? {})
	].filter((name) => !providedPackages.has(name))
	if (needed.length === 0) return

	const { stdout } = await git(['-C', siteDir, 'rev-parse', 'HEAD'])
	const sha = stdout.trim()
	const stamp = path.join(siteDir, 'node_modules', '.orga-site-sha')
	const installed = await fs.readFile(stamp, 'utf-8').catch(() => '')
	if (installed.trim() === sha) return

	const has = (/** @type {string} */ file) => exists(path.join(siteDir, file))
	const manager =
		(await has('bun.lock')) || (await has('bun.lockb'))
			? 'bun'
			: (await has('pnpm-lock.yaml'))
				? 'pnpm'
				: 'npm'
	await new Promise((resolve, reject) => {
		// Progress goes to stderr, so a build's stdout stays its own.
		spawn(manager, ['install'], {
			cwd: siteDir,
			stdio: ['ignore', process.stderr, process.stderr]
		})
			.on('error', reject)
			.on('exit', (code) =>
				code === 0
					? resolve(undefined)
					: reject(
							new Error(
								`orga-build: \`${manager} install\` failed in ${siteDir} (exit code ${code})`
							)
						)
			)
	})
	await ensureDir(path.dirname(stamp))
	await fs.writeFile(stamp, sha)
}

/** @param {string[]} args */
function git(args) {
	return execFileAsync('git', args)
}

/**
 * A short, stable name for a key.
 * @param {string} value
 */
export function hash(value) {
	return crypto.createHash('sha1').update(value).digest('hex').slice(0, 12)
}
