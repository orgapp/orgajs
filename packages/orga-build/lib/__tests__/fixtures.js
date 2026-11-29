/** @import { ResolvedSite, SiteProvider } from '../site.js' */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * A site with a `'use client'` component used from org pages: `/` hydrates it
 * on load, `/docs` when visible (plus a `memo()` export), and `/plain` has no
 * island. `/page` is a whole-page island.
 * @param {string} dir
 */
export async function writeIslandFixture(dir) {
	await fs.mkdir(path.join(dir, 'docs'), { recursive: true })
	await fs.writeFile(
		path.join(dir, '_components.tsx'),
		`'use client'
import { memo, useId } from 'react'
import { useCounter } from './_hooks'

export function Counter({ start }: { start: number }) {
	const [count, setCount] = useCounter(start)
	return (
		<button id={useId()} onClick={() => setCount(count + 1)}>
			{count}
		</button>
	)
}

export const MemoCounter = memo(Counter)
`
	)
	await fs.writeFile(
		path.join(dir, 'index.org'),
		'#+title: Home\n\n#+jsx: <Counter start={1} />\n'
	)
	await fs.writeFile(
		path.join(dir, 'docs', 'index.org'),
		'#+title: Docs\n\n#+jsx: <Counter start={2} client="visible" />\n\n#+jsx: <MemoCounter start={3} meta={{ children: ["a"], skipped: undefined }} />\n\n[[../pic.png]]\n'
	)
	// Larger than Vite's inline limit, so it is emitted as a file.
	await fs.writeFile(path.join(dir, 'pic.png'), Buffer.alloc(8192, 1))
	// A hook imported from one 'use client' module into another must stay a hook.
	await fs.writeFile(
		path.join(dir, '_hooks.tsx'),
		`'use client'
import { useState } from 'react'

export function useCounter(start: number) {
	return useState(start)
}
`
	)
	await fs.writeFile(path.join(dir, 'plain.org'), '#+title: Plain\n\nText.\n')
	await fs.writeFile(
		path.join(dir, 'page.tsx'),
		`'use client'
export const title = 'Page'
export default function Page() {
	return <button onClick={() => alert('hi')}>page</button>
}
`
	)
}

/**
 * A provider that mounts org files at routes their paths do not mirror. A
 * class, so its methods depend on being called on the provider.
 */
export class MountedProvider {
	/** @type {'custom'} */
	mode = 'custom'
	/** @type {SiteProvider['resolveLinkSync']} */
	resolveLinkSync = this.resolveLink
	/**
	 * @param {string} dir
	 * @param {Record<string, string>} routes - Slug to file, relative to `dir`
	 */
	constructor(dir, routes) {
		/** @type {string[]} */
		this.watchDirs = [dir]
		/** @type {ResolvedSite['pages']} */
		this.pages = Object.fromEntries(
			Object.entries(routes).map(([slug, file]) => [
				slug,
				{ dataPath: path.join(dir, file), data: {} }
			])
		)
		/** @type {Map<string, string>} */
		this.slugs = new Map(
			Object.entries(this.pages).map(([slug, page]) => [page.dataPath, slug])
		)
	}

	/** @returns {Promise<ResolvedSite>} */
	async resolve() {
		return {
			pages: this.pages,
			endpoints: {},
			layouts: {},
			components: null,
			entries: []
		}
	}

	invalidate() {}

	/**
	 * @param {string} filePath
	 * @param {string} href
	 */
	resolveLink(filePath, href) {
		const target = path.resolve(path.dirname(filePath), decodeURI(href))
		return this.slugs.get(target) ?? null
	}
}

/**
 * Silences Vite, for `build` and `serve`, which take no `logLevel`.
 * @type {import('vite').Plugin}
 */
export const quiet = { name: 'quiet', config: () => ({ logLevel: 'silent' }) }

/**
 * A plugin that keeps what Vite logs, instead of printing it, in `messages`.
 * @returns {import('vite').Plugin & { messages: string[] }}
 */
