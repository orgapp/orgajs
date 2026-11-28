import fs from 'node:fs/promises'
import path from 'node:path'
import { build } from './build.js'
import { normalizeStyles } from './config.js'
import { serve } from './serve.js'
import {
	createCustomSiteProvider,
	getCacheRoot,
	hash,
	loadSiteDefinition,
	resolveSiteSource
} from './site.js'
import { realpath } from './util.js'

/**
 * @typedef {Object} SiteCommandOptions
 * @property {string} site - A `--site` value: a folder or a git repository
 * @property {string} contentDir - The folder of `.org` files
 * @property {string | undefined} [outDir] - Where the built site goes; `<cwd>/.out` by default
 * @property {string | undefined} [siteUrl] - Absolute URL the site is served from, over the definition's `site`
 * @property {boolean | undefined} [refresh] - Fetch a cloned site again
 */

/**
 * Build `contentDir` with the site `--site` names. Nothing is written into
 * `contentDir` or the site folder, unless `outDir` is in one.
 *
 * @param {SiteCommandOptions} options
 */
export async function buildSite(options) {
	const siteDir = await resolveFolders(options)
	const { siteDef } = await loadSiteDefinition(siteDir, 'build')
	await build(siteConfig(siteDef, siteDir, options, false), siteDir)
}

/**
 * Serve `contentDir` with the site `--site` names. Content and site files
 * reload as they change; an edit to `orga.site.ts`, or a file it imports,
 * restarts the server with the definition loaded again, as Vite restarts for
 * `vite.config`. A definition that fails to load is logged, and the server
 * before it keeps running.
 *
 * @param {SiteCommandOptions & { port?: number }} options
 * @returns {Promise<{ readonly server: import('vite').ViteDevServer, close(): Promise<void> }>}
 */
export async function serveSite({ port = 3000, ...options }) {
	const siteDir = await resolveFolders(options)
	/** @type {import('vite').ViteDevServer} */
	let server
	let closed = false
	let queued = false

	async function load() {
		const { siteDef, file, dependencies } = await loadSiteDefinition(
			siteDir,
			'serve'
		)
		const config = siteConfig(siteDef, siteDir, options, true)
		const watched = new Set([file, ...dependencies].map((f) => path.resolve(f)))
		/** @type {import('vite').Plugin} */
		const restartPlugin = {
			name: 'orga-build:site-restart',
			configureServer(server) {
				server.watcher.add([...watched])
				server.watcher.on('change', (file) => {
					if (watched.has(path.resolve(file))) restart()
				})
			}
		}
		config.vitePlugins = [...config.vitePlugins, restartPlugin]
		return config
	}

	/** The start or restart running; restarts queue after it. */
	let pending = load().then(async (config) => {
		server = await serve(config, port, siteDir)
	})

	function restart() {
		if (queued || closed) return
		queued = true
		pending = pending.then(async () => {
			queued = false
			if (closed) return
			const logger = server.config.logger
			const address = server.httpServer?.address()
			try {
				// Loaded before the old server closes, so a broken edit leaves it up.
				const config = await load()
				logger.info('orga-build: site definition changed, restarting', {
					timestamp: true
				})
				await server.close()
				server = await serve(
					config,
					typeof address === 'object' && address ? address.port : port,
					siteDir
				)
			} catch (error) {
				logger.error(`orga-build: could not restart the server\n${error}`, {
					timestamp: true
				})
			}
		})
	}

	await pending
	return {
		get server() {
			return server
		},
		async close() {
			closed = true
			await pending
			await server.close()
		}
	}
}

/**
 * The site folder, once it and the content folder are there.
 * @param {SiteCommandOptions} options
 */
async function resolveFolders({ site, contentDir, refresh }) {
	const stat = await fs.stat(contentDir).catch(() => null)
	if (!stat?.isDirectory()) {
		throw new Error(
			`orga-build: content folder not found: ${path.resolve(contentDir)}`
		)
	}
	const { siteDir } = await resolveSiteSource(site, { refresh })
	return siteDir
}

/**
 * The `build` / `serve` config for a site definition over `contentDir`.
 * Vite's cache and the server bundle go under orga-build's cache, keyed by
 * the site and content folders, so neither folder is written to.
 *
 * @param {import('./site.js').SiteDefinition} siteDef
 * @param {string} siteDir
 * @param {SiteCommandOptions} options
 * @param {boolean} drafts - Include `#+draft:` files (in dev)
 * @returns {import('./config.js').Config}
 */
function siteConfig(siteDef, siteDir, options, drafts) {
	const contentDir = path.resolve(options.contentDir)
	const key = hash(`${realpath(siteDir)}\0${realpath(contentDir)}`)
	/** @param {string | undefined} file */
	const fromSite = (file) => (file ? path.resolve(siteDir, file) : undefined)
	return {
		root: contentDir,
		outDir: path.resolve(options.outDir ?? '.out'),
		cacheDir: path.join(getCacheRoot(), 'cache', key),
		containerClass: siteDef.containerClass ?? [],
		styles: normalizeStyles(siteDef.styles),
		rehypePlugins: siteDef.rehypePlugins ?? [],
		vitePlugins: siteDef.vitePlugins ?? [],
		assetKeywords: siteDef.assetKeywords ?? [],
		site: options.siteUrl ?? siteDef.site,
		publicDir: fromSite(siteDef.publicDir),
		htmlPath: fromSite(siteDef.html),
		provider: createCustomSiteProvider({
			siteDef,
			siteDir,
			contentDir,
			drafts
		})
	}
}
