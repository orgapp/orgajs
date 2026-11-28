import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { exists } from './fs.js'
import { escapeHtml } from './util.js'

const defaultIndexHtml = fileURLToPath(new URL('./index.html', import.meta.url))

/**
 * Read the HTML shell: `htmlPath` if given, else the user's `index.html` in
 * the Vite root, or the default one shipped with orga-build.
 *
 * @param {string} root - Vite root
 * @param {string} [htmlPath] - HTML shell to use instead
 */
export async function readIndexHtml(root, htmlPath) {
	if (htmlPath) return fs.readFile(htmlPath, 'utf-8')
	const userIndexHtml = path.join(root, 'index.html')
	const file = (await exists(userIndexHtml)) ? userIndexHtml : defaultIndexHtml
	return fs.readFile(file, 'utf-8')
}

/**
 * Makes `<root>/index.html` always loadable, falling back to the default shell,
 * so Vite can use it as the client build entry. Vite then bundles its scripts
 * and stylesheets and injects the hashed asset tags itself.
 *
 * Global styles are added as `<link>` tags, which Vite serves (with HMR) in
 * dev and bundles in build.
 *
 * @param {string[]} [styles]
 * @param {string} [htmlPath] - HTML shell to use instead of `<root>/index.html`
 * @returns {import('vite').Plugin}
 */
export function htmlShellPlugin(styles = [], htmlPath) {
	/** @type {string} */
	let root
	/** @type {string} */
	let indexHtmlPath

	return {
		name: 'orga-build:html-shell',
		enforce: 'pre',
		configResolved(config) {
			root = config.root
			indexHtmlPath = path.join(root, 'index.html')
		},
		resolveId(id, importer) {
			// Build entries arrive relative to the root, without an importer.
			if (!importer && path.resolve(root, id) === indexHtmlPath) {
				return indexHtmlPath
			}
		},
		async load(id) {
			if (id === indexHtmlPath) {
				return readIndexHtml(root, htmlPath)
			}
		},
		transformIndexHtml: {
			order: 'pre',
			handler() {
				return [...new Set(styles)].map((href) => ({
					tag: 'link',
					attrs: { rel: 'stylesheet', href },
					injectTo: 'head'
				}))
			}
		}
	}
}

/**
 * Fill a processed HTML shell with a server-rendered page. The island runtime
 * is only linked when the page has an island, so other pages ship no script.
 *
 * @param {string} template - HTML shell, already transformed by Vite
 * @param {Object} options
 * @param {string | undefined} options.content - Rendered page markup
 * @param {Record<string, unknown> | undefined} options.page - Page module exports, used for `%orga.*%` placeholders
 * @param {string} options.slug - The page's slug, e.g. `/writing/post`
 * @param {string | undefined} [options.site] - Absolute site URL, without a trailing slash
 * @param {string | undefined} [options.islandScript] - URL of the island runtime
 * @param {string[]} [options.styles] - URLs of stylesheets imported by server-rendered code
 */
export function renderPageHtml(
	template,
	{ content, page, slug, site, islandScript, styles = [] }
) {
	let html = template
	// Unknown routes render nothing (`undefined`); a page may render ''.
	if (content !== undefined) {
		html = html.replace(
			'<div id="root"></div>',
			`<div id="root">${content}</div>`
		)
		const head = styles.map((href) => `<link rel="stylesheet" href="${href}">`)
		if (islandScript && content.includes('<orga-island')) {
			head.push(`<script type="module" src="${islandScript}"></script>`)
		}
		if (head.length) html = html.replace(/<\/head>/i, `${head.join('')}$&`)
	}
	// Only orga-build decides a page's URL: built-ins win over page exports.
	/** @type {Record<string, string>} */
	const builtins = { slug, url: site === undefined ? '' : site + slug }
	// `%orga.key|fallback%` uses the fallback when the value is missing or
	// empty. Unknown routes have no page, so they get fallbacks or ''.
	return html.replace(
		/%orga\.(\w+)(?:\|([^%]*))?%/g,
		(_, key, fallback = '') => {
			const value = Object.hasOwn(builtins, key) ? builtins[key] : page?.[key]
			return escapeHtml(value == null || value === '' ? fallback : value)
		}
	)
}
