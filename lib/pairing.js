// PEER-PIN-001 闸一：激活前 peer 版本配对校验（更新器侧主闸）。
// 背景（12-01 executor 对账终局，记忆 717b）：ds-bot 0.4.3 的 peerDependencies 全为 "*"
// （多数 optional，profile 的 pnpm-workspace.yaml autoInstallPeers:false 所以不入册），
// "*" 的解析发生在 dsh plugin add/update 调 pnpm 的当拍——一旦有非 optional 通道或带外
// 安装把 peer 拉进 profile，落哪一版由 registry 当时的 latest 决定，无版本钉。alpha.3
// 混装案（ds-bot@0.4.3 插件面 × 0.2.3-alpha.3 内核面，ctx.tools.schemas 一调必炸）就是
// 这类错配连救援链同崩的现场。闸一的职责：卡面「升级」激活拍（dsh plugin add 候选包）
// 之前，读发布件 tgz 内的 pairing.json 配对表，与六面实载（controller＋各队 profile 的
// ds-bot、DSH current 链接的内核版）比对；不符→拒绝激活＋告警帧，宁滞不炸。
// 形制细则（方案正本 12-02，元枢准）：缺表→降级告警不阻断并记缺拍；连续两拍缺表→阻断。
// 约束语法：空格分隔的比较符 token（>= <= > < == = 或裸版号），每个边界必须是完整三段
// 版号（可带预发布后缀）；partial 形如 <0.3 一律非法（compareRuntimeVersions 严格三段
// 谱，0.2.3-alpha.3 < 0.3 这类上界预发布洞也因此不可表达——榫值用 exact 规避，见测谱⑧）。
// 本模块只读盘、只写自己的审计状态文件，绝不写 profile/updates 之外的运行面。

