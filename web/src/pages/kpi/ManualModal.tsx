import React, { useEffect, useState } from 'react'
import { Button, Input, InputNumber, Modal, Radio, RadioGroup, Switch, Toast } from '@douyinfe/semi-ui'
import { api } from '../../api'
import type { ManualEntry } from './types'

/**
 * 技术支持部每月人工录入（按考核时段开始那天所在的月份）：
 * 主管评分（出勤与守纪 + 协作与工作表现）、评语、卓越之星提名，加上三大项里系统判断不了 / 群外的扣分。
 */
const ManualModal: React.FC<{
  deptCode: string
  month: string
  person: { sysUserId: number; name: string } | null
  initial: ManualEntry
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rules: any
  onClose: (saved: boolean) => void
}> = ({ deptCode, month, person, initial, rules, onClose }) => {
  const [e, setE] = useState<ManualEntry>({})
  const [saving, setSaving] = useState(false)
  useEffect(() => { if (person) setE({ ...initial }) }, [person, initial])

  if (!person) return null
  const SV = rules?.supervisor || { attendanceMax: 10, attendanceDefault: 10, collabMax: 10, collabDefault: 6, collabAvgMax: 7 }
  const ST = rules?.star || { collabMin: 9 }
  const D1 = rules?.part1?.deduction || {}
  const S2 = rules?.part2?.satisfaction || {}
  const D2 = rules?.part2?.deduction || {}
  const D3 = rules?.part3?.deduction || {}
  const set = (k: keyof ManualEntry, v: unknown): void => setE((p) => ({ ...p, [k]: v === null || v === '' ? undefined : v }))
  const collab = e.collabScore
  const needNote = collab != null && (collab >= 8 || collab <= 4)

  const save = async (entry: ManualEntry | null): Promise<void> => {
    if (entry && needNote && !entry.supervisorNote?.trim()) {
      Toast.warning(`协作与工作表现打 ${collab} 分，要在评语里写明具体事例（日期和事件）`)
      return
    }
    setSaving(true)
    try {
      await api('/api/kpi/manual', { method: 'PUT', body: { month, sysUserId: person.sysUserId, entry }, query: { dept: deptCode } })
      Toast.success(entry ? '已保存' : '已清空，按默认计')
      onClose(true)
    } catch (err) {
      Toast.error((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  // 每一行：左边标题 + 说明（另起一行小字），右边输入固定宽度，不会被说明挤窄
  const row = (label: string, hint: string, ctl: React.ReactNode): React.ReactNode => (
    <div className="manual-row">
      <div className="manual-label"><b>{label}</b>{hint && <em>{hint}</em>}</div>
      <div className="manual-ctl">{ctl}</div>
    </div>
  )
  const num = (k: keyof ManualEntry, label: string, hint: string): React.ReactNode => row(label, hint,
    <InputNumber min={0} max={99} value={e[k] as number | undefined} onChange={(v) => set(k, v === '' ? undefined : Number(v))} style={{ width: 120 }} suffix="次" />
  )
  const score = (k: keyof ManualEntry, label: string, hint: string, max: number): React.ReactNode => row(label, hint,
    <InputNumber min={0} max={max} step={0.5} value={e[k] as number | undefined} onChange={(v) => set(k, v === '' ? undefined : Number(v))} style={{ width: 120 }} suffix="分" />
  )
  const flag = (k: keyof ManualEntry, label: string, hint: string): React.ReactNode => row(label, hint,
    <Switch checked={!!e[k]} onChange={(v) => set(k, v || undefined)} />
  )
  // 出勤与守纪按标准只有四档（满分是 10 时点选；规则里改过满分就手填）
  const ATTEND = [{ v: 10, t: '全勤 10' }, { v: 7, t: '迟到早退 ≤3 次 7' }, { v: 3, t: '3 次以上或旷工 1 天 3' }, { v: 0, t: '旷工超 1 天 0' }]

  return (
    <Modal
      title={`${person.name} · ${month} 人工录入`}
      visible
      width={640}
      onCancel={() => onClose(false)}
      footer={
        <>
          <Button type="danger" theme="borderless" onClick={() => void save(null)} style={{ marginRight: 'auto' }}>清空</Button>
          <Button onClick={() => onClose(false)}>取消</Button>
          <Button theme="solid" loading={saving} onClick={() => void save(e)}>保存并重新计算</Button>
        </>
      }
    >
      <div className="stack" style={{ gap: 16, paddingBottom: 8 }}>
        <div>
          <div className="manual-title">主管评分（{SV.attendanceMax + SV.collabMax} 分）</div>
          {SV.attendanceMax === 10
            ? (
              <div className="manual-row manual-row-col">
                <div className="manual-label"><b>出勤与守纪</b><em>按人事考勤记录选；不选按 {SV.attendanceDefault} 分</em></div>
                <RadioGroup type="button" value={e.attendanceScore} onChange={(ev) => set('attendanceScore', Number(ev.target.value))}>
                  {ATTEND.map((o) => <Radio key={o.v} value={o.v}>{o.t}</Radio>)}
                </RadioGroup>
              </div>
            )
            : score('attendanceScore', '出勤与守纪', `按人事考勤；0 ~ ${SV.attendanceMax} 分，不填按 ${SV.attendanceDefault} 分`, SV.attendanceMax)}
          {score('collabScore', '协作与工作表现', `正常完成工作 ${SV.collabDefault} 分（不填按这个）；突出 7~10，有问题 0~5；8 分及以上或 4 分及以下要在评语里写事例；全组平均不超过 ${SV.collabAvgMax} 分`, SV.collabMax)}
          <div style={{ padding: '8px 0' }}>
            <Input placeholder={needNote ? '必填：具体事例，写到日期和事件（月底在部门内公示）' : '评语（每月给每个人留一句，方便以后有异议时说明）'}
              value={e.supervisorNote || ''} onChange={(v) => set('supervisorNote', v)} validateStatus={needNote && !e.supervisorNote?.trim() ? 'warning' : 'default'} />
          </div>
          {flag('starNominated', '提名卓越之星', `门槛：总分 ≥ 90、三大项各 ≥ 80、协作 ≥ ${ST.collabMin}、当月没有有效投诉和违规；提名要写明工作态度和事例，报 CEO 确认`)}
        </div>
        <div>
          <div className="manual-title">第一项 · 客服接待</div>
          {num('p1Complaints', '有效投诉', `每次扣 ${D1.complaint ?? 5} 分；当月有投诉不能评卓越之星`)}
          {num('p1UnresolvedBad', '差评没有跟进闭环', `每次扣 ${D1.unresolvedBad ?? 2} 分`)}
          {flag('p1Violation', '违规话术或泄露信息', `扣 ${D1.violation ?? 10} 分，当月绩效工资系数最高 ${rules?.coefficient?.violationMax ?? 90}%，不能评卓越之星`)}
        </div>
        <div>
          <div className="manual-title">第二项 · 对公群技术售后</div>
          <div className="form-hint" style={{ margin: '0 0 4px' }}>对公群里的投诉 / 抱怨 / 表扬（AI 判断）、晾着客户（程序按时间算）、交接遗漏（AI 判断）都会自动计入，这里只填群外的（如电话、私聊投诉），别重复录。</div>
          {num('p2Complaints', '有效投诉', `满意度每次扣 ${S2.complaint ?? 5} 分`)}
          {num('p2MildComplaints', '轻度抱怨', `满意度每次扣 ${S2.mild ?? 2} 分`)}
          {num('p2Praise', '客户点名表扬', `每次 +${S2.praise ?? 1}，每月最多 +${S2.praiseCap ?? 3}`)}
          {num('p2Ignored1h', '晾着客户超过 1 小时', `每次扣 ${D2.ignored1h ?? 3} 分`)}
          {num('p2Ignored2h', '晾着超过 2 小时或因此被投诉', `每次扣 ${D2.ignored2h ?? 5} 分`)}
          {num('p2HandoverMiss', '交接遗漏导致客户重复追问', `每次扣 ${D2.handoverMiss ?? 3} 分`)}
          {num('p2MissedTicket', '应该建工单却没建，导致问题遗漏', `每次扣 ${D2.missedTicket ?? 3} 分`)}
          {num('p2WrongInfo', '给错信息造成客户损失', `每次扣 ${D2.wrongInfo ?? 10} 分`)}
          {flag('p2Violation', '违规话术或泄露信息', `扣 ${D2.violation ?? 10} 分，当月绩效工资系数最高 ${rules?.coefficient?.violationMax ?? 90}%，不能评卓越之星`)}
        </div>
        <div>
          <div className="manual-title">第三项 · 工单处理</div>
          <div className="form-hint" style={{ margin: '0 0 4px' }}>超过 SLA 且处理人一条进度都没写的工单系统会自动扣（报表里列了工单号），这里只补系统漏掉的。</div>
          {num('p3OverdueNoUpdate', '超过 SLA 且期间没有进度更新（补录）', `每次扣 ${D3.overdueNoUpdate ?? 3} 分`)}
          {num('p3DelayLoss', 'P0 / P1 工单延误造成客户损失或投诉', `每次扣 ${D3.delayLoss ?? 5} 分`)}
          {num('p3Evasive', '为规避考核随意转交、取消工单', `每次扣 ${D3.evasive ?? 3} 分`)}
        </div>
        <div className="form-hint" style={{ margin: 0 }}>第一、二项的扣分每月各最多扣 {D1.cap ?? 15} 分，第三项最多扣 {D3.cap ?? 10} 分。录入按月份存，同一个月重新生成报表都会用到。</div>
      </div>
    </Modal>
  )
}

export default ManualModal
