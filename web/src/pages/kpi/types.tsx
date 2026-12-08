/** 绩效考核页用到的类型（和服务端 kpi/calc-*.ts 对应） */

export interface KpiItem { score: number | null; full: number }

export interface CsResult {
  sysUserId: number
  name: string
  shiftLabel: string
  isNight: boolean
  sessionScore: number
  replyScore: number
  satisfyScore: number
  responseScore: number
  firstRespScore: number
  avgRespScore: number
  aiComponent: number
  kpiTotal: number
  sessionCnt: number
  teamAvgCnt: number
  activeDays: number
  dailyAvgCnt: number
  replyRate: number
  replyNum: number
  replyDen: number
  replyGraced: number
  replyLocal: boolean
  avgStar: number
  invitedCnt: number
  scoredCnt: number
  graceApplied: boolean
  avgResponseSec: number
  avgReplySec: number
  respNoData: boolean
  aiAvgScore: number | null
  aiScoredCount: number
  aiCoverage: number
  badReviewDeducted: number
  loginSec: number
  onlineSec: number
  finalScore: number
  grade: string
  coeff: number
}

/** 技术支持部各大项；grade / coeff 是 2026-11-26 标准以前生成的报表才有的（每项一个等级） */
export interface TechPart1 {
  score: number; base: number; bonus: number; deduction: number; grade?: string; coeff?: number; capped?: boolean; transitionApplied: boolean
  items: Record<'sessions' | 'firstResp' | 'avgResp' | 'satisfaction' | 'aiQuality' | 'replyRate', KpiItem>
  sessionCnt: number; teamAvgCnt: number; avgResponseSec: number; avgReplySec: number; respNoData: boolean
  avgStar: number; usedStar: number | null; teamStar: number | null; scoredCnt: number; badReviewDeducted: number
  replyRate: number; replyNum: number; replyDen: number; replyGraced: number
  aiAvgScore: number | null; aiScoredCount: number
}

export interface TechPart2 {
  score: number; base: number; bonus: number; praise: number; deduction: number; grade?: string; coeff?: number; capped?: boolean
  items: Record<'solved' | 'firstResp' | 'avgResp' | 'timeliness' | 'closure' | 'satisfaction', KpiItem>
  threadCnt: number; roomCnt: number; teamAvgCnt: number; avgFirstSec: number | null; avgReplySec: number | null
  /** ai = 按群问题算；2026-11-26 以前生成的报表没有这个字段，是按时间切段算的 */
  source?: 'ai'
  weightedCnt?: number; resolvedCnt?: number; unresolvedCnt?: number; handedCnt?: number; ticketedCnt?: number; unknownCnt?: number; handedOutCnt?: number
  feedback?: { complaint: number; mild: number; praise: number }
  autoIgnored1h?: number; autoIgnored2h?: number; autoHandoverMiss?: number
  closureRate?: number | null; avgResolveSec?: number | null
}

export interface TechPart3 {
  score: number; base: number; deduction: number; capped: boolean
  items: Record<'volume' | 'sla' | 'firstPass', KpiItem>
  ticketCnt: number; weightedCnt: number; teamAvgCnt: number; finalCnt: number; transferredOutCnt: number
  slaMet: number; slaTotal: number; passCnt: number; submitCnt: number
  byPriority: Record<string, number>; customerCnt: number; overdueNoUpdate: string[]; opsName: string
}

/** 下面带 ? 的是 2026-11-26 标准起才有的；以前生成的报表没有（按旧规则：两大项 + 10 分制主管评分 + 每项等级） */
export interface TechResult {
  sysUserId: number
  name: string
  shiftLabel: string
  isNight: boolean
  p1: TechPart1 | null
  p2: TechPart2 | null
  p3?: TechPart3 | null
  p1Used?: number
  p2Used?: number
  p3Used?: number | null
  weights?: { p1: number; p2: number; p3: number }
  attendanceScore?: number
  collabScore?: number
  supervisorScore: number
  supervisorNote: string
  supervisorDefaulted: boolean
  finalScore: number
  coeff?: number
  violationCapped?: boolean
  starEligible?: boolean
  star: boolean
  starMissing?: string[]
  starNominated?: boolean
  complaints?: number
  violation?: boolean
  /** 系统算的分（主管改分前）；adjust = 主管改过的格子 */
  system?: { p1: number; p2: number; p3: number | null; supervisor: number; total: number }
  adjust?: Partial<Record<AdjustField, { score: number; system: number; reason: string; by: string; at: number }>>
}

/** 主管可以改分的格子 */
export type AdjustField = 'p1' | 'p2' | 'p3' | 'supervisor' | 'total'
export const ADJUST_NAME: Record<AdjustField, string> = { p1: '第一项 · 客服接待', p2: '第二项 · 对公群', p3: '第三项 · 工单处理', supervisor: '主管评分', total: '总 KPI' }

export interface ManualEntry {
  attendanceScore?: number
  collabScore?: number
  supervisorNote?: string
  starNominated?: boolean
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

export interface KpiReport {
  template: 'cs' | 'tech'
  begin: number
  end: number
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rules: any
  results: Array<CsResult | TechResult>
  excluded: Array<{ sysUserId: number; name: string; reason: string }>
  month: string
  replyUncached: number
  /** 技术支持部第三项的工单来源（2026-11-26 标准起） */
  tickets?: { configured: boolean; error?: string; department: string; unmatched: string[]; commentSource?: '' | 'ticket' | 'events' | 'none' }
  createdAt: number
  createdBy: string
}

/** 大项分 × 这个人的权重 = 计入总 KPI 的分（保留两位，方便和总分对账） */
export const weighted = (score: number | null | undefined, w: number | undefined): number | null =>
  score == null || w == null ? null : Math.round(score * w) / 100

/** 两位小数，去掉末尾的 0（32.20 → 32.2，16.00 → 16） */
export const fmt2 = (n: number): string => String(Math.round(n * 100) / 100)

export const fmtSec = (s: number | null | undefined): string => {
  if (s == null) return '—'
  if (s < 60) return `${s}秒`
  const m = Math.floor(s / 60)
  const r = Math.round(s % 60)
  return r ? `${m}分${r}秒` : `${m}分`
}

export const pct = (v: number): string => `${(v * 100).toFixed(1)}%`

/** 等级配色（S / A / B / C） */
export const KPI_GRADE_STYLE: Record<string, { bg: string; color: string }> = {
  S: { bg: '#E8F3EC', color: '#2F6B47' },
  A: { bg: '#ECEDF8', color: '#0C1754' },
  B: { bg: '#FBF1DF', color: '#8A5A0B' },
  C: { bg: '#F8E9E5', color: '#9C3B26' }
}

export const KpiGrade: React.FC<{ grade: string; coeff?: number }> = ({ grade, coeff }) => {
  const st = KPI_GRADE_STYLE[grade] || KPI_GRADE_STYLE.C
  return <span className="pill-tag" style={{ background: st.bg, color: st.color, fontWeight: 600 }}>{grade}{coeff != null ? ` ×${coeff}` : ''}</span>
}

import React from 'react'