import { mkdir, readFile, readlink, realpath, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { compareRuntimeVersions } from './runtime-updater.js'
import { warnLine, infoLine } from './observe.js'

// 与 manager/shared.js ID_PATTERN 同谱：team id 直接拼盘上路径，必须钉死字面形制。
const TEAM_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/
const BOT_NAME_PATTERN = /^[A-Za-z0-9@/._-]{1,80}$/
const PAIRING_MEMBER = 'package/pairing.json'
export const REQUIRED_FIELDS = ['ds-headbot', 'ds-bot', 'dsh']

function isValidVersion(value) {
  try { compareRuntimeVersions(String(value), '0.0.0'); return true } catch { return false }
}

export function satisfies(actual, constraint) {
  if (!isValidVersion(actual)) return false
  const tokens = String(constraint ?? '').trim().split(/\s+/).filter(Boolean)
  if (!tokens.length) return false
  return tokens.every(token => {
    const match = /^(>=|<=|>|<|==|=)?\s*(.+)$/.exec(token)
    const operator = match[1] ?? ''
    const bound = match[2]
    if (!bound || !isValidVersion(bound)) return false
    const order = compareRuntimeVersions(String(actual), bound)
    if (operator === '>') return order > 0
    if (operator === '>=') return order >= 0
    if (operator === '<') return order < 0
    if (operator === '<=') return order <= 0
    return order === 0 // 裸版号＝exact：榫值以六面实载为准，禁写未来版
  })
}

// pairing.json 的合法性与"存在"分开判：缺表走降级腿；有表但非法（JSON 坏、缺字段、
// 版号语法坏）＝篡改/腐坏面，fail-closed 拒绝，不享受缺表降级。
export function parsePairingTable(text) {
  let table
  try { table = JSON.parse(text) } catch (error) { return { valid: false, reason: `配对表不是合法 JSON：${error.message}` } }
  if (!table || typeof table !== 'object' || Array.isArray(table)) return { valid: false, reason: '配对表不是对象' }
  for (const field of REQUIRED_FIELDS) {
    const value = table[field]
    if (typeof value !== 'string' || !value.trim()) return { valid: false, reason: `配对表缺字段 ${field}` }
    if (field === 'ds-headbot') {
      if (!isValidVersion(value)) return { valid: false, reason: `配对表 ${field} 不是合法版号：${value}` }
    } else {
      const tokens = value.trim().split(/\s+/)
      if (!tokens.every(token => isValidVersion(token.replace(/^(>=|<=|>|<|==|=)\s*/, '')))) {
        return { valid: false, reason: `配对表 ${field} 含非法约束：${value}` }
      }
    }
  }
  return { valid: true, table }
}

// 六面实载：controller 面在 parentHome/profiles/<profile>/node_modules/<botPackage>，
// 队面在 managerRoot/teams/<id>/home 下同一 profile 结构（与 lifecycle.js 的
// verifyBotPackageVersion 同谱坐标）。读不到＝不确定＝计为面失败，宁滞不炸。
export async function readLoadedBotVersions({ parentHome, managerRoot, profile, teamIds, botPackage }) {
  const faces = []
  const readOne = async (label, home) => {
    const manifest = path.join(home, 'profiles', profile, 'node_modules', botPackage, 'package.json')
    try {
      const parsed = JSON.parse(await readFile(manifest, 'utf8'))
      if (parsed.name !== botPackage) return faces.push({ label, error: `manifest name=${parsed.name ?? '?'}` })
      if (typeof parsed.version !== 'string' || !parsed.version.trim()) return faces.push({ label, error: 'manifest 无 version 字段' })
      faces.push({ label, version: parsed.version })
    } catch (error) {
      faces.push({ label, error: error.code === 'ENOENT' ? '实载 manifest 缺失' : error.message })
    }
  }
  await readOne('controller', parentHome)
  for (const id of teamIds ?? []) await readOne(id, path.join(managerRoot, 'teams', id, 'home'))
  return faces
}

// DSH 内核实载＝APP_ROOT/current 链接指向的 versions/<ver>；与 update.sh/runtime-updater
// 的切换判据同一盘上真身（current 链接），不另起炉灶。
export async function readLoadedDshVersion({ currentRoot }) {
  try {
    const target = await readlink(currentRoot)
    const resolved = path.resolve(path.dirname(currentRoot), target)
    const version = path.basename(resolved)
    if (!resolved.startsWith(`${path.join(path.dirname(currentRoot), 'versions')}${path.sep}`) || !isValidVersion(version)) {
      return { error: `current 链接未指向可识别的 versions 目录：${target}` }
    }
    await realpath(currentRoot)
    return { version }
  } catch (error) {
    return { error: error.code === 'ENOENT' ? `current 链接缺失：${currentRoot}` : error.message }
  }
}

// ds-headbot 字段是"自我榫"：表里写的版本必须等于本次激活的 targetVersion（表随发布件
// 走，防错包/篡改）；运行中旧版不参与判定——升级拍新旧版天然不等，拿 loaded 比会锁死
// 一切升级。ds-bot/dsh 字段才与六面实载比。
export function evaluatePairing({ table, targetVersion, botFaces, dsh }) {
  const failures = []
  if (compareRuntimeVersions(table['ds-headbot'], targetVersion) !== 0) {
    failures.push(`配对表 ds-headbot=${table['ds-headbot']} 与待激活目标 ${targetVersion} 不符`)
  }
  for (const face of botFaces) {
    if (face.error) failures.push(`ds-bot 面 ${face.label} 不可读：${face.error}`)
    else if (!satisfies(face.version, table['ds-bot'])) failures.push(`ds-bot 面 ${face.label}=${face.version} ∌ ${table['ds-bot']}`)
  }
  if (dsh.error) failures.push(`dsh 面不可读：${dsh.error}`)
  else if (!satisfies(dsh.version, table.dsh)) failures.push(`dsh 面=${dsh.version} ∌ ${table.dsh}`)
  return { ok: failures.length === 0, failures }
}

async function readGateState(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return {}; throw error }
}

