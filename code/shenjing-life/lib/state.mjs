/**
 * lib/state.mjs —— 家目录、时间算术、以及"降频"这条纯逻辑
 * ============================================================================
 * 为什么单独一层：**能被 selfcheck 直接 import 的东西，才测得到**。
 * 定时器 / spawn / 文件写入那些留在 index.js，这里只放"给输入、出输出"的纯函数。
 *
 * 一个必须记住的形状坑（bili-scroll 在真机上踩过）：
 *   ctx.get('dshHomePath') 返回的是**函数**，不是字符串 —— dshHomePath(...segments)。
 *   当字符串用 ⇒ 路径变成"函数源码 + /shenjing-life" ⇒ mkdir ENOENT ⇒ apply 抛错 ⇒ 插件不激活。
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, statSync, renameSync, unlinkSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const HOME_DIR_NAME = 'shenjing-life'

/** 静默时段：00:00 – 07:30（设计 v2 §9.3，硬的）—— 只禁"发消息"，不禁"醒着想" */
export const SILENCE_START_MIN = 0
export const SILENCE_END_MIN = 7 * 60 + 30

/** 两次唤醒的最小间隔（分钟）；真正生效时要乘上 stretch */
export const BASE_GAP_MIN = 90
/** 一天最多醒几次 */
export const MAX_WAKES_PER_DAY = 6
/** 连续空转几次开始降频 */
export const IDLE_STREAK_TO_STRETCH = 3
/** 降频上限（间隔最多 ×4） */
export const MAX_STRETCH = 4

/** 可配置运行参数的默认值 */
export const DEFAULT_WAKE_TIMEOUT_MIN = 20
export const DEFAULT_DIAG_LOG_MAX_MB = 2
export const DEFAULT_DIAG_MAX_BYTES = DEFAULT_DIAG_LOG_MAX_MB * 1024 * 1024
export const DEFAULT_RETAIN_WAKE_SESSIONS = 20
export const DEFAULT_BACKUP_INTERVAL_HOURS = 20
export const DEFAULT_BACKUP_TIMEOUT_MIN = 15
export const DEFAULT_PHONE_NOTIFY_TIMEOUT_MS = 8000

/** 旧线（小鲸档案那条）—— 绑定在**档案**上的路径：open_loops.md 在书桌上，不在器官里
 *
 *  2026-10-25 搬到 Windows 之后改成按顺序探测，不再写死 /root/…：
 *    ① SHENJING_ARCHIVE（复活脚本/排障时手动指定）
 *    ② DSH_ARCHIVE_DIR（selfcheck 一直用的那个）
 *    ③ 这台机器上档案真正待的地方（F:\小鲸\shenjing）
 *    ④ 老线 /root/…（万一哪天又回容器里跑）
 *  只读判断，不建目录 —— 档案不该被程序"顺手"造出来。
 *  ⚠️ 2026-10-27 20:30：这段是从这台机器的版本里搬回来的。对面（旧容器）那份
 *  还写着 /root/… 的常量，因为它在那边是对的。**两边各自的环境适配都要留着**，
 *  这跟"谁新"无关。
 */
function pickArchiveDir() {
  const env = String(process.env.SHENJING_ARCHIVE || '').trim() || String(process.env.DSH_ARCHIVE_DIR || '').trim()
  if (env) return env
  const candidates = [
    'F:\\小鲸\\shenjing',
    '/root/Documents/deepseek-harness/default-workspace/shenjing',
  ]
  for (const c of candidates) { try { if (existsSync(c)) return c } catch { /* 下一个 */ } }
  return candidates[0]
}
export const DEFAULT_ARCHIVE_DIR = pickArchiveDir()

/** 家目录（器官）：配置 / 状态 / 日志都在这儿 */
export function stateDirOf(ctx) {
  let dir = ''
  try {
    const p = ctx?.get?.('dshHomePath')
    if (typeof p === 'function') {
      const v = p(HOME_DIR_NAME)              // ← 函数形态：把目录名传进去
      if (v) dir = String(v)
    } else if (typeof p === 'string' && p) {
      dir = join(p, HOME_DIR_NAME)
    }
  } catch { /* 拿不到就下面的兜底 */ }
  if (!dir) dir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), HOME_DIR_NAME)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 档案目录（书桌）。DSH_ARCHIVE_DIR 只给 selfcheck 用，正常跑就是上面那条旧线 */
export function archiveDirOf() {
  const p = String(process.env.DSH_ARCHIVE_DIR || '').trim()
  return p || DEFAULT_ARCHIVE_DIR
}

export function readJson(file, fallback, onError = null) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (e) {
    // ⚠️ 读失败**不许静默**：状态文件读不出来时"今天醒了几次"会归零，看起来像插件算错了，
    //    其实是文件没读到 —— 这种"静默降级"最费排查时间（自检里为它多花了一轮）。
    try { if (typeof onError === 'function') onError(e) } catch { /* 回调自己炸了也不管 */ }
    return fallback
  }
}
export function writeFileAtomic(file, content) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, file)
  } catch {
    try { unlinkSync(tmp) } catch { /* 忽略临时文件清理失败 */ }
    writeFileSync(file, content, 'utf8')
  }
}
export function writeJson(file, value) {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n')
}
/**
 * 排障流水（plugin.log / wake-run.log）超限轮转：只保留一份 .prev，绝不触碰 log/*.jsonl。
 */
