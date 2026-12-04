/**
 * 运维平台（工单中心）：通过它的 MCP 接口（JSON-RPC，无状态）调只读 SQL，拉技术支持部第三项 · 工单处理要用的数据。
 * 只查：本部门的运维平台账号、考核时段里关单的工单、这些工单的转交 / 提交审核 / 退回记录、超时工单的留言（get_ticket）。
 * 和运维平台自己的 KPI / 排行榜口径一致：按关单时间落在时段里的已关工单，日常单（模板每天生成的）、取消后强制关闭的不算；
 * 完成时间按最近一次「提交审核」（早于关单时），等审核的时间不算处理人的。
 */
import type { OpsSettings } from '../settings'
import { describeFetchError } from './salesmartly'

const SQL_TOOL = 'run_query__api_channel'
const PAGE = 200

interface SqlResult { columns: string[]; rows: unknown[][]; total?: number; capped?: boolean }

let rpcId = 0

/** 调一次 MCP 工具，返回工具输出的文字；协议错误、工具报错都抛出来 */
async function callTool(cfg: OpsSettings, name: string, args: Record<string, unknown>): Promise<string> {
  if (!cfg.mcpUrl) throw new Error('还没有填运维平台 MCP 地址')
  if (!cfg.token) throw new Error('还没有填运维平台 MCP 访问凭证')
  const id = ++rpcId
  const res = await fetch(cfg.mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${cfg.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(60_000)
  })
  const text = await res.text()
  if (res.status === 401 || res.status === 403) {
    let msg = ''
    try { msg = JSON.parse(text)?.error || '' } catch { /* 不是 JSON */ }
    throw new Error(`运维平台拒绝了访问凭证（HTTP ${res.status}${msg ? `：${msg}` : ''}），请检查凭证是否填对、是否已撤销`)
  }
  if (!res.ok) throw new Error(`运维平台 MCP 返回 HTTP ${res.status}`)
  // 一般直接回 JSON；万一是 SSE，就取 id 对得上的那条 data
  let msg: { result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean }; error?: { message?: string } } | null = null
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      try {
        const m = JSON.parse(line.slice(5).trim())
        if (m?.id === id) msg = m
      } catch { /* 跳过 */ }
    }
  } else {
    try { msg = JSON.parse(text) } catch { /* 下面统一报错 */ }
  }
  if (!msg) throw new Error('运维平台 MCP 的返回看不懂')
  if (msg.error) throw new Error(`运维平台 MCP 报错：${msg.error.message || '未知错误'}`)
  const out = (msg.result?.content || []).filter((c) => c.type === 'text').map((c) => c.text || '').join('\n')
  if (msg.result?.isError) {
    if (/unknown tool|不存在|not found/i.test(out)) throw new Error(`这个凭证没有「${name}」工具，请在运维平台建凭证时勾上 api-channel 业务库的只读 SQL`)
    throw new Error(`运维平台查询失败：${out.slice(0, 200)}`)
  }
  return out
}

/** 跑一条只读 SQL，按对象数组返回（值都是字符串或 null） */
async function sql(cfg: OpsSettings, q: string): Promise<Array<Record<string, string | null>>> {
  const text = await callTool(cfg, SQL_TOOL, { sql: q })
  let r: SqlResult
  try { r = JSON.parse(text) } catch { throw new Error(`运维平台查询失败：${text.slice(0, 200)}`) }
  return (r.rows || []).map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i] == null ? null : String(row[i])])))
}

/** 分页跑（每页 PAGE 行；服务端有单次行数上限，capped 时按实际返回的行数往后翻） */
async function sqlAll(cfg: OpsSettings, base: string): Promise<Array<Record<string, string | null>>> {
  const out: Array<Record<string, string | null>> = []
  for (let offset = 0, n = 0; n < 100; n++) {
    const text = await callTool(cfg, SQL_TOOL, { sql: `${base} LIMIT ${PAGE} OFFSET ${offset}` })
    let r: SqlResult
    try { r = JSON.parse(text) } catch { throw new Error(`运维平台查询失败：${text.slice(0, 200)}`) }
    const rows = (r.rows || []).map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i] == null ? null : String(row[i])])))
    out.push(...rows)
    if (!rows.length || (rows.length < PAGE && !r.capped)) break
    offset += rows.length
  }
  return out
}

