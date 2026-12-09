/**
 * 技术支持部绩效计算（《技术支持部绩效考核标准》2026-11-26 版）。
 * 总 KPI = 第一项·客服接待 × 35% + 第二项·对公群技术售后 × 35% + 第三项·工单处理 × 10% + 主管评分（出勤 10 + 协作 10）。
 * 某一小项没数据就不计分，大项得分 = 实际得分 ÷ 能考核小项的满分合计 × 100；加分扣分在折算后统一加减。
 *
 * - 第一项、第二项整项没数据（当班有值守但本期没接待 / 没群问题，如通宵班）按 80 分计，权重不挪；
 *   样本过少（接待少于 10 次 / 群问题少于 3 个）该项最高按 85 分计，扣分在之后扣。
 * - 第三项按已关工单数分三档：0 张不计分，它的权重平均分给第一项和第二项；1 ~ 3 张最高按 80 分计（扣分在之后扣）；4 张及以上按实际。
 * - 第二项按 AI 整理的群问题算（处理人、状态按 AI 判的，主管复核改过的按改的；难度按 AI 判的）；第三项按运维平台的已关工单算（kpi/tickets.ts）。
 * - 绩效工资系数按总 KPI 分档（85 分以上 100%），违规当月最高 90%；卓越之星要过门槛、主管提名。
 */
import type { ManualEntry, RateCurve, ResponseTier, TechRules, VolumeCurve } from './rules'
import type { KpiInputs } from './inputs'
import type { SsReportRow } from '../services/salesmartly'
import type { TicketStats } from './tickets'
import type { IssueItem, IssueOverrides } from '../issues/score-overrides'

const r1 = (n: number): number => Math.round(n * 10) / 10

/** 小项：score = null 表示没数据、不计分（折算时连满分一起去掉） */
export interface KpiItem { score: number | null; full: number }

export interface TechPart1 {
  /** 这一项的得分（已经按样本过少封顶、扣过分） */
  score: number
  base: number
  bonus: number
  deduction: number
  /** 样本过少，按 smallSample.cap 封顶了 */
  capped: boolean
  transitionApplied: boolean
  items: { sessions: KpiItem; firstResp: KpiItem; avgResp: KpiItem; satisfaction: KpiItem; aiQuality: KpiItem; replyRate: KpiItem }
  sessionCnt: number
  teamAvgCnt: number
  avgResponseSec: number
  avgReplySec: number
  respNoData: boolean
  avgStar: number
  usedStar: number | null
  teamStar: number | null
  scoredCnt: number
  invitedCnt: number
  badReviewDeducted: number
  replyRate: number
  replyNum: number
  replyDen: number
  replyGraced: number
  replyLocal: boolean
  aiAvgScore: number | null
  aiScoredCount: number
}

export interface TechPart2 {
  score: number
  base: number
  bonus: number
  praise: number
  deduction: number
  capped: boolean
  items: { solved: KpiItem; firstResp: KpiItem; avgResp: KpiItem; timeliness: KpiItem; closure: KpiItem; satisfaction: KpiItem }
  /** 'ai' = 按群问题算（2026-11-26 以前生成的报表可能没有这个字段，是按时间切段算的） */
  source: 'ai'
  threadCnt: number
  roomCnt: number
  teamAvgCnt: number
  avgFirstSec: number | null
  avgReplySec: number | null
  /** 难度加权后的问题数（解决问题数按这个和团队平均比） */
  weightedCnt: number
  resolvedCnt: number
  unresolvedCnt: number
  /** 没解决但交接了（完整 / 不完整） */
  handedCnt: number
  /** 转成运维平台工单、告诉了客户的（闭环按 0.8，后续算第三项） */
  ticketedCnt: number
  unknownCnt: number
  /** 交接给别人、别人接着处理的问题数 */
  handedOutCnt: number
  /** 群里 AI 标出的投诉 / 抱怨 / 表扬（AI 判断能归到本人的，已经加进满意度） */
  feedback: { complaint: number; mild: number; praise: number }
  /** 程序自动算的扣分次数（已经加进扣分）：晾着客户超过 1 小时 / 2 小时、交接遗漏 */
  autoIgnored1h: number
  autoIgnored2h: number
  autoHandoverMiss: number
  closureRate: number | null
  avgResolveSec: number | null
}

export interface TechPart3 {
  score: number
  base: number
  deduction: number
  /** 工单 1 ~ 3 张，最高按 lowCap 分计 */
  capped: boolean
  items: { volume: KpiItem; sla: KpiItem; firstPass: KpiItem }
  /** 算到这个人头上的已关工单张数（转出的也算一张） */
  ticketCnt: number
  /** 优先级 × 客群 × 份数加权后的处理量 */
  weightedCnt: number
  teamAvgCnt: number
  finalCnt: number
  transferredOutCnt: number
  slaMet: number
  slaTotal: number
  passCnt: number
  submitCnt: number
  byPriority: Record<string, number>
  customerCnt: number
  /** 超过 SLA 且期间没有进度更新的工单号（已经自动扣分） */
  overdueNoUpdate: string[]
  opsName: string
}

export interface TechKpiResult {
  sysUserId: number
  name: string
  shiftLabel: string
  isNight: boolean
  p1: TechPart1 | null
  p2: TechPart2 | null
  p3: TechPart3 | null
  /** 算进总分的各项得分：没数据的第一 / 二项按 noData 分；第三项没工单是 null */
  p1Used: number
  p2Used: number
  p3Used: number | null
  /** 这个人实际用的权重（第三项没工单时它的权重平均分给第一、二项） */
  weights: { p1: number; p2: number; p3: number }
  attendanceScore: number
  collabScore: number
  supervisorScore: number
  supervisorNote: string
  /** 出勤 / 协作都没录入，按默认 */
  supervisorDefaulted: boolean
  finalScore: number
  /** 绩效工资系数（%）；violationCapped = 违规，按最高 violationMax% 封顶了 */
  coeff: number
  violationCapped: boolean
  /** 过了卓越之星门槛（不含主管提名）；star = 过门槛 + 主管提名了 */
  starEligible: boolean
  star: boolean
  /** 没过门槛的原因 */
  starMissing: string[]
  starNominated: boolean
  /** 当月有效投诉次数（第一项 + 第二项，含群里 AI 标出的）、有没有违规话术 / 泄露信息：卓越之星和系数要用 */
  complaints: number
  violation: boolean
  /** 系统算的分（主管改分前）；adjust = 主管改过的格子（改后分、改前分、理由、谁、什么时候） */
  system?: { p1: number; p2: number; p3: number | null; supervisor: number; total: number }
  adjust?: Partial<Record<OverrideField, { score: number; system: number; reason: string; by: string; at: number }>>
  loginSec: number
  onlineSec: number
  busySec: number
}

