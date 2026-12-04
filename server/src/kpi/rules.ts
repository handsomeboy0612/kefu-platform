/**
 * 两套考核规则（从桌面版原样搬过来）：
 * - cs：客服部（桌面版 main 分支）—— 接待量 / 回复率 / 满意度 / 响应速度 / AI 质量五项，通宵班专用公式
 * - tech：技术支持部（2026-11-26 标准）——
 *   总 KPI = 第一项·客服接待 × 35% + 第二项·对公群技术售后 × 35% + 第三项·工单处理 × 10% + 主管评分（0~20）
 * 规则存在 settings 表 dept:<code>:kpiRules，读的时候按默认值逐节补齐（和桌面版一样）。
 */
import { execute, now, query } from '../db'
import type { Department } from '../auth'

// ─── 通用 ──────────────────────────────────────────────

export interface GradeRule { label: string; min: number; coeff: number }
export interface ResponseTier { maxSec: number; percent: number }

// ─── 客服部 ────────────────────────────────────────────

export interface ReplyRateTiers { fullRate: number; midRate: number; midPercent: number }
export interface NightResponseTier { maxSec: number; score: number }

export interface CsRules {
  /** 五项分数占比，合计 = 100；某项设为 0 即不考核 */
  weights: { sessions: number; replyRate: number; satisfaction: number; response: number; aiQuality: number }
  /** 接待量溢出奖励：日均 ≥ 团队日均 × bonusRatio 时额外 +bonusExtra */
  sessions: { bonusRatio: number; bonusExtra: number }
  replyRate: ReplyRateTiers
  /** 回复率秒退宽限（秒）：没回复且存活时间小于这个的会话不进分母 */
  replyGraceSec: number
  /** 满意度：均分 ≥ fullStar 满分；参评 < minReviews 条按宽限给满分；passStar 只用于展示 */
  satisfaction: { fullStar: number; minReviews: number; passStar?: number }
  /** 响应速度 = 首次响应（tiers / firstScore）+ 平均响应（avgTiers / avgScore） */
  response: { tiers: ResponseTier[]; firstScore: number; avgScore: number; avgTiers: ResponseTier[] }
  /** AI 质检中位数 ≥ fullThreshold 得满分，否则按比例 */
  aiQuality: { fullThreshold: number }
  /** 通宵班：回复率低于次档 0 分；响应阶梯直接给分（接待量并入响应，不单独计分） */
  night: { replyRate: ReplyRateTiers; responseTiers: NightResponseTier[]; avgResponseTiers: NightResponseTier[] }
  grades: GradeRule[]
}

export const CS_DEFAULT_RULES: CsRules = {
  weights: { sessions: 20, replyRate: 5, satisfaction: 35, response: 15, aiQuality: 25 },
  sessions: { bonusRatio: 1.2, bonusExtra: 5 },
  replyRate: { fullRate: 99, midRate: 98, midPercent: 80 },
  replyGraceSec: 180,
  satisfaction: { fullStar: 4.9, minReviews: 5, passStar: 4.5 },
  response: {
    tiers: [{ maxSec: 60, percent: 100 }, { maxSec: 120, percent: 80 }, { maxSec: 180, percent: 66.7 }],
    firstScore: 15,
    avgScore: 0,
    avgTiers: [{ maxSec: 60, percent: 100 }, { maxSec: 120, percent: 80 }, { maxSec: 180, percent: 66.7 }]
  },
  aiQuality: { fullThreshold: 95 },
  night: {
    replyRate: { fullRate: 100, midRate: 98, midPercent: 60 },
    responseTiers: [{ maxSec: 60, score: 35 }, { maxSec: 120, score: 25 }, { maxSec: 180, score: 14 }],
    avgResponseTiers: []
  },
  grades: [
    { label: 'S', min: 100, coeff: 1.2 },
    { label: 'A', min: 90, coeff: 1.0 },
    { label: 'B', min: 75, coeff: 0.9 },
    { label: 'C', min: 0, coeff: 0.8 }
  ]
}

// ─── 技术支持部 ────────────────────────────────────────

