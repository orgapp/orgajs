import path from 'node:path'
import { setup } from './files.js'

/**
 * @typedef {Object} ResolvedSite
 * @property {Record<string, import('./files.js').Page>} pages
 *   Page routes, keyed by slug
 * @property {Record<string, import('./files.js').EndpointRoute>} endpoints
 *   Endpoint routes, keyed by route
 * @property {Record<string, string>} layouts
 *   Layout files, keyed by the slug of the directory they wrap
 * @property {string | null} components
 *   The `_components` module, if any
 * @property {import('./files.js').ContentEntry[]} entries
 *   The `orga-build:content` manifest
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
	/** @type {Promise<ResolvedSite> | undefined} */
	let pending
	// `files.js` caches results, not pending calls: share one pending call so
	// concurrent module loads scan the folder once, and await its parts in turn.
	async function discover() {
		return {
			pages: await files.pages(),
			endpoints: await files.endpoints(),
			layouts: await files.layouts(),
			components: await files.components(),
			entries: await files.contentEntries()
		}
	}
	return {
		mode: 'filesystem',
		watchDirs: [path.resolve(dir)],
		resolve() {
			if (pending) return pending
			const current = discover().catch((error) => {
				// Retry on the next call, e.g. once a route conflict is fixed.
				if (pending === current) pending = undefined
				throw error
			})
			pending = current
			return current
		},
		invalidate() {
			pending = undefined
			files.invalidate()
		},
		resolveLinkSync: null
	}
}
