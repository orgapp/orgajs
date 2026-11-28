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