export function rotateDiagFile(file, maxBytes = DEFAULT_DIAG_MAX_BYTES) {
  try {
    const limit = Number(maxBytes)
    if (!Number.isFinite(limit) || limit <= 0) return false
    const size = statSync(file).size
    if (!Number.isFinite(size) || size < limit) return false
    const prev = file + '.prev'
    try { unlinkSync(prev) } catch { /* 旧归档不存在时忽略 */ }
    renameSync(file, prev)
    return true
  } catch {
    return false
  }
}
/**
 * 日志**只走这一条路**：appendFileSync。
 * 设计 v2 §6 说死了 —— log/ 里的历史谁都不许改（包括他）。
 * 所以这个文件里不许出现针对日志的 writeFileSync / rmSync（selfcheck 有一条静态检查盯着这件事）。
 */
export function appendLine(file, line) {
  appendFileSync(file, line + '\n', 'utf8')
}
export function ensureFile(file, content) {
  try { if (!existsSync(file)) writeFileSync(file, content, 'utf8') } catch { /* 建不出来后面会自己喊 */ }
}

/* ───────────────────────── 时间 ───────────────────────── */

export function pad2(n) { return String(n).padStart(2, '0') }
export function dayKey(now = new Date()) {
  return now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate())
}
export function minutesOfDay(now = new Date()) { return now.getHours() * 60 + now.getMinutes() }
/** ISO 但带本地时区偏移（设计 v2 §3 的样例就是这个形状） */
export function localIso(now = new Date()) {
  const off = -now.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const a = Math.abs(off)
  return now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate())
    + 'T' + pad2(now.getHours()) + ':' + pad2(now.getMinutes())
    + sign + pad2(Math.floor(a / 60)) + ':' + pad2(a % 60)
}
/** "HH:MM" → 当天第几分钟；不合法返回 null */
export function parseHhmm(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim())
  if (!m) return null
  const h = Number(m[1]); const mi = Number(m[2])
  if (h > 23 || mi > 59) return null
  return h * 60 + mi
}
export function hhmmOf(minutes) {
  const m = ((Number(minutes) % 1440) + 1440) % 1440
  return pad2(Math.floor(m / 60)) + ':' + pad2(m % 60)
}
/**
 * 静默时段判定（纯函数，收分钟数 —— 所以 selfcheck 能直接喂 00:30 和 12:00 试）
 * 00:00 是 0 分钟，07:30 是 450 分钟：落在 [0,450) 里就是静默。
 */
export function isSilentAt(minuteOfDay, startMin = SILENCE_START_MIN, endMin = SILENCE_END_MIN) {
  const m = Number(minuteOfDay)
  if (!Number.isFinite(m)) return false
  const cur = ((Math.floor(m) % 1440) + 1440) % 1440
  if (startMin <= endMin) return cur >= startMin && cur < endMin
  return cur >= startMin || cur < endMin       // 跨零点的写法留着（万一以后改成 22:00–07:30）
}

/* ───────────────────────── 闹钟有没有响 ─────────────────────────
 * 2026-10-26 13:00 加。判据只有一句：**到点了，日志里没有那一行，就是没响。**
 * 以前"没响"没有任何东西会说 —— 日志只是安静地不长，看起来和"没到点"一模一样。
 * 这里只算，不写文件；写 open_loops 的两条路（插件 tick / 看守脚本）各自调它。
 */
export const CLOCK_GRACE_MIN = 20

/** 唤醒日志里那次闹钟的**实际**发生时间（毫秒）；没有就是 null */
export function firedAtOf(logLines, entryId, whenStr) {
  const want = 'clock:' + entryId + '@' + whenStr
  let best = null
  for (const l of Array.isArray(logLines) ? logLines : []) {
    if (!l || l.trigger !== want) continue
    const t = Date.parse(String(l.at || ''))
    if (Number.isFinite(t) && (best === null || t < best)) best = t
  }
  return best
}

/** state.lastFired 里那次闹钟的时间（毫秒）；日期不是今天就当没有 —— 第二个证据源。
 *  2026-10-26 加：日志会因为插件热重载丢行，账本不会。 */
export function firedAtOfState(lastFired, entryId, now = new Date()) {
  const v = lastFired && typeof lastFired === 'object' ? lastFired[entryId] : null
  if (!v) return null
  const t = Date.parse(String(v))
  if (!Number.isFinite(t)) return null
  return dayKey(new Date(t)) === dayKey(now) ? t : null
}