export function recordLogs() {
	/** @type {string[]} */
	const messages = []
	const record = (/** @type {string} */ message) => {
		messages.push(message)
	}
	return {
		name: 'record-logs',
		messages,
		config: () => ({
			customLogger: {
				info: record,
				warn: record,
				warnOnce: record,
				error: record,
				clearScreen() {},
				hasErrorLogged: () => false,
				hasWarned: false
			}
		})
	}
}

/**
 * Every file and folder under `dir`, relative and sorted.
 * @param {string} dir
 */
export async function listFiles(dir) {
	return (await fs.readdir(dir, { recursive: true })).sort()
}

/** An island component, for `_components.tsx`. */
export const counterComponent = `'use client'
import { useState } from 'react'

export function Counter({ start }: { start: number }) {
	const [count, setCount] = useState(start)
	return <button onClick={() => setCount(count + 1)}>{count}</button>
}
`

/**
 * Content and a project root in a fresh temporary folder, apart from each
 * other and from any `node_modules`, as `.org` files on their own are.
 * @param {Record<string, string | Buffer>} files - Content by relative path
 */
export async function writeZeroDepFixture(files) {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'orga-build-'))
	const content = path.join(base, 'content')
	const project = path.join(base, 'project')
	await fs.mkdir(content)
	await fs.mkdir(project)
	for (const [file, data] of Object.entries(files)) {
		await fs.writeFile(path.join(content, file), data)
	}
	return { base, content, project }
}

/**
 * A site defined apart from its content, in a fresh temporary folder, with
 * neither holding `node_modules`. `notes/*.org` mount at `/n/<name>` and
 * `deep/beta.org` at `/custom/nested/b`, which their folders do not mirror;
 * `/` is a view alone listing the `notes` collection, and `/feed.json` an
 * endpoint over it.
 */
