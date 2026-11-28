import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { searchForWorkspaceRoot } from 'vite'
import { devSsrPlugin } from './dev-ssr.js'
import { htmlShellPlugin } from './html.js'
import { islandPlugin } from './island.js'
import { setupOrga } from './orga.js'
import { prerenderPlugin } from './prerender.js'
import { realpath } from './util.js'
import { pluginFactory } from './vite.js'

const ssrEntry = fileURLToPath(new URL('./ssr.jsx', import.meta.url))
const orgaBuildRoot = fileURLToPath(new URL('..', import.meta.url))
/**
 * Prefix of emitted asset paths in server-rendered markup, replaced per page
 * while prerendering (see `prerender.js`).
 */
export const assetUrlMarker = '/@orga-build/asset/'

const require = createRequire(import.meta.url)
/**
 * Alias map for React to ensure a single copy is bundled
 */
export const alias = {
	react: path.dirname(require.resolve('react/package.json')),
	'react-dom': path.dirname(require.resolve('react-dom/package.json'))
}

/**
 * @typedef {Object} OrgaBuildPluginOptions
 * @property {string} root - Root directory for content files
 * @property {string | undefined} [outDir] - Output directory (default: Vite's `build.outDir`)
 * @property {string|string[]} [containerClass] - CSS class(es) to wrap rendered content
 * @property {string[]} [styles] - Global stylesheet URLs to link from the HTML shell
 * @property {import('unified').PluggableList} [rehypePlugins] - Extra rehype plugins appended to orga-build defaults
 * @property {string[]} [exclude] - Glob patterns for files to exclude from content scanning
 * @property {string[]} [assetKeywords] - Org keywords holding local file paths, imported as assets, e.g. `['image']`
 * @property {string | undefined} [site] - Absolute URL the site is served from, e.g. `https://example.com`
 * @property {import('./site.js').SiteProvider | undefined} [provider] - Where routes and content come from; file-based routing over `root` when not given
 * @property {string | undefined} [htmlPath] - HTML shell to use instead of `<vite root>/index.html`
 * @property {string | undefined} [cacheDir] - Where Vite's cache (`<cacheDir>/vite`) and the server bundle (`<cacheDir>/ssr`) go, instead of under the Vite root
 * @property {string | undefined} [publicDir] - Vite's `publicDir`, instead of `<vite root>/public`
 */

/**
 * Creates the orga-build plugin preset: everything needed for `vite` (dev SSR)
 * and `vite build` (static site) to work, used by the CLI and usable directly
 * in a `vite.config.js`.
 *
 * @param {OrgaBuildPluginOptions} options
 * @returns {import('vite').PluginOption[]}
 */
export function orgaBuildPlugin({
	root,
	outDir,
	containerClass = [],
	styles = [],
	rehypePlugins = [],
	exclude = [],
	assetKeywords = [],
	site,
	provider,
	htmlPath,
	cacheDir,
	publicDir
}) {
	// Virtual modules import content files by path, so it must be absolute.
	root = path.resolve(root)
	site = normalizeSite(site)
	const islands = islandPlugin()
	return [
		configPlugin({ root, outDir, cacheDir, publicDir }),
		reactFallbackPlugin(),
		htmlShellPlugin(styles, htmlPath),
		devSsrPlugin(site, htmlPath),
		prerenderPlugin(islands, site),
		islands,
		setupOrga({
			containerClass,
			root,
			rehypePlugins,
			assetKeywords,
			resolveLink: provider?.resolveLinkSync?.bind(provider),
			// A custom site names views with `#+layout:`, not modules to import.
			stripLayoutKeyword: provider?.mode === 'custom'
		}),
		react(),
		pluginFactory({ dir: root, exclude, assetKeywords, site, provider })
	]
}

/**
 * Without a trailing slash, so `site + page.slug` is a page's URL.
 * @param {string | undefined} site
 */
function normalizeSite(site) {
	if (site === undefined) return
	// `localhost:3000` parses too, as a URL with the scheme `localhost:`.
	const url = URL.canParse(site) ? new URL(site) : undefined
	if (url?.protocol !== 'http:' && url?.protocol !== 'https:') {
		throw new Error(
			`orga-build: "site" must be an absolute http(s) URL, e.g. "https://example.com", got "${site}"`
		)
	}
	return url.href.replace(/\/+$/, '')
}

/**
 * Creates the full Vite config options for orga-build.
 *
 * @param {OrgaBuildPluginOptions & { vitePlugins?: import('vite').PluginOption[] }} options
 * @returns {{ plugins: import('vite').PluginOption[] }}
 */
export function createOrgaBuildConfig({ vitePlugins = [], ...options }) {
	return {
		plugins: [...vitePlugins, ...orgaBuildPlugin(options)]
	}
}

/**
 * Whether React resolves from `dir`, i.e. the site installs its own.
 * @param {string} dir
 */
function hasLocalReact(dir) {
	try {
		createRequire(path.join(dir, 'package.json')).resolve('react')
		return true
	} catch {
		return false
	}
}

const reactSpecifier = /^react(-dom)?(\/|$)/
const reactFallbackPrefix = '\0orga-build:react/'

/**
 * Serves React from orga-build's own install to the dev server when the site
 * has none, e.g. `.org` files with no `node_modules`. (A build aliases React
 * to orga-build's for every site.)
 *
 * In the browser, React resolves as if orga-build imported it, so Vite
 * pre-bundles it as usual. On the server, each React import becomes an ESM
 * shim that `require`s the package from orga-build. Vite cannot externalize
 * React there (it resolves externals from the importer, where there is no
 * React) and an absolute path to it is run inline, where its CommonJS has no
 * `require`. So `configPlugin` stops externalizing React and this plugin
 * takes over its imports.
 *
 * @returns {import('vite').Plugin}
 */
