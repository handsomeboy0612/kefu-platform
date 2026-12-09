import React, { useCallback, useEffect, useState } from 'react'
import { Button, DatePicker, Input, InputNumber, Modal, Popconfirm, Radio, RadioGroup, Select, SideSheet, Spin, Table, Toast, Tooltip } from '@douyinfe/semi-ui'
import { IconSearch } from '@douyinfe/semi-icons'
import { api } from '../api'
import { useAuth } from '../auth'
import PageHeader from '../components/PageHeader'
import { fmtTime } from '../utils'
import { CorpTag, corpShort } from '../components/CorpTag'
import { scoreColor } from '../constants'
import SampleSheet from './IssueSamples'

interface Issue {
  id: number; day: string; roomName: string; summary: string; messageCount: number
  /** 群属于哪个企业（云雾 / 涟溯…）；没同步到是空 */
  corpName: string
  handlerUserId: string; handlerName: string; handlerMember: string; counted: boolean; handlerReason: string
  status: string; evidence: string; difficulty: number; syncGapSec: number | null
  firstCustomerAt: number; firstReplySec: number | null; resolveSec: number | null
  /** 我方没人回复、按问题里被 @ 的本部门的人算的 */
  atAssigned: boolean; ownerSysUserId: number
  ignoredOff: boolean; ignored1h: number; ignored2h: number
  difficultyAi: number; difficultyMarked: boolean; difficultyText: string
  handedFromUserId: string; handedFromName: string; handover: '' | 'full' | 'part' | 'none'; upstream: boolean; feedbackCount: number
  /** AI 判的处理人 / 状态（主管复核改过时和上面不一样） */
  aiHandlerName: string; aiStatus: string
  /** AI 置信度 0~1；提示词 issue-v9 以前分析的是 null */
  confidence: number | null
  needsReview: boolean
  correction: { by: string; at: number; reason: string; handlerChanged: boolean; statusChanged: boolean } | null
}
interface CorrLog { action: string; beforeHandler: string; beforeStatus: string; afterHandler: string; afterStatus: string; reason: string; by: string; at: number }
/** AI 标出的客户反馈（投诉 / 抱怨 / 表扬） */
export interface Fb {
  msgId: string; issueId: number; roomName: string; corpName?: string; day: string; at: number; quote: string; reason: string
  kind: string; kindText: string; aiKind: string; ownFault: boolean; targetUserId: string; targetName: string; targetCounted: boolean
  counted: boolean
}
interface Person { name: string; sysUserId: number; issues: number; weighted: number; resolved: number; unresolved: number; handed: number; handedOut: number; unknown: number; closureRate: number | null; avgFirstSec: number | null; avgResolveSec: number | null }
interface ListResp {
  total: number; list: Issue[]; summary: Person[]
  counts: { all: number; others: number; nobody: number; atAssigned: number; reviewTodo: number; lowConfidence: number; noConfidence: number; corrected: number }
  reviewThreshold: number
  feedbackCounted: number
  analysis: { progress: { rooms: number; roomsDone: number; calls: number; failed: number } | null; ok: number; failed: number; tokens: number; lastAt: number; failures: Array<{ room_id: string; day: string; error: string }> }
  handlers: Array<{ sysUserId: number; name: string }>
}
interface Detail {
  issue: Issue & { helpers: string[]; resolvedMsgId: string; avgReplySec: number | null; score: number | null; scoreParts: Record<string, number | null> | null; breakdown: Breakdown | null }
  /** quote：refer = 机器人给了被引用消息编号；zh / en = 内容带企业微信引用前缀 */
  messages: Array<{ id: string; senderType: string; senderName: string; content: string; sendTime: number; isResolved: boolean; feedbackKind: string; quote?: string }>
  feedback: Fb[]
  scoreLogs?: ScoreLog[]
  correctionLogs?: CorrLog[]
  handlerOptions?: Array<{ userId: string; name: string; counted: boolean }>
  reviewThreshold?: number
}

const STATUS_TEXT: Record<string, string> = { resolved: '已解决', unresolved: '未解决', ticketed: '已转工单', unknown: '判断不了', handed: '交接完整', handed_part: '交接不完整' }
const STATUS_CLASS: Record<string, string> = { resolved: 'success', unresolved: 'danger', ticketed: 'warning', unknown: 'muted', handed: 'muted', handed_part: 'muted' }
const HANDOVER_TEXT: Record<string, string> = { full: '交接完整', part: '交接不完整', none: '没交接' }
const FB_KIND: Record<string, string> = { complaint: '有效投诉', mild: '轻度抱怨', praise: '点名表扬' }
const FB_CLASS: Record<string, string> = { complaint: 'danger', mild: 'muted', praise: 'success' }