/**
 * 对公群里的一个群问题（或规则群会话）：首响 / 均响（秒）。群问题另有：状态（resolved / unresolved / handed / handed_part / unknown）、
 * 处理时长（首次响应 → 解决）、期间最长多久没同步进度、难度（1 简单 / 2 一般 / 3 疑难）
 */
export interface GroupThread {
  /** firstFrom：首次响应从什么时候开始算（被 @ 或客户提问的时间，秒）；用来判断节假日、扣吃饭时间 */
  firstFrom?: number
  firstSec: number | null; avgSec: number | null; status?: string; resolveSec?: number | null; syncGapSec?: number | null; difficulty?: number
  /** 依赖上游 / 研发：超时但按时同步了进度，处理时效按 upstreamPercent 算（考核标准：每次都按时同步得 100%） */
  upstream?: boolean
  /** 记几个：交接完整的，交接人和最终解决人各 0.5；交接不完整 / 没交接的，交接人 0、解决人 1（考核标准「跨班解决」） */
  share?: number
  /** handover = 交接出去的那一份（只算解决问题数和闭环率，不算响应、时效） */
  kind?: 'handover'
  /** 晾着客户（程序按消息时间算）：超过 1 小时 / 2 小时没有任何回应的次数 */
  ignored1h?: number
  ignored2h?: number
  /** 交接遗漏（AI 判出没交接，扣在交接人） */
  handoverMiss?: number
  /** 主管在群问题评分明细里改的分：各项得该项分值的百分之几（只挂在处理人那一份上） */
  ov?: Partial<Record<IssueItem, number>>
}
/** AI 从群里标出、判断能归到本人的客户反馈，加在人工录入的投诉 / 抱怨 / 表扬上 */
export type GroupFeedback = Record<string, { complaint: number; mild: number; praise: number }>
/** 对公群每人的群问题（或规则群会话） */
export type GroupStats = Record<string, { name: string; roomCnt: number; threads: GroupThread[] }>

function volumePct(cnt: number, avg: number, c: VolumeCurve): { pct: number; bonus: number } {
  if (avg <= 0) return { pct: 100, bonus: 0 }
  let pct: number
  if (cnt >= avg * c.fullRatio) pct = 100
  else if (cnt >= avg) pct = c.avgPercent + ((cnt - avg) / (avg * (c.fullRatio - 1))) * (100 - c.avgPercent)
  else pct = c.floorAtAvg ? c.avgPercent : (cnt / avg) * c.avgPercent
  const hit = [...c.bonusTiers].sort((a, b) => b.ratio - a.ratio).find((t) => cnt >= avg * t.ratio)
  return { pct: Math.min(100, pct), bonus: hit?.extra ?? 0 }
}

export function tierPct(sec: number, tiers: ResponseTier[]): number {
  for (const t of [...tiers].sort((a, b) => a.maxSec - b.maxSec)) if (sec <= t.maxSec) return t.percent
  return 0
}

function curvePct(v: number, c: RateCurve): number {
  if (v >= c.full) return 100
  if (v >= c.mid) return c.full > c.mid ? c.midPercent + ((v - c.mid) / (c.full - c.mid)) * (100 - c.midPercent) : 100
  if (v > c.zero) return ((v - c.zero) / (c.mid - c.zero)) * c.midPercent
  return 0
}

const pad2 = (n: number): string => String(n).padStart(2, '0')
const hmMin = (hm: string): number => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5))

/** 这一刻（秒）是不是节假日：调休补班优先，其次另外填的法定假，再看周六周日 */
export function isHoliday(P: TechRules['part2'], sec: number): boolean {
  const H = P.holiday
  if (!H || !sec) return false
  const d = new Date(sec * 1000)
  const day = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  if (H.extraWorkdays.includes(day)) return false
  if (H.extraHolidays.includes(day)) return true
  return d.getDay() === 0 || d.getDay() === 6
}

/** [a, b] 这段等待里吃饭时间有多少秒（只算节假日的饭点；mealOnWorkdays 打开时工作日也算） */
export function mealOverlap(P: TechRules['part2'], a: number, b: number): number {
  const H = P.holiday
  if (!H || !H.mealBreaks.length || b <= a) return 0
  const d = new Date(a * 1000)
  d.setHours(0, 0, 0, 0)
  let total = 0
  for (let day = Math.floor(d.getTime() / 1000), n = 0; day < b && n < 62; day += 86400, n++) {
    if (!H.mealOnWorkdays && !isHoliday(P, day + 43200)) continue
    for (const m of H.mealBreaks) {
      const s = day + hmMin(m.start) * 60
      const e = day + hmMin(m.end) * 60
      total += Math.max(0, Math.min(b, e) - Math.max(a, s))
    }
  }
  return total
}

/** 一个群问题的首次响应按规则怎么算：节假日用节假日阶梯，扣掉吃饭时间 */
export function firstRespEval(P: TechRules['part2'], firstSec: number | null | undefined, firstFrom?: number): { sec: number; raw: number; holiday: boolean; mealSec: number; tiers: ResponseTier[] } | null {
  if (firstSec == null) return null
  if (!firstFrom || !P.holiday) return { sec: firstSec, raw: firstSec, holiday: false, mealSec: 0, tiers: P.firstRespTiers }
  const holiday = isHoliday(P, firstFrom)
  const mealSec = mealOverlap(P, firstFrom, firstFrom + firstSec)
  return { sec: Math.max(0, firstSec - mealSec), raw: firstSec, holiday, mealSec, tiers: holiday ? P.holiday.firstRespTiers : P.firstRespTiers }
}

