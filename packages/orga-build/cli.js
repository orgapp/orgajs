#!/usr/bin/env node

import path from 'node:path'
import { argv } from 'node:process'
import { parseArgs } from 'node:util'
import { build } from './lib/build.js'
import { loadConfig } from './lib/config.js'
import { serve } from './lib/serve.js'
import { buildSite, serveSite } from './lib/site-command.js'

const { values, positionals } = parseArgs({
	args: argv.slice(2),
	options: {
		outDir: { type: 'string', short: 'o' },
		site: { type: 'string', short: 's' },
		'site-url': { type: 'string' },
		port: { type: 'string', short: 'p' },
		refresh: { type: 'boolean' }
	},
	allowPositionals: true
})

const dev = positionals.includes('dev')
const port = values.port === undefined ? 3000 : Number(values.port)
if (!Number.isInteger(port) || port < 0) {
	throw new Error(
		`orga-build: --port must be a port number, got "${values.port}"`
	)
}

if (values.site) {
	const options = {
		site: values.site,
		contentDir:
			positionals.find((arg) => arg !== 'dev' && arg !== 'build') ?? '.',
		outDir: values.outDir,
		siteUrl: values['site-url'],
		refresh: values.refresh
	}
	await (dev ? serveSite({ ...options, port }) : buildSite(options))
} else {
	const { config, projectRoot } = await loadConfig(
		'orga.config.js',
		'orga.config.mjs'
	)
	if (values.outDir) config.outDir = path.resolve(values.outDir)
	if (values['site-url']) config.site = values['site-url']

	await (dev ? serve(config, port, projectRoot) : build(config, projectRoot))
}
