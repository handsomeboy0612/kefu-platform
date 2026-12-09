/**
 * 群问题接口（AI 分问题的结果）：列表、每人汇总、详情、AI 标出的客户反馈（投诉 / 抱怨 / 表扬）、重新分析。
 * 技术支持部第二项按这里的结果计分：处理人、状态按 AI 的判断，AI 置信度低的进待复核，主管复核改过的按改的（2026-12-02 去掉过主管修改，12-09 按王智智要求加回来）；
 * 评分明细里的四项分数（首次响应 / 平均响应 / 处理时效 / 是否解决）主管可以改分并写理由（2026-12-04），算进处理人的第二项。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { audit, HttpError, resolveDepartment, type Department } from '../auth'
import { execute, now, query } from '../db'
import { ISSUE_ITEM_NAME, ISSUE_ITEMS, issueScoreOverrides, type IssueItem } from '../issues/score-overrides'
import { deptProjectId } from '../members'
import { AnalyzeBusyError, analyzeProgress, startAnalyze } from '../issues/analyze'
import { effective, firstAt, issueMetrics, metricsCtx, refreshIssueSessions, type EffIssue, type IssueMsg, type IssueMetrics, type MetricsCtx } from '../issues/sessions'
import { getGroupConfig } from '../group/config'
import { feedbackItems, type FeedbackItem } from '../kpi/data'
import { getRules, type TechRules } from '../kpi/rules'
import { difficultyWeight, issueBreakdown, threadClosure } from '../kpi/calc-tech'

interface IssueRow {
  id: number; room_id: string; room_name: string; day: string; anchor_msg_id: string; summary: string
  message_ids: unknown; handler_user_id: string; handler_reason: string | null; helper_ids: unknown; status: string
  resolved_msg_id: string; evidence: string | null; first_customer_at: number; first_reply_at: number; resolved_at: number
  boundary_ok: number | null; handler_ok: number | null; status_ok: number | null; note: string | null
  override_handler: string | null; override_status: string | null; difficulty: number | null; mark_by: string | null
  handed_from: string; handover: string; upstream: number; difficulty_ai: number; feedback: unknown
  override_handed_from: string | null; override_handover: string | null; override_upstream: number | null; override_ignored: number | null
  confidence: number | string | null
  /** 群属于哪个企业（wg_rooms，同步时记的；没同步过是 NULL） */
  corp_name: string | null
  /** 主管复核（wg_issue_corrections）：有 corr_at = 复核过；handler / status 为 NULL = 没改 */
  corr_handler: string | null; corr_status: string | null; corr_reason: string | null; corr_by: string | null; corr_at: number | null
}

const json = <T>(v: unknown, d: T): T => (v == null ? d : typeof v === 'string' ? (JSON.parse(v) as T) : (v as T))
/** AI 判 resolved / unresolved / ticketed（已转运维平台工单）/ unknown；handed / handed_part 是以前主管标的交接（闭环率按 0.8 / 0.4 算） */
const STATUS = ['resolved', 'unresolved', 'ticketed', 'unknown', 'handed', 'handed_part']

async function groupDept(req: FastifyRequest): Promise<Department> {
  const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
  if (!dept.groupChat) throw new HttpError(404, '本部门没有对公群')
  return dept
}

/** 员工（企微）→ 成员、是否计入本部门 */
async function staffIndex(dept: Department): Promise<Map<string, { nick: string; sysUserId: number; member: string; counted: boolean }>> {
  const projectId = await deptProjectId(dept)
  const rows = await query<{ user_id: string; nickname: string; raw_name: string; sys_user_id: number; mname: string | null; department_id: number | null; participate: number | null; active: number | null }>(
    `SELECT w.user_id, w.nickname, w.raw_name, w.sys_user_id, m.nickname mname, m.department_id, m.participate, m.active
     FROM wg_staff w LEFT JOIN members m ON m.project_id = ? AND m.sys_user_id = w.sys_user_id AND w.sys_user_id > 0`,
    [projectId]
  )
  return new Map(rows.map((r) => [r.user_id, {
    nick: r.nickname || r.raw_name || r.user_id,
    sysUserId: Number(r.sys_user_id),
    member: r.mname || '',
    counted: !!r.mname && r.department_id === dept.id && !!r.participate && !!r.active
  }]))
}

/** 本部门成员（SaleSmartly 成员 ID → 名字、是否参与考核） */
async function memberIndex(dept: Department): Promise<Map<number, { name: string; counted: boolean }>> {
  const rows = await query<{ sys_user_id: number; nickname: string; participate: number; active: number }>(
    'SELECT sys_user_id, nickname, participate, active FROM members WHERE project_id = ? AND department_id = ?', [await deptProjectId(dept), dept.id]
  )
  return new Map(rows.map((r) => [Number(r.sys_user_id), { name: r.nickname, counted: !!r.participate && !!r.active }]))
}

/** threshold = 复核门槛：AI 置信度低于它、主管还没复核的问题算「待复核」 */
interface Ctx { staff: Awaited<ReturnType<typeof staffIndex>>; members: Awaited<ReturnType<typeof memberIndex>>; threshold: number }
const loadCtx = async (dept: Department): Promise<Ctx> => ({ staff: await staffIndex(dept), members: await memberIndex(dept), threshold: (await getGroupConfig(dept)).reviewThreshold })
/** 主管能改成的状态（AI 判的这四种） */
const CORR_STATUS = ['resolved', 'unresolved', 'ticketed', 'unknown']
/** 本部门的人（企微 user_id 挂到了本部门成员上）：没人回复的问题，按问题里被 @ 的这些人算 */
const inDept = (c: Ctx) => (userId: string): boolean => { const st = c.staff.get(userId); return !!st && c.members.has(st.sysUserId) }
const noAiHandler = (r: IssueRow): boolean => !r.handler_user_id

