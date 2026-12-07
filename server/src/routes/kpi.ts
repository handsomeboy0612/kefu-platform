/**
 * 绩效考核接口：考核规则、生成报表（自动存快照）、历史快照、回复率 / 差评剔除、技术支持部的每月人工录入。
 * 技术支持部生成报表时另从运维平台（MCP 只读 SQL）拉已关工单算第三项。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { audit, HttpError, resolveDepartment, type Department } from '../auth'
import { execute, now, query } from '../db'
import { deptProjectId } from '../members'
import { defaultRules, getRules, normalizeRules, resetRules, saveRules, type CsRules, type ManualEntry, type TechRules } from '../kpi/rules'
import { loadInputs, SsReportError } from '../kpi/inputs'
import { calcCs } from '../kpi/calc-cs'
import { applyOverrides, calcTech, OVERRIDE_FIELDS, type GroupStats, type OverrideField, type ScoreOverride, type TechKpiResult } from '../kpi/calc-tech'
import { confirmedFeedback, coverage, issueStats } from '../kpi/data'
import { refreshIssueSessions } from '../issues/sessions'
import { getDeptSetting, isSectionConfigured } from '../settings'
import { fetchOpsData } from '../services/ops'
import { describeFetchError } from '../services/salesmartly'
import { matchOpsUsers, ticketCredits, type TicketLoad } from '../kpi/tickets'

const MAX_DAYS = 62
const ANCHOR = 'IF(s.assign_time > 0, s.assign_time, s.start_time)'

const pad = (n: number): string => String(n).padStart(2, '0')
const monthOf = (sec: number): string => {
  const d = new Date(sec * 1000)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`
}

async function scope(req: FastifyRequest): Promise<{ dept: Department; projectId: string }> {
  const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
  const projectId = await deptProjectId(dept)
  if (!projectId) throw new HttpError(400, '本部门还没有填 SaleSmartly 项目')
  return { dept, projectId }
}

function parseRange(b: unknown, e: unknown): { begin: number; end: number } {
  const begin = Math.trunc(Number(b))
  const end = Math.trunc(Number(e))
  if (!Number.isFinite(begin) || !Number.isFinite(end) || begin >= end) throw new HttpError(400, '请选择考核时段')
  if (end - begin > MAX_DAYS * 86400) throw new HttpError(400, `考核时段最长 ${MAX_DAYS} 天`)
  return { begin, end }
}

async function getManual(deptId: number, month: string): Promise<Record<string, ManualEntry>> {
  const rows = await query<{ sys_user_id: number; data: unknown }>(
    'SELECT sys_user_id, data FROM kpi_manual WHERE department_id = ? AND month = ?', [deptId, month]
  )
  const out: Record<string, ManualEntry> = {}
  for (const r of rows) out[String(r.sys_user_id)] = (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as ManualEntry
  return out
}

/** 对公群的群问题（只有开了对公群的部门有）；先对一遍，保证处理人、状态、难度是最新的 */
async function loadGroupStats(dept: Department, projectId: string, begin: number, end: number): Promise<GroupStats> {
  if (!dept.groupChat) return {}
  await refreshIssueSessions(dept)
  return issueStats(projectId, dept.id, begin, end)
}

/**
 * 第三项 · 工单处理：从运维平台拉时段里关单的工单，按名字对上本部门成员。
 * 运维平台没配置 → load = null（第三项按 0 张处理，页面提示）；
 * 配置了但拉不到（如运维平台的 IP 白名单拦了）→ 报表照样生成，第三项不算，error 里写原因、页面醒目提示（不让第三项卡住整张报表）。
 */