export interface SessionBonusTier { ratio: number; extra: number }
/** 量化曲线：达平均得 avgPercent%，满分线 = 平均 × fullRatio；floorAtAvg = 低于平均也按平均算 */
export interface VolumeCurve { avgPercent: number; fullRatio: number; floorAtAvg: boolean; bonusTiers: SessionBonusTier[] }
/** 三点曲线：≥ full 满分，= mid 得 midPercent%，≤ zero 得 0，之间线性 */
export interface RateCurve { full: number; mid: number; midPercent: number; zero: number }

/** 技术支持部规则的版本：2 = 2026-11-26 标准（三大项 + 主管评分 20 分 + 绩效工资系数）；旧版存的规则读的时候按新版默认补齐 */
export const TECH_RULES_VERSION = 2

export interface TechRules {
  version: number
  /** 过渡期：AI 质量无数据时分值加给接待量 / 满意度 / 响应；评价不足 minReviews 条用团队均分 */
  transition: boolean
  /** 总 KPI = 第一项 × part1Weight% + 第二项 × part2Weight% + 第三项 × part3Weight% + 主管评分（满分 supervisorMax）；四者合计 100 */
  total: { part1Weight: number; part2Weight: number; part3Weight: number; supervisorMax: number }
  /** 第一项、第二项整项没数据（当班有值守但本期没接待 / 没群问题，如通宵班）按 score 分计，权重不挪 */
  noData: { score: number }
  /** 样本过少：第一项接待少于 p1MinSessions 次、第二项群问题少于 p2MinIssues 个，该项最高按 cap 分计（扣分在之后扣） */
  smallSample: { p1MinSessions: number; p2MinIssues: number; cap: number }
  part1: {
    weights: { sessions: number; firstResp: number; avgResp: number; satisfaction: number; aiQuality: number; replyRate: number }
    sessions: { dayEvening: VolumeCurve; night: VolumeCurve }
    firstRespTiers: ResponseTier[]
    avgRespTiers: ResponseTier[]
    satisfaction: { curve: RateCurve; priorCount: number; passStar: number; minReviews: number }
    aiQuality: { full: number; zero: number }
    replyRate: { curve: RateCurve; graceSec: number }
    deduction: { complaint: number; unresolvedBad: number; violation: number; cap: number }
  }
  part2: {
    weights: { solved: number; firstResp: number; avgResp: number; timeliness: number; closure: number; satisfaction: number }
    solved: { dayEvening: VolumeCurve; night: VolumeCurve }
    firstRespTiers: ResponseTier[]
    avgRespTiers: ResponseTier[]
    /**
     * 节假日 / 周末的首次响应（平均响应不分）：客户提问（或被 @）那天是节假日，就用 firstRespTiers 这套阶梯；
     * 等待跨过吃饭时间的，饭点那段不算（默认只在节假日扣，mealOnWorkdays 打开后工作日也扣）。
     * 周六周日自动算节假日；extraHolidays 是另外的法定假（YYYY-MM-DD），extraWorkdays 是调休补班（周末但按工作日算）
     */
    holiday: { firstRespTiers: ResponseTier[]; mealBreaks: Array<{ start: string; end: string }>; mealOnWorkdays: boolean; extraHolidays: string[]; extraWorkdays: string[] }
    /** 难度加权：简单 ×1，一般 ×normal，疑难 ×hard（难度由主管在「群问题」里标，没标的按简单） */
    difficulty: { normal: number; hard: number }
    /**
     * 处理时效：从首次响应到给出解决方案。fullSec 内处理完得满分；超过了但处理人每 syncSec 内至少同步一次进度
     * （只回「稍等」「还在看」不算），得 syncedPercent%；中间没同步得 0。每个已解决的问题单独打分再平均
     */
    timeliness: { fullSec: number; syncSec: number; syncedPercent: number; upstreamPercent: number }
    /**
     * 问题闭环率 = 各问题计分之和 ÷ 问题数（判断不了的确认前不算）：自己解决 1，没解决但交接完整 handedFull，
     * 交接不完整 handedPart，没交接 0。points：闭环率达到 rate% 得该项分值的 percent%，点之间线性，低于最后一点按最后一点
     */
    /** ticketed：群里的问题转成运维平台工单、并告诉了客户（建单视为有效交接，后续处理算第三项） */
    closureRule: { handedFull: number; handedPart: number; ticketed: number; points: Array<{ rate: number; percent: number }> }
    satisfaction: { complaint: number; mild: number; praise: number; praiseCap: number }
    /** missedTicket：群里的问题应该建工单却没建，导致问题遗漏 */
    deduction: { ignored1h: number; ignored2h: number; handoverMiss: number; wrongInfo: number; violation: number; missedTicket: number; cap: number }
  }
  /**
   * 第三项 · 工单处理（运维平台工单中心，按关单时间落在考核时段里的已关工单，日常单、取消后强制关闭的不算）。
   * 处理量按优先级 × 客群加权（客户问题 ×customer），和团队平均比；SLA 达成率、一次验收通过率按比例直接计分。
   * 工单数：0 张第三项不计分、权重平均分给第一项和第二项；1 ~ lowMax 张最高按 lowCap 分计（扣分在之后扣）
   */
  part3: {
    weights: { volume: number; sla: number; firstPass: number }
    priority: { P0: number; P1: number; P2: number; P3: number }
    customer: number
    volume: VolumeCurve
    tickets: { lowMax: number; lowCap: number }
    /** overdueNoUpdate：超过 SLA 且期间处理人没有任何进度更新（只写「处理中」不算）；delayLoss：P0 / P1 延误造成客户损失或投诉；evasive：为规避考核随意转交、取消 */
    deduction: { overdueNoUpdate: number; delayLoss: number; evasive: number; cap: number }
  }
  /** 主管评分 = 出勤与守纪（按考勤，满分 attendanceMax）+ 协作与工作表现（基准 collabDefault，同一主管给团队打的平均分不超过 collabAvgMax） */
  supervisor: { attendanceMax: number; attendanceDefault: number; collabMax: number; collabDefault: number; collabAvgMax: number }
  /** 绩效工资系数：按总 KPI 从高到低匹配（min 分以上得 percent%）；违规话术 / 泄露信息当月最高 violationMax% */
  coefficient: { tiers: Array<{ min: number; percent: number }>; violationMax: number }
  /** 卓越之星门槛：总分 ≥ totalMin；三大项各 ≥ partMin（第三项没工单的不看）；协作与工作表现 ≥ collabMin；主管提名；当月没有有效投诉、没有违规 */
  star: { partMin: number; totalMin: number; collabMin: number }
}

