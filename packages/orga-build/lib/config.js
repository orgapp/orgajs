import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * @typedef {Object} Config
 * @property {string} outDir
 * @property {string} root
 * @property {import('vite').PluginOption[]} vitePlugins - Array of Vite plugins
 * @property {string[]|string} containerClass
 * @property {string[]} [styles] - Global stylesheet URLs linked from the HTML shell
 * @property {import('unified').PluggableList} [rehypePlugins] - Extra rehype plugins appended to orga-build defaults
 * @property {string[]} [exclude] - Glob patterns for files to exclude from content scanning
 * @property {string[]} [assetKeywords] - Org keywords holding local file paths, imported as assets, e.g. `['image']`
 * @property {string | undefined} [site] - Absolute URL the site is served from, e.g. `https://example.com`
 * @property {import('./site.js').SiteProvider} [provider] - Where routes and content come from; file-based routing over `root` when not given
 * @property {string | undefined} [htmlPath] - HTML shell to use instead of `<project root>/index.html`
 * @property {string | undefined} [cacheDir] - Where Vite's cache and the server bundle go, instead of under the project root
 * @property {string | undefined} [publicDir] - Vite's `publicDir`, instead of `<project root>/public`
 */

/** @type {Config} */
const defaultConfig = {
	outDir: '.out',
	root: '.',
	vitePlugins: [],
	containerClass: [],
	styles: [],
	rehypePlugins: [],
	exclude: [],
	assetKeywords: []
}

/**
 * @param {string[]} files
 * @returns {Promise<{ config: Config, projectRoot: string }>}
 */
export async function loadConfig(...files) {
	const cwd = process.cwd()

	/**
	 * @param {string} value
	 */
	const resolveConfigPath = (value) =>
		path.isAbsolute(value) ? value : path.resolve(cwd, value)

	let result = { ...defaultConfig }
	let configPath = null

	for (const file of files) {
		const filePath = path.join(cwd, file)

		try {
			await fs.access(filePath, fs.constants.F_OK)
		} catch {
			// File doesn't exist, try next
			continue
		}

		// A broken config file fails the command rather than falling back to defaults.
		const module = await import(filePath)
		// Support both default export (recommended) and named exports
		result = { ...defaultConfig, ...(module.default || module) }
		configPath = filePath
		break
	}

	result.root = resolveConfigPath(result.root)
	result.outDir = resolveConfigPath(result.outDir)
	result.styles = normalizeStyles(result.styles)
	return {
		config: result,
		projectRoot: configPath ? path.dirname(configPath) : cwd
	}
}

/**
 * Stylesheet paths as URLs from the Vite root: `design/a.css` and
 * `./design/a.css` both become `/design/a.css`.
 * @param {unknown} styles
 * @returns {string[]}
 */
export function normalizeStyles(styles) {
	return Array.isArray(styles)
		? styles
				.filter((v) => typeof v === 'string')
				.map((v) => `/${v.replace(/^(\.?\/)+/, '')}`)
		: []
}
