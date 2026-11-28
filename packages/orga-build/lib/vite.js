import path from 'node:path'
import { clientRuntime } from './island.js'
import { createFileSystemProvider } from './site.js'
import { isLocalPath } from './util.js'

const magicModulePrefix = '/@orga-build/'
const pagesModuleId = `${magicModulePrefix}pages`
const endpointsModuleId = `${magicModulePrefix}endpoints`
/** URL the dev server serves the island runtime from. */
export const islandRuntimeId = `${magicModulePrefix}islands.js`
const contentModuleId = 'orga-build:content'
const contentModuleIdResolved = `\0${contentModuleId}`
const endpointModulePrefix = `${endpointsModuleId}/__route__/`

/**
 * Whether `file` is `dir` or inside it.
 * @param {string} dir
 * @param {string} file
 */
function isInside(dir, file) {
	const rel = path.relative(dir, file)
	return !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * @param {Object} options
 * @param {string} options.dir
 * @param {string[]} [options.exclude]
 * @param {string[]} [options.assetKeywords] - Org keywords holding local file paths
 * @param {string | undefined} [options.site] - Absolute site URL, exported as `site`
 * @param {import('./site.js').SiteProvider} [options.provider] - Where routes and
 *   content come from; file-based routing over `dir` when not given
 * @returns {import('vite').Plugin}
 */
export function pluginFactory({
	dir,
	exclude = [],
	assetKeywords = [],
	site,
	provider: customProvider
}) {
	/** @type {import('./site.js').SiteProvider} */
	let provider
	/** @type {import('vite').ViteDevServer | undefined} */
	let server

	/**
	 * Whether a changed file lives in a directory the provider watches, skipping
	 * dot paths the same way route discovery does.
	 * @param {string} file
	 */
	function isContentFile(file) {
		return provider.watchDirs.some((watchDir) => {
			const rel = path.relative(watchDir, file)
			if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
			return !rel.split(path.sep).some((segment) => segment.startsWith('.'))
		})
	}

	return {
		name: 'vite-plugin-orga-pages',
		enforce: 'pre',
		config: (_config, _env) => ({
			future: {
				removePluginHookSsrArgument: 'warn',
				removePluginHookHandleHotUpdate: 'warn',
				removeSsrLoadModule: 'warn'
			}
		}),

		configResolved(config) {
			if (customProvider) {
				provider = customProvider
				return
			}
			// Exclude the outDir Vite actually writes the site to (it may sit inside
			// the content root), so generated files are never discovered as routes.
			// Read it from the client environment: during a build, `config.build`
			// is the current environment's (e.g. the SSR outDir).
			const outDir = config.environments.client.build.outDir
			provider = createFileSystemProvider({
				dir,
				outDir: path.resolve(config.root, outDir),
				exclude,
				// Preview drafts in dev; leave them out of the build.
				drafts: config.command === 'serve'
			})
		},

		// Resolve eagerly, so route conflicts surface at startup and a provider's
		// link resolver is ready before `.org` modules transform.
		async buildStart() {
			await provider.resolve()
		},

		async configureServer(_server) {
			server = _server
			// Vite watches its root and the files it has imported. Watch content
			// elsewhere too, so new and deleted files reach `hotUpdate`.
			for (const dir of provider.watchDirs) {
				if (!isInside(server.config.root, dir)) server.watcher.add(dir)
			}
			await provider.resolve()
		},

		hotUpdate({ file }) {
			// Content changes affect routes; files the server renders affect pages.
			// Anything else in the project (logs, editor backups, tool state) must
			// not trigger a reload.
			const rendered =
				server?.environments.ssr.moduleGraph.getModulesByFile(file)
			if (!isContentFile(file) && !rendered?.size) return
			// Invalidate in-memory caches so added/removed routes are picked up
			provider.invalidate()
			// The generated modules list files by path, so regenerate them all:
			// otherwise added pages are missing and deleted layouts stay imported.
			const { moduleGraph } = this.environment
			for (const [id, module] of moduleGraph.idToModuleMap) {
				if (
					id === contentModuleIdResolved ||
					id.startsWith(magicModulePrefix)
				) {
					moduleGraph.invalidateModule(module)
				}
			}
			// Pages render on the server: the browser has nothing to hot-swap,
			// so reload it.
			if (this.environment.name === 'client') {
				this.environment.hot.send({ type: 'full-reload', path: '*' })
			}
		},

		async resolveId(id, _importer) {
			// Pages with islands link the runtime by a stable URL; point it at the
			// real file so Vite treats it like any other source module.
			if (id === islandRuntimeId) {
				return clientRuntime
			}
			if (id === contentModuleId) {
				return contentModuleIdResolved
			}
			if (id.startsWith(magicModulePrefix)) {
				return id
			}
		},
		async load(id) {
			if (id === contentModuleIdResolved) {
				return await renderContentModule()
			}
			if (id === pagesModuleId) {
				return await renderPageList()
			}
			if (id === endpointsModuleId) {
				return await renderEndpointList()
			}
			if (id.startsWith(pagesModuleId)) {
				const pageId = id.replace(pagesModuleId, '')
				const { pages } = await provider.resolve()
				const page = pages[pageId]
				if (!page) return
				// Org pages take `_components` as the `components` prop.
				if (page.dataPath.endsWith('.org')) {
					return `
import { createElement } from 'react';
import Content from '${page.dataPath}';
import * as components from '${magicModulePrefix}components';
export * from '${page.dataPath}';
export default (props) => createElement(Content, { components: { ...components }, ...props });
`
				}
				return `
export * from '${page.dataPath}';
export {default} from '${page.dataPath}';
`
			}
			if (id.startsWith(endpointModulePrefix)) {
				const routeHex = id.slice(endpointModulePrefix.length)
				const endpointId = Buffer.from(routeHex, 'hex').toString('utf-8')
				const { endpoints } = await provider.resolve()
				const endpoint = endpoints[endpointId]
				if (endpoint) {
					return `export * from '${endpoint.dataPath}';`
				}
			}

			if (id === `${magicModulePrefix}layouts`) {
				const { layouts } = await provider.resolve()
				/** @type {string[]} */
				const imports = []
				const lines = Object.entries(layouts).map(([key, value], i) => {
					imports.push(`import Layout${i} from '${value}'`)
					return `layouts['${key}'] = Layout${i}`
				})
				return `
${imports.join('\n')}
const layouts = {};
${lines.join('\n')}
export default layouts;
				`
			}

			if (id === `${magicModulePrefix}components`) {
				return await renderComponents()
			}
		}
	}

	async function renderPageList() {
		const { pages } = await provider.resolve()
		return renderModuleMap('pages', pages, (id) =>
			path.join(magicModulePrefix, 'pages', id)
		)
	}

	async function renderEndpointList() {
		const { endpoints } = await provider.resolve()
		return renderModuleMap(
			'endpoints',
			endpoints,
			(route) => endpointModulePrefix + Buffer.from(route).toString('hex')
		)
	}

	/**
	 * @param {string} name
	 * @param {Record<string, unknown>} entries
	 * @param {(key: string) => string} toModulePath
	 */
	function renderModuleMap(name, entries, toModulePath) {
		/** @type {string[]} */
		const imports = []
		/** @type {string[]} */
		const assignments = []
		Object.keys(entries).forEach((key, i) => {
			imports.push(`import * as m${i} from '${toModulePath(key)}'`)
			assignments.push(`${name}['${key}'] = m${i}`)
		})
		return [
			imports.join('\n'),
			`const ${name} = {};`,
			assignments.join('\n'),
			`export default ${name};`
		].join('\n')
	}

	async function renderComponents() {
		const { components } = await provider.resolve()
		if (components) {
			return `export * from '${components}'`
		}
		return ''
	}

	async function renderContentModule() {
		const { entries } = await provider.resolve()
		const manifest = JSON.stringify(entries, null, 2)
		const assets = renderAssetKeywords(entries)

		return `
${assets.imports.join('\n')}
const __entries = ${manifest}
${assets.assignments.join('\n')}

export const site = ${JSON.stringify(site)}

function normalizePath(path = '') {
  return String(path).replace(/^\\/+|\\/+$/g, '')
}

function pathMatches(entryPath, queryPath) {
  const e = normalizePath(entryPath)
  const q = normalizePath(queryPath)
  if (!q) return true
  return e === q || e.startsWith(q + '/')
}

export function getPages(path = '', filter) {
  const list = __entries.filter((e) => pathMatches(e.path, path))
  return typeof filter === 'function' ? list.filter(filter) : list
}

export function getPage(idOrSlug, path = '') {
  return __entries.find((e) => {
    if (!pathMatches(e.path, path)) return false
    return e.id === idOrSlug || e.slug === idOrSlug
  })
}

export function getEntries(refs) {
  return refs.map((r) => getPage(r.id, r.path || ''))
}

export const getCollection = getPages
export const getEntry = getPage
`
	}

	/**
	 * Import the files Org pages name by asset keywords, as their page modules
	 * do (see `mediaAssets`), so `data` holds the emitted URL, not the path.
	 * @param {import('./files.js').ContentEntry[]} entries
	 */
	function renderAssetKeywords(entries) {
		/** @type {Map<string, string>} */
		const names = new Map()
		/** @type {string[]} */
		const assignments = []
		entries.forEach((entry, i) => {
			if (entry.ext !== 'org') return
			for (const key of assetKeywords) {
				const src = entry.data[key]
				if (!isLocalPath(src)) continue
				// Root-relative paths (`/cover.png`) resolve as Vite resolves them
				// from the page.
				const file = src.startsWith('/')
					? src
					: path.resolve(path.dirname(entry.filePath), src)
				if (!names.has(file)) names.set(file, `__asset${names.size}`)
				assignments.push(
					`__entries[${i}].data[${JSON.stringify(key)}] = ${names.get(file)}`
				)
			}
		})
		const imports = [...names].map(
			([file, name]) => `import ${name} from ${JSON.stringify(file)}`
		)
		return { imports, assignments }
	}
}