/** 处理时效得分比例：只算已解决的问题 */
export function timelinessPct(P: TechRules['part2'], t: GroupThread): number | null {
  if (t.status !== 'resolved' || t.resolveSec == null) return null
  const T = P.timeliness
  if (t.resolveSec <= T.fullSec) return 100
  if (t.syncGapSec == null || t.syncGapSec > T.syncSec) return 0
  return t.upstream ? T.upstreamPercent ?? 100 : T.syncedPercent
}

/** 一个问题的闭环计分（0 ~ 1）；判断不了的确认前不算（null） */
export function closureValue(P: TechRules['part2'], status: string | undefined): number | null {
  switch (status) {
    case 'resolved': return 1
    case 'handed': return P.closureRule.handedFull
    case 'handed_part': return P.closureRule.handedPart
    case 'ticketed': return P.closureRule.ticketed ?? 0.8
    case 'unresolved': return 0
    default: return null
  }
}

/** 闭环率（%）→ 得分比例：按点线性折算 */
export function closurePct(rate: number, points: Array<{ rate: number; percent: number }>): number {
  const ps = [...points].sort((a, b) => b.rate - a.rate)
  if (!ps.length) return 0
  if (rate >= ps[0].rate) return ps[0].percent
  for (let i = 1; i < ps.length; i++) {
    const hi = ps[i - 1]
    const lo = ps[i]
    if (rate >= lo.rate) return hi.rate > lo.rate ? lo.percent + ((rate - lo.rate) / (hi.rate - lo.rate)) * (hi.percent - lo.percent) : hi.percent
  }
  return ps[ps.length - 1].percent
}

/** 难度权重：简单 1，一般 / 疑难按规则 */
export const difficultyWeight = (P: TechRules['part2'], d: number | undefined): number => (d === 3 ? P.difficulty.hard : d === 2 ? P.difficulty.normal : 1)

/**
 * 一个群问题四项各得该项分值的百分之几（null = 不算）：首次响应、平均响应、处理时效、是否解决；主管改过的按改的。
 * 人的第二项、单题分、评分明细都从这里取，口径一致。
 */
export function threadPcts(P: TechRules['part2'], t: GroupThread): Record<IssueItem, number | null> {
  const f = firstRespEval(P, t.firstSec, t.firstFrom)
  const cv = closureValue(P, t.status)
  const sys: Record<IssueItem, number | null> = {
    firstResp: f ? tierPct(f.sec, f.tiers) : null,
    avgResp: t.avgSec == null ? null : tierPct(t.avgSec, P.avgRespTiers),
    timeliness: timelinessPct(P, t),
    closure: cv === null ? null : cv * 100
  }
  if (!t.ov) return sys
  for (const k of Object.keys(sys) as IssueItem[]) if (t.ov[k] != null) sys[k] = t.ov[k]!
  return sys
}

/** 一个问题的闭环计分（0 ~ 1）：主管改过「是否解决」的按改的 */
export const threadClosure = (P: TechRules['part2'], t: GroupThread): number | null => {
  const c = threadPcts(P, t).closure
  return c === null ? null : c / 100
}

/**
 * 单个群问题的得分（会话记录里显示）：第二项里能按单个问题算的几项——首次响应、平均响应、处理时效、是否解决——
 * 按各自分值加权平均，0 ~ 100。判断不了的问题不算「是否解决」；没解决的不算处理时效。
 * 人的第二项还要看解决问题数、闭环率（按全部问题算）、满意度和扣分，不等于单题分的平均。
 */
export function issueScore(P: TechRules['part2'], t: GroupThread): { score: number | null; parts: Record<string, number | null> } {
  const w = P.weights
  const parts: Record<string, number | null> = threadPcts(P, t)
  let num = 0
  let den = 0
  for (const [k, v] of Object.entries(parts)) {
    const wk = w[k as keyof typeof w] || 0
    if (v === null || wk <= 0) continue
    num += v * wk
    den += wk
  }
  return { score: den > 0 ? r1(num / den) : null, parts }
}

function scale(items: KpiItem[]): number {
  const counted = items.filter((i) => i.score !== null && i.full > 0)
  const full = counted.reduce((s, i) => s + i.full, 0)
  if (full <= 0) return 0
  return (counted.reduce((s, i) => s + (i.score as number), 0) / full) * 100
}

/** 团队平均：只算白班、晚班；没有白 / 晚班成员时退回排除通宵班的全员 */
function teamAverage(entries: Array<[string, number]>): number {
  const de = entries.filter(([k]) => k === 'day' || k === 'evening')
  const base = de.length ? de : entries.filter(([k]) => k !== 'night')
  return base.length ? base.reduce((s, [, n]) => s + n, 0) / base.length : 0
}

const roundItem = (i: KpiItem): KpiItem => ({ full: r1(i.full), score: i.score === null ? null : r1(i.score) })

