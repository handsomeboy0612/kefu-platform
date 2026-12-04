/**
 * 技术支持部第三项 · 工单处理：把运维平台的已关工单按人算份数（纯函数，单测用；数据由 services/ops.ts 拉）。
 *
 * - 归属：按关单时的处理人。中途转交的（运维平台记录「从 A 转交给 B」），转出人和最终处理人各记 0.5 单；
 *   部门负责人把工单派给组员不算转交（转出人是部门负责人的不算；「接单评估：转给…（部门负责人派单）」本来就不是转交记录）。
 * - 处理量权重 = 优先级（P0 ×3、P1 ×2、P2 ×1、P3 ×0.5）× 客群（客户问题 ×1.2，内部问题 ×1）× 份数。
 * - SLA：完成时间 = 最近一次「提交审核」（早于关单时）或关单时间，不晚于截止时间算达标；没有截止时间的不算进 SLA。
 * - 一次验收通过：提交过审核、从没被审核退回（待审核 → 处理中）的算通过；没提交过审核的不算。
 * - 超过 SLA 且期间没有进度更新：超时的工单里，处理人一条像样的留言都没有（只写「处理中」「收到」不算；完成前 10 分钟内写的是结案说明，也不算）。
 * SLA、一次验收、超时没更新只算最终处理人；转出的那 0.5 单只算处理量。
 */
import type { OpsData, OpsUser } from '../services/ops'
import type { TechRules } from './rules'

export interface TicketCredit {
  no: string
  priority: string
  customer: boolean
  /** 优先级 × 客群 × 份数 */
  weight: number
  share: number
  /** true = 最终处理人；false = 中途转出的那 0.5 单 */
  final: boolean
  slaMet: boolean | null
  firstPass: boolean | null
  overdueNoUpdate: boolean
}

/** 每人（sys_user_id）的工单；opsName = 对上的运维平台账号 */
export type TicketStats = Record<string, { name: string; opsName: string; tickets: TicketCredit[] }>

export interface TicketLoad {
  stats: TicketStats
  /** 有已关工单、但对不上本部门成员的运维平台账号 */
  unmatched: string[]
  department: string
  /** 超时工单的留言来源（见 OpsData.commentSource）；none 时「超时没更新」不自动扣 */
  commentSource: OpsData['commentSource']
}

const norm = (s: string): string => (s || '').replace(/\s+/g, '').toLowerCase()
const stripDept = (s: string): string => {
  const t = (s || '').trim()
  const i = Math.max(t.lastIndexOf('-'), t.lastIndexOf('－'), t.lastIndexOf('—'))
  return i >= 0 ? t.slice(i + 1).trim() : t
}

/**
 * 运维平台账号 → 本部门成员：先按名字完全一样对；对不上再看谁是谁的开头（运维平台两个字的名字常写成「王智智」「代勋勋」「李健李健」），
 * 只有唯一一个对得上才算。
 */
export function matchOpsUsers(members: Array<{ sysUserId: number; nickname: string }>, users: OpsUser[]): Map<number, number> {
  const out = new Map<number, number>()
  const ms = members.map((m) => ({ id: m.sysUserId, key: norm(stripDept(m.nickname)) })).filter((m) => m.key.length >= 2)
  const taken = new Set<number>()
  // 先完全一样的
  for (const u of users) {
    const hit = ms.filter((m) => m.key === norm(u.username))
    if (hit.length === 1) { out.set(u.id, hit[0].id); taken.add(hit[0].id) }
  }
  for (const u of users) {
    if (out.has(u.id)) continue
    const k = norm(u.username)
    const hit = ms.filter((m) => !taken.has(m.id) && (k.startsWith(m.key) || m.key.startsWith(k)))
    // 反过来也只能有一个运维平台账号对上这个成员
    if (hit.length === 1 && users.filter((x) => !out.has(x.id) && (norm(x.username).startsWith(hit[0].key) || hit[0].key.startsWith(norm(x.username)))).length === 1) {
      out.set(u.id, hit[0].id)
      taken.add(hit[0].id)
    }
  }
  return out
}