export const TECH_DEFAULT_RULES: TechRules = {
  version: TECH_RULES_VERSION,
  transition: true,
  total: { part1Weight: 35, part2Weight: 35, part3Weight: 10, supervisorMax: 20 },
  noData: { score: 80 },
  smallSample: { p1MinSessions: 10, p2MinIssues: 3, cap: 85 },
  part1: {
    weights: { sessions: 35, firstResp: 10, avgResp: 15, satisfaction: 20, aiQuality: 15, replyRate: 5 },
    sessions: {
      dayEvening: { avgPercent: 80, fullRatio: 1.3, floorAtAvg: false, bonusTiers: [{ ratio: 1.5, extra: 3 }, { ratio: 2, extra: 5 }] },
      night: { avgPercent: 80, fullRatio: 1.15, floorAtAvg: true, bonusTiers: [{ ratio: 1.3, extra: 3 }, { ratio: 1.7, extra: 5 }] }
    },
    firstRespTiers: [
      { maxSec: 30, percent: 100 }, { maxSec: 60, percent: 90 }, { maxSec: 90, percent: 80 },
      { maxSec: 120, percent: 65 }, { maxSec: 180, percent: 50 }
    ],
    avgRespTiers: [
      { maxSec: 60, percent: 100 }, { maxSec: 90, percent: 90 }, { maxSec: 120, percent: 80 },
      { maxSec: 180, percent: 60 }, { maxSec: 240, percent: 40 }
    ],
    satisfaction: { curve: { full: 4.8, mid: 4.0, midPercent: 60, zero: 3.0 }, priorCount: 3, passStar: 4.5, minReviews: 3 },
    aiQuality: { full: 95, zero: 60 },
    replyRate: { curve: { full: 99, mid: 98, midPercent: 80, zero: 90 }, graceSec: 180 },
    deduction: { complaint: 5, unresolvedBad: 2, violation: 10, cap: 15 }
  },
  part2: {
    weights: { solved: 35, firstResp: 10, avgResp: 15, timeliness: 10, closure: 20, satisfaction: 10 },
    solved: {
      dayEvening: { avgPercent: 80, fullRatio: 1.3, floorAtAvg: false, bonusTiers: [{ ratio: 1.5, extra: 3 }, { ratio: 2, extra: 5 }] },
      night: { avgPercent: 80, fullRatio: 1.15, floorAtAvg: true, bonusTiers: [{ ratio: 1.3, extra: 3 }, { ratio: 1.7, extra: 5 }] }
    },
    firstRespTiers: [
      { maxSec: 60, percent: 100 }, { maxSec: 120, percent: 85 }, { maxSec: 180, percent: 70 },
      { maxSec: 300, percent: 50 }, { maxSec: 600, percent: 25 }
    ],
    avgRespTiers: [
      { maxSec: 90, percent: 100 }, { maxSec: 150, percent: 85 }, { maxSec: 210, percent: 70 },
      { maxSec: 300, percent: 50 }, { maxSec: 480, percent: 25 }
    ],
    // 节假日阶梯默认和工作日一样，等主管按实际情况改；吃饭时间按技术支持部（2026-12-02 工单 TK-20261201-0042）
    holiday: {
      firstRespTiers: [
        { maxSec: 60, percent: 100 }, { maxSec: 120, percent: 85 }, { maxSec: 180, percent: 70 },
        { maxSec: 300, percent: 50 }, { maxSec: 600, percent: 25 }
      ],
      mealBreaks: [{ start: '12:00', end: '13:00' }, { start: '18:00', end: '19:30' }],
      mealOnWorkdays: false,
      extraHolidays: [],
      extraWorkdays: []
    },
    difficulty: { normal: 1.5, hard: 2 },
    timeliness: { fullSec: 3600, syncSec: 3600, syncedPercent: 70, upstreamPercent: 100 },
    closureRule: {
      handedFull: 0.8, handedPart: 0.4, ticketed: 0.8,
      points: [{ rate: 95, percent: 100 }, { rate: 90, percent: 80 }, { rate: 80, percent: 50 }, { rate: 70, percent: 0 }]
    },
    satisfaction: { complaint: 5, mild: 2, praise: 1, praiseCap: 3 },
    deduction: { ignored1h: 3, ignored2h: 5, handoverMiss: 3, wrongInfo: 10, violation: 10, missedTicket: 3, cap: 15 }
  },
  part3: {
    weights: { volume: 40, sla: 40, firstPass: 20 },
    priority: { P0: 3, P1: 2, P2: 1, P3: 0.5 },
    customer: 1.2,
    volume: { avgPercent: 80, fullRatio: 1.3, floorAtAvg: false, bonusTiers: [] },
    tickets: { lowMax: 3, lowCap: 80 },
    deduction: { overdueNoUpdate: 3, delayLoss: 5, evasive: 3, cap: 10 }
  },
  supervisor: { attendanceMax: 10, attendanceDefault: 10, collabMax: 10, collabDefault: 6, collabAvgMax: 7 },
  // 标准只写了「85 分以上 100%，低于 85 逐档下调、每档差 5%，以月度考核表为准」；默认按每 5 分一档，主管可以按考核表改
  coefficient: {
    tiers: [
      { min: 85, percent: 100 }, { min: 80, percent: 95 }, { min: 75, percent: 90 }, { min: 70, percent: 85 },
      { min: 65, percent: 80 }, { min: 60, percent: 75 }, { min: 0, percent: 70 }
    ],
    violationMax: 90
  },
  star: { partMin: 80, totalMin: 90, collabMin: 9 }
}

