/**
 * 对公群每天对账（工单 TK-20261204-0027 验收第 1 条）：按部门按天，把归档服务里本部门算的群的消息条数
 * 和平台入库的条数逐条核对（按群 + 消息编号）。平台缺的当场补存，记下补之前缺几条、补之后还缺几条；
 * 机器人采集中断（归档服务按存活打点算的）也记下来——采集端没收到的消息归档服务里也没有，对账对不出来，要看这个。
 *
 * 每天凌晨 1 点后第一次自动同步时，把前 7 天重新核一遍（机器人断线积压、过后补传的消息也能对上）。
 * 同一天多次核对：补存的条数和按群明细累计保留（不被后一次「已经不缺了」覆盖），另记最近漏掉的几条消息样本，方便查原因。
 * 补存了消息的那天要重新分析（不然这些消息进不了群问题）：从补存的最早一天分析到今天，没变的群走缓存，只重跑受影响的群。
 */
import { execute, now, query } from '../db'
import { listDepartments, type Department } from '../auth'
import { getDeptSetting, isSectionConfigured } from '../settings'
import { fetchGaps, fetchGroups, fetchMessagesByRange, type ArchiveMessage } from '../services/archive'
import { getGroupConfig } from './config'
import { AnalyzeBusyError, startAnalyze } from '../issues/analyze'
import { pickRooms, saveMessages } from './sync'

const pad = (n: number): string => String(n).padStart(2, '0')
export const ymd = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const dayRange = (day: string): [number, number] => {
  const [y, m, d] = day.split('-').map(Number)
  const b = Math.floor(new Date(y, m - 1, d).getTime() / 1000)
  return [b, b + 86399]
}

export interface MissingSample { msgId: string; room: string; at: number; sender: string; staff: boolean; content: string }
export interface ReconcileRow {
  /** missingCnt = 这天累计补存的条数（各次核对加起来）；platformCnt = 最近一次核对时平台已有的；missingAfter = 最近一次补存后还缺的 */
  day: string; rooms: number; archiveCnt: number; platformCnt: number; missingCnt: number; missingAfter: number
  skippedCnt: number; gapSec: number
  detail: { missingByRoom?: Record<string, number>; samples?: MissingSample[]; gaps?: Array<{ agent: string; start: number; end: number }> }
  checkedAt: number
  /** 这一次核对补存了几条（不存库，调用方据此决定要不要重新分析） */
  patchedNow?: number
}

/** 核对一个部门一天；平台缺的当场补存 */
export async function reconcileDay(dept: Department, day: string): Promise<ReconcileRow | null> {
  const cfg = await getDeptSetting(dept.code, 'archive')
  if (!isSectionConfigured('archive', cfg)) return null
  const gc = await getGroupConfig(dept)
  const groups = await fetchGroups(cfg)
  const rooms = await pickRooms(cfg, gc, groups)
  // 采集本部门这些群的机器人（别的机器人掉线不影响本部门）
  const agents = new Set(groups.filter((g) => rooms.has(g.room_id) && g.agent_name).map((g) => g.agent_name as string))
  const [begin, end] = dayRange(day)
  const all = await fetchMessagesByRange(cfg, begin, end)
  const mine = all.filter((m) => rooms.has(m.room_id))
  const skippedCnt = all.length - mine.length
  const key = (r: { room_id: string; msg_id: string }): string => `${r.room_id}|${r.msg_id}`

  const roomIds = [...new Set(mine.map((m) => m.room_id))]
  const stored = async (): Promise<Set<string>> => {
    const out = new Set<string>()
    for (let i = 0; i < roomIds.length; i += 200) {
      const rows = await query<{ room_id: string; msg_id: string }>(
        'SELECT room_id, msg_id FROM wg_messages WHERE room_id IN (?) AND send_time BETWEEN ? AND ?', [roomIds.slice(i, i + 200), begin, end]
      )
      for (const r of rows) out.add(key(r))
    }
    return out
  }
  const before = roomIds.length ? await stored() : new Set<string>()
  const missing: ArchiveMessage[] = mine.filter((m) => !before.has(key(m)))
  // 之前核对过的累计结果
  const [old] = await query<{ missing_cnt: number; detail: unknown }>('SELECT missing_cnt, detail FROM wg_reconcile WHERE department_id = ? AND day = ?', [dept.id, day])
  const oldDetail = ((typeof old?.detail === 'string' ? JSON.parse(old.detail) : old?.detail) || {}) as ReconcileRow['detail']
  const missingByRoom: Record<string, number> = { ...(oldDetail.missingByRoom || {}) }
  for (const m of missing) {
    const name = rooms.get(m.room_id) || m.room_id
    missingByRoom[name] = (missingByRoom[name] || 0) + 1
  }
  const samples: MissingSample[] = [
    ...missing.slice(0, 20).map((m) => ({
      msgId: m.msg_id, room: rooms.get(m.room_id) || m.room_id, at: m.send_time, sender: m.sender_name || m.sender_id, staff: !!m.is_staff, content: (m.content || '').slice(0, 60)
    })),
    ...(oldDetail.samples || [])
  ].slice(0, 20)
  let missingAfter = 0
  if (missing.length) {
    await saveMessages(missing)
    const after = await stored()
    missingAfter = mine.filter((m) => !after.has(key(m))).length
  }
  let gaps: Array<{ agent: string; start: number; end: number }> = []
  try {
    gaps = (await fetchGaps(cfg, begin, Math.min(end, now())))
      .filter((g) => !agents.size || agents.has(g.agent_name))
      .map((g) => ({ agent: g.agent_name, start: Math.max(g.start, begin), end: Math.min(g.end, end) }))
  } catch { /* 拉不到中断区间不影响对账 */ }
  const gapSec = gaps.reduce((s, g) => s + Math.max(0, g.end - g.start), 0)
  const total = Number(old?.missing_cnt || 0) + missing.length
  const row: ReconcileRow = {
    day, rooms: roomIds.length, archiveCnt: mine.length, platformCnt: mine.length - missing.length, missingCnt: total, missingAfter,
    skippedCnt, gapSec, detail: { ...(total ? { missingByRoom, samples } : {}), ...(gaps.length ? { gaps } : {}) }, checkedAt: now(),
    patchedNow: missing.length
  }
  await execute(
    `INSERT INTO wg_reconcile (department_id, day, rooms, archive_cnt, platform_cnt, missing_cnt, missing_after, skipped_cnt, gap_sec, detail, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), ?)
     ON DUPLICATE KEY UPDATE rooms = VALUES(rooms), archive_cnt = VALUES(archive_cnt), platform_cnt = VALUES(platform_cnt), missing_cnt = VALUES(missing_cnt),
       missing_after = VALUES(missing_after), skipped_cnt = VALUES(skipped_cnt), gap_sec = VALUES(gap_sec), detail = VALUES(detail), checked_at = VALUES(checked_at)`,
    [dept.id, day, row.rooms, row.archiveCnt, row.platformCnt, row.missingCnt, row.missingAfter, row.skippedCnt, row.gapSec, JSON.stringify(row.detail), row.checkedAt]
  )
  if (missing.length) console.log(`[reconcile] ${dept.name} ${day}：平台缺 ${missing.length} 条，已补存（补后还缺 ${missingAfter} 条）`)
  return row
}