export async function writeSiteFixture() {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'orga-build-site-'))
	const content = path.join(base, 'content')
	const site = path.join(base, 'site')
	/** @type {Record<string, string | Buffer>} */
	const files = {
		'content/notes/alpha.org':
			'#+title: Alpha\n#+image: ./cover.png\n\n[[../deep/beta.org::#details][beta]] and [[./missing.org][missing]]\n',
		// Larger than Vite's inline limit, so it is emitted as a file.
		'content/notes/cover.png': Buffer.alloc(8192, 1),
		'content/notes/draft.org': '#+title: Draft\n#+draft: t\n\nnot yet\n',
		'content/notes/_fragment.org': 'left out of scans\n',
		'content/deep/beta.org':
			'#+title: Beta\n#+layout: standalone\n\n* Details\n\n[[../notes/alpha.org][alpha]]\n',
		'site/index.html':
			'<!doctype html><html><head><title>%orga.title%</title><meta property="og:image" content="%orga.image%"></head><body><div id="root"></div></body></html>',
		// TypeScript importing orga-build, which it has no install of, and a
		// relative helper.
		'site/orga.site.ts': `import { defineSite } from 'orga-build'
import { countWords } from './lib/words'

type Doc = { relativePath: string; slug: string; source: string }

export default defineSite({
	views: {
		default: 'views/Post.tsx',
		standalone: 'views/Standalone.tsx'
	},
	async resolve(ctx) {
		const notes = await ctx.scan('notes/*.org', {
			extend: (doc: Doc) => ({ words: countWords(doc.source) })
		})
		const beta = await ctx.scanOne('deep/beta.org')
		const hidden = await ctx.scanOne('deep/beta.org', { filter: () => false })
		if (hidden) throw new Error('scanOne ignored filter')
		return {
			pages: [
				{ route: '/', view: 'views/Home.tsx', data: { title: 'Home' } },
				...notes.map((org: Doc) => ({ route: '/n/' + org.slug, org })),
				{ route: '/custom/nested/b/', org: beta, data: { image: '../notes/cover.png' } }
			],
			endpoints: [{ route: '/feed.json', module: 'feed.json.ts' }],
			collections: { notes: [...notes, beta] }
		}
	}
})
`,
		'site/lib/words.ts':
			'export const countWords = (text: string): number => text.split(/\\s+/).filter(Boolean).length\n',
		'site/views/Root.tsx': `import './root.css'

export function RootLayout({ children }) {
	return <div className="root">{children}</div>
}
`,
		'site/views/root.css': '.root { color: rebeccapurple; }\n',
		'site/views/Post.tsx': `import { RootLayout } from './Root'

export default function Post({ title, slug, entry, children }) {
	return (
		<RootLayout>
			<article data-view="post" data-slug={slug} data-entry={entry.slug}>
				<h1>{title}</h1>
				{children}
			</article>
		</RootLayout>
	)
}
`,
		'site/views/Standalone.tsx': `export default function Standalone({ headings = [], children }) {
	return (
		<section data-view="standalone">
			<nav>{headings.map((h) => <a key={h.id} href={'#' + h.id}>{h.text}</a>)}</nav>
			{children}
		</section>
	)
}
`,
		'site/views/Home.tsx': `import { getCollection } from 'orga-build:content'
import { RootLayout } from './Root'

export default function Home({ title }) {
	return (
		<RootLayout>
			<h1>{title}</h1>
			<ul>
				{getCollection('notes').map((e) => (
					<li key={e.slug}>
						<a href={e.slug}>{String(e.data.title)}</a>
						<span>{String(e.extra.words)} words</span>
						{e.data.image ? <img src={String(e.data.image)} /> : null}
					</li>
				))}
			</ul>
		</RootLayout>
	)
}
`,
		'site/feed.json.ts': `import { getCollection } from 'orga-build:content'

export function GET() {
	return new Response(JSON.stringify(getCollection('notes', (e) => e.id !== 'b').map((e) => [e.slug, e.data.image])))
}
`
	}
	for (const [file, data] of Object.entries(files)) {
		await fs.mkdir(path.dirname(path.join(base, file)), { recursive: true })
		await fs.writeFile(path.join(base, file), data)
	}
	return { base, content, site }
}

/**
 * A site defined by its `pages` and `endpoints` maps alone, apart from its
 * content, in a fresh temporary folder. `intro.org` is at `/` and at
 * `/writing`; the files under `writing/` at `/writing/{slug}`, the `writing`
 * collection, less a `#+lang: zh` file unless drafts are on; each project
 * folder's `index.org` at `/projects/{slug}` and its other files at
 * `/{path}`; `about.org` is a draft; `/list` is a view alone and
 * `/feed.json` an endpoint.
 */
