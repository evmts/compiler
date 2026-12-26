import { readFileSync, writeFileSync } from 'node:fs'

const { name, version } = JSON.parse(readFileSync('libs/compiler/package.json', 'utf8'))
const identity = /`@compiler\/compiler` \d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?/g
const updates = ['README.md', 'skills/tevm-compiler/SKILL.md'].map((file) => {
	const text = readFileSync(file, 'utf8')
	if (text.match(identity)?.length !== 1) throw new Error(`Expected one checkout package version in ${file}`)
	return [file, text.replace(identity, `\`${name}\` ${version}`)]
})
for (const [file, text] of updates) writeFileSync(file, text)