function reactFallbackPlugin() {
	let enabled = false
	return {
		name: 'orga-build:react-fallback',
		enforce: 'pre',
		configResolved(config) {
			enabled = config.command === 'serve' && !hasLocalReact(config.root)
		},
		resolveId(id) {
			if (!enabled || !reactSpecifier.test(id)) return
			if (this.environment.name === 'ssr') return reactFallbackPrefix + id
			return this.resolve(id, ssrEntry, { skipSelf: true })
		},
		load(id) {
			if (!id.startsWith(reactFallbackPrefix)) return
			const specifier = id.slice(reactFallbackPrefix.length)
			const names = Object.keys(require(specifier)).filter(
				(name) => name !== 'default' && /^[A-Za-z_$][\w$]*$/.test(name)
			)
			return [
				`import { createRequire } from 'node:module'`,
				`const mod = createRequire(${JSON.stringify(import.meta.url)})(${JSON.stringify(specifier)})`,
				'export default mod',
				...names.map(
					(name) => `export const ${name} = mod[${JSON.stringify(name)}]`
				)
			].join('\n')
		}
	}
}

/**
 * @param {Object} options
 * @param {string} options.root - Content root
 * @param {string | undefined} options.outDir
 * @param {string | undefined} [options.cacheDir]
 * @param {string | undefined} [options.publicDir]
 * @returns {import('vite').Plugin}
 */
function configPlugin({ root, outDir, cacheDir, publicDir }) {
	return {
		name: 'orga-build:config',
		config(config, { command }) {
			const viteRoot = path.resolve(config.root ?? '')
			const clientOutDir = outDir ?? config.build?.outDir ?? 'dist'
			const isBuild = command === 'build'
			const localReact = hasLocalReact(viteRoot)
			const contentDir = path.relative(viteRoot, root).split(path.sep).join('/')
			// `@vitejs/plugin-react` asks Vite to pre-bundle React, which Vite
			// resolves from its root. With no React there, each entry only logs
			// "Failed to resolve dependency"; `reactFallbackPlugin` finds React
			// as it is imported.
			if (!localReact && config.optimizeDeps?.include) {
				config.optimizeDeps.include = config.optimizeDeps.include.filter(
					(id) => !reactSpecifier.test(id)
				)
			}
			return {
				...(cacheDir ? { cacheDir: path.resolve(cacheDir, 'vite') } : {}),
				...(publicDir ? { publicDir } : {}),
				// HTML is served by orga-build:dev-ssr, not Vite's SPA fallback.
				appType: 'custom',
				// Asset URLs in server-rendered markup are resolved per page while
				// prerendering, so a relative `base` works for nested pages. Left
				// alone when the user renders URLs themselves.
				experimental: config.experimental?.renderBuiltUrl
					? {}
					: {
							renderBuiltUrl(filename, { hostType, ssr }) {
								if (ssr && hostType === 'js') return assetUrlMarker + filename
							}
						},
				// Make `vite build` build every environment through buildApp.
				builder: {},
				// `resolve.alias` is global, not per-environment, so it is only set
				// for build. In dev it would also reach the SSR module runner: the
				// aliases turn bare specifiers (e.g. 'react') into absolute paths,
				// which bypasses Vite's externalization and evaluates CJS packages
				// inline, without 'module'/'require' globals.
				// In dev, `dedupe` resolves React from the Vite root, so `.org` files
				// outside it find the site's React; without one, see
				// `reactFallbackPlugin`.
				resolve: isBuild
					? { alias }
					: localReact
						? { dedupe: ['react', 'react-dom'] }
						: {},
				build: {
					outDir: clientOutDir,
					// Also tells Vite to stop watching outDir in dev.
					emptyOutDir: true,
					cssCodeSplit: false
				},
				server: {
					forwardConsole: true,
					// Serve files next to content outside the Vite root, e.g. images
					// as `/@fs/` URLs. Setting `allow` replaces Vite's default, so
					// keep that (the workspace root) too.
					fs: {
						allow: [
							searchForWorkspaceRoot(viteRoot),
							viteRoot,
							realpath(root),
							orgaBuildRoot
						]
					}
				},
				environments: {
					client: {
						input: 'index.html',
						// Islands are extra client chunks; prerendering reads their
						// hashed names from the manifest.
						build: { manifest: true },
						optimizeDeps: {
							// Scan pages, layouts and components up front so their deps
							// are pre-bundled at startup instead of triggering a reload
							// when first visited.
							entries: [
								'**/*.html',
								path.posix.join(contentDir, '**/*.{jsx,tsx}')
							],
							// The island runtime lives in orga-build itself (in
							// node_modules once installed), which the scanner never
							// crawls. Pre-bundle its CJS deps explicitly or the browser
							// gets raw CommonJS.
							include: localReact ? ['react', 'react-dom/client'] : []
						}
					},
					ssr: {
						input: ssrEntry,
						// The built SSR bundle is self-contained so it can be imported
						// from its outDir, which sits outside the site's outDir because
						// it must survive the client build.
						resolve: isBuild
							? { noExternal: true }
							: localReact
								? {}
								: { noExternal: ['react', 'react-dom'] },
						build: {
							outDir: cacheDir
								? path.resolve(cacheDir, 'ssr')
								: path.join(viteRoot, 'node_modules/.orga-build/ssr'),
							// Pages live only in this graph now, so their images and CSS
							// must be emitted here; prerendering copies them to the site.
							emitAssets: true,
							minify: false,
							rolldownOptions: {
								output: {
									entryFileNames: '[name].mjs',
									chunkFileNames: '[name]-[hash].mjs'
								}
							}
						}
					}
				}
			}
		}
	}
}