function calcPart1(
  r: SsReportRow, R: TechRules, m: ManualEntry, isNight: boolean, cap: number | null,
  x: {
    teamAvg: number
    star: { sum: number; cnt: number; deduct: number }
    teamStar: number | null
    reply?: { den: number; num: number; graced: number }
    ai: { avg: number; count: number } | null
  }
): TechPart1 {
  const P = R.part1
  const w = { ...P.weights }
  const webCnt = r.start_session_pv || 0

  const aiAvg = x.ai ? r1(x.ai.avg) : null
  const transitionApplied = aiAvg === null && R.transition && w.aiQuality > 0
  if (transitionApplied) {
    // 过渡期：AI 的分值平均加给接待量 / 满意度 / 响应速度（响应按首响、均响比例拆）
    const share = w.aiQuality / 3
    const respSum = w.firstResp + w.avgResp
    w.sessions += share
    w.satisfaction += share
    if (respSum > 0) {
      w.firstResp += share * (w.firstResp / respSum)
      w.avgResp += share * (w.avgResp / respSum)
    }
    w.aiQuality = 0
  }
  const aiQuality: KpiItem = {
    full: w.aiQuality,
    score: aiAvg === null || w.aiQuality <= 0 ? null
      : (Math.min(100, Math.max(0, ((aiAvg - P.aiQuality.zero) / (P.aiQuality.full - P.aiQuality.zero)) * 100)) / 100) * w.aiQuality
  }

  const vol = volumePct(webCnt, x.teamAvg, isNight ? P.sessions.night : P.sessions.dayEvening)
  const sessions: KpiItem = { full: w.sessions, score: (vol.pct / 100) * w.sessions }

  const respNoData = (r.fst_reply_session_cnt || 0) === 0
  const firstSec = Math.round(r.avg_fst_replay_time || 0)
  const replySec = Math.round(r.avg_replay_time || 0)
  const firstResp: KpiItem = { full: w.firstResp, score: respNoData ? 0 : (tierPct(firstSec, P.firstRespTiers) / 100) * w.firstResp }
  const avgResp: KpiItem = { full: w.avgResp, score: respNoData ? 0 : (tierPct(replySec, P.avgRespTiers) / 100) * w.avgResp }

  const ownAvg = x.star.cnt > 0 ? x.star.sum / x.star.cnt : -1
  let usedStar: number | null = null
  if (x.teamStar !== null) {
    usedStar = R.transition
      ? (x.star.cnt < P.satisfaction.minReviews ? x.teamStar : ownAvg)
      : (x.star.sum + P.satisfaction.priorCount * x.teamStar) / (x.star.cnt + P.satisfaction.priorCount)
  }
  const satisfaction: KpiItem = {
    full: w.satisfaction,
    score: usedStar === null ? null : (curvePct(usedStar, P.satisfaction.curve) / 100) * w.satisfaction
  }

  const replyLocal = !!x.reply && x.reply.den > 0
  const replyNum = replyLocal ? x.reply!.num : (r.fst_reply_session_cnt || 0)
  const replyDen = replyLocal ? x.reply!.den : webCnt
  const replyRate = replyDen > 0 ? replyNum / replyDen : 0
  const replyItem: KpiItem = { full: w.replyRate, score: replyDen > 0 ? (curvePct(replyRate * 100, P.replyRate.curve) / 100) * w.replyRate : null }

  const items = { sessions, firstResp, avgResp, satisfaction, aiQuality, replyRate: replyItem }
  const base = scale(Object.values(items))
  const D = P.deduction
  const complaints = m.p1Complaints || 0
  const deduction = Math.min(D.cap, complaints * D.complaint + (m.p1UnresolvedBad || 0) * D.unresolvedBad + (m.p1Violation ? D.violation : 0))
  // 样本过少：最高按 cap 分计，扣分在之后扣
  const pre = base + vol.bonus
  const capped = cap !== null && pre > cap
  const score = r1(Math.max(0, (capped ? cap! : pre) - deduction))

  return {
    score, base: r1(base), bonus: vol.bonus, deduction, capped, transitionApplied,
    items: {
      sessions: roundItem(sessions), firstResp: roundItem(firstResp), avgResp: roundItem(avgResp),
      satisfaction: roundItem(satisfaction), aiQuality: roundItem(aiQuality), replyRate: roundItem(replyItem)
    },
    sessionCnt: webCnt,
    teamAvgCnt: r1(x.teamAvg),
    avgResponseSec: firstSec,
    avgReplySec: replySec,
    respNoData,
    avgStar: ownAvg < 0 ? -1 : Math.round(ownAvg * 100) / 100,
    usedStar: usedStar === null ? null : Math.round(usedStar * 100) / 100,
    teamStar: x.teamStar === null ? null : Math.round(x.teamStar * 100) / 100,
    scoredCnt: x.star.cnt,
    invitedCnt: r.is_invit_pv || 0,
    badReviewDeducted: x.star.deduct,
    replyRate, replyNum, replyDen,
    replyGraced: x.reply?.graced ?? 0,
    replyLocal,
    aiAvgScore: aiAvg,
    aiScoredCount: x.ai?.count ?? 0
  }
}

/** 难度加权、按份数（交接各 0.5）算的问题数 */
const weightedOf = (P: TechRules['part2'], threads: GroupThread[]): number => threads.reduce((s, t) => s + difficultyWeight(P, t.difficulty) * (t.share ?? 1), 0)