async function loadTickets(dept: Department, projectId: string, R: TechRules, begin: number, end: number): Promise<{ load: TicketLoad | null; error: string }> {
  const cfg = await getDeptSetting(dept.code, 'ops')
  if (!isSectionConfigured('ops', cfg)) return { load: null, error: '' }
  let data
  try {
    data = await fetchOpsData(cfg, begin, end)
  } catch (err) {
    return { load: null, error: describeFetchError(err) }
  }
  const members = await query<{ sys_user_id: number; nickname: string }>(
    'SELECT sys_user_id, nickname FROM members WHERE project_id = ? AND department_id = ?', [projectId, dept.id]
  )
  const map = matchOpsUsers(members.map((m) => ({ sysUserId: Number(m.sys_user_id), nickname: m.nickname })), data.users)
  return { load: ticketCredits(R.part3, data, map, new Map(members.map((m) => [Number(m.sys_user_id), m.nickname]))), error: '' }
}

/** 这个时段的主管改分（重新生成同一时段的报表时套上，不会被覆盖） */
async function getOverrides(deptId: number, begin: number, end: number): Promise<ScoreOverride[]> {
  const rows = await query<{ sys_user_id: number; field: string; score: string; reason: string; updated_by: string; updated_at: number }>(
    'SELECT sys_user_id, field, score, reason, updated_by, updated_at FROM kpi_overrides WHERE department_id = ? AND range_begin = ? AND range_end = ?',
    [deptId, begin, end]
  )
  return rows.map((r) => ({ sysUserId: Number(r.sys_user_id), field: r.field as OverrideField, score: Number(r.score), reason: r.reason, by: r.updated_by, at: Number(r.updated_at) }))
}

const FIELD_NAME: Record<OverrideField, string> = { p1: '第一项', p2: '第二项', p3: '第三项', supervisor: '主管评分', total: '总 KPI' }

/** 检查会话属于本部门客服 */
async function ownSession(deptId: number, projectId: string, sessionId: string): Promise<void> {
  const [row] = await query(
    `SELECT 1 FROM ss_sessions s JOIN members m ON m.project_id = s.project_id AND m.sys_user_id = s.sys_user_id AND m.department_id = ?
     WHERE s.project_id = ? AND s.session_id = ?`, [deptId, projectId, sessionId]
  )
  if (!row) throw new HttpError(404, '会话不存在，或不是本部门客服接待的')
}

