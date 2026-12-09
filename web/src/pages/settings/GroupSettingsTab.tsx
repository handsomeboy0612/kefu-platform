import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, DatePicker, Input, InputNumber, Modal, Popconfirm, Radio, RadioGroup, Select, Spin, Table, TabPane, Tabs, TextArea, Toast, Tooltip } from '@douyinfe/semi-ui'
import { IconSearch } from '@douyinfe/semi-icons'
import { api } from '../../api'
import { useAuth } from '../../auth'
import { fmtTime } from '../../utils'
import { CorpTag, corpShort } from '../../components/CorpTag'

interface GroupConfig { roomFilterMode: 'keyword' | 'manual'; roomKeyword: string; excludeKeywords: string[]; selectedRooms: string[]; gapMin: number; resolvedRules: string[]; unresolvedRules: string[]; reviewThreshold?: number }
interface Run {
  id: number; trigger: string; triggeredBy: string; rangeBegin: number; rangeEnd: number; status: string
  startedAt: number; finishedAt: number; error: string | null
  detail: { rooms: number; messages: number; staff?: number; sessions?: number; gaps: Array<{ agent_name: string; start: number; end: number; seconds: number }>; warnings: string[] } | null
}
interface Status {
  archive: { configured: boolean; ok?: boolean; error?: string; msgTotal?: number; groups?: number; agents?: Array<{ name: string; lastUploadAt: number; online: boolean }> }
  config: GroupConfig
  progress: { phase: string; done: number; total: number } | null
  sessionTotal: number
  ruleDefaults: { resolved: string[]; unresolved: string[] }
  lastMessageAt: number
  runs: Run[]
}
interface Staff { userId: string; nickname: string; rawName: string; corpName: string; sysUserId: number; manual: boolean; lastSeenAt: number; memberName: string; counted: boolean; ownedBy?: string }
interface Room { roomId: string; roomName: string; corpName: string; memberCount: number; msgTotal: number; lastMsgAt: number; internal: boolean; excluded?: boolean; alsoIn?: string[] }

const TECH_RE = /技术支持|技术组|研发|开发/

