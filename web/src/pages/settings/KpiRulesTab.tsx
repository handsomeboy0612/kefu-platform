import React, { useEffect, useState } from 'react'
import { Button, InputNumber, Input, Popconfirm, Spin, Switch, TextArea, Toast } from '@douyinfe/semi-ui'
import { IconDelete, IconPlus } from '@douyinfe/semi-icons'
import { api } from '../../api'
import { useAuth } from '../../auth'
import { fmtTime } from '../../utils'

/* eslint-disable @typescript-eslint/no-explicit-any */
type Obj = Record<string, any>

type Field =
  | { kind: 'num'; path: string; label: string; unit?: string; step?: number; hint?: string }
  | { kind: 'bool'; path: string; label: string; hint?: string }
  | { kind: 'list'; path: string; label: string; hint?: string; placeholder?: string }
  | { kind: 'tiers'; path: string; label: string; hint?: string; cols: Array<{ key: string; label: string; unit?: string; text?: boolean; step?: number }> }

interface Section { title: string; desc?: string; sum?: { paths: string[]; target: number | string }; fields: Field[] }

const get = (o: Obj, path: string): any => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o)
function set(o: Obj, path: string, v: unknown): Obj {
  const keys = path.split('.')
  const out: Obj = Array.isArray(o) ? [...o] as any : { ...o }
  let cur: any = out
  for (let i = 0; i < keys.length - 1; i++) {
    cur[keys[i]] = Array.isArray(cur[keys[i]]) ? [...cur[keys[i]]] : { ...cur[keys[i]] }
    cur = cur[keys[i]]
  }
  cur[keys[keys.length - 1]] = v
  return out
}

const MEAL = [{ key: 'start', label: '从', text: true }, { key: 'end', label: '到', text: true }]
const RESP_TIER = [{ key: 'maxSec', label: '多少秒以内', unit: '秒' }, { key: 'percent', label: '得该项分值的', unit: '%', step: 0.1 }]
const NIGHT_TIER = [{ key: 'maxSec', label: '多少秒以内', unit: '秒' }, { key: 'score', label: '直接得', unit: '分' }]
const GRADES = [{ key: 'label', label: '等级', text: true }, { key: 'min', label: '分数线（≥）', unit: '分' }, { key: 'coeff', label: '绩效系数', step: 0.05 }]
const CLOSURE_POINT = [{ key: 'rate', label: '闭环率达到', unit: '%' }, { key: 'percent', label: '得该项分值的', unit: '%' }]
const BONUS = [{ key: 'ratio', label: '达到团队平均的', unit: '倍', step: 0.1 }, { key: 'extra', label: '额外加', unit: '分' }]
const COEFF = [{ key: 'min', label: '总分（≥）', unit: '分' }, { key: 'percent', label: '绩效工资系数', unit: '%' }]

const volume = (base: string, who: string): Field[] => [
  { kind: 'num', path: `${base}.avgPercent`, label: `${who}：刚好等于团队平均时得`, unit: '%' },
  { kind: 'num', path: `${base}.fullRatio`, label: `${who}：达到团队平均几倍得满分`, unit: '倍', step: 0.05 },
  { kind: 'bool', path: `${base}.floorAtAvg`, label: `${who}：低于平均也按平均算（保底）` },
  { kind: 'tiers', path: `${base}.bonusTiers`, label: `${who}：额外加分档（取命中的最高一档）`, cols: BONUS }
]

