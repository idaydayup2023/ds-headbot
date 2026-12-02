// PEER-PIN-001 发布脚本：产配对表 pairing.json ＋效面 md5 期望表 pairing-hashes.json。
// Run on the controller host: node scripts/prepare-pairing.mjs [config.json]
// 在发布拍（打 tag / 出包之前）运行：读六面实载（controller＋teams.json 各队的
// node_modules/<botPackage>）与 DSH current 链接的内核版，全部一致才落表；任何一面
// 漂移即非零退出并列差异——榫以六面实载为准，禁写未来版。
// config 键（全部可缺省，缺省＝本机形制）：parentHome, headbotRoot, appRoot,
// profile='web', botPackage='ds-bot', teamIds（缺省读 headbotRoot/teams.json）,
// effectFiles（缺省 ds-bot 效面两枚）, dshVersion（缺省读 appRoot/current 链接）。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile, readlink, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_EFFECT_FILES = ['src/host/turns.js', 'src/host/tools.js']

function usage(message) {
  console.error(`prepare-pairing: ${message}`)
  process.exit(1)
}

const config = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : {}
const dataHome = config.parentHome ?? path.join(homedir(), 'Library', 'Application Support', 'DeepSeekHarness')
const headbotRoot = config.headbotRoot ?? path.join(dataHome, 'headbot')
const appRoot = config.appRoot ?? path.join(homedir(), 'Applications', 'DeepSeekHarness')
const profile = config.profile ?? 'web'
const botPackage = config.botPackage ?? 'ds-bot'
const effectFiles = config.effectFiles ?? DEFAULT_EFFECT_FILES

const packageJson = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'))
assert.equal(packageJson.name, 'ds-headbot', '发布脚本必须在 ds-headbot 仓库根运行')

let teamIds = config.teamIds
if (teamIds === undefined) {
  const teamsState = JSON.parse(await readFile(path.join(headbotRoot, 'teams.json'), 'utf8'))
  teamIds = (teamsState.teams ?? []).map(team => team.id)
}
if (!Array.isArray(teamIds)) usage('teamIds 必须是数组')

async function readFace(label, home) {
  const packageDir = path.join(home, 'profiles', profile, 'node_modules', botPackage)
  const manifest = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'))
  assert.equal(manifest.name, botPackage, `${label}：manifest name=${manifest.name} 非 ${botPackage}`)
  const files = {}
  for (const relative of effectFiles) {
    files[relative] = createHash('md5').update(await readFile(path.join(packageDir, relative))).digest('hex')
  }
  return { label, version: String(manifest.version), packageDir: await realpath(packageDir), files }
}

const faces = [await readFace('controller', dataHome)]
for (const id of teamIds) faces.push(await readFace(id, path.join(headbotRoot, 'teams', id, 'home')))

// 榫＝六面实载：任何一面版本或效面 md5 漂移都拒绝落表（宁缺勿错钉）。
for (const field of ['version']) {
  const distinct = [...new Set(faces.map(face => face[field]))]
  if (distinct.length !== 1) usage(`六面 ${field} 不一致：${faces.map(face => `${face.label}=${face[field]}`).join(', ')}`)
}
for (const relative of effectFiles) {
  const distinct = [...new Set(faces.map(face => face.files[relative]))]
  if (distinct.length !== 1) usage(`六面效面 ${relative} md5 不一致：${faces.map(face => `${face.label}=${face.files[relative]}`).join(', ')}`)
}

let dshVersion = config.dshVersion
if (!dshVersion) {
  const currentTarget = await readlink(path.join(appRoot, 'current'))
  dshVersion = path.basename(path.resolve(appRoot, currentTarget))
}
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(String(dshVersion))) usage(`无法从 current 链接读出 DSH 版本：${dshVersion}`)

const generatedAt = new Date().toISOString()
const pairing = {
  schema: 'ds-headbot-pairing/1',
  generatedAt,
  'ds-headbot': String(packageJson.version), // 自我榫：闸一核对 targetVersion
  'ds-bot': faces[0].version,                 // exact：以六面实载为榫，禁写未来版
  dsh: dshVersion,
}
const hashes = {
  schema: 'ds-headbot-pairing-hashes/1',
  generatedAt,
  botPackage,
  botVersion: faces[0].version,
  dshVersion,
  effectFiles,
  files: Object.fromEntries(effectFiles.map(relative => [relative, faces[0].files[relative]])),
  faces: Object.fromEntries(faces.map(face => [face.label, { version: face.version, files: face.files }])),
}

await writeFile(path.join(repoRoot, 'pairing.json'), `${JSON.stringify(pairing, null, 2)}\n`)
await writeFile(path.join(repoRoot, 'pairing-hashes.json'), `${JSON.stringify(hashes, null, 2)}\n`)
console.log(`pairing.json      ds-headbot=${pairing['ds-headbot']} ds-bot=${pairing['ds-bot']} dsh=${pairing.dsh}`)
console.log(`pairing-hashes    ${effectFiles.map(relative => `${relative}=${hashes.files[relative]}`).join(' ')}`)
console.log(`faces             ${faces.map(face => `${face.label}=${face.version}`).join(', ')}`)
