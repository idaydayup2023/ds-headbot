// PEER-PIN-001 闸一测谱：配对相符/不符/缺表/连续两缺 四态＋混装回归（0.4.3×alpha.3 须拒）
// ＋非法表/篡改/面不可读 fail-closed 腿＋纯函数单测。全程不触网、不碰真运行面：
// 六面、current 链接、候选 tgz 全部盘上真件桩在 mkdtemp，tar 走真 /usr/bin/tar。
// 榫值口径＝六面实载（ds-headbot 0.4.32 × ds-bot 0.4.3 × dsh 0.2.2-rc.5），测谱用同形制版本号。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { performHeadbotUpdate } from '../lib/release-updater.js'
import { evaluatePairing, parsePairingTable, readLoadedBotVersions, readLoadedDshVersion, satisfies } from '../lib/pairing.js'

const TARGET = '0.4.7'
const INSTALLED_HEADBOT = '0.4.6'
const TEAMS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon']
const GOOD_TABLE = { schema: 'ds-headbot-pairing/1', 'ds-headbot': TARGET, 'ds-bot': '0.4.3', dsh: '0.2.2-rc.5' }

async function buildReleaseFixture(t, options = {}) {
  // 注意：table: undefined 必须真表"缺表"，不能触发解构默认值——缺表腿与带表腿的开关在此。
  const { teamVersions = {}, dshDir = '0.2.2-rc.5' } = options
  const table = 'table' in options ? options.table : GOOD_TABLE
  const root = await mkdtemp(path.join(tmpdir(), 'peer-pin-001-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const parentHome = path.join(root, 'dsh')
  const managerRoot = path.join(parentHome, 'headbot')
  const profileDir = path.join(parentHome, 'profiles/web')
  const installedPackage = path.join(profileDir, 'node_modules/ds-headbot')
  const appRoot = path.join(root, 'DeepSeekHarness')
  const currentRoot = path.join(appRoot, 'current')
  const sourceRoot = path.join(root, 'archive-root')

  await mkdir(installedPackage, { recursive: true })
  await writeFile(path.join(installedPackage, 'package.json'), JSON.stringify({ name: 'ds-headbot', version: INSTALLED_HEADBOT }))
  await writeFile(path.join(installedPackage, 'index.js'), 'export {}\n')
  const writeBot = async (home, version) => {
    const dir = path.join(home, 'profiles/web/node_modules/ds-bot')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'ds-bot', version }))
  }
  await writeBot(parentHome, teamVersions.controller ?? '0.4.3')
  for (const id of TEAMS) await writeBot(path.join(managerRoot, 'teams', id, 'home'), teamVersions[id] ?? '0.4.3')

  await mkdir(path.join(appRoot, 'versions', dshDir), { recursive: true })
  await symlink(path.join('versions', dshDir), currentRoot)

  await mkdir(sourceRoot, { recursive: true })
  await writeFile(path.join(sourceRoot, 'package.json'), JSON.stringify({ name: 'ds-headbot', version: TARGET, scripts: { test: 'node --test' } }))
  await writeFile(path.join(sourceRoot, 'index.js'), 'export {}\n')
  if (table !== undefined) {
    const text = typeof table === 'string' ? table : JSON.stringify(table, null, 2)
    await writeFile(path.join(sourceRoot, 'pairing.json'), text)
  }
  const sourceTar = path.join(root, 'source.tar.gz')
  execFileSync('/usr/bin/tar', ['-czf', sourceTar, '-C', root, 'archive-root'])
  const sourceBytes = await readFile(sourceTar)

  const addCalls = []
  const frames = []
  const logger = { info: line => frames.push(line), warn: line => frames.push(line), error: line => frames.push(line) }
  const runCommand = async (command, args, options = {}) => {
    if (command === '/usr/bin/tar') return { stdout: execFileSync(command, args, { cwd: options.cwd }).toString(), stderr: '' }
    if (args[0] === '--check') return { stdout: '', stderr: '' }
    if (args[0] === 'pack') {
      // 真 tgz 形态：package/ 前缀，配对表随源目录在场即入包（对齐 files[] 白名单语义）。
      const manifest = JSON.parse(await readFile(path.join(options.cwd, 'package.json'), 'utf8'))
      const destination = args[args.indexOf('--pack-destination') + 1]
      const stage = path.join(root, `pack-stage-${manifest.version}-${addCalls.length}-${Math.random().toString(36).slice(2)}`)
      await mkdir(path.join(stage, 'package'), { recursive: true })
      await writeFile(path.join(stage, 'package/package.json'), JSON.stringify({ name: 'ds-headbot', version: manifest.version }))
      await writeFile(path.join(stage, 'package/index.js'), 'export {}\n')
      try {
        await writeFile(path.join(stage, 'package/pairing.json'), await readFile(path.join(options.cwd, 'pairing.json')))
      } catch (error) { if (error.code !== 'ENOENT') throw error }
      await mkdir(destination, { recursive: true })
      execFileSync('/usr/bin/tar', ['-czf', path.join(destination, `ds-headbot-${manifest.version}.tgz`), '-C', stage, 'package'])
      await rm(stage, { recursive: true, force: true })
      return { stdout: '', stderr: '' }
    }
    if (args.includes('add')) {
      addCalls.push(args)
      const version = /ds-headbot-(.+)\.tgz$/.exec(args.at(-1))?.[1] ?? INSTALLED_HEADBOT
      await writeFile(path.join(installedPackage, 'package.json'), JSON.stringify({ name: 'ds-headbot', version }))
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`)
  }
  const fetchImpl = async () => ({ ok: true, status: 200, async arrayBuffer() { return sourceBytes } })
  const config = {
    targetVersion: TARGET, tag: `v${TARGET}`, parentHome, managerRoot, profile: 'web',
    dshCommand: 'dsh', pnpmCommand: 'pnpm', parentPort: 3080,
    teamIds: TEAMS, botPackage: 'ds-bot', currentRoot, appRoot, logger,
  }
  const readGateState = async () => JSON.parse(await readFile(path.join(managerRoot, 'headbot-pairing-state.json'), 'utf8'))
  const readUpdateState = async () => JSON.parse(await readFile(path.join(managerRoot, 'headbot-update-state.json'), 'utf8'))
  return { config, deps: { fetchImpl, runCommand }, addCalls, frames, readGateState, readUpdateState, root, sourceRoot }
}

test('PEER-PIN-001 ①配对相符：六面全 0.4.3×dsh rc.5＝榫，放行激活且缺拍归零', async t => {
  const f = await buildReleaseFixture(t)
  const result = await performHeadbotUpdate(f.config, f.deps)
  assert.equal(result.state, 'restart-required', '无 restart 配置时按既有腿停在建包完成、激活前……plugin add 已发生，等待重启')
  assert.equal(f.addCalls.length, 1, '闸一放行＝恰一次 plugin add')
  const gate = await f.readGateState()
  assert.equal(gate.decision, 'pass')
  assert.equal(gate.missingStreak, 0, '真表在场＝缺拍账必须归零')
  assert.ok(f.frames.some(line => line.includes('PEER-PIN-001 pairing-gate PASS')), 'PASS 告警帧必须落 server.log 通道')
  assert.ok(f.frames.find(line => line.includes('PASS')).includes('epsilon=0.4.3'), '帧内须列六面读数')
})

test('PEER-PIN-001 ②不符：一面 ds-bot=0.3.10（alpha.3 案真身形制）→拒激活、零 plugin add', async t => {
  const f = await buildReleaseFixture(t, { teamVersions: { epsilon: '0.3.10' } })
  await assert.rejects(performHeadbotUpdate(f.config, f.deps), /PEER-PIN-001/)
  assert.equal(f.addCalls.length, 0, '混装面绝不允许激活')
  const error = await performHeadbotUpdate(f.config, f.deps).then(() => null, reason => reason)
  assert.match(error.message, /epsilon=0\.3\.10/, '失败话术须点名受灾面与读数')
  assert.match(error.message, /宁滞不炸/)
  const update = await f.readUpdateState()
  assert.equal(update.state, 'failed')
  assert.equal(update.targetVersion, TARGET)
  const gate = await f.readGateState()
  assert.equal(gate.decision, 'reject-mismatch')
  assert.ok(f.frames.some(line => line.includes('PEER-PIN-001 pairing-gate REJECT')), 'REJECT 告警帧必须落盘')
})

test('PEER-PIN-001 ③缺表首拍：降级告警放行并记缺拍 1', async t => {
  const f = await buildReleaseFixture(t, { table: undefined })
  const result = await performHeadbotUpdate(f.config, f.deps)
  assert.equal(result.state, 'restart-required', '缺表首拍＝兼容存量旧包，不阻断')
  assert.equal(f.addCalls.length, 1)
  assert.equal((await f.readGateState()).missingStreak, 1)
  assert.ok(f.frames.some(line => line.includes('WARN-MISSING') && line.includes('streak=1')))
})

test('PEER-PIN-001 ④连续两拍缺表→阻断；随后真表恢复即归零', async t => {
  const f = await buildReleaseFixture(t, { table: undefined })
  await performHeadbotUpdate(f.config, f.deps) // 首拍缺表放行
  await assert.rejects(performHeadbotUpdate(f.config, f.deps), /连续两拍/)
  assert.equal(f.addCalls.length, 1, '第二拍绝不允许激活')
  let gate = await f.readGateState()
  assert.equal(gate.decision, 'reject-missing')
  assert.equal(gate.missingStreak, 2)
  // 带表发布恢复：同一状态文件下缺拍必须归零，不背历史包袱
  await writeFile(path.join(f.sourceRoot, 'pairing.json'), JSON.stringify(GOOD_TABLE))
  const sourceTar = path.join(f.root, 'source.tar.gz')
  execFileSync('/usr/bin/tar', ['-czf', sourceTar, '-C', f.root, 'archive-root'])
  const sourceBytes = await readFile(sourceTar)
  const refetch = { fetchImpl: async () => ({ ok: true, status: 200, async arrayBuffer() { return sourceBytes } }), runCommand: f.deps.runCommand }
  await performHeadbotUpdate(f.config, refetch)
  gate = await f.readGateState()
  assert.equal(gate.decision, 'pass')
  assert.equal(gate.missingStreak, 0, '缺拍计数不背历史包袱：真表一拍即清')
})

test('PEER-PIN-001 ⑤混装回归：ds-bot 0.4.3 全对但内核 current=0.2.3-alpha.3 →榫外拒激活', async t => {
  const f = await buildReleaseFixture(t, { dshDir: '0.2.3-alpha.3' })
  await assert.rejects(performHeadbotUpdate(f.config, f.deps), /PEER-PIN-001/)
  assert.equal(f.addCalls.length, 0)
  const gate = await f.readGateState()
  assert.match(gate.detail, /dsh 面=0\.2\.3-alpha\.3/)
})

test('PEER-PIN-001 ⑥非法表 fail-closed：坏 JSON/缺字段/自我榫不符一律拒绝，不走缺表降级', async t => {
  const broken = await buildReleaseFixture(t, { table: '{oops' })
  await assert.rejects(performHeadbotUpdate(broken.config, broken.deps), /不是合法 JSON/)
  assert.equal(broken.addCalls.length, 0)

  const missingField = await buildReleaseFixture(t, { table: { 'ds-headbot': TARGET, 'ds-bot': '0.4.3' } })
  await assert.rejects(performHeadbotUpdate(missingField.config, missingField.deps), /缺字段 dsh/)
  assert.equal(missingField.addCalls.length, 0)

  const tampered = await buildReleaseFixture(t, { table: { ...GOOD_TABLE, 'ds-headbot': '0.4.6' } })
  await assert.rejects(performHeadbotUpdate(tampered.config, tampered.deps), /ds-headbot=0\.4\.6 与待激活目标 0\.4\.7 不符/)
  assert.equal(tampered.addCalls.length, 0, '表与目标不符＝错包/篡改面，绝不允许激活')
})

test('PEER-PIN-001 ⑦面不可读 fail-closed：队 manifest 缺失计为面失败而非跳过', async t => {
  const f = await buildReleaseFixture(t)
  await rm(path.join(f.config.managerRoot, 'teams', 'delta', 'home', 'profiles/web/node_modules/ds-bot/package.json'))
  await assert.rejects(performHeadbotUpdate(f.config, f.deps), /面 delta 不可读/)
  assert.equal(f.addCalls.length, 0)
})

test('PEER-PIN-001 ⑧纯函数：榫值 exact、区间语义与预排序（0.2.3-alpha.3 vs rc.5）', () => {
  assert.equal(satisfies('0.4.3', '0.4.3'), true)
  assert.equal(satisfies('0.4.3+build.9', '0.4.3'), true, 'build 元数据不参与版号比对')
  assert.equal(satisfies('0.3.10', '0.4.3'), false)
  assert.equal(satisfies('0.2.3-alpha.3', '0.2.2-rc.5'), false, 'exact 榫必须把 alpha 内核挡在门外')
  assert.equal(satisfies('0.2.3-alpha.3', '>=0.2.2-rc.5 <0.3.0'), true, '区间形制挡不住上界前的预发布——这正是榫值用 exact 的理由（落档注记）')
  assert.equal(satisfies('0.2.2', '0.2.2-rc.5'), false, '正式 0.2.2 与 rc.5 是两个榫：预发布序不能想当然')
  assert.equal(satisfies('0.2.2-rc.6', '>=0.2.2-rc.5 <0.2.3'), true)
  assert.equal(satisfies('0.3.0', '>=0.2.2-rc.5 <0.3.0'), false)
  assert.equal(satisfies('0.2.3-alpha.3', '>=0.2.2-rc.5 <0.3'), false, '约束边界必须是完整三段版号：两段 partial 语法在本闸形制里非法')
  assert.equal(parsePairingTable(JSON.stringify({ 'ds-headbot': TARGET, 'ds-bot': '0.4.3', dsh: '>=0.2.2-rc.5 <0.3' })).valid, false, '落表校验同谱：partial 边界直接拒收')
  assert.equal(satisfies('bogus', '0.4.3'), false)
  assert.equal(parsePairingTable(JSON.stringify(GOOD_TABLE)).valid, true)
  assert.equal(parsePairingTable('[]').valid, false)
  assert.match(parsePairingTable(JSON.stringify({ 'ds-headbot': TARGET, 'ds-bot': '0.4.3', dsh: 'nope' })).reason, /dsh 含非法约束/)
  const verdict = evaluatePairing({
    table: GOOD_TABLE, targetVersion: TARGET,
    botFaces: [{ label: 'controller', version: '0.4.3' }, { label: 'bad', version: '0.4.2' }],
    dsh: { version: '0.2.2-rc.5' },
  })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.failures.length, 1)
  assert.match(verdict.failures[0], /bad=0\.4\.2/)
})

test('PEER-PIN-001 ⑨读盘件：六面 manifest 与 current 链接的实载读数', async t => {
  const f = await buildReleaseFixture(t, { teamVersions: { gamma: '0.4.2' } })
  const faces = await readLoadedBotVersions({
    parentHome: f.config.parentHome, managerRoot: f.config.managerRoot, profile: 'web', teamIds: TEAMS, botPackage: 'ds-bot',
  })
  assert.equal(faces.length, 6, '六面＝controller＋五队，一枚不能少')
  assert.deepEqual(Object.fromEntries(faces.map(face => [face.label, face.version])), { controller: '0.4.3', ...Object.fromEntries(TEAMS.map(id => [id, id === 'gamma' ? '0.4.2' : '0.4.3'])) })
  const dsh = await readLoadedDshVersion({ currentRoot: f.config.currentRoot })
  assert.equal(dsh.version, '0.2.2-rc.5')
  const broken = await readLoadedDshVersion({ currentRoot: path.join(f.config.appRoot, 'nope') })
  assert.match(broken.error, /current 链接缺失/)
})