function calcPart2(R: TechRules, m: ManualEntry, isNight: boolean, cap: number | null, wg: GroupStats[string], teamAvg: number, fb: { complaint: number; mild: number; praise: number }): TechPart2 {
  const P = R.part2
  const w = P.weights
  // own = 自己是处理人的问题；交接出去的那一份只算解决问题数和闭环率
  const own = wg.threads.filter((t) => t.kind !== 'handover')
  const threadCnt = own.length
  const weightedCnt = weightedOf(P, wg.threads)
  const vol = volumePct(weightedCnt, teamAvg, isNight ? P.solved.night : P.solved.dayEvening)
  const solved: KpiItem = { full: w.solved, score: (vol.pct / 100) * w.solved }

  // 首次响应：每个问题按那天是工作日还是节假日套对应的阶梯（节假日扣掉吃饭时间）；四项都是主管改过的按改的
  const pcts = own.map((t) => threadPcts(P, t))
  const firsts = own.map((t) => firstRespEval(P, t.firstSec, t.firstFrom)).filter((f): f is NonNullable<typeof f> => !!f).map((f) => f.sec)
  const avgs = own.map((t) => t.avgSec).filter((s): s is number => s !== null)
  const meanOf = (xs: Array<number | null>): number | null => {
    const v = xs.filter((x): x is number => x !== null)
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null
  }
  const fp = meanOf(pcts.map((x) => x.firstResp))
  const ap = meanOf(pcts.map((x) => x.avgResp))
  const firstResp: KpiItem = { full: w.firstResp, score: fp === null ? null : (fp / 100) * w.firstResp }
  const avgResp: KpiItem = { full: w.avgResp, score: ap === null ? null : (ap / 100) * w.avgResp }
  const cnt = (s: string): number => own.filter((t) => t.status === s).length
  const resolvedCnt = cnt('resolved')
  const unresolvedCnt = cnt('unresolved')
  const handedCnt = cnt('handed') + cnt('handed_part')
  const ticketedCnt = cnt('ticketed')
  const unknownCnt = threadCnt - resolvedCnt - unresolvedCnt - handedCnt - ticketedCnt
  const tps = pcts.map((x) => x.timeliness).filter((x): x is number => x !== null)
  const timeliness: KpiItem = { full: w.timeliness, score: tps.length ? (tps.reduce((a, b) => a + b, 0) / tps.length / 100) * w.timeliness : null }
  const cvs = wg.threads.map((t) => threadClosure(P, t)).filter((x): x is number => x !== null)
  const closureRate = cvs.length ? (cvs.reduce((a, b) => a + b, 0) / cvs.length) * 100 : null
  const closure: KpiItem = { full: w.closure, score: closureRate === null ? null : (closurePct(closureRate, P.closureRule.points) / 100) * w.closure }
  const resolveSecs = own.filter((t) => t.status === 'resolved').map((t) => t.resolveSec).filter((s): s is number => s != null)

  // 满意度：人工录入的 + 群里 AI 标出、能归到本人的
  const S = P.satisfaction
  const complaints = (m.p2Complaints || 0) + fb.complaint
  const satisfaction: KpiItem = { full: w.satisfaction, score: Math.max(0, w.satisfaction - complaints * S.complaint - ((m.p2MildComplaints || 0) + fb.mild) * S.mild) }
  const praise = Math.min(S.praiseCap, ((m.p2Praise || 0) + fb.praise) * S.praise)

  const items = { solved, firstResp, avgResp, timeliness, closure, satisfaction }
  const base = scale(Object.values(items))
  // 扣分：晾着客户、交接遗漏由程序自动算，加上人工录入的（群外的情况）
  const D = P.deduction
  const sum = (k: 'ignored1h' | 'ignored2h' | 'handoverMiss'): number => wg.threads.reduce((s, t) => s + (t[k] || 0), 0)
  const autoIgnored1h = sum('ignored1h')
  const autoIgnored2h = sum('ignored2h')
  const autoHandoverMiss = sum('handoverMiss')
  const deduction = Math.min(
    D.cap,
    ((m.p2Ignored1h || 0) + autoIgnored1h) * D.ignored1h + ((m.p2Ignored2h || 0) + autoIgnored2h) * D.ignored2h +
    ((m.p2HandoverMiss || 0) + autoHandoverMiss) * D.handoverMiss + (m.p2WrongInfo || 0) * D.wrongInfo +
    (m.p2MissedTicket || 0) * (D.missedTicket ?? 3) + (m.p2Violation ? D.violation : 0)
  )
  const pre = base + vol.bonus + praise
  const capped = cap !== null && pre > cap
  const score = r1(Math.max(0, (capped ? cap! : pre) - deduction))
  const mean = (xs: number[]): number | null => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null)
  return {
    score, base: r1(base), bonus: vol.bonus, praise, deduction, capped,
    items: { solved: roundItem(solved), firstResp: roundItem(firstResp), avgResp: roundItem(avgResp), timeliness: roundItem(timeliness), closure: roundItem(closure), satisfaction: roundItem(satisfaction) },
    source: 'ai', threadCnt, roomCnt: wg.roomCnt, teamAvgCnt: r1(teamAvg), avgFirstSec: mean(firsts), avgReplySec: mean(avgs),
    weightedCnt: r1(weightedCnt), resolvedCnt, unresolvedCnt, handedCnt, ticketedCnt, unknownCnt, handedOutCnt: wg.threads.length - own.length, feedback: fb, autoIgnored1h, autoIgnored2h, autoHandoverMiss, closureRate: closureRate === null ? null : r1(closureRate), avgResolveSec: mean(resolveSecs)
  }
}

type Tickets = TicketStats[string]['tickets']

/** 第三项 · 工单处理：处理量（加权后和团队平均比）、SLA 达成率、一次验收通过率；工单 1 ~ lowMax 张最高按 lowCap 分计 */
function calcPart3(R: TechRules, m: ManualEntry, tickets: Tickets, opsName: string, teamAvg: number): TechPart3 {
  const P = R.part3
  const w = P.weights
  const weightedCnt = tickets.reduce((s, t) => s + t.weight, 0)
  const vol = volumePct(weightedCnt, teamAvg, { ...P.volume, bonusTiers: [] })
  const volume: KpiItem = { full: w.volume, score: (vol.pct / 100) * w.volume }
  const finals = tickets.filter((t) => t.final)
  const slaList = finals.filter((t) => t.slaMet !== null)
  const slaMet = slaList.filter((t) => t.slaMet).length
  const sla: KpiItem = { full: w.sla, score: slaList.length ? (slaMet / slaList.length) * w.sla : null }
  const subs = finals.filter((t) => t.firstPass !== null)
  const passCnt = subs.filter((t) => t.firstPass).length
  const firstPass: KpiItem = { full: w.firstPass, score: subs.length ? (passCnt / subs.length) * w.firstPass : null }
  const base = scale([volume, sla, firstPass])
  const overdue = finals.filter((t) => t.overdueNoUpdate).map((t) => t.no)
  const D = P.deduction
  const deduction = Math.min(D.cap, (overdue.length + (m.p3OverdueNoUpdate || 0)) * D.overdueNoUpdate + (m.p3DelayLoss || 0) * D.delayLoss + (m.p3Evasive || 0) * D.evasive)
  const ticketCnt = new Set(tickets.map((t) => t.no)).size
  const capped = ticketCnt <= P.tickets.lowMax && base > P.tickets.lowCap
  const byPriority: Record<string, number> = {}
  for (const t of tickets) byPriority[t.priority] = (byPriority[t.priority] || 0) + 1
  return {
    score: r1(Math.max(0, (capped ? P.tickets.lowCap : base) - deduction)), base: r1(base), deduction, capped,
    items: { volume: roundItem(volume), sla: roundItem(sla), firstPass: roundItem(firstPass) },
    ticketCnt, weightedCnt: r1(weightedCnt), teamAvgCnt: r1(teamAvg), finalCnt: finals.length, transferredOutCnt: tickets.length - finals.length,
    slaMet, slaTotal: slaList.length, passCnt, submitCnt: subs.length, byPriority, customerCnt: tickets.filter((t) => t.customer).length,
    overdueNoUpdate: overdue, opsName
  }
}

/** 主管可以改分的格子 */
export type OverrideField = 'p1' | 'p2' | 'p3' | 'supervisor' | 'total'
export const OVERRIDE_FIELDS: OverrideField[] = ['p1', 'p2', 'p3', 'supervisor', 'total']
export interface ScoreOverride { sysUserId: number; field: OverrideField; score: number; reason: string; by: string; at: number }