async function writeGateState(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

function frame(logger, decision, detail) {
  // 告警帧落 server.log：DSH 宿主 logger 无盘上 exporter，stdout 是 launchd 重定向的
  // 唯一人可见通道（observe.js 头注），故 warnLine/infoLine 双打。
  const line = `[ds-headbot] PEER-PIN-001 pairing-gate ${decision} ${detail}`
  if (decision === 'REJECT' || decision === 'WARN-MISSING') warnLine(logger, line)
  else infoLine(logger, line)
}

// 主闸入口。decision：'pass'＝放行激活；'warn-missing'＝缺表首拍放行；
// 拒绝一律 throw（调用方 performHeadbotUpdate 的 catch 会落 failed 态且不做安装回退，
// 因为 plugin add 尚未发生）。
export async function verifyPairingBeforeActivation({ runCommand, tarCommand = '/usr/bin/tar', candidatePackage, config, logger, stateFile }) {
  const gateStateFile = stateFile ?? path.join(config.managerRoot, 'headbot-pairing-state.json')
  let gateState = {}
  try { gateState = await readGateState(gateStateFile) } catch (error) {
    // 状态文件坏＝缺拍账不可信，按最保守口径起步（两拍判据从当拍重计），如实告警。
    frame(logger, 'WARN-MISSING', `target=${config.targetVersion} reason=配对缺拍账不可读（${error.message}），计数从当拍重计`)
    gateState = {}
  }
  const record = (decision, extra = {}) => writeGateState(gateStateFile, {
    version: 1,
    updatedAt: new Date().toISOString(),
    targetVersion: config.targetVersion,
    decision,
    missingStreak: extra.missingStreak ?? 0,
    detail: extra.detail ?? '',
  })

  let text
  const listing = await runCommand(tarCommand, ['-tzf', candidatePackage])
  const members = String(listing.stdout ?? '').split(/\r?\n/).filter(Boolean)
  if (!members.includes(PAIRING_MEMBER)) {
    const missingStreak = Number(gateState.missingStreak) || 0
    const streak = missingStreak + 1
    if (streak >= 2) {
      frame(logger, 'REJECT', `target=${config.targetVersion} reason=连续两拍缺配对表（streak=${streak}）`)
      await record('reject-missing', { missingStreak: streak, detail: '连续两拍缺配对表' })
      throw new Error(`PEER-PIN-001 配对校验失败：发布件缺 ${PAIRING_MEMBER} 且连续两拍（本次为第 ${streak} 拍），宁滞不炸，已拒绝激活`)
    }
    frame(logger, 'WARN-MISSING', `target=${config.targetVersion} reason=发布件缺 ${PAIRING_MEMBER}（streak=${streak}，连续两拍将阻断），降级放行`)
    await record('warn-missing', { missingStreak: streak, detail: '发布件缺配对表，首拍降级放行' })
    return { decision: 'warn-missing', missingStreak: streak }
  }
  const extraction = await runCommand(tarCommand, ['-xOf', candidatePackage, PAIRING_MEMBER])
  const parsed = parsePairingTable(String(extraction.stdout ?? ''))
  if (!parsed.valid) {
    frame(logger, 'REJECT', `target=${config.targetVersion} reason=配对表非法：${parsed.reason}`)
    await record('reject-invalid', { detail: parsed.reason })
    throw new Error(`PEER-PIN-001 配对校验失败：${parsed.reason}，已拒绝激活`)
  }
  const teamIds = (config.teamIds ?? []).map(id => {
    if (typeof id !== 'string' || !TEAM_ID_PATTERN.test(id)) throw new Error(`PEER-PIN-001 配对校验失败：team id 非法（${String(id)}），已拒绝激活`)
    return id
  })
  const botPackage = config.botPackage || 'ds-bot'
  if (!BOT_NAME_PATTERN.test(botPackage)) throw new Error(`PEER-PIN-001 配对校验失败：botPackage 非法（${botPackage}），已拒绝激活`)
  const [botFaces, dsh] = await Promise.all([
    readLoadedBotVersions({ parentHome: config.parentHome, managerRoot: config.managerRoot, profile: config.profile || 'web', teamIds, botPackage }),
    readLoadedDshVersion({ currentRoot: config.currentRoot }),
  ])
  const verdict = evaluatePairing({ table: parsed.table, targetVersion: config.targetVersion, botFaces, dsh })
  if (!verdict.ok) {
    frame(logger, 'REJECT', `target=${config.targetVersion} reason=${verdict.failures.join('；')}`)
    await record('reject-mismatch', { detail: verdict.failures.join('；') })
    throw new Error(`PEER-PIN-001 配对校验失败：${verdict.failures.join('；')}，宁滞不炸，已拒绝激活`)
  }
  // 有表且相符＝缺拍归零（缺表降级是宽容腿，真表出现即恢复信任）。
  frame(logger, 'PASS', `target=${config.targetVersion} table=${JSON.stringify(parsed.table)} faces=${botFaces.map(face => `${face.label}=${face.version ?? 'ERR'}`).join(',')} dsh=${dsh.version ?? 'ERR'}`)
  await record('pass')
  return { decision: 'pass', table: parsed.table, botFaces, dsh }
}
