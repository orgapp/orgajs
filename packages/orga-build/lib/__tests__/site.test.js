import assert from 'node:assert'
import fs from 'node:fs/promises'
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
