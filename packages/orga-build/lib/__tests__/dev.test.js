import assert from 'node:assert'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { orgaBuildPlugin } from '../plugin.js'
import { serve } from '../serve.js'
import { createCustomSiteProvider, loadSiteDefinition } from '../site.js'
import { serveSite } from '../site-command.js'
import {
	counterComponent,
	headingsFixture,
	listFiles,
	MountedProvider,
	quiet,
	readHeadings,
	recordLogs,
	writeIslandFixture,
	writeRouteMapFixture,
	writeSiteFixture,
	writeZeroDepFixture
} from './fixtures.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Separate from the build tests: a Vite build sets NODE_ENV=production for the
// process, which makes React's dev JSX runtime unusable in a dev server after it.
describe('orga-build dev', () => {
	test('serves islands in dev under the configured base', async () => {
		const dir = path.join(__dirname, 'fixtures-dev')
		await writeIslandFixture(dir)
		const server = await createServer({
			root: dir,
			configFile: false,
			logLevel: 'silent',
			base: '/site/',
			server: { port: 5179 },
			plugins: orgaBuildPlugin({ root: dir })
		})
		try {
			await server.listen()
			const pageUrl = new URL(server.resolvedUrls?.local[0] ?? '')
			const html = await (
				await fetch(pageUrl, { headers: { accept: 'text/html' } })
			).text()
			const islandSrc = html.match(/<orga-island [^>]*src="([^"]+)"/)?.[1] ?? ''
			const script =
				html.match(/<script type="module" src="([^"]*island[^"]*\.js)"/)?.[1] ??
				''
			assert.equal(islandSrc, '/site/_components.tsx', html)
			assert.equal(script, '/site/@orga-build/islands.js')
			const nested = await (
				await fetch(new URL('docs/', pageUrl), {
					headers: { accept: 'text/html' }
				})
			).text()
			assert.match(nested, /client="visible"/, 'trailing slash finds the page')
			const missing = await fetch(new URL('nope', pageUrl), {
				headers: { accept: 'text/html' }
			})
			assert.equal(missing.status, 404, 'unknown routes are not rendered')
			for (const [url, marker] of [
				[islandSrc, 'Counter'],
				[script, 'hydrateRoot']
			]) {
				const response = await fetch(new URL(url, pageUrl))
				assert.equal(response.status, 200, url)
				assert.ok((await response.text()).includes(marker), url)
			}
		} finally {
			await server.close()
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('serves draft pages for preview', async () => {
		const dir = path.join(__dirname, 'fixtures-dev-drafts')
		await fs.mkdir(dir, { recursive: true })
		await fs.writeFile(path.join(dir, 'draft.org'), '#+draft: t\n\nWIP')
		const server = await createServer({
			root: dir,
			configFile: false,
			logLevel: 'silent',
			server: { port: 5181 },
			plugins: orgaBuildPlugin({ root: dir })
		})
		try {
			await server.listen()
			const url = new URL('draft', server.resolvedUrls?.local[0])
			const html = await (
				await fetch(url, { headers: { accept: 'text/html' } })
			).text()
			assert.ok(html.includes('WIP'), html)
		} finally {
			await server.close()
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('links page CSS and reloads the browser on server-rendered edits', async () => {
		const dir = path.join(__dirname, 'fixtures-dev-reload')
		await fs.mkdir(dir, { recursive: true })
		await fs.writeFile(path.join(dir, 'index.org'), '#+title: Home\n\nfirst\n')
		await fs.writeFile(path.join(dir, 'page.css'), '.page { color: red }\n')
		await fs.writeFile(
			path.join(dir, 'page.tsx'),
			`import './page.css'
export default function Page() {
	return <p className="page">hi</p>
}
`
		)
		const server = await createServer({
			root: dir,
			configFile: false,
			logLevel: 'silent',
			server: { port: 5180 },
			plugins: orgaBuildPlugin({ root: dir })
		})
		try {
			await server.listen()
			const pageUrl = new URL(server.resolvedUrls?.local[0] ?? '')
			const get = async (url = '') =>
				(
					await fetch(new URL(url, pageUrl), {
						headers: { accept: 'text/html' }
					})
				).text()

			const page = await get('page')
			assert.match(page, /<link rel="stylesheet" href="\/page\.css">/)
			const css = await fetch(new URL('page.css', pageUrl), {
				headers: { accept: 'text/css' }
			})
			assert.ok((await css.text()).includes('.page'))

			/** @type {unknown[]} */
			const sent = []
			server.environments.client.hot.send = (/** @type {any} */ payload) => {
				sent.push(payload)
			}
			await fs.writeFile(
				path.join(dir, 'index.org'),
				'#+title: Home\n\nsecond\n'
			)
			for (let i = 0; i < 50 && !sent.length; i++) {
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			assert.ok(
				sent.some(
					(payload) => /** @type {any} */ (payload).type === 'full-reload'
				),
				'browser is told to reload'
			)
			assert.ok(
				(await get()).includes('second'),
				'next request renders the edit'
			)
		} finally {
			await server.close()
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('picks up added, renamed and deleted pages', async () => {
		const site = await startSite('fixtures-dev-pages', 5181, {
			'index.org': '#+title: Home\n\nhome\n'
		})
		try {
			await site.write('new.org', '#+title: New\n\nfresh page\n')
			await site.until('new', (html) => html.includes('fresh page'))

			await site.rename('new.org', 'renamed.org')
			await site.until('renamed', (html) => html.includes('fresh page'))
			await site.until('new', (html) => !html.includes('fresh page'))

			// A conflicting route is an error response; the server keeps running.
			await site.write('renamed.tsx', 'export default () => <p>tsx</p>\n')
			await site.until(
				'renamed',
				(html, status) => status === 500 && html.includes('Route conflict')
			)
			await site.remove('renamed.tsx')
			await site.until('renamed', (html) => html.includes('fresh page'))

			await site.remove('renamed.org')
			await site.until('renamed', (html) => !html.includes('fresh page'))
			assert.ok((await site.get()).html.includes('home'))
		} finally {
			await site.close()
		}
	})

	test('picks up added, edited and deleted layouts and components', async () => {
		const site = await startSite('fixtures-dev-layout', 5182, {
			'index.org': '#+title: Home\n\nhome\n',
			'greet.org': '#+title: Greet\n\n#+jsx: <Greeting />\n'
		})
		const layout = (/** @type {string} */ name) =>
			`export default function Layout({ children }) {
	return <main className="${name}">{children}</main>
}
`
		const greeting = (/** @type {string} */ text) =>
			`export function Greeting() {
	return <b>${text}</b>
}
`
		try {
			await site.write('_layout.tsx', layout('first'))
			await site.until('', (html) => html.includes('<main class="first">'))
			await site.write('_layout.tsx', layout('second'))
			await site.until('', (html) => html.includes('<main class="second">'))
			await site.remove('_layout.tsx')
			await site.until('', (html) => !html.includes('<main'))

			await site.write('_components.tsx', greeting('hello'))
			await site.until('greet', (html) => html.includes('<b>hello</b>'))
			await site.write('_components.tsx', greeting('bye'))
			await site.until('greet', (html) => html.includes('<b>bye</b>'))
			await site.remove('_components.tsx')
			await site.until(
				'',
				(html, status) => status === 200 && html.includes('home')
			)
		} finally {
			await site.close()
		}
	})

	test('getPages reflects metadata edits', async () => {
		const site = await startSite('fixtures-dev-content', 5183, {
			'post.org': '#+title: First\n\npost\n',
			'list.tsx': `import { getPages } from 'orga-build:content'
export default function List() {
	return <ul>{getPages().map((p) => <li key={p.slug}>{String(p.data.title)}</li>)}</ul>
}
`
		})
		try {
			await site.until('list', (html) => html.includes('<li>First</li>'))
			await site.write('post.org', '#+title: Second\n\npost\n')
			await site.until('list', (html) => html.includes('<li>Second</li>'))
			await site.write('other.org', '#+title: Other\n')
			await site.until('list', (html) => html.includes('<li>Other</li>'))
		} finally {
			await site.close()
		}
	})

	test('fills placeholders with fallbacks for missing or empty values', async () => {
		const site = await startSite('fixtures-dev-placeholders', 5184, {
			'index.html':
				'<html><head><meta property="og:image" content="%orga.image|https://example.com/og.png%"></head><body><div id="root"></div></body></html>',
			'set.org': '#+image: https://example.com/set.png\n\nset\n',
			'empty.org': '#+image:\n\nempty\n',
			'none.org': 'none\n'
		})
		try {
			for (const [page, image] of [
				['set', 'https://example.com/set.png'],
				['empty', 'https://example.com/og.png'],
				['none', 'https://example.com/og.png']
			]) {
				const { html } = await site.get(page)
				assert.ok(html.includes(`content="${image}"`), `${page}: ${html}`)
			}
		} finally {
			await site.close()
		}
	})

	test('fills url and slug placeholders from site and route', async () => {
		const site = await startSite(
			'fixtures-dev-url',
			5185,
			{
				'index.html':
					'<html><head><link rel="canonical" href="%orga.url%"><meta name="slug" content="%orga.slug%"></head><body><div id="root"></div></body></html>',
				'post.org': '#+url: /x\n#+slug: /y\n\npost\n'
			},
			{ site: 'https://example.com' }
		)
		try {
			const { html } = await site.get('post')
			assert.ok(
				html.includes('<link rel="canonical" href="https://example.com/post">'),
				html
			)
			assert.ok(html.includes('<meta name="slug" content="/post">'), html)
		} finally {
			await site.close()
		}
	})

	test('serves files named by asset keywords', async () => {
		const site = await startSite(
			'fixtures-dev-asset-keywords',
			5186,
			{
				'index.html':
					'<html><head><meta property="og:image" content="%orga.image%"></head><body><div id="root"></div></body></html>',
				'_layout.tsx':
					'export default (props) => <main><img id="layout" src={props.image} />{props.children}</main>\n',
				'post.org': '#+image: ./cover.png\n\npost\n',
				'cover.png': 'png',
				'list.tsx': `import { getPages } from 'orga-build:content'
export default function List() {
	return <ul>{getPages().map((p) => <img key={p.slug} id={p.id} src={String(p.data.image)} />)}</ul>
}
`
			},
			{ assetKeywords: ['image'] }
		)
		try {
			const { html } = await site.get('post')
			assert.ok(html.includes('content="/cover.png"'), html)
			assert.ok(html.includes('<img id="layout" src="/cover.png"'), html)
			const list = await site.get('list')
			assert.ok(
				list.html.includes('<img id="post" src="/cover.png"'),
				list.html
			)
		} finally {
			await site.close()
		}
	})

	test('exports the headings of org pages', async () => {
		const site = await startSite('fixtures-dev-headings', 5192, {
			'post.org': headingsFixture.org,
			'_layout.tsx': headingsFixture.layout
		})
		try {
			const { html } = await site.get('post')
			assert.deepEqual(readHeadings(html), headingsFixture.expected)
			await site.write('post.org', '* Edited\n')
			await site.until('post', (html) => html.includes('<h1 id="edited"'))
			assert.deepEqual(readHeadings((await site.get('post')).html), [
				{ level: 1, id: 'edited', text: 'Edited' }
			])
		} finally {
			await site.close()
		}
	})

	test('serves routes and the shell of a custom provider', async () => {
		const name = 'fixtures-dev-provider'
		const dir = path.join(__dirname, name)
		const site = await startSite(
			name,
			5187,
			{
				'shell.html':
					'<html><head><meta name="shell" content="custom"></head><body><div id="root"></div></body></html>',
				'alpha.org': '[[./beta.org][beta]]\n',
				'beta.org': '#+layout: standalone\n\nbeta\n'
			},
			{
				htmlPath: path.join(dir, 'shell.html'),
				provider: new MountedProvider(dir, {
					'/a': 'alpha.org',
					'/custom/b': 'beta.org'
				})
			}
		)
		try {
			const { html } = await site.get('a')
			assert.ok(html.includes('<meta name="shell" content="custom">'), html)
			assert.ok(html.includes('href="/custom/b"'), html)
			assert.equal((await site.get('custom/b')).status, 200)
			assert.equal((await site.get('alpha')).status, 404)
		} finally {
			await site.close()
		}
	})

	test('serves and watches content outside the Vite root', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orga-build-'))
		const site = await startSite(
			'fixtures-dev-external',
			5188,
			{
				'index.org': '#+title: Home\n\nfirst\n\n[[./pic.png]]\n',
				'pic.png': 'png',
				'clip.mp4': 'mp4',
				'list.tsx': `import { getPages } from 'orga-build:content'
export default function List() {
	return <ul>{getPages().map((p) => <li key={p.slug}>{String(p.data.title)}</li>)}</ul>
}
`
			},
			{ root }
		)
		try {
			const { html } = await site.get()
			assert.ok(html.includes('first'), html)
			// Vite names files by their real path (`/var` is a symlink on macOS).
			const fsUrl = `/@fs${await fs.realpath(root)}`
			const src = html.match(/<img src="([^"]+)"/)?.[1] ?? ''
			assert.equal(src, `${fsUrl}/pic.png`)
			const media = await fetch(new URL(src, site.url))
			assert.equal(media.status, 200, src)
			assert.equal(await media.text(), 'png')
			// Vite serves files that modules import; other co-located files
			// need `server.fs.allow`.
			const other = await fetch(new URL(`${fsUrl}/clip.mp4`, site.url))
			assert.equal(other.status, 200)

			await site.write('index.org', '#+title: Home\n\nsecond\n')
			await site.until('', (html) => html.includes('second'))

			await site.write('new.org', '#+title: New\n\nfresh page\n')
			await site.until('new', (html) => html.includes('fresh page'))
			await site.until('list', (html) => html.includes('<li>New</li>'))

			await site.remove('new.org')
			await site.until('new', (_, status) => status === 404)
			await site.until('list', (html) => !html.includes('<li>New</li>'))
		} finally {
			await site.close()
		}
	})

	test('serves content with no React installed, writing nothing into it', async () => {
		const { base, content, project } = await writeZeroDepFixture({
			'index.org': '#+jsx: <b>{1 + 1}</b>\n\n#+jsx: <Counter start={1} />\n',
			'_components.tsx': counterComponent
		})
		const logs = recordLogs()
		const server = await serve(
			{
				root: content,
				outDir: path.join(base, 'out'),
				cacheDir: path.join(base, 'cache'),
				vitePlugins: [logs],
				containerClass: []
			},
			5189,
			project
		)
		try {
			const url = new URL(server.resolvedUrls?.local[0] ?? '')
			const get = async (/** @type {string} */ page) => {
				const response = await fetch(new URL(page, url), {
					headers: { accept: 'text/html' }
				})
				return { status: response.status, html: await response.text() }
			}
			const home = await get('')
			assert.equal(home.status, 200, home.html)
			assert.ok(home.html.includes('<b>2</b>'), home.html)
			// The browser loads the island and the React it imports.
			const island = home.html.match(/<orga-island [^>]*src="([^"]+)"/)?.[1]
			const module = await fetch(new URL(island ?? '', url))
			assert.equal(module.status, 200, island)
			const imports = [...(await module.text()).matchAll(/from "(\/[^"]+)"/g)]
			assert.ok(imports.some(([, id]) => id.includes('react')))
			for (const [, id] of imports) {
				assert.equal((await fetch(new URL(id, url))).status, 200, id)
			}
			// Vite is not asked to pre-bundle a React the project does not have.
			assert.deepEqual(
				logs.messages.filter((m) => m.includes('Failed to resolve')),
				[]
			)

			await fs.writeFile(path.join(content, 'new.org'), 'fresh page\n')
			let page = await get('new')
			for (let i = 0; i < 50 && !page.html.includes('fresh page'); i++) {
				await new Promise((resolve) => setTimeout(resolve, 100))
				page = await get('new')
			}
			assert.ok(page.html.includes('fresh page'), page.html)

			assert.deepEqual(await listFiles(content), [
				'_components.tsx',
				'index.org',
				'new.org'
			])
			assert.deepEqual(await listFiles(project), [])
		} finally {
			await server.close()
			await fs.rm(base, { recursive: true, force: true })
		}
	})

	test('serves and watches a defineSite site apart from its content', async (t) => {
		t.mock.method(console, 'warn', () => {})
		const { base, content, site } = await writeSiteFixture()
		const { siteDef } = await loadSiteDefinition(site, 'serve')
		const server = await serve(
			{
				root: content,
				outDir: path.join(base, 'out'),
				cacheDir: path.join(base, 'cache'),
				assetKeywords: ['image'],
				provider: createCustomSiteProvider({
					siteDef,
					siteDir: site,
					contentDir: content,
					drafts: true
				}),
				vitePlugins: [quiet],
				containerClass: []
			},
			5190,
			site
		)
		const url = new URL(server.resolvedUrls?.local[0] ?? '')
		const get = async (page = '') => {
			const response = await fetch(new URL(page, url), {
				headers: { accept: 'text/html' }
			})
			return { status: response.status, html: await response.text() }
		}
		/**
		 * @param {string} page
		 * @param {(html: string, status: number) => boolean} check
		 */
		const until = async (page, check) => {
			let last = await get(page)
			for (let i = 0; i < 50 && !check(last.html, last.status); i++) {
				await new Promise((resolve) => setTimeout(resolve, 100))
				last = await get(page)
			}
			assert.ok(check(last.html, last.status), `/${page}: ${last.html}`)
		}
		try {
			const home = await get()
			assert.equal(home.status, 200, home.html)
			assert.ok(home.html.includes('<title>Home</title>'), home.html)
			assert.ok(home.html.includes('Draft'), 'drafts are previewed')
			const alpha = await get('n/alpha')
			assert.ok(alpha.html.includes('data-view="post"'), alpha.html)
			assert.ok(alpha.html.includes('href="/custom/nested/b#details"'))
			const beta = await get('custom/nested/b')
			assert.ok(beta.html.includes('data-view="standalone"'), beta.html)
			assert.equal((await get('notes/alpha')).status, 404)

			await fs.writeFile(
				path.join(content, 'notes', 'gamma.org'),
				'#+title: Gamma\n\nfresh note\n'
			)
			await until('n/gamma', (html) => html.includes('fresh note'))
			await until('', (html) => html.includes('<a href="/n/gamma">Gamma</a>'))
			// A link to a file with no page points at it once it has one.
			await fs.writeFile(path.join(content, 'notes', 'missing.org'), 'found\n')
			await until('n/alpha', (html) => html.includes('href="/n/missing"'))

			await fs.writeFile(
				path.join(content, 'deep', 'beta.org'),
				'#+title: Beta\n#+layout: plain\n\nplain beta\n'
			)
			await until('custom/nested/b', (html) =>
				html.includes('<main class="orga-fallback"><h1>Beta</h1>')
			)
			assert.deepEqual(await listFiles(site), [
				'feed.json.ts',
				'index.html',
				'lib',
				'lib/words.ts',
				'orga.site.ts',
				'views',
				'views/Home.tsx',
				'views/Post.tsx',
				'views/Root.tsx',
				'views/Standalone.tsx',
				'views/root.css'
			])
		} finally {
			await server.close()
			await fs.rm(base, { recursive: true, force: true })
		}
	})

	test('serves a site of route maps, giving a new file its route', async () => {
		const { base, content, site } = await writeRouteMapFixture()
		const { siteDef } = await loadSiteDefinition(site, 'serve')
		const server = await serve(
			{
				root: content,
				outDir: path.join(base, 'out'),
				cacheDir: path.join(base, 'cache'),
				provider: createCustomSiteProvider({
					siteDef,
					siteDir: site,
					contentDir: content,
					drafts: true
				}),
				vitePlugins: [quiet],
				containerClass: []
			},
			5193,
			site
		)
		const url = new URL(server.resolvedUrls?.local[0] ?? '')
		const get = async (page = '') => {
			const response = await fetch(new URL(page, url), {
				headers: { accept: 'text/html' }
			})
			return { status: response.status, html: await response.text() }
		}
		try {
			const portal = await get('writing/portal')
			assert.equal(portal.status, 200, portal.html)
			assert.ok(portal.html.includes('href="/writing/new-name"'), portal.html)
			// Drafts are previewed, and the fixture's filter lets all through.
			assert.equal((await get('about')).status, 200)
			assert.equal((await get('writing/zh')).status, 200)
			assert.equal((await get('writing/renamed')).status, 404)

			await fs.writeFile(
				path.join(content, 'writing', 'fresh.org'),
				'#+title: Fresh\n\njust written\n'
			)
			let fresh = await get('writing/fresh')
			for (let i = 0; i < 50 && !fresh.html.includes('just written'); i++) {
				await new Promise((resolve) => setTimeout(resolve, 100))
				fresh = await get('writing/fresh')
			}
			assert.ok(fresh.html.includes('just written'), fresh.html)
			assert.ok(
				(await get()).html.includes('<a href="/writing/fresh">Fresh</a>')
			)
		} finally {
			await server.close()
			await fs.rm(base, { recursive: true, force: true })
		}
	})

	test('restarts a --site site when orga.site.ts or a file it imports changes', async (t) => {
		t.mock.method(console, 'warn', () => {})
		const { base, content, site } = await writeSiteFixture()
		const definition = path.join(site, 'orga.site.ts')
		const words = path.join(site, 'lib', 'words.ts')
		/**
		 * Rewrites a site file.
		 * @param {string} file
		 * @param {string} from
		 * @param {string} to
		 */
		const edit = async (file, from, to) => {
			const text = await fs.readFile(file, 'utf-8')
			assert.ok(text.includes(from), from)
			await fs.writeFile(file, text.replace(from, to))
		}
		// Quiet, as other tests are, and the definition's to edit.
		await edit(
			definition,
			'export default defineSite({',
			"export default defineSite({\n\tvitePlugins: [{ name: 'quiet', config: () => ({ logLevel: 'silent' }) }],"
		)
		process.env.XDG_CACHE_HOME = path.join(base, 'xdg')
		const before = await listFiles(content)
		const handle = await serveSite({
			site,
			contentDir: content,
			outDir: path.join(base, 'out'),
			port: 5191
		})
		const url = new URL(handle.server.resolvedUrls?.local[0] ?? '')
		/**
		 * Polls `/` until `check` passes; the server may be restarting.
		 * @param {(html: string) => boolean} check
		 */
		const until = async (check) => {
			let html = ''
			for (let i = 0; i < 100; i++) {
				html = await fetch(url, { headers: { accept: 'text/html' } })
					.then((response) => response.text())
					.catch(() => '')
				if (check(html)) return
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			assert.fail(html)
		}
		try {
			await until((html) => html.includes('<title>Home</title>'))

			await edit(definition, "title: 'Home'", "title: 'Home 2'")
			await until((html) => html.includes('<title>Home 2</title>'))
			// Only the definition imports `words.ts`: a restart is what picks it up.
			await edit(words, 'text.split', '42 || text.split')
			await until((html) => html.includes('<span>42<!-- --> words</span>'))

			// A definition that fails to load leaves the server running.
			await fs.writeFile(definition, 'export default {')
			await new Promise((resolve) => setTimeout(resolve, 500))
			await until((html) => html.includes('<title>Home 2</title>'))
			await fs.writeFile(
				definition,
				`export default {
	vitePlugins: [{ name: 'quiet', config: () => ({ logLevel: 'silent' }) }],
	resolve: () => ({ pages: [{ route: '/', view: 'views/Standalone.tsx' }] })
}`
			)
			await until((html) => html.includes('data-view="standalone"'))
			assert.equal(
				new URL(handle.server.resolvedUrls?.local[0] ?? '').port,
				url.port
			)
			assert.deepEqual(await listFiles(content), before)
		} finally {
			await handle.close()
			delete process.env.XDG_CACHE_HOME
			await fs.rm(base, { recursive: true, force: true })
		}
	})
})

/**
 * Starts a dev server on a fresh fixture directory, the Vite root and, unless
 * `options.root` names another, the content root.
 * @param {string} name
 * @param {number} port
 * @param {Record<string, string>} initial - content file contents by relative path
 * @param {Partial<import('../plugin.js').OrgaBuildPluginOptions>} [options]
 */
async function startSite(name, port, initial, options) {
	const dir = path.join(__dirname, name)
	const root = options?.root ?? dir
	await fs.rm(dir, { recursive: true, force: true })
	await fs.mkdir(dir, { recursive: true })
	await fs.mkdir(root, { recursive: true })
	for (const [file, content] of Object.entries(initial)) {
		await fs.writeFile(path.join(root, file), content)
	}
	const server = await createServer({
		root: dir,
		configFile: false,
		logLevel: 'silent',
		server: { port },
		plugins: orgaBuildPlugin({ ...options, root })
	})
	await server.listen()
	const pageUrl = new URL(server.resolvedUrls?.local[0] ?? '')

	async function get(url = '') {
		const response = await fetch(new URL(url, pageUrl), {
			headers: { accept: 'text/html' }
		})
		return { status: response.status, html: await response.text() }
	}

	return {
		url: pageUrl,
		get,
		/** @param {string} file @param {string} content */
		write: (file, content) => fs.writeFile(path.join(root, file), content),
		/** @param {string} file */
		remove: (file) => fs.rm(path.join(root, file)),
		/** @param {string} from @param {string} to */
		rename: (from, to) => fs.rename(path.join(root, from), path.join(root, to)),
		/**
		 * Polls `url` until `check` passes, as a browser would after reloading.
		 * @param {string} url
		 * @param {(html: string, status: number) => boolean} check
		 */
		async until(url, check) {
			let last = { status: 0, html: '' }
			for (let i = 0; i < 50; i++) {
				last = await get(url)
				if (check(last.html, last.status)) return
				await new Promise((resolve) => setTimeout(resolve, 100))
			}
			assert.fail(`/${url} never matched; last ${last.status}:\n${last.html}`)
		},
		async close() {
			await server.close()
			await fs.rm(dir, { recursive: true, force: true })
			await fs.rm(root, { recursive: true, force: true })
		}
	}
}