/**
 * 技术支持部每月人工录入（按 sys_user_id）：主管评分（出勤与守纪 + 协作与工作表现）、卓越之星提名 + 三大项里群外 / 系统判断不了的扣分。
 * supervisorScore 是 2026-11-26 标准以前的 10 分制主管评分，新规则不再用。
 */
export interface ManualEntry {
  attendanceScore?: number
  collabScore?: number
  supervisorNote?: string
  starNominated?: boolean
  /** @deprecated 旧标准的主管评分（10 分制） */
  supervisorScore?: number
  p1Complaints?: number
  p1UnresolvedBad?: number
  p1Violation?: boolean
  p2Complaints?: number
  p2MildComplaints?: number
  p2Praise?: number
  p2Ignored1h?: number
  p2Ignored2h?: number
  p2HandoverMiss?: number
  p2WrongInfo?: number
  p2MissedTicket?: number
  p2Violation?: boolean
  p3OverdueNoUpdate?: number
  p3DelayLoss?: number
  p3Evasive?: number
}

// ─── 读写 ──────────────────────────────────────────────

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const arr = <T>(v: unknown, d: T[]): T[] => (Array.isArray(v) && v.length ? (v as T[]) : d)
/** 日期列表：数组或「一行一个 / 逗号分开」的文字都行，去重、排序 */
const dates = (v: unknown): string[] => {
  const list = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[\s,，、]+/) : []
  return [...new Set(list.map((x) => x.trim()).filter(Boolean))].sort()
}
const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/