/** 一条 AI 标出的客户反馈：按 AI 的判断，能归到本人的计入第二项满意度（投诉 −5、抱怨 −2、表扬 +1） */
export const FeedbackRow: React.FC<{ f: Fb; onOpen?: (issueId: number) => void }> = ({ f, onOpen }) => (
  <div className="fb-row">
    <div className="fb-main">
      <span className={`pill-tag ${FB_CLASS[f.kind] || 'muted'}`}>{FB_KIND[f.kind] || f.kind}</span>
      <span className="fb-quote">「{f.quote}」</span>
      <div className="kpi-cell-sub">
        {fmtTime(f.at).slice(5)} · <CorpTag name={f.corpName} />{f.roomName} · 针对 {f.targetName.replace(/^.*[-－—]/, '')}{!f.targetCounted && '（不计入）'}
        {f.kind !== 'praise' && <> · AI：{f.ownFault ? '能归到本人' : '上游 / 价格 / 政策等原因'}</>}
        {f.reason ? ` · ${f.reason}` : ''}
        {onOpen && <> · <a className="copyable-name" onClick={() => onOpen(f.issueId)}>看聊天记录</a></>}
      </div>
    </div>
    <div className="fb-actions">
      <span className={`pill-tag ${f.counted ? (f.kind === 'praise' ? 'success' : 'danger') : 'muted'}`}>{f.counted ? '计入' : '不计入'}</span>
    </div>
  </div>
)

/** 评分明细：像网页会话的 AI 质检那样，一项项列出得分和扣分原因；主管可以逐项改分 */
interface BdItem {
  key: string; name: string; full: number; score: number | null; value: string; rule: string
  adjusted?: { system: number | null; reason: string; by: string; at: number }
}
interface Breakdown {
  items: BdItem[]
  deductions: Array<{ name: string; points: number; detail: string }>
  score: number | null
}
interface ScoreLog { item: string; itemName: string; action: string; full: number; system: number | null; before: number | null; after: number | null; reason: string; by: string; at: number }