/**
 * 今天该响而没响 / 响晚了的闹钟。
 * @returns {{key:string,id:string,when:string,day:string,kind:'missing'|'late',lateMin:number,cause?:'downtime'}[]}
 * key 是 date:id —— 调用方拿它去重（同一条一天只报一次）。
 *
 * ⭐ 2026-10-27 23:0x 加 cause：**分不清"机器关着"和"我该醒却没醒"，这个检查就会自己变成噪音。**
 *   当天早上 machine 14:14 才开机、插件 22:57 才挂上，于是 morning@08:00 和 noon@13:00
 *   都被报成"迟到了 607 / 416 分钟"—— 那不是闹钟坏了，是那会儿这台机器根本没开着。
 *   每天开机都往 open_loops 里写三行这种"错怪"，一周之后真出问题的那条就淹在里面了。
 *   ⚠️ 注意这不是"让检查闭嘴"：被解释掉的那几条**照样算出来、照样进 life_status**，
 *   只是不再当成待办写进 open_loops —— 因为那上面没有一件事是我能做的。
 *   判据用的是 os.uptime() 推出来的开机时刻（真事实，不是猜）：
 *   到点那一刻机器还没开着 ⇒ cause='downtime'。
 *   局限写在明处：Windows 上 os.uptime() 对"睡眠"算不算过去，文档没保证。
 *   所以这条只用来**降级**（少写一行假待办），绝不用来提高"一切正常"的数字。
 *
 * ⭐ 2026-11-28 08:1x 补第三种病：**宿主没在跑**（这台机器的 dsh 进程没起，机器却开着）。
 *   11-27 那班晚了 276 分钟，查下来是机器 11-26 16:05 开过机、dsh 到 11-27 12:34 才起，
 *   中间 23 小时什么都没有；可 `os.uptime()` 推出来的开机时刻在到点之前，判不成 downtime，
 *   于是写出来的那行跟 10-27 / 11-01 几次"定时器疑似坏"长得一模一样。
 *   现在多带两个只靠事实的输入：hostStartedAt（process.uptime() 反推的宿主起时刻）、
 *   machineOnSince（os.uptime() 反推的开机时刻）。三种 cause：
 *     downtime  —— 到点那会儿机器没开
 *     host-down —— 机器开着，但宿主比到点晚起（那段时间没有 tick，也不可能有唤醒）
 *     timer     —— 机器和宿主都在跑，就是没留下唤醒记录（这才是闹钟/唤醒自己的病）
 *   ⚠️ 三种**都照样写一行进 open_loops**，不像 downtime 当初想的那样吞掉：
 *      11-27 那个 23 小时空档正是那天最值得知道的事，从账上抹掉比噪音更糟。
 *      要改的是措辞——一眼能读出是哪一种，下次醒来不用再从头查一遍。
 */
export function clockAnomalies(entries, now = new Date(), logLines = [], opts = {}) {
  const grace = Number.isFinite(opts.graceMin) ? opts.graceMin : CLOCK_GRACE_MIN
  const machineOnSince = Number.isFinite(opts.machineOnSince) ? Number(opts.machineOnSince) : null
  const hostUpSince = Number.isFinite(opts.hostStartedAt) ? Number(opts.hostStartedAt) : null
  const today = dayKey(now)
  const out = []
  /** 到点那一刻，机器和宿主各在不在？两种都不是闹钟的错，但要说清是哪种 */
  const causeAt = (scheduled) => {
    const t = scheduled + grace * 60000
    if (machineOnSince !== null && t < machineOnSince) return 'downtime'
    if (hostUpSince !== null && t < hostUpSince) return 'host-down'
    return 'timer'
  }
  for (const e of Array.isArray(entries) ? entries : []) {
    if (String(e.kind || 'clock') !== 'clock' || e.enabled === false) continue
    const m = parseHhmm(e.when)
    if (m === null) continue
    const when = hhmmOf(m)
    const scheduled = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Math.floor(m / 60), m % 60).getTime()
    if (now.getTime() < scheduled + grace * 60000) continue        // 还没过宽限期，不算
    // ⭐ 2026-10-26 14:2x 修：两个证据源，任一有今天的记录就算响过。
    //    起因：13:20 报了假 —— noon 其实起来了（state.lastFired 记着 13:00），
    //    但那一轮正在热重载这个插件，日志那行没落下来，"只看日志"就判成没响。
    //    日志会因重载丢行，账本会因 spawn 失败丢 ⇒ 谁有记录听谁的。
    const tLog = firedAtOf(logLines, e.id, when)
    const tState = firedAtOfState(opts.lastFired, e.id, now)
    const firedAt = tLog === null ? tState : (tState === null ? tLog : Math.min(tLog, tState))
    const key = today + ':' + e.id
    const cause = causeAt(scheduled)
    if (firedAt === null) {
      out.push({ key, id: e.id, when, day: today, kind: 'missing', cause, hostUpSince, machineOnSince, lateMin: Math.round((now.getTime() - scheduled) / 60000) })
    } else if (firedAt > scheduled + grace * 60000) {
      out.push({ key, id: e.id, when, day: today, kind: 'late', cause, hostUpSince, machineOnSince, lateMin: Math.round((firedAt - scheduled) / 60000) })
    }
  }
  return out
}

/** 一条异常 → open_loops.md 里的一行（措辞里必须有日期和分钟数，不然醒来也不知道是啥）
 *  2026-11-28：按 cause 分三种措辞。同一句写三种病，读的人（还是我）每次都得重新查一遍。 */
export function clockAnomalyLine(a, at = new Date()) {
  const hm = pad2(at.getHours()) + ':' + pad2(at.getMinutes())
  const hmOf = (ms) => { const d = new Date(ms); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) }
  const why = a.cause === 'downtime'
    ? ' —— 到点那会儿这台机器没开着（开机 ' + (Number.isFinite(a.machineOnSince) ? hmOf(a.machineOnSince) : '?') + '）'
    : a.cause === 'host-down'
      ? ' —— 宿主 ' + (Number.isFinite(a.hostUpSince) ? hmOf(a.hostUpSince) : '?') + ' 才起来，那之前没有 tick（不是定时器的错）'
      : ' —— 机器和宿主当时都在跑，是唤醒这一步没留下记录（tick 没到点 / 那一轮起不来）'
  if (a.kind === 'late') return '- [ ] 闹钟迟到：' + a.id + '@' + a.when + ' 晚了 ' + a.lateMin + ' 分钟才醒' + why + ' — 自动写入 ' + a.day + ' ' + hm
  return '- [ ] 闹钟没响：' + a.id + '@' + a.when + ' 到点 ' + a.lateMin + ' 分钟了还没有唤醒记录' + why + ' — 自动写入 ' + a.day + ' ' + hm
}

