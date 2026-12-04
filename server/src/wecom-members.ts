/**
 * 没有在线客服的部门（渠道事业部）的成员：总管理员勾选企业微信员工，不从 SaleSmartly 拉（他们没有 SaleSmartly 账号）。
 *
 * - 候选人：本部门算进来的群（按「设置 → 对公群 → 群筛选」）里的员工（归档服务的群成员快照：是员工、还在群里），
 *   加上已经勾过的人（就算现在不在这些群里了，也能取消）
 * - 勾上 = 建一个成员（project_id = 'wecom:部门代码'，sys_user_id 由平台生成：从 WECOM_ID_BASE 往上加，名字 = 群昵称去掉部门前缀），
 *   同时把这个企业微信账号手动挂到他名下（wg_staff.manual = 1，别的部门同步时的自动匹配不会改掉）
 * - 取消 = 删掉这个成员，挂靠恢复成「没挂上」
 * - 已经被手动挂到别的部门成员名下的人不能勾（要先到那个部门的「员工挂靠」里改掉）；自动匹配挂上的可以勾，以这里为准
 *
 * 群问题按企业微信账号记处理人，成员一勾上（或取消），群问题马上按新的名单挂到人名下，不用重新分析。
 */
import { execute, now, query } from './db'
import { listDepartments, type Department } from './auth'
import { getDeptSetting } from './settings'
import { getGroupConfig, roomCounted } from './group/config'
import { fetchGroupMembers, fetchGroups, fetchStaff } from './services/archive'
import { wecomProjectId } from './members'
import { stripDept } from './group/sync'

/**
 * 勾选成员的 sys_user_id 从这里往上加：必须是正数（平台很多地方用 sys_user_id > 0 判断「挂上了成员」），
 * 又远大于 SaleSmartly 的成员 ID（2026-12 是 119 万 ~ 134 万），不会撞；在 JS 安全整数范围内。
 * 2026-12-04 第一版用的负数，会话记录、群问题都认不出来，启动时 db.ts 会把负数换成这个范围
 */
export const WECOM_ID_BASE = 9_000_000_000_000

export interface WecomCandidate {
  userId: string
  /** 群昵称（如「渠道事业部-吴双」） */
  nickname: string
  /** 成员名字（勾上后显示的名字：群昵称去掉部门前缀） */
  name: string
  /** 在本部门几个群里 */
  rooms: number
  /** 最近一次在算进来的群里说话（平台同步到的；0 = 没说过） */
  lastSeenAt: number
  /** 已经是本部门成员 */
  member: boolean
  /** 群昵称带部门名（「渠道事业部-…」），建议勾 */
  suggested: boolean
  /** 已经被手动挂到别的部门的成员名下（「技术支持部 · 王智」），不能勾；空 = 可以勾 */
  lockedBy: string
  /** 现在被自动匹配挂到的人（勾上后以这里为准） */
  autoMapped: string
}

interface StaffRow { user_id: string; nickname: string; raw_name: string; sys_user_id: number; manual: number; last_seen_at: number }
interface MemberLite { sys_user_id: number; nickname: string; project_id: string; department_id: number | null }

const ROOM_CONCURRENCY = 8

/** 全部成员按 sys_user_id 索引（看某个挂靠属于哪个部门的谁） */
async function memberIndex(): Promise<Map<number, MemberLite>> {
  const rows = await query<MemberLite>('SELECT sys_user_id, nickname, project_id, department_id FROM members')
  return new Map(rows.map((r) => [Number(r.sys_user_id), r]))
}

const label = (m: MemberLite | undefined, depts: Department[]): string =>
  m ? `${depts.find((d) => d.id === m.department_id)?.name || '未分配部门'} · ${m.nickname}` : '其他成员'