/** SQL 字符串字面量（名字都来自运维平台自己的用户表，这里再转义一次） */
const lit = (s: string): string => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
/** LIKE 前缀匹配：名字里的 \ % _ 先转义，再在末尾接通配符 */
const likePrefix = (s: string): string => lit(`${String(s).replace(/[\\%_]/g, (m) => `\\${m}`)}%`)

export interface OpsUser { id: number; username: string; isLead: boolean }
export interface OpsTicket {
  id: number; no: string; priority: string; audience: string; assigneeId: number
  createdAt: number; closedAt: number; dueAt: number | null
}
export interface OpsEvent { ticketId: number; action: string; fromStatus: string; toStatus: string; detail: string; at: number }
export interface OpsComment { ticketId: number; authorId: number; content: string; at: number }
export interface OpsData {
  department: string
  /** 本部门的运维平台账号 */
  users: OpsUser[]
  /** 全平台的部门负责人（判断「部门负责人派单不算转交」） */
  leads: string[]
  tickets: OpsTicket[]
  events: OpsEvent[]
  /** 超时工单的留言（判断「超过 SLA 且期间没有进度更新」） */
  comments: OpsComment[]
  /** 留言从哪来：ticket = get_ticket（有内容）；events = 事件记录（只知道留过言）；none = 拿不到，不自动扣 */
  commentSource: 'ticket' | 'events' | 'none'
}

const num = (v: string | null): number => Number(v) || 0

/** 拉考核时段 [begin, end]（秒，end 含）里本部门相关的已关工单 */
export async function fetchOpsData(cfg: OpsSettings, begin: number, end: number): Promise<OpsData> {
  const users = (await sqlAll(cfg, `SELECT id, username, is_dept_lead FROM users WHERE department = ${lit(cfg.department)} ORDER BY id`))
    .map((r) => ({ id: num(r.id), username: String(r.username || ''), isLead: r.is_dept_lead === '1' }))
  const leads = (await sqlAll(cfg, 'SELECT username FROM users WHERE is_dept_lead = 1 ORDER BY id')).map((r) => String(r.username || ''))
  if (!users.length) return { department: cfg.department, users, leads, tickets: [], events: [], comments: [], commentSource: 'ticket' }

  const ids = users.map((u) => u.id).join(',')
  // 本部门的人是最终处理人，或者中途转出过（「从 某某 转交给 …」）的工单
  const transferredOut = users.map((u) => `y.detail LIKE ${likePrefix(`从 ${u.username} 转交给 `)}`).join(' OR ')
  const tickets = (await sqlAll(cfg,
    `SELECT t.id, t.ticket_no, t.priority, t.audience, t.assignee_id,
            UNIX_TIMESTAMP(t.created_at) created, UNIX_TIMESTAMP(t.closed_at) closed, UNIX_TIMESTAMP(t.due_at) due
     FROM tickets t
     WHERE t.status = 'closed' AND t.closed_at >= FROM_UNIXTIME(${Math.trunc(begin)}) AND t.closed_at < FROM_UNIXTIME(${Math.trunc(end) + 1})
       AND t.routine_template_id = 0
       AND NOT EXISTS (SELECT 1 FROM ticket_events x WHERE x.ticket_id = t.id AND x.from_status = 'cancelled' AND x.to_status = 'closed')
       AND (t.assignee_id IN (${ids}) OR EXISTS (SELECT 1 FROM ticket_events y WHERE y.ticket_id = t.id AND y.action = 'assigned' AND (${transferredOut})))
     ORDER BY t.id`
  )).map((r) => ({
    id: num(r.id), no: String(r.ticket_no || ''), priority: String(r.priority || ''), audience: String(r.audience || ''), assigneeId: num(r.assignee_id),
    createdAt: Math.trunc(num(r.created)), closedAt: Math.trunc(num(r.closed)), dueAt: r.due == null ? null : Math.trunc(num(r.due))
  }))

  const events: OpsEvent[] = []
  for (let i = 0; i < tickets.length; i += 100) {
    const chunk = tickets.slice(i, i + 100).map((t) => t.id).join(',')
    for (const r of await sqlAll(cfg,
      `SELECT ticket_id, action, from_status, to_status, LEFT(detail, 120) detail, UNIX_TIMESTAMP(created_at) at
       FROM ticket_events
       WHERE ticket_id IN (${chunk})
         AND (action = 'submitted_review' OR (from_status = 'pending_approval' AND to_status = 'in_progress')
              OR (action = 'assigned' AND detail LIKE '从 % 转交给 %'))
       ORDER BY id`
    )) {
      events.push({ ticketId: num(r.ticket_id), action: String(r.action || ''), fromStatus: String(r.from_status || ''), toStatus: String(r.to_status || ''), detail: String(r.detail || ''), at: Math.trunc(num(r.at)) })
    }
  }
  // 超过 SLA 的工单才要看处理人有没有更新进度。工单留言里可能有私密消息，非管理员不能用 SQL 读 ticket_comments，
  // 所以按单调 get_ticket（只返回这个账号能看的留言，带内容）；调不了就退一步看事件记录里处理人留没留过言（看不到内容）
  const overdue = tickets.filter((t) => t.dueAt != null && t.closedAt > t.dueAt).slice(0, 60)
  const { comments, commentSource } = await overdueComments(cfg, overdue)
  return { department: cfg.department, users, leads, tickets, events, comments, commentSource }
}

