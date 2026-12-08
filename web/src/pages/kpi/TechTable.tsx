import React from 'react'
import { Button, Table, Tooltip } from '@douyinfe/semi-ui'
import { fmt2, fmtSec, KpiGrade, pct, weighted, type AdjustField, type KpiItem, type TechResult } from './types'
import type { ExemptTarget } from './ExemptModal'
import { fmtTime } from '../../utils'

type OnAdjust = (r: TechResult, field: AdjustField) => void

/** 主管改过的分：标「已调整」，原系统分小字保留，悬停看理由、修改人、时间；能改的显示「改分」 */
const Adj: React.FC<{ r: TechResult; field: AdjustField; onAdjust?: OnAdjust }> = ({ r, field, onAdjust }) => {
  const a = r.adjust?.[field]
  return (
    <>
      {a && (
        <Tooltip content={<div style={{ maxWidth: 320 }}>原系统分 {a.system}<br />理由：{a.reason}<br />{a.by} · {fmtTime(a.at).slice(0, 16)}</div>}>
          <span className="pill-tag warning">已调整 · 原 {a.system}</span>
        </Tooltip>
      )}
      {onAdjust && <a className="copyable-name kpi-adjust" onClick={() => onAdjust(r, field)}>改分</a>}
    </>
  )
}

const P1_NAMES: Record<string, string> = { sessions: '接待量', firstResp: '首次响应', avgResp: '平均响应', satisfaction: '客户满意度', aiQuality: 'AI 对话质量', replyRate: '人工回复率' }
const P2_NAMES: Record<string, string> = { solved: '解决问题数', firstResp: '首次响应', avgResp: '平均响应', timeliness: '处理时效', closure: '问题闭环率', satisfaction: '客户满意度' }
const P3_NAMES: Record<string, string> = { volume: '工单处理量', sla: 'SLA 达成率', firstPass: '一次验收通过率' }

const Items: React.FC<{ items: Record<string, KpiItem>; names: Record<string, string> }> = ({ items, names }) => (
  <div className="kpi-items">
    {Object.entries(items).map(([k, it]) => (
      <span key={k} className={it.score === null ? 'na' : ''}>
        {names[k]} <b>{it.score === null ? '不计' : it.score}</b>/{it.full}
      </span>
    ))}
  </div>
)

/** 大项得分那一行：得分 + 封顶 / 加扣分说明（旧报表另有每项等级） */
const PartHead: React.FC<{ score: number; grade?: string; coeff?: number; capped?: boolean; capText?: string; extra?: React.ReactNode; adj?: React.ReactNode; w?: number }> = ({ score, grade, coeff, capped, capText, extra, adj, w }) => (
  <div className="kpi-part-head">
    <b className="kpi-total" style={{ fontSize: 18 }}>{score}</b>
    {w != null && w > 0 && (
      <Tooltip content={`这一项 ${score} 分 × 权重 ${w}% = 计入总 KPI ${fmt2(weighted(score, w)!)} 分`}>
        <span className="kpi-weighted">× {w}% = <b>{fmt2(weighted(score, w)!)}</b></span>
      </Tooltip>
    )}
    {grade && <KpiGrade grade={grade} coeff={coeff} />}
    {capped && <Tooltip content={capText}><span className="pill-tag muted">封顶</span></Tooltip>}
    {adj}
    {extra}
  </div>
)

const noData = (text: string): React.ReactNode => <span className="form-hint" style={{ margin: 0 }}>{text}</span>