/**
 * 核对一段日期（含两头），返回每天的结果。补存了消息的，从补存的最早一天重新分析到今天
 * （没变的群走缓存，只重跑受影响的群；正在分析就等下一次自动分析时再说——那时同样会发现这些群的输入变了）。
 */
export async function reconcileRange(dept: Department, from: string, to: string): Promise<ReconcileRow[]> {
  const out: ReconcileRow[] = []
  const [y, m, d] = from.split('-').map(Number)
  for (let t = new Date(y, m - 1, d); ymd(t) <= to; t.setDate(t.getDate() + 1)) {
    const r = await reconcileDay(dept, ymd(t))
    if (r) out.push(r)
  }
  const first = out.find((r) => r.patchedNow)
  if (first) {
    try {
      await startAnalyze(dept, first.day, ymd(new Date()), 'auto')
      console.log(`[reconcile] ${dept.name} 补存了消息，从 ${first.day} 重新分析（只重跑受影响的群）`)
    } catch (err) {
      if (!(err instanceof AnalyzeBusyError)) console.error(`[reconcile] ${dept.name} 补存后重新分析没能开始：${(err as Error).message}`)
    }
  }
  return out
}

const RECHECK_DAYS = 7
let lastAutoDay = ''
let autoRunning = false

/** 每天凌晨 1 点后第一次调用时，把每个开了对公群的部门前 7 天重新核一遍（自动同步结束后调用） */
export async function autoReconcile(): Promise<void> {
  const t = new Date()
  const today = ymd(t)
  if (t.getHours() < 1 || lastAutoDay === today || autoRunning) return
  autoRunning = true
  try {
    const y = new Date(t); y.setDate(y.getDate() - 1)
    const f = new Date(t); f.setDate(f.getDate() - RECHECK_DAYS)
    for (const dept of await listDepartments()) {
      if (!dept.groupChat) continue
      // 今天已经核过的（比如重启前跑过）不重复跑
      const [done] = await query<{ n: number }>('SELECT COUNT(*) n FROM wg_reconcile WHERE department_id = ? AND day = ? AND checked_at >= ?',
        [dept.id, ymd(y), Math.floor(new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime() / 1000)])
      if (Number(done?.n)) continue
      try {
        await reconcileRange(dept, ymd(f), ymd(y))
      } catch (err) {
        console.error(`[reconcile] ${dept.name} 对账失败：${(err as Error).message}`)
      }
    }
    lastAutoDay = today
  } finally {
    autoRunning = false
  }
}

/** 对账记录（新的在前）+ 截到昨天连续几天对账无漏拉（补存后不缺、采集没中断） */
export async function listReconcile(dept: Department, days = 31): Promise<{ list: ReconcileRow[]; cleanStreak: number }> {
  const rows = await query<{ day: string; rooms: number; archive_cnt: number; platform_cnt: number; missing_cnt: number; missing_after: number; skipped_cnt: number; gap_sec: number; detail: unknown; checked_at: number }>(
    'SELECT * FROM wg_reconcile WHERE department_id = ? ORDER BY day DESC LIMIT ?', [dept.id, days]
  )
  const list = rows.map((r): ReconcileRow => ({
    day: r.day, rooms: Number(r.rooms), archiveCnt: Number(r.archive_cnt), platformCnt: Number(r.platform_cnt), missingCnt: Number(r.missing_cnt),
    missingAfter: Number(r.missing_after), skippedCnt: Number(r.skipped_cnt), gapSec: Number(r.gap_sec),
    detail: (typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail) || {}, checkedAt: Number(r.checked_at)
  }))
  // 连续天数：从昨天往前，每天都核过、补存后不缺、采集没中断
  const y = new Date(); y.setDate(y.getDate() - 1)
  const byDay = new Map(list.map((r) => [r.day, r]))
  let cleanStreak = 0
  for (const t = y; ; t.setDate(t.getDate() - 1)) {
    const r = byDay.get(ymd(t))
    if (!r || r.missingAfter > 0 || r.gapSec > 0) break
    cleanStreak++
  }
  return { list, cleanStreak }
}