/** 按企业筛选的下拉（列表里有两个以上企业才显示）；'' = 全部 */
const CorpFilter: React.FC<{ names: string[]; value: string; onChange: (v: string) => void }> = ({ names, value, onChange }) => {
  const corps = [...new Set(names.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh'))
  if (corps.length < 2) return null
  return (
    <Select value={value} onChange={(v) => onChange(String(v || ''))} style={{ width: 200 }}
      optionList={[{ value: '', label: '全部企业' }, ...corps.map((n) => ({ value: n, label: corpShort(n) }))]} />
  )
}

const PHASE = { rooms: '筛选群', messages: '拉群消息', save: '存消息、挂靠员工' } as Record<string, string>
const day = (sec: number): string => fmtTime(sec).slice(0, 10)
const dur = (sec: number): string => (sec >= 3600 ? `${Math.floor(sec / 3600)} 小时 ${Math.round((sec % 3600) / 60)} 分` : `${Math.round(sec / 60)} 分钟`)

/** 员工挂靠：群里说过话的员工 → SaleSmartly 成员 */
const StaffTab: React.FC<{ deptCode: string }> = ({ deptCode }) => {
  const [data, setData] = useState<{ staff: Staff[]; members: Array<{ sysUserId: number; nickname: string; inDept: boolean }> } | null>(null)
  const [kw, setKw] = useState('')
  const [corp, setCorp] = useState('')
  const load = useCallback(() => {
    api<typeof data>('/api/group/staff', { query: { dept: deptCode } }).then(setData).catch((e) => Toast.error((e as Error).message))
  }, [deptCode])
  useEffect(load, [load])
  if (!data) return <div style={{ padding: 40, textAlign: 'center' }}><Spin /></div>

  const save = async (s: Staff, v: number | null): Promise<void> => {
    try {
      await api(`/api/group/staff/${encodeURIComponent(s.userId)}`, { method: 'PUT', body: { sysUserId: v }, query: { dept: deptCode } })
      Toast.success('已保存，下次同步（或点「立即同步」）后生效')
      load()
    } catch (e) {
      Toast.error((e as Error).message)
    }
  }
  // 先看计入的，再看像技术支持却没挂上的，其余（商务、渠道等）放后面
  const rank = (s: Staff): number => (s.counted ? 0 : s.sysUserId ? 1 : TECH_RE.test(s.nickname) ? 2 : 3)
  const list = data.staff
    .filter((s) => (!kw || `${s.nickname} ${s.rawName} ${s.memberName}`.includes(kw)) && (!corp || s.corpName === corp))
    .sort((a, b) => rank(a) - rank(b) || b.lastSeenAt - a.lastSeenAt)
  const options = [
    { value: -1, label: '自动匹配' },
    { value: 0, label: '不是我们的人（不计入）' },
    ...data.members.map((m) => ({ value: m.sysUserId, label: m.inDept ? m.nickname : `${m.nickname}（其他部门）` }))
  ]
  const columns = [
    { title: '群里的员工', dataIndex: 'nickname', render: (v: string, s: Staff) => <div><CorpTag name={s.corpName} /><b style={{ fontWeight: 500 }}>{v || s.rawName}</b>{s.rawName && s.rawName !== v && <div className="kpi-cell-sub">个人昵称：{s.rawName}</div>}</div> },
    {
      title: '对应的成员', key: 'map', width: 260,
      render: (_: unknown, s: Staff) => s.ownedBy
        ? <span className="form-hint" style={{ margin: 0 }}>{s.ownedBy}（在那个部门的「成员」里勾的）</span>
        : (
          <Select size="small" filter style={{ width: 230 }} value={s.manual ? s.sysUserId : -1} optionList={options}
            onChange={(v) => void save(s, Number(v) === -1 ? null : Number(v))}
            renderSelectedItem={() => (s.manual ? (s.sysUserId ? `${s.memberName}（手动）` : '不是我们的人（手动）') : s.sysUserId ? `${s.memberName}（自动）` : '没挂上')} />
        )
    },
    {
      title: '计不计入', key: 'counted', width: 150,
      render: (_: unknown, s: Staff) => s.counted ? <span className="pill-tag success">计入</span>
        : s.sysUserId ? <span className="pill-tag muted">不计入（非本部门考核人员）</span> : <span className="pill-tag muted">不计入</span>
    },
    { title: '最近在群里说话', dataIndex: 'lastSeenAt', width: 150, render: (v: number) => fmtTime(v, '没说过话') }
  ]
  return (
    <div className="panel">
      <div className="panel-desc">
        机器人上传的群消息里只有企业微信的昵称，要挂到 SaleSmartly 成员上才知道是谁。平台会按群昵称自动匹配（去掉「技术支持部-」这类前缀后同名优先，再按包含匹配）；
        匹配错了或者没匹配上的，在这里手动指定。只有挂到本部门、勾了「参与考核」的人，处理的群问题才计入考核。
        同一个人在不同企业的企业微信账号（如云雾、涟溯）是分开的两行，名字前面标了是哪个企业的账号，要分别挂。
      </div>
      <div style={{ display: 'flex', gap: 12, marginBottom: 12 }}>
        <Input prefix={<IconSearch />} placeholder="搜员工昵称" value={kw} onChange={setKw} showClear style={{ width: 260 }} />
        <CorpFilter names={data.staff.map((s) => s.corpName)} value={corp} onChange={setCorp} />
      </div>
      <Table rowKey="userId" size="middle" columns={columns} dataSource={list} pagination={list.length > 20 ? { pageSize: 20 } : false} />
    </div>
  )
}

/** 群筛选、群聊停多久开始 AI 整理 */
const ConfigTab: React.FC<{ deptCode: string; config: GroupConfig; onSaved: () => void }> = ({ deptCode, config, onSaved }) => {
  const [c, setC] = useState<GroupConfig>(config)
  const [rooms, setRooms] = useState<Room[] | null>(null)
  const [saving, setSaving] = useState(false)
  const [kw, setKw] = useState('')
  const [corp, setCorp] = useState('')
  const [exText, setExText] = useState((config.excludeKeywords || []).join('，'))
  useEffect(() => { setC(config); setExText((config.excludeKeywords || []).join('，')) }, [config])
  useEffect(() => { setC((p) => ({ ...p, excludeKeywords: exText.split(/[,，、\s]+/).map((x) => x.trim()).filter(Boolean) })) }, [exText])
  useEffect(() => {
    api<Room[]>('/api/group/rooms', { query: { dept: deptCode } }).then(setRooms).catch((e) => { Toast.error((e as Error).message); setRooms([]) })
  }, [deptCode])

  const included = useMemo(() => {
    if (!rooms) return new Set<string>()
    if (c.roomFilterMode === 'manual') return new Set(c.selectedRooms)
    const ex = (c.excludeKeywords || []).filter(Boolean).map((k) => k.toLowerCase())
    const kw = (c.roomKeyword || '').toLowerCase()
    return new Set(rooms.filter((r) => {
      const n = (r.roomName || '').toLowerCase()
      return !r.internal && (!kw || n.includes(kw)) && !ex.some((k) => n.includes(k))
    }).map((r) => r.roomId))
  }, [rooms, c])
  const overlap = (rooms || []).filter((r) => included.has(r.roomId) && r.alsoIn?.length).length

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      await api('/api/group/config', { method: 'PUT', body: c, query: { dept: deptCode } })
      Toast.success('已保存，下次同步生效（10 分钟内）；不算的群，以前分析出的问题会删掉')
      onSaved()
    } catch (e) {
      Toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }
  const toggle = (id: string, on: boolean): void => setC((p) => ({ ...p, selectedRooms: on ? [...new Set([...p.selectedRooms, id])] : p.selectedRooms.filter((x) => x !== id) }))
  const list = (rooms || []).filter((r) => (!kw || r.roomName.includes(kw)) && (!corp || r.corpName === corp))

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-title">哪些群算对公群</div>
        <RadioGroup value={c.roomFilterMode} onChange={(e) => setC({ ...c, roomFilterMode: e.target.value as GroupConfig['roomFilterMode'] })}>
          <Radio value="keyword">按群名关键词（不填 = 全部群），自动去掉全是员工的内部群</Radio>
          <Radio value="manual">只算下面勾选的群</Radio>
        </RadioGroup>
        {c.roomFilterMode === 'keyword' && (
          <>
            <Input value={c.roomKeyword} onChange={(v) => setC({ ...c, roomKeyword: v })} placeholder="群名关键词，可以不填" style={{ width: 300, marginTop: 12 }} />
            <div className="rule-row" style={{ marginTop: 12 }}>
              <span>排除群名含这些字的群<em>多个用逗号隔开。群名带「渠道」的渠道合作群归渠道事业部，其他部门默认不算；消息照样由归档服务采集</em></span>
              <Input value={exText} onChange={setExText} placeholder="如：渠道" style={{ width: 300 }} />
            </div>
          </>
        )}
        <div className="rule-row" style={{ marginTop: 16 }}>
          <span>群聊停多久开始整理<em>一个群停下这么久没人说话，AI 就把这个群当天的聊天整理成群问题；之后又有人说话，停下来再重新整理（默认 30 分钟）</em></span>
          <InputNumber value={c.gapMin} min={5} max={240} suffix="分钟" onChange={(v) => setC({ ...c, gapMin: Number(v) || 30 })} style={{ width: 140 }} />
        </div>
        <div className="form-actions"><Button theme="solid" loading={saving} onClick={() => void save()}>保存</Button></div>
      </div>
      <div className="panel">
        <div className="panel-head">
          <div className="panel-title" style={{ margin: 0 }}>群列表</div>
          <span className="form-hint" style={{ margin: 0 }}>
            共 {rooms?.length ?? '…'} 个群，现在算进来的 {included.size} 个
            {overlap ? <span style={{ color: '#8E3420' }}>，其中 {overlap} 个别的部门也算（一个群只该归一个部门，请调整关键词）</span> : null}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 12, margin: '8px 0 12px' }}>
          <Input prefix={<IconSearch />} placeholder="搜群名" value={kw} onChange={setKw} showClear style={{ width: 260 }} />
          <CorpFilter names={(rooms || []).map((r) => r.corpName)} value={corp} onChange={setCorp} />
        </div>
        {!rooms ? <Spin /> : (
          <Table rowKey="roomId" size="small" dataSource={list} pagination={list.length > 20 ? { pageSize: 20 } : false}
            columns={[
              {
                title: '', key: 'sel', width: 60,
                render: (_: unknown, r: Room) => c.roomFilterMode === 'manual'
                  ? <input type="checkbox" checked={c.selectedRooms.includes(r.roomId)} onChange={(e) => toggle(r.roomId, e.target.checked)} />
                  : included.has(r.roomId) ? <span className="pill-tag success">算</span> : <span className="pill-tag muted">不算</span>
              },
              { title: '群名', dataIndex: 'roomName', render: (v: string, r: Room) => <span><CorpTag name={r.corpName} />{v || r.roomId}{r.internal && <span className="form-hint" style={{ margin: '0 0 0 8px' }}>内部群</span>}{!r.internal && r.excluded && <span className="form-hint" style={{ margin: '0 0 0 8px' }}>已排除</span>}{included.has(r.roomId) && !!r.alsoIn?.length && <span className="pill-tag danger" style={{ marginLeft: 8 }}>{r.alsoIn.join('、')}也算</span>}</span> },
              { title: '人数', dataIndex: 'memberCount', width: 80 },
              { title: '消息数', dataIndex: 'msgTotal', width: 90 },
              { title: '最近消息', dataIndex: 'lastMsgAt', width: 150, render: (v: number) => fmtTime(v, '—') }
            ]} />
        )}
      </div>
    </div>
  )
}