/** 按现在的处理人、状态算每个问题的首响 / 均响 / 处理时效（和绩效第二项、会话记录同一个口径） */
async function metricsFor(rows: IssueRow[], ctx: MetricsCtx, eff: Map<number, EffIssue>): Promise<Map<number, IssueMetrics>> {
  const ids = [...new Set(rows.flatMap((r) => json<string[]>(r.message_ids, [])))]
  const msgs = new Map<string, IssueMsg>()
  for (let i = 0; i < ids.length; i += 1000) {
    for (const m of await query<IssueMsg>('SELECT msg_id, sender_id, is_staff, is_self, at_list, content, send_time FROM wg_messages WHERE msg_id IN (?)', [ids.slice(i, i + 1000)])) msgs.set(m.msg_id, m)
  }
  return new Map(rows.map((r) => [r.id, issueMetrics(
    json<string[]>(r.message_ids, []).map((id) => msgs.get(id)).filter((m): m is IssueMsg => !!m),
    eff.get(r.id)!.handler, ctx, eff.get(r.id)!.status, Number(r.resolved_at)
  )]))
}

const DIFF_TEXT: Record<number, string> = { 1: '简单', 2: '一般', 3: '疑难' }

function view(r: IssueRow, c: Ctx, e: EffIssue, mt?: IssueMetrics): Record<string, unknown> {
  const { staff } = c
  const st = staff.get(e.handler)
  const hf = e.handedFrom ? staff.get(e.handedFrom) : undefined
  const fb = json<Array<{ msg_id: string }>>(r.feedback, [])
  return {
    id: r.id,
    day: r.day,
    roomName: r.room_name || r.room_id,
    corpName: r.corp_name || '',
    summary: r.summary,
    messageCount: json<string[]>(r.message_ids, []).length,
    handlerUserId: e.handler,
    handlerName: e.handler ? st?.nick || e.handler : '',
    handlerMember: e.handler ? st?.member || '' : '',
    /** 计入的成员：处理人（自己回复的，或者没人回复时被 @ 的）是本部门参与考核的 */
    ownerSysUserId: e.handler && st?.counted ? st.sysUserId : 0,
    counted: !!st?.counted,
    /** 我方没人回复、按被 @ 的人算的 */
    atAssigned: e.atAssigned,
    ignoredOff: e.ignoredOff,
    ignored1h: mt && !e.ignoredOff ? mt.ignored1h : 0,
    ignored2h: mt && !e.ignoredOff ? mt.ignored2h : 0,
    handlerReason: r.handler_reason || '',
    aiHandlerName: r.handler_user_id ? staff.get(r.handler_user_id)?.nick || r.handler_user_id : '',
    status: e.status,
    aiStatus: r.status,
    evidence: r.evidence || '',
    firstCustomerAt: Number(r.first_customer_at),
    firstReplySec: mt ? mt.firstSec : null,
    avgReplySec: mt ? mt.avgSec : null,
    syncGapSec: mt ? mt.syncGapSec : null,
    resolveSec: mt ? mt.resolveSec : null,
    difficulty: e.difficulty,
    difficultyAi: e.difficultyAi,
    difficultyMarked: e.difficultyMarked,
    difficultyText: DIFF_TEXT[e.difficulty],
    handedFromUserId: e.handedFrom,
    handedFromName: e.handedFrom ? hf?.nick || e.handedFrom : '',
    handedFromSysUserId: hf?.counted ? hf.sysUserId : 0,
    handover: e.handover,
    upstream: e.upstream,
    feedbackCount: fb.length,
    /** AI 置信度 0~1（提示词 issue-v9 以前分析的没有，是 null） */
    confidence: r.confidence == null ? null : Number(r.confidence),
    /** 待复核：置信度低于门槛、主管还没复核 */
    needsReview: r.confidence != null && Number(r.confidence) < c.threshold && !r.corr_at,
    /** 主管复核：谁、什么时候、理由，改了处理人 / 状态没有（没复核过是 null） */
    correction: r.corr_at ? {
      by: r.corr_by || '', at: Number(r.corr_at), reason: r.corr_reason || '',
      handlerChanged: e.handlerCorrected, statusChanged: e.statusCorrected
    } : null
  }
}

const SELECT = `
  SELECT i.*, k.boundary_ok, k.handler_ok, k.status_ok, k.note, k.override_handler, k.override_status, k.difficulty, k.updated_by mark_by,
         k.override_handed_from, k.override_handover, k.override_upstream, k.override_ignored,
         c.handler corr_handler, c.status corr_status, c.reason corr_reason, c.updated_by corr_by, c.updated_at corr_at,
         wr.corp_name
  FROM wg_issues i
  LEFT JOIN wg_issue_marks k ON k.department_id = i.department_id AND k.room_id = i.room_id AND k.anchor_msg_id = i.anchor_msg_id
  LEFT JOIN wg_issue_corrections c ON c.department_id = i.department_id AND c.room_id = i.room_id AND c.anchor_msg_id = i.anchor_msg_id
  LEFT JOIN wg_rooms wr ON wr.room_id = i.room_id`

/** 机器人存消息时把「@某某」从正文里去掉了（只存在 at_list 里），显示时补回到前面；只 @ 人的消息正文是空的 */
function withAts(content: string, atList: unknown): string {
  const ats = json<Array<{ user_id?: string; nickname?: string }>>(atList, []).map((a) => a.nickname || a.user_id || '').filter(Boolean)
  const body = (content || '').trim()
  const prefix = ats.map((n) => `@${n}`).join(' ')
  return [prefix, body].filter(Boolean).join(' ') || '[消息]'
}