export async function kpiRoutes(app: FastifyInstance): Promise<void> {
  // 没有绩效考核的部门（渠道事业部，规则还没出）：绩效相关接口一律不给用（只作用于本文件的接口）
  app.addHook('preHandler', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    if (dept.kpiTemplate === 'none') throw new HttpError(400, `${dept.name}还没有绩效考核`)
  })

  // ─── 规则 ───────────────────────────────────────────
  app.get('/api/kpi/rules', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    const r = await getRules(dept)
    return { success: true, data: { ...r, template: dept.kpiTemplate, defaults: defaultRules(dept) } }
  })

  app.put('/api/kpi/rules', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    let rules
    try {
      rules = normalizeRules(dept, req.body)
    } catch (err) {
      throw new HttpError(400, (err as Error).message)
    }
    await saveRules(dept, rules, req.user!.username)
    await audit(req, 'kpi_rules_update', dept.code, rules, dept.id)
    const r = await getRules(dept)
    return { success: true, data: { ...r, template: dept.kpiTemplate, defaults: defaultRules(dept) } }
  })

  app.post('/api/kpi/rules/reset', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    await resetRules(dept)
    await audit(req, 'kpi_rules_reset', dept.code, null, dept.id)
    const r = await getRules(dept)
    return { success: true, data: { ...r, template: dept.kpiTemplate, defaults: defaultRules(dept) } }
  })

  // ─── 生成报表 ───────────────────────────────────────
  /** 生成前的提示：这个时段本地会话的 AI 评分覆盖情况 */
  app.get('/api/kpi/coverage', async (req) => {
    const { dept, projectId } = await scope(req)
    const q = req.query as { begin?: string; end?: string }
    const { begin, end } = parseRange(q.begin, q.end)
    return { success: true, data: await coverage(projectId, dept.id, begin, end) }
  })

  app.post('/api/kpi/calculate', async (req) => {
    const { dept, projectId } = await scope(req)
    const body = (req.body || {}) as { begin?: number; end?: number }
    const { begin, end } = parseRange(body.begin, body.end)
    const { rules } = await getRules(dept)
    const graceSec = dept.kpiTemplate === 'tech' ? (rules as TechRules).part1.replyRate.graceSec : (rules as CsRules).replyGraceSec
    let inputs
    try {
      inputs = await loadInputs(dept, projectId, begin, end, graceSec)
    } catch (err) {
      if (err instanceof SsReportError) throw new HttpError(502, err.message)
      throw err
    }
    const month = monthOf(begin)
    let tickets: TicketLoad | null = null
    let ticketError = ''
    let ticketConfigured = false
    let results
    if (dept.kpiTemplate === 'tech') {
      const t = await loadTickets(dept, projectId, rules as TechRules, begin, end)
      tickets = t.load
      ticketError = t.error
      ticketConfigured = !!t.load || !!t.error
      results = calcTech(
        rules as TechRules, inputs, await getManual(dept.id, month), await loadGroupStats(dept, projectId, begin, end),
        dept.groupChat ? await confirmedFeedback(projectId, dept.id, begin, end) : {}, tickets?.stats || {}
      )
      // 主管改过的分照样套上（改分按时段单独存，重新生成不覆盖）
      results = applyOverrides(rules as TechRules, results, await getOverrides(dept.id, begin, end))
    } else {
      results = calcCs(rules as CsRules, inputs)
    }
    const uncached = Object.values(inputs.reply).reduce((s, v) => s + v.uncached, 0)
    const payload = {
      results, excluded: inputs.excluded, month, replyUncached: uncached,
      // 第三项的来源：没配置运维平台时 configured = false；unmatched = 有工单但对不上本部门成员的运维平台账号
      ...(dept.kpiTemplate === 'tech' ? { tickets: { configured: ticketConfigured, error: ticketError, department: tickets?.department || '', unmatched: tickets?.unmatched || [], commentSource: tickets?.commentSource || '' } } : {})
    }

    const t = now()
    await execute(
      `INSERT INTO kpi_snapshots (department_id, range_begin, range_end, template, rules, results, created_by, created_at)
       VALUES (?, ?, ?, ?, CAST(? AS JSON), CAST(? AS JSON), ?, ?)
       ON DUPLICATE KEY UPDATE template = VALUES(template), rules = VALUES(rules), results = VALUES(results),
         created_by = VALUES(created_by), created_at = VALUES(created_at)`,
      [dept.id, begin, end, dept.kpiTemplate, JSON.stringify(rules), JSON.stringify(payload), req.user!.username, t]
    )
    return { success: true, data: { template: dept.kpiTemplate, begin, end, rules, ...payload, createdAt: t, createdBy: req.user!.username } }
  })

  // ─── 快照 ───────────────────────────────────────────
  app.get('/api/kpi/snapshots', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    const rows = await query<{ id: number; range_begin: number; range_end: number; created_by: string; created_at: number; n: number }>(
      `SELECT id, range_begin, range_end, created_by, created_at, JSON_LENGTH(results, '$.results') n
       FROM kpi_snapshots WHERE department_id = ? ORDER BY range_begin DESC, range_end DESC LIMIT 100`, [dept.id]
    )
    return {
      success: true,
      data: rows.map((r) => ({ id: r.id, begin: Number(r.range_begin), end: Number(r.range_end), createdBy: r.created_by, createdAt: Number(r.created_at), count: Number(r.n) }))
    }
  })

  app.get('/api/kpi/snapshots/:id', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    const [r] = await query<{ range_begin: number; range_end: number; template: string; rules: unknown; results: unknown; created_by: string; created_at: number }>(
      'SELECT * FROM kpi_snapshots WHERE id = ? AND department_id = ?', [Number((req.params as { id: string }).id), dept.id]
    )
    if (!r) throw new HttpError(404, '快照不存在')
    const parse = (v: unknown): unknown => (typeof v === 'string' ? JSON.parse(v) : v)
    return {
      success: true,
      data: { template: r.template, begin: Number(r.range_begin), end: Number(r.range_end), rules: parse(r.rules), ...(parse(r.results) as object), createdAt: Number(r.created_at), createdBy: r.created_by }
    }
  })

  /**
   * 删掉一份报表（快照）。只删这份报表本身：人工录入（按月存）、主管改分（按时段存）、剔除记录都留着，
   * 以后重新生成同一时段的报表照样会用上。只有本部门主管和总管理员能删（resolveDepartment 管）。
   */
  app.delete('/api/kpi/snapshots/:id', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    const id = Number((req.params as { id: string }).id)
    const [r] = await query<{ range_begin: number; range_end: number; created_by: string; created_at: number }>(
      'SELECT range_begin, range_end, created_by, created_at FROM kpi_snapshots WHERE id = ? AND department_id = ?', [id, dept.id]
    )
    if (!r) throw new HttpError(404, '报表不存在')
    await execute('DELETE FROM kpi_snapshots WHERE id = ? AND department_id = ?', [id, dept.id])
    await audit(req, 'kpi_snapshot_delete', String(id), { begin: Number(r.range_begin), end: Number(r.range_end), createdBy: r.created_by, createdAt: Number(r.created_at) }, dept.id)
    return { success: true }
  })

  // ─── 回复率 / 差评明细和剔除 ───────────────────────
  /** 某客服时段内「客户说过话但人工没回」的会话（和回复率同口径） */
  app.get('/api/kpi/unreplied', async (req) => {
    const { dept, projectId } = await scope(req)
    const q = req.query as { begin?: string; end?: string; member?: string }
    const { begin, end } = parseRange(q.begin, q.end)
    const { rules } = await getRules(dept)
    const graceSec = dept.kpiTemplate === 'tech' ? (rules as TechRules).part1.replyRate.graceSec : (rules as CsRules).replyGraceSec
    const rows = await query<{
      session_id: string; customer_name: string; channel: number; start_time: number; anchor: number; end_time: number;
      user_msg_count: number; msgs_synced: number; exempt: number
    }>(
      `SELECT s.session_id, s.customer_name, s.channel, s.start_time, ${ANCHOR} anchor, s.end_time, s.user_msg_count, s.msgs_synced,
              EXISTS (SELECT 1 FROM kpi_exemptions e WHERE e.project_id = s.project_id AND e.session_id = s.session_id AND e.kind = 'reply') exempt
       FROM ss_sessions s
       JOIN members m ON m.project_id = s.project_id AND m.sys_user_id = s.sys_user_id AND m.department_id = ?
       WHERE s.project_id = ? AND s.source = 'ss' AND s.sys_user_id = ? AND s.user_msg_count > 0 AND s.end_time > 0
         AND s.start_time BETWEEN ? AND ? AND ${ANCHOR} BETWEEN ? AND ?
         AND IF(s.msgs_synced = 1,
                NOT EXISTS (SELECT 1 FROM ss_messages x WHERE x.project_id = s.project_id AND x.session_id = s.session_id AND x.sender_type = 'staff' AND x.recalled = 0),
                s.kf_msg_count = 0)
       ORDER BY s.start_time DESC`,
      [dept.id, projectId, Number(q.member), begin - 7 * 86400, end, begin, end]
    )
    return {
      success: true,
      data: {
        graceSec,
        list: rows.map((r) => {
          const durationSec = Number(r.end_time) - Number(r.anchor)
          return {
            sessionId: r.session_id, customerName: r.customer_name, channel: r.channel, startTime: Number(r.start_time),
            durationSec, customerMsgCount: r.user_msg_count, uncached: !r.msgs_synced,
            graced: durationSec < graceSec, exempt: !!r.exempt
          }
        })
      }
    }
  })

  /** 某客服时段内客户评过分的会话（低星在前），可以标记申诉剔除 */
  app.get('/api/kpi/scored', async (req) => {
    const { dept, projectId } = await scope(req)
    const q = req.query as { begin?: string; end?: string; member?: string }
    const { begin, end } = parseRange(q.begin, q.end)
    const rows = await query<{ session_id: string; customer_name: string; channel: number; start_time: number; star_score: number; exempt: number }>(
      `SELECT s.session_id, s.customer_name, s.channel, s.start_time, s.star_score,
              EXISTS (SELECT 1 FROM kpi_exemptions e WHERE e.project_id = s.project_id AND e.session_id = s.session_id AND e.kind = 'bad_review') exempt
       FROM ss_sessions s
       JOIN members m ON m.project_id = s.project_id AND m.sys_user_id = s.sys_user_id AND m.department_id = ?
       WHERE s.project_id = ? AND s.source = 'ss' AND s.sys_user_id = ? AND s.star_score > 0
         AND s.start_time BETWEEN ? AND ? AND ${ANCHOR} BETWEEN ? AND ?
       ORDER BY s.star_score, s.start_time DESC`,
      [dept.id, projectId, Number(q.member), begin - 7 * 86400, end, begin, end]
    )
    return {
      success: true,
      data: rows.map((r) => ({ sessionId: r.session_id, customerName: r.customer_name, channel: r.channel, startTime: Number(r.start_time), starScore: r.star_score, exempt: !!r.exempt }))
    }
  })

  app.post('/api/kpi/exempt', async (req) => {
    const { dept, projectId } = await scope(req)
    const body = (req.body || {}) as { sessionId?: string; kind?: string; exempt?: boolean }
    const sessionId = String(body.sessionId || '')
    const kind = body.kind === 'bad_review' ? 'bad_review' : body.kind === 'reply' ? 'reply' : ''
    if (!sessionId || !kind) throw new HttpError(400, '参数不对')
    await ownSession(dept.id, projectId, sessionId)
    if (kind === 'bad_review') {
      const [s] = await query<{ star_score: number }>('SELECT star_score FROM ss_sessions WHERE project_id = ? AND session_id = ?', [projectId, sessionId])
      if (body.exempt && !(s?.star_score > 0)) throw new HttpError(400, '这个会话客户没有评分，不用剔除')
    }
    if (body.exempt) {
      await execute(
        'INSERT IGNORE INTO kpi_exemptions (project_id, session_id, kind, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
        [projectId, sessionId, kind, req.user!.username, now()]
      )
    } else {
      await execute('DELETE FROM kpi_exemptions WHERE project_id = ? AND session_id = ? AND kind = ?', [projectId, sessionId, kind])
    }
    await audit(req, body.exempt ? 'kpi_exempt' : 'kpi_unexempt', `${kind}:${sessionId}`, null, dept.id)
    return { success: true }
  })

  // ─── 技术支持部主管改分 ─────────────────────────
  /**
   * 改一格分 / 恢复系统分（score = null）。只有本部门主管和总管理员能改（resolveDepartment 管）；
   * 改的是这个时段的报表：改完把快照里的结果按全部改分重算一遍（总 KPI、系数、卓越之星跟着变）再存回去。
   */
  app.put('/api/kpi/override', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    if (dept.kpiTemplate !== 'tech') throw new HttpError(400, '本部门的考核规则不能手动改分')
    const body = (req.body || {}) as { begin?: number; end?: number; sysUserId?: number; field?: string; score?: number | string | null; reason?: string }
    const { begin, end } = parseRange(body.begin, body.end)
    const uid = Number(body.sysUserId)
    const field = String(body.field || '') as OverrideField
    if (!uid || !OVERRIDE_FIELDS.includes(field)) throw new HttpError(400, '参数不对')
    const [snap] = await query<{ id: number; rules: unknown; results: unknown }>(
      'SELECT id, rules, results FROM kpi_snapshots WHERE department_id = ? AND range_begin = ? AND range_end = ?', [dept.id, begin, end]
    )
    if (!snap) throw new HttpError(404, '这个时段还没有生成报表，先生成再改分')
    const parse = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T
    const R = parse<TechRules>(snap.rules)
    const payload = parse<{ results: TechKpiResult[] }>(snap.results)
    if (!R?.supervisor || !payload.results.some((x) => x.weights)) throw new HttpError(400, '这是按旧标准生成的报表，不能改分；请按新规则重新生成这个时段的报表')
    const person = payload.results.find((x) => x.sysUserId === uid)
    if (!person) throw new HttpError(404, '报表里没有这个人')
    const sys = person.system ?? { p1: person.p1Used, p2: person.p2Used, p3: person.p3Used, supervisor: person.supervisorScore, total: person.finalScore }
    if (field === 'p3' && sys.p3 === null) throw new HttpError(400, '这个人本期没有已关工单，第三项不计分，不能改')
    const shown: Record<OverrideField, number | null> = { p1: person.p1Used, p2: person.p2Used, p3: person.p3Used, supervisor: person.supervisorScore, total: person.finalScore }
    const before = shown[field]
    const systemScore = person.adjust?.[field]?.system ?? (field === 'total' ? person.finalScore : (sys as Record<string, number | null>)[field])
    const t = now()
    const by = req.user!.username
    const clear = body.score === null || body.score === undefined || body.score === ''
    const reason = String(body.reason || '').trim().slice(0, 500)
    if (clear) {
      await execute('DELETE FROM kpi_overrides WHERE department_id = ? AND range_begin = ? AND range_end = ? AND sys_user_id = ? AND field = ?', [dept.id, begin, end, uid, field])
    } else {
      const score = Math.round(Number(body.score) * 10) / 10
      const max = field === 'supervisor' ? R.total.supervisorMax : 110
      if (!Number.isFinite(score) || score < 0 || score > max) throw new HttpError(400, `${FIELD_NAME[field]}要在 0 ~ ${max} 之间`)
      if (reason.length < 2) throw new HttpError(400, '改分要写理由')
      await execute(
        `INSERT INTO kpi_overrides (department_id, range_begin, range_end, sys_user_id, field, score, reason, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE score = VALUES(score), reason = VALUES(reason), updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`,
        [dept.id, begin, end, uid, field, score, reason, by, t]
      )
    }
    const after = clear ? null : Math.round(Number(body.score) * 10) / 10
    await execute(
      `INSERT INTO kpi_override_logs (department_id, range_begin, range_end, sys_user_id, field, action, system_score, before_score, after_score, reason, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [dept.id, begin, end, uid, field, clear ? 'clear' : 'set', systemScore, before, after, reason, by, t]
    )
    await audit(req, clear ? 'kpi_override_clear' : 'kpi_override', `${begin}-${end}:${uid}:${field}`, { name: person.name, field: FIELD_NAME[field], before, after, system: systemScore, reason }, dept.id)
    // 按全部改分重算快照里的结果
    payload.results = applyOverrides(R, payload.results, await getOverrides(dept.id, begin, end))
    await execute('UPDATE kpi_snapshots SET results = CAST(? AS JSON) WHERE id = ?', [JSON.stringify(payload), snap.id])
    const [r] = await query<{ range_begin: number; range_end: number; template: string; rules: unknown; results: unknown; created_by: string; created_at: number }>(
      'SELECT * FROM kpi_snapshots WHERE id = ?', [snap.id]
    )
    return {
      success: true,
      data: { template: r.template, begin: Number(r.range_begin), end: Number(r.range_end), rules: parse(r.rules), ...(parse(r.results) as object), createdAt: Number(r.created_at), createdBy: r.created_by }
    }
  })

  /** 改分记录（留痕）：某人某时段的全部改动，新的在前 */
  app.get('/api/kpi/override-logs', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    const q = req.query as { begin?: string; end?: string; member?: string }
    const { begin, end } = parseRange(q.begin, q.end)
    const rows = await query<{ field: string; action: string; system_score: string | null; before_score: string | null; after_score: string | null; reason: string; created_by: string; created_at: number }>(
      `SELECT field, action, system_score, before_score, after_score, reason, created_by, created_at FROM kpi_override_logs
       WHERE department_id = ? AND range_begin = ? AND range_end = ? AND sys_user_id = ? ORDER BY id DESC LIMIT 200`,
      [dept.id, begin, end, Number(q.member)]
    )
    const n = (v: string | null): number | null => (v == null ? null : Number(v))
    return {
      success: true,
      data: rows.map((r) => ({
        field: r.field, fieldName: FIELD_NAME[r.field as OverrideField] || r.field, action: r.action,
        system: n(r.system_score), before: n(r.before_score), after: n(r.after_score), reason: r.reason, by: r.created_by, at: Number(r.created_at)
      }))
    }
  })

  // ─── 技术支持部每月人工录入 ───────────────────────
  app.get('/api/kpi/manual', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    const month = String((req.query as { month?: string }).month || '')
    if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, '月份不对')
    return { success: true, data: await getManual(dept.id, month) }
  })

  app.put('/api/kpi/manual', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    if (dept.kpiTemplate !== 'tech') throw new HttpError(400, '本部门的考核规则没有人工录入项')
    const body = (req.body || {}) as { month?: string; sysUserId?: number; entry?: ManualEntry | null }
    const month = String(body.month || '')
    const uid = Number(body.sysUserId)
    if (!/^\d{4}-\d{2}$/.test(month) || !uid) throw new HttpError(400, '参数不对')
    const { rules } = await getRules(dept)
    const R = rules as TechRules
    if (!body.entry) {
      await execute('DELETE FROM kpi_manual WHERE department_id = ? AND month = ? AND sys_user_id = ?', [dept.id, month, uid])
    } else {
      const e = body.entry
      const n = (v: unknown): number | undefined => (v === undefined || v === null || v === '' ? undefined : Math.max(0, Math.trunc(Number(v)) || 0))
      const score = (v: unknown, max: number): number | undefined => (v == null || v === '' ? undefined : Math.min(max, Math.max(0, Number(v) || 0)))
      const SV = R.supervisor
      const clean: ManualEntry = {
        attendanceScore: score(e.attendanceScore, SV.attendanceMax),
        collabScore: score(e.collabScore, SV.collabMax),
        supervisorNote: e.supervisorNote ? String(e.supervisorNote).slice(0, 500) : undefined,
        starNominated: !!e.starNominated || undefined,
        p1Complaints: n(e.p1Complaints), p1UnresolvedBad: n(e.p1UnresolvedBad), p1Violation: !!e.p1Violation || undefined,
        p2Complaints: n(e.p2Complaints), p2MildComplaints: n(e.p2MildComplaints), p2Praise: n(e.p2Praise),
        p2Ignored1h: n(e.p2Ignored1h), p2Ignored2h: n(e.p2Ignored2h), p2HandoverMiss: n(e.p2HandoverMiss), p2WrongInfo: n(e.p2WrongInfo),
        p2MissedTicket: n(e.p2MissedTicket), p2Violation: !!e.p2Violation || undefined,
        p3OverdueNoUpdate: n(e.p3OverdueNoUpdate), p3DelayLoss: n(e.p3DelayLoss), p3Evasive: n(e.p3Evasive)
      }
      // 打 8 分及以上或 4 分及以下要写明具体事例（标准：事例写到日期和事件，月底在部门内公示）
      const c = clean.collabScore
      if (c != null && (c >= 8 || c <= 4) && !clean.supervisorNote) throw new HttpError(400, `协作与工作表现打 ${c} 分，要在评语里写明具体事例（日期和事件）`)
      await execute(
        `INSERT INTO kpi_manual (department_id, month, sys_user_id, data, updated_by, updated_at) VALUES (?, ?, ?, CAST(? AS JSON), ?, ?)
         ON DUPLICATE KEY UPDATE data = VALUES(data), updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`,
        [dept.id, month, uid, JSON.stringify(clean), req.user!.username, now()]
      )
    }
    await audit(req, 'kpi_manual', `${month}:${uid}`, body.entry ?? null, dept.id)
    return { success: true, data: await getManual(dept.id, month) }
  })
}