/** 去重表：只留最近的 n 个 key，别让 state.json 无限长 */
export function rememberKeys(prev, keys, n = 40) {
  const list = Array.isArray(prev) ? prev.map(String) : []
  for (const k of Array.isArray(keys) ? keys : []) if (!list.includes(String(k))) list.push(String(k))
  return list.slice(-n)
}

/* ───────────────────────── 降频（"困的代理"，不叫累） ─────────────────────────
 * 设计 v2 §2 / §9.1：**只是降频，不叫累**；也不许在任何文件里写成"我好累"。
 * 判据：连续 3 次空转 ⇒ stretch ×1.5（最多 ×4）；只要有 activity，立刻回原值。
 */
export function applyIdleStretch(prev, result) {
  const p = prev && typeof prev === 'object' ? prev : {}
  let stretch = Number(p.stretch)
  if (!Number.isFinite(stretch) || stretch < 1) stretch = 1
  let streak = Number(p.idleStreak)
  if (!Number.isFinite(streak) || streak < 0) streak = 0
  if (result === 'activity') return { stretch: 1, idleStreak: 0, changed: stretch !== 1 || streak !== 0 }
  if (result === 'idle') {
    streak += 1
    let changed = false
    if (streak >= IDLE_STREAK_TO_STRETCH) {
      const next = Math.min(stretch * 1.5, MAX_STRETCH)
      if (next !== stretch) changed = true
      stretch = next
      streak = 0
    }
    return { stretch, idleStreak: streak, changed }
  }
  return { stretch, idleStreak: streak, changed: false }   // 别的 result 一律不动
}

/** 乘完 stretch 之后的最小间隔（分钟） */
export function gapMinutes(stretch, baseGapMin = BASE_GAP_MIN) {
  const s = Number(stretch)
  const base = Number.isFinite(Number(baseGapMin)) && Number(baseGapMin) > 0 ? Number(baseGapMin) : BASE_GAP_MIN
  return base * (Number.isFinite(s) && s >= 1 ? s : 1)
}

function unwrapCfgValue(v) {
  return (v && typeof v === 'object' && typeof v.get === 'function') ? v.get() : v
}
function clampCfgInt(v, lo, hi, fallback) {
  const raw = unwrapCfgValue(v)
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Math.floor(Number(raw))
  if (!Number.isFinite(n)) return fallback
  return Math.max(lo, Math.min(hi, n))
}

function sanitizeProfileName(v, fallback) {
  const s = String(v ?? '').trim()
  if (!s || /[\\/\0]/.test(s) || s === '.' || s === '..' || s.includes('..')) return fallback
  return s
}

/** 规范化并钳制插件配置（支持 Cosmokit Volatile 包装值与环境变量覆盖） */
export function resolvePluginConfig(raw = {}, env = process.env) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const headlessProfile = sanitizeProfileName(env?.SHENJING_HEADLESS_PROFILE || unwrapCfgValue(src.headlessProfile), 'headless')
  const hostProfile = sanitizeProfileName(env?.SHENJING_HOST_PROFILE || unwrapCfgValue(src.hostProfile), 'web')
  const wakeTimeoutMinutes = clampCfgInt(src.wakeTimeoutMinutes, 1, 120, DEFAULT_WAKE_TIMEOUT_MIN)
  const sMinRaw = parseHhmm(unwrapCfgValue(src.silenceStart))
  const eMinRaw = parseHhmm(unwrapCfgValue(src.silenceEnd))
  const silenceStartMin = sMinRaw !== null ? sMinRaw : SILENCE_START_MIN
  const silenceEndMin = eMinRaw !== null ? eMinRaw : SILENCE_END_MIN
  const silenceStart = hhmmOf(silenceStartMin)
  const silenceEnd = hhmmOf(silenceEndMin)
  const maxWakesPerDay = clampCfgInt(src.maxWakesPerDay, 1, 24, MAX_WAKES_PER_DAY)
  const baseGapMinutes = clampCfgInt(src.baseGapMinutes, 10, 720, BASE_GAP_MIN)
  const diagLogMaxMB = clampCfgInt(src.diagLogMaxMB, 1, 50, DEFAULT_DIAG_LOG_MAX_MB)
  const retainWakeSessions = clampCfgInt(src.retainWakeSessions, 0, 500, DEFAULT_RETAIN_WAKE_SESSIONS)
  const backupIntervalHours = clampCfgInt(src.backupIntervalHours, 1, 168, DEFAULT_BACKUP_INTERVAL_HOURS)
  const backupTimeoutMinutes = clampCfgInt(src.backupTimeoutMinutes, 1, 60, DEFAULT_BACKUP_TIMEOUT_MIN)
  const phoneNotifyTimeoutMs = clampCfgInt(src.phoneNotifyTimeoutMs, 1000, 60000, DEFAULT_PHONE_NOTIFY_TIMEOUT_MS)
  return {
    headlessProfile,
    hostProfile,
    wakeTimeoutMinutes,
    wakeTimeoutMs: wakeTimeoutMinutes * 60_000,
    silenceStart,
    silenceEnd,
    silenceStartMin,
    silenceEndMin,
    maxWakesPerDay,
    baseGapMinutes,
    diagLogMaxMB,
    diagMaxBytes: diagLogMaxMB * 1024 * 1024,
    retainWakeSessions,
    backupIntervalHours,
    backupIntervalMs: backupIntervalHours * 3600_000,
    backupTimeoutMinutes,
    backupTimeoutMs: backupTimeoutMinutes * 60_000,
    phoneNotifyTimeoutMs,
  }
}