const FB_TEXT: Record<string, string> = { complaint: '有效投诉', mild: '轻度抱怨', praise: '点名表扬' }
function feedbackView(f: FeedbackItem, c: Ctx): Record<string, unknown> & { msgId: string; kind: string } {
  const t = c.staff.get(f.target)
  return {
    msgId: f.msgId, issueId: f.issueId, roomName: f.roomName, corpName: f.corpName, day: f.day, at: f.at, quote: f.quote, reason: f.reason,
    kind: f.kind, kindText: FB_TEXT[f.kind] || f.kind, aiKind: f.aiKind, ownFault: f.ownFault,
    targetUserId: f.target, targetName: t?.nick || f.target || '—', targetCounted: !!t?.counted,
    decision: f.decision, by: f.by, counted: f.counted
  }
}

/** 这个问题的复核记录（新的在前）：谁、什么时候、处理人 / 状态从什么改成什么、理由 */
async function correctionLogs(deptId: number, r: IssueRow, c: Ctx): Promise<Array<Record<string, unknown>>> {
  const rows = await query<{ action: string; before_handler: string | null; before_status: string | null; after_handler: string | null; after_status: string | null; reason: string; created_by: string; created_at: number }>(
    `SELECT action, before_handler, before_status, after_handler, after_status, reason, created_by, created_at FROM wg_issue_correction_logs
     WHERE department_id = ? AND room_id = ? AND anchor_msg_id = ? ORDER BY id DESC LIMIT 100`,
    [deptId, r.room_id, r.anchor_msg_id]
  )
  const nick = (u: string | null): string => (u == null ? '' : u ? c.staff.get(u)?.nick || u : '没人处理')
  return rows.map((x) => ({
    action: x.action, beforeHandler: nick(x.before_handler), beforeStatus: x.before_status || '', afterHandler: nick(x.after_handler), afterStatus: x.after_status || '',
    reason: x.reason, by: x.created_by, at: Number(x.created_at)
  }))
}

/** 这个问题的改分记录（新的在前） */
async function scoreLogs(deptId: number, r: IssueRow): Promise<Array<Record<string, unknown>>> {
  const rows = await query<{ item: string; action: string; full_score: string; system_score: string | null; before_score: string | null; after_score: string | null; reason: string; created_by: string; created_at: number }>(
    `SELECT item, action, full_score, system_score, before_score, after_score, reason, created_by, created_at FROM wg_issue_score_logs
     WHERE department_id = ? AND room_id = ? AND anchor_msg_id = ? ORDER BY id DESC LIMIT 100`,
    [deptId, r.room_id, r.anchor_msg_id]
  )
  const n = (v: string | null): number | null => (v == null ? null : Number(v))
  return rows.map((x) => ({
    item: x.item, itemName: ISSUE_ITEM_NAME[x.item as IssueItem] || x.item, action: x.action, full: Number(x.full_score),
    system: n(x.system_score), before: n(x.before_score), after: n(x.after_score), reason: x.reason, by: x.created_by, at: Number(x.created_at)
  }))
}

const avg = (xs: number[]): number | null => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null)