export async function writeRouteMapFixture() {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'orga-build-map-'))
	const content = path.join(base, 'content')
	const site = path.join(base, 'site')
	/** @type {Record<string, string>} */
	const files = {
		'content/intro.org':
			'#+title: Intro\n\nhello, [[file:writing/portal/index.org][portal]]\n',
		'content/about.org': '#+title: About\n#+draft: t\n\nnot yet\n',
		'content/writing/portal/index.org':
			'#+title: Portal\n\n[[file:../../projects/redline/privacy.org][privacy]] and [[file:../../intro.org][intro]] and [[file:../renamed.org][renamed]]\n',
		'content/writing/renamed.org':
			'#+title: Renamed\n#+slug: new-name\n\nmoved\n',
		'content/writing/zh.org': '#+title: Chinese\n#+lang: zh\n\nni hao\n',
		'content/writing/wip.org': '#+title: Wip\n#+draft: t\n\nsoon\n',
		'content/projects/redline/index.org': '#+title: Redline\n\na project\n',
		'content/projects/redline/privacy.org':
			'#+title: Privacy\n\nnothing kept\n',
		'site/index.html':
			'<!doctype html><html><head><title>%orga.title%</title></head><body><div id="root"></div></body></html>',
		'site/orga.site.ts': `import { defineSite } from 'orga-build'

export default defineSite({
	views: { home: 'views/Home.tsx', page: 'views/Page.tsx' },
	pages: {
		'/': { view: 'home', org: 'intro.org', data: { title: 'Home' } },
		'/writing': { view: 'home', org: 'intro.org' },
		'/about': { view: 'page', org: 'about.org' },
		'/list': { view: 'home', data: { title: 'List' } },
		'/writing/{slug}': {
			view: 'page',
			org: 'writing/**/*.org',
			collection: 'writing',
			extend: (doc) => ({ words: doc.source.split(/\\s+/).filter(Boolean).length }),
			filter: (doc, ctx) => ctx.drafts || doc.data.lang !== 'zh'
		},
		'/projects/{slug}': { view: 'page', org: 'projects/*/index.org', collection: 'projects' },
		'/{path}': { view: 'page', org: 'projects/*/*.org', exclude: ['**/index.org'] }
	},
	endpoints: { '/feed.json': 'feed.json.ts' }
})
`,
		'site/views/Home.tsx': `import { getCollection } from 'orga-build:content'

export default function Home({ title, children }) {
	return (
		<main data-view="home">
			<h1>{title}</h1>
			{children}
			<ul>
				{getCollection('writing').map((e) => (
					<li key={e.slug}>
						<a href={e.slug}>{String(e.data.title)}</a> <i>{String(e.extra.words)}</i>
					</li>
				))}
			</ul>
		</main>
	)
}
`,
		'site/views/Page.tsx': `export default function Page({ title, slug, children }) {
	return (
		<article data-view="page" data-slug={slug}>
			<h1>{title}</h1>
			{children}
		</article>
	)
}
`,
		'site/feed.json.ts': `import { getCollection } from 'orga-build:content'

export function GET() {
	return new Response(
		JSON.stringify({
			writing: getCollection('writing').map((e) => e.slug),
			projects: getCollection('projects').map((e) => e.slug)
		})
	)
}
`
	}
	for (const [file, data] of Object.entries(files)) {
		await fs.mkdir(path.dirname(path.join(base, file)), { recursive: true })
		await fs.writeFile(path.join(base, file), data)
	}
	return { base, content, site }
}

/**
 * A page whose headings carry markup, a TODO keyword, priority and tags, a
 * `CUSTOM_ID` and a repeated title, and a layout printing its `headings`.
 */
export const headingsFixture = {
	org: `#+title: Headings

* TODO [#A] Hello *bold* [[https://example.com][link]] :tag:
* Custom
:PROPERTIES:
:CUSTOM_ID: cid
:END:
** Same
** Same
`,
	layout: `export default function Layout({ headings, children }) {
	return <main><pre id="headings">{JSON.stringify(headings)}</pre>{children}</main>
}
`,
	expected: [
		{ level: 1, id: 'hello-bold-link', text: 'Hello bold link' },
		{ level: 1, id: 'cid', text: 'Custom' },
		{ level: 2, id: 'same', text: 'Same' },
		{ level: 2, id: 'same-1', text: 'Same' }
	]
}

/**
 * The `headings` the layout of `headingsFixture` printed into `html`, after
 * checking each one's `id` is on a rendered heading.
 * @param {string} html
 * @returns {unknown}
 */
export function readHeadings(html) {
	const json = html.match(/<pre id="headings">([^<]*)<\/pre>/)?.[1]
	if (json === undefined) throw new Error(`no headings in:\n${html}`)
	const headings = JSON.parse(
		json
			.replaceAll('&quot;', '"')
			.replaceAll('&#x27;', "'")
			.replaceAll('&lt;', '<')
			.replaceAll('&gt;', '>')
			.replaceAll('&amp;', '&')
	)
	for (const { level, id } of headings) {
		if (!html.includes(`<h${level} id="${id}"`)) {
			throw new Error(`no <h${level} id="${id}"> in:\n${html}`)
		}
	}
	return headings
}
