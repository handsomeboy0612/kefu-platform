/**
 * 对公群设置（只有开了对公群的部门有）：哪些群算、群聊停多久开始 AI 整理（gapMin）。存在 settings 表 dept:<code>:groupChat。
 */
import { execute, now, query } from '../db'
import type { Department } from '../auth'

export interface GroupConfig {
  /** keyword = 群名含关键词的群（空 = 全部），自动去掉全是员工的内部群；manual = 只算手动勾选的群 */
  roomFilterMode: 'keyword' | 'manual'
  roomKeyword: string
  /** 按关键词选群时，群名含这些字的不算（如渠道合作群，归渠道事业部；消息照样由归档服务采集） */
  excludeKeywords: string[]
  selectedRooms: string[]
  /** 群聊停多久（分钟）开始 AI 整理 */
  gapMin: number
  /** AI 判断「已解决 / 未解决」的标准（一条一项）；空 = 用默认的（issues/prompt.ts） */
  resolvedRules: string[]
  unresolvedRules: string[]
  /** AI 置信度低于这个的群问题进「待复核」（0~1，默认 0.7） */
  reviewThreshold: number
}

/** 标准：数组或「一行一条」的文字都行；去空、去掉开头的「-」「1.」，最多 20 条、每条 300 字 */
export function parseRules(v: unknown): string[] {
  const list = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/\r?\n/) : []
  return list.map((x) => x.trim().replace(/^([-*•·]|\d+[.、)）])\s*/, '').trim().slice(0, 300)).filter(Boolean).slice(0, 20)
}

/**
 * 群筛选默认值：一个群只归一个部门。渠道合作群（群名带「渠道」：「【云雾API渠道】…」116 个、「CodingRouter[X]云雾-渠道合作-svip」）
 * 归渠道事业部，其他部门默认排除（2026-12-04 起；以前只排除「云雾API渠道」）
 */
export const GROUP_DEFAULTS: GroupConfig = { roomFilterMode: 'keyword', roomKeyword: '', excludeKeywords: ['渠道'], selectedRooms: [], gapMin: 30, resolvedRules: [], unresolvedRules: [], reviewThreshold: 0.7 }
const DEPT_GROUP_DEFAULTS: Record<string, Partial<GroupConfig>> = {
  channel: { roomKeyword: '渠道', excludeKeywords: [] }
}
export const groupDefaults = (dept: Department): GroupConfig => ({ ...GROUP_DEFAULTS, ...DEPT_GROUP_DEFAULTS[dept.code] })

/** 复核门槛：0.1~1 之间，两位小数；不对就用默认 0.7 */
export function parseThreshold(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0.1 && n <= 1 ? Math.round(n * 100) / 100 : 0.7
}

/** 排除关键词：数组或「逗号 / 空格分开」的文字都行；去重、去空，最多 20 个 */
export function parseKeywords(v: unknown): string[] {
  const list = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[,，、\s]+/) : []
  return [...new Set(list.map((x) => x.trim().slice(0, 30)).filter(Boolean))].slice(0, 20)
}

/** 这个群算不算对公群（不含「全是员工的内部群」判断，那个要拉群成员，同步时单独判断） */
export function roomCounted(c: GroupConfig, roomId: string, roomName: string): boolean {
  if (c.roomFilterMode === 'manual') return c.selectedRooms.includes(roomId)
  // 不分大小写（有的群写成「云雾api渠道」）
  const name = (roomName || '').toLowerCase()
  if (c.roomKeyword && !name.includes(c.roomKeyword.toLowerCase())) return false
  return !c.excludeKeywords.some((k) => name.includes(k.toLowerCase()))
}

const keyOf = (dept: Department): string => `dept:${dept.code}:groupChat`

export async function getGroupConfig(dept: Department): Promise<GroupConfig> {
  const [row] = await query<{ value: unknown }>('SELECT value FROM settings WHERE `key` = ?', [keyOf(dept)])
  let v = row?.value
  if (typeof v === 'string') { try { v = JSON.parse(v) } catch { v = {} } }
  const r = (v && typeof v === 'object' ? v : {}) as Partial<GroupConfig>
  const D = groupDefaults(dept)
  return {
    roomFilterMode: r.roomFilterMode === 'manual' ? 'manual' : 'keyword',
    roomKeyword: typeof r.roomKeyword === 'string' ? r.roomKeyword : D.roomKeyword,
    excludeKeywords: r.excludeKeywords === undefined ? D.excludeKeywords : parseKeywords(r.excludeKeywords),
    selectedRooms: Array.isArray(r.selectedRooms) ? r.selectedRooms.map(String) : [],
    gapMin: Number(r.gapMin) >= 5 && Number(r.gapMin) <= 240 ? Math.round(Number(r.gapMin)) : 30,
    resolvedRules: parseRules(r.resolvedRules),
    unresolvedRules: parseRules(r.unresolvedRules),
    reviewThreshold: parseThreshold(r.reviewThreshold)
  }
}

export async function saveGroupConfig(dept: Department, c: GroupConfig, by: string): Promise<void> {
  await execute(
    `INSERT INTO settings (\`key\`, value, updated_at, updated_by) VALUES (?, CAST(? AS JSON), ?, ?)
     ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)`,
    [keyOf(dept), JSON.stringify(c), now(), by]
  )
}