/** 卓越之星门槛和绩效工资系数（按当前的各项得分、总分算；主管改分后重算） */
function finish(R: TechRules, r: TechKpiResult): TechKpiResult {
  const { coeff, violationCapped } = coefficientOf(R, r.finalScore, r.violation)
  const S = R.star
  const starMissing: string[] = []
  if (r.finalScore < S.totalMin) starMissing.push(`总分不到 ${S.totalMin}`)
  if (r.p1Used < S.partMin) starMissing.push(`第一项不到 ${S.partMin}`)
  if (r.p2Used < S.partMin) starMissing.push(`第二项不到 ${S.partMin}`)
  if (r.p3Used !== null && r.p3Used < S.partMin) starMissing.push(`第三项不到 ${S.partMin}`)
  if (r.collabScore < S.collabMin) starMissing.push(`协作与工作表现不到 ${S.collabMin}`)
  if (r.complaints > 0) starMissing.push('当月有有效投诉')
  if (r.violation) starMissing.push('当月有违规话术 / 泄露信息')
  const starEligible = starMissing.length === 0
  return { ...r, coeff, violationCapped, starEligible, starMissing, star: starEligible && r.starNominated }
}

/**
 * 套上主管改分：改了第一 / 二 / 三项或主管评分，总 KPI 按改后的分重算；改了总 KPI 就用改的。系数、卓越之星按改后的分重算。
 * 可以反复套（始终从 system 里的系统分出发）。第三项没工单（不计分）的人不能改第三项。
 */
export function applyOverrides(R: TechRules, results: TechKpiResult[], ovs: ScoreOverride[]): TechKpiResult[] {
  return results.map((r0) => {
    const sys = r0.system ?? { p1: r0.p1Used, p2: r0.p2Used, p3: r0.p3Used, supervisor: r0.supervisorScore, total: r0.finalScore }
    const mine = ovs.filter((o) => o.sysUserId === r0.sysUserId)
    const adjust: NonNullable<TechKpiResult['adjust']> = {}
    const val = (f: OverrideField, systemVal: number): number => {
      const o = mine.find((x) => x.field === f)
      if (!o) return systemVal
      adjust[f] = { score: o.score, system: systemVal, reason: o.reason, by: o.by, at: o.at }
      return o.score
    }
    const p1Used = val('p1', sys.p1)
    const p2Used = val('p2', sys.p2)
    const p3Used = sys.p3 === null ? null : val('p3', sys.p3)
    const supervisorScore = val('supervisor', sys.supervisor)
    const w = r0.weights
    const computed = r1((p1Used * w.p1 + p2Used * w.p2 + (p3Used ?? 0) * w.p3) / 100 + supervisorScore)
    const finalScore = val('total', computed)
    const r: TechKpiResult = { ...r0, system: sys, p1Used, p2Used, p3Used, supervisorScore, finalScore }
    if (Object.keys(adjust).length) r.adjust = adjust
    else delete r.adjust
    return finish(R, r)
  }).sort((a, b) => b.finalScore - a.finalScore)
}

/** 绩效工资系数（%）：按总分从高到低匹配；违规当月最高 violationMax% */
export function coefficientOf(R: TechRules, score: number, violation: boolean): { coeff: number; violationCapped: boolean } {
  const tiers = [...R.coefficient.tiers].sort((a, b) => b.min - a.min)
  const hit = tiers.find((t) => score >= t.min) ?? tiers[tiers.length - 1]
  const c = hit?.percent ?? 100
  if (violation && c > R.coefficient.violationMax) return { coeff: R.coefficient.violationMax, violationCapped: true }
  return { coeff: c, violationCapped: false }
}