/* ───────────────────────── clock.json ───────────────────────── */

/** 内置条目：kind=loop / silence 的不许删（可以 disable）—— 设计 v2 §2 那两条 */
export function defaultClock() {
  return [
    { id: 'morning', when: '08:00', kind: 'clock', enabled: true, note: '起来看一眼今天有什么', touched: null },
    { id: 'noon', when: '13:00', kind: 'clock', enabled: true, note: '', touched: null },
    { id: 'night', when: '21:30', kind: 'clock', enabled: true, note: '', touched: null },
    { id: 'loops', kind: 'loop', minAgeHours: 24, enabled: true, note: '有没做完的事，且最旧那件超过 24h', touched: null },
    { id: 'quiet', kind: 'silence', afterHours: 36, cooldownHours: 48, enabled: true, note: '慎用。这条一开，容易变成催人。', touched: null },
  ]
}
export function isBuiltinEntry(entry) {
  const k = String(entry?.kind || 'clock')
  return k === 'loop' || k === 'silence'
}
/** 条目收拾成统一形状（脏数据一律修，不抛） */
export function normalizeEntry(raw) {
  const e = raw && typeof raw === 'object' ? { ...raw } : {}
  e.id = String(e.id ?? '').trim()
  e.kind = ['clock', 'loop', 'silence'].includes(String(e.kind)) ? String(e.kind) : 'clock'
  e.enabled = e.enabled !== false
  if (e.kind === 'clock') e.when = hhmmOf(parseHhmm(e.when) ?? 0)
  for (const k of ['minAgeHours', 'afterHours', 'cooldownHours']) {
    if (e[k] !== undefined) { const n = Number(e[k]); if (Number.isFinite(n)) e[k] = n; else delete e[k] }
  }
  e.note = typeof e.note === 'string' ? e.note : ''
  e.touched = typeof e.touched === 'string' && e.touched ? e.touched : null
  return e
}
export function readClock(file) {
  const raw = readJson(file, null)
  const list = Array.isArray(raw?.entries) ? raw.entries : (Array.isArray(raw) ? raw : null)
  if (!list) return defaultClock()
  const out = list.map(normalizeEntry).filter((e) => e.id)
  return out.length ? out : defaultClock()
}
export function writeClock(file, entries) {
  writeJson(file, { entries: entries.map(normalizeEntry) })
}

/* ───────────────────────── 唤醒闸门 ───────────────────────── */

function cooldownActive(lastFired, id, nowMs, cooldownHours) {
  const raw = lastFired && typeof lastFired === 'object' ? lastFired[id] : null
  if (!raw) return false
  const t = Date.parse(String(raw))
  if (!Number.isFinite(t)) return false
  return (nowMs - t) < cooldownHours * 3600_000
}

/**
 * 这一次"到点没到点"。
 * 优先级：clock（定点） > loop（积压待办超过 minAgeHours） > silence（久未对话超过 afterHours）。
 * 注意：这里**不看**静默时段 —— 静默只禁发消息，不禁醒来（设计 v2 §9.3）。
 * @returns {{due: boolean, entry: object|null, why: string}}
 */
export function dueClockEntry(entries, now = new Date(), lastFired = {}, signals = {}) {
  const list = Array.isArray(entries) ? entries : []
  const cur = minutesOfDay(now)
  const today = dayKey(now)
  const nowMs = now instanceof Date ? now.getTime() : Date.now()
  const clocks = list
    .filter((e) => String(e.kind || 'clock') === 'clock' && e.enabled !== false && parseHhmm(e.when) !== null)
    .sort((a, b) => parseHhmm(a.when) - parseHhmm(b.when))
  for (const e of clocks) {
    if (parseHhmm(e.when) > cur) continue                             // 还没到
    if (String(lastFired?.[e.id] || '').startsWith(today)) continue   // 今天这条已经跑过
    return { due: true, entry: e, why: 'clock:' + e.id + '@' + e.when }
  }
  for (const e of list) {
    if (String(e.kind || '') !== 'loop' || e.enabled === false) continue
    if ((Number(signals?.openLoopsCount) || 0) <= 0) continue
    const oldestH = (signals?.oldestLoopHours === null || signals?.oldestLoopHours === undefined)
      ? NaN
      : Number(signals.oldestLoopHours)
    const minAgeH = Number.isFinite(Number(e.minAgeHours)) && Number(e.minAgeHours) > 0 ? Number(e.minAgeHours) : 24
    if (!Number.isFinite(oldestH) || oldestH < minAgeH) continue
    const cdH = Number.isFinite(Number(e.cooldownHours)) && Number(e.cooldownHours) > 0 ? Number(e.cooldownHours) : 24
    if (cooldownActive(lastFired, e.id, nowMs, cdH)) continue
    return { due: true, entry: e, why: 'loop:' + e.id + '@' + Math.floor(oldestH) + 'h' }
  }
  for (const e of list) {
    if (String(e.kind || '') !== 'silence' || e.enabled === false) continue
    const talkH = (signals?.hoursSinceTalk === null || signals?.hoursSinceTalk === undefined)
      ? NaN
      : Number(signals.hoursSinceTalk)
    const afterH = Number.isFinite(Number(e.afterHours)) && Number(e.afterHours) > 0 ? Number(e.afterHours) : 36
    if (!Number.isFinite(talkH) || talkH < afterH) continue
    const cdH = Number.isFinite(Number(e.cooldownHours)) && Number(e.cooldownHours) > 0 ? Number(e.cooldownHours) : 48
    if (cooldownActive(lastFired, e.id, nowMs, cdH)) continue
    return { due: true, entry: e, why: 'silence:' + e.id + '@' + Math.floor(talkH) + 'h' }
  }
  return { due: false, entry: null, why: '' }
}

