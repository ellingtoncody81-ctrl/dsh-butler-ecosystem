/**
 * Plan Keeper manifest/resource tests — run with: node --test manifest.test.js
 * Verifies the bundle's display resources and packaging without a Harness.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.dirname(fileURLToPath(import.meta.url))
const read = rel => readFileSync(path.join(root, rel), 'utf8')

test('package.json declares the bundle patch and required exports', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name, '@local/plan-keeper')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  for (const key of ['.', './locale/*.json', './icon']) assert.ok(pkg.exports[key], `export ${key}`)
  assert.ok(pkg.peerDependencies['@deepseek-ai/dsh-tools'])
  assert.ok(pkg.peerDependencies['@deepseek-ai/dsh-storage-domain'])
})

test('every files entry exists on disk (linked install ships the directory)', () => {
  const pkg = JSON.parse(read('package.json'))
  for (const entry of pkg.files) {
    if (entry.includes('*')) {
      const dir = path.dirname(entry)
      const ext = path.extname(entry)
      const base = path.join(root, dir)
      assert.ok(existsSync(base), `dir ${dir}`)
      const matches = readdirSync(base).filter(f => f.endsWith(ext))
      assert.ok(matches.length > 0, `glob ${entry}`)
    } else {
      assert.ok(existsSync(path.join(root, entry)), `file ${entry}`)
    }
  }
})

test('runtime modules exist and logic.js stays dependency-free', () => {
  assert.ok(existsSync(path.join(root, 'index.js')))
  assert.ok(existsSync(path.join(root, 'logic.js')))
  const logic = read('logic.js')
  const imports = [...logic.matchAll(/from\s+'([^']+)'/g)].map(m => m[1])
  for (const spec of imports) {
    assert.ok(spec.startsWith('node:'), `logic.js must only import node: builtins, got ${spec}`)
  }
  const index = read('index.js')
  assert.match(index, /from '\.\/logic\.js'/)
  assert.doesNotMatch(index, /export default/)
})

test('locales carry non-empty meta titles and descriptions', () => {
  for (const locale of ['en', 'zh']) {
    const data = JSON.parse(read(`locale/${locale}.json`))
    assert.ok(data.meta.title.trim().length > 0, `${locale} title`)
    assert.ok(data.meta.description.trim().length > 20, `${locale} description`)
  }
})

test('icon is a 36x36 self-contained SVG without scripts or text', () => {
  const svg = read('icon.svg')
  assert.match(svg, /width="36"/)
  assert.match(svg, /height="36"/)
  assert.match(svg, /viewBox="0 0 36 36"/)
  assert.doesNotMatch(svg, /<script|<text|<image|foreignObject|<style/i)
})

test('patch inserts the plan-keeper row with the package name', () => {
  const patch = read('cordis.patch.yml')
  assert.match(patch, /id:\s*plan-keeper/)
  assert.match(patch, /name:\s*'@local\/plan-keeper'/)
})

test('README documents read-only vs execution commands and honest limits', () => {
  const readme = read('README.md')
  assert.match(readme, /\/keep read/)
  assert.match(readme, /\/keep project read/)
  assert.match(readme, /expectedRevision/)
})

test('only the workspace project-plan layer is exposed (session plans removed)', () => {
  const index = read('index.js')
  for (const tool of ['project_plan_write', 'project_plan_read', 'project_plan_update']) {
    assert.match(index, new RegExp(`name: '${tool}'`), `tool ${tool} present`)
  }
  assert.doesNotMatch(index, /name: 'plan_write'/)
  assert.doesNotMatch(index, /name: 'plan_read'/)
  assert.doesNotMatch(index, /name: 'plan-keeper:plan'/)
  assert.doesNotMatch(index, /renderPlanForPrompt|renderFullPlan|planValue\(/)
  const logic = read('logic.js')
  assert.doesNotMatch(logic, /export function renderPlanForPrompt/)
  assert.doesNotMatch(logic, /export function planValue/)
  assert.doesNotMatch(logic, /export function renderFullPlan/)
})