/** 超时工单的留言：优先 get_ticket（有内容）；不行就用事件记录里的「留言」（只知道留过，没有内容）；都不行就不判断 */
async function overdueComments(cfg: OpsSettings, overdue: OpsTicket[]): Promise<{ comments: OpsComment[]; commentSource: OpsData['commentSource'] }> {
  if (!overdue.length) return { comments: [], commentSource: 'ticket' }
  const comments: OpsComment[] = []
  try {
    for (const t of overdue) {
      const d = JSON.parse(await callTool(cfg, 'get_ticket', { ticket_no: t.no, comments_limit: 200 })) as { comments?: Array<{ author_id: number; content: string; created_at: string }> }
      for (const c of d.comments || []) {
        comments.push({ ticketId: t.id, authorId: Number(c.author_id) || 0, content: String(c.content || '').slice(0, 200), at: Math.floor(Date.parse(c.created_at) / 1000) || 0 })
      }
    }
    return { comments, commentSource: 'ticket' }
  } catch { /* 退一步 */ }
  try {
    const rows = await sqlAll(cfg,
      `SELECT ticket_id, actor_id, UNIX_TIMESTAMP(created_at) at FROM ticket_events
       WHERE ticket_id IN (${overdue.map((t) => t.id).join(',')}) AND action = 'commented' ORDER BY id`)
    // 看不到内容：留过言就当有进度更新
    return { comments: rows.map((r) => ({ ticketId: num(r.ticket_id), authorId: num(r.actor_id), content: '（留言，内容看不到）', at: Math.trunc(num(r.at)) })), commentSource: 'events' }
  } catch {
    return { comments: [], commentSource: 'none' }
  }
}

/** 测试连接：查一下本部门在运维平台有几个账号、本月关了几张单 */
export async function testOps(cfg: OpsSettings): Promise<{ ok: boolean; message: string }> {
  try {
    if (!cfg.department) return { ok: false, message: '还没有填运维平台里的部门名' }
    const users = await sql(cfg, `SELECT username FROM users WHERE department = ${lit(cfg.department)} ORDER BY id LIMIT 50`)
    if (!users.length) return { ok: false, message: `连接成功，但运维平台里没有「${cfg.department}」的账号，请检查部门名` }
    const [c] = await sql(cfg,
      `SELECT COUNT(*) n FROM tickets t JOIN users u ON u.id = t.assignee_id
       WHERE u.department = ${lit(cfg.department)} AND t.status = 'closed' AND t.closed_at >= DATE_FORMAT(NOW(), '%Y-%m-01') AND t.routine_template_id = 0 LIMIT 1`)
    return { ok: true, message: `连接成功：运维平台「${cfg.department}」有 ${users.length} 个账号（${users.map((u) => u.username).join('、')}），本月已关工单 ${c?.n ?? 0} 张` }
  } catch (err) {
    return { ok: false, message: describeFetchError(err) }
  }
}