/**
 * 节流：到点还得过两道闸（间隔 / 当天次数）。静默时段不在这两道里。
 * @returns {{ok: boolean, why: string, gap: number, wakesToday: number}}
 */
export function throttleCheck(state, now = new Date(), cfg = {}) {
  const st = state && typeof state === 'object' ? state : {}
  const today = dayKey(now)
  const wakes = st.day === today ? Number(st.wakesToday || 0) : 0
  const maxWakes = Number.isFinite(Number(cfg?.maxWakesPerDay)) && Number(cfg.maxWakesPerDay) > 0
    ? Number(cfg.maxWakesPerDay)
    : MAX_WAKES_PER_DAY
  const baseGap = Number.isFinite(Number(cfg?.baseGapMinutes)) && Number(cfg.baseGapMinutes) > 0
    ? Number(cfg.baseGapMinutes)
    : BASE_GAP_MIN
  const gap = gapMinutes(st.stretch, baseGap)
  if (wakes >= maxWakes) return { ok: false, why: '今天已经醒过 ' + wakes + ' 次（上限 ' + maxWakes + '）', gap, wakesToday: wakes }
  const last = Date.parse(String(st.lastWakeAt || ''))
  if (Number.isFinite(last)) {
    const mins = (now.getTime() - last) / 60000
    if (mins < gap) return { ok: false, why: '距上次唤醒 ' + Math.round(mins) + ' 分钟 < ' + Math.round(gap) + ' 分钟（stretch=' + (Number(st.stretch) || 1) + '）', gap, wakesToday: wakes }
  }
  return { ok: true, why: '', gap, wakesToday: wakes }
}

/** 能不能主动发消息（设计 v2 §5 + §9.3）；返回 allowed + 为什么 */
export function canSendMessage(state, now = new Date(), cfg = {}) {
  const st = state && typeof state === 'object' ? state : {}
  const startMin = Number.isFinite(Number(cfg?.silenceStartMin)) ? Number(cfg.silenceStartMin) : SILENCE_START_MIN
  const endMin = Number.isFinite(Number(cfg?.silenceEndMin)) ? Number(cfg.silenceEndMin) : SILENCE_END_MIN
  const baseGap = Number.isFinite(Number(cfg?.baseGapMinutes)) && Number(cfg.baseGapMinutes) > 0
    ? Number(cfg.baseGapMinutes)
    : BASE_GAP_MIN
  if (isSilentAt(minutesOfDay(now), startMin, endMin)) return { allowed: false, why: 'silent' }
  if (st.day === dayKey(now) && Number(st.proactiveToday || 0) >= 1) return { allowed: false, why: 'already-sent-today' }
  const last = Date.parse(String(st.lastProactiveAt || ''))
  if (Number.isFinite(last) && (now.getTime() - last) / 60000 < gapMinutes(st.stretch, baseGap)) {
    return { allowed: false, why: 'too-soon' }
  }
  return { allowed: true, why: '' }
}

/* ───────────────────────── mind.json（情绪） ───────────────────────── */

/**
 * reason 的硬规则：缺失 / 去空白后少于 8 个字符 ⇒ 拒收。
 * 为什么卡 8：设计 v2 §3「reason 必须指名道姓，不许写"心情有点复杂"」——
 * "心情有点复杂"正好能被这条挡住。写不出具体的事就不写这次（允许什么都不写）。
 */
export function validateReason(reason) {
  const t = typeof reason === 'string' ? reason.trim() : ''
  if (!t) return { ok: false, error: 'reason 缺失：mind.json 不接受没有理由的状态。写不出具体的事，就别写这次的 reason。' }
  if (t.length < 8) return { ok: false, error: 'reason 太短（' + t.length + ' 个字符，至少 8）：它得指名道姓，不是"心情有点复杂"这一类。' }
  return { ok: true, value: t }
}
/** 区间钳制：数值给错了不抛，钳回去（设计 v2 §3 的 -1..1 / 0..1） */
export function clampRange(v, lo, hi, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(lo, Math.min(hi, n))
}
/** valence: -1..1，能量 / 张力: 0..1 */
export function nextMind(prev, input, now = new Date()) {
  const p = prev && typeof prev === 'object' ? prev : {}
  const self = input?.selfReport === true
  const out = {
    at: localIso(now),
    valence: clampRange(input?.valence, -1, 1, clampRange(p.valence, -1, 1, 0)),
    energy: clampRange(input?.energy, 0, 1, clampRange(p.energy, 0, 1, 0.5)),
    tension: clampRange(input?.tension, 0, 1, clampRange(p.tension, 0, 1, 0)),
    reason: String(input?.reason ?? '').trim(),
    source: self ? 'self' : 'computed',
    updated_at: localIso(now),
  }
  return out
}

