import assert from 'node:assert'
import fs from 'node:fs/promises'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createBuilder } from 'vite'
import { build } from '../build.js'
import { renderPageHtml } from '../html.js'
import { orgaBuildPlugin } from '../plugin.js'
import {
	counterComponent,
	headingsFixture,
	listFiles,
	quiet,
	readHeadings,
	writeIslandFixture,
	writeZeroDepFixture
} from './fixtures.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixtureDir = path.join(__dirname, 'fixtures')
const outDir = path.join(__dirname, '.test-output')

/**
 * Build `dir` with plain Vite and only `orgaBuildPlugin`, as a
 * `vite.config.js` would, without the orga-build CLI.
 * @param {string} dir
 * @param {import('vite').InlineConfig} [config]
 */
async function viteBuild(dir, config = {}) {
	const builder = await createBuilder({
		root: dir,
		configFile: false,
		logLevel: 'silent',
		plugins: orgaBuildPlugin({ root: dir }),
		...config
	})
	await builder.buildApp()
}

function markCodeBlocks() {
	/**
	 * @param {any} tree
	 */
	return (tree) => {
		tree.children ||= []
		tree.children.unshift({
			type: 'element',
			tagName: 'div',
			properties: { id: 'rehype-plugin-ran' },
			children: []
		})
	}
}

