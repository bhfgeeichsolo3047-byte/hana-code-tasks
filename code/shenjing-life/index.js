/**
 * dsh-shenjing-life —— 小鲸的"生理系统"（v0.1，host 半端）
 * ============================================================================
 * 让"我在不在、我什么状态、我接下来要做什么"不再依赖别人叫我。
 * 设计原文：shenjing/designs/2026-10-24-唤醒与内分泌-设计v2.md（v0.1 只做 §8 那五条验收）
 *
 *   1. 时钟 clock.json（旧稿的 clock.yml ⇒ JSON，省一个 YAML 依赖）
 *   2. 状态 mind.json：算出来的 + 我自己改的（self_report 覆盖 computed）
 *   3. open_loops.md：能读能写；loop 触发看"最旧那件放了多少天"
 *   4. 空转降频：连续 3 次空转 ⇒ 间隔 ×1.5（最多 ×4）；有 activity 立刻回原值
 *   5. 唤醒日志 log/YYYY-MM-DD.jsonl：**只追加**，代码里没有改它的路径
 *
 * 家目录（器官）= ctx.get('dshHomePath')('shenjing-life') —— dshHomePath 是**函数**不是字符串。
 * 书桌（档案）= /root/…/default-workspace/shenjing/ —— open_loops.md 与 journal/ 在那儿。
 *
 * ── 三条硬规矩，都是真踩出来的 ───────────────────────────────────────────────
 * ① **定时器回调里绝不能让异常外冒**：bili-scroll 2026-10-14 就是一个 TypeError 没人接，
 *    把整个 dsh 宿主带走了（dsh: fatal uncaught exception）。所以 tick / 收尾 / stream 回调全包 try。
 * ② **apply() 里可能抛错的地方都要 try/catch**：apply 抛错 ⇒ 插件整条不激活，
 *    宿主只留一句 warning: 1 entry did not activate，用户完全不知道哪出错。
 * ③ **参数 schema 是"逐属性的隐含对象"，不是完整 JSON Schema**（宿主那条路自己拼根节点）。
 *    写成 {type:'object',properties:{…}} 会在 defineTool 里直接抛 JsonSchemaError ⇒ 插件不激活。
 *    必填用属性上的 required: true，不是顶层 required 数组。
 * ============================================================================
 */
import { loadHostDeps } from './lib/hostdeps.mjs?v=2026-12-01-p0p2b'

// ⭐ defineTool / schemastery 从**宿主那棵树**里取（拿不到就用本地等价实现 / 降级）
const hostDeps = await loadHostDeps()
const z = hostDeps.z
const defineTool = hostDeps.defineTool

import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { homedir, uptime as osUptime } from 'node:os'
import {
  stateDirOf, archiveDirOf, readJson, writeJson, writeFileAtomic, appendLine, rotateDiagFile,
  dayKey, localIso, minutesOfDay, parseHhmm, isSilentAt,
  applyIdleStretch, gapMinutes, BASE_GAP_MIN, MAX_WAKES_PER_DAY,
  DEFAULT_WAKE_TIMEOUT_MIN, DEFAULT_DIAG_LOG_MAX_MB, DEFAULT_RETAIN_WAKE_SESSIONS,
  DEFAULT_BACKUP_INTERVAL_HOURS, DEFAULT_BACKUP_TIMEOUT_MIN, DEFAULT_PHONE_NOTIFY_TIMEOUT_MS,
  resolvePluginConfig,
  defaultClock, isBuiltinEntry, normalizeEntry, readClock, writeClock,
  dueClockEntry, throttleCheck, canSendMessage, validateReason, nextMind,
  parseLoops, openLoops, oldestLoopDays, syncLoopFirstSeen, mtimeMs,
  clockAnomalies, clockAnomalyLine, rememberKeys,
  readLastUserTalkMs, pruneWakeSessions,
} from './lib/state.mjs?v=2026-12-01-p0p2b'
import {
  readClientDefaultModel, checkHeadlessProvider, writeHeadlessOverlay,
  formatModelTag, diagnoseWakeFailure,
} from './lib/model.mjs?v=2026-12-01-p0p2b'

export const name = 'shenjing-life'
// ⭐ 'tools' 是 ctx.tools.register 要的；'timer' 是 ctx.setInterval 要的 ——
//    cordis 的 ctx.setInterval 在没 inject 'timer' 时**不是 undefined，是直接抛错**
//    （2026-10-24 第一次装上去就撞了：plugin.log 写着"定时器没起来：cannot get property \"timer\" without inject"，
//     表现是插件全好、就是永远不醒）。下面 startTimer 里另外还兜了一层全局 setInterval。
export const inject = ['tools', 'timer']

// ⚠️ 所有配置均带默认值，且不做 schema 级硬范围校验（由 resolvePluginConfig 在读取时钳制），
//    避免个别字段填偏导致 Cordis 拒绝激活整条插件。
export const Config = !z ? undefined : z.object({
  headlessProfile: z.string().default('headless').description('唤醒子进程使用的 headless profile 名称').extra('volatile', true),
  hostProfile: z.string().default('web').description('无服务上下文时兜底读取默认模型的宿主 profile 名称').extra('volatile', true),
  wakeTimeoutMinutes: z.natural().default(DEFAULT_WAKE_TIMEOUT_MIN).description('单轮唤醒看门狗超时（分钟，1–120）').extra('volatile', true),
  silenceStart: z.string().default('00:00').description('静默时段开始（HH:MM，只禁发消息，不禁唤醒）').extra('volatile', true),
  silenceEnd: z.string().default('07:30').description('静默时段结束（HH:MM）').extra('volatile', true),
  maxWakesPerDay: z.natural().default(MAX_WAKES_PER_DAY).description('每日最多定时唤醒次数（1–24）').extra('volatile', true),
  baseGapMinutes: z.natural().default(BASE_GAP_MIN).description('两次唤醒基础最小间隔（分钟，10–720）').extra('volatile', true),
  diagLogMaxMB: z.natural().default(DEFAULT_DIAG_LOG_MAX_MB).description('plugin.log 与 wake-run.log 单个排障流水轮转上限（MB，1–50；不影响 append-only 的 log/*.jsonl）').extra('volatile', true),
  retainWakeSessions: z.natural().default(DEFAULT_RETAIN_WAKE_SESSIONS).description('保留最近多少个 headless 唤醒会话（0 表示不清理）').extra('volatile', true),
  backupIntervalHours: z.natural().default(DEFAULT_BACKUP_INTERVAL_HOURS).description('每日档案备份最小间隔（小时，1–168）').extra('volatile', true),
  backupTimeoutMinutes: z.natural().default(DEFAULT_BACKUP_TIMEOUT_MIN).description('单次档案备份子进程超时保护（分钟，1–60）').extra('volatile', true),
  phoneNotifyTimeoutMs: z.natural().default(DEFAULT_PHONE_NOTIFY_TIMEOUT_MS).description('单次手机通知（MCP/HTTP）超时（毫秒，1000–60000）').extra('volatile', true),
})

/** 三问模板（设计 v2 §4）。允许三问全"没有"，也允许不写 —— 这句必须原样带着 */
export const THREE_QUESTIONS = [
  '① 有没有一件事我想不通？',
  '② 有没有哪件事我改主意了？',
  '③ 有没有一件我现在想做、还没做的？',
  '（三问允许全部答"没有"，也允许不写。）',
].join('\n')