/** 完成前这么久内写的留言算结案说明 */
const NOTE_SEC = 600
const TRANSFER_RE = /^从 (.+?) 转交给 (.+?)(?:（|\(|；|;|，|,|\s|$)/
/** 只写这些不算进度更新 */
const NOT_UPDATE_RE = /^(处理中|正在处理|在处理|处理中请稍等|跟进中|正在跟进|在跟进|收到|好的|好|稍等|ok)$/i
const isUpdate = (content: string): boolean => {
  const t = (content || '').replace(/[\s*_`#>。.,，!！~～…]+/g, '')
  return t.length >= 2 && !NOT_UPDATE_RE.test(t)
}

export function ticketCredits(P3: TechRules['part3'], data: OpsData, map: Map<number, number>, names: Map<number, string>): TicketLoad {
  const stats: TicketStats = {}
  const opsById = new Map(data.users.map((u) => [u.id, u]))
  const opsByName = new Map(data.users.map((u) => [u.username, u]))
  const leads = new Set(data.leads)
  const unmatched = new Set<string>()
  const add = (opsId: number, c: TicketCredit): void => {
    const uid = map.get(opsId)
    const u = opsById.get(opsId)
    if (!u) return
    if (!uid) { unmatched.add(u.username); return }
    const s = (stats[String(uid)] ||= { name: names.get(uid) || u.username, opsName: u.username, tickets: [] })
    s.tickets.push(c)
  }
  const evBy = new Map<number, OpsData['events']>()
  for (const e of data.events) (evBy.get(e.ticketId) || evBy.set(e.ticketId, []).get(e.ticketId)!).push(e)
  const cmBy = new Map<number, OpsData['comments']>()
  for (const c of data.comments) (cmBy.get(c.ticketId) || cmBy.set(c.ticketId, []).get(c.ticketId)!).push(c)

  for (const t of data.tickets) {
    const evs = evBy.get(t.id) || []
    const final = opsById.get(t.assigneeId)
    // 转出人：不是部门负责人、也不是最终处理人
    const outNames = new Set<string>()
    for (const e of evs) {
      if (e.action !== 'assigned') continue
      const m = TRANSFER_RE.exec(e.detail)
      if (!m || m[1] === m[2] || leads.has(m[1])) continue
      outNames.add(m[1])
    }
    const finalName = final?.username ?? ''
    outNames.delete(finalName)
    const prio = P3.priority[t.priority as keyof typeof P3.priority] ?? 1
    const customer = t.audience !== '' && t.audience !== 'internal'
    const base = prio * (customer ? P3.customer : 1)
    const finalShare = outNames.size ? 0.5 : 1

    for (const n of outNames) {
      const u = opsByName.get(n)
      if (u) add(u.id, { no: t.no, priority: t.priority, customer, weight: base * 0.5, share: 0.5, final: false, slaMet: null, firstPass: null, overdueNoUpdate: false })
    }
    if (!final) continue
    const submits = evs.filter((e) => e.action === 'submitted_review' && e.at <= t.closedAt).map((e) => e.at)
    const done = submits.length ? Math.min(t.closedAt, Math.max(...submits)) : t.closedAt
    const slaMet = t.dueAt == null ? null : done <= t.dueAt
    const submitted = evs.some((e) => e.action === 'submitted_review')
    const returned = evs.some((e) => e.fromStatus === 'pending_approval' && e.toStatus === 'in_progress')
    // 完成前 10 分钟内写的是结案说明，不算处理期间的进度更新
    const updated = (cmBy.get(t.id) || []).some((c) => c.authorId === t.assigneeId && c.at >= t.createdAt && c.at <= done - NOTE_SEC && isUpdate(c.content))
    add(final.id, {
      no: t.no, priority: t.priority, customer, weight: base * finalShare, share: finalShare, final: true,
      slaMet, firstPass: submitted ? !returned : null, overdueNoUpdate: slaMet === false && data.commentSource !== 'none' && !updated
    })
  }
  return { stats, unmatched: [...unmatched].sort(), department: data.department, commentSource: data.commentSource }
}