describe('orga-build', () => {
	before(async () => {
		await fs.mkdir(fixtureDir, { recursive: true })
		await fs.mkdir(path.join(fixtureDir, 'docs'), { recursive: true })
		// Create minimal fixture
		await fs.writeFile(
			path.join(fixtureDir, 'index.org'),
			`#+title: Test Page

* Hello World

This is a test page.

Here's [[file:./docs/index.org][index page]].

Here's [[file:more.org][another page]].

Jump to [[*Hello World][the top]], [[file:more.org::*Some Heading][a heading]] or [[file:./docs/index.org::#cid][an anchor]].

Here's [[mailto:hi@unclex.net][send me an email]].
`
		)
		await fs.writeFile(
			path.join(fixtureDir, 'docs', 'index.org'),
			'Docs index page.'
		)
		await fs.writeFile(path.join(fixtureDir, 'more.org'), 'Another page.')
		await fs.writeFile(
			path.join(fixtureDir, 'rss.xml.ts'),
			`import { getPages } from 'orga-build:content'

export function GET() {
  const pages = getPages()
  return new Response(
    '<?xml version="1.0" encoding="UTF-8"?><rss><count>' + pages.length + '</count></rss>',
    { headers: { 'content-type': 'application/xml; charset=utf-8' } }
  )
}
`
		)
		await fs.writeFile(
			path.join(fixtureDir, 'style.css'),
			'.global-style-marker { color: rgb(1, 2, 3); }'
		)
	})

	after(async () => {
		await fs.rm(outDir, { recursive: true, force: true })
		await fs.rm(fixtureDir, { recursive: true, force: true })
	})

	test('builds org files to HTML', async () => {
		await build({
			root: fixtureDir,
			outDir: outDir,
			containerClass: [],
			vitePlugins: []
		})

		// Check output exists
		const indexPath = path.join(outDir, 'index.html')
		const indexExists = await fs
			.access(indexPath)
			.then(() => true)
			.catch(() => false)
		assert.ok(indexExists, 'index.html should exist')

		// Check content
		const html = await fs.readFile(indexPath, 'utf-8')
		assert.ok(html.includes('<title>Test Page</title>'), 'should have title')
		assert.ok(html.includes('Hello World'), 'should have heading content')
		assert.ok(
			html.includes('href="/docs"'),
			'should rewrite docs/index.org to /docs'
		)
		assert.ok(html.includes('href="/more"'), 'should rewrite more.org to /more')
		assert.ok(html.includes('<h1 id="hello-world">'), 'should id headings')
		assert.ok(html.includes('href="#hello-world"'), 'should link in page')
		assert.ok(
			html.includes('href="/more#some-heading"'),
			'should keep heading search as fragment'
		)
		assert.ok(
			html.includes('href="/docs#cid"'),
			'should keep custom-id search as fragment'
		)
		assert.ok(
			html.includes('href="mailto:hi@unclex.net"'),
			'should keep mailto protocol in href'
		)
	})

	test('ships no JavaScript without islands', async () => {
		const html = await fs.readFile(path.join(outDir, 'index.html'), 'utf-8')
		assert.ok(!html.includes('<script'), html)
	})

	test("hydrates 'use client' components as islands", async () => {
		const dir = path.join(__dirname, 'fixtures-islands')
		try {
			await writeIslandFixture(dir)
			await viteBuild(dir)

			const html = await fs.readFile(
				path.join(dir, 'dist', 'index.html'),
				'utf-8'
			)
			const island = html.match(/<orga-island ([^>]+)>/)?.[1] ?? ''
			const islandSrc = island.match(/src="([^"]+)"/)?.[1] ?? ''
			assert.match(islandSrc, /^\/assets\/.+\.js$/)
			assert.match(island, /export="Counter"/)
			assert.match(island, /props="{&quot;start&quot;:1}"/)
			assert.match(island, /client="load"/)
			assert.match(island, /prefix="island-0-"/)
			assert.match(
				html,
				/<button id="[^"]*island-0-[^"]*">1<\/button>/,
				'island is prerendered with its own useId prefix'
			)
			const chunk = await fs.readFile(
				path.join(dir, 'dist', islandSrc),
				'utf-8'
			)
			assert.match(chunk, /\bCounter\b/, 'island chunk keeps its exports')

			const script =
				html.match(/<script type="module" src="([^"]*island[^"]*\.js)"/)?.[1] ??
				''
			assert.match(script, /^\/assets\//, html)
			await fs.access(path.join(dir, 'dist', script))

			const nested = await fs.readFile(
				path.join(dir, 'dist', 'docs', 'index.html'),
				'utf-8'
			)
			assert.match(nested, /<orga-island [^>]*client="visible"/)
			assert.match(
				nested,
				/<orga-island [^>]*export="MemoCounter" props="{&quot;start&quot;:3,&quot;meta&quot;:{&quot;children&quot;:\[&quot;a&quot;\]}}"/,
				'nested `children` keys are data; undefined is dropped'
			)

			const plain = await fs.readFile(
				path.join(dir, 'dist', 'plain', 'index.html'),
				'utf-8'
			)
			assert.ok(!plain.includes('<script'), 'pages without islands stay static')

			const page = await fs.readFile(
				path.join(dir, 'dist', 'page', 'index.html'),
				'utf-8'
			)
			assert.match(page, /<title>Page<\/title>/)
			assert.match(page, /<orga-island [^>]*export="default" props="{}"/)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('processes configured global styles through vite and injects built css', async () => {
		const styleUrl =
			'/' + path.relative(process.cwd(), path.join(fixtureDir, 'style.css'))
		await build({
			root: fixtureDir,
			outDir: outDir,
			containerClass: [],
			styles: [styleUrl],
			vitePlugins: []
		})

		const html = await fs.readFile(path.join(outDir, 'index.html'), 'utf-8')
		assert.ok(
			!html.includes('href="/style.css"'),
			'should not link raw source css path'
		)

		const cssHrefMatch = html.match(/href="\/(assets\/[^"]+\.css)"/)
		assert.ok(
			cssHrefMatch,
			'should link built css asset from assets with hashed name'
		)

		const builtCssPath = cssHrefMatch[1]
		const builtCss = await fs.readFile(path.join(outDir, builtCssPath), 'utf-8')
		assert.ok(
			builtCss.includes('.global-style-marker'),
			'built css should include configured global style content'
		)
	})

	test('applies custom rehype plugins from config', async () => {
		const fixtureDirRehype = path.join(__dirname, 'fixtures-rehype')
		const outDirRehype = path.join(__dirname, '.test-output-rehype')

		try {
			await fs.mkdir(fixtureDirRehype, { recursive: true })
			await fs.writeFile(
				path.join(fixtureDirRehype, 'index.org'),
				`#+title: Rehype Test

This page verifies custom rehype plugins.`
			)

			await build({
				root: fixtureDirRehype,
				outDir: outDirRehype,
				containerClass: [],
				rehypePlugins: [markCodeBlocks],
				vitePlugins: []
			})

			const html = await fs.readFile(
				path.join(outDirRehype, 'index.html'),
				'utf-8'
			)
			assert.ok(
				html.includes('rehype-plugin-ran'),
				'should apply user-provided rehype plugins to rendered HTML'
			)
		} finally {
			await fs.rm(outDirRehype, { recursive: true, force: true })
			await fs.rm(fixtureDirRehype, { recursive: true, force: true })
		}
	})

	test('emits endpoint routes with exact output filenames', async () => {
		await build({
			root: fixtureDir,
			outDir: outDir,
			containerClass: [],
			vitePlugins: []
		})

		const rss = await fs.readFile(path.join(outDir, 'rss.xml'), 'utf-8')
		assert.ok(
			rss.includes('<rss>') && rss.includes('<count>'),
			'should emit rss.xml from GET endpoint'
		)
	})

	test('fails on duplicate route conflicts', async () => {
		const fixtureDirConflict = path.join(__dirname, 'fixtures-conflict')
		const outDirConflict = path.join(__dirname, '.test-output-conflict')
		try {
			await fs.mkdir(fixtureDirConflict, { recursive: true })
			await fs.writeFile(path.join(fixtureDirConflict, 'index.org'), 'Home')
			await fs.writeFile(
				path.join(fixtureDirConflict, 'index.tsx'),
				'export default function Page() { return <div>Index</div> }'
			)

			await assert.rejects(
				() =>
					build({
						root: fixtureDirConflict,
						outDir: outDirConflict,
						containerClass: [],
						vitePlugins: []
					}),
				/Route conflict detected/
			)
		} finally {
			await fs.rm(outDirConflict, { recursive: true, force: true })
			await fs.rm(fixtureDirConflict, { recursive: true, force: true })
		}
	})

	test("excludes Vite's output directory from content discovery", async () => {
		const dir = path.join(__dirname, 'fixtures-vite-outdir')
		// Dotted chunk names would make bundles look like endpoint routes.
		const buildOnce = () =>
			viteBuild(dir, {
				build: {
					rolldownOptions: {
						output: { entryFileNames: 'assets/[name].[hash].js' }
					}
				}
			})
		try {
			await fs.mkdir(dir, { recursive: true })
			await fs.writeFile(path.join(dir, 'index.org'), '#+title: Home\n\nHome')

			await buildOnce()
			// The second build sees the first build's output inside the root.
			await buildOnce()

			const html = await fs.readFile(
				path.join(dir, 'dist', 'index.html'),
				'utf-8'
			)
			assert.ok(html.includes('<title>Home</title>'))
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('leaves draft pages out of the build', async () => {
		const dir = path.join(__dirname, 'fixtures-drafts')
		try {
			await fs.mkdir(dir, { recursive: true })
			await fs.writeFile(path.join(dir, 'index.org'), 'Home')
			await fs.writeFile(path.join(dir, 'draft.org'), '#+draft: t\n\nWIP')
			await fs.writeFile(
				path.join(dir, 'published.org'),
				'#+draft: false\n\nDone'
			)
			await fs.writeFile(
				path.join(dir, 'pages.json.ts'),
				`import { getPages } from 'orga-build:content'
export function GET() {
  return Response.json(getPages().map((page) => page.slug).sort())
}
`
			)

			await viteBuild(dir)

			const out = path.join(dir, 'dist')
			const slugs = JSON.parse(
				await fs.readFile(path.join(out, 'pages.json'), 'utf-8')
			)
			assert.deepEqual(slugs, ['/', '/published'])
			await fs.access(path.join(out, 'published', 'index.html'))
			await assert.rejects(fs.access(path.join(out, 'draft', 'index.html')))
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('reads TSX page metadata and exposes site', async () => {
		const dir = path.join(__dirname, 'fixtures-metadata')
		try {
			await fs.mkdir(dir, { recursive: true })
			await fs.writeFile(path.join(dir, 'post.org'), '#+title: Org post\n')
			await fs.writeFile(
				path.join(dir, 'index.html'),
				'<html><head><link rel="canonical" href="%orga.url%"><meta name="slug" content="%orga.slug%"></head><body><div id="root"></div></body></html>'
			)
			await fs.mkdir(path.join(dir, 'writing'))
			await fs.writeFile(
				path.join(dir, 'writing', 'post.org'),
				'#+url: /x\n#+slug: /y\n'
			)
			await fs.writeFile(
				path.join(dir, 'page.tsx'),
				`import { site } from 'orga-build:content'
export const title = 'TSX page'
export const tags = ['a', 'b'] as const
export const order = -1
export const render = () => title
export default function Page() {
	return <a href={site + '/page'}>link</a>
}
`
			)
			await fs.writeFile(
				path.join(dir, 'draft.jsx'),
				'export const draft = true\nexport default () => <p />\n'
			)
			await fs.writeFile(
				path.join(dir, 'pages.json.ts'),
				`import { getPages, site } from 'orga-build:content'
export function GET(ctx) {
  return Response.json({
    site,
    ctxSite: ctx.site,
    url: ctx.url.href,
    pages: getPages()
      .map(({ slug, data }) => ({ slug, data }))
      .sort((a, b) => a.slug.localeCompare(b.slug))
  })
}
`
			)

			await viteBuild(dir, {
				plugins: orgaBuildPlugin({
					root: dir,
					site: 'https://example.com/blog/'
				})
			})

			const out = path.join(dir, 'dist')
			const json = JSON.parse(
				await fs.readFile(path.join(out, 'pages.json'), 'utf-8')
			)
			assert.deepEqual(json, {
				site: 'https://example.com/blog',
				ctxSite: 'https://example.com/blog',
				url: 'https://example.com/blog/pages.json',
				pages: [
					{
						slug: '/page',
						data: { title: 'TSX page', tags: ['a', 'b'], order: -1 }
					},
					{ slug: '/post', data: { title: 'Org post' } },
					{ slug: '/writing/post', data: { url: '/x', slug: '/y' } }
				]
			})
			const html = await fs.readFile(
				path.join(out, 'page', 'index.html'),
				'utf-8'
			)
			assert.ok(html.includes('href="https://example.com/blog/page"'), html)
			// A page's own `url` or `slug` doesn't override the built-ins.
			const post = await fs.readFile(
				path.join(out, 'writing', 'post', 'index.html'),
				'utf-8'
			)
			assert.ok(
				post.includes(
					'<link rel="canonical" href="https://example.com/blog/writing/post">'
				),
				post
			)
			assert.ok(
				post.includes('<meta name="slug" content="/writing/post">'),
				post
			)
			for (const site of ['example.com', 'localhost:3000']) {
				assert.throws(
					() => orgaBuildPlugin({ root: dir, site }),
					/"site" must be an absolute http\(s\) URL/
				)
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('prerenders after a configured builder.buildApp', async () => {
		const dir = path.join(__dirname, 'fixtures-vite-builder')
		try {
			await writeIslandFixture(dir)

			await viteBuild(dir, {
				builder: {
					// Builds every environment itself, client first (as e.g. the
					// Cloudflare plugin does): that client build predates island
					// discovery and must be redone.
					async buildApp(builder) {
						await builder.build(builder.environments.client)
						await builder.build(builder.environments.ssr)
					}
				}
			})

			const html = await fs.readFile(
				path.join(dir, 'dist', 'index.html'),
				'utf-8'
			)
			assert.ok(html.includes('<title>Home</title>'), 'page should survive')
			const islandSrc = html.match(/<orga-island [^>]*src="([^"]+)"/)?.[1]
			assert.ok(islandSrc, 'island is rendered')
			await fs.access(path.join(dir, 'dist', islandSrc))
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('rejects island props that cannot reach the browser', async () => {
		const dir = path.join(__dirname, 'fixtures-island-props')
		try {
			await writeIslandFixture(dir)
			await fs.writeFile(
				path.join(dir, 'index.org'),
				'#+jsx: <Counter start={1} config={{ onClick: () => {} }} />\n'
			)
			await assert.rejects(() => viteBuild(dir), /prop "onClick" can't be sent/)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('emits images and CSS imported by pages', async () => {
		const dir = path.join(__dirname, 'fixtures-page-assets')
		try {
			await fs.mkdir(dir, { recursive: true })
			// Larger than Vite's inline limit, so it is emitted as a file.
			await fs.writeFile(path.join(dir, 'pic.png'), Buffer.alloc(8192, 1))
			await fs.writeFile(path.join(dir, "it's.png"), Buffer.alloc(8192, 2))
			await fs.writeFile(
				path.join(dir, 'index.org'),
				"[[./pic.png]]\n\n[[./it's.png]]\n"
			)
			await fs.writeFile(path.join(dir, 'page.css'), '.page { color: red }\n')
			await fs.writeFile(
				path.join(dir, 'page.tsx'),
				`import './page.css'
export default function Page() {
	return <p className="page">hi</p>
}
`
			)
			await fs.writeFile(
				path.join(dir, 'feed.json.ts'),
				`import pic from './pic.png'
export function GET() {
	return Response.json({ pic })
}
`
			)
			await viteBuild(dir, { build: { sourcemap: true } })
			// The SSR bundle and its source map are not part of the site.
			for (const file of ['ssr.mjs', 'ssr.mjs.map']) {
				await assert.rejects(fs.access(path.join(dir, 'dist', file)), file)
			}

			const html = await fs.readFile(
				path.join(dir, 'dist', 'index.html'),
				'utf-8'
			)
			const img = html.match(/<img src="\/(assets\/pic-[^"]+\.png)"/)?.[1] ?? ''
			assert.ok(img, html)
			await fs.access(path.join(dir, 'dist', img))
			assert.equal(html.match(/<img src="\/assets\//g)?.length, 2, html)

			const feed = JSON.parse(
				await fs.readFile(path.join(dir, 'dist', 'feed.json'), 'utf-8')
			)
			assert.equal(feed.pic, `/${img}`, 'endpoints get real asset URLs too')

			const page = await fs.readFile(
				path.join(dir, 'dist', 'page', 'index.html'),
				'utf-8'
			)
			const css =
				page.match(
					/<link rel="stylesheet" href="\/(assets\/[^"]+\.css)"/
				)?.[1] ?? ''
			assert.ok(css, page)
			const built = await fs.readFile(path.join(dir, 'dist', css), 'utf-8')
			assert.ok(built.includes('.page'), built)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('resolves asset URLs in placeholders', async () => {
		const dir = path.join(__dirname, 'fixtures-placeholder-assets')
		try {
			await fs.mkdir(dir, { recursive: true })
			await fs.writeFile(path.join(dir, 'cover.png'), Buffer.alloc(8192, 1))
			await fs.writeFile(
				path.join(dir, 'index.html'),
				'<html><head><meta property="og:image" content="%orga.image%"></head><body><div id="root"></div></body></html>'
			)
			await fs.writeFile(
				path.join(dir, 'post.tsx'),
				`import cover from './cover.png'
export const image = cover
export default function Post() {
	return <img src={cover} />
}
`
			)

			/** @type {[string | undefined, string, string, string][]} */
			const cases = [
				[undefined, '/', '/assets/', '/assets/'],
				[
					'https://example.com',
					'./',
					'https://example.com/assets/',
					'../assets/'
				],
				// `site` includes the path the site is served under.
				[
					'https://example.com/blog',
					'/blog/',
					'https://example.com/blog/assets/',
					'/blog/assets/'
				]
			]
			for (const [site, base, head, inline] of cases) {
				await viteBuild(dir, {
					base,
					plugins: orgaBuildPlugin({ root: dir, site })
				})
				const html = await fs.readFile(
					path.join(dir, 'dist', 'post', 'index.html'),
					'utf-8'
				)
				const file = html.match(/content="[^"]*(cover-[^"]+\.png)"/)?.[1]
				assert.ok(file, html)
				assert.ok(html.includes(`content="${head}${file}"`), html)
				assert.ok(html.includes(`<img src="${inline}${file}"`), html)
				const emitted = await fs.readdir(path.join(dir, 'dist', 'assets'))
				assert.deepEqual(
					emitted.filter((name) => name.startsWith('cover-')),
					[file]
				)
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('imports files named by asset keywords', async () => {
		const dir = path.join(__dirname, 'fixtures-asset-keywords')
		try {
			await fs.mkdir(dir, { recursive: true })
			await fs.writeFile(path.join(dir, 'cover.png'), Buffer.alloc(8192, 1))
			await fs.writeFile(
				path.join(dir, 'index.html'),
				'<html><head><meta property="og:image" content="%orga.image%"><meta name="repo" content="%orga.repo%"></head><body><div id="root"></div></body></html>'
			)
			await fs.writeFile(
				path.join(dir, '_layout.tsx'),
				`export default function Layout(props) {
	return <main><img id="layout" src={props.image} />{props.children}</main>
}
`
			)
			await fs.writeFile(
				path.join(dir, 'post.org'),
				'#+image: ./cover.png\n#+repo: ./cover.png\n\n[[./cover.png]]\n'
			)
			await fs.writeFile(
				path.join(dir, 'remote.org'),
				'#+image: https://example.com/a.png\n\nremote\n'
			)
			// Left to the placeholder's fallback.
			await fs.writeFile(path.join(dir, 'empty.org'), '#+image:\n\nempty\n')
			await viteBuild(dir, {
				base: './',
				plugins: orgaBuildPlugin({
					root: dir,
					site: 'https://example.com',
					assetKeywords: ['image']
				})
			})

			const emitted = await fs.readdir(path.join(dir, 'dist', 'assets'))
			const covers = emitted.filter((name) => name.startsWith('cover-'))
			assert.equal(covers.length, 1, emitted.join())
			const file = covers[0]
			const html = await fs.readFile(
				path.join(dir, 'dist', 'post', 'index.html'),
				'utf-8'
			)
			assert.ok(
				html.includes(
					`property="og:image" content="https://example.com/assets/${file}"`
				),
				html
			)
			assert.ok(html.includes(`id="layout" src="../assets/${file}"`), html)
			assert.ok(html.includes(`<img src="../assets/${file}"`), html)
			assert.ok(
				html.includes('name="repo" content="./cover.png"'),
				'unlisted keywords stay literal'
			)
			const remote = await fs.readFile(
				path.join(dir, 'dist', 'remote', 'index.html'),
				'utf-8'
			)
			assert.ok(remote.includes('content="https://example.com/a.png"'), remote)
			const empty = await fs.readFile(
				path.join(dir, 'dist', 'empty', 'index.html'),
				'utf-8'
			)
			assert.ok(empty.includes('property="og:image" content=""'), empty)

			await fs.writeFile(path.join(dir, 'post.org'), '#+image: ./gone.png\n')
			await assert.rejects(
				viteBuild(dir, {
					plugins: orgaBuildPlugin({ root: dir, assetKeywords: ['image'] })
				}),
				/gone\.png/
			)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('getPages returns URLs of files named by asset keywords', async () => {
		const dir = path.join(__dirname, 'fixtures-asset-keywords-content')
		try {
			await fs.mkdir(path.join(dir, 'projects'), { recursive: true })
			await fs.writeFile(path.join(dir, 'cover.png'), Buffer.alloc(8192, 1))
			await fs.writeFile(
				path.join(dir, 'projects', 'a.org'),
				'#+image: ../cover.png\n\n[[../cover.png]]\n'
			)
			await fs.writeFile(
				path.join(dir, 'projects', 'b.tsx'),
				`export const image = './cover.png'
export default () => <p>b</p>
`
			)
			await fs.writeFile(
				path.join(dir, 'index.tsx'),
				`import { getPages } from 'orga-build:content'
export default function List() {
	return <ul>{getPages('projects').map((p) => <img key={p.slug} id={p.id} src={String(p.data.image)} />)}</ul>
}
`
			)
			await fs.writeFile(
				path.join(dir, 'rss.xml.ts'),
				`import { getPage, site } from 'orga-build:content'
export function GET() {
	const url = new URL(String(getPage('a').data.image), site)
	return new Response(\`<enclosure url="\${url}"/>\`)
}
`
			)
			await viteBuild(dir, {
				plugins: orgaBuildPlugin({
					root: dir,
					site: 'https://example.com',
					assetKeywords: ['image']
				})
			})

			const emitted = await fs.readdir(path.join(dir, 'dist', 'assets'))
			const covers = emitted.filter((name) => name.startsWith('cover-'))
			assert.equal(covers.length, 1, emitted.join())
			const file = covers[0]
			const html = await fs.readFile(
				path.join(dir, 'dist', 'index.html'),
				'utf-8'
			)
			assert.ok(html.includes(`<img id="a" src="/assets/${file}"`), html)
			assert.ok(
				html.includes('<img id="b" src="./cover.png"'),
				'TSX pages keep their literal exports'
			)
			const rss = await fs.readFile(path.join(dir, 'dist', 'rss.xml'), 'utf-8')
			assert.equal(rss, `<enclosure url="https://example.com/assets/${file}"/>`)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('leaves external image URLs alone', async () => {
		const dir = path.join(__dirname, 'fixtures-external-assets')
		const srcs = ['https://example.com/a.png', '//cdn.example.com/b.png']
		try {
			await fs.mkdir(dir, { recursive: true })
			await fs.writeFile(
				path.join(dir, 'index.org'),
				srcs.map((src) => `[[${src}]]`).join('\n\n') + '\n'
			)
			await viteBuild(dir)
			const html = await fs.readFile(
				path.join(dir, 'dist', 'index.html'),
				'utf-8'
			)
			for (const src of srcs) {
				assert.ok(html.includes(`<img src="${src}"`), `${src}: ${html}`)
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('injects head tags for a page that renders nothing', () => {
		const html = renderPageHtml(
			'<html><head></head><body><div id="root"></div></body></html>',
			{ content: '', page: {}, slug: '/', styles: ['/s.css'] }
		)
		assert.match(html, /<link rel="stylesheet" href="\/s.css"><\/head>/)
	})

	test('fills placeholders with fallbacks for missing or empty values', async () => {
		const dir = path.join(__dirname, 'fixtures-placeholder-fallbacks')
		try {
			await fs.mkdir(dir, { recursive: true })
			await fs.writeFile(
				path.join(dir, 'index.html'),
				'<html><head><meta property="og:image" content="%orga.image|https://example.com/og.png%"><meta name="description" content="%orga.description|Notes & <more>%"></head><body><div id="root"></div></body></html>'
			)
			await fs.writeFile(
				path.join(dir, 'set.org'),
				'#+image: https://example.com/set.png\n\nset'
			)
			await fs.writeFile(path.join(dir, 'empty.org'), '#+image:\n\nempty')
			await fs.writeFile(path.join(dir, 'none.org'), 'none')

			await viteBuild(dir)

			for (const [page, image] of [
				['set', 'https://example.com/set.png'],
				['empty', 'https://example.com/og.png'],
				['none', 'https://example.com/og.png']
			]) {
				const html = await fs.readFile(
					path.join(dir, 'dist', page, 'index.html'),
					'utf-8'
				)
				assert.ok(html.includes(`content="${image}"`), `${page}: ${html}`)
				assert.ok(html.includes('content="Notes &amp; &lt;more&gt;"'), html)
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('leaves the url placeholder empty without site', () => {
		const html = renderPageHtml(
			'<link href="%orga.url%"><link href="%orga.url|/fallback%">%orga.slug%',
			{ content: '', page: { url: '/x' }, slug: '/post' }
		)
		assert.equal(html, '<link href=""><link href="/fallback">/post')
	})

	test('rebases relative asset URLs for nested pages', async () => {
		const dir = path.join(__dirname, 'fixtures-vite-base')
		try {
			await writeIslandFixture(dir)

			await viteBuild(dir, { base: './' })

			for (const [page, prefix] of [
				['', './'],
				['docs', '../']
			]) {
				const pageDir = path.join(dir, 'dist', page)
				const html = await fs.readFile(
					path.join(pageDir, 'index.html'),
					'utf-8'
				)
				for (const pattern of [
					/<script type="module"[^>]* src="([^"]+)"/,
					/<orga-island [^>]*src="([^"]+)"/,
					...(page ? [/<img src="([^"]+)"/] : [])
				]) {
					const src = html.match(pattern)?.[1] ?? ''
					assert.ok(
						src.startsWith(`${prefix}assets/`),
						`${page || '/'}: ${src}`
					)
					await fs.access(path.join(pageDir, src))
				}
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('exports the headings of org pages', async () => {
		const dir = path.join(__dirname, 'fixtures-headings')
		try {
			await fs.mkdir(dir, { recursive: true })
			await fs.writeFile(path.join(dir, 'post.org'), headingsFixture.org)
			await fs.writeFile(path.join(dir, '_layout.tsx'), headingsFixture.layout)
			await fs.writeFile(path.join(dir, 'empty.org'), 'no headings\n')
			await viteBuild(dir)
			const read = (/** @type {string} */ page) =>
				fs.readFile(path.join(dir, 'dist', page, 'index.html'), 'utf-8')
			assert.deepEqual(
				readHeadings(await read('post')),
				headingsFixture.expected
			)
			assert.deepEqual(readHeadings(await read('empty')), [])
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('resolves org links under base', async () => {
		const dir = path.join(__dirname, 'fixtures-link-base')
		try {
			await fs.mkdir(path.join(dir, 'docs'), { recursive: true })
			await fs.writeFile(
				path.join(dir, 'index.org'),
				'[[file:docs/a.org::*Part One][a]]\n'
			)
			await fs.writeFile(
				path.join(dir, 'docs', 'a.org'),
				'* Part One\n[[file:../index.org][home]]\n'
			)

			for (const [base, home, a] of [
				['/blog/', '/blog/', '/blog/docs/a#part-one'],
				['./', '../../', './docs/a#part-one']
			]) {
				await viteBuild(dir, { base })
				const read = (/** @type {string} */ page) =>
					fs.readFile(path.join(dir, 'dist', page, 'index.html'), 'utf-8')
				assert.ok((await read('')).includes(`href="${a}"`), base)
				assert.ok((await read('docs/a')).includes(`href="${home}"`), base)
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('builds content with no React installed, writing nothing into it', async () => {
		const { base, content, project } = await writeZeroDepFixture({
			'index.org':
				'#+jsx: <b>{1 + 1}</b>\n\n#+jsx: <Counter start={1} />\n\n[[./pic.png]]\n',
			'_components.tsx': counterComponent,
			// Larger than Vite's inline limit, so it is emitted as a file.
			'pic.png': Buffer.alloc(8192, 1)
		})
		const out = path.join(base, 'out')
		try {
			await build(
				{
					root: content,
					outDir: out,
					cacheDir: path.join(base, 'cache'),
					vitePlugins: [quiet],
					containerClass: []
				},
				project
			)
			const html = await fs.readFile(path.join(out, 'index.html'), 'utf-8')
			assert.ok(html.includes('<b>2</b>'), html)
			const src = html.match(/<img src="([^"]+)"/)?.[1] ?? ''
			await fs.access(path.join(out, src))
			const island = html.match(/<orga-island [^>]*src="([^"]+)"/)?.[1] ?? ''
			await fs.access(path.join(out, island))
			assert.deepEqual(await listFiles(content), [
				'_components.tsx',
				'index.org',
				'pic.png'
			])
			assert.deepEqual(await listFiles(project), [])
		} finally {
			await fs.rm(base, { recursive: true, force: true })
		}
	})
})