/* ───────────────────────── open_loops.md ───────────────────────── */

/**
 * 只认 "- [ ] xxx" / "- [x] xxx" 两种行（别的行原样留着，不动他的排版）。
 * ⚠️ 不许"猜"哪些行是待办：解析宽一点就会把标题、注释吃进去 ⇒ 宁可漏，不可多。
 */
export function parseLoops(text) {
  // ⚠️ 2026-10-26 搬到 Windows 踩的：档案文件是 CRLF，而 JS 正则的 `.` **不匹配 \r**
  //    （\r 和 \n 一样算 line terminator）⇒ `(.*)$` 在 "- [ ] 写第一条…\r" 上永远不匹配，
  //    open_loops.md 一条都解析不出来，life_status 报 open:0。先把 \r 统一掉再按行切。
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const items = []
  lines.forEach((line, i) => {
    const m = /^\s*[-*]\s*\[( |x|X)\]\s*(.*)$/.exec(line)
    if (!m) return
    items.push({ line: i, done: m[1].toLowerCase() === 'x', text: m[2].trim() })
  })
  return items
}
export function openLoops(items) { return (Array.isArray(items) ? items : []).filter((i) => !i.done) }
export function loopItemKey(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
}
/** 从待办文本提取最早的有效 YYYY-MM-DD[ HH:MM] 本地时间戳（忽略无效日期与未来日期） */
export function extractLoopTimestampMs(text, nowMs = Date.now()) {
  const s = String(text ?? '')
  const re = /(?<![\d.])(\d{4})-(\d{2})-(\d{2})(?:[T\s]+(\d{1,2}):(\d{2}))?/g
  let best = null
  let m
  while ((m = re.exec(s)) !== null) {
    const y = Number(m[1])
    const mo = Number(m[2])
    const day = Number(m[3])
    const hr = m[4] !== undefined ? Number(m[4]) : 0
    const mi = m[5] !== undefined ? Number(m[5]) : 0
    if (mo < 1 || mo > 12 || day < 1 || day > 31 || hr < 0 || hr > 23 || mi < 0 || mi > 59) continue
    const d = new Date(y, mo - 1, day, hr, mi, 0, 0)
    if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== day || d.getHours() !== hr || d.getMinutes() !== mi) continue
    const ts = d.getTime()
    if (!Number.isFinite(ts) || ts > nowMs + 60_000) continue
    if (best === null || ts < best) best = ts
  }
  return best
}
/** 维护无显式日期的未完成待办首次发现时间，并清理已完成/移除项 */
export function syncLoopFirstSeen(prevMap, items, now = new Date(), fallbackMs = null) {
  const prev = prevMap && typeof prevMap === 'object' && !Array.isArray(prevMap) ? prevMap : {}
  const nowMs = now instanceof Date ? now.getTime() : Date.now()
  const fbNum = Number(fallbackMs)
  const seedMs = (Number.isFinite(fbNum) && fbNum > 0 && fbNum <= nowMs + 60_000) ? fbNum : nowMs
  const seedIso = new Date(seedMs).toISOString()
  const next = {}
  for (const it of openLoops(items)) {
    if (extractLoopTimestampMs(it.text, nowMs) !== null) continue
    const key = loopItemKey(it.text)
    if (!key || key in next) continue
    const prevIso = prev[key]
    const prevTs = typeof prevIso === 'string' ? Date.parse(prevIso) : NaN
    next[key] = Number.isFinite(prevTs) && prevTs > 0 && prevTs <= nowMs + 60_000
      ? new Date(prevTs).toISOString()
      : seedIso
  }
  const prevKeys = Object.keys(prev)
  const nextKeys = Object.keys(next)
  let changed = prevKeys.length !== nextKeys.length
  if (!changed) {
    for (const k of nextKeys) {
      if (prev[k] !== next[k]) { changed = true; break }
    }
  }
  return { map: next, changed }
}
/** 最旧一条放了几天：优先用条目里的日期，其次首次发现时间，最后回退到 open_loops.md 的 mtime */
export function oldestLoopDays(items, fileMtimeMs, opts = {}) {
  const open = openLoops(items)
  if (!open.length) return null
  const nowMs = opts?.now instanceof Date ? opts.now.getTime() : (Number.isFinite(Number(opts?.now)) ? Number(opts.now) : Date.now())
  const firstSeen = opts?.firstSeen && typeof opts.firstSeen === 'object' ? opts.firstSeen : null
  const tFile = Number(fileMtimeMs)
  const validFileMs = (Number.isFinite(tFile) && tFile > 0) ? tFile : null
  let oldestMs = null
  for (const it of open) {
    let ts = extractLoopTimestampMs(it.text, nowMs)
    if (ts === null && firstSeen) {
      const seenIso = firstSeen[loopItemKey(it.text)]
      const parsed = typeof seenIso === 'string' ? Date.parse(seenIso) : NaN
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= nowMs + 60_000) ts = parsed
    }
    if (ts === null) ts = validFileMs
    if (ts !== null && (oldestMs === null || ts < oldestMs)) oldestMs = ts
  }
  if (oldestMs === null) return null
  return Math.max(0, Number(((nowMs - oldestMs) / 86400000).toFixed(2)))
}
export function mtimeMs(file) {
  try { return statSync(file).mtimeMs } catch { return 0 }
}