export function calcTech(
  R: TechRules, d: KpiInputs, manual: Record<string, ManualEntry>, group: GroupStats, feedback: GroupFeedback = {}, tickets: TicketStats = {}
): TechKpiResult[] {
  // 大报表里没有、但有群问题或工单的人补一行（第一项按无数据处理）
  const ids = new Set(d.report.map((r) => r.sys_user_id))
  const extraIds = [...new Set([...Object.keys(group), ...Object.keys(tickets)])].filter((k) => !ids.has(Number(k)))
  const extra: SsReportRow[] = extraIds.map((k) => ({
    sys_user_id: Number(k), nickname: group[k]?.name || tickets[k]?.name || k, email: '', start_session_pv: 0, avg_fst_replay_time: 0, avg_replay_time: 0,
    is_invit_pv: 0, is_score_pv: 0, sum_score: 0, fst_reply_session_cnt: 0
  }))
  const groupCnt = (uid: number): number => group[String(uid)]?.threads.length || 0
  const ticketList = (uid: number): Tickets => tickets[String(uid)]?.tickets || []
  const rows = [...d.report, ...extra].filter((r) => (r.start_session_pv || 0) + groupCnt(r.sys_user_id) + ticketList(r.sys_user_id).length > 0 && d.assessed.has(r.sys_user_id))

  const starOf = (r: SsReportRow): { sum: number; cnt: number; deduct: number } => {
    const ex = d.badExempt[String(r.sys_user_id)]
    const rawCnt = r.is_score_pv || 0
    const deduct = Math.min(ex?.cnt || 0, rawCnt)
    return { sum: Math.max(0, (r.sum_score || 0) - (ex?.sumStar || 0)), cnt: rawCnt - deduct, deduct }
  }

  const p1Rows = rows.filter((r) => (r.start_session_pv || 0) > 0)
  const p2Rows = rows.filter((r) => groupCnt(r.sys_user_id) > 0)
  const p3Rows = rows.filter((r) => ticketList(r.sys_user_id).length > 0)
  const teamAvg1 = teamAverage(p1Rows.map((r) => [d.shiftOf(r.sys_user_id), r.start_session_pv || 0]))
  // 团队平均：用难度加权后的问题数
  const weighted = (uid: number): number => weightedOf(R.part2, group[String(uid)]?.threads || [])
  const teamAvg2 = teamAverage(p2Rows.map((r) => [d.shiftOf(r.sys_user_id), weighted(r.sys_user_id)]))
  // 第三项团队平均：本期有已关工单的人（不分班次）
  const w3 = p3Rows.map((r) => ticketList(r.sys_user_id).reduce((s, t) => s + t.weight, 0))
  const teamAvg3 = w3.length ? w3.reduce((a, b) => a + b, 0) / w3.length : 0
  const ts = p1Rows.map(starOf).reduce((a, s) => ({ sum: a.sum + s.sum, cnt: a.cnt + s.cnt }), { sum: 0, cnt: 0 })
  const teamStar = ts.cnt > 0 ? ts.sum / ts.cnt : null
  const SS = R.smallSample

  return rows.map((r): TechKpiResult => {
    const uid = r.sys_user_id
    const key = String(uid)
    const shift = d.shiftOf(uid)
    const isNight = shift === 'night'
    const m: ManualEntry = manual[key] || {}
    const ai = d.ai[key]
    const sessions = r.start_session_pv || 0
    const p1 = sessions > 0
      ? calcPart1(r, R, m, isNight, sessions < SS.p1MinSessions ? SS.cap : null, { teamAvg: teamAvg1, star: starOf(r), teamStar, reply: d.reply[key], ai: ai ? { avg: ai.avg, count: ai.count } : null })
      : null
    const wg = group[key]
    const fb = feedback[key] || { complaint: 0, mild: 0, praise: 0 }
    const p2 = wg && wg.threads.length ? calcPart2(R, m, isNight, wg.threads.length < SS.p2MinIssues ? SS.cap : null, wg, teamAvg2, fb) : null
    const tl = ticketList(uid)
    const p3 = tl.length ? calcPart3(R, m, tl, tickets[key]?.opsName || '', teamAvg3) : null

    const T = R.total
    // 第一、二项整项没数据按 noData 分；第三项没工单，权重平均分给第一、二项
    const p1Used = p1 ? p1.score : R.noData.score
    const p2Used = p2 ? p2.score : R.noData.score
    const weights = p3 ? { p1: T.part1Weight, p2: T.part2Weight, p3: T.part3Weight } : { p1: T.part1Weight + T.part3Weight / 2, p2: T.part2Weight + T.part3Weight / 2, p3: 0 }
    const partScore = (p1Used * weights.p1 + p2Used * weights.p2 + (p3 ? p3.score * weights.p3 : 0)) / 100

    const SV = R.supervisor
    const clamp = (v: number | undefined, max: number, def: number): number => (v == null ? def : Math.min(max, Math.max(0, Number(v))))
    const attendanceScore = clamp(m.attendanceScore, SV.attendanceMax, SV.attendanceDefault)
    const collabScore = clamp(m.collabScore, SV.collabMax, SV.collabDefault)
    const supervisorScore = r1(attendanceScore + collabScore)
    const finalScore = r1(partScore + supervisorScore)

    const violation = !!m.p1Violation || !!m.p2Violation
    const complaints = (m.p1Complaints || 0) + (m.p2Complaints || 0) + fb.complaint
    const online = d.online[key]
    return {
      sysUserId: uid,
      name: d.nameOf(uid, r.nickname),
      shiftLabel: d.shiftLabel(shift),
      isNight,
      p1, p2, p3,
      p1Used, p2Used, p3Used: p3 ? p3.score : null,
      weights,
      attendanceScore, collabScore, supervisorScore,
      supervisorNote: m.supervisorNote || '',
      supervisorDefaulted: m.attendanceScore == null && m.collabScore == null,
      finalScore,
      // 系数、卓越之星下面 finish 里算
      coeff: 0, violationCapped: false, starEligible: false, star: false, starMissing: [],
      starNominated: !!m.starNominated, complaints, violation,
      loginSec: online?.login_duration || 0,
      onlineSec: online?.online_duration || 0,
      busySec: online?.busy_duration || 0
    }
  }).map((r) => finish(R, r)).sort((a, b) => b.finalScore - a.finalScore)
}

// ─── 单个群问题的评分明细（群问题详情里显示，像网页会话的 AI 质检那样一项项列出来） ───

const dur = (sec: number): string => {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return `${s} 秒`
  if (s < 3600) return `${Math.floor(s / 60)} 分${s % 60 ? ` ${s % 60} 秒` : ''}`
  return `${Math.floor(s / 3600)} 小时${Math.round((s % 3600) / 60) ? ` ${Math.round((s % 3600) / 60)} 分` : ''}`
}
/** 「≤ 1 分钟得 100%」这样的档位说明 */
function tierText(sec: number, tiers: ResponseTier[]): string {
  const sorted = [...tiers].sort((a, b) => a.maxSec - b.maxSec)
  const hit = sorted.find((t) => sec <= t.maxSec)
  return hit ? `≤ ${dur(hit.maxSec)} 得 ${hit.percent}%` : `超过 ${dur(sorted[sorted.length - 1]?.maxSec || 0)} 得 0`
}

export interface BreakdownItem {
  key: string; name: string; full: number; score: number | null; value: string; rule: string
  /** 主管改过的：system = 系统算的分（null = 系统不算），理由、谁、什么时候 */
  adjusted?: { system: number | null; reason: string; by: string; at: number }
}
export interface BreakdownDeduction { name: string; points: number; detail: string }

export interface BreakdownInput {
  firstSec: number | null; firstFrom: string; avgSec: number | null; rounds: number
  /** 首次响应从什么时候开始算（秒），判断节假日、扣吃饭时间用 */
  firstFromAt?: number
  status: string; resolveSec: number | null; syncGapSec: number | null; upstream: boolean
  ignoredWaits: Array<{ at: number; sec: number }>; ignoredOff: boolean
  handedFromName: string; handover: string
  feedback: Array<{ kind: string; quote: string; counted: boolean }>
  /** 我方没人回复、按被 @ 的人算的 */
  atAssigned: boolean
  /** 主管在评分明细里改的分 */
  ov?: IssueOverrides
}

/**
 * 一个群问题按第二项规则逐项打分：首次响应、平均响应、处理时效、是否解决四项能按单个问题算（单题分 = 这四项按分值加权）；
 * 晾着客户、交接遗漏、投诉 / 抱怨 / 表扬是扣在人身上的，列出来说明（计入处理人的第二项）。
 * 解决问题数、闭环率要按一个人一段时间的全部问题算，不在这里。
 */