/** 改评分明细里的一项：填改后分数和理由，或恢复系统分；下面列这个问题的改分记录 */
const ItemAdjustModal: React.FC<{ deptCode: string; issueId: number; item: BdItem | null; logs: ScoreLog[]; onClose: (changed: boolean) => void }> = ({ deptCode, issueId, item, logs, onClose }) => {
  const [score, setScore] = useState<number | undefined>(undefined)
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (!item) return
    setScore(item.adjusted ? item.score ?? undefined : undefined)
    setReason(item.adjusted?.reason || '')
  }, [item])
  if (!item) return null
  const system = item.adjusted ? item.adjusted.system : item.score
  const send = async (clear: boolean): Promise<void> => {
    if (!clear) {
      if (score === undefined || Number.isNaN(score)) { Toast.warning('填改后的分数'); return }
      if (reason.trim().length < 2) { Toast.warning('写一下改分的理由'); return }
    }
    setSaving(true)
    try {
      await api(`/api/issues/${issueId}/score`, { method: 'PUT', query: { dept: deptCode }, body: { item: item.key, score: clear ? null : score, reason: clear ? '' : reason.trim() } })
      Toast.success(clear ? '已恢复系统分' : '已改分')
      onClose(true)
    } catch (err) {
      Toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }
  const mine = logs.filter((l) => l.item === item.key)
  return (
    <Modal
      title={`改分 · ${item.name}`}
      visible
      width={520}
      onCancel={() => onClose(false)}
      footer={
        <>
          {item.adjusted && (
            <Popconfirm title="恢复系统分？" content={`恢复成系统算的${system == null ? '「不算」' : ` ${system} 分`}，改分记录会保留。`} onConfirm={() => void send(true)}>
              <Button type="danger" theme="borderless" style={{ marginRight: 'auto' }}>恢复系统分</Button>
            </Popconfirm>
          )}
          <Button onClick={() => onClose(false)}>取消</Button>
          <Button theme="solid" loading={saving} onClick={() => void send(false)}>保存</Button>
        </>
      }
    >
      <div className="stack" style={{ gap: 12, paddingBottom: 8 }}>
        <div className="form-hint" style={{ margin: 0 }}>
          {item.value}（{item.rule}）。系统分 <b>{system == null ? '不算' : `${system} / ${item.full}`}</b>{item.adjusted ? `，现在是改过的 ${item.score}` : ''}。
          改的分算进处理人的第二项（{item.key === 'closure' ? '闭环率按改后的计分算' : `${item.name}按改后的分平均`}），会话记录里的单题分也跟着变；绩效报表要重新生成才会算进去。
        </div>
        <div className="manual-row">
          <span>改后分数<em>0 ~ {item.full}</em></span>
          <InputNumber min={0} max={item.full} step={0.5} value={score} onChange={(v) => setScore(v === '' ? undefined : Number(v))} style={{ width: 120 }} suffix="分" />
        </div>
        <Input placeholder="理由（必填，写清楚为什么改）" value={reason} onChange={setReason} maxLength={500} />
        {mine.length > 0 && (
          <div>
            <div className="manual-title">这一项的改分记录</div>
            {mine.map((l, k) => (
              <div key={k} className="kpi-cell-sub" style={{ padding: '2px 0' }}>
                {fmtTime(l.at).slice(5, 16)} · {l.by}：{l.action === 'clear' ? `恢复系统分（${l.before ?? '不算'} → ${l.system ?? '不算'}）` : `${l.before ?? '不算'} → ${l.after}（系统分 ${l.system ?? '不算'}）`}
                {l.reason ? ` · ${l.reason}` : ''}
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  )
}

const BreakdownCard: React.FC<{ b: Breakdown; onEdit?: (i: BdItem) => void }> = ({ b, onEdit }) => (
  <div className="score-card">
    <div className="panel-head" style={{ marginBottom: 4 }}>
      <div className="panel-title" style={{ margin: 0, fontSize: 14 }}>评分明细（按「考核规则 → 第二项」算）</div>
      <b style={{ fontSize: 20, color: b.score == null ? undefined : scoreColor(b.score) }}>{b.score == null ? '—' : b.score}<span className="form-hint" style={{ margin: '0 0 0 4px' }}>单题分</span></b>
    </div>
    <table className="bd-table">
      <tbody>
        {b.items.map((i) => (
          <tr key={i.key}>
            <td className="bd-name">{i.name}</td>
            <td><div>{i.value}</div><div className="kpi-cell-sub">{i.rule}</div></td>
            <td className="bd-score">
              {i.score === null ? <span className="form-hint" style={{ margin: 0 }}>不算</span>
                : <b style={{ color: i.score < i.full ? '#9C3B26' : '#2F6B47' }}>{i.score}</b>}
              <span className="form-hint" style={{ margin: 0 }}> / {i.full}</span>
              {i.score !== null && i.score < i.full && <div className="kpi-cell-sub" style={{ color: '#9C3B26' }}>扣 {Math.round((i.full - i.score) * 10) / 10}</div>}
              {i.adjusted && (
                <Tooltip content={<div style={{ maxWidth: 300 }}>原系统分 {i.adjusted.system ?? '不算'}<br />理由：{i.adjusted.reason}<br />{i.adjusted.by} · {fmtTime(i.adjusted.at).slice(0, 16)}</div>}>
                  <div><span className="pill-tag warning">已调整 · 原 {i.adjusted.system ?? '不算'}</span></div>
                </Tooltip>
              )}
              {onEdit && <div><a className="copyable-name kpi-adjust" onClick={() => onEdit(i)}>改分</a></div>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    {b.deductions.length > 0 && (
      <>
        <div className="panel-title" style={{ margin: '8px 0 0', fontSize: 13 }}>另外计到人身上的（加在处理人的第二项里）</div>
        {b.deductions.map((d, k) => (
          <div key={k} className="bd-ded">
            <b style={{ color: d.points < 0 ? '#9C3B26' : '#2F6B47', minWidth: 44, display: 'inline-block' }}>{d.points > 0 ? `+${d.points}` : d.points}</b>
            <span>{d.name}</span>
            <span className="kpi-cell-sub" style={{ marginLeft: 8 }}>{d.detail}</span>
          </div>
        ))}
      </>
    )}
    <div className="footnote" style={{ margin: 0 }}>
      单题分 = 能算的几项得分合计 ÷ 这几项满分合计 × 100，只是参考。人的第二项还要看解决问题数（和团队平均比）、闭环率（全部问题平均后按曲线折算），满意度起评 10 分按投诉 / 抱怨扣，扣分项每月最多扣 15 分。
    </div>
  </div>
)

const pad = (n: number): string => String(n).padStart(2, '0')
const ymd = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const sec = (s: number | null): string => (s == null ? '—' : s < 60 ? `${s}秒` : s < 3600 ? `${Math.round(s / 60)}分钟` : `${Math.floor(s / 3600)}小时${Math.round((s % 3600) / 60)}分`)
const hms = (t: number): string => fmtTime(t).slice(5)

export const StatusPill: React.FC<{ s: string }> = ({ s }) => (
  <span className={`pill-tag ${STATUS_CLASS[s] || 'muted'}`}>{STATUS_TEXT[s] || s}</span>
)

const PART_NAMES: Record<string, string> = { firstResp: '首次响应', avgResp: '平均响应', timeliness: '处理时效', closure: '是否解决' }
/** 单题分的组成：第二项里能按单个问题算的几项，各自得该项分值的百分之几 */
export const ScoreParts: React.FC<{ parts: Record<string, number | null> | null | undefined }> = ({ parts }) => (
  <div style={{ lineHeight: 1.8 }}>
    <div>单题分 = 下面几项按「考核规则 → 第二项」的分值加权平均</div>
    {Object.entries(parts || {}).map(([k, v]) => <div key={k}>{PART_NAMES[k] || k}：{v == null ? '不算' : `${Math.round(v)}%`}</div>)}
    <div style={{ opacity: 0.75 }}>人的第二项还要看解决问题数、闭环率、满意度和扣分</div>
  </div>
)

const CORR_STATUS = ['resolved', 'unresolved', 'ticketed', 'unknown']
const ACTION_TEXT: Record<string, string> = { confirm: '确认 AI 判得对', save: '改了', clear: '恢复 AI 判断' }

/** 置信度小标签：低于门槛标红 */
export const ConfidencePill: React.FC<{ v: number | null; threshold: number }> = ({ v, threshold }) => (
  v == null
    ? <Tooltip content="这个问题是加置信度以前分析的，重新分析后才有"><span className="pill-tag muted">—</span></Tooltip>
    : <span className={`pill-tag ${v < threshold ? 'danger' : 'muted'}`}>{Math.round(v * 100)}%</span>
)

/**
 * 主管复核（工单 TK-20261204-0027）：AI 置信度低于门槛的进「待复核」。看完聊天记录：AI 判得对就点「AI 判得对」；
 * 不对就改处理人 / 状态并写理由。改的按问题第一条消息存，重新分析后也在；马上算进绩效第二项、会话记录。
 */
const ReviewCard: React.FC<{ deptCode: string; d: Detail; onDone: () => void }> = ({ deptCode, d, onDone }) => {
  const i = d.issue
  const [handler, setHandler] = useState<string>('__ai')
  const [status, setStatus] = useState<string>('__ai')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    setHandler(i.correction?.handlerChanged ? i.handlerUserId : '__ai')
    setStatus(i.correction?.statusChanged ? i.status : '__ai')
    setReason(i.correction?.reason || '')
  }, [i.id, i.correction, i.handlerUserId, i.status])
  const threshold = d.reviewThreshold ?? 0.7
  const send = async (action: 'confirm' | 'save' | 'clear'): Promise<void> => {
    const changed = handler !== '__ai' || status !== '__ai'
    if (action === 'save' && changed && reason.trim().length < 2) { Toast.warning('改处理人 / 状态要写理由'); return }
    setSaving(true)
    try {
      await api(`/api/issues/${i.id}/correct`, {
        method: 'PUT', query: { dept: deptCode },
        body: { action, handler: handler === '__ai' ? null : handler === '__none' ? '' : handler, status: status === '__ai' ? null : status, reason: reason.trim() }
      })
      Toast.success(action === 'clear' ? '已恢复 AI 判断' : action === 'confirm' || !changed ? '已标为复核过' : '已保存，绩效第二项、会话记录已按改后的算')
      onDone()
    } catch (err) {
      Toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }
  const opts = [
    { value: '__ai', label: `按 AI 判的（${i.aiHandlerName || '没人处理'}）` },
    { value: '__none', label: '没人处理' },
    ...(d.handlerOptions || []).map((o) => ({ value: o.userId, label: `${o.name}${o.counted ? '' : '（不计入）'}` }))
  ]
  const logs = d.correctionLogs || []
  return (
    <div className="score-card">
      <div className="panel-head" style={{ marginBottom: 4 }}>
        <div className="panel-title" style={{ margin: 0, fontSize: 14 }}>主管复核</div>
        <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span className="kpi-cell-sub">AI 置信度</span><ConfidencePill v={i.confidence} threshold={threshold} />
          {i.needsReview && <span className="pill-tag warning">待复核</span>}
          {i.correction && <span className="pill-tag success">已复核 · {i.correction.by}</span>}
        </span>
      </div>
      <div className="kpi-cell-sub" style={{ marginBottom: 8 }}>
        置信度低于 {Math.round(threshold * 100)}% 的进「待复核」。看完下面的聊天记录：AI 判得对点「AI 判得对」；不对就改处理人 / 状态并写理由，改的马上算进绩效第二项。
        {i.correction && (i.correction.handlerChanged || i.correction.statusChanged) && <> AI 原判：处理人 {i.aiHandlerName || '没人处理'}、状态 {STATUS_TEXT[i.aiStatus] || i.aiStatus}。</>}
      </div>
      <div className="manual-row">
        <div className="manual-label"><b>处理人</b></div>
        <div className="manual-ctl"><Select value={handler} onChange={(v) => setHandler(String(v))} optionList={opts} filter style={{ width: 260 }} /></div>
      </div>
      <div className="manual-row">
        <div className="manual-label"><b>状态</b></div>
        <div className="manual-ctl">
          <Select value={status} onChange={(v) => setStatus(String(v))} style={{ width: 260 }}
            optionList={[{ value: '__ai', label: `按 AI 判的（${STATUS_TEXT[i.aiStatus] || i.aiStatus}）` }, ...CORR_STATUS.map((s) => ({ value: s, label: STATUS_TEXT[s] }))]} />
        </div>
      </div>
      <div style={{ padding: '8px 0' }}>
        <Input placeholder="理由（改了处理人 / 状态必填）" value={reason} onChange={setReason} maxLength={500} />
      </div>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        {i.correction && (
          <Popconfirm title="恢复 AI 判断？" content="删掉复核结果，处理人和状态回到 AI 判的；置信度低的会回到待复核。记录会保留。" onConfirm={() => void send('clear')}>
            <Button type="danger" theme="borderless" disabled={saving}>恢复 AI 判断</Button>
          </Popconfirm>
        )}
        <Button loading={saving} onClick={() => void send('confirm')} disabled={handler !== '__ai' || status !== '__ai'}>AI 判得对</Button>
        <Button theme="solid" loading={saving} onClick={() => void send('save')} disabled={handler === '__ai' && status === '__ai'}>保存修改</Button>
      </div>
      {logs.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div className="manual-title">复核记录</div>
          {logs.map((l, k) => (
            <div key={k} className="kpi-cell-sub" style={{ padding: '2px 0' }}>
              {fmtTime(l.at).slice(5, 16)} · {l.by} · {ACTION_TEXT[l.action] || l.action}
              {l.action !== 'confirm' && (l.beforeHandler !== l.afterHandler || l.beforeStatus !== l.afterStatus)
                ? `：${l.beforeHandler !== l.afterHandler ? `处理人 ${l.beforeHandler} → ${l.afterHandler}` : ''}${l.beforeHandler !== l.afterHandler && l.beforeStatus !== l.afterStatus ? '，' : ''}${l.beforeStatus !== l.afterStatus ? `状态 ${STATUS_TEXT[l.beforeStatus] || l.beforeStatus} → ${STATUS_TEXT[l.afterStatus] || l.afterStatus}` : ''}`
                : ''}
              {l.reason ? ` · ${l.reason}` : ''}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** 群问题详情：AI 的判断、评分明细（主管可以逐项改分）、客户反馈、聊天记录 */
export const IssueDrawer: React.FC<{ deptCode: string; id: number | null; onClose: () => void; onChanged?: () => void }> = ({ deptCode, id, onClose, onChanged }) => {
  const [d, setD] = useState<Detail | null>(null)
  const [editing, setEditing] = useState<BdItem | null>(null)
  const load = useCallback(() => {
    if (!id) return
    api<Detail>(`/api/issues/${id}`, { query: { dept: deptCode } })
      .then(setD)
      .catch((e) => Toast.error((e as Error).message))
  }, [id, deptCode])
  useEffect(() => { setD(null); load() }, [load])

  const i = d?.issue
  return (
    <SideSheet title={i ? `${i.day} · ${i.roomName}${i.corpName ? `（${corpShort(i.corpName)}）` : ''}` : ''} visible={!!id} onCancel={onClose} width={680} bodyStyle={{ padding: 0 }}>
      {!d || !i ? <div style={{ padding: 40, textAlign: 'center' }}><Spin /></div> : (
        <>
          <div className="score-card">
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--app-blue)' }}>{i.summary}</div>
            <div className="detail-grid" style={{ padding: 0, border: 'none' }}>
              <div><span>处理人</span><b>{i.handlerName || '没人处理'}{i.correction?.handlerChanged && <em>（主管改的，AI 判 {i.aiHandlerName || '没人处理'}）</em>}{i.atAssigned && <em>（我方没人回复，按被 @ 的人算）</em>}{i.handlerName && !i.counted && <em>（不计入）</em>}</b></div>
              <div><span>状态</span><b><StatusPill s={i.status} />{i.correction?.statusChanged && <em>（主管改的，AI 判 {STATUS_TEXT[i.aiStatus] || i.aiStatus}）</em>}</b></div>
              <div><span>首响</span><b>{sec(i.firstReplySec)}</b></div>
              <div><span>平均响应</span><b>{sec(i.avgReplySec)}</b></div>
              <div>
                <span>处理时效</span>
                <b>{sec(i.resolveSec)}{i.resolveSec != null && i.resolveSec > 3600 && <em>（期间最长 {sec(i.syncGapSec)} 没同步进度）</em>}</b>
              </div>
              {/* 没有绩效考核的部门（渠道事业部）不算单题分 */}
              {i.scoreParts && (
                <div>
                  <span>单题分</span>
                  <Tooltip content={<ScoreParts parts={i.scoreParts} />}>
                    <b style={{ color: i.score == null ? undefined : scoreColor(i.score) }}>{i.score == null ? '—' : i.score}</b>
                  </Tooltip>
                </div>
              )}
              <div>
                <span>难度</span>
                <b>{i.difficultyText}</b>
              </div>
              <div><span>依赖上游</span><b>{i.upstream ? '是（超时但按时同步进度的，处理时效按满分算）' : '否'}</b></div>
              {i.handedFromName && <div style={{ gridColumn: '1 / -1' }}><span>交接</span><b>从 {i.handedFromName} 接手 · {HANDOVER_TEXT[i.handover] || '没交接'}<em>（{i.handover === 'full' ? '两人各记 0.5 个，交接人闭环按 0.8 算' : i.handover === 'part' ? '处理人记 1 个，交接人闭环按 0.4 算' : '处理人记 1 个，交接人闭环按 0 算'}）</em></b></div>}
              {i.helpers.length > 0 && <div style={{ gridColumn: '1 / -1' }}><span>协助</span><b>{i.helpers.join('、')}</b></div>}
              <div style={{ gridColumn: '1 / -1' }}><span>归属理由</span><b style={{ fontWeight: 400 }}>{i.handlerReason || '—'}</b></div>
              {i.evidence && <div style={{ gridColumn: '1 / -1' }}><span>依据原话</span><b style={{ fontWeight: 400 }}>「{i.evidence}」</b></div>}
            </div>
          </div>
          <ReviewCard deptCode={deptCode} d={d} onDone={() => { load(); onChanged?.() }} />
          {i.breakdown && <BreakdownCard b={i.breakdown} onEdit={setEditing} />}
          {id && (
            <ItemAdjustModal deptCode={deptCode} issueId={id} item={editing} logs={d.scoreLogs || []}
              onClose={(changed) => { setEditing(null); if (changed) { load(); onChanged?.() } }} />
          )}
          {d.feedback.length > 0 && (
            <div className="score-card">
              <div className="panel-title" style={{ margin: 0, fontSize: 14 }}>客户反馈（AI 标出并判断计不计入）</div>
              {d.feedback.map((f) => <FeedbackRow key={f.msgId} f={f} />)}
            </div>
          )}
          <div className="chat-container" style={{ height: 'auto', overflow: 'visible' }}>
            {d.messages.map((m) => {
              const cls = m.senderType === 'staff' ? 'staff' : m.senderType === 'bot' ? 'bot' : 'customer'
              return (
                <div key={m.id} className={`chat-bubble ${cls}`}>
                  <div className={`bubble-avatar ${cls}`}>{cls === 'customer' ? '客' : cls === 'bot' ? '机' : (m.senderName || '员').replace(/^.*[-－—]/, '').charAt(0)}</div>
                  <div className="bubble-body">
                    <div className="bubble-name-time" style={{ textAlign: cls === 'staff' ? 'right' : 'left' }}>{m.senderName} · {hms(m.sendTime)}{m.quote ? ' · ↪ 引用回复' : ''}{m.isResolved ? ' · ✓ 解决' : ''}{m.feedbackKind ? ` · ⚑ ${FB_KIND[m.feedbackKind] || ''}` : ''}</div>
                    <div className={`bubble-text ${cls}`} style={m.isResolved ? { outline: '2px solid #2F855A', outlineOffset: 2 } : undefined}>{m.content}</div>
                  </div>
                </div>
              )
            })}
          </div>
        </>
      )}
    </SideSheet>
  )
}

const IssuesPage: React.FC = () => {
  const { dept } = useAuth()
  const t = new Date()
  const [range, setRange] = useState<[Date, Date]>([new Date(t.getFullYear(), t.getMonth(), 1), t])
  const [handler, setHandler] = useState('')
  const [status, setStatus] = useState('')
  const [review, setReview] = useState('')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [data, setData] = useState<ListResp | null>(null)
  const [loading, setLoading] = useState(false)
  const [openId, setOpenId] = useState<number | null>(null)
  const [reOpen, setReOpen] = useState(false)
  const [reRange, setReRange] = useState<[Date, Date] | null>(null)
  const [force, setForce] = useState(false)
  const [fbDecision, setFbDecision] = useState('counted')
  const [fbList, setFbList] = useState<Fb[] | null>(null)
  const [fbAll, setFbAll] = useState(false)
  const [sampleOpen, setSampleOpen] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    if (!dept) return
    setLoading(true)
    try {
      setData(await api<ListResp>('/api/issues', { query: { dept: dept.code, from: ymd(range[0]), to: ymd(range[1]), handler, status, review, keyword, page } }))
    } catch (e) {
      Toast.error((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [dept, range, handler, status, review, keyword, page])
  useEffect(() => { void load() }, [load])
  const loadFb = useCallback(async (): Promise<void> => {
    if (!dept) return
    try {
      setFbList(await api<Fb[]>('/api/issues/feedback', { query: { dept: dept.code, from: ymd(range[0]), to: ymd(range[1]), decision: fbDecision, scope: fbAll ? 'all' : '' } }))
    } catch (e) {
      Toast.error((e as Error).message)
    }
  }, [dept, range, fbDecision, fbAll])
  useEffect(() => { void loadFb() }, [loadFb])
  useEffect(() => {
    if (!data?.analysis.progress) return
    const timer = setInterval(() => void load(), 3000)
    return () => clearInterval(timer)
  }, [data?.analysis.progress, load])

  if (!dept) return null
  const reset = <T,>(f: (v: T) => void) => (v: T): void => { f(v); setPage(1) }

  const reanalyze = async (): Promise<void> => {
    if (!reRange) return void Toast.warning('先选日期')
    try {
      await api('/api/issues/analyze', { body: { from: ymd(reRange[0]), to: ymd(reRange[1]), force }, query: { dept: dept.code } })
      setReOpen(false)
      Toast.success('已开始分析，在后台跑')
      void load()
    } catch (e) {
      Toast.error((e as Error).message)
    }
  }

  const columns = [
    {
      title: '日期', dataIndex: 'day', width: 100,
      render: (v: string, r: Issue) => (
        <div>{v.slice(5)}<div className="kpi-cell-sub">{r.firstCustomerAt ? hms(r.firstCustomerAt).slice(6) : ''}</div>
          {v === ymd(new Date()) && <Tooltip content="今天的聊天还在继续，群里有新消息时 AI 会重新整理，这个问题可能会变。核对建议看前一天及以前的。"><span className="pill-tag muted" style={{ marginTop: 2 }}>还可能变</span></Tooltip>}
        </div>
      )
    },
    { title: '问题', dataIndex: 'summary', render: (v: string, r: Issue) => <div><div style={{ fontWeight: 500 }}>{v}</div><div className="kpi-cell-sub"><CorpTag name={r.corpName} />{r.roomName} · {r.messageCount} 条消息</div></div> },
    {
      title: '处理人', dataIndex: 'handlerName', width: 150,
      render: (v: string, r: Issue) => v
        ? <span><span className={`pill-tag ${r.counted ? '' : 'muted'}`}>{v.replace(/^.*[-－—]/, '')}</span>
            {r.atAssigned && <div className="kpi-cell-sub">被 @ 没回复</div>}{!r.counted && <div className="kpi-cell-sub">不计入</div>}
            {r.handedFromName && <div className="kpi-cell-sub">从 {r.handedFromName.replace(/^.*[-－—]/, '')} 接手·{HANDOVER_TEXT[r.handover] || ''}</div>}</span>
        : <span className="form-hint" style={{ margin: 0 }}>没人处理</span>
    },
    {
      title: '状态', dataIndex: 'status', width: 110,
      render: (v: string, r: Issue) => <div><StatusPill s={v} />{r.correction && (r.correction.handlerChanged || r.correction.statusChanged) && <div className="kpi-cell-sub">主管改过</div>}</div>
    },
    {
      title: '置信度', dataIndex: 'confidence', width: 90,
      render: (v: number | null, r: Issue) => (
        <div><ConfidencePill v={v} threshold={data?.reviewThreshold ?? 0.7} />
          {r.needsReview ? <div className="kpi-cell-sub" style={{ color: '#9C3B26' }}>待复核</div> : r.correction ? <div className="kpi-cell-sub">已复核</div> : null}
        </div>
      )
    },
    { title: '首响', dataIndex: 'firstReplySec', width: 90, render: (v: number | null) => sec(v) },
    { title: '处理时效', dataIndex: 'resolveSec', width: 100, render: (v: number | null) => sec(v) }
  ]

  const personCols = [
    { title: '处理人', dataIndex: 'name' },
    { title: 'AI 识别的问题', dataIndex: 'issues', width: 120, render: (v: number, p: Person) => (p.weighted !== v ? <span>{v}<span className="kpi-cell-sub">（加权 {p.weighted}）</span></span> : v) },
    { title: '已解决', dataIndex: 'resolved', width: 80 },
    { title: '未解决', dataIndex: 'unresolved', width: 80 },
    { title: '没解决·交接', dataIndex: 'handed', width: 100 },
    { title: '交接出去', dataIndex: 'handedOut', width: 90 },
    { title: '判断不了', dataIndex: 'unknown', width: 90 },
    { title: '闭环率', dataIndex: 'closureRate', width: 90, render: (v: number | null) => (v == null ? '—' : `${v}%`) },
    { title: '平均首响', dataIndex: 'avgFirstSec', width: 100, render: (v: number | null) => sec(v) },
    { title: '平均处理时效', dataIndex: 'avgResolveSec', width: 120, render: (v: number | null) => sec(v) }
  ]

  return (
    <div className="page">
      <PageHeader
        title="群问题"
        desc="AI 把对公群的聊天按「客户问题」整理出来：谁实际处理的、解决没有、依据哪句原话。首响、处理时效由程序按消息时间算。"
        scope={dept.name}
        scopeHint={`${dept.kpiTemplate === 'tech' ? '计入技术支持部第二项（对公群）· ' : ''}每 10 分钟同步群消息，一个群聊天停下 30 分钟就自动分析（当天也分析）`}
        extra={
          <>
            {data?.analysis.progress
              ? <span className="pill-tag">正在分析 {data.analysis.progress.roomsDone}/{data.analysis.progress.rooms} 个群</span>
              : <span className="pill-tag">{data?.analysis.lastAt ? '已分析' : '未分析'}</span>}
            <div>
              <div>最近分析 {data?.analysis.lastAt ? fmtTime(data.analysis.lastAt) : '—'}</div>
              <div>{data ? `${data.analysis.ok} 个群·天${data.analysis.failed ? `，失败 ${data.analysis.failed}` : ''}，约 ${(data.analysis.tokens / 10000).toFixed(1)} 万 tokens` : ''}</div>
            </div>
            <Button onClick={() => setSampleOpen(true)}>切分抽查</Button>
            <Button onClick={() => setReOpen(true)} disabled={!!data?.analysis.progress}>重新分析</Button>
          </>
        }
      />

      <div className="notice" style={{ marginTop: 0 }}>
        {dept.kpiTemplate === 'tech'
          ? '技术支持部第二项（对公群）按这里的群问题计分：处理人、是否解决、难度、交接、依赖上游、客户投诉由 AI 判断，AI 没把握的（置信度低）进「待复核」，主管可以改处理人和状态；首响、处理时效、晾着客户由程序按消息时间算。'
          : `${dept.name}的群问题目前只用来看聊天、了解情况，不计分。处理人、是否解决等由 AI 判断，首响、处理时效由程序按消息时间算；只有在「设置 → 成员」里勾选的人处理的问题才挂到本部门。`}
        AI 判断「是否解决」的标准在「设置 → 对公群 → 是否解决的标准」里改。今天的问题聊天还在继续，可能还会变。
        {!!data?.feedbackCounted && <div style={{ marginTop: 6 }}>AI 判断计入的客户投诉 / 抱怨 / 表扬 {data.feedbackCounted} 条，在下面「客户反馈」里看。</div>}
      </div>

      <div className="panel filter-panel">
        <div className="filter-item">
          <span className="form-label">问题开始日期</span>
          <DatePicker type="dateRange" value={range} style={{ width: 260 }} onChange={(v) => { if (Array.isArray(v) && v[0] && v[1]) { setRange([v[0] as Date, v[1] as Date]); setPage(1) } }} />
        </div>
        <div className="filter-item">
          <span className="form-label">处理人</span>
          <Select value={handler} style={{ width: 160 }} onChange={(v) => reset(setHandler)(String(v ?? ''))}
            optionList={[{ value: '', label: '全部' }, ...(data?.handlers || []).map((h) => ({ value: String(h.sysUserId), label: h.name })), { value: 'at', label: '被 @ 了没回复的' }, { value: 'others', label: '不计入的人（商务等）' }, { value: 'none', label: '没人处理' }]} />
        </div>
        <div className="filter-item">
          <span className="form-label">状态</span>
          <Select value={status} style={{ width: 120 }} onChange={(v) => reset(setStatus)(String(v ?? ''))} optionList={[{ value: '', label: '全部' }, ...Object.entries(STATUS_TEXT).map(([value, label]) => ({ value, label }))]} />
        </div>
        <div className="filter-item">
          <span className="form-label">复核</span>
          <Select value={review} style={{ width: 150 }} onChange={(v) => reset(setReview)(String(v ?? ''))}
            optionList={[
              { value: '', label: '全部' },
              { value: 'todo', label: `待复核${data ? ` ${data.counts.reviewTodo}` : ''}` },
              { value: 'low', label: '置信度低的全部' },
              { value: 'done', label: '已复核' },
              { value: 'changed', label: `主管改过${data ? ` ${data.counts.corrected}` : ''}` }
            ]} />
        </div>
        <div className="filter-item" style={{ flex: 1, minWidth: 200 }}>
          <span className="form-label">关键词</span>
          <Input prefix={<IconSearch />} value={keyword} onChange={reset(setKeyword)} placeholder="摘要、群名、原话" showClear />
        </div>
      </div>

      {data && (
        <div className="panel" style={{ padding: 0, overflow: 'hidden' }}>
          <div style={{ padding: '20px 24px 4px' }} className="panel-title">每人汇总</div>
          <div className="footnote" style={{ padding: '0 24px 8px' }}>
            共 {data.counts.all} 个问题；另有 {data.counts.others} 个是商务、客服等不计入的人处理的，{data.counts.nobody} 个没人处理{data.counts.atAssigned ? `，${data.counts.atAssigned} 个我方没人回复、按被 @ 的人算` : ''}。
            问题数按难度加权（一般 ×1.5、疑难 ×2），交接完整的交接人和处理人各记 0.5 个；闭环率 = 各问题计分之和 ÷ 问题数（解决 1、交接完整 0.8、交接不完整 0.4、没解决 0；判断不了的不算）。
          </div>
          <Table rowKey="sysUserId" size="middle" columns={personCols} dataSource={data.summary} pagination={false} />
        </div>
      )}

      <div className="panel">
        <div className="panel-head">
          <div className="panel-title" style={{ margin: 0 }}>客户反馈（AI 标出的投诉 / 抱怨 / 表扬）</div>
          <RadioGroup type="button" buttonSize="small" value={fbDecision} onChange={(e) => setFbDecision(String(e.target.value))}>
            <Radio value="counted">计入的</Radio>
            <Radio value="not">不计入的</Radio>
            <Radio value="">全部</Radio>
          </RadioGroup>
        </div>
        <div className="panel-desc">
          按考核标准第二项「客户满意度」：有效投诉每次 −5、轻度抱怨每次 −2、点名表扬每次 +1（每月最多 +3）；只算能归到本人身上的，上游故障、价格、产品政策引起的不算。
          按 AI 的判断计不计入，直接算进绩效；和「绩效考核 → 录入」里手填的加在一起（手填的只填群外的）。
          <label style={{ marginLeft: 8 }}><input type="checkbox" checked={fbAll} onChange={(e) => setFbAll(e.target.checked)} /> 也看针对商务等不计入的人的</label>
        </div>
        {!fbList ? <Spin /> : fbList.length === 0
          ? <div className="form-hint">没有</div>
          : fbList.map((f) => <FeedbackRow key={f.msgId} f={f} onOpen={setOpenId} />)}
      </div>

      <div className="panel" style={{ padding: 0, overflow: 'hidden', opacity: loading ? 0.6 : 1 }}>
        <Table rowKey="id" columns={columns} dataSource={data?.list || []} loading={!data}
          onRow={(r?: Issue) => ({ onClick: () => r && setOpenId(r.id), style: { cursor: 'pointer' } })}
          empty={data?.analysis.ok ? '这个条件下没有问题' : '还没有分析结果。群消息每 10 分钟同步，聊完的群会自动分析，也可以点右上角「重新分析」。'}
          pagination={{ currentPage: page, pageSize: 20, total: data?.total || 0, onPageChange: setPage, style: { padding: '12px 20px' } }} />
      </div>

      {!!data?.analysis.failures.length && (
        <div className="footnote">分析失败的群·天（下次同步会自动重试，同样的输入失败 3 次后不再自动试）：{data.analysis.failures.map((f) => `${f.day} ${f.error.slice(0, 40)}`).join('；')}</div>
      )}

      <IssueDrawer deptCode={dept.code} id={openId} onClose={() => setOpenId(null)} onChanged={() => void load()} />
      <SampleSheet deptCode={dept.code} visible={sampleOpen} defaultRange={range} onClose={() => setSampleOpen(false)} onOpenIssue={setOpenId} />
      <Modal title="重新分析" visible={reOpen} onCancel={() => setReOpen(false)} onOk={() => void reanalyze()} okText="开始">
        <div className="stack" style={{ gap: 12, paddingBottom: 8 }}>
          <div className="notice" style={{ marginTop: 0 }}>平时每 10 分钟同步一次群消息，聊完的群自动分析，没有新消息的直接用上次结果，不重复花钱。改了员工挂靠、群筛选后可以在这里重跑。</div>
          <DatePicker type="dateRange" value={reRange ?? undefined} style={{ width: 280 }} disabledDate={(d) => !!d && d.getTime() > Date.now()}
            onChange={(v) => setReRange(Array.isArray(v) && v[0] && v[1] ? [v[0] as Date, v[1] as Date] : null)} />
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
            <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
            不用缓存，全部重新调 AI（会花钱，一般不用勾）
          </label>
        </div>
      </Modal>
    </div>
  )
}

export default IssuesPage