/** 技术支持部结果表：第一项 · 客服接待、第二项 · 对公群、第三项 · 工单处理、主管评分 → 总 KPI、绩效工资系数 */
const TechTable: React.FC<{
  results: TechResult[]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rules: any
  onExempt?: (t: ExemptTarget) => void
  onManual?: (r: TechResult) => void
  /** 主管改分（只有按新标准生成的报表能改） */
  onAdjust?: OnAdjust
}> = ({ results, rules, onExempt, onManual, onAdjust }) => {
  const T = rules.total
  // 2026-11-26 标准以前生成的报表：两大项 + 10 分制主管评分，没有第三项和系数
  const legacy = !results.some((r) => r.weights)
  const adj = legacy ? undefined : onAdjust
  const SS = rules.smallSample || { p1MinSessions: 10, p2MinIssues: 3, cap: 85 }
  const ND = rules.noData?.score ?? 80
  const P3T = rules.part3?.tickets || { lowMax: 3, lowCap: 80 }
  const columns = [
    { title: '#', key: 'rank', width: 48, render: (_: unknown, __: unknown, i: number) => <span className="kpi-rank">{i + 1}</span> },
    {
      title: '客服', dataIndex: 'name', width: 140,
      render: (v: string, r: TechResult) => (
        <div>
          <b style={{ fontWeight: 600 }}>{v}</b>
          {r.star && <span className="pill-tag success" style={{ marginLeft: 6 }}>卓越之星</span>}
          {!r.star && r.starEligible && <Tooltip content="满足卓越之星条件，主管在「录入」里提名后报 CEO 确认"><span className="pill-tag warning" style={{ marginLeft: 6 }}>可提名</span></Tooltip>}
          <div className="kpi-cell-sub">{r.shiftLabel}</div>
        </div>
      )
    },
    {
      title: `第一项 · 客服接待 ${T.part1Weight}%`, key: 'p1',
      render: (_: unknown, r: TechResult) => {
        const p = r.p1
        if (!p) {
          if (legacy) return noData('本期没有网页接待，不考核')
          return <div className="kpi-part"><PartHead score={r.p1Used ?? ND} w={r.weights?.p1} adj={<Adj r={r} field="p1" onAdjust={adj} />} />{noData(`本期没有网页接待，按 ${ND} 分计`)}</div>
        }
        return (
          <div className="kpi-part">
            <PartHead score={r.p1Used ?? p.score} w={r.weights?.p1} grade={p.grade} coeff={p.coeff} capped={p.capped} capText={`接待少于 ${SS.p1MinSessions} 次，最高按 ${SS.cap} 分计（扣分在之后扣）`}
              adj={!legacy && <Adj r={r} field="p1" onAdjust={adj} />}
              extra={<>
                {p.transitionApplied && <Tooltip content="AI 对话质量没有数据，按过渡期把它的分值加给接待量 / 满意度 / 响应速度"><span className="pill-tag muted">过渡期</span></Tooltip>}
                {(p.bonus > 0 || p.deduction > 0) && <span className="kpi-cell-sub">{p.bonus ? `加 ${p.bonus}` : ''}{p.deduction ? ` 扣 ${p.deduction}` : ''}</span>}
              </>} />
            <div className="kpi-cell-sub">
              接待 {p.sessionCnt}（团队 {p.teamAvgCnt}）· {p.respNoData ? '没有回复记录' : `首响 ${fmtSec(p.avgResponseSec)} 均响 ${fmtSec(p.avgReplySec)}`} ·{' '}
              {p.avgStar < 0 ? '无评价' : `${p.avgStar} 星 ${p.scoredCnt} 条`}{p.usedStar != null && p.usedStar !== p.avgStar ? `（按 ${p.usedStar} 算）` : ''}
              {p.badReviewDeducted ? `（已剔除差评 ${p.badReviewDeducted} 条）` : ''} · 回复率 {pct(p.replyRate)}
              {p.aiAvgScore != null ? ` · AI ${p.aiAvgScore}（${p.aiScoredCount} 个）` : ''}
              {onExempt && (
                <div style={{ marginTop: 2 }}>
                  <Tooltip content="看客户评价明细（低星在前），申诉核实的差评可以剔除，剔除后满意度重算">
                    <a className="kpi-link" onClick={() => onExempt({ kind: 'bad_review', sysUserId: r.sysUserId, name: r.name })}>剔除差评</a>
                  </Tooltip>
                  {' · '}
                  <Tooltip content="看客户说过话但人工没回的会话，复核后不该扣的可以剔除，剔除后回复率重算">
                    <a className="kpi-link" onClick={() => onExempt({ kind: 'reply', sysUserId: r.sysUserId, name: r.name })}>剔除未回复</a>
                  </Tooltip>
                </div>
              )}
            </div>
            <Items items={p.items} names={P1_NAMES} />
          </div>
        )
      }
    },
    {
      title: `第二项 · 对公群 ${T.part2Weight}%`, key: 'p2', width: 300,
      render: (_: unknown, r: TechResult) => {
        const p = r.p2
        if (!p) {
          if (legacy) return noData('本期没有处理对公群问题，不考核（总分按第一项折算）')
          return <div className="kpi-part"><PartHead score={r.p2Used ?? ND} w={r.weights?.p2} adj={<Adj r={r} field="p2" onAdjust={adj} />} />{noData(`本期没有处理对公群问题，按 ${ND} 分计`)}</div>
        }
        return (
          <div className="kpi-part">
            <PartHead score={r.p2Used ?? p.score} w={r.weights?.p2} grade={p.grade} coeff={p.coeff} capped={p.capped} capText={`群问题少于 ${SS.p2MinIssues} 个，最高按 ${SS.cap} 分计（扣分在之后扣）`}
              adj={!legacy && <Adj r={r} field="p2" onAdjust={adj} />}
              extra={(p.bonus > 0 || p.praise > 0 || p.deduction > 0) && <span className="kpi-cell-sub">{p.bonus ? `加 ${p.bonus}` : ''}{p.praise ? ` 表扬 +${p.praise}` : ''}{p.deduction ? ` 扣 ${p.deduction}` : ''}</span>} />
            {p.source === 'ai'
              ? <div className="kpi-cell-sub">
                  群问题 {p.threadCnt}{p.weightedCnt != null && p.weightedCnt !== p.threadCnt ? `（难度加权 ${p.weightedCnt}）` : ''}，{p.roomCnt} 个群，团队 {p.teamAvgCnt} · 首响 {fmtSec(p.avgFirstSec)} 均响 {fmtSec(p.avgReplySec)}<br />
                  解决 {p.resolvedCnt} · 未解决 {p.unresolvedCnt}{p.ticketedCnt ? ` · 转工单 ${p.ticketedCnt}` : ''}{p.handedCnt ? ` · 没解决交接 ${p.handedCnt}` : ''}{p.handedOutCnt ? ` · 交接出去 ${p.handedOutCnt}` : ''} · 判断不了 {p.unknownCnt} · 闭环 {p.closureRate == null ? '—' : `${p.closureRate}%`}
                  {p.avgResolveSec != null ? ` · 平均处理 ${fmtSec(p.avgResolveSec)}` : ''}
                  {p.feedback && (p.feedback.complaint || p.feedback.mild || p.feedback.praise)
                    ? <><br />群里的：投诉 {p.feedback.complaint} · 抱怨 {p.feedback.mild} · 表扬 {p.feedback.praise}</> : null}
                  {p.autoIgnored1h || p.autoIgnored2h || p.autoHandoverMiss
                    ? <><br />自动扣分：晾着客户 1 小时 {p.autoIgnored1h || 0} 次 · 2 小时 {p.autoIgnored2h || 0} 次{p.autoHandoverMiss ? ` · 交接遗漏 ${p.autoHandoverMiss} 次` : ''}</> : null}
                </div>
              : <div className="kpi-cell-sub">群会话 {p.threadCnt}（{p.roomCnt} 个群，团队 {p.teamAvgCnt}，旧报表：按时间切段算的）· 首响 {fmtSec(p.avgFirstSec)}</div>}
            <Items items={p.items} names={P2_NAMES} />
          </div>
        )
      }
    },
    ...(legacy ? [] : [{
      title: `第三项 · 工单 ${T.part3Weight}%`, key: 'p3', width: 240,
      render: (_: unknown, r: TechResult) => {
        const p = r.p3
        if (!p) return noData(`本期没有已关工单，第三项不计分（${T.part3Weight}% 平均分给第一、二项）`)
        const prio = ['P0', 'P1', 'P2', 'P3'].filter((k) => p.byPriority[k]).map((k) => `${k} ${p.byPriority[k]}`).join(' · ')
        return (
          <div className="kpi-part">
            <PartHead score={r.p3Used ?? p.score} w={r.weights?.p3} capped={p.capped} capText={`当期已关工单 ${p.ticketCnt} 张（${P3T.lowMax} 张及以下），最高按 ${P3T.lowCap} 分计（扣分在之后扣）`}
              adj={<Adj r={r} field="p3" onAdjust={adj} />}
              extra={p.deduction > 0 && <span className="kpi-cell-sub">扣 {p.deduction}</span>} />
            <div className="kpi-cell-sub">
              已关 {p.ticketCnt} 张{p.transferredOutCnt ? `（转出 ${p.transferredOutCnt} 张各记 0.5）` : ''} · 加权 {p.weightedCnt}（团队 {p.teamAvgCnt}）<br />
              {prio}{p.customerCnt ? ` · 客户问题 ${p.customerCnt}` : ''}<br />
              SLA {p.slaTotal ? `${p.slaMet}/${p.slaTotal}` : '—'} · 一次通过 {p.submitCnt ? `${p.passCnt}/${p.submitCnt}` : '—'}
              {p.overdueNoUpdate.length ? <><br />超时没更新进度：{p.overdueNoUpdate.join('、')}</> : null}
            </div>
            <Items items={p.items} names={P3_NAMES} />
          </div>
        )
      }
    }]),
    {
      title: `主管评分 ${T.supervisorMax}`, key: 'sup', width: 130,
      render: (_: unknown, r: TechResult) => (
        <div>
          <Tooltip content={r.supervisorNote || (r.supervisorDefaulted ? '还没录入，按默认分' : '没写评语')}>
            <b style={{ color: r.supervisorDefaulted && !r.adjust?.supervisor ? 'var(--app-text-3)' : 'var(--app-text-1)' }}>{r.supervisorScore}{r.supervisorDefaulted && !r.adjust?.supervisor ? ' 默认' : ''}</b>
          </Tooltip>
          {!legacy && <div className="kpi-part-head" style={{ marginTop: 2 }}><Adj r={r} field="supervisor" onAdjust={adj} /></div>}
          {r.attendanceScore != null && <div className="kpi-cell-sub">出勤 {r.attendanceScore} · 协作 {r.collabScore}</div>}
          {onManual && <div><Button size="small" theme="borderless" onClick={() => onManual(r)}>录入</Button></div>}
        </div>
      )
    },
    {
      title: legacy ? '总 KPI' : '总 KPI · 系数', dataIndex: 'finalScore', width: 150,
      render: (v: number, r: TechResult) => (
        <div>
          <b className="kpi-total">{v}</b>
          {!legacy && <div className="kpi-part-head" style={{ marginTop: 2 }}><Adj r={r} field="total" onAdjust={adj} /></div>}
          {r.coeff != null && (
            <Tooltip content={r.violationCapped ? `有违规话术 / 泄露信息，当月最高 ${r.coeff}%` : '绩效工资系数（以月度绩效考核表为准）'}>
              <div className="kpi-cell-sub">系数 {r.coeff}%{r.violationCapped ? '（违规封顶）' : ''}</div>
            </Tooltip>
          )}
          {r.weights && (
            <Tooltip content={r.adjust?.total ? `总 KPI 主管改过，按改的 ${v} 分；按各项算是 ${r.adjust.total.system}` : '总 KPI = 各项得分 × 权重 + 主管评分'}>
              <div className="kpi-sum">
                <div><span>第一项</span>{fmt2(weighted(r.p1Used, r.weights.p1)!)}</div>
                <div><span>第二项</span>{fmt2(weighted(r.p2Used, r.weights.p2)!)}</div>
                <div><span>第三项</span>{r.weights.p3 ? fmt2(weighted(r.p3Used, r.weights.p3)!) : '不计'}</div>
                <div><span>主管评分</span>{fmt2(r.supervisorScore)}</div>
                <div className="kpi-sum-total">
                  <span>合计</span>
                  {fmt2((weighted(r.p1Used, r.weights.p1) || 0) + (weighted(r.p2Used, r.weights.p2) || 0) + (r.weights.p3 ? weighted(r.p3Used, r.weights.p3) || 0 : 0) + r.supervisorScore)}
                  {r.adjust?.total ? '（总分改过）' : ''}
                </div>
              </div>
            </Tooltip>
          )}
          {r.weights && r.weights.p3 === 0 && <div className="kpi-cell-sub">没有工单，按 {r.weights.p1}/{r.weights.p2} 折算</div>}
          {/* 分数都够了、只差协作分的，提醒一下主管（协作默认 6 分，人人都差这一条，不全列） */}
          {!!r.starMissing?.length && r.starMissing.every((m) => m.includes('协作')) && <div className="kpi-cell-sub">分数够卓越之星，差协作与工作表现 ≥ {rules.star?.collabMin ?? 9}</div>}
        </div>
      )
    }
  ]
  return <Table rowKey="sysUserId" columns={columns} dataSource={results} pagination={false} size="middle" />
}

export default TechTable
