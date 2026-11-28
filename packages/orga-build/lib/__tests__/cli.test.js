import assert from 'node:assert'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { resolveSiteSource } from '../site.js'
import { listFiles, writeSiteFixture } from './fixtures.js'

const execFileAsync = promisify(execFile)
const cli = fileURLToPath(new URL('../../cli.js', import.meta.url))

/**
 * Runs `orga-build` in `cwd`, with orga-build's cache under `cache`.
 * @param {string[]} args
 * @param {string} cwd
 * @param {string} cache
 */
function orgaBuild(args, cwd, cache) {
	return execFileAsync(process.execPath, [cli, ...args], {
		cwd,
		env: { ...process.env, XDG_CACHE_HOME: cache }
	})
}

/**
 * Commits everything in `dir`, a repository from the first commit on.
 * @param {string} dir
 */
async function commit(dir) {
	const git = (/** @type {string[]} */ ...args) =>
		execFileAsync('git', ['-C', dir, ...args])
	await git('init', '-q', '-b', 'main')
	await git('add', '-A')
	await git(
		'-c',
		'user.name=t',
		'-c',
		'user.email=t@example.com',
		'commit',
		'-qm',
		'site'
	)
	return (await git('rev-parse', 'HEAD')).stdout.trim()
}

/** @param {string} file */
const read = (file) => fs.readFile(file, 'utf-8')