const CS_SCHEMA: Section[] = [
  {
    title: '五项分数占比', desc: '合计要等于 100；某项填 0 就不考核这一项。',
    sum: { paths: ['weights.sessions', 'weights.replyRate', 'weights.satisfaction', 'weights.response', 'weights.aiQuality'], target: 100 },
    fields: [
      { kind: 'num', path: 'weights.sessions', label: '接待量', unit: '分' },
      { kind: 'num', path: 'weights.replyRate', label: '人工回复率', unit: '分' },
      { kind: 'num', path: 'weights.satisfaction', label: '客户满意度', unit: '分' },
      { kind: 'num', path: 'weights.response', label: '响应速度', unit: '分' },
      { kind: 'num', path: 'weights.aiQuality', label: 'AI 对话质量', unit: '分' }
    ]
  },
  {
    title: '接待量', desc: '按日均接待和团队日均（白班 + 晚班）比：达到平均得满分，不到按比例；通宵班不算接待量。',
    fields: [
      { kind: 'num', path: 'sessions.bonusRatio', label: '日均达到团队平均几倍有额外奖励', unit: '倍', step: 0.05 },
      { kind: 'num', path: 'sessions.bonusExtra', label: '额外奖励', unit: '分' }
    ]
  },
  {
    title: '人工回复率', desc: '客户说过话的会话里，人工回过的比例。',
    fields: [
      { kind: 'num', path: 'replyRate.fullRate', label: '达到多少得满分', unit: '%', step: 0.5 },
      { kind: 'num', path: 'replyRate.midRate', label: '次档线', unit: '%', step: 0.5 },
      { kind: 'num', path: 'replyRate.midPercent', label: '次档得分比例（更低按比例 × 这个比例）', unit: '%' },
      { kind: 'num', path: 'replyGraceSec', label: '秒退宽限：没回且存活不到多少秒的不算', unit: '秒' }
    ]
  },
  {
    title: '客户满意度',
    fields: [
      { kind: 'num', path: 'satisfaction.fullStar', label: '均分达到多少星得满分', unit: '星', step: 0.05 },
      { kind: 'num', path: 'satisfaction.minReviews', label: '评价少于几条按满分（宽限）', unit: '条' },
      { kind: 'num', path: 'satisfaction.passStar', label: '达标展示线（只用于展示）', unit: '星', step: 0.05 }
    ]
  },
  {
    title: '响应速度', desc: '首次响应和平均响应各一套阶梯，两项分值加起来要等于「响应速度」的占比。',
    sum: { paths: ['response.firstScore', 'response.avgScore'], target: 'weights.response' },
    fields: [
      { kind: 'num', path: 'response.firstScore', label: '首次响应分值', unit: '分' },
      { kind: 'tiers', path: 'response.tiers', label: '首次响应阶梯（超出全部档位 0 分）', cols: RESP_TIER },
      { kind: 'num', path: 'response.avgScore', label: '平均响应分值（0 = 不考核）', unit: '分' },
      { kind: 'tiers', path: 'response.avgTiers', label: '平均响应阶梯', cols: RESP_TIER }
    ]
  },
  {
    title: 'AI 对话质量',
    fields: [{ kind: 'num', path: 'aiQuality.fullThreshold', label: 'AI 评分中位数达到多少得满分（不到按比例）', unit: '分' }]
  },
  {
    title: '通宵班专用', desc: '通宵班不算接待量；回复率低于次档直接 0 分；响应阶梯直接给分。',
    fields: [
      { kind: 'num', path: 'night.replyRate.fullRate', label: '回复率满分线', unit: '%', step: 0.5 },
      { kind: 'num', path: 'night.replyRate.midRate', label: '回复率次档线', unit: '%', step: 0.5 },
      { kind: 'num', path: 'night.replyRate.midPercent', label: '次档得分比例', unit: '%' },
      { kind: 'tiers', path: 'night.responseTiers', label: '首次响应阶梯', cols: NIGHT_TIER },
      { kind: 'tiers', path: 'night.avgResponseTiers', label: '平均响应阶梯（空 = 不考核）', cols: NIGHT_TIER }
    ]
  },
  { title: '等级', desc: '综合分从高到低匹配。', fields: [{ kind: 'tiers', path: 'grades', label: '等级线', cols: GRADES }] }
]