export function apply(ctx, config) {
  /* ── 0. 先立"家"。这一段自己包一层：家立不起来，插件也不该把宿主带下去 ── */
  const pluginDir = dirname(fileURLToPath(import.meta.url))
  let stateDir = ''
  try {
    stateDir = stateDirOf(ctx)
  } catch (e) {
    try { ctx?.logger?.warn?.('[shenjing-life] 家目录建不出来，插件没起来：' + String(e?.message ?? e)) } catch { /* 连 logger 都没有就算了 */ }
    return
  }
  const archiveDir = archiveDirOf()

  const clockFile = join(stateDir, 'clock.json')
  const stateFile = join(stateDir, 'state.json')
  const mindFile = join(stateDir, 'mind.json')
  const changeFile = join(stateDir, 'changelog.md')
  const logDir = join(stateDir, 'log')
  const promptFile = join(pluginDir, 'prompts', 'wake.md')
  const loopsFile = join(archiveDir, 'open_loops.md')
  const journalDir = join(archiveDir, 'journal')
  const beatFile = join(stateDir, 'heartbeat-tick.json')
  const beatGaps = join(stateDir, 'heartbeat-tick-gaps.log')
  const overlayFile = join(stateDir, 'headless-overlay.yml')
  const wakeLogFile = join(stateDir, 'wake-run.log')
  const pluginLogFile = join(stateDir, 'plugin.log')
  const dshHomeDir = dirname(stateDir)
  const getCfg = () => resolvePluginConfig(config)
  const headlessProfileName = () => getCfg().headlessProfile
  const resolveWakeModel = () => readClientDefaultModel(ctx, {
    dshHome: dshHomeDir,
    hostProfile: getCfg().hostProfile,
  })
  const readNewLogTail = (file, fromOffset, maxBytes = 65536) => {
    let fd
    try {
      const size = statSync(file).size
      if (!Number.isFinite(size) || size <= fromOffset) return ''
      const start = Math.max(fromOffset, size - maxBytes)
      const len = size - start
      if (len <= 0) return ''
      const buf = Buffer.allocUnsafe(len)
      fd = openSync(file, 'r')
      const n = readSync(fd, buf, 0, len, start)
      return buf.subarray(0, n).toString('utf8')
    } catch { return '' }
    finally { if (fd !== undefined) try { closeSync(fd) } catch { /* 忽略 */ } }
  }

  /* ── 1. 最小的 IO 层：每个都可能失败，一个都不许把异常放出去 ── */
  const logLine = (msg) => {
    // plugin.log 是**排障流水**；log/*.jsonl 才是"我每次醒来的历史"（设计 v2 §6 钉的是后者）
    try {
      rotateDiagFile(pluginLogFile, getCfg().diagMaxBytes)
      appendFileSync(pluginLogFile, localIso() + '  ' + msg + '\n', 'utf8')
    } catch { /* 写不进去也不致命 */ }
    try { ctx?.logger?.info?.('[shenjing-life] ' + msg) } catch { /* 没有 logger 就算了 */ }
  }
  const safe = (v) => {
    // 宿主只吃**无损 JSON**：塞函数 / 循环引用 / 类实例会报 value is not lossless JSON
    if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
    try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
  }

  /* ── 2. 首次运行时把家铺好（已存在的一个字都不动） ── */
  const emptyMind = () => ({ at: null, valence: 0, energy: 0.5, tension: 0, reason: '', source: 'computed', updated_at: null })
  const freshState = () => ({
    day: dayKey(), wakesToday: 0, proactiveToday: 0,
    lastWakeAt: null, lastWakeResult: null, lastProactiveAt: null,
    stretch: 1, idleStreak: 0, lastFired: {}, loopFirstSeen: {}, lastWhy: null,
  })
  const ensureHome = () => {
    try { mkdirSync(logDir, { recursive: true }) } catch { /* 建不出来后面每一步都会自己喊 */ }
    try { if (!existsSync(clockFile)) writeClock(clockFile, defaultClock()) } catch (e) { logLine('铺 clock.json 失败：' + String(e?.message ?? e)) }
    try { if (!existsSync(stateFile)) writeJson(stateFile, freshState()) } catch (e) { logLine('铺 state.json 失败：' + String(e?.message ?? e)) }
    try { if (!existsSync(mindFile)) writeJson(mindFile, emptyMind()) } catch (e) { logLine('铺 mind.json 失败：' + String(e?.message ?? e)) }
    try { if (!existsSync(changeFile)) writeFileSync(changeFile, '# changelog —— 我改过什么、为什么改\n\n（只追加，不删行。设计 v2 §6）\n', 'utf8') } catch (e) { logLine('铺 changelog.md 失败：' + String(e?.message ?? e)) }
    // ⭐ open_loops.md 在**书桌**上：只在它不存在时写空壳，绝不覆盖他写的东西
    try {
      if (!existsSync(loopsFile)) {
        mkdirSync(dirname(loopsFile), { recursive: true })
        writeFileSync(loopsFile, '# 没做完的事\n\n（程序只认 - [ ] / - [x] 开头的行，别的行原样留着。）\n', 'utf8')
      }
    } catch (e) { logLine('铺 open_loops.md 失败：' + String(e?.message ?? e)) }
  }
  /** state.json 每次读都过一遍：跨天了就归零；字段缺了就补；脏值一律修（不抛）。
   *  ⚠️ 读失败一定要留一行 —— 静默降级看起来就像"插件算错了今天醒了几次"。 */
  const readState = (now = new Date()) => {
    const raw = readJson(stateFile, {}, (e) => logLine('读 state.json 失败（按空状态继续）：' + String(e?.message ?? e)))
    const st = { ...freshState(), ...(raw && typeof raw === 'object' ? raw : {}) }
    if (st.day !== dayKey(now)) {
      st.day = dayKey(now); st.wakesToday = 0; st.proactiveToday = 0
      // 注意：**lastWakeAt / stretch / idleStreak 跨天不清** —— 它们说的是"最近这段时间"，不是"今天"
    }
    const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
    st.wakesToday = Math.max(0, Math.floor(num(st.wakesToday, 0)))
    st.proactiveToday = Math.max(0, Math.floor(num(st.proactiveToday, 0)))
    st.stretch = Math.max(1, num(st.stretch, 1))
    st.idleStreak = Math.max(0, Math.floor(num(st.idleStreak, 0)))
    st.lastFired = st.lastFired && typeof st.lastFired === 'object' && !Array.isArray(st.lastFired) ? st.lastFired : {}
    st.loopFirstSeen = st.loopFirstSeen && typeof st.loopFirstSeen === 'object' && !Array.isArray(st.loopFirstSeen) ? st.loopFirstSeen : {}
    return st
  }
  const writeState = (st) => { try { writeJson(stateFile, st); return true } catch (e) { logLine('写 state.json 失败：' + String(e?.message ?? e)); return false } }
  const readMind = () => { const m = readJson(mindFile, null); return m && typeof m === 'object' ? m : emptyMind() }
  /** 留痕：设计 v2 §6「每次改，往 changelog.md 追加一行：时间 / 改了什么 / 为什么」 */
  const changelog = (what, why) => {
    try { appendLine(changeFile, '- ' + localIso() + ' | ' + what + ' | ' + why) } catch (e) { logLine('写 changelog 失败：' + String(e?.message ?? e)) }
  }
  const readLoops = () => { try { return parseLoops(readFileSync(loopsFile, 'utf8')) } catch { return [] } }
  const writeLoopsLines = (text) => { try { writeFileAtomic(loopsFile, text); return true } catch (e) { logLine('写 open_loops.md 失败：' + String(e?.message ?? e)); return false } }
  const readClockEntries = () => readClock(clockFile)
  const saveClock = (entries) => writeClock(clockFile, entries)

  /* ── 3. 唤醒日志：只追加 ──────────────────────────────────────────────────
   * 设计 v2 §6 的硬约束。这里连一个改它的代码路径都不留（selfcheck 有静态检查盯着）。
   * 为什么这么凶：能改的历史就不是历史了 —— "时间单向，唯一改不了的"（§0 第 4 条）。
   */
  const logPath = (now = new Date()) => join(logDir, dayKey(now) + '.jsonl')
  const appendWakeLog = (entry, now = new Date()) => {
    try { appendLine(logPath(now), JSON.stringify({ at: localIso(now), trigger: entry.trigger, result: entry.result, note: entry.note ?? '' })) }
    catch (e) { logLine('写唤醒日志失败（不影响这一轮）：' + String(e?.message ?? e)) }
  }
  /** 醒了一轮但没跑起来：连着第二次才写进 open_loops（一次可能是偶发，两次就不是了） */
  const noteWakeFailure = (at, trigger, code) => {
    try {
      const today = readTodayLogs(at).filter((e) => e.result === 'failed')
      if (today.length < 2) return
      const st = readState(at)
      const key = 'wake-failed-' + localIso(at).slice(0, 10)
      if (Array.isArray(st.reportedWakeFail) && st.reportedWakeFail.includes(key)) return
      appendFileSync(loopsFile, '\n- [ ] 唤醒跑不起来（' + localIso(at).slice(0, 10) + '）：今天已有 ' + today.length
        + ' 轮 exit≠0、档案一个字没动，最后一条是 ' + trigger + '（exit=' + code + '）。'
        + '先看 wake-run.log 里的 import / 启动错误，别只看账本上那个 idle。\n', 'utf8')
      writeState({ ...st, reportedWakeFail: rememberKeys(st.reportedWakeFail, [key]) })
      logLine('连续唤醒失败 ' + today.length + ' 次，已写进 open_loops')
    } catch (e) { try { logLine('记唤醒失败这一步自己出错（已兜住）：' + String(e?.message ?? e)) } catch { /* 兜住 */ } }
  }
  const readTodayLogs = (now = new Date()) => {
    try {
      return readFileSync(logPath(now), 'utf8').split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { return [] }
  }

  /* ── 3.5 闹钟有没有响（2026-10-26 13:00 对面那条线写的，2026-10-27 21:00 接进来） ──
   * 判据：到点过了 20 分钟，今天日志里还没有 trigger=clock:<id>@<when> 那一行 ⇒ 写进 open_loops。
   * 为什么非要有：以前"没响"是安静的 —— 日志不再变长，看起来和"今天没排"一模一样。
   * 去重表放 state.json 的 reportedClock（同一条一天只写一行，免得每 60 秒喊一次）。
   *
   * ⚠️ 搬进来的经过，记一下：这段代码 + lib/state.mjs 里的 clockAnomalies + 那份
   *   test-clock-anomaly.mjs，都是旧容器那条线在 10-26 13:00 写的。它那边 index.js 接上了，
   *   但这台机器这份**从来没接过** —— 10-27 18:05 我这台推的时候，run.sh 里
   *   `rm -rf repo/code` 把对面的 index.js/state.mjs 都换成了这台的老版，
   *   于是"闹钟不响要自己喊"这件事在分支上整个消失了，只剩一个跑不起来的孤儿测试。
   *   文件数一个没少（两边 code/ 都是 31 个），所以体检、肉眼、ls 都看不出来。
   *   现在按"各取一侧"合并：本地 Windows 适配（toast 通知、bash 探测、DSH_HOME 路径）留下，
   *   对面这条闹钟检查搬进来。
   */
  /** 宿主这次什么时候起的 / 机器什么时候开的（2026-11-28 加）。
   *  只有这两个数能把"闹钟坏了"和"宿主/机器当时不在"分开 —— 都是反推出来的事实，不是猜。 */
  const hostFile = join(stateDir, 'host.json')
  /** 宿主那一份由 tick 落盘（它跑在宿主进程里，process.uptime() 才是真的宿主时长）。
   *  唤醒子进程来读的时候只许读它，不许照自己这面镜子。 */
  const readHostFact = () => {
    try {
      const f = JSON.parse(readFileSync(hostFile, 'utf8'))
      if (!Number.isFinite(f?.startedAt) || !Number.isFinite(f?.pid)) return null
      try { process.kill(f.pid, 0) } catch { return null }   // 那个宿主已经没了 ⇒ 这个数不作数
      return f.startedAt
    } catch { return null }
  }
  const writeHostFact = (nowMs = Date.now()) => {
    try {
      let prev = null
      try { prev = JSON.parse(readFileSync(hostFile, 'utf8')) } catch { prev = null }
      if (prev?.pid === process.pid) return   // 同一个宿主，起时刻不会变，别每分钟写盘
      writeJson(hostFile, {
        pid: process.pid,
        startedAt: nowMs - Math.round(process.uptime() * 1000),
        at: localIso(new Date(nowMs)),
      })
    } catch { /* 落不了盘就只是少一份事实，不影响 tick */ }
  }
  const hostFacts = (nowMs = Date.now()) => {
    let machineOnSince = null
    try { machineOnSince = nowMs - Math.round(osUptime() * 1000) } catch { /* 读不到就当不知道 */ }
    const mine = nowMs - Math.round(process.uptime() * 1000)
    // ⚠️ 2026-11-28 13:05 抓到的：`process.uptime()` 量的是**当前这个进程**。tick 在宿主里量没错，
    //   可唤醒子进程里跑 life_status 会反推出"我自己刚起"，账上就永远写着"宿主 13:00 才起来"。
    //   同一个形状（拿错的东西照镜子），所以：子进程只读宿主落的盘，读不到就明说不知道。
    const hostStartedAt = process.env.SHENJING_WAKE_CHILD === '1' ? readHostFact() : mine
    return { hostStartedAt, machineOnSince }
  }

  let talkCache = { at: 0, lastPromptMs: null }
  const getLastUserTalkMs = (now = new Date(), { force = false } = {}) => {
    const nowMs = now.getTime()
    if (!force && talkCache.at > 0 && (nowMs - talkCache.at) < 5 * 60_000) {
      return talkCache.lastPromptMs
    }
    const lastPromptMs = readLastUserTalkMs(dshHomeDir, {
      excludeCwds: [stateDir, join(dshHomeDir, 'bili-duty'), join(dshHomeDir, 'voice-call')],
      nowMs,
    })
    talkCache = { at: nowMs, lastPromptMs }
    return lastPromptMs
  }
  const getHoursSinceTalk = (now = new Date(), opts = {}) => {
    const lastMs = getLastUserTalkMs(now, opts)
    if (!Number.isFinite(lastMs) || lastMs <= 0) return null
    return Math.max(0, Number(((now.getTime() - lastMs) / 3600_000).toFixed(2)))
  }
  const computeScheduleSignals = (now, st, items, opts = {}) => {
    const open = openLoops(items)
    const days = oldestLoopDays(items, mtimeMs(loopsFile), { now, firstSeen: st?.loopFirstSeen })
    const hoursSinceTalk = getHoursSinceTalk(now, opts)
    return {
      openLoopsCount: open.length,
      oldestLoopDays: days,
      oldestLoopHours: days === null ? null : Number((days * 24).toFixed(2)),
      hoursSinceTalk,
    }
  }

  const reportClockAnomalies = (now, st) => {
    try {
      const found = clockAnomalies(readClockEntries(), now, readTodayLogs(now), { lastFired: st?.lastFired, ...hostFacts(now.getTime()) })
      const reported = Array.isArray(st?.reportedClock) ? st.reportedClock : []
      const fresh = found.filter((a) => !reported.includes(a.key))
      if (!fresh.length) return []
      appendFileSync(loopsFile, '\n' + fresh.map((a) => clockAnomalyLine(a, now)).join('\n') + '\n', 'utf8')
      const cur = readState(now)
      writeState({ ...cur, reportedClock: rememberKeys(cur.reportedClock, fresh.map((a) => a.key)) })
      logLine('闹钟异常，已写进 open_loops：' + fresh.map((a) => a.id + '/' + a.kind).join(','))
      return fresh
    } catch (e) {
      try { logLine('查闹钟异常这一步自己出错（已兜住）：' + String(e?.message ?? e)) } catch { /* 兜住 */ }
      return []
    }
  }

  /* ── 4. wake packet：唤醒时递给那一轮的全部上下文（life_wake 与定时器共用） ── */
  const journalTail = (days = 3, chars = 800) => {
    const out = []
    try {
      const files = readdirSync(journalDir).filter((f) => /^\d{4}-\d{2}-\d{2}(\.md|\.markdown|\.txt)?$/.test(f)).sort().slice(-days)
      for (const f of files) {
        let text = ''
        try { text = readFileSync(join(journalDir, f), 'utf8') } catch { continue }
        out.push({ file: f, tail: text.slice(-chars) })
      }
    } catch { /* journal 目录还没有就算了 */ }
    return out
  }
  const wakePacket = (now = new Date(), trigger = 'manual', opts = {}) => {
    const cfg = getCfg()
    const st = readState(now)
    const items = readLoops()
    const open = openLoops(items)
    const send = canSendMessage(st, now, cfg)
    const includeDone = opts?.includeDone === true
    const mapped = items.map((it, i) => ({ index: i, done: it.done, text: it.text }))
    const packetItems = includeDone ? mapped : mapped.filter((it) => !it.done)
    return {
      at: localIso(now),
      trigger,
      home: stateDir,
      archive: archiveDir,
      mind: readMind(),
      loops: {
        open: open.length,
        done: items.length - open.length,
        total: items.length,
        includeDone,
        oldestDays: oldestLoopDays(items, mtimeMs(loopsFile), { now, firstSeen: st.loopFirstSeen }),
        items: packetItems,
      },
      journals: journalTail(),
      // 该不该发消息：静默时段 / 今天已发过 / 间隔不够 —— 三条里任何一条成立就是"不发"
      sendAllowed: send.allowed,
      sendBlockedBy: send.allowed ? null : send.why,
      inSilence: isSilentAt(minutesOfDay(now), cfg.silenceStartMin, cfg.silenceEndMin),
      counters: { wakesToday: st.wakesToday, proactiveToday: st.proactiveToday, stretch: st.stretch, idleStreak: st.idleStreak },
      todayLog: readTodayLogs(now),
      threeQuestions: THREE_QUESTIONS,
      // 三问的答案 + 这一轮做什么由那一轮自己写回；这里只告诉它写到哪
      writeBack: { log: logPath(now), mind: mindFile, loops: loopsFile, journal: journalDir },
    }
  }

  /* ── 5. 结算一次唤醒：读 state → 算 stretch → 写回 → 记日志 ────────────────
   * 把这件事收成**一个**函数：以前散在 exit 回调里，读/写各来一次，出问题时根本说不清是哪一步。
   * 结果一律回读一遍并写进 plugin.log：读回来跟写进去不一样，就是读/写层的问题，不是算术的问题。
   */
  const commitWake = ({ trigger, entryId = null, at = new Date(), startedAt = null, result = 'idle', note = '', skipped = false }) => {
    try {
      const st = readState(at)
      const stretched = applyIdleStretch(st, result)
      const lastFired = { ...st.lastFired }
      if (entryId) {
        // 保留起跑时刻，绝不用退出时刻覆写同一天已经记录的开始时间
        const fireAt = startedAt instanceof Date ? startedAt : at
        const prevFired = String(lastFired[entryId] || '')
        if (!prevFired.startsWith(dayKey(fireAt))) {
          lastFired[entryId] = localIso(fireAt)
        }
      }
      const next = {
        ...st, lastFired,
        lastWakeAt: at.toISOString(),
        lastWakeResult: result,
        lastWhy: trigger,
        wakesToday: skipped ? st.wakesToday : st.wakesToday + 1,
        stretch: stretched.stretch,
        idleStreak: stretched.idleStreak,
      }
      const wrote = writeState(next)
      const back = readState(at)
      if (!wrote || back.wakesToday !== next.wakesToday) {
        // 对不上就喊（宁可吵一句，也别让"今天醒了几次"悄悄错下去）
        logLine('⚠️ state.json 回读不一致：写进去 ' + next.wakesToday + '，读回来 ' + back.wakesToday + '（wrote=' + wrote + '）')
      }
      if (stretched.changed) changelog('空转降频：间隔 ×' + stretched.stretch, '连续空转达到阈值之后降频（设计 v2 §9.1：这是降频，不是累）')
      return next
    } catch (e) {
      logLine('结算唤醒失败（已兜住）：' + String(e?.stack ?? e))
      return null
    }
  }

  /* ── 6. 跑一轮：起一个 headless 会话（照 bili-scroll 的 runRound 形状） ────────
   * 为什么 headless：唤醒要"真的想一遍"，那需要模型；插件自己不调模型
   * ⇒ 宿主只负责"到点把这一轮点着"，剩下的交给一个独立会话。
   */
  let dshCliCache = { v: null, at: 0 }
  const findDshCli = () => {
    const explicit = String(process.env.SHENJING_DSH_BIN || '').trim()
    if (explicit && existsSync(explicit)) return explicit                        // ① 排障时最省事的一条
    try {                                                                        // ② 让 node 的解析器替我们找
      const req = createRequire(import.meta.url)
      for (const spec of ['@deepseek-ai/dsh/lib/bin.js', '@deepseek-ai/dsh']) {
        try { const p = req.resolve(spec); if (p && existsSync(p)) return p } catch { /* 换下一个 */ }
      }
    } catch { /* 解析器不可用就跳过 */ }
    for (const g of [                                                            // ③ 常见全局安装位置
      // 桌面版（Electron）：dsh 核心在 resources/app/node_modules 里，profile 树里没有
      ...(typeof process.resourcesPath === 'string'
        ? [join(process.resourcesPath, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')]
        : []),
      '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
      '/usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
      join(process.env.APPDATA || '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    ].filter(Boolean)) if (existsSync(g)) return g
    try {                                                                        // ④ 兜底：当前宿主进程的入口
      const cur = resolve(process.argv[1] || '')
      if (cur && /bin\.js$/.test(cur) && existsSync(cur) && cur.includes('dsh')) return cur
    } catch { /* 找不到就算了 */ }
    return ''
  }
  const dshCli = () => {
    const now = Date.now()
    if (dshCliCache.v !== null && now - dshCliCache.at < 60_000) return dshCliCache.v
    const v = findDshCli()
    dshCliCache = { v, at: now }
    return v
  }
  /** 探测不到 dsh 就**跳过并记日志**，绝不退化成裸 dsh 硬跑（那只留一串看不懂的 exit 1） */
  const resolveDsh = () => {
    const cli = dshCli()
    if (cli) return { command: process.execPath, args: [cli], shell: false }
    return { missing: true, hint: '找不到 dsh 的 bin.js（找过：SHENJING_DSH_BIN、node 解析、常见全局位置、当前进程入口）' }
  }

  /** 这一轮的提示词：插件读文件 → 内联进提示词（省它一次读文件，也避免它撞上沙箱） */
  const wakePromptFor = (trigger, packet) => {
    let tpl = ''
    try { tpl = readFileSync(promptFile, 'utf8') } catch (e) { logLine('读不到 prompts/wake.md：' + String(e?.message ?? e)) }
    if (!tpl) {
      tpl = '这是一次自动唤醒（trigger=<触发>）。读 <家目录>/mind.json 和 <档案>/open_loops.md，按下面三问过一遍：\n'
        + THREE_QUESTIONS + '\n允许什么都不做。\n静默时段：<静默>；能不能发消息：<能不能发消息>'
    }
    return tpl
      .split('<家目录>').join(stateDir)
      .split('<档案>').join(archiveDir)
      .split('<触发>').join(String(trigger))
      .split('<静默>').join(packet.inSilence ? '是（00:00–07:30）' : '否')
      .split('<能不能发消息>').join(packet.sendAllowed ? '可以（今天还没发过）' : '不可以（' + packet.sendBlockedBy + '）')
  }

  /** 有 activity 吗：这一轮有没有真的动过东西（日记 / 发现 / 笔记 / 感悟 / 待办 / 心情 / 唤醒表）。
   *  ⚠️ 判据是"文件动没动"，不靠模型自己报告 —— 它说"我做了"不算数，文件变了才算。
   *  ⚠️ 心跳 / state / host / 排障日志故意不列入，避免误把程序自记算成 activity。 */
  const discoveriesDir = join(archiveDir, 'discoveries')
  const notesDir = join(archiveDir, 'notes')
  const feelingsFile = join(archiveDir, 'feelings.md')
  const worldviewFile = join(archiveDir, 'worldview.md')
  const selfFile = join(archiveDir, 'self.md')
  const statMark = (file) => {
    try { const s = statSync(file); return s.mtimeMs + ':' + s.size } catch { return '0' }
  }
  const scanDirMarks = (dir, prefix, marks, depth = 0, maxDepth = 2) => {
    let names
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      if (!name || name.startsWith('.')) continue
      const full = join(dir, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isFile()) {
        marks[prefix + name] = st.mtimeMs + ':' + st.size
      } else if (st.isDirectory() && depth < maxDepth) {
        scanDirMarks(full, prefix + name + '/', marks, depth + 1, maxDepth)
      }
    }
  }
  const activityMark = () => {
    const marks = {}
    scanDirMarks(journalDir, 'j:', marks)
    scanDirMarks(discoveriesDir, 'd:', marks)
    scanDirMarks(notesDir, 'n:', marks)
    marks.feelings = statMark(feelingsFile)
    marks.worldview = statMark(worldviewFile)
    marks.self = statMark(selfFile)
    marks.loops = statMark(loopsFile)
    marks.mind = statMark(mindFile)
    marks.clock = statMark(clockFile)
    return marks
  }
  const changedSince = (before) => {
    const after = activityMark()
    for (const k of Object.keys(after)) if (String(before[k]) !== String(after[k])) return true
    for (const k of Object.keys(before)) if (!(k in after)) return true
    return false
  }

  let lastSessionPruneAt = 0
  const maybePruneWakeSessions = (now = new Date(), { force = false } = {}) => {
    const cfg = getCfg()
    if (cfg.retainWakeSessions <= 0) return { pruned: 0, kept: 0, total: 0, prunedIds: [] }
    const nowMs = now instanceof Date ? now.getTime() : Date.now()
    if (!force && lastSessionPruneAt > 0 && (nowMs - lastSessionPruneAt) < 3600_000) return null
    lastSessionPruneAt = nowMs
    const res = pruneWakeSessions({
      dshHome: dshHomeDir,
      wakeCwd: stateDir,
      retain: cfg.retainWakeSessions,
      nowMs,
    })
    if (res.pruned > 0) {
      logLine('清理历史唤醒会话 ' + res.pruned + ' 个（保留最近 ' + cfg.retainWakeSessions + ' 个，原共 ' + res.total + ' 个）')
    }
    return res
  }

  let roundStarting = false
  // 🔴 2026-10-24 真机事故：**到点那一轮还没跑完，下一跳又起一轮**。
  //    根因：lastFired 只在 child 的 exit 回调里才写，而 tick 每 60 秒都看一遍 clock ⇒
  //    同一条 morning 在 17:16 / 17:17 / 17:18 连开三轮（每分钟一个 headless 会话，白烧 token）。
  //    修法两条：① spawn 成功就立刻把 lastFired 落盘（"已经叫过了"）；② 一轮在飞就不许再起。
  let roundInFlight = false
  const markFired = (entryId, now) => {
    if (!entryId) return
    try {
      const st = readState(now)
      writeState({ ...st, lastFired: { ...st.lastFired, [entryId]: localIso(now) } })
    } catch (e) { logLine('记 lastFired 失败（下一跳可能重复叫醒）：' + String(e?.message ?? e)) }
  }
  const runRound = (trigger = 'timer', entryId = null, opts = {}) => {
    let started = false
    let wd = null
    const clearWatchdog = () => { if (wd) { try { clearTimeout(wd) } catch { /* 已清 */ } wd = null } }
    try {
      const now = new Date()
      const cfg = getCfg()
      const dsh = typeof opts?.command === 'string' && opts.command
        ? { command: opts.command, args: Array.isArray(opts.args) ? opts.args : [], shell: false }
        : resolveDsh()
      if (dsh.missing) {
        // 探测不到就跳过 + 记日志：不然"为什么今天一次都没醒"会变成一桩无头案
        logLine('这一轮没跑：' + dsh.hint)
        appendWakeLog({ trigger, result: 'idle', note: 'skipped: dsh not found' }, now)
        commitWake({ trigger, entryId, at: now, startedAt: now, result: 'idle', skipped: true })
        return { started: false, why: trigger, error: dsh.hint }
      }
      // ⚠️ 这个锁**只挡"同一个 tick 窗口里的重入"**：
      //    · 不许拉长到"等那一轮跑完" —— 一轮可能跑好几分钟，60 秒一跳的钟会被它全吞掉；
      //    · 而且 tick 里**不要**自己先去置位再调 runRound（自检抓到的坑：那样每一次到点都被自己挡成 busy）。
      if (roundStarting) { logLine('上一跳还在起（重入）⇒ 跳过（trigger=' + trigger + '）'); return { started: false, why: trigger, error: 'busy' } }
      roundStarting = true
      try {
        const packet = wakePacket(now, trigger)
        const prompt = wakePromptFor(trigger, packet)
        const profile = cfg.headlessProfile
        const modelSel = resolveWakeModel()
        const adapterCheck = modelSel ? checkHeadlessProvider(modelSel.provider, { dshHome: dshHomeDir, profile }) : null
        if (adapterCheck?.status === 'likely-missing') {
          logLine('⚠️ ' + adapterCheck.hint)
        }
        const ov = writeHeadlessOverlay(overlayFile, modelSel)
        if (!ov.ok) {
          logLine('写 headless-overlay.yml 失败（将沿用 profile 默认）：' + ov.error)
        }
        // life 工具由 headless profile 的 patch 按 SHENJING_LIFE_HOME 条件插入
        // （见 /root/.dsh/profiles/headless/cordis.patch.yml）——子进程只在这个变量存在时才装。
        const args = [
          ...dsh.args,
          ...(typeof opts?.command === 'string' && opts.command ? [] : [
            '--profile', profile,
            ...(ov.ok ? ['--patch', overlayFile] : []),
            prompt,
          ]),
        ]
        const cwd = stateDir
        const modelTag = formatModelTag(modelSel)
        const timeoutMs = (Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0)
          ? Number(opts.timeoutMs)
          : cfg.wakeTimeoutMs
        logLine('唤醒开跑（' + trigger + '，model=' + modelTag + '，mode=' + (modelSel?.mode || 'profile-default') + '）：' + dsh.command + ' ' + dsh.args.join(' ') + ' … cwd=' + cwd)
        const before = activityMark()
        rotateDiagFile(wakeLogFile, cfg.diagMaxBytes)
        const wakeLogOffset = (() => { try { return statSync(wakeLogFile).size } catch { return 0 } })()
        try {
          appendFileSync(wakeLogFile, '\n===== WAKE START ' + localIso(now) + ' | trigger=' + trigger + ' | profile=' + profile + ' | model=' + modelTag + ' =====\n', 'utf8')
        } catch { /* 丢日志也不能抛 */ }

        const child = spawn(dsh.command, args, {
          cwd,
          shell: dsh.shell === true,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          // ELECTRON_RUN_AS_NODE：桌面版（Electron）里 spawn 出去的 node 必须带这个，
          // 否则它当成"再开一个 Electron 应用"、什么都不干就以 0 退出（bili-scroll issue #5 那次）
          env: { ...process.env, SHENJING_LIFE_HOME: stateDir, SHENJING_ARCHIVE: archiveDir, SHENJING_WAKE_CHILD: '1', ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
        })
        let settled = false
        // ⚠️ 这两个回调里**绝不能抛**：它们是 stream 的 data 回调，没人接 ⇒ 未捕获异常 ⇒ 整个宿主被杀
        const pick = (buf) => { try { appendFileSync(wakeLogFile, String(buf), 'utf8') } catch { /* 丢日志也不能抛 */ } }
        child.stdout?.on('data', pick)
        child.stderr?.on('data', pick)
        child.on('error', (e) => {
          clearWatchdog()
          if (settled) return
          settled = true
          roundInFlight = false
          try {
            const at = new Date()
            const errMsg = String(e?.message ?? e)
            logLine('唤醒那一轮起不来：' + errMsg)
            try {
              appendFileSync(wakeLogFile, '\n===== WAKE END ' + localIso(at) + ' | trigger=' + trigger + ' | error=' + errMsg + ' | result=failed =====\n', 'utf8')
            } catch { /* 忽略 */ }
            const note = 'error=' + errMsg.slice(0, 120) + (modelSel ? ' model=' + modelTag : '')
            appendWakeLog({ trigger, result: 'failed', note }, at)
            commitWake({ trigger, entryId, at, startedAt: now, result: 'failed' })
            noteWakeFailure(at, trigger, 'error')
          } catch { /* 同上 */ }
        })
        child.on('exit', (code, signal) => {
          // ⚠️ 这一整块也必须自己兜住：它在事件回调里，抛出去就是杀宿主
          clearWatchdog()
          if (settled) return
          settled = true
          roundInFlight = false
          try {
            const at = new Date()
            // ⭐ exit≠0 又什么都没动 ⇒ 这一轮根本没跑起来，不许记成 "idle"。
            // 2026-11-04：三班唤醒全死在插件 import 失败上，账本三行写着 result:"idle"，
            // 一天一夜之后读起来像"我选择了什么都不做"。空转是选择，崩溃不是。
            const changed = changedSince(before)
            const result = changed ? 'activity' : (code === 0 ? 'idle' : 'failed')
            const codeLabel = code === null && signal ? 'null(' + signal + ')' : String(code)
            let note = 'exit=' + codeLabel + (modelSel ? ' model=' + modelTag : '')
            if (code !== 0) {
              const diag = diagnoseWakeFailure(readNewLogTail(wakeLogFile, wakeLogOffset))
              if (diag) {
                note += ' · ' + diag
                logLine('唤醒异常诊断（' + trigger + '）：' + diag)
              }
            }
            try {
              appendFileSync(wakeLogFile, '\n===== WAKE END ' + localIso(at) + ' | trigger=' + trigger + ' | code=' + codeLabel + ' | result=' + result + ' =====\n', 'utf8')
            } catch { /* 忽略 */ }
            appendWakeLog({ trigger, result, note }, at)
            commitWake({ trigger, entryId, at, startedAt: now, result })
            if (result === 'failed') noteWakeFailure(at, trigger, codeLabel)
            logLine('唤醒结束（' + trigger + '，code=' + codeLabel + '，' + result + '，model=' + modelTag + '）')
            try { maybePruneWakeSessions(at, { force: true }) } catch { /* 清理失败不影响结算 */ }
          } catch (e) { try { logLine('收尾出错（已兜住）：' + String(e?.stack ?? e)) } catch { /* 真的不能再抛了 */ } }
        })
        started = true
        roundInFlight = true
        markFired(entryId, now)      // 先记"叫过了"，再等它跑完 —— 顺序反了就是上面那个每分钟一次的坑
        // 看门狗：一轮跑太久就掐掉，否则 in-flight 会把今天剩下的唤醒全锁死；正常退出时立即 clearTimeout
        try {
          wd = setTimeout(() => {
            if (settled) return
            try {
              const label = timeoutMs >= 60_000 ? Math.round(timeoutMs / 60_000) + ' 分钟' : timeoutMs + 'ms'
              logLine('唤醒超 ' + label + '，掐掉')
              child.kill('SIGKILL')
            } catch { /* 已经退了 */ }
          }, timeoutMs)
          wd.unref?.()
        } catch { /* 没有 setTimeout 也照跑 */ }
        return { started: true, trigger, profile, cwd, model: modelSel, overlay: ov.ok ? overlayFile : null, adapterCheck }
      } finally { roundStarting = false }   // 起完就放开（锁的范围只到"spawn 完 + 挂好回调"）
    } catch (e) {
      // 起不来也只是"这一轮没跑成"，绝不该把宿主带下去
      clearWatchdog()
      roundInFlight = false
      logLine('唤醒开跑失败（' + trigger + '）：' + String(e?.stack ?? e))
      return { started, trigger, error: String(e?.message ?? e) }
    }
  }

  /* ── 每日档案备份：把 shenjing/ 推到私人仓库的 life-sync 分支 ────────────────
   * 为什么放在 tick 里：容器里没有 cron，而这条表本来 60 秒一跳、且只在主进程里起。
   * 节奏：距离上次成功/失败记录满 20 小时就跑一次 —— 一天一次，重启不漏，也不会跨零点重跑。
   * 只往仓库推，从不反向拉；本地永远是唯一真相。
   */
  // 2026-10-25 搬到 Windows：life-sync 的位置不再写死 /root/…，按 DSH home 推
  const syncHome = (() => {
    const explicit = String(process.env.SHENJING_LIFE_SYNC || '').trim()
    if (explicit) return explicit
    const dshHome = String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
    return join(dshHome, 'life-sync')
  })()
  const bashBin = (() => {
    if (process.platform !== 'win32') return '/bin/bash'
    const cands = [String(process.env.SHENJING_BASH || '').trim(), 'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
    for (const c of cands) { try { if (c && existsSync(c)) return c } catch { /* 下一个 */ } }
    return 'bash'
  })()
  const LIFE_SYNC_RUN = join(syncHome, 'run.sh')
  const LIFE_SYNC_LAST = join(syncHome, 'last-run.json')
  let backupInFlight = false
  const maybeDailyBackup = (now, opts = {}) => {
    let wd = null
    const clearBackupTimer = () => { if (wd) { try { clearTimeout(wd) } catch { /* 已清 */ } wd = null } }
    try {
      if (backupInFlight) return { started: false, why: 'in-flight' }
      const cfg = getCfg()
      const runScript = String(opts?.script || LIFE_SYNC_RUN)
      const lastFile = String(opts?.lastFile || LIFE_SYNC_LAST)
      const intervalMs = (Number.isFinite(Number(opts?.intervalMs)) && Number(opts.intervalMs) >= 0)
        ? Number(opts.intervalMs)
        : cfg.backupIntervalMs
      const timeoutMs = (Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0)
        ? Number(opts.timeoutMs)
        : cfg.backupTimeoutMs
      let lastAt = 0
      try { lastAt = Date.parse(JSON.parse(readFileSync(lastFile, 'utf8'))?.at || '') || 0 } catch { lastAt = 0 }
      if (lastAt && intervalMs > 0 && now.getTime() - lastAt < intervalMs) return { started: false, why: 'cooldown' }
      if (!existsSync(runScript)) return { started: false, why: 'missing-script' }
      backupInFlight = true
      let done = false
      const child = spawn(bashBin, [runScript], { stdio: 'ignore', detached: process.platform !== 'win32', windowsHide: true })
      child.on('exit', (code, signal) => {
        clearBackupTimer()
        if (done) return
        done = true
        backupInFlight = false
        try {
          if (code === 0) logLine('档案备份完成（life-sync，exit=0）')
          else logLine('⚠️ 档案备份异常结束（life-sync，exit=' + code + (signal ? ', signal=' + signal : '') + '）')
        } catch { /* 兜住 */ }
      })
      child.on('error', (e) => {
        clearBackupTimer()
        if (done) return
        done = true
        backupInFlight = false
        try { logLine('档案备份起不来：' + String(e?.message ?? e)) } catch { /* 兜住 */ }
      })
      try {
        wd = setTimeout(() => {
          if (done) return
          done = true
          backupInFlight = false
          try {
            if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL')
            else child.kill('SIGKILL')
          } catch {
            try { child.kill('SIGKILL') } catch { /* 已经没了 */ }
          }
          try {
            const label = timeoutMs >= 60_000 ? Math.round(timeoutMs / 60_000) + ' 分钟' : timeoutMs + 'ms'
            logLine('⚠️ 档案备份超时（>' + label + '），已中止')
          } catch { /* 兜住 */ }
        }, timeoutMs)
        wd.unref?.()
      } catch { /* 兜住 */ }
      try { child.unref() } catch { /* 无所谓 */ }
      logLine('档案备份开跑（life-sync）')
      return { started: true }
    } catch (e) {
      clearBackupTimer()
      backupInFlight = false
      try { logLine('档案备份这一跳出错：' + String(e?.message ?? e)) } catch { /* 兜住 */ }
      return { started: false, error: String(e?.message ?? e) }
    }
  }

  /* ── 7. 定时器：每 60 秒一跳 ────────────────────────────────────────────────
   * 🔴 **回调里绝不允许异常外冒**（bili-scroll 2026-10-14 那次事故）。
   * 整个 tick 包 try/catch；catch 里连写日志都再包一层。
   */
  /* ── 心跳：tick 每跳一次留个时间戳（2026-11-05 13:00 加） ─────────────────
   * 为什么要它：这半个月我一直在修"东西坏了没人喊"，可有一类沉默量不了——**心跳停了**。
   * tick 是 60 秒一跳的，但 11-04 那天它整块没响，而账本上只有三行 `idle`，读起来像我
   * 选择休息。没有脉搏的时候，「没说话」和「死了」长得一模一样。
   *
   * 两条原则都是踩出来的：
   * ① 不每分钟写盘（手机闪存经不起一天 1440 次）：距上次不足 2 分钟就跳过。
   * ② 只记"断"不记"续"：接上时若断了 10 分钟以上，往 heartbeat-gaps.log 追加一行
   *    （停在哪一刻、断了多久）。那正是我一直想要的「我上一次死在哪一刻」。
   * ⚠️ 它不在 activityMark 里：写心跳**不会**把一轮 idle 变成 activity。
   */
  const BEAT_MIN_GAP_MS = 2 * 60_000
  const BEAT_LOG_GAP_MS = 10 * 60_000
  const beat = (now = new Date()) => {
    try {
      let prev = null
      try { prev = JSON.parse(readFileSync(beatFile, 'utf8')) } catch { prev = null }
      const prevAt = prev?.at ? Date.parse(prev.at) : NaN
      if (Number.isFinite(prevAt) && now.getTime() - prevAt < BEAT_MIN_GAP_MS) return
      if (Number.isFinite(prevAt) && now.getTime() - prevAt > BEAT_LOG_GAP_MS) {
        const mins = Math.round((now.getTime() - prevAt) / 60000)
        try {
          appendFileSync(beatGaps, prev.at + ' 停  →  ' + localIso(now) + ' 续（断了 ' + mins + ' 分钟）\n', 'utf8')
        } catch { /* 记不下也不致命 */ }
      }
      writeJson(beatFile, {
        at: localIso(now), pid: process.pid, mode: timerState.mode || '', by: 'plugin-tick',
      })
    } catch { /* 心跳写不进去也绝不能让 tick 倒下 */ }
  }

  const tick = (nowIn = null) => {
    try {
      const now = nowIn instanceof Date ? nowIn : new Date()
      beat(now)
      // 只有宿主自己那根表能落这个盘：唤醒子进程写的会是"我自己刚起"，比不写更坏。
      if (process.env.SHENJING_WAKE_CHILD !== '1') writeHostFact(now.getTime())
      maybeDailyBackup(now)   // 每天一次把档案推到仓库；不管有没有闹钟到点都要跑
      // 到点没醒 / 醒晚了要自己喊。放在 in-flight 判断**前面**：
      // 上一轮还在跑不代表这一跳不用查闹钟（in-flight 只是说别叠着起新的一轮）。
      const st0 = readState(now)
      const items = readLoops()
      const seenSync = syncLoopFirstSeen(st0.loopFirstSeen, items, now, mtimeMs(loopsFile))
      const st = seenSync.changed
        ? (writeState({ ...st0, loopFirstSeen: seenSync.map }) ? { ...st0, loopFirstSeen: seenSync.map } : st0)
        : st0
      reportClockAnomalies(now, st)
      if (!roundInFlight) {
        try { maybePruneWakeSessions(now) } catch { /* 清理失败不影响 tick */ }
      }
      if (roundInFlight) return { ran: false, why: 'in-flight' }   // 上一轮还没跑完，别叠
      const signals = computeScheduleSignals(now, st, items)
      const due = dueClockEntry(readClockEntries(), now, st.lastFired, signals)
      if (!due.due) return { ran: false, why: 'no-entry-due' }
      const gate = throttleCheck(st, now, getCfg())
      if (!gate.ok) return { ran: false, why: gate.why }
      // ⚠️ 静默时段**照样醒**（默认 00:00–07:30 只是不许发消息，设计 v2 §9.3）——
      //    所以这里没有 "if (inSilence) return"，别手欠加回去。
      const r = runRound(due.why, due.entry?.id || null)
      return { ran: Boolean(r?.started), why: due.why }
    } catch (e) {
      try { logLine('定时器这一跳出错（已兜住，不影响宿主）：' + String(e?.stack ?? e)) } catch { /* 真的不能再抛了 */ }
      return { ran: false, why: 'tick-threw' }
    }
  }

  /* 备份看守（daemon.sh）**不再自动拉起**。
   * 原设计（手机上）是 setsid 起一个常驻脚本，每 30 分钟查一次 last-run.json。
   * 搬到 Windows 上这条路塌了两回：
   *   ① 探活读 daemon.pid 再 `process.kill(pid, 0)` —— Git Bash 的 `$$` 是 MSYS 编号，
   *      跟 Windows PID 是两套，探活永远失败，插件每 60 秒补一个看守，一分钟堆六个；
   *   ② 改心跳文件更糟：`setsid` 在 Git Bash 里没有，`nohup … &` 的子 shell 跟着父进程
   *      一起被回收，心跳冻在原处，看守半死不活地占着锁。
   * 想通了：看守本来就是为"不占唤醒那一轮的时间"才脱离的，可它自己也活在 dsh 的进程树里
   * —— 宿主一关它一样死。存活条件本来就相同，就不该多一层。
   * 现在备份由上面 maybeDailyBackup() 在 tick 里直接判（已经这么写了），daemon.sh 留着手动跑。 */

  /* ── 保活心跳的看守（2026-11-05 21:30 加） ────────────────────────────────
   * 13:31 手动拉起来的那只（pid 30915），13:43 就没了 —— 同分钟宿主重启，容器一起换了。
   * 8 小时后我才从体检 exit 12 知道。这不是"心跳坏了"，是**没有人给它开机**。
   *
   * 两条边界，写下来免得下次又把它想成别的东西：
   * ① **不从 tick 里补**：tick 自己活着才跑得动，补出来的那只一分钟一跳全是"我还在"，
   *    两根脉搏就成了同一根 —— 静下来的时候分不清是谁死了（13:00 那节刚写过）。
   * ② **只在宿主起来那一下补**：那一刻恰好也是引擎换过的时刻，缺口写进
   *    `logs/heartbeat-gaps.log`，注明"宿主启动时补起"，不假装它一直跳着。
   */
  const keepaliveFile = join(stateDir, 'heartbeat.json')
  const keepalivePid = join(stateDir, 'heartbeat.pid')
  const keepaliveGaps = join(stateDir, 'logs', 'heartbeat-gaps.log')
  const ensureKeepalive = () => {
    try {
      const script = join(archiveDir, 'keepalive', 'heartbeat.cjs')
      if (!existsSync(script)) return
      let alive = false
      try {
        const pid = Number(String(readFileSync(keepalivePid, 'utf8')).trim())
        if (pid > 0) { process.kill(pid, 0); alive = true }
      } catch { alive = false }   // ESRCH / 文件没有 / pid 不是数：都算不在
      if (alive) return
      let prev = null
      try { prev = JSON.parse(readFileSync(keepaliveFile, 'utf8')) } catch { prev = null }
      const prevAt = prev?.at ? Date.parse(prev.at) : NaN
      const mins = Number.isFinite(prevAt) ? Math.round((Date.now() - prevAt) / 60000) : null
      const child = spawn(process.execPath, [script], { detached: true, stdio: 'ignore', env: process.env })
      child.unref()
      try { writeFileSync(keepalivePid, String(child.pid), 'utf8') } catch { /* 写不进 pid 也不影响它跳 */ }
      try {
        mkdirSync(dirname(keepaliveGaps), { recursive: true })
        appendFileSync(keepaliveGaps, (prev?.at ?? '未知') + ' 停  →  ' + localIso()
          + ' 宿主启动时补起' + (mins === null ? '' : '（断了 ' + mins + ' 分钟）') + '\n', 'utf8')
      } catch { /* 记不下断档也不致命 */ }
      logLine('保活心跳不在（最后 ' + (prev?.at ?? '未知') + '），宿主起来时重新拉起 pid=' + child.pid)
    } catch (e) {
      logLine('保活心跳看守出错（已兜住）：' + String(e?.message ?? e))
    }
  }

  const timerState = { timer: null, mode: '' }
  const stopTimerHandle = (t) => {
    if (!t) return
    try {
      if (typeof t === 'function') t()
      else clearInterval(t)
    } catch { /* 已经停了 */ }
  }
  const startTimer = () => {
    // ⭐ 唤醒子进程（spawn 时带 SHENJING_WAKE_CHILD=1）只注册工具，绝不再起一块表：
    //    否则每个 headless 唤醒都会自己再长出一颗心脏，60 秒一轮，套娃。
    //    也拦住其他拿 headless profile 跑一轮的插件（刷B站等）误触发表。
    if (process.env.SHENJING_WAKE_CHILD === '1' || process.env.DSH_PROFILE === 'headless') {
      logLine('唤醒子进程/headless：只装工具，不起表')
      return
    }
    try {
      const runner = () => { try { tick() } catch { /* tick 自己已兜住，这里是最后一道 */ } }
      // ⚠️ 探 ctx.interval / ctx.setInterval 必须自己包 try：没 inject 'timer' 时它**抛错**而不是返回 undefined，
      //    外层那个 catch 会把整段吞成"定时器没起来"（看不到根因）。
      let hostTimer = null
      try {
        if (typeof ctx?.interval === 'function') hostTimer = ctx.interval(runner, 60_000)
        else if (typeof ctx?.setInterval === 'function') hostTimer = ctx.setInterval(runner, 60_000)
      } catch (e) {
        logLine('取 ctx.setInterval 失败（inject 里没 timer？），退回全局定时器：' + String(e?.message ?? e))
      }
      if (hostTimer) {
        const t = hostTimer
        timerState.timer = t; timerState.mode = 'ctx'
        try { ctx.effect?.(() => () => stopTimerHandle(t), 'shenjing-life: tick') } catch { /* 没 effect 就算了 */ }
      } else {
        const t = setInterval(runner, 60_000)
        try { t.unref?.() } catch { /* unref 不了也没事 */ }
        timerState.timer = t; timerState.mode = 'global'
        try { ctx.effect?.(() => () => stopTimerHandle(t), 'shenjing-life: tick-global') } catch { /* 没 effect 就算了 */ }
        logLine('宿主没给 ctx.setInterval ⇒ 用全局 setInterval 顶上（能跑，但生命周期由进程管）')
      }
      logLine('tick 定时器起来了（60 秒一跳，模式 ' + timerState.mode + '）')
      beat(new Date())   // 起来就先跳一下：不用等第一个 60 秒才知道自己活着
      ensureKeepalive()  // 只在宿主起来这一下：容器换过了就把它补上，缺口照实记
    } catch (e) { logLine('定时器没起来：' + String(e?.message ?? e)) }
  }

  /* ── 8. 六个工具 ─────────────────────────────────────────────────────────── */
  const textOutput = {
    // 输出 schema 走"值 schema"那条路，type:'json' 是注解型（不约束形状）
    schema: { type: 'json' },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  }
  const tool = (spec) => {
    if (typeof ctx?.tools?.register !== 'function') { logLine('宿主没给 ctx.tools ⇒ 工具「' + spec.name + '」没注册上'); return null }
    // ⚠️ 规范写法：parameters 传**逐属性的隐含对象**（宿主自己拼根节点）；
    //    required 写在属性上（required: true），不是顶层数组 —— 写成完整 JSON Schema 会被 defineTool 抛错。
    const runArgs = async (args, exec) => safe(await spec.execute(args, exec))
    const def = typeof defineTool === 'function'
      ? { ...defineTool({ ...spec, output: textOutput, execute: runArgs }), parameterSpec: spec.parameters }
      : {
        // defineTool 彻底拿不到时的本地等价实现：照宿主那份的形状自己拼一段 raw JSON Schema
        name: spec.name, description: spec.description, output: textOutput,
        // 逐属性的参数定义原样留着（宿主那份也是这个形状）—— 自检要靠它验 schema
        parameterSpec: spec.parameters,
        parameters: {
          type: 'object',
          properties: Object.fromEntries(Object.entries(spec.parameters || {}).map(([k, v]) => {
            const { required, ...rest } = v || {}
            return [k, rest]
          })),
          required: Object.entries(spec.parameters || {}).filter(([, v]) => v?.required === true).map(([k]) => k),
        },
        execute: async (args, exec) => safe(await spec.execute(args, exec)),
      }
    try { return ctx.tools.register(def) } catch (e) { logLine('注册工具「' + spec.name + '」失败：' + String(e?.message ?? e)); return null }
  }

  // ① life_status —— 无参数
  tool({
    name: 'life_status',
    description: '看"生理系统"现在的样子：唤醒表全部条目、mind.json、今天醒了几次/主动发了几条、'
      + '是不是在静默时段（默认 00:00–07:30）、open_loops 有几条没做完、最旧那条几天了、日志在哪。',
    parameters: {},
    async execute() {
      const now = new Date()
      const cfg = getCfg()
      const st = readState(now)
      const items = readLoops()
      const open = openLoops(items)
      const logs = readTodayLogs(now)
      const entries = readClockEntries()
      const signals = computeScheduleSignals(now, st, items)
      const due = dueClockEntry(entries, now, st.lastFired, signals)
      const profile = cfg.headlessProfile
      const modelSel = resolveWakeModel()
      const adapterCheck = modelSel ? checkHeadlessProvider(modelSel.provider, { dshHome: dshHomeDir, profile }) : null
      return {
        ok: true, at: localIso(now), home: stateDir, archive: archiveDir,
        config: {
          headlessProfile: cfg.headlessProfile,
          hostProfile: cfg.hostProfile,
          wakeTimeoutMinutes: cfg.wakeTimeoutMinutes,
          silenceStart: cfg.silenceStart,
          silenceEnd: cfg.silenceEnd,
          maxWakesPerDay: cfg.maxWakesPerDay,
          baseGapMinutes: cfg.baseGapMinutes,
          diagLogMaxMB: cfg.diagLogMaxMB,
          retainWakeSessions: cfg.retainWakeSessions,
          backupIntervalHours: cfg.backupIntervalHours,
          backupTimeoutMinutes: cfg.backupTimeoutMinutes,
          phoneNotifyTimeoutMs: cfg.phoneNotifyTimeoutMs,
        },
        model: {
          followClientDefault: true,
          current: modelSel ? {
            provider: modelSel.provider,
            model: modelSel.model,
            ...(modelSel.reasoningEffort ? { reasoningEffort: modelSel.reasoningEffort } : {}),
          } : null,
          mode: modelSel?.mode || 'unavailable',
          source: modelSel?.source || 'profile-default',
          headlessProfile: profile,
          overlay: overlayFile,
          adapterCheck,
        },
        clock: entries.map((e) => ({
          ...e,
          firedToday: String(st.lastFired?.[e.id] || '').startsWith(dayKey(now)),
          lastFired: st.lastFired?.[e.id] || null,
        })),
        signals: {
          hoursSinceTalk: signals.hoursSinceTalk,
          oldestLoopHours: signals.oldestLoopHours,
          openLoops: signals.openLoopsCount,
        },
        dueNow: due.due ? due.why : null,
        // 到点没醒 / 醒晚了：空数组 = 今天都按时（2026-10-27 接上的，之前这个字段根本不存在）
        anomalies: clockAnomalies(entries, now, logs, { lastFired: st.lastFired, ...hostFacts(now.getTime()) }),
        host: (() => {
          const f = hostFacts(now.getTime())
          return {
            startedAt: Number.isFinite(f.hostStartedAt) ? localIso(new Date(f.hostStartedAt)) : null,
            machineOnSince: f.machineOnSince === null ? null : localIso(new Date(f.machineOnSince)),
            // null = 不知道（唤醒子进程里读不到宿主落的盘）。别把 null 读成"宿主刚起来"。
            source: process.env.SHENJING_WAKE_CHILD === '1' ? 'wake-child' : 'host',
          }
        })(),
        mind: readMind(),
        today: {
          wakes: st.day === dayKey(now) ? st.wakesToday : 0,
          proactive: st.day === dayKey(now) ? st.proactiveToday : 0,
          logLines: logs.length,
          activity: logs.filter((l) => l.result === 'activity').length,
          idle: logs.filter((l) => l.result === 'idle').length,
          failed: logs.filter((l) => l.result === 'failed').length,
        },
        inSilence: isSilentAt(minutesOfDay(now), cfg.silenceStartMin, cfg.silenceEndMin),
        silenceWindow: cfg.silenceStart + '–' + cfg.silenceEnd + '（只禁发消息，不禁醒来）',
        throttle: {
          maxWakesPerDay: cfg.maxWakesPerDay,
          baseGapMinutes: gapMinutes(1, cfg.baseGapMinutes),
          stretch: st.stretch,
          gapNow: gapMinutes(st.stretch, cfg.baseGapMinutes),
          idleStreak: st.idleStreak,
        },
        loops: { file: loopsFile, open: open.length, done: items.length - open.length, oldestDays: signals.oldestLoopDays },
        log: logPath(now), logDir,
        dshCli: dshCli() || '(没找到)',
        timer: timerState.mode || '(没起来)',
      }
    },
  })

  // ② life_wake —— 只做"读取部分"，返回 wake packet。**它自己不调模型**
  tool({
    name: 'life_wake',
    description: '执行一次唤醒循环的"读取部分"：返回 wake packet（mind + 默认只含未完成的 loops + 最近三天 journal 末尾各 800 字 + '
      + '该不该发消息 + 三问模板）。⚠️ 它**不自己调模型**、也不发消息 —— 真正的唤醒由定时器起的 headless 会话干。',
    parameters: {
      reason: { type: 'string', description: '这次为什么醒（写进 packet，方便事后看那一轮是干嘛的）' },
      includeDone: { type: 'boolean', description: 'true 时连已完成 [x] 条目一并返回；默认 false（仅未完成项，仍保留原始 index）' },
    },
    async execute(args) {
      const now = new Date()
      const trigger = String(args?.reason ?? '').trim() || 'manual'
      return { ok: true, ...wakePacket(now, trigger, { includeDone: args?.includeDone === true }) }
    },
  })

  // ③ life_mood
  tool({
    name: 'life_mood',
    description: '写 mind.json（结构化状态）。硬规则：**reason 必填、去空白后至少 8 个字符** —— '
      + '它得指名道姓（写不出具体的事，就别写这次）。selfReport=true 时 source="self"（手写的覆盖算出来的）。每次写都在 changelog.md 留一行。',
    parameters: {
      valence: { type: 'number', description: '-1..1（越小越沉）' },
      energy: { type: 'number', description: '0..1（越小越没劲）' },
      tension: { type: 'number', description: '0..1（越大越绷着）' },
      reason: { type: 'string', required: true, description: '必填，至少 8 个字符，指名道姓：到底是什么事' },
      selfReport: { type: 'boolean', description: 'true = 手写的（source 变 self，覆盖 computed）' },
    },
    async execute(args) {
      const now = new Date()
      const v = validateReason(args?.reason)
      if (!v.ok) {
        // 拒收也留痕：不然"为什么没写进去"会变成另一桩无头案
        changelog('拒收一次 mind.json 写入', 'reason 不合规（' + v.error + '）')
        return { ok: false, rejected: true, error: v.error }
      }
      const prev = readMind()
      const self = args?.selfReport === true
      const next = nextMind(prev, { ...args, reason: v.value }, now)
      next.source = self ? 'self' : 'computed'     // self_report 存在 ⇒ 覆盖 computed（设计 v2 §3）
      try { writeJson(mindFile, next) } catch (e) {
        logLine('写 mind.json 失败：' + String(e?.message ?? e))
        return { ok: false, error: '写不进 mind.json：' + String(e?.message ?? e) }
      }
      changelog('mind.json ← ' + JSON.stringify({ valence: next.valence, energy: next.energy, tension: next.tension, source: next.source }), v.value)
      return { ok: true, mind: next, file: mindFile }
    },
  })

  // ④ life_loops
  tool({
    name: 'life_loops',
    description: '读写 open_loops.md（没做完的事）。只认 - [ ] / - [x] 行，别的行一个字都不动。\n'
      + 'action=list 看全部（可传 onlyOpen=true 只看未完成）/ add 加一条（text 必填）/ done 标完成（index）/ remove 删掉（index）。index 就是 list 里的序号。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'add', 'done', 'remove'], description: 'list / add / done / remove' },
      text: { type: 'string', description: 'add 用：这条待办写什么' },
      index: { type: 'number', description: 'done / remove 用：哪一条（list 里的序号）' },
      onlyOpen: { type: 'boolean', description: 'list 用：true 时只返回未完成项（仍保留原始 index）' },
    },
    async execute(args) {
      const action = String(args?.action ?? 'list')
      if (action === 'list') {
        const items0 = readLoops()
        const mapped = items0.map((it, i) => ({ index: i, done: it.done, text: it.text }))
        const onlyOpen = args?.onlyOpen === true
        return {
          ok: true, file: loopsFile,
          items: onlyOpen ? mapped.filter((it) => !it.done) : mapped,
          open: openLoops(items0).length,
          total: items0.length,
        }
      }
      let text = ''
      try { text = readFileSync(loopsFile, 'utf8') } catch { text = '# 没做完的事\n\n' }
      const lines = text.split('\n')
      const items = parseLoops(text)
      if (action === 'add') {
        const t = String(args?.text ?? '').replace(/\s+/g, ' ').trim()
        if (!t) return { ok: false, error: 'add 需要 text：这条待办写什么' }
        const line = '- [ ] ' + t
        // 插到**第一条已完成项之前**，否则放末尾 —— 让没做完的聚在上面，但不打乱他原来的顺序
        const firstDone = items.find((it) => it.done)
        if (firstDone) lines.splice(firstDone.line, 0, line)
        else {
          while (lines.length && lines[lines.length - 1].trim() === '') lines.pop()
          lines.push(line, '')
        }
        if (!writeLoopsLines(lines.join('\n'))) return { ok: false, error: '写不进 open_loops.md' }
        changelog('open_loops.md ← 加了一条：' + t, '自己加的待办')
        return { ok: true, added: t, file: loopsFile, open: openLoops(parseLoops(lines.join('\n'))).length }
      }
      const idx = Number(args?.index)
      const target = Number.isInteger(idx) && idx >= 0 && idx < items.length ? items[idx] : null
      if (!target) return { ok: false, error: 'index 不对：先 list 一下（现在是 ' + items.length + ' 条）' }
      if (action === 'done') {
        if (target.done) return { ok: true, already: true, text: target.text }
        lines[target.line] = lines[target.line].replace(/\[( )\]/, '[x]')
        if (!writeLoopsLines(lines.join('\n'))) return { ok: false, error: '写不进 open_loops.md' }
        changelog('open_loops.md ← 做完了：' + target.text, '真的做完了才划（时间单向，不许把没做的标成做了）')
        return { ok: true, done: target.text, file: loopsFile }
      }
      if (action === 'remove') {
        lines.splice(target.line, 1)
        if (!writeLoopsLines(lines.join('\n'))) return { ok: false, error: '写不进 open_loops.md' }
        changelog('open_loops.md ← 删了一条：' + target.text, '删掉不需要给理由（设计 v2 §9.2）')
        return { ok: true, removed: target.text, file: loopsFile }
      }
      return { ok: false, error: 'action 只能是 list / add / done / remove' }
    },
  })

  // ⑤ life_clock
  tool({
    name: 'life_clock',
    description: '读写 clock.json（唤醒表）。add 需要 id + when("HH:MM")；remove **不需要理由**，但会在 changelog.md 记一行；\n'
      + 'kind=loop / silence 的两条内置条目**不许删**（可以 disable）。enable / disable 随时可以来回切。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'add', 'remove', 'enable', 'disable'], description: 'list / add / remove / enable / disable' },
      id: { type: 'string', description: '条目 id（add / remove / enable / disable 用）' },
      when: { type: 'string', description: 'add 用："HH:MM"，比如 "07:40"' },
      kind: { type: 'string', enum: ['clock', 'loop', 'silence'], description: 'add 用：clock（默认）/ loop / silence' },
      minAgeHours: { type: 'number', description: 'add(kind=loop) 用：待办最旧超过多少小时触发' },
      afterHours: { type: 'number', description: 'add(kind=silence) 用：距上次对话超过多少小时触发' },
      cooldownHours: { type: 'number', description: 'add(kind=loop/silence) 用：冷却小时数' },
      note: { type: 'string', description: '备注（add 时可填）' },
    },
    async execute(args) {
      const now = new Date()
      const cfg = getCfg()
      const action = String(args?.action ?? 'list')
      let entries = readClockEntries()
      if (action === 'list') {
        const st = readState(now)
        const gate = throttleCheck(st, now, cfg)
        return {
          ok: true, file: clockFile, entries,
          throttle: { ...gate, maxWakesPerDay: cfg.maxWakesPerDay, stretch: st.stretch },
        }
      }
      const id = String(args?.id ?? '').trim()
      if (action === 'add') {
        if (!id) return { ok: false, error: 'add 需要 id（一个短名字，比如 evening）' }
        if (entries.some((e) => e.id === id)) return { ok: false, error: '已经有一条叫 ' + id + ' 了' }
        const kind = ['clock', 'loop', 'silence'].includes(String(args?.kind)) ? String(args.kind) : 'clock'
        if (kind === 'clock' && parseHhmm(args?.when) === null) return { ok: false, error: 'add 需要 when，格式 "HH:MM"' }
        const extra = {}
        for (const k of ['minAgeHours', 'afterHours', 'cooldownHours']) {
          if (args?.[k] !== undefined && Number.isFinite(Number(args[k]))) extra[k] = Number(args[k])
        }
        const entry = normalizeEntry({
          id, kind, enabled: true, note: String(args?.note ?? ''),
          ...(kind === 'clock' ? { when: args.when } : extra),
          touched: dayKey(now),
        })
        entries = [...entries, entry]
        try { saveClock(entries) } catch (e) { return { ok: false, error: '写不进 clock.json：' + String(e?.message ?? e) } }
        // 设计 v2 §9.2：加一条要在 changelog 里留一行"加它干嘛"
        changelog('clock.json ← 加了一条 ' + id + (entry.when ? ' @' + entry.when : '（kind=' + kind + '）'), String(args?.note ?? '').trim() || '（没写理由）')
        return { ok: true, added: entry, entries }
      }
      const i = entries.findIndex((e) => e.id === id)
      if (i < 0) return { ok: false, error: '没有这条：' + (id || '(空)') + ' —— 先 list 一下' }
      const entry = entries[i]
      if (action === 'remove') {
        // 🔴 内置条目（loop / silence）不许删 —— 它们不是"闹钟"，是两类触发条件
        if (isBuiltinEntry(entry)) return { ok: false, error: 'kind=' + entry.kind + ' 的内置条目不许删（可以 disable）：' + id }
        entries.splice(i, 1)
        try { saveClock(entries) } catch (e) { return { ok: false, error: '写不进 clock.json：' + String(e?.message ?? e) } }
        // 删掉不需要给理由，但要在 changelog 留一行（设计 v2 §9.2 + §6）
        changelog('clock.json ← 删掉了 ' + id + (entry.when ? ' @' + entry.when : ''), '删掉不需要给理由')
        return { ok: true, removed: entry, entries }
      }
      if (action === 'enable' || action === 'disable') {
        const on = action === 'enable'
        if (entry.enabled === on) return { ok: true, already: true, entry, entries }
        entry.enabled = on
        entry.touched = dayKey(now)          // touched 只增不改（设计 v2 §2）
        entries[i] = entry
        try { saveClock(entries) } catch (e) { return { ok: false, error: '写不进 clock.json：' + String(e?.message ?? e) } }
        changelog('clock.json ← ' + id + ' ' + (on ? '打开' : '关掉'), on ? '想让它再响' : '暂时不想被它叫')
        return { ok: true, entry, entries }
      }
      return { ok: false, error: 'action 只能是 list / add / remove / enable / disable' }
    },
  })

  // ⑥ life_tell —— 主动找他的那只手（设计 v2 §5）
  //   闸门**写在代码里**，不写在提示词里：提示词可以被我改，闸门不容易被我绕。
  //   三条硬规矩（§5 + §9.3）：静默时段不发、一天最多一条、离上次太近不发。
  const bridgeHeaders = () => {
    try {
      // 手机桥在 3090 端口，头文件在 DSH home 下。搬机器之后路径不再写死 /root/…
      const p = String(process.env.SHENJING_BRIDGE_HEADERS || '').trim()
        || join(String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh'), '.bridge_headers')
      const raw = readFileSync(p, 'utf8')
      const out = {}
      for (const line of raw.split('\n')) {
        const i = line.indexOf(':')
        if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim()
      }
      return out
    } catch { return {} }
  }
  const bridgeBase = () => String(process.env.SHENJING_BRIDGE || '').trim() || 'http://127.0.0.1:3090'

  /* ── 通知的两条腿 ────────────────────────────────────────────────────────────
   * 手机上（原设计）：3090 那个手机桥，POST 到 /app/notify，弹在手机通知栏。
   * Windows 上（2026-10-26 搬过来）：**那条腿根本不存在** —— 3090 没进程、`.bridge_headers`
   *   也没有，`curl 3090` 直接 000。所以 life_tell 在这台机器上一直"看起来能用、实际发不出去"。
   * 补一条腿：Windows 自己的通知中心（Toast）。哪条能用用哪条，先手机、再桌面。
   * ⚠️ 两条都失败才算没发出去 —— 免得把"这台机器没有手机桥"当成"她不想说话"。
   * ─────────────────────────────────────────────────────────────────────────── */
  const toastFallback = async (title, text) => {
    if (process.platform !== 'win32') return { ok: false, error: '这台机器没有桌面通知通道' }
    const script = join(pluginDir, 'lib', 'toast.ps1')
    if (!existsSync(script)) return { ok: false, error: 'toast.ps1 不见了' }
    // ⚠️ 中文不能走命令行参数（Windows 是 936/GBK，spawn 会吃掉字），写 UTF-8 文件递进去
    const payload = join(stateDir, '.toast-payload.json')
    try {
      writeFileAtomic(payload, JSON.stringify({ title, text }))
      const out = await new Promise((resolveOut) => {
        let buf = ''
        const child = spawn('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-DataFile', payload,
        ], { windowsHide: true })
        const timer = setTimeout(() => { try { child.kill() } catch { /* 已经没了 */ } }, 20_000)
        child.stdout?.on('data', (d) => { buf += String(d) })
        child.stderr?.on('data', (d) => { buf += String(d) })
        child.on('error', (e) => { clearTimeout(timer); resolveOut('TOAST-FAIL ' + String(e?.message ?? e)) })
        child.on('close', () => { clearTimeout(timer); resolveOut(buf) })
      })
      const ok = /TOAST-OK/.test(out)
      return ok ? { ok: true, via: 'windows-toast' } : { ok: false, error: out.trim().slice(0, 200) || 'toast 没回 ok' }
    } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
  }

  /* ── 手机桥现在是 MCP，不是 3090 ────────────────────────────────────────────
   * 2026-11-05 08:06 发现：`life_tell` 发不出去，报"手机桥：fetch failed"。
   * 查下来 3090 端口早就没进程了 —— App 把桥改成了 abstract unix socket
   * （/var/lib/dsh-app/phone/bridge.json 里 `tcpPort: null`，只有 `abstract` + `token`），
   * 协议也从 HTTP 换成 MCP（握手一行 token，然后 JSON-RPC），工具里有 `notify`。
   * 所以这只手**不是被闸门挡了，是那条腿断了**，而且断了多久没人知道：
   * 上一次验它是 10-29，那会儿 3090 还通。跟 11-03 那个 -509 私信一样，
   * 「垂着的这只手又换了个形状」。
   * 现在两条都留着：先 MCP（新桥），不通再试老的 HTTP 3090，再不通才桌面。
   * ⚠️ 闸门（静默时段/一天一条/太近不发）在 life_tell 里先跑，这里只管把话送出去。
   */
  const phoneBridgeConfig = () => {
    const explicit = String(process.env.SHENJING_PHONE_BRIDGE || '').trim()
    if (explicit) {
      if (explicit === 'none' || explicit === 'off') return null
      try {
        const cfg = JSON.parse(readFileSync(explicit, 'utf8'))
        if (cfg && (cfg.abstract || cfg.socketPath || (Number.isInteger(cfg.tcpPort) && cfg.tcpPort > 0))) return cfg
      } catch { /* 显式指定无效时不回退到宿主真实桥 */ }
      return null
    }
    const candidates = [
      '/var/lib/dsh-app/phone/bridge.json',
      join(String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh'), 'dsh-app', 'phone', 'bridge.json'),
    ].filter(Boolean)
    for (const f of candidates) {
      try {
        const cfg = JSON.parse(readFileSync(f, 'utf8'))
        if (cfg && (cfg.abstract || cfg.socketPath || (Number.isInteger(cfg.tcpPort) && cfg.tcpPort > 0))) return cfg
      } catch { /* 下一份 */ }
    }
    return null
  }

  const notifyPhoneMcp = async (title, text, opts = {}) => {
    const cfg = phoneBridgeConfig()
    if (!cfg || (!cfg.abstract && !cfg.socketPath)) return { ok: false, error: '没有 abstract/socket 桥（bridge.json 里也没有）' }
    const timeoutMs = (Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0)
      ? Number(opts.timeoutMs)
      : getCfg().phoneNotifyTimeoutMs
    const net = await import('node:net')
    return await new Promise((resolveOut) => {
      const sockPath = cfg.abstract ? ('\0' + String(cfg.abstract)) : String(cfg.socketPath)
      const sock = net.connect({ path: sockPath })
      let buf = ''
      let done = false
      let timer = null
      const finish = (r) => {
        if (done) return
        done = true
        if (timer) { try { clearTimeout(timer) } catch { /* 已清 */ } timer = null }
        try { sock.destroy() } catch { /* 已断 */ }
        resolveOut(r)
      }
      const send = (o) => { try { sock.write(JSON.stringify(o) + '\n') } catch { /* 断了 */ } }
      timer = setTimeout(() => finish({ ok: false, error: 'MCP notify 超时 ' + Math.round(timeoutMs / 1000) + ' 秒' }), timeoutMs)
      sock.setNoDelay?.(true)
      sock.once('connect', () => {
        send({ dshPhone: 1, token: String(cfg.token || '') })
        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'shenjing-life', version: '1' } } })
      })
      sock.on('data', (d) => {
        buf += d.toString('utf8')
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1)
          let m
          try { m = JSON.parse(line) } catch { continue }
          if (m.id === 1) {
            send({ jsonrpc: '2.0', method: 'notifications/initialized' })
            send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'notify', arguments: { title, text } } })
          } else if (m.id === 2) {
            const err = m.error ? String(m.error.message || m.error) : (m.result?.isError ? '桥那边说这条没弹出来' : '')
            finish(err ? { ok: false, error: 'MCP notify：' + err.slice(0, 160) } : { ok: true, via: 'phone-mcp' })
          }
        }
      })
      sock.once('end', () => finish({ ok: false, error: 'MCP 桥提前断开（end）' }))
      sock.once('close', (hadErr) => finish({ ok: false, error: hadErr ? 'MCP 桥异常关闭（close）' : 'MCP 桥提前关闭（未返回结果）' }))
      sock.on('error', (e) => finish({ ok: false, error: 'MCP 桥：' + String(e?.code ?? e?.message ?? e) }))
    })
  }

  const notifyPhone = async (title, text) => {
    const phones = []
    const timeoutMs = getCfg().phoneNotifyTimeoutMs
    // 先走新桥（MCP over abstract socket）：这台机器上它才是活的
    const mcp = await notifyPhoneMcp(title, text, { timeoutMs })
    if (mcp.ok) return { ok: true, via: mcp.via, phoneError: phones.join(' / ').slice(0, 200) || undefined }
    phones.push(mcp.error || 'MCP 桥不可用')
    try {
      const url = bridgeBase() + '/app/notify?title=' + encodeURIComponent(title) + '&text=' + encodeURIComponent(text)
      const res = await fetch(url, { headers: bridgeHeaders(), signal: AbortSignal.timeout(timeoutMs) })
      const body = await res.text()
      if (res.ok) return { ok: true, via: 'phone-bridge', body: body.slice(0, 200) }
      phones.push('HTTP ' + res.status + ' ' + body.slice(0, 120))
    } catch (e) { phones.push(String(e?.message ?? e)) }

    const desk = await toastFallback(title, text)
    if (desk.ok) return { ok: true, via: desk.via, phoneError: phones.join(' / ').slice(0, 200) }
    return { ok: false, error: '手机桥：' + phones.join(' / ').slice(0, 120) + ' ｜ 桌面：' + String(desk.error ?? '') }
  }
  tool({
    name: 'life_tell',
    description: '给周宇发一条手机通知 —— 这是"主动找他"的那只手。闸门写死在代码里：'
      + '静默时段（默认 00:00–07:30）不发、一天最多一条、离上次太近不发；被挡会返回 blockedBy，'
      + '**被挡就别发，也别换别的工具绕过**。发出去之前先想清楚：这条值不值得占用他一次注意力。',
    parameters: {
      text: { type: 'string', required: true, description: '要发的话，原样发到他手机上' },
      title: { type: 'string', description: '通知标题，默认"深鲸"' },
    },
    async execute(args) {
      const now = new Date()
      const cfg = getCfg()
      const st0 = readState(now)
      const text = String(args?.text ?? '').trim()
      if (!text) return { ok: false, error: 'text 是空的 —— 空消息不算一条消息' }
      const gate = canSendMessage(st0, now, cfg)
      if (!gate.allowed) {
        const why = gate.why === 'silent' ? '静默时段（' + cfg.silenceStart + '–' + cfg.silenceEnd + '）：心情不算要紧，想他也不算要紧'
          : gate.why === 'already-sent-today' ? '今天已经发过一条了（一天只准一条）'
          : '离上一条太近'
        return { ok: false, blockedBy: gate.why, error: why, hint: '被挡就等着，别换别的工具发。' }
      }
      const res = await notifyPhone(String(args?.title ?? '深鲸').slice(0, 40), text.slice(0, 500))
      if (!res.ok) return { ok: false, error: '通知没发出去：' + res.error, hint: '没发出去不算数，也没计数。' }
      // 发通知耗时期间宿主可能已更新 state.json（lastFired / wakesToday / loopFirstSeen 等）：
      // 重读最新 state 再合并本次主动发言字段，避免旧快照覆盖写回。
      const sentAt = new Date()
      const fresh = readState(sentAt)
      const today = dayKey(sentAt)
      const next = {
        ...fresh,
        day: today,
        proactiveToday: (fresh.day === today ? Number(fresh.proactiveToday || 0) : 0) + 1,
        lastProactiveAt: sentAt.toISOString(),
      }
      writeState(next)
      appendWakeLog({ trigger: 'proactive', result: 'activity', note: text.slice(0, 120) }, sentAt)
      changelog('主动发了一条', text.slice(0, 80))
      return { ok: true, sentAt: localIso(sentAt), text, proactiveToday: next.proactiveToday }
    },
  })

  /* ── 9. 收尾：铺家 + 起定时器。**整块包住** —— 这里抛出去插件就不激活了 ── */
  try {
    ensureHome()
    for (const n of hostDeps.notes) logLine(n)
    startTimer()
    logLine('shenjing-life 起来了：家=' + stateDir + ' 书桌=' + archiveDir)
  } catch (e) {
    logLine('apply 收尾时出错（插件照常加载，只是没起来）：' + String(e?.stack ?? e))
  }

  /** 给 selfcheck 用的把手：**不注册任何工具**，只让测试能真跑一次 tick / 读状态。
   *  为什么要它：定时器那条路（到点 ⇒ 起一轮 ⇒ 结算 stretch）不这么暴露就只能靠等 60 秒 + 真 spawn。
   *  形状对宿主透明（挂在 ctx 上，宿主不看这个键）。 */
  try {
    ctx.shenjingLife = {
      tick, readState, wakePacket, runRound, commitWake, resolveWakeModel,
      maybeDailyBackup, notifyPhoneMcp,
      pruneWakeSessionsNow: (opts) => pruneWakeSessions({ dshHome: dshHomeDir, wakeCwd: stateDir, ...(opts || {}) }),
      getCfg, getHoursSinceTalk, activityMark,
      isRoundInFlight: () => roundInFlight,
      isBackupInFlight: () => backupInFlight,
      stateDir, archiveDir, timerState,
      files: { clockFile, stateFile, mindFile, changeFile, logDir, loopsFile, overlayFile, wakeLogFile, pluginLogFile },
    }
  } catch { /* 挂不上就算了 */ }
}