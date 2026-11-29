import assert from 'node:assert'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createBuilder } from 'vite'
import { build, defineSite } from '../../index.js'
import { orgaBuildPlugin } from '../plugin.js'
import { createCustomSiteProvider, loadSiteDefinition } from '../site.js'
import {
	listFiles,
	MountedProvider,
	quiet,
	writeRouteMapFixture,
	writeSiteFixture
} from './fixtures.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

describe('site provider', () => {
	test('builds routes, links and shell from a custom provider', async (t) => {
		const dir = path.join(__dirname, 'fixtures-provider')
		const warn = t.mock.method(console, 'warn', () => {})
		try {
			await fs.mkdir(path.join(dir, 'notes'), { recursive: true })
			await fs.writeFile(
				path.join(dir, 'notes', 'alpha.org'),
				'[[./beta.org::#details][beta]] and [[./missing.org][missing]]\n'
			)
			// A logical view name, not a module orgx could import.
			await fs.writeFile(
				path.join(dir, 'notes', 'beta.org'),
				'#+layout: standalone\n\n[[./alpha.org][alpha]]\n'
			)
			await fs.writeFile(
				path.join(dir, 'shell.html'),
				'<!doctype html><html><head><meta name="shell" content="custom"></head><body><div id="root"></div></body></html>'
			)

			for (const [base, alphaToBeta, betaToAlpha] of [
				['/', '/custom/b#details', '/a'],
				['./', '../custom/b#details', '../../a']
			]) {
				const builder = await createBuilder({
					root: dir,
					base,
					configFile: false,
					logLevel: 'silent',
					plugins: orgaBuildPlugin({
						root: dir,
						htmlPath: path.join(dir, 'shell.html'),
						provider: new MountedProvider(dir, {
							'/a': 'notes/alpha.org',
							'/custom/b': 'notes/beta.org'
						})
					})
				})
				await builder.buildApp()
				const read = (/** @type {string} */ page) =>
					fs.readFile(path.join(dir, 'dist', page, 'index.html'), 'utf-8')

				const alpha = await read('a')
				assert.ok(alpha.includes('<meta name="shell" content="custom">'))
				assert.ok(alpha.includes(`href="${alphaToBeta}"`), base)
				assert.ok(alpha.includes('href="./missing.org"'), base)
				assert.ok((await read('custom/b')).includes(`href="${betaToAlpha}"`))
				// Paths that would be routes under file-based routing are not.
				await assert.rejects(fs.access(path.join(dir, 'dist', 'notes')))
			}

			const warnings = warn.mock.calls.map((call) => String(call.arguments[0]))
			assert.ok(
				warnings.some(
					(w) =>
						w.includes('"./missing.org"') &&
						w.includes(path.join(dir, 'notes', 'alpha.org'))
				),
				warnings.join('\n')
			)
			assert.ok(!warnings.some((w) => w.includes('beta.org')))
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	test('builds a defineSite site apart from its content', async (t) => {
		const { base, content, site } = await writeSiteFixture()
		const out = path.join(base, 'out')
		const warn = t.mock.method(console, 'warn', () => {})
		const buildSite = async () => {
			const { siteDef, dependencies } = await loadSiteDefinition(site, 'build')
			assert.ok(
				dependencies.some((file) => file.endsWith('words.ts')),
				dependencies.join()
			)
			await build(
				{
					root: content,
					outDir: out,
					cacheDir: path.join(base, 'cache'),
					assetKeywords: ['image'],
					provider: createCustomSiteProvider({
						siteDef,
						siteDir: site,
						contentDir: content
					}),
					vitePlugins: [quiet],
					containerClass: []
				},
				site
			)
		}
		/** @param {string} page */
		const read = (page) => fs.readFile(path.join(out, page), 'utf-8')
		const css = async () => {
			const files = await fs.readdir(path.join(out, 'assets'))
			const sheets = files.filter((file) => file.endsWith('.css'))
			return (await Promise.all(sheets.map((f) => read(`assets/${f}`)))).join()
		}
		try {
			await buildSite()

			const cover = (await fs.readdir(path.join(out, 'assets'))).find((f) =>
				f.startsWith('cover-')
			)
			assert.ok(cover)

			// A view alone, with its title from the page's `data`.
			const home = await read('index.html')
			assert.ok(home.includes('<title>Home</title>'), home)
			assert.ok(home.includes('<a href="/n/alpha">Alpha</a>'), home)
			assert.ok(home.includes('<a href="/custom/nested/b">Beta</a>'), home)
			assert.ok(home.includes('<span>7<!-- --> words</span>'), home)
			// The `notes` collection resolves asset keywords too.
			assert.ok(home.includes(`<img src="/assets/${cover}"/>`), home)
			assert.ok(!home.includes('Draft'), 'drafts are left out of the build')

			// An `.org` file in `views.default`, linking to a page its folder does
			// not mirror.
			const alpha = await read('n/alpha/index.html')
			assert.ok(alpha.includes('<title>Alpha</title>'), alpha)
			assert.ok(
				alpha.includes(`property="og:image" content="/assets/${cover}"`),
				alpha
			)
			assert.match(
				alpha,
				/data-view="post" data-slug="\/n\/alpha" data-entry="\/n\/alpha"><h1>Alpha<\/h1>/
			)
			assert.ok(alpha.includes('href="/custom/nested/b#details"'), alpha)
			assert.ok(alpha.includes('href="./missing.org"'), alpha)
			assert.ok(
				warn.mock.calls.some((call) =>
					String(call.arguments[0]).includes('"./missing.org"')
				)
			)

			// `#+layout:` names a view.
			const beta = await read('custom/nested/b/index.html')
			assert.ok(beta.includes('<section data-view="standalone">'), beta)
			// The view gets the `.org` file's `headings`.
			assert.ok(
				beta.includes('<nav><a href="#details">Details</a></nav>'),
				beta
			)
			assert.ok(beta.includes('<h1 id="details"'), beta)
			// An asset keyword the page sets resolves from its `.org` file, in the
			// page's exports and in its collection entry alike.
			assert.ok(
				beta.includes(`property="og:image" content="/assets/${cover}"`),
				beta
			)
			assert.equal(home.split(`<img src="/assets/${cover}"/>`).length, 3, home)
			assert.ok(beta.includes('href="/n/alpha"'), beta)

			assert.equal(
				await read('feed.json'),
				JSON.stringify([['/n/alpha', `/assets/${cover}`]])
			)
			await assert.rejects(fs.access(path.join(out, 'notes')))
			await assert.rejects(fs.access(path.join(out, 'n', 'draft')))
			assert.ok((await css()).includes('.root'))
			assert.ok(!(await css()).includes('orga-fallback'), 'no fallback CSS')
			assert.deepEqual(await listFiles(content), [
				'deep',
				'deep/beta.org',
				'notes',
				'notes/_fragment.org',
				'notes/alpha.org',
				'notes/cover.png',
				'notes/draft.org'
			])

			// `plain` selects orga-build's readable fallback, and its CSS.
			await fs.writeFile(
				path.join(content, 'deep', 'beta.org'),
				'#+title: Beta\n#+layout: plain\n\nplain beta\n'
			)
			await buildSite()
			const plain = await read('custom/nested/b/index.html')
			assert.ok(
				plain.includes('<main class="orga-fallback"><h1>Beta</h1>'),
				plain
			)
			assert.ok((await css()).includes('.orga-fallback'))

			await fs.writeFile(
				path.join(content, 'deep', 'beta.org'),
				'#+layout: nope\n\nbeta\n'
			)
			await assert.rejects(
				buildSite(),
				/unknown view "#\+layout: nope" in .*beta\.org\. Known views: plain, default, standalone/
			)
		} finally {
			await fs.rm(base, { recursive: true, force: true })
		}
	})

	test('rejects routes a site claims twice', async () => {
		const dir = path.join(__dirname, 'fixtures-site-conflict')
		const provider = createCustomSiteProvider({
			siteDef: defineSite({
				resolve: () => ({
					pages: [{ route: '/feed', view: 'Feed.tsx' }],
					endpoints: [{ route: 'feed/', module: 'feed.ts' }]
				})
			}),
			siteDir: dir,
			contentDir: dir
		})
		await assert.rejects(
			provider.resolve(),
			/Route conflict detected for "\/feed"\n- page: .*Feed\.tsx\n- endpoint: .*feed\.ts/
		)
	})

	test('renders a page whose file is missing as its view alone', async () => {
		const dir = path.join(__dirname, 'fixtures-site-missing')
		const provider = createCustomSiteProvider({
			siteDef: defineSite({
				async resolve(ctx) {
					// null, as there is no such file.
					const intro = await ctx.scanOne('intro.org')
					return { pages: [{ route: '/', view: 'Home.tsx', org: intro }] }
				}
			}),
			siteDir: dir,
			contentDir: dir
		})
		const { pages } = await provider.resolve()
		assert.equal(pages['/'].dataPath, path.join(dir, 'Home.tsx'))
		assert.equal(pages['/'].view, path.join(dir, 'Home.tsx'))
	})

	test('rejects a collection listing a file no page renders', async () => {
		const { base, content, site } = await writeSiteFixture()
		try {
			const provider = createCustomSiteProvider({
				siteDef: defineSite({
					async resolve(ctx) {
						const notes = await ctx.scan('notes/*.org')
						return { pages: [], collections: { notes } }
					}
				}),
				siteDir: site,
				contentDir: content
			})
			await assert.rejects(
				provider.resolve(),
				/collection "notes" lists .*alpha\.org, which no page renders/
			)
		} finally {
			await fs.rm(base, { recursive: true, force: true })
		}
	})
})

describe('site route map', () => {
	/**
	 * The provider of the route map fixture's site, loaded from its
	 * `orga.site.ts`.
	 * @param {{ content: string, site: string }} folders
	 * @param {boolean} [drafts]
	 */
	async function load({ content, site }, drafts = false) {
		const { siteDef } = await loadSiteDefinition(site, 'build')
		return createCustomSiteProvider({
			siteDef,
			siteDir: site,
			contentDir: content,
			drafts
		})
	}

	test('makes a page for each file of a route with a placeholder', async () => {
		const fixture = await writeRouteMapFixture()
		const { base, content } = fixture
		try {
			const provider = await load(fixture)
			const { pages, endpoints, collections = {} } = await provider.resolve()
			// As declared; a draft and a filtered file have no page.
			assert.deepEqual(Object.keys(pages), [
				'/',
				'/writing',
				'/list',
				'/writing/portal',
				'/writing/new-name',
				'/projects/redline',
				'/projects/redline/privacy'
			])
			assert.deepEqual(Object.keys(endpoints), ['/feed.json'])
			assert.deepEqual(
				collections.writing.map((e) => [e.slug, e.extra?.words]),
				[
					['/writing/portal', 7],
					['/writing/new-name', 5]
				]
			)
			assert.deepEqual(
				collections.projects.map((e) => e.slug),
				['/projects/redline']
			)
			assert.equal(pages['/'].data.title, 'Home')
			assert.equal(pages['/writing'].data.title, 'Intro')
			// A file at two routes is linked at the first.
			const portal = path.join(content, 'writing/portal/index.org')
			const link = provider.resolveLinkSync?.bind(provider)
			assert.equal(link?.(await fs.realpath(portal), '../../intro.org'), '/')

			// In dev, drafts have pages, and the filter reads `ctx.drafts`.
			const drafts = await (await load(fixture, true)).resolve()
			assert.deepEqual(
				Object.keys(drafts.pages).filter((route) => !(route in pages)),
				['/about', '/writing/wip', '/writing/zh']
			)
		} finally {
			await fs.rm(base, { recursive: true, force: true })
		}
	})

	test('builds a site of route maps alone', async () => {
		const fixture = await writeRouteMapFixture()
		const { base, content, site } = fixture
		const out = path.join(base, 'out')
		try {
			await build(
				{
					root: content,
					outDir: out,
					cacheDir: path.join(base, 'cache'),
					provider: await load(fixture),
					vitePlugins: [quiet],
					containerClass: []
				},
				site
			)
			/** @param {string} page */
			const read = (page) => fs.readFile(path.join(out, page), 'utf-8')
			const home = await read('index.html')
			assert.ok(home.includes('<title>Home</title>'), home)
			assert.ok(home.includes('href="/writing/portal"'), home)
			assert.ok(home.includes('<a href="/writing/new-name">Renamed</a>'), home)
			assert.ok(!home.includes('Chinese') && !home.includes('Wip'), home)
			// Links between files follow the routes, not the folders.
			const portal = await read('writing/portal/index.html')
			assert.ok(portal.includes('data-slug="/writing/portal"'), portal)
			assert.ok(portal.includes('href="/projects/redline/privacy"'), portal)
			assert.ok(portal.includes('href="/"'), portal)
			assert.ok(portal.includes('href="/writing/new-name"'), portal)
			assert.ok(
				(await read('projects/redline/privacy/index.html')).includes(
					'nothing kept'
				)
			)
			assert.ok((await read('list/index.html')).includes('<title>List</title>'))
			assert.deepEqual(JSON.parse(await read('feed.json')), {
				writing: ['/writing/portal', '/writing/new-name'],
				projects: ['/projects/redline']
			})
			await assert.rejects(fs.access(path.join(out, 'about')))
			await assert.rejects(fs.access(path.join(out, 'writing/renamed')))
			await assert.rejects(fs.access(path.join(out, 'writing/zh')))
		} finally {
			await fs.rm(base, { recursive: true, force: true })
		}
	})

	test('adds what resolve() returns after the maps', async () => {
		const fixture = await writeRouteMapFixture()
		try {
			const provider = createCustomSiteProvider({
				siteDef: defineSite({
					pages: {
						'/projects/{slug}': {
							org: 'projects/*/index.org',
							collection: 'all'
						}
					},
					async resolve(ctx) {
						const notes = await ctx.scan('writing/renamed.org')
						return {
							pages: [
								{ route: '/tags/moved', view: 'Tag.tsx' },
								...notes.map((org) => ({ route: `/n/${org.slug}`, org }))
							],
							collections: { all: notes }
						}
					}
				}),
				siteDir: fixture.site,
				contentDir: fixture.content
			})
			const { pages, collections = {} } = await provider.resolve()
			assert.deepEqual(Object.keys(pages), [
				'/projects/redline',
				'/tags/moved',
				'/n/renamed'
			])
			assert.deepEqual(
				collections.all.map((e) => e.slug),
				['/projects/redline', '/n/renamed']
			)
		} finally {
			await fs.rm(fixture.base, { recursive: true, force: true })
		}
	})

	test('lists a file in a collection as the page its route made', async () => {
		const fixture = await writeRouteMapFixture()
		try {
			const provider = createCustomSiteProvider({
				siteDef: defineSite({
					pages: {
						// Featured at the front, before the route that lists it.
						'/': { view: 'Home.tsx', org: 'writing/portal/index.org' },
						'/writing/{slug}': {
							org: 'writing/**/*.org',
							collection: 'writing',
							extend: () => ({ listed: true })
						}
					}
				}),
				siteDir: fixture.site,
				contentDir: fixture.content
			})
			const { collections = {} } = await provider.resolve()
			assert.deepEqual(
				collections.writing.map((e) => [e.slug, e.extra]),
				[
					['/writing/portal', { listed: true }],
					['/writing/new-name', { listed: true }],
					['/writing/zh', { listed: true }]
				]
			)
			// Links go to the first route the file is at.
			const intro = path.join(await fs.realpath(fixture.content), 'intro.org')
			const link = provider.resolveLinkSync?.bind(provider)
			assert.equal(link?.(intro, 'writing/portal/index.org'), '/')
		} finally {
			await fs.rm(fixture.base, { recursive: true, force: true })
		}
	})

	test('rejects route maps that cannot be what was meant', async () => {
		const fixture = await writeRouteMapFixture()
		/**
		 * @param {import('../site.js').SiteDefinition} siteDef
		 * @param {RegExp} message
		 */
		const rejects = (siteDef, message) =>
			assert.rejects(
				createCustomSiteProvider({
					siteDef,
					siteDir: fixture.site,
					contentDir: fixture.content
				}).resolve(),
				message
			)
		try {
			await rejects(
				{ pages: { '/{year}/{slug}': { org: 'writing/*.org' } } },
				/unknown placeholder "\{year\}" in route "\/\{year\}\/\{slug\}"/
			)
			await rejects(
				{ pages: { '/writing/{slug}': { view: 'page' } } },
				/route "\/writing\/\{slug\}" has a placeholder, so it needs `org`/
			)
			await rejects(
				{ pages: { '/about': { org: 'missing.org' } } },
				/route "\/about" names missing\.org, which is not in /
			)
			await rejects(
				{ pages: { '/about': { org: 'intro.org', collection: 'pages' } } },
				/route "\/about" is one page, of at most one file: `collection` needs/
			)
			await rejects(
				{ pages: { '/about': { org: ['intro.org', 'about.org'] } } },
				/route "\/about" is one page, of at most one file: `org: \[\.\.\.\]` needs/
			)
			// A page and a file's page at one URL.
			await rejects(
				{
					pages: {
						'/writing/portal': { view: 'Home.tsx' },
						'/writing/{slug}': { org: 'writing/**/*.org' }
					}
				},
				/Route conflict detected for "\/writing\/portal"/
			)
		} finally {
			await fs.rm(fixture.base, { recursive: true, force: true })
		}
	})

	test('defineSite types a route by its key and a view by its name', () => {
		const views = { home: 'Home.tsx', post: 'Post.tsx' }
		// What should pass does.
		defineSite({
			views,
			pages: {
				'/': { view: 'home', org: 'intro.org', data: { title: 'Home' } },
				'/plain': { view: 'plain' },
				'/writing/{slug}': {
					view: 'post',
					org: ['writing/*.org', 'notes/*.org'],
					collection: 'writing',
					filter: (doc, ctx) => ctx.drafts || doc.data.lang !== 'zh'
				},
				'/{path}': { org: 'pages/**/*.org' }
			},
			endpoints: { '/rss.xml': 'rss.xml.ts' }
		})
		// With no `views`, a view is a module of the site.
		defineSite({ pages: { '/': { view: 'views/Home.tsx' } } })
		defineSite({
			views,
			pages: {
				// @ts-expect-error a view that was never defined
				'/a': { view: 'posst' },
				// @ts-expect-error a misspelt field
				'/b': { veiw: 'home' },
				// @ts-expect-error a placeholder with no files to fill it
				'/c/{slug}': { view: 'post' },
				// @ts-expect-error a collection of one page
				'/d': { view: 'home', collection: 'things' },
				// @ts-expect-error several files for one page
				'/e': { org: ['a.org', 'b.org'] },
				// @ts-expect-error a placeholder that is not {slug} or {path}
				'/f/{year}': { org: 'f/*.org' },
				// @ts-expect-error a route that does not start with /
				g: { view: 'home' },
				'/h/{slug}': {
					org: 'h/*.org',
					// @ts-expect-error a field a file does not have
					filter: (doc) => doc.nope === 1
				}
			},
			// @ts-expect-error an endpoint that does not start with /
			endpoints: { 'rss.xml': 'rss.xml.ts' }
		})
	})

	test('needs pages or resolve in a site definition', async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), 'orga-build-empty-'))
		try {
			await fs.writeFile(
				path.join(base, 'orga.site.js'),
				'export default { views: {} }\n'
			)
			await assert.rejects(
				loadSiteDefinition(base),
				/must default-export defineSite\(\{ pages: \{ \.\.\. \} \}\)/
			)
		} finally {
			await fs.rm(base, { recursive: true, force: true })
		}
	})
})
