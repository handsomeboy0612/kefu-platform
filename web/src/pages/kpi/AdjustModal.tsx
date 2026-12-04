import React, { useEffect, useState } from 'react'
import { Button, Input, InputNumber, Modal, Popconfirm, Toast } from '@douyinfe/semi-ui'
import { api } from '../../api'
import { fmtTime } from '../../utils'
import { ADJUST_NAME, type AdjustField, type KpiReport, type TechResult } from './types'

interface LogRow { field: string; fieldName: string; action: string; system: number | null; before: number | null; after: number | null; reason: string; by: string; at: number }

/**
 * 主管改分：改这一格的分并写理由；恢复系统分。改完整张报表按全部改分重算（总 KPI、系数、卓越之星跟着变），
 * 改分按时段单独存，重新生成同一时段的报表不覆盖。下面列出这个人这个时段的全部改分记录。
 */
const AdjustModal: React.FC<{
  deptCode: string
  report: KpiReport
  target: { r: TechResult; field: AdjustField } | null
  onClose: (updated: KpiReport | null) => void
}> = ({ deptCode, report, target, onClose }) => {
  const [score, setScore] = useState<number | undefined>(undefined)
  const [reason, setReason] = useState('')
  const [logs, setLogs] = useState<LogRow[]>([])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!target) return
    const a = target.r.adjust?.[target.field]
    setScore(a ? a.score : undefined)
    setReason(a ? a.reason : '')
    setLogs([])
    api<LogRow[]>('/api/kpi/override-logs', { query: { dept: deptCode, begin: report.begin, end: report.end, member: target.r.sysUserId } })
      .then(setLogs).catch(() => setLogs([]))
  }, [target, deptCode, report.begin, report.end])

  if (!target) return null
  const { r, field } = target
  const a = r.adjust?.[field]
  const current: Record<AdjustField, number | null | undefined> = { p1: r.p1Used, p2: r.p2Used, p3: r.p3Used, supervisor: r.supervisorScore, total: r.finalScore }
  // 系统分：改过的用改前的系统分；总 KPI 没改过时就是现在按各项算出来的
  const system = a ? a.system : current[field]
  const max = field === 'supervisor' ? (report.rules?.total?.supervisorMax ?? 20) : 110

  const send = async (clear: boolean): Promise<void> => {
    if (!clear) {
      if (score === undefined || score === null || Number.isNaN(score)) { Toast.warning('填改后的分数'); return }
      if (reason.trim().length < 2) { Toast.warning('写一下改分的理由'); return }
    }
    setSaving(true)
    try {
      const d = await api<KpiReport>('/api/kpi/override', {
        method: 'PUT', query: { dept: deptCode },
        body: { begin: report.begin, end: report.end, sysUserId: r.sysUserId, field, score: clear ? null : score, reason: clear ? '' : reason.trim() }
      })
      Toast.success(clear ? '已恢复系统分' : '已改分，总 KPI 已重算')
      onClose(d)
    } catch (err) {
      Toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={`${r.name} · 改${ADJUST_NAME[field]}`}
      visible
      width={560}
      onCancel={() => onClose(null)}
      footer={
        <>
          {a && (
            <Popconfirm title="恢复系统分？" content={`${ADJUST_NAME[field]}恢复成系统算的 ${a.system} 分，改分记录会保留。`} onConfirm={() => void send(true)}>
              <Button type="danger" theme="borderless" style={{ marginRight: 'auto' }}>恢复系统分</Button>
            </Popconfirm>
          )}
          <Button onClick={() => onClose(null)}>取消</Button>
          <Button theme="solid" loading={saving} onClick={() => void send(false)}>保存</Button>
        </>
      }
    >
      <div className="stack" style={{ gap: 12, paddingBottom: 8 }}>
        <div className="form-hint" style={{ margin: 0 }}>
          系统分 <b>{system ?? '—'}</b>{a ? `，现在是改过的 ${a.score}` : ''}。
          {field === 'total' ? '改了总 KPI 就直接用改的分；' : '改了以后总 KPI 按改后的分自动重算（总 KPI 单独改过的除外）；'}
          绩效工资系数、卓越之星也跟着重算。重新生成同一时段的报表不会覆盖改分。
        </div>
        <div className="manual-row">
          <span>改后分数<em>0 ~ {max}</em></span>
          <InputNumber min={0} max={max} step={0.5} value={score} onChange={(v) => setScore(v === '' ? undefined : Number(v))} style={{ width: 120 }} suffix="分" />
        </div>
        <Input placeholder="理由（必填，写清楚为什么改，如实际情况、事例和日期）" value={reason} onChange={setReason} maxLength={500} />
        {logs.length > 0 && (
          <div>
            <div className="manual-title">这个人本时段的改分记录</div>
            {logs.map((l, i) => (
              <div key={i} className="kpi-cell-sub" style={{ padding: '2px 0' }}>
                {fmtTime(l.at).slice(5, 16)} · {l.by} · {l.fieldName}：{l.action === 'clear' ? `恢复系统分（${l.before} → ${l.system}）` : `${l.before ?? '—'} → ${l.after}（系统分 ${l.system ?? '—'}）`}
                {l.reason ? ` · ${l.reason}` : ''}
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  )
}

export default AdjustModal