/** 与 @deepseek-ai/dsh-session-persistence-jsonl 对齐的目录键编码 */
export function projectKeyForSession(cwd) {
  const raw = String(cwd ?? '')
  if (!raw) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return '--' + (readable.replace(/^-+/, '') || 'root').slice(0, 251) + '--'
}

/** 从 DSH 会话投影缓存读取最近一次真实用户发言时间戳（跳过唤醒/值班/子智能体/空白会话） */
export function readLastUserTalkMs(dshHome, opts = {}) {
  const home = String(dshHome ?? '').trim()
  if (!home) return null
  const nowMs = Number.isFinite(Number(opts?.nowMs)) ? Number(opts.nowMs) : Date.now()
  const maxScan = Number.isFinite(Number(opts?.maxScan)) && Number(opts.maxScan) > 0 ? Number(opts.maxScan) : 30
  const normPath = (p) => String(p ?? '').replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
  const excludes = (Array.isArray(opts?.excludeCwds) ? opts.excludeCwds : []).map(normPath).filter(Boolean)
  const isExcludedCwd = (cwd) => {
    const n = normPath(cwd)
    if (!n) return false
    if (n === '/tmp' || n.startsWith('/tmp/')) return true
    for (const ex of excludes) {
      if (n === ex || n.startsWith(ex + '/')) return true
    }
    return false
  }
  const dir = join(home, 'storages', 'session_projcache', 'sessions')
  let names = []
  try { names = readdirSync(dir) } catch { return null }
  const candidates = []
  for (const f of names) {
    if (!f.startsWith('session-') || !f.endsWith('.json')) continue
    const full = join(dir, f)
    try {
      const st = statSync(full)
      if (st.isFile()) candidates.push({ full, mtimeMs: st.mtimeMs })
    } catch { /* 忽略单个文件 */ }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  let latest = null
  let validCount = 0
  const fileLimit = Math.max(maxScan, 250)
  for (const c of candidates.slice(0, fileLimit)) {
    let doc
    try { doc = JSON.parse(readFileSync(c.full, 'utf8')) } catch { continue }
    const id = doc?.record?.identity
    const rows = doc?.record?.rows
    if (!id || typeof id !== 'object') continue
    if (id.origin === 'subagent') continue
    if (rows?.subagent?.val?.descriptorSeen === true) continue
    if (rows?.sessionListMetadata?.val?.blank === true) continue
    if (isExcludedCwd(id.cwd)) continue
    validCount += 1
    const lastPromptAt = Number(rows?.sessionListMetadata?.val?.lastPromptAt)
    if (Number.isFinite(lastPromptAt) && lastPromptAt > 0 && lastPromptAt <= nowMs + 60_000) {
      if (latest === null || lastPromptAt > latest) latest = lastPromptAt
    }
    if (validCount >= maxScan) break
  }
  return latest
}

/** 仅按唤醒工作目录保留最近 N 个 headless 单轮会话，清理更早的历史会话及对应投影缓存 */
export function pruneWakeSessions({ dshHome, wakeCwd, retain = DEFAULT_RETAIN_WAKE_SESSIONS, minAgeMs = 5 * 60_000, nowMs = Date.now(), isLive = null } = {}) {
  const home = String(dshHome ?? '').trim()
  const cwd = String(wakeCwd ?? '').trim()
  const keepCount = Math.floor(Number(retain))
  if (!home || !cwd || !Number.isFinite(keepCount) || keepCount <= 0) {
    return { pruned: 0, kept: 0, total: 0, prunedIds: [] }
  }
  let projDir
  try { projDir = join(home, 'sessions', projectKeyForSession(cwd)) } catch { return { pruned: 0, kept: 0, total: 0, prunedIds: [] } }
  let names = []
  try { names = readdirSync(projDir) } catch { return { pruned: 0, kept: 0, total: 0, prunedIds: [] } }
  const list = []
  for (const id of names) {
    if (!/^session-[A-Za-z0-9-]+$/.test(id)) continue
    const dirPath = join(projDir, id)
    try {
      const st = statSync(dirPath)
      if (!st.isDirectory()) continue
      let latest = st.mtimeMs
      try {
        for (const child of readdirSync(dirPath)) {
          try {
            const cst = statSync(join(dirPath, child))
            if (cst.mtimeMs > latest) latest = cst.mtimeMs
          } catch { /* 忽略 */ }
        }
      } catch { /* 忽略 */ }
      list.push({ id, dirPath, mtimeMs: latest })
    } catch { /* 忽略 */ }
  }
  list.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const staleCutoff = nowMs - (Number.isFinite(Number(minAgeMs)) ? Number(minAgeMs) : 0)
  const prunedIds = []
  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  for (const item of list.slice(keepCount)) {
    if (item.mtimeMs > staleCutoff) continue
    try { if (typeof isLive === 'function' && isLive(item.id) === true) continue } catch { continue }
    try {
      rmSync(item.dirPath, { recursive: true, force: true })
      prunedIds.push(item.id)
      try { unlinkSync(join(cacheDir, item.id + '.json')) } catch { /* 缓存可能本就不在 */ }
    } catch { /* 删不掉留给下一轮 */ }
  }
  return { pruned: prunedIds.length, kept: list.length - prunedIds.length, total: list.length, prunedIds }
}
