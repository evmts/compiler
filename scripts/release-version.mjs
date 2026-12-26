// Changesets owns the version. Keep the two tested onboarding references in sync.
import { readFileSync, writeFileSync } from 'node:fs'

const { name, version } = JSON.parse(readFileSync('libs/compiler/package.json', 'utf8'))
for (const path of ['README.md', 'skills/tevm-compiler/SKILL.md']) {
	const text = readFileSync(path, 'utf8')
	const marker = `\`${name}\` `
	const pos = text.indexOf(marker)
	if (pos < 0 || !/^\d+\.\d+\.\d+/.test(text.slice(pos + marker.length)))
		throw new Error(`Unknown release marker in ${path}`)
	writeFileSync(
		path,
		text.slice(0, pos + marker.length) +
			text.slice(pos + marker.length).replace(/^\d+\.\d+\.\d+(?:-[\w.-]+)?/, version),
	)
}
