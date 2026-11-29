import { createHash, createHmac, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { request as httpRequest } from 'node:http'
import { parse as parseYaml } from 'yaml'

// Inbox push (INBOX-PUSH-001): when a message is durably delivered to an online team, the
// receiving team's lead Bot session is woken up immediately instead of waiting for its own
// polling. The push is an optimization only: the journal stays the single source of truth,
// delivery of a message never depends on it, and every outcome (pushed / failed / skipped)
// is recorded through the existing audit transaction chain.
//
// Defaults, all injectable for tests:
//   session  — the team record's explicit `pushSessionId` wins; otherwise the first entry of
//              `mainBotIds` in the instance's `bot/state.json` (zero-configuration installs).
//   auth     — the launch URL captured from the team banner (it carries the launch token) mints
//              the signed session cookie; if it is gone the target instance's own
//              `client-connection/browser-session` secret self-signs one.
//   timing   — one attempt, 3s budget, no retry: a failed push only leaves an audit event and
//              the recipient's own polling still collects the message.

export const PUSH_TEXT_LIMIT = 4000
export const PUSH_TIMEOUT_MS = 3000
// ENGINE-QUEUE-001 ⑦b: one push = one `session/prompt` into the recipient's DSH = one model
// request into the gateway. A burst concentrated on a single team (case ⑥ measured 100% on one
// leg) used to start one push per message with no bound at all, so the only thing standing between
// a journal flood and the engine queue was litellm's 540 s timeout. Pushes now queue FIFO and at
// most `maxInFlight` run at once; the cap changes when pushes start, never whether they happen —
// the journal stays the source of truth and every push still lands its audit line.
export const DEFAULT_MAX_IN_FLIGHT = 8
// BURST-PACING-001 ⑥: gate3 11-17 实测——同刻压入（12–30 连发同瞬到达网关）时新请求 100%
// 集中单腿：litellm 的 least-busy 位在到达同刻不可见。压入节奏把 burst 摊开：相邻两次起跑
// 至少间隔 `paceMs`（首件不等待，等的是上一枚起跑之后）。与 ⑦b 上限同一条纪律——只改推送
// 何时开始，从不改是否发生：账本仍是唯一真相，每枚推送照落审计行。0=显式关闭节奏。
export const DEFAULT_PACE_MS = 150

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export function buildPushText(message) {
  const from = message.from ?? {}
  const body = typeof message.text === 'string' ? message.text : ''
  const clipped = body.length > PUSH_TEXT_LIMIT
    ? `${body.slice(0, PUSH_TEXT_LIMIT)}\n…〔截断，全文 ${body.length} 字符，回放 headbot_receive_messages 取〕`
    : body
  const attachments = (message.attachments ?? []).map(item => `${item.id}/${item.name}`).join('; ')
  const attachmentLine = attachments ? `\n附件: ${attachments}（headbot_download_attachment 取）` : ''
  return `【headbot收件箱·直推】seq=${message.seq} from=${from.id ?? '?'}(${from.name ?? '?'}) 时间=${message.timestamp ?? ''}\n`
    + `主题: ${message.subject || '(无主题)'}${attachmentLine}\n`
    + `正文:\n${clipped}\n`
    + '— 回放 headbot_receive_messages 取全文；附件用 headbot_download_attachment'
}

function safeReason(error) {
  const reason = String(error?.message ?? error ?? 'unknown')
    // Model keys hide in endpoint queries and headers: strip every URL query/fragment first,
    // then mask credential-shaped assignments (audit finding P1-2, 0.4.24).
    .replace(/(https?:\/\/\S+?)[?#]\S*/gi, '$1?[redacted]')
    .replace(/(key|authorization|password|token|secret|cookie)[=:]\S*/gi, '$1=[redacted]')
    .replace(/\bbearer\s+[A-Za-z0-9._~+/-]+={0,2}/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
  return reason.slice(0, 200)
}

export class InboxPusher {
  // appendEvent must serialize through the communications lock so the journal keeps one
  // consistent hash chain; the pusher itself never holds that lock while doing network work.
  constructor({ appendEvent, resolveSession, deliver, logger = () => {}, maxInFlight = DEFAULT_MAX_IN_FLIGHT, paceMs = DEFAULT_PACE_MS, sleep, now }) {
    if (typeof appendEvent !== 'function' || typeof resolveSession !== 'function' || typeof deliver !== 'function') {
      throw new Error('inbox pusher requires appendEvent, resolveSession and deliver')
    }
    this.appendEvent = appendEvent
    this.resolveSession = resolveSession
    this.deliver = deliver
    this.logger = logger
    this.maxInFlight = Number.isInteger(maxInFlight) && maxInFlight > 0 ? maxInFlight : DEFAULT_MAX_IN_FLIGHT
    // 0 是合法显式值（关闭节奏）；垃圾值（NaN/负数/字符串）回落缺省——同 maxInFlight 纪律。
    this.paceMs = Number.isInteger(paceMs) && paceMs >= 0 ? paceMs : DEFAULT_PACE_MS
    this.sleep = typeof sleep === 'function' ? sleep : ms => new Promise(resolve => setTimeout(resolve, ms))
    this.now = typeof now === 'function' ? now : Date.now
    this.inFlight = new Set()
    this.queue = []
    this.lastStartAt = undefined
    this.dispatching = false
  }

  // Fire-and-forget: called from inside the send() transaction, never awaited by the caller,
  // never allowed to throw back into the delivery path. The returned promise settles when this
  // message's own push is finished — including whatever time it spent waiting for a slot.
  notify(message) {
    const item = {}
    let release
    item.gate = new Promise(resolve => { release = resolve })
    item.release = () => release()
    item.task = (async () => {
      await item.gate
      try {
        return await this.run(message)
      } catch (error) {
        this.logger(`inbox push internal error: ${safeReason(error)}`)
        return undefined
      }
    })()
    item.settled = item.task.finally(() => {
      this.inFlight.delete(item.settled)
      this.pump()
    })
    this.queue.push(item)
    this.pump()
    return item.settled
  }

  // Start queued pushes while a slot is free. FIFO: the queue order is the delivery order the
  // journal recorded, so pushes to one session still start in sequence. With BURST-PACING-001
  // the starts are also spread: consecutive dispatches wait out `paceMs` from the previous start,
  // so a burst no longer lands on the gateway in one instant (gate3: 100% single-leg).
  pump() {
    if (this.dispatching) return
    this.dispatching = true
    this.dispatcher().catch(error => this.logger(`inbox push dispatcher error: ${safeReason(error)}`))
  }

  async dispatcher() {
    try {
      while (this.queue.length && this.inFlight.size < this.maxInFlight) {
        const item = this.queue.shift()
        // 先入册再等节奏：节奏窗内的件既不在队里也尚未起跑，drain 看不见它就会提前返回丢件
        // ——⑦b "排队过的一件不丢"的契约同样覆盖节奏窗。上限同理把"即将起跑"的件计入。
        this.inFlight.add(item.settled)
        // 睡眠期间只会发生完成（件只会变少不会变多），醒来无需复查上限；
        // 队列空闲后的首件 lastStartAt 已是旧时刻（或从未起跑）→ wait<=0，零等待起跑。
        const wait = this.lastStartAt === undefined ? 0 : this.paceMs - (this.now() - this.lastStartAt)
        if (wait > 0) await this.sleep(wait)
        this.lastStartAt = this.now()
        item.release()
      }
    } finally {
      // 同步置回（async finally 与 try 同一同步延续），封死"notify 撞上 finally 微任务窗被吞"的死角。
      this.dispatching = false
    }
  }

  // How many pushes are waiting for a slot (my own plane's queue depth — reported next to the
  // engine `waiting` gauge, deliberately as two separate numbers, never merged into one).
  queueDepth() {
    return this.queue.length
  }

  // Settle every push started so far, queued ones included; used by tests and by a graceful
  // shutdown — a shutdown must not drop a push just because it never got a slot.
  async drain() {
    while (this.queue.length || this.inFlight.size) {
      await Promise.allSettled([...this.inFlight, ...this.queue.map(item => item.settled)])
    }
  }

  async run(message) {
    const to = message.to
    let target
    try {
      target = await this.resolveSession(to, message)
    } catch (error) {
      return this.audit('message.push-failed', to, { reason: `resolve-error: ${safeReason(error)}` })
    }
    if (!target?.sessionId) return this.audit('message.push-skipped', to, { reason: 'no-session' })
    try {
      await this.deliver(target, buildPushText(message), message)
      // Never name a payload key `seq` (or protocol/id/timestamp/type/previousHash): the append
      // spread would overwrite the chain coordinate itself. messageSeq keeps the link informative.
      return this.audit('message.pushed', to, { sessionId: target.sessionId, messageSeq: message.seq, requestId: message.requestId })
    } catch (error) {
      return this.audit('message.push-failed', to, { reason: safeReason(error) })
    }
  }

  async audit(type, to, extra) {
    try {
      await this.appendEvent(type, { to, ...extra })
    } catch (error) {
      // A journal failure of the push marker must never escalate: the message itself is durable.
      this.logger(`inbox push audit append failed (${type}): ${safeReason(error)}`)
    }
  }
}

export function teamHome(manager, id) {
  return id === 'default' ? manager.parentHome : path.join(manager.root, 'teams', id, 'home')
}

// Q1: an explicit team field wins; otherwise read the instance's own Bot state so a fresh
// deployment pushes to the lead Bot without any configuration, and survives session rebuilds.
export function createSessionResolver({ manager }) {
  return async (to) => {
    if (!to?.id) return null
    const id = to.id
    if (id !== 'default' && manager.getTeam) {
      let record
      try {
        record = await manager.getTeam(id)
      } catch (error) {
        if (error?.statusCode === 404) return null // team removed between delivery and push
        throw error
      }
      if (!record) return null
      // The explicit field lives on the raw team record (present() is a whitelist projection,
      // so it survives there the way feishu.botId does); when set it wins over auto-resolution.
      const raw = manager.findTeam ? manager.findTeam(id) : undefined
      if (validSessionId(raw?.pushSessionId) || validSessionId(record.pushSessionId)) {
        return pushTarget(raw?.pushSessionId ?? record.pushSessionId, id, record.port, teamHome(manager, id))
      }
      return readLeadSession(teamHome(manager, id), id, record.port)
    }
    const controller = manager.controller
    if (validSessionId(controller?.pushSessionId)) return pushTarget(controller.pushSessionId, id, manager.parentPort, manager.parentHome)
    return readLeadSession(manager.parentHome, id, manager.parentPort)
  }
}

function validSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value)
}

function pushTarget(sessionId, id, port, home) {
  return { sessionId, id, port: Number(port) || undefined, home }
}

async function readLeadSession(home, id, port) {
  if (!home) return null
  let state
  try {
    state = JSON.parse(await readFile(path.join(home, 'bot', 'state.json'), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const mainBotId = Array.isArray(state?.mainBotIds) ? state.mainBotIds[0] : undefined
  // Current ds-bot state stores stable Bot IDs in mainBotIds; the prompt RPC needs the
  // Bot's current DSH conversation sessionId. Older state layouts stored session IDs there
  // directly, so retain that fallback only when no Bot record exists for the value.
  const leadBot = typeof mainBotId === 'string' ? state?.bots?.[mainBotId] : undefined
  const sessionId = leadBot && typeof leadBot === 'object' ? leadBot.sessionId : mainBotId
  return validSessionId(sessionId) ? pushTarget(sessionId, id, port, home) : null
}

// Q2: prefer the launch URL the manager captured from the team banner (it carries the launch
// token and mints a cookie for exactly the authority the target will verify), then fall back to
// a cookie self-signed with the target's own browser-session secret.
export function createDeliverer({ manager, timeoutMs = PUSH_TIMEOUT_MS, logger = () => {} }) {
  return async (target, text) => {
    if (!validSessionId(target?.sessionId)) throw new Error('push target has no usable session id')
    const failures = []
    const launchUrl = launchUrlFor(manager, target)
    if (launchUrl) {
      try {
        return await postPrompt({ url: promptUrlFromLaunchUrl(launchUrl), cookie: await mintCookie(launchUrl, timeoutMs), sessionId: target.sessionId, text, timeoutMs })
      } catch (error) {
        failures.push(error)
        logger(`inbox push via launch URL failed for ${target.id}: ${safeReason(error)}`)
      }
    }
    const authority = target.port ? `127.0.0.1:${target.port}` : undefined
    if (!authority) throw failures.at(-1) ?? new Error(`no push route for team "${target.id}": no launch URL and no local port`)
    try {
      const secret = await readBrowserSessionSecret(target.home)
      return await postPrompt({ url: `http://${authority}/api/session/prompt`, cookie: signCookie(authority, secret), sessionId: target.sessionId, text, timeoutMs })
    } catch (error) {
      failures.push(error)
      throw failures.at(-1) ?? error
    }
  }
}

function launchUrlFor(manager, target) {
  if (!manager) return undefined
  if (target.id === 'default') return manager.controllerRuntime?.launchUrl
  return manager.runtime?.get(target.id)?.launchUrl
}

export function promptUrlFromLaunchUrl(launchUrl) {
  const url = new URL(launchUrl)
  const mount = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`
  return `http://${url.host}${mount}api/session/prompt`
}

async function mintCookie(launchUrl, timeoutMs) {
  const response = await fetch(launchUrl, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }).catch(error => {
    throw new Error(`launch URL cookie mint failed: ${error?.name ?? 'Error'} ${error?.message ?? ''}`.trim())
  })
  const cookies = (typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []) ?? []
  const pairs = cookies.map(cookie => cookie.split(';')[0]).filter(pair => pair.includes('='))
  if (!pairs.length) throw new Error(`launch URL returned no session cookie (HTTP ${response.status})`)
  return pairs.join('; ')
}

// The secret is read from the target instance's own credential file and only ever used to sign;
// it is never returned to a caller, logged, or written into an audit event.
async function readBrowserSessionSecret(home) {
  if (!home) throw new Error('no credential home to sign the push cookie')
  let document
  try {
    document = parseYaml(await readFile(path.join(home, '.credentials.yaml'), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('target instance has no credential file to sign the push cookie')
    throw new Error('unable to read the target credential file for the push cookie')
  }
  const record = document?.records?.['client-connection/browser-session']
  const secret = record?.payload?.secret
  if (record?.kind !== 'grant' || typeof secret !== 'string' || !/^[A-Za-z0-9_-]+$/.test(secret)) {
    throw new Error('target instance has no browser-session credential to sign the push cookie')
  }
  return secret
}

const b64url = value => Buffer.from(value).toString('base64url')

export function signCookie(authority, secretB64url) {
  if (typeof secretB64url !== 'string' || !/^[A-Za-z0-9_-]+$/.test(secretB64url)) throw new Error('browser-session secret unavailable')
  const secret = Buffer.from(secretB64url, 'base64url')
  if (secret.length !== 32) throw new Error('browser-session secret has an unexpected length')
  const now = Date.now()
  const body = b64url(JSON.stringify({ version: 1, authority, issuedAt: now, expiresAt: now + 3_600_000 }))
  const signature = createHmac('sha256', secret).update(body).digest('base64url')
  return `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}=v1.${body}.${signature}`
}

export function pushEnvelope(sessionId, text) {
  return {
    type: 'client-request',
    rpcId: randomUUID(),
    method: 'session/prompt',
    payload: { args: { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] } } },
  }
}

function postPrompt({ url, cookie, sessionId, text, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(pushEnvelope(sessionId, text))
    const request = httpRequest(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie } }, response => {
      let collected = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { collected += chunk })
      response.on('end', () => {
        if (response.statusCode !== 200) return reject(new Error(`push HTTP ${response.statusCode} ${collected.slice(0, 120)}`))
        if (!collected.includes('"ok":true') || !collected.includes('"accepted":true')) return reject(new Error(`push not accepted: ${collected.slice(0, 120)}`))
        resolve(collected.slice(0, 200))
      })
      response.on('error', reject)
    })
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`push timeout after ${timeoutMs}ms`)))
    request.on('error', reject)
    request.end(body)
  })
}