function mergeCs(raw: Obj): CsRules {
  const D = CS_DEFAULT_RULES
  const r = raw as Partial<CsRules>
  const weights = { ...D.weights, ...(r.weights || {}) }
  return {
    weights,
    sessions: { ...D.sessions, ...(r.sessions || {}) },
    replyRate: { ...D.replyRate, ...(r.replyRate || {}) },
    replyGraceSec: r.replyGraceSec ?? D.replyGraceSec,
    satisfaction: { ...D.satisfaction, ...(r.satisfaction || {}) },
    response: {
      tiers: arr(r.response?.tiers, D.response.tiers),
      firstScore: r.response?.firstScore ?? D.response.firstScore,
      avgScore: r.response?.avgScore ?? D.response.avgScore,
      avgTiers: arr(r.response?.avgTiers, D.response.avgTiers)
    },
    aiQuality: { ...D.aiQuality, ...(r.aiQuality || {}) },
    night: {
      replyRate: { ...D.night.replyRate, ...(r.night?.replyRate || {}) },
      responseTiers: arr(r.night?.responseTiers, D.night.responseTiers),
      avgResponseTiers: Array.isArray(r.night?.avgResponseTiers) ? r.night!.avgResponseTiers : D.night.avgResponseTiers
    },
    grades: arr(r.grades, D.grades)
  }
}