const TECH_SCHEMA: Section[] = [
  {
    title: '总分构成', desc: '按《技术支持部绩效考核标准》（2026-11-26）：第一项 = 网页客服接待（SaleSmartly 在线咨询），第二项 = 对公群技术售后（企业微信对公群里的客户问题），第三项 = 工单处理（运维平台工单中心）。总 KPI = 三大项 × 各自权重 + 主管评分；四者合计 100。第三项当期没有已关工单的人，它的权重平均分给第一、二项。',
    sum: { paths: ['total.part1Weight', 'total.part2Weight', 'total.part3Weight', 'total.supervisorMax'], target: 100 },
    fields: [
      { kind: 'num', path: 'total.part1Weight', label: '第一项 · 客服接待', unit: '%' },
      { kind: 'num', path: 'total.part2Weight', label: '第二项 · 对公群技术售后', unit: '%' },
      { kind: 'num', path: 'total.part3Weight', label: '第三项 · 工单处理', unit: '%' },
      { kind: 'num', path: 'total.supervisorMax', label: '主管评分满分', unit: '分' },
      { kind: 'num', path: 'noData.score', label: '第一 / 二项整项没数据时按', unit: '分', hint: '当班有值守、但本期没有网页接待或群问题（如通宵班），这一项按这个分计，权重不挪' },
      { kind: 'num', path: 'smallSample.p1MinSessions', label: '样本过少：第一项接待少于', unit: '次' },
      { kind: 'num', path: 'smallSample.p2MinIssues', label: '样本过少：第二项群问题少于', unit: '个' },
      { kind: 'num', path: 'smallSample.cap', label: '样本过少时这一项最高按', unit: '分', hint: '实际得分低于这个的按实际；扣分在之后扣' },
      { kind: 'bool', path: 'transition', label: '过渡期', hint: 'AI 对话质量没数据时，分值加给接待量 / 满意度 / 响应速度；评价不足的人用团队均分代替' }
    ]
  },
  {
    title: '主管评分', desc: '主管评分 = 出勤与守纪 + 协作与工作表现，在「绩效考核 → 录入」里按人每月填。出勤按人事考勤：无迟到早退旷工 10 分，迟到早退 ≤3 次 7 分，3 次及以上或旷工 1 天 3 分，旷工超 1 天 0 分。协作以 6 分为基准，8 分及以上或 4 分及以下要写事例。',
    sum: { paths: ['supervisor.attendanceMax', 'supervisor.collabMax'], target: 'total.supervisorMax' },
    fields: [
      { kind: 'num', path: 'supervisor.attendanceMax', label: '出勤与守纪满分', unit: '分' },
      { kind: 'num', path: 'supervisor.attendanceDefault', label: '出勤与守纪没录入时按', unit: '分', step: 0.5 },
      { kind: 'num', path: 'supervisor.collabMax', label: '协作与工作表现满分', unit: '分' },
      { kind: 'num', path: 'supervisor.collabDefault', label: '协作与工作表现基准（没录入时按）', unit: '分', step: 0.5 },
      { kind: 'num', path: 'supervisor.collabAvgMax', label: '同一主管给团队打的协作平均分不超过', unit: '分', step: 0.5, hint: '超过了报表里会提醒' }
    ]
  },
  {
    title: '绩效工资系数', desc: '按总 KPI 从高到低匹配，以月度绩效考核表为准：85 分及以上 100%、75~84 分 95%、65~74 分 90%、60~64 分 85%、60 分以下 80%。表现特别优秀的评卓越之星另发奖金，不再上调系数。',
    fields: [
      { kind: 'tiers', path: 'coefficient.tiers', label: '系数档位', cols: COEFF },
      { kind: 'num', path: 'coefficient.violationMax', label: '违规话术 / 泄露信息当月系数最高', unit: '%' }
    ]
  },
  {
    title: '卓越之星', desc: '总分、三大项（第三项当月没有工单的不看）、协作与工作表现都达标，当月没有有效投诉和违规话术、泄露信息的，报表里显示「可提名」；主管在「录入」里提名后报 CEO 确认。',
    fields: [
      { kind: 'num', path: 'star.totalMin', label: '总 KPI 不低于', unit: '分' },
      { kind: 'num', path: 'star.partMin', label: '三大项各不低于', unit: '分' },
      { kind: 'num', path: 'star.collabMin', label: '协作与工作表现不低于', unit: '分', step: 0.5 }
    ]
  },
  {
    title: '第一项（网页客服接待）· 各小项分值', desc: '合计 100。某小项没数据就不计分，按能考核的小项折算成百分制。',
    sum: { paths: ['part1.weights.sessions', 'part1.weights.firstResp', 'part1.weights.avgResp', 'part1.weights.satisfaction', 'part1.weights.aiQuality', 'part1.weights.replyRate'], target: 100 },
    fields: [
      { kind: 'num', path: 'part1.weights.sessions', label: '接待量', unit: '分' },
      { kind: 'num', path: 'part1.weights.firstResp', label: '首次响应', unit: '分' },
      { kind: 'num', path: 'part1.weights.avgResp', label: '平均响应', unit: '分' },
      { kind: 'num', path: 'part1.weights.satisfaction', label: '客户满意度', unit: '分' },
      { kind: 'num', path: 'part1.weights.aiQuality', label: 'AI 对话质量', unit: '分' },
      { kind: 'num', path: 'part1.weights.replyRate', label: '人工回复率', unit: '分' }
    ]
  },
  { title: '第一项（网页客服接待）· 接待量', desc: '和团队平均（白班 + 晚班）比。', fields: [...volume('part1.sessions.dayEvening', '白班 / 晚班'), ...volume('part1.sessions.night', '通宵班')] },
  {
    title: '第一项（网页客服接待）· 响应速度',
    fields: [
      { kind: 'tiers', path: 'part1.firstRespTiers', label: '首次响应阶梯', cols: RESP_TIER },
      { kind: 'tiers', path: 'part1.avgRespTiers', label: '平均响应阶梯', cols: RESP_TIER }
    ]
  },
  {
    title: '第一项（网页客服接待）· 客户满意度', desc: '三点曲线：≥ 满分线满分，= 中间线得中间比例，≤ 零分线 0 分，之间线性。',
    fields: [
      { kind: 'num', path: 'part1.satisfaction.curve.full', label: '满分线', unit: '星', step: 0.05 },
      { kind: 'num', path: 'part1.satisfaction.curve.mid', label: '中间线', unit: '星', step: 0.05 },
      { kind: 'num', path: 'part1.satisfaction.curve.midPercent', label: '中间线得', unit: '%' },
      { kind: 'num', path: 'part1.satisfaction.curve.zero', label: '零分线', unit: '星', step: 0.05 },
      { kind: 'num', path: 'part1.satisfaction.priorCount', label: '平滑：按团队均分补几条（非过渡期）', unit: '条' },
      { kind: 'num', path: 'part1.satisfaction.minReviews', label: '过渡期：评价少于几条用团队均分', unit: '条' }
    ]
  },
  {
    title: '第一项（网页客服接待）· AI 对话质量和人工回复率',
    fields: [
      { kind: 'num', path: 'part1.aiQuality.full', label: 'AI 平均分达到多少得满分', unit: '分' },
      { kind: 'num', path: 'part1.aiQuality.zero', label: 'AI 平均分低于多少得 0', unit: '分' },
      { kind: 'num', path: 'part1.replyRate.curve.full', label: '回复率满分线', unit: '%', step: 0.5 },
      { kind: 'num', path: 'part1.replyRate.curve.mid', label: '回复率中间线', unit: '%', step: 0.5 },
      { kind: 'num', path: 'part1.replyRate.curve.midPercent', label: '中间线得', unit: '%' },
      { kind: 'num', path: 'part1.replyRate.curve.zero', label: '回复率零分线', unit: '%', step: 0.5 },
      { kind: 'num', path: 'part1.replyRate.graceSec', label: '秒退宽限', unit: '秒' }
    ]
  },
  {
    title: '第一项（网页客服接待）· 扣分',
    fields: [
      { kind: 'num', path: 'part1.deduction.complaint', label: '有效投诉每次扣', unit: '分' },
      { kind: 'num', path: 'part1.deduction.unresolvedBad', label: '差评没跟进闭环每次扣', unit: '分' },
      { kind: 'num', path: 'part1.deduction.violation', label: '违规话术 / 泄露信息扣', unit: '分' },
      { kind: 'num', path: 'part1.deduction.cap', label: '每月最多扣', unit: '分' }
    ]
  },
  {
    title: '第二项（对公群技术售后）· 各小项分值', desc: '合计 100。对公群按 AI 整理的客户问题算：一个客户问题算一件，处理人、状态、难度按 AI 判的，主管复核改过的按改的。某小项没数据就不计分，按能考核的小项折算。',
    sum: { paths: ['part2.weights.solved', 'part2.weights.firstResp', 'part2.weights.avgResp', 'part2.weights.timeliness', 'part2.weights.closure', 'part2.weights.satisfaction'], target: 100 },
    fields: [
      { kind: 'num', path: 'part2.weights.solved', label: '解决问题数', unit: '分' },
      { kind: 'num', path: 'part2.weights.firstResp', label: '首次响应', unit: '分' },
      { kind: 'num', path: 'part2.weights.avgResp', label: '平均响应', unit: '分' },
      { kind: 'num', path: 'part2.weights.timeliness', label: '处理时效', unit: '分' },
      { kind: 'num', path: 'part2.weights.closure', label: '问题闭环率', unit: '分' },
      { kind: 'num', path: 'part2.weights.satisfaction', label: '客户满意度', unit: '分' }
    ]
  },
  {
    title: '第二项（对公群技术售后）· 解决问题数', desc: '处理人接手的群问题都算（是否解决由闭环率去算），按难度加权后和团队平均比：简单 ×1，一般、疑难按下面的倍数。难度由 AI 判断。跨班交接完整的，交接人和最终处理人各记 0.5 个；交接不完整或没交接，最终处理人记 1 个。问题只算到自己回复处理了的人，或者我方没人回复时被 @ 让他看的人（商务、主管、客户 @ 了支持部的人）；没人回复也没 @ 支持部的人，不算任何人。',
    fields: [
      { kind: 'num', path: 'part2.difficulty.normal', label: '一般问题算几个', unit: '个', step: 0.1 },
      { kind: 'num', path: 'part2.difficulty.hard', label: '疑难问题算几个', unit: '个', step: 0.1 },
      ...volume('part2.solved.dayEvening', '白班 / 晚班'), ...volume('part2.solved.night', '通宵班')
    ]
  },
  {
    title: '第二项（对公群技术售后）· 响应速度', desc: '每个群问题单独打分，最后取平均。首次响应：从商务、主管或客户 @ 处理人让他看开始算；没人 @ 他、他自己接的，从客户这一轮提问开始算（1 分钟内连发的算一条，从最后一条算）→ 处理人第一次回应（「收到，正在看」「稍等」也算，只 @ 同事的派单不算）。平均响应：接手后客户每轮提问到处理人回应的平均；别的同事先回了的那一轮不算，客户只回「好的」「谢谢」不算提问。下面的首次响应阶梯是工作日用的，节假日 / 周末用下一块的阶梯。',
    fields: [
      { kind: 'tiers', path: 'part2.firstRespTiers', label: '首次响应阶梯（工作日）', cols: RESP_TIER },
      { kind: 'tiers', path: 'part2.avgRespTiers', label: '平均响应阶梯（工作日、节假日都用这套）', cols: RESP_TIER }
    ]
  },
  {
    title: '第二项（对公群技术售后）· 节假日 / 周末首次响应', desc: '客户提问（或被 @ 让处理人看）那天是节假日，首次响应就用这套阶梯，并且等待跨过吃饭时间的，饭点那段不算（比如 11:50 提问、13:05 回复，算 15 分钟）。周六周日自动算节假日；法定假、调休补班在下面填日期。只分首次响应，平均响应不分；网页接待（第一项）不受影响。',
    fields: [
      { kind: 'tiers', path: 'part2.holiday.firstRespTiers', label: '首次响应阶梯（节假日 / 周末）', cols: RESP_TIER },
      { kind: 'tiers', path: 'part2.holiday.mealBreaks', label: '吃饭时间（不算进等待，HH:MM）', cols: MEAL },
      { kind: 'bool', path: 'part2.holiday.mealOnWorkdays', label: '工作日也扣吃饭时间' },
      { kind: 'list', path: 'part2.holiday.extraHolidays', label: '另外的节假日（法定假）', hint: '一行一个日期，如 2027-01-01；周六周日不用填', placeholder: '2027-01-01' },
      { kind: 'list', path: 'part2.holiday.extraWorkdays', label: '调休补班日（周末但要上班，按工作日算）', hint: '一行一个日期', placeholder: '2027-02-07' }
    ]
  },
  {
    title: '第二项（对公群技术售后）· 处理时效', desc: '每个已解决的问题单独打分再平均。从首次响应到解决：在下面的时间内处理完得满分；超过了，但处理人每隔不超过「同步间隔」就同步一次进度（只回「稍等」「还在看」不算），按比例得分；中间没同步得 0。要靠上游 / 研发才能解决的（AI 判断），按时同步进度得「依赖上游」那一档。3600 秒 = 1 小时。',
    fields: [
      { kind: 'num', path: 'part2.timeliness.fullSec', label: '多久内处理完得满分', unit: '秒' },
      { kind: 'num', path: 'part2.timeliness.syncSec', label: '超时后，每隔多久至少同步一次进度', unit: '秒' },
      { kind: 'num', path: 'part2.timeliness.syncedPercent', label: '超时但按时同步了进度，得', unit: '%' },
      { kind: 'num', path: 'part2.timeliness.upstreamPercent', label: '依赖上游 / 研发、自己解决不了，但按时同步了进度，得', unit: '%' }
    ]
  },
  {
    title: '第二项（对公群技术售后）· 问题闭环率', desc: '闭环率 = 各问题计分之和 ÷ 问题数：自己解决算 1（客户确认，或 24 小时内没再追问）；没解决但交接了，按下面的计分（交接人那一份按交接情况算，交接情况由 AI 判断）；转成运维平台工单并告诉了客户的，建单视为有效交接（后续处理算第三项）；没解决、没交接算 0。判断不了的问题不算。闭环率在两点之间线性折算，低于最后一点得最后一点的分。',
    fields: [
      { kind: 'num', path: 'part2.closureRule.handedFull', label: '没解决但交接完整，算', unit: '个', step: 0.1 },
      { kind: 'num', path: 'part2.closureRule.ticketed', label: '转成运维平台工单并告诉了客户，算', unit: '个', step: 0.1 },
      { kind: 'num', path: 'part2.closureRule.handedPart', label: '有交接但不完整，算', unit: '个', step: 0.1 },
      { kind: 'tiers', path: 'part2.closureRule.points', label: '闭环率计分点', cols: CLOSURE_POINT }
    ]
  },
  {
    title: '第二项（对公群技术售后）· 客户满意度和扣分', desc: '满意度起评满分，按投诉、抱怨逐次扣：群里 AI 标出、AI 判断能归到本人的直接计入，加上「绩效考核 → 录入」里手填的群外的。扣分项里，晾着客户由程序按消息时间算（客户说话后超过 1 / 2 小时没有任何员工回应），交接遗漏按 AI 判出的「没交接」扣在交接人；给错信息、违规话术人工录入。',
    fields: [
      { kind: 'num', path: 'part2.satisfaction.complaint', label: '有效投诉每次扣', unit: '分' },
      { kind: 'num', path: 'part2.satisfaction.mild', label: '轻度抱怨每次扣', unit: '分' },
      { kind: 'num', path: 'part2.satisfaction.praise', label: '点名表扬每次加', unit: '分' },
      { kind: 'num', path: 'part2.satisfaction.praiseCap', label: '表扬每月最多加', unit: '分' },
      { kind: 'num', path: 'part2.deduction.ignored1h', label: '晾着客户超过 1 小时每次扣', unit: '分' },
      { kind: 'num', path: 'part2.deduction.ignored2h', label: '超过 2 小时或因此被投诉每次扣', unit: '分' },
      { kind: 'num', path: 'part2.deduction.handoverMiss', label: '交接遗漏每次扣', unit: '分' },
      { kind: 'num', path: 'part2.deduction.wrongInfo', label: '给错信息造成损失每次扣', unit: '分' },
      { kind: 'num', path: 'part2.deduction.missedTicket', label: '应该建工单却没建、导致问题遗漏每次扣', unit: '分' },
      { kind: 'num', path: 'part2.deduction.violation', label: '违规话术 / 泄露信息扣', unit: '分' },
      { kind: 'num', path: 'part2.deduction.cap', label: '每月最多扣', unit: '分' }
    ]
  },
  {
    title: '第三项（工单处理）· 各小项分值', desc: '按运维平台工单中心里关单时间落在考核时段的已关工单算（和运维平台 KPI / 排行榜口径一致：日常单、取消后强制关闭的不算），按关单时的处理人算；中途转交的转出人和最终处理人各记 0.5 单，部门负责人派单不算转交。运维平台的地址和凭证在「数据源与 AI → 运维平台」。',
    sum: { paths: ['part3.weights.volume', 'part3.weights.sla', 'part3.weights.firstPass'], target: 100 },
    fields: [
      { kind: 'num', path: 'part3.weights.volume', label: '工单处理量', unit: '分' },
      { kind: 'num', path: 'part3.weights.sla', label: 'SLA 达成率（得分 = 达成率 × 分值）', unit: '分' },
      { kind: 'num', path: 'part3.weights.firstPass', label: '一次验收通过率（得分 = 通过率 × 分值）', unit: '分' }
    ]
  },
  {
    title: '第三项（工单处理）· 处理量', desc: '处理量 = 各工单的优先级权重 × 客群权重 × 份数之和，和团队平均（本期有已关工单的人）比：达到平均得下面的比例，平均 × 满分倍数得满分，中间线性；低于平均按「实际 ÷ 平均 × 比例」。不设额外加分。',
    fields: [
      { kind: 'num', path: 'part3.priority.P0', label: 'P0 工单算', unit: '单', step: 0.5 },
      { kind: 'num', path: 'part3.priority.P1', label: 'P1 工单算', unit: '单', step: 0.5 },
      { kind: 'num', path: 'part3.priority.P2', label: 'P2 工单算', unit: '单', step: 0.5 },
      { kind: 'num', path: 'part3.priority.P3', label: 'P3 工单算', unit: '单', step: 0.5 },
      { kind: 'num', path: 'part3.customer', label: '客户问题（外部客户 / 重要客户）再乘', unit: '倍', step: 0.1 },
      { kind: 'num', path: 'part3.volume.avgPercent', label: '刚好等于团队平均时得', unit: '%' },
      { kind: 'num', path: 'part3.volume.fullRatio', label: '达到团队平均几倍得满分', unit: '倍', step: 0.05 }
    ]
  },
  {
    title: '第三项（工单处理）· 工单少的处理和扣分', desc: '当期已关工单 0 张：第三项不计分，权重平均分给第一、二项；1 张到下面的张数：照常计分，但最高按下面的分计（扣分在之后扣）；更多的按实际得分。超过 SLA 且处理人期间一条进度都没写（只写「处理中」「收到」不算）的工单自动扣分，其余两项在「录入」里填。',
    fields: [
      { kind: 'num', path: 'part3.tickets.lowMax', label: '已关工单不超过几张算「工单少」', unit: '张' },
      { kind: 'num', path: 'part3.tickets.lowCap', label: '工单少时第三项最高按', unit: '分' },
      { kind: 'num', path: 'part3.deduction.overdueNoUpdate', label: '超过 SLA 且期间没有进度更新每次扣', unit: '分' },
      { kind: 'num', path: 'part3.deduction.delayLoss', label: 'P0 / P1 延误造成客户损失或投诉每次扣', unit: '分' },
      { kind: 'num', path: 'part3.deduction.evasive', label: '为规避考核随意转交、取消工单每次扣', unit: '分' },
      { kind: 'num', path: 'part3.deduction.cap', label: '每月最多扣', unit: '分' }
    ]
  }
]

