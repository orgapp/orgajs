import assert from 'node:assert'
import fs from 'node:fs/promises'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createBuilder } from 'vite'
import { orgaBuildPlugin } from '../plugin.js'
import { MountedProvider } from './fixtures.js'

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
})