function mergeTech(raw: Obj): TechRules {
  const D = TECH_DEFAULT_RULES
  const r = raw as Partial<TechRules>
  if (!isObj(r.part1) || !isObj(r.part2)) return D
  const curve = (v: Partial<VolumeCurve> | undefined, d: VolumeCurve): VolumeCurve => ({ ...d, ...(v || {}), bonusTiers: v?.bonusTiers ?? d.bonusTiers })
  const p1 = r.part1
  const p2 = r.part2
  // 旧版（2026-11-11 标准）存的规则：总分构成、主管评分、等级 / 系数、卓越之星这几块按新版默认，各小项的设置照旧保留
  const cur = r.version === TECH_RULES_VERSION
  const p3 = (cur && isObj(r.part3) ? r.part3 : {}) as Partial<TechRules['part3']>
  return {
    version: TECH_RULES_VERSION,
    transition: r.transition ?? D.transition,
    total: cur ? { ...D.total, ...(r.total || {}) } : D.total,
    noData: { ...D.noData, ...(r.noData || {}) },
    smallSample: { ...D.smallSample, ...(r.smallSample || {}) },
    part1: {
      weights: { ...D.part1.weights, ...(p1.weights || {}) },
      sessions: { dayEvening: curve(p1.sessions?.dayEvening, D.part1.sessions.dayEvening), night: curve(p1.sessions?.night, D.part1.sessions.night) },
      firstRespTiers: arr(p1.firstRespTiers, D.part1.firstRespTiers),
      avgRespTiers: arr(p1.avgRespTiers, D.part1.avgRespTiers),
      satisfaction: { ...D.part1.satisfaction, ...(p1.satisfaction || {}), curve: { ...D.part1.satisfaction.curve, ...(p1.satisfaction?.curve || {}) } },
      aiQuality: { ...D.part1.aiQuality, ...(p1.aiQuality || {}) },
      replyRate: { ...D.part1.replyRate, ...(p1.replyRate || {}), curve: { ...D.part1.replyRate.curve, ...(p1.replyRate?.curve || {}) } },
      deduction: { ...D.part1.deduction, ...(p1.deduction || {}) }
    },
    part2: {
      weights: { ...D.part2.weights, ...(p2.weights || {}) },
      solved: { dayEvening: curve(p2.solved?.dayEvening, D.part2.solved.dayEvening), night: curve(p2.solved?.night, D.part2.solved.night) },
      firstRespTiers: arr(p2.firstRespTiers, D.part2.firstRespTiers),
      avgRespTiers: arr(p2.avgRespTiers, D.part2.avgRespTiers),
      holiday: {
        firstRespTiers: arr(p2.holiday?.firstRespTiers, D.part2.holiday.firstRespTiers),
        // 吃饭时间、日期列表可以清空，空数组照样保留
        mealBreaks: Array.isArray(p2.holiday?.mealBreaks) ? p2.holiday!.mealBreaks.map((m) => ({ start: String(m?.start || '').trim(), end: String(m?.end || '').trim() })) : D.part2.holiday.mealBreaks,
        mealOnWorkdays: p2.holiday?.mealOnWorkdays ?? D.part2.holiday.mealOnWorkdays,
        extraHolidays: dates(p2.holiday?.extraHolidays),
        extraWorkdays: dates(p2.holiday?.extraWorkdays)
      },
      difficulty: { ...D.part2.difficulty, ...(p2.difficulty || {}) },
      timeliness: { ...D.part2.timeliness, ...(p2.timeliness || {}) },
      closureRule: { ...D.part2.closureRule, ...(p2.closureRule || {}), points: arr(p2.closureRule?.points, D.part2.closureRule.points) },
      satisfaction: { ...D.part2.satisfaction, ...(p2.satisfaction || {}) },
      deduction: { ...D.part2.deduction, ...(p2.deduction || {}) }
    },
    part3: {
      weights: { ...D.part3.weights, ...(p3.weights || {}) },
      priority: { ...D.part3.priority, ...(p3.priority || {}) },
      customer: p3.customer ?? D.part3.customer,
      volume: { ...curve(p3.volume, D.part3.volume), bonusTiers: Array.isArray(p3.volume?.bonusTiers) ? p3.volume!.bonusTiers : D.part3.volume.bonusTiers },
      tickets: { ...D.part3.tickets, ...(p3.tickets || {}) },
      deduction: { ...D.part3.deduction, ...(p3.deduction || {}) }
    },
    supervisor: cur ? { ...D.supervisor, ...(r.supervisor || {}) } : D.supervisor,
    coefficient: cur && isObj(r.coefficient)
      ? { tiers: arr(r.coefficient.tiers, D.coefficient.tiers), violationMax: r.coefficient.violationMax ?? D.coefficient.violationMax }
      : D.coefficient,
    star: cur ? { ...D.star, ...(r.star || {}) } : D.star
  }
}

const keyOf = (dept: Department): string => `dept:${dept.code}:kpiRules`

export type AnyRules = CsRules | TechRules

export const defaultRules = (dept: Department): AnyRules => (dept.kpiTemplate === 'tech' ? TECH_DEFAULT_RULES : CS_DEFAULT_RULES)

export async function getRules(dept: Department): Promise<{ rules: AnyRules; isDefault: boolean; updatedAt: number; updatedBy: string }> {
  const [row] = await query<{ value: unknown; updated_at: number; updated_by: string }>(
    'SELECT value, updated_at, updated_by FROM settings WHERE `key` = ?', [keyOf(dept)]
  )
  if (!row) return { rules: defaultRules(dept), isDefault: true, updatedAt: 0, updatedBy: '' }
  let v = row.value
  if (typeof v === 'string') { try { v = JSON.parse(v) } catch { v = {} } }
  const raw = isObj(v) ? v : {}
  return {
    rules: dept.kpiTemplate === 'tech' ? mergeTech(raw) : mergeCs(raw),
    isDefault: false,
    updatedAt: Number(row.updated_at),
    updatedBy: row.updated_by
  }
}