interface RulesResp { rules: Obj; isDefault: boolean; updatedAt: number; updatedBy: string; template: 'cs' | 'tech'; defaults: Obj }

/** 一行一个的列表（日期等）：边打边存文字，离开输入框时才拆成数组，免得回车换行被吃掉 */
const ListInput: React.FC<{ value: string[]; placeholder?: string; onChange: (v: string[]) => void }> = ({ value, placeholder, onChange }) => {
  const [text, setText] = useState(value.join('\n'))
  useEffect(() => { setText(value.join('\n')) }, [value.join('\n')])
  return (
    <TextArea value={text} placeholder={placeholder} autosize={{ minRows: 2, maxRows: 8 }} style={{ width: 220 }}
      onChange={setText} onBlur={() => onChange(text.split(/[\s,，、]+/).map((x) => x.trim()).filter(Boolean))} />
  )
}

/** 设置 → 考核规则：按部门模板（客服部 / 技术支持部）生成表单 */
const KpiRulesTab: React.FC = () => {
  const { dept } = useAuth()
  const [data, setData] = useState<RulesResp | null>(null)
  const [rules, setRules] = useState<Obj | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!dept) return
    api<RulesResp>('/api/kpi/rules', { query: { dept: dept.code } })
      .then((d) => { setData(d); setRules(d.rules) })
      .catch((err) => Toast.error((err as Error).message))
  }, [dept])

  if (!dept) return null
  if (!data || !rules) return <div style={{ padding: 48, textAlign: 'center' }}><Spin /></div>

  const schema = data.template === 'tech' ? TECH_SCHEMA : CS_SCHEMA
  const dirty = JSON.stringify(rules) !== JSON.stringify(data.rules)
  const upd = (path: string, v: unknown): void => setRules((r) => (r ? set(r, path, v) : r))

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      const d = await api<RulesResp>('/api/kpi/rules', { method: 'PUT', body: rules, query: { dept: dept.code } })
      setData(d)
      setRules(d.rules)
      Toast.success('考核规则已保存，重新生成报表后生效')
    } catch (err) {
      Toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }
  const reset = async (): Promise<void> => {
    try {
      const d = await api<RulesResp>('/api/kpi/rules/reset', { body: {}, query: { dept: dept.code } })
      setData(d)
      setRules(d.rules)
      Toast.success('已恢复默认规则')
    } catch (err) {
      Toast.error((err as Error).message)
    }
  }

  const renderField = (f: Field): React.ReactNode => {
    if (f.kind === 'num') {
      return (
        <div key={f.path} className="rule-row">
          <span>{f.label}{f.hint && <em>{f.hint}</em>}</span>
          <InputNumber value={get(rules, f.path)} step={f.step ?? 1} onChange={(v) => upd(f.path, v === '' ? 0 : Number(v))} suffix={f.unit} style={{ width: 140 }} />
        </div>
      )
    }
    if (f.kind === 'list') {
      return (
        <div key={f.path} className="rule-row" style={{ alignItems: 'flex-start' }}>
          <span>{f.label}{f.hint && <em>{f.hint}</em>}</span>
          <ListInput value={(get(rules, f.path) as string[]) || []} placeholder={f.placeholder} onChange={(v) => upd(f.path, v)} />
        </div>
      )
    }
    if (f.kind === 'bool') {
      return (
        <div key={f.path} className="rule-row">
          <span>{f.label}{f.hint && <em>{f.hint}</em>}</span>
          <Switch checked={!!get(rules, f.path)} onChange={(v) => upd(f.path, v)} />
        </div>
      )
    }
    const list: Obj[] = get(rules, f.path) || []
    return (
      <div key={f.path} className="rule-tiers">
        <div className="rule-tiers-title">{f.label}</div>
        {list.map((row, i) => (
          <div key={i} className="rule-tier-row">
            {f.cols.map((c) => c.text
              ? <Input key={c.key} value={row[c.key]} onChange={(v) => upd(f.path, list.map((x, j) => (j === i ? { ...x, [c.key]: v } : x)))} prefix={c.label} style={{ width: 150 }} />
              : <InputNumber key={c.key} value={row[c.key]} step={c.step ?? 1} prefix={c.label} suffix={c.unit}
                  onChange={(v) => upd(f.path, list.map((x, j) => (j === i ? { ...x, [c.key]: v === '' ? 0 : Number(v) } : x)))} style={{ width: 220 }} />)}
            <Button icon={<IconDelete />} theme="borderless" type="tertiary" onClick={() => upd(f.path, list.filter((_, j) => j !== i))} />
          </div>
        ))}
        <Button icon={<IconPlus />} theme="borderless" size="small"
          onClick={() => upd(f.path, [...list, Object.fromEntries(f.cols.map((c) => [c.key, c.text ? '' : 0]))])}>加一档</Button>
      </div>
    )
  }

  return (
    <div className="stack">
      <div className="notice" style={{ marginTop: 0 }}>
        {data.template === 'tech' ? '技术支持部绩效考核标准（2026-11-26）' : '客服部考核规则，默认值和原桌面版一样'}。
        改了只影响本部门，保存后重新生成报表才生效；已经生成的历史报表按当时的规则存着，不会变。
      </div>
      {schema.map((sec) => {
        let sumInfo: React.ReactNode = null
        if (sec.sum) {
          const sum = Math.round(sec.sum.paths.reduce((s, p) => s + (Number(get(rules, p)) || 0), 0) * 100) / 100
          const target = typeof sec.sum.target === 'number' ? sec.sum.target : Number(get(rules, sec.sum.target)) || 0
          sumInfo = <span className={`pill-tag ${Math.abs(sum - target) < 0.01 ? 'success' : 'danger'}`}>合计 {sum} / {target}</span>
        }
        return (
          <div key={sec.title} className="panel">
            <div className="panel-head">
              <div className="panel-title" style={{ margin: 0 }}>{sec.title}</div>
              {sumInfo}
            </div>
            {sec.desc && <div className="panel-desc">{sec.desc}</div>}
            <div className="rule-fields">{sec.fields.map(renderField)}</div>
          </div>
        )
      })}
      <div className="form-actions" style={{ marginTop: 0 }}>
        <Button theme="solid" loading={saving} disabled={!dirty} onClick={() => void save()}>保存</Button>
        <Button disabled={!dirty} onClick={() => setRules(data.rules)}>撤销改动</Button>
        <Popconfirm title="恢复默认规则？" content="会删掉本部门改过的规则，恢复成和原桌面版一样的默认值。" onConfirm={() => void reset()}>
          <Button type="danger" disabled={data.isDefault}>恢复默认</Button>
        </Popconfirm>
        <span className="footnote" style={{ marginLeft: 'auto' }}>
          {data.isDefault ? '现在用的是默认规则' : `最近修改：${fmtTime(data.updatedAt)} · ${data.updatedBy}`}
        </span>
      </div>
    </div>
  )
}

export default KpiRulesTab