describe('orga-build CLI', () => {
	test('builds content with a local --site, writing into neither folder', async () => {
		const { base, content, site } = await writeSiteFixture()
		const cache = path.join(base, 'xdg')
		try {
			const before = [await listFiles(content), await listFiles(site)]
			await orgaBuild(
				['build', 'content', '--site', 'site', '-o', 'out'],
				base,
				cache
			)
			const home = await read(path.join(base, 'out', 'index.html'))
			assert.ok(home.includes('<title>Home</title>'), home)
			assert.ok(home.includes('<a href="/n/alpha">Alpha</a>'), home)
			const alpha = await read(
				path.join(base, 'out', 'n', 'alpha', 'index.html')
			)
			assert.ok(alpha.includes('data-view="post"'), alpha)
			assert.deepEqual(
				[await listFiles(content), await listFiles(site)],
				before
			)
			// Vite's cache and the server bundle went to orga-build's cache.
			const [key] = await fs.readdir(path.join(cache, 'orga-build', 'cache'))
			assert.ok(key)

			// The output goes to `<cwd>/.out` without `-o`; `site` comes from the flag.
			await orgaBuild(
				['build', content, '-s', site, '--site-url', 'https://example.com'],
				base,
				cache
			)
			assert.ok(
				(await read(path.join(base, '.out', 'index.html'))).includes(
					'<title>Home</title>'
				)
			)
			assert.deepEqual(
				[await listFiles(content), await listFiles(site)],
				before
			)
		} finally {
			await fs.rm(base, { recursive: true, force: true })
		}
	})

	test('builds with a git --site, cloned once and fetched again on --refresh', async () => {
		const { base, content, site } = await writeSiteFixture()
		const cache = path.join(base, 'xdg')
		const out = path.join(base, 'out')
		const spec = `${pathToFileURL(site).href}#main`
		const edited = async () =>
			(await read(path.join(out, 'index.html'))).includes('<p>edited</p>')
		const home = path.join(site, 'views', 'Home.tsx')
		try {
			await commit(site)
			await orgaBuild(
				['build', content, '--site', spec, '-o', out],
				base,
				cache
			)
			assert.equal(await edited(), false)
			const sites = path.join(cache, 'orga-build', 'sites')
			const [clone] = await fs.readdir(sites)
			assert.match(clone, /^site-[0-9a-f]{12}$/)
			const shallow = await execFileAsync('git', [
				'-C',
				path.join(sites, clone),
				'rev-parse',
				'--is-shallow-repository'
			])
			assert.equal(shallow.stdout.trim(), 'true')

			await fs.writeFile(
				home,
				(await read(home)).replace(
					'<h1>{title}</h1>',
					'<h1>{title}</h1><p>edited</p>'
				)
			)
			await commit(site)
			await orgaBuild(
				['build', content, '--site', spec, '-o', out],
				base,
				cache
			)
			assert.equal(await edited(), false, 'the clone is reused')
			await orgaBuild(
				['build', content, '--site', spec, '-o', out, '--refresh'],
				base,
				cache
			)
			assert.equal(await edited(), true)
			assert.deepEqual(await fs.readdir(sites), [clone])
			// No package.json, so nothing was installed.
			await assert.rejects(fs.access(path.join(sites, clone, 'node_modules')))
		} finally {
			await fs.rm(base, { recursive: true, force: true })
		}
	})

	test('builds as before without --site', async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orga-build-cli-'))
		const cache = path.join(dir, 'xdg')
		try {
			await fs.writeFile(path.join(dir, 'index.org'), '#+title: Hello\n\nHi.\n')
			await orgaBuild([], dir, cache)
			assert.ok(
				(await read(path.join(dir, '.out', 'index.html'))).includes(
					'<title>Hello</title>'
				)
			)
			await orgaBuild(['-o', 'dist'], dir, cache)
			assert.ok(
				(await read(path.join(dir, 'dist', 'index.html'))).includes('Hi.')
			)
			await assert.rejects(fs.access(cache), 'orga-build cache left alone')
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
})

describe('resolveSiteSource', () => {
	/**
	 * A site repository with `files`, and orga-build's cache, in a fresh
	 * temporary folder; the cache is set for the test.
	 * @param {import('node:test').TestContext} t
	 * @param {Record<string, string>} files
	 */
	async function siteRepo(t, files) {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), 'orga-build-repo-'))
		const repo = path.join(base, 'repo')
		for (const [file, data] of Object.entries(files)) {
			await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true })
			await fs.writeFile(path.join(repo, file), data)
		}
		const previous = process.env.XDG_CACHE_HOME
		process.env.XDG_CACHE_HOME = path.join(base, 'xdg')
		t.after(async () => {
			if (previous === undefined) delete process.env.XDG_CACHE_HOME
			else process.env.XDG_CACHE_HOME = previous
			await fs.rm(base, { recursive: true, force: true })
		})
		return { repo, sha: await commit(repo), spec: pathToFileURL(repo).href }
	}

	test('uses a local folder as it is and rejects a missing one', async (t) => {
		const { repo } = await siteRepo(t, { 'orga.site.js': '' })
		assert.deepEqual(await resolveSiteSource(repo), {
			siteDir: repo,
			remote: false
		})
		await assert.rejects(
			resolveSiteSource(path.join(repo, 'missing')),
			/--site folder not found: .*missing/
		)
	})

	test('installs nothing for a site needing only orga-build and React', async (t) => {
		const { spec } = await siteRepo(t, {
			'package.json': JSON.stringify({
				dependencies: { react: '^19', 'react-dom': '^19' },
				devDependencies: { 'orga-build': '*' }
			})
		})
		const { siteDir, remote } = await resolveSiteSource(spec)
		assert.ok(remote)
		await assert.rejects(fs.access(path.join(siteDir, 'node_modules')))
	})

	test("installs a cloned site's dependencies once per commit", async (t) => {
		// Offline: a local package, and no audit.
		process.env.npm_config_audit = 'false'
		t.after(() => {
			delete process.env.npm_config_audit
		})
		const { repo, sha, spec } = await siteRepo(t, {
			'package.json': JSON.stringify({
				dependencies: { helper: 'file:./helper' }
			}),
			'helper/package.json': JSON.stringify({
				name: 'helper',
				version: '1.0.0'
			})
		})
		const { siteDir } = await resolveSiteSource(spec)
		const installed = path.join(siteDir, 'node_modules', 'helper')
		const stamp = path.join(siteDir, 'node_modules', '.orga-site-sha')
		await fs.access(installed)
		assert.equal(await read(stamp), sha)

		await fs.rm(installed, { recursive: true })
		await resolveSiteSource(spec)
		await assert.rejects(fs.access(installed), 'not installed again')

		await fs.writeFile(path.join(repo, 'README'), 'changed\n')
		const next = await commit(repo)
		await resolveSiteSource(spec, { refresh: true })
		await fs.access(installed)
		assert.equal(await read(stamp), next)
	})
})