export function issueBreakdown(P: TechRules['part2'], x: BreakdownInput): { items: BreakdownItem[]; deductions: BreakdownDeduction[]; score: number | null } {
  const w = P.weights
  const items: BreakdownItem[] = []
  const pct = (v: number | null, full: number): number | null => (v === null ? null : r1((v / 100) * full))

  if (x.firstSec === null) {
    items.push({ key: 'firstResp', name: '首次响应', full: w.firstResp, score: null, value: x.atAssigned ? '被 @ 了一直没回复' : '处理人没回应过客户', rule: '没有数据，不算' })
  } else {
    const f = firstRespEval(P, x.firstSec, x.firstFromAt)!
    const p = tierPct(f.sec, f.tiers)
    const meal = f.mealSec ? `，等了 ${dur(f.raw)}，扣掉吃饭时间 ${dur(f.mealSec)}` : ''
    items.push({
      key: 'firstResp', name: '首次响应', full: w.firstResp, score: pct(p, w.firstResp),
      value: `${dur(f.sec)}（从${x.firstFrom === 'called' ? '被 @ 派单' : '客户提问'}算起${f.holiday ? '，节假日' : ''}${meal}）`,
      rule: `${f.holiday ? '节假日阶梯：' : ''}${tierText(f.sec, f.tiers)}`
    })
  }
  if (x.avgSec === null) {
    items.push({ key: 'avgResp', name: '平均响应', full: w.avgResp, score: null, value: '没有数据', rule: '不算' })
  } else {
    const p = tierPct(x.avgSec, P.avgRespTiers)
    items.push({ key: 'avgResp', name: '平均响应', full: w.avgResp, score: pct(p, w.avgResp), value: `${dur(x.avgSec)}（${x.rounds} 轮提问的平均）`, rule: tierText(x.avgSec, P.avgRespTiers) })
  }
  const T = P.timeliness
  if (x.status !== 'resolved' || x.resolveSec === null) {
    items.push({ key: 'timeliness', name: '处理时效', full: w.timeliness, score: null, value: x.status === 'resolved' ? '没有回应时间' : '没解决', rule: '只算已解决的问题' })
  } else {
    const p = timelinessPct(P, { firstSec: x.firstSec, avgSec: x.avgSec, status: x.status, resolveSec: x.resolveSec, syncGapSec: x.syncGapSec, upstream: x.upstream })
    const rule = x.resolveSec <= T.fullSec ? `${dur(T.fullSec)}内处理完得 100%`
      : x.syncGapSec != null && x.syncGapSec <= T.syncSec
        ? (x.upstream ? `超时，但依赖上游且每 ${dur(T.syncSec)}内都同步了进度，得 ${T.upstreamPercent ?? 100}%` : `超时，但每 ${dur(T.syncSec)}内都同步了进度，得 ${T.syncedPercent}%`)
        : `超时，中间最长 ${dur(x.syncGapSec || 0)} 没同步进度（只回「稍等」「还在看」不算），得 0`
    items.push({ key: 'timeliness', name: '处理时效', full: w.timeliness, score: pct(p, w.timeliness), value: `${dur(x.resolveSec)}（首次响应到给出解决办法）`, rule })
  }
  const cv = closureValue(P, x.status)
  const ST: Record<string, string> = { resolved: '已解决', unresolved: '未解决、没交接', handed: '没解决、交接完整', handed_part: '没解决、交接不完整', ticketed: '转成运维平台工单（建单视为有效交接）', unknown: '判断不了' }
  items.push({
    key: 'closure', name: '是否解决', full: w.closure, score: cv === null ? null : r1(cv * w.closure), value: ST[x.status] || x.status,
    rule: cv === null ? '判断不了的不算' : `计 ${cv}（解决 1、交接完整 ${P.closureRule.handedFull}、转工单 ${P.closureRule.ticketed ?? 0.8}、交接不完整 ${P.closureRule.handedPart}、没解决 0）；人的闭环率按全部问题平均后再折算`
  })

  const D = P.deduction
  const S = P.satisfaction
  const deductions: BreakdownDeduction[] = []
  if (!x.ignoredOff) {
    const hm = (t: number): string => { const d = new Date(t * 1000); return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
    for (const g of x.ignoredWaits) {
      deductions.push({ name: g.sec > 7200 ? '晾着客户超过 2 小时' : '晾着客户超过 1 小时', points: -(g.sec > 7200 ? D.ignored2h : D.ignored1h), detail: `客户 ${hm(g.at)} 说话后 ${dur(g.sec)} 没有任何员工回应` })
    }
  }
  if (x.handedFromName && x.handover === 'none') deductions.push({ name: '交接遗漏（扣在交接人）', points: -D.handoverMiss, detail: `${x.handedFromName} 没交接，接手的人从头问起` })
  for (const f of x.feedback.filter((y) => y.counted)) {
    if (f.kind === 'complaint') deductions.push({ name: '有效投诉（满意度）', points: -S.complaint, detail: `「${f.quote.slice(0, 60)}」` })
    else if (f.kind === 'mild') deductions.push({ name: '轻度抱怨（满意度）', points: -S.mild, detail: `「${f.quote.slice(0, 60)}」` })
    else if (f.kind === 'praise') deductions.push({ name: '点名表扬', points: S.praise, detail: `「${f.quote.slice(0, 60)}」` })
  }
  // 主管改过的项：显示改后的分，系统分留着
  for (const it of items) {
    const o = x.ov?.[it.key as IssueItem]
    if (!o) continue
    it.adjusted = { system: it.score, reason: o.reason, by: o.by, at: o.at }
    it.score = r1((o.pct / 100) * it.full)
  }
  const ovPct: Partial<Record<IssueItem, number>> = {}
  for (const [k, o] of Object.entries(x.ov || {})) if (o) ovPct[k as IssueItem] = o.pct
  // 单题分用不取整的分算（和会话记录列表里的一致）
  const s = issueScore(P, { firstSec: x.firstSec, firstFrom: x.firstFromAt, avgSec: x.avgSec, status: x.status, resolveSec: x.resolveSec, syncGapSec: x.syncGapSec, upstream: x.upstream, ov: ovPct })
  return { items, deductions, score: s.score }
}