const pad2 = (n: number): string => String(n).padStart(2, '0')
const ymdOf = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`

/** 复核门槛：AI 置信度低于它的群问题进「待复核」 */
const ThresholdPanel: React.FC<{ deptCode: string; config: GroupConfig; onSaved: () => void }> = ({ deptCode, config, onSaved }) => {
  const cur = Math.round((config.reviewThreshold ?? 0.7) * 100)
  const [v, setV] = useState(cur)
  const [saving, setSaving] = useState(false)
  useEffect(() => setV(cur), [cur])
  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      await api('/api/group/config', { method: 'PUT', body: { ...config, reviewThreshold: v / 100 }, query: { dept: deptCode } })
      Toast.success('已保存，马上按新门槛算待复核')
      onSaved()
    } catch (e) {
      Toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="panel">
      <div className="panel-title">主管复核</div>
      <div className="panel-desc">
        AI 整理每个群问题时会给一个置信度（对消息分组、处理人、是否解决有多大把握）。低于下面这个门槛的进「群问题 → 复核：待复核」，主管看完聊天记录：AI 判得对就点「AI 判得对」，不对就改处理人 / 状态并写理由，改的马上算进绩效第二项。
        改门槛不用重新分析。12-09 以前分析的群问题没有置信度，重新分析后才有。
      </div>
      <div className="manual-row">
        <div className="manual-label"><b>置信度低于多少进待复核</b><em>默认 70%</em></div>
        <div className="manual-ctl" style={{ display: 'flex', gap: 8 }}>
          <InputNumber min={10} max={100} step={5} value={v} onChange={(x) => setV(Number(x) || 70)} suffix="%" style={{ width: 120 }} />
          <Button theme="solid" loading={saving} disabled={v === cur} onClick={() => void save()}>保存</Button>
        </div>
      </div>
    </div>
  )
}

/** 是否解决的标准：AI 判断「已解决 / 未解决」按这里的条目来，一行一条；下面是复核门槛（AI 置信度低于它的群问题进待复核，主管可以改处理人和状态） */
const RulesTab: React.FC<{ deptCode: string; config: GroupConfig; defaults: { resolved: string[]; unresolved: string[] }; onSaved: () => void }> = ({ deptCode, config, defaults, onSaved }) => {
  const toText = (xs: string[] | undefined, d: string[]): string => (xs && xs.length ? xs : d).join('\n')
  const [res, setRes] = useState(toText(config.resolvedRules, defaults.resolved))
  const [unres, setUnres] = useState(toText(config.unresolvedRules, defaults.unresolved))
  const [saving, setSaving] = useState(false)
  const [reOpen, setReOpen] = useState(false)
  const t = new Date()
  const [range, setRange] = useState<[Date, Date]>([new Date(t.getFullYear(), t.getMonth() - 1, 1), t])
  const [starting, setStarting] = useState(false)
  useEffect(() => { setRes(toText(config.resolvedRules, defaults.resolved)); setUnres(toText(config.unresolvedRules, defaults.unresolved)) }, [config, defaults])
  const isDefault = !config.resolvedRules?.length && !config.unresolvedRules?.length
  const lines = (x: string): string[] => x.split(/\r?\n/).map((y) => y.trim()).filter(Boolean)
  const dirty = res !== toText(config.resolvedRules, defaults.resolved) || unres !== toText(config.unresolvedRules, defaults.unresolved)

  const save = async (resolvedRules: string[], unresolvedRules: string[]): Promise<void> => {
    setSaving(true)
    try {
      await api('/api/group/config', { method: 'PUT', body: { ...config, resolvedRules, unresolvedRules }, query: { dept: deptCode } })
      Toast.success('已保存。之后分析的群问题按新标准判；以前的要按新标准重判，点「按新标准重新分析」')
      onSaved()
      setReOpen(true)
    } catch (e) {
      Toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }
  const reanalyze = async (): Promise<void> => {
    setStarting(true)
    try {
      await api('/api/issues/analyze', { body: { from: ymdOf(range[0]), to: ymdOf(range[1]) }, query: { dept: deptCode } })
      Toast.success('已开始重新分析，在后台跑，进度在「群问题」页右上角')
      setReOpen(false)
    } catch (e) {
      Toast.error((e as Error).message)
    } finally {
      setStarting(false)
    }
  }
  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-title">是否解决的标准</div>
        <div className="panel-desc">
          AI 判断每个群问题「已解决 / 未解决」就按下面的条目来（原样写进给 AI 的说明里），一行一条，满足任意一条就判成那个状态；都对不上的判「判断不了」。
          写清楚什么话、什么情况算，可以举例子，比如「员工说『我们这边优化一下』算已解决」。
          改了之后，新分析的群问题按新标准判；以前的要点「按新标准重新分析」才会重判（会调 AI、花 token）。哪一类经常判错，就改这里的标准再重新分析；个别问题判错了，在「群问题」里打开那个问题，用「主管复核」改处理人和状态。
        </div>
        <div className="rule-row" style={{ alignItems: 'flex-start' }}><span>算已解决<em>满足任意一条就判已解决</em></span></div>
        <TextArea value={res} onChange={setRes} autosize={{ minRows: 5, maxRows: 14 }} />
        <div className="rule-row" style={{ alignItems: 'flex-start', marginTop: 16 }}><span>算未解决<em>只有这些情况才判未解决</em></span></div>
        <TextArea value={unres} onChange={setUnres} autosize={{ minRows: 4, maxRows: 12 }} />
        <div className="form-actions">
          <Button theme="solid" loading={saving} disabled={!dirty} onClick={() => void save(lines(res), lines(unres))}>保存</Button>
          <Button disabled={!dirty} onClick={() => { setRes(toText(config.resolvedRules, defaults.resolved)); setUnres(toText(config.unresolvedRules, defaults.unresolved)) }}>撤销改动</Button>
          <Popconfirm title="恢复默认标准？" content="会删掉本部门改过的标准，恢复成平台默认的。" onConfirm={() => void save([], [])}>
            <Button type="danger" disabled={isDefault}>恢复默认</Button>
          </Popconfirm>
          <Button onClick={() => setReOpen(true)}>按新标准重新分析</Button>
          <span className="footnote" style={{ marginLeft: 'auto' }}>{isDefault ? '现在用的是默认标准' : '现在用的是本部门改过的标准'}</span>
        </div>
      </div>
      <ThresholdPanel deptCode={deptCode} config={config} onSaved={onSaved} />
      <Modal title="按新标准重新分析" visible={reOpen} onCancel={() => setReOpen(false)} onOk={() => void reanalyze()} okText="开始" confirmLoading={starting}>
        <div className="stack" style={{ gap: 12, paddingBottom: 8 }}>
          <div className="notice" style={{ marginTop: 0 }}>
            选要重判的日期，选中那天到今天的群问题都会按现在的标准重新让 AI 判一遍（大约每个群每天 1 次调用；11-16 ~ 12-01 全部重判约 260 次、40 万 tokens）。
            考核要用哪个月的数据，就从那个月 1 号选起。
          </div>
          <DatePicker type="dateRange" value={range} style={{ width: 280 }} disabledDate={(d) => !!d && d.getTime() > Date.now()}
            onChange={(v) => { if (Array.isArray(v) && v[0] && v[1]) setRange([v[0] as Date, v[1] as Date]) }} />
        </div>
      </Modal>
    </div>
  )
}

/** 同步记录：每次同步的结果、挂靠提醒、采集中断 */
const RunsTab: React.FC<{ runs: Run[] }> = ({ runs }) => {
  const last = runs.find((r) => r.status === 'success')
  return (
    <div className="stack">
      {last?.detail?.warnings?.length ? (
        <div className="notice error" style={{ marginTop: 0 }}>
          <b>最近一次同步的提醒</b>
          {last.detail.warnings.map((w) => <div key={w}>· {w}</div>)}
        </div>
      ) : null}
      {last?.detail?.gaps?.length ? (
        <div className="notice" style={{ marginTop: 0 }}>
          <b>机器人采集中断过（这些时间段的群消息可能不全）</b>
          {last.detail.gaps.map((g) => <div key={`${g.agent_name}${g.start}`}>· {g.agent_name}：{fmtTime(g.start)} ~ {fmtTime(g.end)}（{dur(g.seconds)}）</div>)}
        </div>
      ) : null}
      <div className="panel" style={{ padding: 0, overflow: 'hidden' }}>
        <Table rowKey="id" size="small" dataSource={runs} pagination={false} empty="还没有同步过"
          columns={[
            { title: '开始', dataIndex: 'startedAt', width: 150, render: (v: number) => <span style={{ whiteSpace: 'nowrap' }}>{fmtTime(v)}</span> },
            { title: '方式', dataIndex: 'trigger', width: 120, render: (v: string, r: Run) => (v === 'auto' ? '自动' : `手动 · ${r.triggeredBy}`) },
            { title: '时间段', key: 'range', width: 200, render: (_: unknown, r: Run) => <span style={{ whiteSpace: 'nowrap' }}>{day(r.rangeBegin)} ~ {day(r.rangeEnd)}</span> },
            { title: '结果', dataIndex: 'status', width: 80, render: (v: string) => (v === 'success' ? <span className="pill-tag success">成功</span> : v === 'running' ? <span className="pill-tag">进行中</span> : <span className="pill-tag danger">失败</span>) },
            {
              title: '内容', key: 'd',
              render: (_: unknown, r: Run) => r.error ? <span style={{ color: '#8E3420' }}>{r.error}</span> : r.detail
                ? `${r.detail.rooms} 个群、${r.detail.messages} 条消息${r.detail.staff != null ? `，${r.detail.staff} 个员工在群里说过话` : ''}${r.detail.warnings?.length ? `；提醒 ${r.detail.warnings.length} 条` : ''}`
                : '—'
            }
          ]} />
      </div>
    </div>
  )
}

interface RecRow {
  day: string; rooms: number; archiveCnt: number; platformCnt: number; missingCnt: number; missingAfter: number; skippedCnt: number; gapSec: number
  detail: { missingByRoom?: Record<string, number>; gaps?: Array<{ agent: string; start: number; end: number }> }; checkedAt: number
}
interface RecResp {
  list: RecRow[]; cleanStreak: number
  check: { total: number; failed: number; recorded: number; firstPass: number; retryPass: number; fixed: number; fixedMsgs: number }
}

/**
 * 每天对账：归档服务里本部门的群消息 和 平台入库的逐条核对（缺的当场补存）；机器人采集中断另列。
 * 下面是 AI 输出的程序校验统计：每条消息都分配、编号不越界（一次通过 / 重跑后通过 / 程序补齐）
 */
const ReconcileTab: React.FC<{ deptCode: string }> = ({ deptCode }) => {
  const [data, setData] = useState<RecResp | null>(null)
  const [range, setRange] = useState<[Date, Date] | null>(null)
  const [running, setRunning] = useState(false)
  const load = useCallback(() => {
    api<RecResp>('/api/group/reconcile', { query: { dept: deptCode } }).then(setData).catch((e) => Toast.error((e as Error).message))
  }, [deptCode])
  useEffect(load, [load])
  const run = async (): Promise<void> => {
    let from: string, to: string
    if (range) { from = ymdOf(range[0]); to = ymdOf(range[1]) } else {
      const y = new Date(); y.setDate(y.getDate() - 1)
      const f = new Date(); f.setDate(f.getDate() - 7)
      from = ymdOf(f); to = ymdOf(y)
    }
    setRunning(true)
    try {
      const list = await api<RecRow[]>('/api/group/reconcile', { body: { from, to }, query: { dept: deptCode } })
      const fixed = list.reduce((s, r) => s + r.missingCnt, 0)
      Toast.success(`已核对 ${list.length} 天${fixed ? `，补存了 ${fixed} 条` : '，没有漏拉'}`)
      load()
    } catch (err) {
      Toast.error((err as Error).message)
    } finally {
      setRunning(false)
    }
  }
  if (!data) return <Spin />
  const c = data.check
  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <div className="panel-title" style={{ margin: 0 }}>群消息每天对账</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <DatePicker type="dateRange" value={range ?? undefined} style={{ width: 240 }} placeholder={['默认前 7 天', '到昨天']}
              disabledDate={(d) => !!d && d.getTime() > Date.now() - 86400000} onChange={(v) => setRange(Array.isArray(v) && v[0] && v[1] ? [v[0] as Date, v[1] as Date] : null)} />
            <Button loading={running} onClick={() => void run()}>立即核对</Button>
          </div>
        </div>
        <div className="panel-desc" style={{ marginBottom: 0 }}>
          每天凌晨 1 点后自动把前 7 天重新核一遍：归档服务里本部门算的群的消息，和平台存下来的逐条比对，缺的当场补存。
          全是员工的内部群、别的部门的群按群筛选本来就不收，单独列「不收」。机器人掉线期间的消息归档服务里也没有、对账对不出来，所以采集中断也单独列出。
          <div style={{ marginTop: 6 }}>
            <b>截到昨天，连续 {data.cleanStreak} 天无漏拉</b>（补存后不缺、采集没中断）。
          </div>
        </div>
      </div>
      <div className="panel" style={{ padding: 0, overflow: 'hidden' }}>
        <Table rowKey="day" size="small" dataSource={data.list} pagination={false} empty="还没有对过账，点「立即核对」"
          columns={[
            { title: '日期', dataIndex: 'day', width: 110 },
            { title: '群', dataIndex: 'rooms', width: 60 },
            { title: '归档服务', dataIndex: 'archiveCnt', width: 90 },
            { title: '平台已有', dataIndex: 'platformCnt', width: 90 },
            {
              title: '缺的（已补存）', key: 'miss', width: 150,
              render: (_: unknown, r: RecRow) => r.missingCnt
                ? <Tooltip content={Object.entries(r.detail.missingByRoom || {}).map(([k, v]) => `${k}：${v} 条`).join('；')}>
                    <span style={{ color: r.missingAfter ? '#9C3B26' : undefined }}>{r.missingCnt} 条{r.missingAfter ? `，补后还缺 ${r.missingAfter}` : '，已补齐'}</span>
                  </Tooltip>
                : <span className="pill-tag success">0</span>
            },
            { title: '不收（内部群等）', dataIndex: 'skippedCnt', width: 130 },
            {
              title: '采集中断', key: 'gap', width: 160,
              render: (_: unknown, r: RecRow) => r.gapSec
                ? <Tooltip content={(r.detail.gaps || []).map((g) => `${g.agent}：${fmtTime(g.start).slice(11, 16)} ~ ${fmtTime(g.end).slice(11, 16)}`).join('；')}>
                    <span style={{ color: '#9C3B26' }}>{dur(r.gapSec)}</span>
                  </Tooltip>
                : '没有'
            },
            {
              title: '结果', key: 'ok', width: 90,
              render: (_: unknown, r: RecRow) => (!r.missingAfter && !r.gapSec ? <span className="pill-tag success">无漏拉</span> : <span className="pill-tag danger">有问题</span>)
            },
            { title: '核对时间', dataIndex: 'checkedAt', render: (v: number) => <span className="kpi-cell-sub">{fmtTime(v)}</span> }
          ]} />
      </div>
      <div className="panel">
        <div className="panel-title">AI 输出校验（最近 31 天）</div>
        <div className="panel-desc" style={{ marginBottom: 0 }}>
          程序校验 AI 的输出：问题里的消息编号必须是当天这个群的、每条消息最多属于一个问题、每条消息都要分到某个问题或归为无关消息、处理人和依据原话对得上。
          没通过就带着具体错误让 AI 重跑；重跑后还有个别消息没分配的，程序把它们当无关消息补上（不编造问题），记在这里。
          <div style={{ marginTop: 6 }}>
            分析 {c.total} 次{c.failed ? `（失败 ${c.failed} 次）` : ''}；有校验记录的 {c.recorded} 次：一次通过 {c.firstPass}，重跑后通过 {c.retryPass}，程序补齐 {c.fixed} 次（共 {c.fixedMsgs} 条消息）。
            {c.recorded < c.total - c.failed ? ` 另有 ${c.total - c.failed - c.recorded} 次是校验记录上线前分析的，没有记录。` : ''}
          </div>
        </div>
      </div>
    </div>
  )
}

/** 设置 → 对公群：归档服务状态、立即同步、员工挂靠、群筛选、同步记录（只有开了对公群的部门有） */
const GroupSettingsTab: React.FC = () => {
  const { dept } = useAuth()
  const [status, setStatus] = useState<Status | null>(null)
  // 只有对公群的部门（渠道事业部）没有「员工挂靠」：成员在「设置 → 成员」里勾选，勾上就挂好了
  const hasStaffTab = dept?.webChat !== false
  const [tab, setTab] = useState(hasStaffTab ? 'staff' : 'config')
  const [syncOpen, setSyncOpen] = useState(false)
  const [range, setRange] = useState<[Date, Date] | null>(null)
  const [starting, setStarting] = useState(false)
  const wasRunning = useRef(false)

  const load = useCallback(() => {
    if (!dept) return
    api<Status>('/api/group/status', { query: { dept: dept.code } })
      .then((s) => {
        setStatus(s)
        if (wasRunning.current && !s.progress) Toast.success('对公群同步完成')
        wasRunning.current = !!s.progress
      })
      .catch((e) => Toast.error((e as Error).message))
  }, [dept])
  useEffect(load, [load])
  useEffect(() => {
    if (!status?.progress) return
    const t = setInterval(load, 2000)
    return () => clearInterval(t)
  }, [status?.progress, load])

  if (!dept) return null
  const a = status?.archive
  const lastOk = status?.runs.find((r) => r.status === 'success')

  const start = async (): Promise<void> => {
    if (!range) return void Toast.warning('先选时间段')
    setStarting(true)
    try {
      const b = Math.floor(new Date(range[0].getFullYear(), range[0].getMonth(), range[0].getDate()).getTime() / 1000)
      const e = Math.floor(new Date(range[1].getFullYear(), range[1].getMonth(), range[1].getDate(), 23, 59, 59).getTime() / 1000)
      await api('/api/group/sync', { body: { begin: b, end: Math.min(e, Math.floor(Date.now() / 1000)) }, query: { dept: dept.code } })
      setSyncOpen(false)
      Toast.success('已开始同步')
      load()
    } catch (err) {
      Toast.error((err as Error).message)
    } finally {
      setStarting(false)
    }
  }

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <div className="panel-title" style={{ margin: 0 }}>对公群同步</div>
          <Button onClick={() => setSyncOpen(true)} disabled={!!status?.progress}>立即同步</Button>
        </div>
        <div className="panel-desc" style={{ marginBottom: 0 }}>
          群消息来自企业微信机器人，每 10 分钟自动同步；群聊停下 30 分钟后由 AI 整理成「群问题」，挂到处理人名下
          {dept.webChat === false ? `（在「会话记录」「群问题」里看；处理人是在「设置 → 成员」里勾选的${dept.name}成员）。` : '（「会话记录」里按来源「对公群」查看）。'}
          {dept.kpiTemplate === 'tech' && '技术支持部第二项（对公群）按群问题计分。'}
          {status && <> {dept.kpiTemplate === 'none' ? '本部门成员处理' : '计入考核'}的群问题 {status.sessionTotal} 个；最近同步 {lastOk ? fmtTime(lastOk.finishedAt) : '—'}；</>}
          {a?.configured === false ? '还没配群聊归档服务。' : a?.ok === false ? `归档服务连不上：${a.error}` : (a?.agents || []).map((g) => `采集端 ${g.name}${g.online ? '在线' : '离线'}`).join('、')}
          {status?.progress && <span className="pill-tag" style={{ marginLeft: 8 }}>正在同步 · {PHASE[status.progress.phase] || ''}{status.progress.total ? ` ${status.progress.done}/${status.progress.total}` : ''}</span>}
        </div>
      </div>
      {lastOk?.detail?.warnings?.length ? (
        <div className="notice error" style={{ marginTop: 0 }}>有 {lastOk.detail.warnings.length} 条挂靠提醒，见「同步记录」。</div>
      ) : null}

      <Tabs type="button" activeKey={tab} onChange={setTab} keepDOM={false}>
        {hasStaffTab && <TabPane tab="员工挂靠" itemKey="staff"><div style={{ paddingTop: 16 }}><StaffTab deptCode={dept.code} /></div></TabPane>}
        <TabPane tab="群筛选" itemKey="config">
          <div style={{ paddingTop: 16 }}>{status ? <ConfigTab deptCode={dept.code} config={status.config} onSaved={load} /> : <Spin />}</div>
        </TabPane>
        <TabPane tab="是否解决的标准" itemKey="rules">
          <div style={{ paddingTop: 16 }}>{status ? <RulesTab deptCode={dept.code} config={status.config} defaults={status.ruleDefaults} onSaved={load} /> : <Spin />}</div>
        </TabPane>
        <TabPane tab="同步记录" itemKey="runs"><div style={{ paddingTop: 16 }}><RunsTab runs={status?.runs || []} /></div></TabPane>
        <TabPane tab="每天对账" itemKey="reconcile"><div style={{ paddingTop: 16 }}><ReconcileTab deptCode={dept.code} /></div></TabPane>
      </Tabs>

      <Modal title="同步对公群" visible={syncOpen} onCancel={() => setSyncOpen(false)} onOk={() => void start()} okText="开始同步" confirmLoading={starting}>
        <div className="stack" style={{ gap: 12, paddingBottom: 8 }}>
          <div className="notice" style={{ marginTop: 0 }}>平时每 10 分钟会自动同步，不用手动点。改了群筛选，想马上把以前的群消息补进来，就选时间段重新同步；改了员工挂靠不用重新同步，群问题会马上挂到新的人名下。</div>
          <DatePicker type="dateRange" value={range ?? undefined} style={{ width: 280 }}
            disabledDate={(d) => !!d && d.getTime() > Date.now()}
            onChange={(v) => setRange(Array.isArray(v) && v[0] && v[1] ? [v[0] as Date, v[1] as Date] : null)} />
        </div>
      </Modal>
    </div>
  )
}

export default GroupSettingsTab