export async function issueRoutes(app: FastifyInstance): Promise<void> {
  /** 问题列表 + 每人汇总 + 分析情况 */
  app.get('/api/issues', async (req) => {
    const dept = await groupDept(req)
    const q = req.query as Record<string, string | undefined>
    const from = String(q.from || '')
    const to = String(q.to || '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new HttpError(400, '请选择日期')
    const c = await loadCtx(dept)
    const { staff } = c
    const rows = await query<IssueRow>(`${SELECT} WHERE i.department_id = ? AND i.day BETWEEN ? AND ? ORDER BY i.day DESC, i.first_customer_at DESC, i.id DESC`, [dept.id, from, to])
    // 我方没人回复的问题，按被 @ 的本部门的人算（要看消息的 at_list）
    const noH = rows.filter(noAiHandler)
    const atMsgs = new Map<string, { at_list: unknown; send_time: number }>()
    const atIds = [...new Set(noH.flatMap((r) => json<string[]>(r.message_ids, [])))]
    for (let i = 0; i < atIds.length; i += 1000) {
      for (const m of await query<{ msg_id: string; at_list: unknown; send_time: number }>('SELECT msg_id, at_list, send_time FROM wg_messages WHERE msg_id IN (?)', [atIds.slice(i, i + 1000)])) atMsgs.set(m.msg_id, m)
    }
    const atOwner = (r: IssueRow): string => noAiHandler(r)
      ? firstAt(json<string[]>(r.message_ids, []).map((id) => atMsgs.get(id)).filter((m): m is { at_list: unknown; send_time: number } => !!m), inDept(c)) : ''
    const eff = new Map(rows.map((r) => [r.id, effective(r, atOwner(r))]))
    const mts = await metricsFor(rows, await metricsCtx(), eff)
    const all = rows.map((r) => view(r, c, eff.get(r.id)!, mts.get(r.id)))

    // 每人汇总（和绩效第二项一个口径）：只算本部门参与考核的处理人（自己回复的，或者我方没人回复时被 @ 的）；
    // 交接完整的，交接人和处理人各记 0.5 个，交接人的闭环按交接情况算；其余（商务、客服等）只计数
    const P = dept.kpiTemplate === 'tech' ? ((await getRules(dept)).rules as TechRules).part2 : null
    // 主管改过「是否解决」的分，闭环率按改的
    const issueOv = new Map([...(await issueScoreOverrides(dept.id))].map(([k, v]) => [k, v.closure ? { closure: v.closure.pct } : undefined]))
    type Person = { name: string; sysUserId: number; issues: number; weighted: number; resolved: number; unresolved: number; handed: number; handedOut: number; unknown: number; closure: number[]; first: number[]; resolve: number[] }
    const blank = (name: string, sysUserId: number): Person => ({ name, sysUserId, issues: 0, weighted: 0, resolved: 0, unresolved: 0, handed: 0, handedOut: 0, unknown: 0, closure: [], first: [], resolve: [] })
    const people = new Map<number, Person>()
    const person = (uid: number): Person => {
      if (!people.has(uid)) people.set(uid, blank(c.members.get(uid)?.name || String(uid), uid))
      return people.get(uid)!
    }
    let others = 0
    let nobody = 0
    for (const x of all) {
      const owner = Number(x.ownerSysUserId)
      const full = x.handover === 'full' && Number(x.handedFromSysUserId) > 0
      const dw = P ? difficultyWeight(P, x.difficulty as number) : 1
      if (Number(x.handedFromSysUserId) > 0 && Number(x.handedFromSysUserId) !== owner) {
        const h = person(Number(x.handedFromSysUserId))
        h.handedOut++
        h.weighted += full ? dw * 0.5 : 0
        h.closure.push(full ? P?.closureRule.handedFull ?? 0.8 : x.handover === 'part' ? P?.closureRule.handedPart ?? 0.4 : 0)
      }
      if (!owner) { if (!x.handlerUserId) nobody++; else others++; continue }
      const p = person(owner)
      p.issues++
      p.weighted += dw * (full ? 0.5 : 1)
      if (x.status === 'resolved') p.resolved++
      else if (x.status === 'unresolved') p.unresolved++
      else if (x.status === 'handed' || x.status === 'handed_part' || x.status === 'ticketed') p.handed++
      else p.unknown++
      const cv = P ? threadClosure(P, { firstSec: null, avgSec: null, status: String(x.status), ov: issueOv.get(Number(x.id)) }) : null
      if (cv !== null) p.closure.push(cv)
      if (x.firstReplySec != null) p.first.push(x.firstReplySec as number)
      if (x.resolveSec != null) p.resolve.push(x.resolveSec as number)
    }
    const summary = [...people.values()].map((p) => ({
      name: p.name, sysUserId: p.sysUserId, issues: p.issues, weighted: Math.round(p.weighted * 10) / 10,
      resolved: p.resolved, unresolved: p.unresolved, handed: p.handed, handedOut: p.handedOut, unknown: p.unknown,
      // 闭环率 = 各问题计分之和 ÷ 问题数（解决 1、交接完整 / 转工单 0.8、交接不完整 0.4、没解决 0；判断不了的不算）
      closureRate: p.closure.length ? Math.round((p.closure.reduce((a, b) => a + b, 0) / p.closure.length) * 1000) / 10 : null,
      avgFirstSec: avg(p.first), avgResolveSec: avg(p.resolve)
    })).sort((a, b) => b.issues - a.issues)


    // 筛选 + 分页
    let list = all
    if (q.handler === 'none') list = list.filter((x) => !x.handlerUserId)
    else if (q.handler === 'others') list = list.filter((x) => !x.ownerSysUserId && x.handlerUserId)
    else if (q.handler === 'at') list = list.filter((x) => x.atAssigned)
    else if (q.handler) list = list.filter((x) => String(x.ownerSysUserId) === q.handler || String(x.handedFromSysUserId) === q.handler)
    if (q.status && STATUS.includes(q.status)) list = list.filter((x) => x.status === q.status)
    // 复核：todo 待复核（置信度低于门槛、没复核）/ low 置信度低于门槛的全部 / done 复核过 / changed 主管改过处理人或状态
    if (q.review === 'todo') list = list.filter((x) => x.needsReview)
    else if (q.review === 'low') list = list.filter((x) => x.confidence != null && Number(x.confidence) < c.threshold)
    else if (q.review === 'done') list = list.filter((x) => !!x.correction)
    else if (q.review === 'changed') list = list.filter((x) => { const k = x.correction as { handlerChanged: boolean; statusChanged: boolean } | null; return !!k && (k.handlerChanged || k.statusChanged) })
    const kw = (q.keyword || '').trim()
    if (kw) list = list.filter((x) => `${x.summary} ${x.roomName} ${x.evidence}`.includes(kw))
    const page = Math.max(1, Number(q.page) || 1)
    const pageSize = Math.min(100, Math.max(10, Number(q.pageSize) || 20))

    const runs = await query<{ status: string; n: number; tin: number; tout: number; last: number }>(
      `SELECT status, COUNT(*) n, SUM(tokens_in) tin, SUM(tokens_out) tout, MAX(updated_at) last FROM wg_issue_runs
       WHERE department_id = ? AND day BETWEEN ? AND ? GROUP BY status`, [dept.id, from, to]
    )
    const failed = await query<{ room_id: string; day: string; error: string }>(
      "SELECT room_id, day, error FROM wg_issue_runs WHERE department_id = ? AND day BETWEEN ? AND ? AND status = 'failed' ORDER BY day DESC LIMIT 20", [dept.id, from, to]
    )
    return {
      success: true,
      data: {
        total: list.length,
        list: list.slice((page - 1) * pageSize, page * pageSize),
        counts: {
          all: all.length, others, nobody, atAssigned: all.filter((x) => x.atAssigned).length,
          reviewTodo: all.filter((x) => x.needsReview).length,
          lowConfidence: all.filter((x) => x.confidence != null && Number(x.confidence) < c.threshold).length,
          noConfidence: all.filter((x) => x.confidence == null).length,
          corrected: all.filter((x) => { const k = x.correction as { handlerChanged: boolean; statusChanged: boolean } | null; return !!k && (k.handlerChanged || k.statusChanged) }).length
        },
        reviewThreshold: c.threshold,
        // AI 判断计入的投诉 / 抱怨 / 表扬（针对本部门参与考核的人的）
        feedbackCounted: (await feedbackItems(dept.id)).filter((f) => f.counted && f.day >= from && f.day <= to && !!c.staff.get(f.target)?.counted).length,
        summary,
        analysis: {
          progress: analyzeProgress(dept.code),
          ok: Number(runs.find((r) => r.status === 'ok')?.n || 0),
          failed: Number(runs.find((r) => r.status === 'failed')?.n || 0),
          tokens: runs.reduce((s, r) => s + Number(r.tin || 0) + Number(r.tout || 0), 0),
          lastAt: Math.max(0, ...runs.map((r) => Number(r.last || 0))),
          failures: failed
        },
        handlers: [...staff.values()].filter((s) => s.counted).map((s) => ({ sysUserId: s.sysUserId, name: s.member }))
          .filter((v, i, a) => a.findIndex((y) => y.sysUserId === v.sysUserId) === i)
      }
    }
  })

  /** 问题详情：全部消息（标出解决那条）、可选的处理人 */
  app.get('/api/issues/:id', async (req) => {
    const dept = await groupDept(req)
    const id = Number((req.params as { id: string }).id)
    const [r] = await query<IssueRow>(`${SELECT} WHERE i.department_id = ? AND i.id = ?`, [dept.id, id])
    if (!r) throw new HttpError(404, '问题不存在')
    const c = await loadCtx(dept)
    const { staff } = c
    const ids = json<string[]>(r.message_ids, [])
    const msgs = ids.length ? await query<{ msg_id: string; sender_id: string; sender_name: string; is_staff: number; is_self: number; at_list: unknown; content: string; refer_id: string; quote_kind: string; send_time: number }>(
      'SELECT msg_id, sender_id, sender_name, is_staff, is_self, at_list, content, refer_id, quote_kind, send_time FROM wg_messages WHERE msg_id IN (?) ORDER BY send_time, msg_id', [ids]
    ) : []
    const e = effective(r, noAiHandler(r) ? firstAt(msgs, inDept(c)) : '')
    // 按 AI 判的处理人算首响 / 均响 / 处理时长和单题分（第二项规则）
    const mt = issueMetrics(msgs, e.handler, await metricsCtx(), e.status, Number(r.resolved_at))
    const v = view(r, c, e, mt)
    const P = dept.kpiTemplate === 'tech' ? ((await getRules(dept)).rules as TechRules).part2 : null
    const fbs = (await feedbackItems(dept.id)).filter((f) => f.issueId === r.id).map((f) => feedbackView(f, c))
    const fbBy = new Map(fbs.map((f) => [f.msgId, f]))
    // 评分明细：首响、均响、处理时效、是否解决逐项打分，晾着客户 / 交接遗漏 / 投诉抱怨表扬列出来
    const ov = (await issueScoreOverrides(dept.id)).get(r.id)
    const bd = P ? issueBreakdown(P, {
      ov,
      firstSec: mt.firstSec, firstFrom: mt.firstFrom, firstFromAt: mt.firstFromAt, avgSec: mt.avgSec, rounds: mt.rounds, status: e.status, resolveSec: mt.resolveSec,
      syncGapSec: mt.syncGapSec, upstream: e.upstream, ignoredWaits: mt.ignoredWaits, ignoredOff: e.ignoredOff,
      handedFromName: String(v.handedFromName || ''), handover: e.handover, atAssigned: e.atAssigned,
      feedback: fbs.filter((f) => f.targetUserId === e.handler || !e.handler).map((f) => ({ kind: f.kind, quote: String(f.quote), counted: !!f.counted }))
    }) : null
    const helpers = json<string[]>(r.helper_ids, []).map((h) => staff.get(h)?.nick || h)
    const speakers = [...new Set(msgs.filter((m) => m.is_staff && !m.is_self).map((m) => m.sender_id))]
    const options = [...new Set([...speakers, ...[...staff.entries()].filter(([, s]) => s.counted).map(([k]) => k)])]
      .map((uid) => ({ userId: uid, name: staff.get(uid)?.nick || uid, counted: !!staff.get(uid)?.counted }))
    return {
      success: true,
      data: {
        issue: {
          ...v, helpers, resolvedMsgId: r.resolved_msg_id,
          score: bd?.score ?? null,
          scoreParts: bd ? Object.fromEntries(bd.items.map((i) => [i.key, i.score === null ? null : (i.score / i.full) * 100])) : null,
          breakdown: bd
        },
        messages: msgs.map((m) => ({
          id: m.msg_id,
          senderType: m.is_self ? 'bot' : m.is_staff ? 'staff' : 'customer',
          senderName: m.is_staff ? staff.get(m.sender_id)?.nick || m.sender_name : m.sender_name,
          content: withAts(m.content, m.at_list),
          sendTime: Number(m.send_time),
          isResolved: m.msg_id === r.resolved_msg_id,
          // 引用回复：机器人给了被引用消息编号的（refer），或内容带企业微信引用前缀的（zh / en）
          quote: m.quote_kind || (m.refer_id ? 'refer' : ''),
          feedbackKind: fbBy.get(m.msg_id)?.kind || ''
        })),
        feedback: fbs,
        handlerOptions: options,
        scoreLogs: await scoreLogs(dept.id, r),
        correctionLogs: await correctionLogs(dept.id, r, c),
        reviewThreshold: c.threshold
      }
    }
  })

  /**
   * 主管复核一个群问题（工单 TK-20261204-0027 验收第 5 条，2026-12-09 起推翻「完全以 AI 为准」）：
   * - action = confirm：AI 判得对（记为复核过，不改）
   * - action = save：改处理人（userId；'' = 没人处理；不传 / null = 按 AI 的）和 / 或状态（不传 / null = 按 AI 的），改了要写理由
   * - action = clear：恢复 AI 判断（删掉复核记录，置信度低的回到待复核）
   * 按问题第一条消息存，重新分析后也找得回；每次都留痕、写审计日志；改完马上把会话记录 / 绩效第二项的数据对一遍。
   */
  app.put('/api/issues/:id/correct', async (req) => {
    const dept = await groupDept(req)
    const id = Number((req.params as { id: string }).id)
    const b = (req.body || {}) as { action?: string; handler?: string | null; status?: string | null; reason?: string }
    const action = String(b.action || '')
    if (!['confirm', 'save', 'clear'].includes(action)) throw new HttpError(400, '参数不对')
    const [r] = await query<IssueRow>(`${SELECT} WHERE i.department_id = ? AND i.id = ?`, [dept.id, id])
    if (!r) throw new HttpError(404, '问题不存在')
    const c = await loadCtx(dept)
    // 现在的处理人 / 状态（留痕用）
    const msgs = await query<{ at_list: unknown; send_time: number }>('SELECT at_list, send_time FROM wg_messages WHERE msg_id IN (?)', [json<string[]>(r.message_ids, []).concat('-')])
    const before = effective(r, noAiHandler(r) ? firstAt(msgs, inDept(c)) : '')
    const reason = String(b.reason || '').trim().slice(0, 500)
    let handler: string | null = null
    let status: string | null = null
    if (action === 'save') {
      if (b.handler !== null && b.handler !== undefined) {
        handler = String(b.handler).trim()
        if (handler && !c.staff.has(handler)) throw new HttpError(400, '处理人要从员工名单里选')
        // 和 AI 判的一样就当没改
        if (handler === r.handler_user_id) handler = null
      }
      if (b.status !== null && b.status !== undefined && b.status !== '') {
        status = String(b.status)
        if (!CORR_STATUS.includes(status)) throw new HttpError(400, '状态不对')
        if (status === r.status) status = null
      }
      if ((handler !== null || status !== null) && reason.length < 2) throw new HttpError(400, '改处理人 / 状态要写理由')
    }
    const t = now()
    const by = req.user!.username
    if (action === 'clear') {
      await execute('DELETE FROM wg_issue_corrections WHERE department_id = ? AND room_id = ? AND anchor_msg_id = ?', [dept.id, r.room_id, r.anchor_msg_id])
    } else {
      await execute(
        `INSERT INTO wg_issue_corrections (department_id, room_id, anchor_msg_id, handler, status, reason, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE handler = VALUES(handler), status = VALUES(status), reason = VALUES(reason), updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`,
        [dept.id, r.room_id, r.anchor_msg_id, handler, status, reason, by, t]
      )
    }
    const afterHandler = action === 'clear' ? r.handler_user_id : handler ?? r.handler_user_id
    const afterStatus = action === 'clear' ? r.status : status ?? r.status
    const logAction = action === 'save' && handler === null && status === null ? 'confirm' : action
    await execute(
      `INSERT INTO wg_issue_correction_logs (department_id, room_id, anchor_msg_id, issue_id, action, before_handler, before_status, after_handler, after_status, reason, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [dept.id, r.room_id, r.anchor_msg_id, r.id, logAction, before.handler, before.status, afterHandler, afterStatus, reason, by, t]
    )
    const nick = (u: string): string => (u ? c.staff.get(u)?.nick || u : '没人处理')
    await audit(req, `issue_correct_${logAction}`, `issue:${r.id}`, {
      handler: `${nick(before.handler)} → ${nick(afterHandler)}`, status: `${before.status} → ${afterStatus}`, reason
    }, dept.id)
    // 会话记录、绩效第二项用的数据马上对一遍
    await refreshIssueSessions(dept).catch((e) => console.error('[issues] 群问题写进会话记录失败', e))
    return { success: true }
  })

  /**
   * 主管改评分明细里的一项分（首次响应 / 平均响应 / 处理时效 / 是否解决），score = null 恢复系统分。
   * 存成「得该项分值的百分之几」，算进处理人的第二项（重新生成绩效报表后生效）；每次改动留痕、写审计日志。
   */
  app.put('/api/issues/:id/score', async (req) => {
    const dept = await groupDept(req)
    if (dept.kpiTemplate !== 'tech') throw new HttpError(400, '本部门没有第二项评分，不能改分')
    const id = Number((req.params as { id: string }).id)
    const body = (req.body || {}) as { item?: string; score?: number | string | null; reason?: string }
    const item = String(body.item || '') as IssueItem
    if (!ISSUE_ITEMS.includes(item)) throw new HttpError(400, '参数不对')
    const [r] = await query<IssueRow>(`${SELECT} WHERE i.department_id = ? AND i.id = ?`, [dept.id, id])
    if (!r) throw new HttpError(404, '问题不存在')
    const P = ((await getRules(dept)).rules as TechRules).part2
    const full = P.weights[item]
    if (!(full > 0)) throw new HttpError(400, `考核规则里「${ISSUE_ITEM_NAME[item]}」的分值是 0，不考核这一项`)
    // 现在显示的分（改过的是改后分）和系统分，留痕用
    const c = await loadCtx(dept)
    const ids = json<string[]>(r.message_ids, [])
    const msgs = ids.length ? await query<IssueMsg & { at_list: unknown }>(
      'SELECT msg_id, sender_id, sender_name, is_staff, is_self, at_list, content, send_time FROM wg_messages WHERE msg_id IN (?) ORDER BY send_time, msg_id', [ids]
    ) : []
    const e = effective(r, noAiHandler(r) ? firstAt(msgs, inDept(c)) : '')
    const mt = issueMetrics(msgs, e.handler, await metricsCtx(), e.status, Number(r.resolved_at))
    const old = (await issueScoreOverrides(dept.id)).get(r.id)
    const bd = issueBreakdown(P, {
      ov: old, firstSec: mt.firstSec, firstFrom: mt.firstFrom, firstFromAt: mt.firstFromAt, avgSec: mt.avgSec, rounds: mt.rounds, status: e.status, resolveSec: mt.resolveSec,
      syncGapSec: mt.syncGapSec, upstream: e.upstream, ignoredWaits: [], ignoredOff: true, handedFromName: '', handover: '', atAssigned: e.atAssigned, feedback: []
    })
    const it = bd.items.find((x) => x.key === item)!
    const before = it.score
    const system = it.adjusted ? it.adjusted.system : it.score
    const clear = body.score === null || body.score === undefined || body.score === ''
    const reason = String(body.reason || '').trim().slice(0, 500)
    const t = now()
    const by = req.user!.username
    let after: number | null = null
    if (clear) {
      await execute('DELETE FROM wg_issue_score_overrides WHERE department_id = ? AND room_id = ? AND anchor_msg_id = ? AND item = ?', [dept.id, r.room_id, r.anchor_msg_id, item])
    } else {
      after = Math.round(Number(body.score) * 10) / 10
      if (!Number.isFinite(after) || after < 0 || after > full) throw new HttpError(400, `${ISSUE_ITEM_NAME[item]}要在 0 ~ ${full} 之间`)
      if (reason.length < 2) throw new HttpError(400, '改分要写理由')
      await execute(
        `INSERT INTO wg_issue_score_overrides (department_id, room_id, anchor_msg_id, item, pct, reason, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE pct = VALUES(pct), reason = VALUES(reason), updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`,
        [dept.id, r.room_id, r.anchor_msg_id, item, Math.round((after / full) * 10000) / 100, reason, by, t]
      )
    }
    await execute(
      `INSERT INTO wg_issue_score_logs (department_id, room_id, anchor_msg_id, issue_id, item, action, full_score, system_score, before_score, after_score, reason, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [dept.id, r.room_id, r.anchor_msg_id, r.id, item, clear ? 'clear' : 'set', full, system, before, after, reason, by, t]
    )
    await audit(req, clear ? 'issue_score_clear' : 'issue_score', `issue:${r.id}:${item}`, { item: ISSUE_ITEM_NAME[item], before, after, system, full, reason }, dept.id)
    return { success: true }
  })

  // ─── 切分抽查（工单 TK-20261204-0027 验收第 4 条）：随机抽一批群问题，逐个标「切分对 / 不对」，算准确率 ───
  /** 抽查批次列表（新的在前），带进度和准确率 */
  app.get('/api/issues/samples', async (req) => {
    const dept = await groupDept(req)
    const rows = await query<{ id: number; day_from: string; day_to: string; size: number; created_by: string; created_at: number; checked: number; ok: number }>(
      `SELECT s.id, s.day_from, s.day_to, s.size, s.created_by, s.created_at,
              (SELECT COUNT(*) FROM wg_issue_sample_items x WHERE x.sample_id = s.id AND x.verdict IS NOT NULL) checked,
              (SELECT COUNT(*) FROM wg_issue_sample_items x WHERE x.sample_id = s.id AND x.verdict = 'ok') ok
       FROM wg_issue_samples s WHERE s.department_id = ? ORDER BY s.id DESC LIMIT 50`, [dept.id]
    )
    return {
      success: true,
      data: rows.map((r) => ({
        id: Number(r.id), from: r.day_from, to: r.day_to, size: Number(r.size), createdBy: r.created_by, createdAt: Number(r.created_at),
        checked: Number(r.checked), ok: Number(r.ok), accuracy: Number(r.checked) ? Math.round((Number(r.ok) / Number(r.checked)) * 1000) / 10 : null
      }))
    }
  })

  /** 新抽一批：从日期范围里随机抽 size 个群问题（默认 100） */
  app.post('/api/issues/samples', async (req) => {
    const dept = await groupDept(req)
    const b = (req.body || {}) as { from?: string; to?: string; size?: number }
    const re = /^\d{4}-\d{2}-\d{2}$/
    if (!re.test(String(b.from)) || !re.test(String(b.to)) || String(b.from) > String(b.to)) throw new HttpError(400, '请选择日期')
    const size = Math.min(300, Math.max(10, Math.trunc(Number(b.size) || 100)))
    const picked = await query<{ id: number; room_id: string; anchor_msg_id: string; summary: string }>(
      'SELECT id, room_id, anchor_msg_id, summary FROM wg_issues WHERE department_id = ? AND day BETWEEN ? AND ? ORDER BY RAND() LIMIT ?',
      [dept.id, b.from, b.to, size]
    )
    if (!picked.length) throw new HttpError(400, '这段日期里没有群问题')
    const res = await execute(
      'INSERT INTO wg_issue_samples (department_id, day_from, day_to, size, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [dept.id, b.from, b.to, picked.length, req.user!.username, now()]
    )
    const sid = res.insertId
    await execute(
      'INSERT INTO wg_issue_sample_items (sample_id, seq, issue_id, room_id, anchor_msg_id, summary) VALUES ?',
      [picked.map((p, i) => [sid, i + 1, p.id, p.room_id, p.anchor_msg_id, (p.summary || '').slice(0, 500)])]
    )
    await audit(req, 'issue_sample_create', String(sid), { from: b.from, to: b.to, size: picked.length }, dept.id)
    return { success: true, data: { id: sid, size: picked.length } }
  })

  /** 一批的明细：每个问题现在的编号（按第一条消息对回，重新分析过也找得到）、群、日期、状态、处理人、核对结果 */
  app.get('/api/issues/samples/:sid', async (req) => {
    const dept = await groupDept(req)
    const sid = Number((req.params as { sid: string }).sid)
    const [s] = await query<{ id: number }>('SELECT id FROM wg_issue_samples WHERE id = ? AND department_id = ?', [sid, dept.id])
    if (!s) throw new HttpError(404, '抽查批次不存在')
    const c = await loadCtx(dept)
    const rows = await query<{ seq: number; summary: string; verdict: string | null; note: string; checked_by: string; checked_at: number; cur_id: number | null; room_name: string | null; day: string | null; status: string | null; handler_user_id: string | null; msg_cnt: number | null }>(
      `SELECT x.seq, x.summary, x.verdict, x.note, x.checked_by, x.checked_at,
              i.id cur_id, i.room_name, i.day, i.status, i.handler_user_id, JSON_LENGTH(i.message_ids) msg_cnt
       FROM wg_issue_sample_items x
       LEFT JOIN wg_issues i ON i.department_id = ? AND i.room_id = x.room_id AND i.anchor_msg_id = x.anchor_msg_id
       WHERE x.sample_id = ? ORDER BY x.seq`, [dept.id, sid]
    )
    return {
      success: true,
      data: rows.map((r) => ({
        seq: Number(r.seq), issueId: r.cur_id ? Number(r.cur_id) : null, summary: r.summary, roomName: r.room_name || '（问题已不存在）', day: r.day || '',
        status: r.status || '', handlerName: r.handler_user_id ? c.staff.get(r.handler_user_id)?.nick || r.handler_user_id : '', msgCount: Number(r.msg_cnt || 0),
        verdict: r.verdict, note: r.note, checkedBy: r.checked_by, checkedAt: Number(r.checked_at)
      }))
    }
  })

  /** 标一个问题：verdict = ok 切分对 / bad 不对 / null 清掉 */
  app.put('/api/issues/samples/:sid/items/:seq', async (req) => {
    const dept = await groupDept(req)
    const p = req.params as { sid: string; seq: string }
    const b = (req.body || {}) as { verdict?: string | null; note?: string }
    const verdict = b.verdict === 'ok' || b.verdict === 'bad' ? b.verdict : null
    const [s] = await query<{ id: number }>('SELECT id FROM wg_issue_samples WHERE id = ? AND department_id = ?', [Number(p.sid), dept.id])
    if (!s) throw new HttpError(404, '抽查批次不存在')
    const r = await execute(
      'UPDATE wg_issue_sample_items SET verdict = ?, note = ?, checked_by = ?, checked_at = ? WHERE sample_id = ? AND seq = ?',
      [verdict, String(b.note || '').slice(0, 500), verdict ? req.user!.username : '', verdict ? now() : 0, Number(p.sid), Number(p.seq)]
    )
    if (!r.affectedRows) throw new HttpError(404, '没有这个问题')
    return { success: true }
  })

  /** 删掉一批抽查 */
  app.delete('/api/issues/samples/:sid', async (req) => {
    const dept = await groupDept(req)
    const sid = Number((req.params as { sid: string }).sid)
    const [s] = await query<{ id: number }>('SELECT id FROM wg_issue_samples WHERE id = ? AND department_id = ?', [sid, dept.id])
    if (!s) throw new HttpError(404, '抽查批次不存在')
    await execute('DELETE FROM wg_issue_sample_items WHERE sample_id = ?', [sid])
    await execute('DELETE FROM wg_issue_samples WHERE id = ?', [sid])
    await audit(req, 'issue_sample_delete', String(sid), null, dept.id)
    return { success: true }
  })

  /** AI 标出的客户反馈（投诉 / 抱怨 / 表扬）：按问题开始日期筛，decision = pending / ok / no */
  app.get('/api/issues/feedback', async (req) => {
    const dept = await groupDept(req)
    const q = req.query as Record<string, string | undefined>
    const from = String(q.from || '0000-00-00')
    const to = String(q.to || '9999-99-99')
    const c = await loadCtx(dept)
    let list = (await feedbackItems(dept.id)).filter((f) => f.day >= from && f.day <= to)
    if (q.decision === 'counted') list = list.filter((f) => f.counted)
    else if (q.decision === 'not') list = list.filter((f) => !f.counted)
    // 默认只列针对本部门参与考核的人的（只有这些计入绩效）；计入的排前面
    if (q.scope !== 'all') list = list.filter((f) => !!c.staff.get(f.target)?.counted)
    list.sort((a, b) => Number(b.counted) - Number(a.counted) || b.at - a.at)
    return { success: true, data: list.map((f) => feedbackView(f, c)) }
  })

  /** 手动重新分析一段时间（force = 不用缓存，全部重调 AI） */
  app.post('/api/issues/analyze', async (req) => {
    const dept = await groupDept(req)
    const b = (req.body || {}) as { from?: string; to?: string; force?: boolean }
    const from = String(b.from || '')
    const to = String(b.to || '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) throw new HttpError(400, '请选择日期')
    try {
      const p = await startAnalyze(dept, from, to, req.user!.username, !!b.force)
      await audit(req, 'issue_analyze', dept.code, { from, to, force: !!b.force }, dept.id)
      return { success: true, data: p }
    } catch (err) {
      throw new HttpError(err instanceof AnalyzeBusyError ? 409 : 400, (err as Error).message)
    }
  })

  app.get('/api/issues/progress', async (req) => {
    const dept = await groupDept(req)
    return { success: true, data: analyzeProgress(dept.code) }
  })
}
