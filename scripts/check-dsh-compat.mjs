import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Install released DSH components in disposable projects. Pin the complete DSH
// dependency/peer closure so an old host cannot silently borrow newer services.
const root = fileURLToPath(new URL('..', import.meta.url))
const scratch = await mkdtemp(path.join(process.env.RUNNER_TEMP || tmpdir(), 'anysearch-dsh-compat-'))
const registry = new Map()
async function metadata(name) {
  if (!registry.has(name)) registry.set(name, (async () => {
    const response = await fetch(`https://registry.npmjs.org/${name}`)
    assert.ok(response.ok, `Registry ${name}: ${response.status}`)
    return response.json()
  })())
  return registry.get(name)
}
function npm(args, cwd) {
  const options = { cwd, env: { ...process.env, npm_config_pack_destination: scratch }, encoding: 'utf8', timeout: 240_000, maxBuffer: 16 * 1024 * 1024 }
  return process.platform === 'win32'
    ? execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `npm.cmd ${args.join(' ')}`], options)
    : execFileSync('npm', args, options)
}
const catalog = await metadata('@deepseek-ai/dsh')
const matrix = JSON.parse(await readFile(new URL('./dsh-compat-versions.json', import.meta.url), 'utf8'))
const requested = process.argv.slice(2)
// Versions this fork already declares support for. Under `--published` every
// release on npm is probed, so a failure on a version that is not in this list
// is a heads-up about a newer host, not a regression that should redden the
// scheduled run.
const known = new Set(matrix.versions)
const isNewUnderProbe = version => requested[0] === '--published' && !known.has(version)
const versions = requested[0] === '--all' ? Object.keys(catalog.versions)
  : requested[0] === '--published' ? Object.keys(catalog.versions).filter(version => !matrix.unavailable[version])
  : requested.length ? requested : matrix.versions
assert.ok(versions.every(version => /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version)), 'Expected DSH versions')
const packageInfo = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
// Accept both array and package-keyed npm pack reports.
const packedReport = JSON.parse(npm(['pack', '--ignore-scripts', '--json'], root))
const [packed] = Array.isArray(packedReport) ? packedReport : Object.values(packedReport)
const archive = path.join(scratch, packed.filename)
const results = []
console.log(`Evidence: ${scratch}`)
for (const version of versions) {
  const dir = path.join(scratch, version)
  await mkdir(dir)
  let phase = 'resolve'
  try {
    assert.ok(catalog.versions[version], `Unpublished DSH ${version}`)
    const dependencies = { [packageInfo.name]: `file:${archive.replaceAll('\\', '/')}` }
    // Use the host's foundation too. Alpha DSH releases can require prerelease
    // Cordis/Schemastery and matching loader peers instead of npm's stable tags.
    for (const [name, range] of Object.entries(catalog.versions[version].dependencies ?? {})) {
      if (/^@deepseek-ai\/(?:cordis|schemastery|cosmokit)(?:-|$)/.test(name)) dependencies[name] = range
    }
    const pending = [...Object.keys(packageInfo.peerDependencies).filter(name => name.startsWith('@deepseek-ai/dsh-')), '@deepseek-ai/dsh-llm']
    while (pending.length) {
      const names = [...new Set(pending.splice(0))].filter(name => !dependencies[name])
      await Promise.all(names.map(async name => {
        const release = (await metadata(name)).versions[version]
        assert.ok(release, `${name}@${version} is not published`)
        dependencies[name] = version
        for (const dependency of Object.keys({ ...release.dependencies, ...release.peerDependencies })) {
          if (dependency.startsWith('@deepseek-ai/dsh-') && !dependencies[dependency]) pending.push(dependency)
        }
      }))
    }
    // 0.2.2 split the tool executor into its own plugin; the smoke composes a
    // complete host, so install it whenever the release publishes one. Older
    // hosts have no such package and need none.
    try {
      const executorRelease = (await metadata('@deepseek-ai/dsh-tool-executor-native')).versions[version]
      if (executorRelease) dependencies['@deepseek-ai/dsh-tool-executor-native'] = version
    } catch { /* registry miss: this host predates the split */ }
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }, null, 2))
    phase = 'install'
    // Prerelease hosts ship prerelease peers (`@deepseek-ai/cordis`, its loader
    // plugins) whose ranges npm only satisfies for the exact major.minor.patch
    // tuple. Those graphs are self-consistent, but npm's peer resolver reports
    // ERESOLVE for perfectly working installs, so prerelease hosts install with
    // peer validation relaxed; stable hosts keep the strict check that proves no
    // newer service is silently borrowed.
    const peerFlag = version.includes('-') ? '--legacy-peer-deps' : '--strict-peer-deps'
    await writeFile(path.join(dir, 'install.log'), npm(['install', '--ignore-scripts', peerFlag, '--no-audit', '--no-fund'], dir))
    phase = 'typecheck'
    await cp(path.join(root, 'src'), path.join(dir, 'src'), { recursive: true })
    await cp(path.join(root, 'tsconfig.json'), path.join(dir, 'tsconfig.json'))
    const types = execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json', '--noEmit'], {
      cwd: dir, encoding: 'utf8', timeout: 60_000,
    })
    await writeFile(path.join(dir, 'typecheck.log'), types)
    phase = 'runtime'
    await cp(path.join(root, 'scripts/dsh-compat-smoke.mjs'), path.join(dir, 'smoke.mjs'))
    const output = execFileSync(process.execPath, ['smoke.mjs'], { cwd: dir, encoding: 'utf8', timeout: 60_000 })
    await writeFile(path.join(dir, 'runtime.log'), output)
    results.push({ version, status: 'pass' })
    console.log(`PASS ${version}`)
  } catch (error) {
    const detail = `${error.message}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`
    await writeFile(path.join(dir, 'failure.log'), detail)
    results.push({ version, status: 'fail', phase, detail: detail.slice(0, 1500), known: !isNewUnderProbe(version) })
    console.log(`${isNewUnderProbe(version) ? 'NEW-FAIL' : 'FAIL'} ${version} (${phase}); see ${path.join(dir, 'failure.log')}`)
  }
  await writeFile(path.join(scratch, 'results.json'), JSON.stringify(results, null, 2))
}
// A probe of published releases must not fail the workflow just because upstream
// published a newer alpha the fork has not adopted yet; the evidence still
// lands in results.json and the uploaded artifact.
if (results.some(result => result.status === 'fail' && result.known !== false)) process.exitCode = 1
