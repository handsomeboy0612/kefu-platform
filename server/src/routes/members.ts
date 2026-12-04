/**
 * 成员接口。
 * - 主管：只看、只改自己部门的成员（班次、参与考核），可以从 SaleSmartly 重新拉取
 * - 总管理员：能看这个项目的全部成员，还能把人分到别的部门
 * - 没有在线客服的部门（渠道事业部）：成员是总管理员勾选的企业微信员工（/api/members/wecom）
 */
import type { FastifyInstance } from 'fastify'
import { audit, HttpError, listDepartments, requireAdmin, resolveDepartment } from '../auth'
import { query, execute, now } from '../db'
import { deptProjectId, pullMembers, SHIFT_KEYS, SHIFT_LABELS, toView, type MemberRow, type ShiftKey } from '../members'
import { describeFetchError } from '../services/salesmartly'
import { setWecomMember, wecomCandidates } from '../wecom-members'
import { refreshIssueSessions } from '../issues/sessions'

export async function memberRoutes(app: FastifyInstance): Promise<void> {
  /** 没有在线客服的部门：成员名单 + 本部门群里的企业微信员工（候选人） */
  app.get('/api/members/wecom', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    if (dept.webChat) throw new HttpError(400, `${dept.name}的成员从 SaleSmartly 拉取`)
    try {
      return { success: true, data: await wecomCandidates(dept) }
    } catch (err) {
      throw new HttpError(502, `从群聊归档服务取员工失败：${describeFetchError(err)}`)
    }
  })

  /** 勾上 / 取消一个企业微信员工（只有总管理员能改） */
  app.put('/api/members/wecom/:userId', async (req) => {
    requireAdmin(req)
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    if (dept.webChat) throw new HttpError(400, `${dept.name}的成员从 SaleSmartly 拉取`)
    const userId = String((req.params as { userId: string }).userId || '')
    if (!userId) throw new HttpError(400, '没有指定员工')
    const on = !!(req.body as { member?: boolean } | undefined)?.member
    let r
    try {
      r = await setWecomMember(dept, userId, on, req.user!.username)
    } catch (err) {
      throw new HttpError(400, describeFetchError(err))
    }
    await audit(req, on ? 'wecom_member_add' : 'wecom_member_remove', `${r.nickname || userId}(${userId})`, { name: r.name }, dept.id)
    // 群问题按新名单挂到人名下（会话记录、看板用的那份）
    await refreshIssueSessions(dept).catch((e) => console.error('[issues] 群问题写进会话记录失败', e))
    return { success: true, data: { member: on, name: r.name } }
  })
  /** 成员列表。管理员带 scope=all 时返回整个项目（含别的部门、未分配的人） */
  app.get('/api/members', async (req) => {
    const q = req.query as { dept?: string; scope?: string }
    const dept = await resolveDepartment(req, q.dept)
    const projectId = await deptProjectId(dept)
    if (!projectId) return { success: true, data: { projectId: '', list: [], lastPulledAt: 0 } }

    const all = req.user!.role === 'admin' && q.scope === 'all'
    const rows = await query<MemberRow>(
      `SELECT * FROM members WHERE project_id = ? ${all ? '' : 'AND department_id = ?'}
       ORDER BY active DESC, nickname`,
      all ? [projectId] : [projectId, dept.id]
    )
    const [last] = await query<{ t: number | null }>('SELECT MAX(last_seen_at) t FROM members WHERE project_id = ?', [projectId])
    const depts = await listDepartments()
    return { success: true, data: { projectId, list: rows.map((r) => toView(r, depts)), lastPulledAt: Number(last?.t || 0) } }
  })

  /** 从 SaleSmartly 重新拉一次成员 */
  app.post('/api/members/pull', async (req) => {
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    let r
    try {
      r = await pullMembers(dept)
    } catch (err) {
      throw new HttpError(400, describeFetchError(err))
    }
    await audit(req, 'members_pull', dept.code, r, dept.id)
    return { success: true, data: r }
  })

  /** 改一个成员：班次、参与考核；总管理员还能改部门 */
  app.put('/api/members/:id', async (req) => {
    const user = req.user!
    const dept = await resolveDepartment(req, (req.query as { dept?: string }).dept)
    const id = Number((req.params as { id: string }).id)
    const [m] = await query<MemberRow>('SELECT * FROM members WHERE id = ?', [id])
    if (!m) throw new HttpError(404, '成员不存在')
    // 主管只能改自己部门的人；管理员只能改当前部门项目里的人
    if (m.project_id !== (await deptProjectId(dept))) throw new HttpError(403, '不是本部门 SaleSmartly 项目里的成员')
    if (user.role !== 'admin' && m.department_id !== dept.id) throw new HttpError(403, '只能改本部门的成员')

    const body = (req.body || {}) as { shift?: string | null; participate?: boolean; departmentCode?: string | null }
    const sets: string[] = []
    const params: unknown[] = []
    const changed: Record<string, unknown> = {}

    if ('shift' in body) {
      const shift = body.shift === null || body.shift === '' ? null : String(body.shift)
      if (shift !== null && !SHIFT_KEYS.includes(shift as ShiftKey)) throw new HttpError(400, '班次不对')
      sets.push('shift = ?')
      params.push(shift)
      changed.shift = shift ? SHIFT_LABELS[shift as ShiftKey] : '自动'
    }
    if ('participate' in body) {
      sets.push('participate = ?')
      params.push(body.participate ? 1 : 0)
      changed.participate = !!body.participate
    }
    if ('departmentCode' in body) {
      if (user.role !== 'admin') throw new HttpError(403, '只有总管理员能把成员分到别的部门')
      if (!dept.webChat) throw new HttpError(400, `${dept.name}的成员是勾选的企业微信员工，不能分到别的部门`)
      let deptId: number | null = null
      if (body.departmentCode) {
        const target = (await listDepartments()).find((d) => d.code === body.departmentCode)
        if (!target) throw new HttpError(400, '部门不存在')
        if (!target.webChat) throw new HttpError(400, `${target.name}没有 SaleSmartly，成员在${target.name}的「成员」里勾选企业微信员工`)
        deptId = target.id
      }
      sets.push('department_id = ?')
      params.push(deptId)
      changed.department = body.departmentCode || '未分配'
    }
    if (!sets.length) throw new HttpError(400, '没有要改的内容')

    await execute(`UPDATE members SET ${sets.join(', ')}, updated_at = ?, updated_by = ? WHERE id = ?`, [...params, now(), user.username, id])
    await audit(req, 'member_update', `${m.nickname}(${m.sys_user_id})`, changed, dept.id)
    const [row] = await query<MemberRow>('SELECT * FROM members WHERE id = ?', [id])
    return { success: true, data: toView(row, await listDepartments()) }
  })
}