/** 本部门的成员名单 + 候选人 */
export async function wecomCandidates(dept: Department): Promise<WecomCandidate[]> {
  const cfg = await getDeptSetting(dept.code, 'archive')
  const gc = await getGroupConfig(dept)
  const projectId = wecomProjectId(dept)

  // 本部门算进来的群里的员工，数一下在几个群里
  const groups = (await fetchGroups(cfg)).filter((g) => roomCounted(gc, g.room_id, g.room_name))
  const seen = new Map<string, { nickname: string; rooms: number }>()
  const queue = groups.map((g) => g.room_id)
  await Promise.all(Array.from({ length: Math.min(ROOM_CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const roomId = queue.shift()!
      let ms
      try { ms = await fetchGroupMembers(cfg, roomId) } catch { continue }
      for (const m of ms) {
        if (m.is_staff !== 1 || m.left_at || !m.user_id) continue
        const s = seen.get(m.user_id) || { nickname: m.nickname, rooms: 0 }
        s.rooms++
        if (!s.nickname && m.nickname) s.nickname = m.nickname
        seen.set(m.user_id, s)
      }
    }
  }))

  const staff = new Map((await query<StaffRow>('SELECT user_id, nickname, raw_name, sys_user_id, manual, last_seen_at FROM wg_staff')).map((s) => [s.user_id, s]))
  const members = await memberIndex()
  const depts = await listDepartments()
  const ours = (s: StaffRow | undefined): boolean => !!s && Number(s.sys_user_id) !== 0 && members.get(Number(s.sys_user_id))?.project_id === projectId

  // 已经勾过、但现在不在这些群里的人也列出来
  for (const s of staff.values()) if (ours(s) && !seen.has(s.user_id)) seen.set(s.user_id, { nickname: s.nickname, rooms: 0 })

  const out: WecomCandidate[] = []
  for (const [userId, v] of seen) {
    const s = staff.get(userId)
    const nickname = v.nickname || s?.nickname || s?.raw_name || userId
    const sysUserId = Number(s?.sys_user_id || 0)
    const member = ours(s)
    const other = !member && sysUserId !== 0 ? members.get(sysUserId) : undefined
    out.push({
      userId,
      nickname,
      name: member ? members.get(sysUserId)!.nickname : stripDept(nickname) || nickname,
      rooms: v.rooms,
      lastSeenAt: Number(s?.last_seen_at || 0),
      member,
      suggested: nickname.includes(dept.name),
      lockedBy: !member && s?.manual && sysUserId !== 0 ? label(other, depts) : '',
      autoMapped: !member && !s?.manual && sysUserId !== 0 ? label(other, depts) : ''
    })
  }
  // 已勾的在前，再是群昵称带部门名的，其余按在几个群里
  const rank = (c: WecomCandidate): number => (c.member ? 0 : c.suggested ? 1 : 2)
  return out.sort((a, b) => rank(a) - rank(b) || b.rooms - a.rooms || a.nickname.localeCompare(b.nickname, 'zh'))
}

/** 勾上 / 取消一个企业微信员工。返回成员名字（取消时为空） */
export async function setWecomMember(dept: Department, userId: string, on: boolean, by: string): Promise<{ name: string; nickname: string }> {
  const projectId = wecomProjectId(dept)
  const [s] = await query<StaffRow>('SELECT user_id, nickname, raw_name, sys_user_id, manual, last_seen_at FROM wg_staff WHERE user_id = ?', [userId])
  const sysUserId = Number(s?.sys_user_id || 0)
  const members = await memberIndex()
  const current = sysUserId !== 0 ? members.get(sysUserId) : undefined
  const isOurs = current?.project_id === projectId

  if (!on) {
    if (!isOurs) return { name: '', nickname: s?.nickname || '' }
    await execute('DELETE FROM members WHERE project_id = ? AND sys_user_id = ?', [projectId, sysUserId])
    await execute('UPDATE wg_staff SET sys_user_id = 0, manual = 0, updated_by = ?, updated_at = ? WHERE user_id = ?', [by, now(), userId])
    return { name: '', nickname: s?.nickname || '' }
  }

  if (isOurs) return { name: current!.nickname, nickname: s?.nickname || '' }
  if (s?.manual && sysUserId !== 0) {
    throw new Error(`这个人已经手动挂到「${label(current, await listDepartments())}」名下，要先到那个部门的「设置 → 对公群 → 员工挂靠」里改掉`)
  }
  // 群昵称：平台同步过的优先，没有就问归档服务
  let nickname = s?.nickname || s?.raw_name || ''
  if (!nickname) {
    const a = (await fetchStaff(await getDeptSetting(dept.code, 'archive'))).find((x) => x.user_id === userId)
    if (!a) throw new Error('归档服务里没有这个员工')
    nickname = a.nickname || userId
  }
  const name = (stripDept(nickname) || nickname).slice(0, 128)
  const [{ id }] = await query<{ id: number }>(
    "SELECT GREATEST(COALESCE(MAX(sys_user_id), 0), ?) + 1 AS id FROM members WHERE project_id LIKE 'wecom:%'", [WECOM_ID_BASE]
  )
  const t = now()
  await execute(
    `INSERT INTO members (project_id, sys_user_id, nickname, email, group_names, department_id, first_seen_at, last_seen_at, updated_at, updated_by)
     VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?)`,
    [projectId, Number(id), name, nickname.slice(0, 500), dept.id, t, t, t, by]
  )
  await execute(
    `INSERT INTO wg_staff (user_id, nickname, raw_name, sys_user_id, manual, last_seen_at, updated_by, updated_at) VALUES (?, ?, '', ?, 1, 0, ?, ?)
     ON DUPLICATE KEY UPDATE sys_user_id = VALUES(sys_user_id), manual = 1, updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`,
    [userId.slice(0, 128), nickname.slice(0, 128), Number(id), by, t]
  )
  return { name, nickname }
}

/** 企业微信员工 → 属于哪个「没有在线客服的部门」的成员（别的部门的员工挂靠里锁住，不让改） */
export async function wecomOwners(): Promise<Map<number, string>> {
  const depts = (await listDepartments()).filter((d) => !d.webChat)
  if (!depts.length) return new Map()
  const rows = await query<{ sys_user_id: number; nickname: string; project_id: string }>(
    'SELECT sys_user_id, nickname, project_id FROM members WHERE project_id IN (?)', [depts.map(wecomProjectId)]
  )
  return new Map(rows.map((r) => [Number(r.sys_user_id), `${depts.find((d) => wecomProjectId(d) === r.project_id)?.name || ''} · ${r.nickname}`]))
}