export async function saveRules(dept: Department, rules: AnyRules, by: string): Promise<void> {
  await execute(
    `INSERT INTO settings (\`key\`, value, updated_at, updated_by) VALUES (?, CAST(? AS JSON), ?, ?)
     ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)`,
    [keyOf(dept), JSON.stringify(rules), now(), by]
  )
}

export async function resetRules(dept: Department): Promise<void> {
  await execute('DELETE FROM settings WHERE `key` = ?', [keyOf(dept)])
}

/** 保存前的合并 + 校验：按部门模板合并（补齐缺的字段），再检查权重合计 */
export function normalizeRules(dept: Department, input: unknown): AnyRules {
  if (!isObj(input)) throw new Error('规则格式不对')
  if (dept.kpiTemplate === 'tech') {
    const r = mergeTech(input)
    if (r === TECH_DEFAULT_RULES && (!isObj(input.part1) || !isObj(input.part2))) throw new Error('规则格式不对：缺少第一项 / 第二项')
    const t = r.total
    const totalSum = t.part1Weight + t.part2Weight + t.part3Weight + t.supervisorMax
    if (Math.abs(totalSum - 100) > 0.01) throw new Error(`第一项 + 第二项 + 第三项 + 主管评分要等于 100（现在是 ${totalSum}）`)
    const sv = r.supervisor
    if (Math.abs(sv.attendanceMax + sv.collabMax - t.supervisorMax) > 0.01) throw new Error(`出勤与守纪满分 + 协作与工作表现满分要等于主管评分满分 ${t.supervisorMax}（现在是 ${sv.attendanceMax + sv.collabMax}）`)
    if (sv.attendanceDefault > sv.attendanceMax || sv.collabDefault > sv.collabMax) throw new Error('主管评分的默认分不能超过满分')
    const s1 = Object.values(r.part1.weights).reduce((a, b) => a + b, 0)
    const s2 = Object.values(r.part2.weights).reduce((a, b) => a + b, 0)
    const s3 = Object.values(r.part3.weights).reduce((a, b) => a + b, 0)
    if (Math.abs(s1 - 100) > 0.01) throw new Error(`第一项各小项分值合计要等于 100（现在是 ${s1}）`)
    if (Math.abs(s2 - 100) > 0.01) throw new Error(`第二项各小项分值合计要等于 100（现在是 ${s2}）`)
    if (Math.abs(s3 - 100) > 0.01) throw new Error(`第三项各小项分值合计要等于 100（现在是 ${s3}）`)
    if (!r.coefficient.tiers.length) throw new Error('绩效工资系数至少要有一档')
    if (r.part3.volume.fullRatio <= 1) throw new Error('第三项：满分线要大于团队平均的 1 倍')
    const H = r.part2.holiday
    for (const m of H.mealBreaks) {
      if (!HM_RE.test(m.start) || !HM_RE.test(m.end) || m.start >= m.end) throw new Error(`吃饭时间要写成 HH:MM，开始早于结束（如 12:00 ~ 13:00），现在是「${m.start} ~ ${m.end}」`)
    }
    for (const d of [...H.extraHolidays, ...H.extraWorkdays]) {
      if (!DATE_RE.test(d)) throw new Error(`日期要写成 YYYY-MM-DD（如 2027-01-01），「${d}」不对`)
    }
    const both = H.extraHolidays.filter((d) => H.extraWorkdays.includes(d))
    if (both.length) throw new Error(`${both.join('、')} 同时填在了节假日和调休补班里`)
    return r
  }
  const r = mergeCs(input)
  const s = Object.values(r.weights).reduce((a, b) => a + b, 0)
  if (Math.abs(s - 100) > 0.01) throw new Error(`五项分数占比合计要等于 100（现在是 ${s}）`)
  if (Math.abs(r.response.firstScore + r.response.avgScore - r.weights.response) > 0.01) {
    throw new Error(`响应速度：首次响应分值 + 平均响应分值要等于响应速度占比 ${r.weights.response}`)
  }
  return r
}
