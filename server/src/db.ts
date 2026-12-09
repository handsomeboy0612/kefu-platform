/**
 * MySQL 连接与建表。时间一律存 unix 秒（BIGINT），和归档服务、原评分系统保持一致。
 */
import mysql, { PoolConnection, ResultSetHeader } from 'mysql2/promise'
import { config } from './config'

export const pool = mysql.createPool({
  ...config.mysql,
  charset: 'utf8mb4',
  timezone: '+08:00',
  connectionLimit: 10,
  waitForConnections: true
})

// 每个连接都用北京时间：FROM_UNIXTIME / DATE 这类按天拆分的都在数据库里算，
// 不能依赖 MySQL 服务自己的时区（这台机器的 MySQL 启动时还是美东时间，按天统计会差 13 小时）
pool.on('connection', (conn) => {
  conn.query("SET time_zone = '+08:00'")
})

export async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const [rows] = await pool.query(sql, params)
  return rows as T[]
}

export async function execute(sql: string, params: unknown[] = []): Promise<ResultSetHeader> {
  const [res] = await pool.query(sql, params)
  return res as ResultSetHeader
}

export const now = (): number => Math.floor(Date.now() / 1000)

/**
 * 在一个事务里执行，出错自动回滚。
 * readCommitted：用读已提交隔离级别（DELETE 不加间隙锁，并发整段替换同一张表时不容易死锁）
 */
export async function transaction<T>(fn: (conn: PoolConnection) => Promise<T>, opts: { readCommitted?: boolean } = {}): Promise<T> {
  const conn = await pool.getConnection()
  try {
    if (opts.readCommitted) await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await conn.beginTransaction()
    const r = await fn(conn)
    await conn.commit()
    return r
  } catch (err) {
    await conn.rollback()
    throw err
  } finally {
    conn.release()
  }
}

/** 幂等建表：启动时执行，重复执行无副作用。后续功能搬迁时在这里追加表 */
const SCHEMA: string[] = [
  // 部门：客服部 / 技术支持部 / 渠道事业部，各自的考核规则模板与功能开关
  `CREATE TABLE IF NOT EXISTS departments (
    id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    code          VARCHAR(32)  NOT NULL,
    name          VARCHAR(64)  NOT NULL,
    kpi_template  VARCHAR(16)  NOT NULL,          -- cs = 客服部五项规则；tech = 技术支持部两项 + 主管评分；none = 没有绩效考核
    group_chat    TINYINT      NOT NULL DEFAULT 0, -- 是否启用对公群数据源
    sort          INT          NOT NULL DEFAULT 0,
    created_at    BIGINT       NOT NULL,
    UNIQUE KEY uk_code (code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 登录账号：admin = 总管理员（看全部部门）；manager = 部门主管（只看自己部门）
  `CREATE TABLE IF NOT EXISTS accounts (
    id                    INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    username              VARCHAR(64)  NOT NULL,
    display_name          VARCHAR(64)  NOT NULL,
    role                  VARCHAR(16)  NOT NULL,
    department_id         INT UNSIGNED NULL,
    password_hash         VARCHAR(100) NOT NULL,
    must_change_password  TINYINT      NOT NULL DEFAULT 1,
    disabled              TINYINT      NOT NULL DEFAULT 0,
    created_at            BIGINT       NOT NULL,
    last_login_at         BIGINT       NOT NULL DEFAULT 0,
    UNIQUE KEY uk_username (username)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 登录会话：只存 token 的哈希，数据库泄露也拿不到可用的登录凭证
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash  CHAR(64)     NOT NULL PRIMARY KEY,
    account_id  INT UNSIGNED NOT NULL,
    created_at  BIGINT       NOT NULL,
    expires_at  BIGINT       NOT NULL,
    ip          VARCHAR(64)  NOT NULL DEFAULT '',
    KEY idx_account (account_id),
    KEY idx_expires (expires_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  // 系统设置（键值，值为 JSON）：SaleSmartly、AI 接口、归档服务地址等
  `CREATE TABLE IF NOT EXISTS settings (
    \`key\`       VARCHAR(64) NOT NULL PRIMARY KEY,
    value       JSON        NOT NULL,
    updated_at  BIGINT      NOT NULL,
    updated_by  VARCHAR(64) NOT NULL DEFAULT ''
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  // 操作日志：谁在什么时候改了什么，考核有争议时可查
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    account_id     INT UNSIGNED NULL,
    username       VARCHAR(64)  NOT NULL DEFAULT '',
    department_id  INT UNSIGNED NULL,
    action         VARCHAR(64)  NOT NULL,
    target         VARCHAR(255) NOT NULL DEFAULT '',
    detail         JSON         NULL,
    ip             VARCHAR(64)  NOT NULL DEFAULT '',
    created_at     BIGINT       NOT NULL,
    KEY idx_created (created_at),
    KEY idx_action (action, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 客服成员：从 SaleSmartly 项目拉下来，按 (项目, sys_user_id) 唯一。
  // 没有在线客服的部门（渠道事业部）：管理员勾选企业微信员工，project_id = 'wecom:部门代码'，sys_user_id 由平台生成（9e12 起的正数，不会和 SaleSmartly 撞）
  // 一个人只属于一个部门；班次 NULL = 按 SaleSmartly 分组名自动判断；active=0 = 已不在项目里（离职 / 移出）
  `CREATE TABLE IF NOT EXISTS members (
    id             INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    project_id     VARCHAR(64)  NOT NULL,
    sys_user_id    BIGINT       NOT NULL,
    nickname       VARCHAR(128) NOT NULL DEFAULT '',
    email          VARCHAR(128) NOT NULL DEFAULT '',
    group_names    VARCHAR(512) NOT NULL DEFAULT '',
    department_id  INT UNSIGNED NULL,
    shift          VARCHAR(16)  NULL,
    participate    TINYINT      NOT NULL DEFAULT 1,
    active         TINYINT      NOT NULL DEFAULT 1,
    first_seen_at  BIGINT       NOT NULL,
    last_seen_at   BIGINT       NOT NULL,
    updated_at     BIGINT       NOT NULL DEFAULT 0,
    updated_by     VARCHAR(64)  NOT NULL DEFAULT '',
    UNIQUE KEY uk_member (project_id, sys_user_id),
    KEY idx_dept (department_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // SaleSmartly 会话（按项目存一份，部门按负责客服所在部门看）
  `CREATE TABLE IF NOT EXISTS ss_sessions (
    project_id      VARCHAR(64)  NOT NULL,
    session_id      VARCHAR(64)  NOT NULL,
    chat_user_id    VARCHAR(128) NOT NULL DEFAULT '',
    customer_name   VARCHAR(255) NOT NULL DEFAULT '',
    sys_user_id     BIGINT       NOT NULL DEFAULT 0,
    channel         INT          NOT NULL DEFAULT 0,
    channel_id      BIGINT       NOT NULL DEFAULT 0,
    start_time      BIGINT       NOT NULL,
    end_time        BIGINT       NOT NULL DEFAULT 0,
    assign_time     BIGINT       NOT NULL DEFAULT 0,
    star_score      TINYINT      NOT NULL DEFAULT 0,
    quality_score   INT          NOT NULL DEFAULT 0,
    tags            TEXT         NULL,
    msg_count       INT          NOT NULL DEFAULT 0,
    user_msg_count  INT          NOT NULL DEFAULT 0,
    kf_msg_count    INT          NOT NULL DEFAULT 0,
    msgs_synced     TINYINT      NOT NULL DEFAULT 0,  -- 聊天记录是否已拉到本地
    msg_fail        TINYINT      NOT NULL DEFAULT 0,  -- 聊天记录连续拉取失败次数，到 3 次不再自动重试
    synced_at       BIGINT       NOT NULL,
    PRIMARY KEY (project_id, session_id),
    KEY idx_start (project_id, start_time),
    KEY idx_member (project_id, sys_user_id, start_time)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 会话聊天记录（已整理成客户 / 客服 / 机器人 / 系统四类，内部事件已去掉）
  `CREATE TABLE IF NOT EXISTS ss_messages (
    id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    project_id   VARCHAR(64)   NOT NULL,
    session_id   VARCHAR(64)   NOT NULL,
    mid          VARCHAR(64)   NOT NULL DEFAULT '',
    sender_type  VARCHAR(10)   NOT NULL,
    sender_name  VARCHAR(128)  NOT NULL DEFAULT '',
    content      MEDIUMTEXT    NOT NULL,
    msg_type     INT           NOT NULL DEFAULT 0,
    send_time    BIGINT        NOT NULL,
    image_url    VARCHAR(1024) NOT NULL DEFAULT '',
    recalled     TINYINT       NOT NULL DEFAULT 0,
    KEY idx_session (project_id, session_id, send_time)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 每次同步的记录（自动 / 手动），数据状态里看
  `CREATE TABLE IF NOT EXISTS sync_runs (
    id                BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    project_id        VARCHAR(64)  NOT NULL,
    source            VARCHAR(16)  NOT NULL DEFAULT 'ss',
    \`trigger\`         VARCHAR(16)  NOT NULL,          -- auto / manual
    triggered_by      VARCHAR(64)  NOT NULL DEFAULT '',
    range_begin       BIGINT       NOT NULL,
    range_end         BIGINT       NOT NULL,
    status            VARCHAR(16)  NOT NULL,          -- running / success / failed
    started_at        BIGINT       NOT NULL,
    finished_at       BIGINT       NOT NULL DEFAULT 0,
    sessions_fetched  INT          NOT NULL DEFAULT 0,
    sessions_new      INT          NOT NULL DEFAULT 0,
    messages_synced   INT          NOT NULL DEFAULT 0,
    messages_failed   INT          NOT NULL DEFAULT 0,
    error             TEXT         NULL,
    KEY idx_project (project_id, started_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // AI 质检结果：每个会话一条（重评覆盖）。status=failed 表示从来没评成功过，error 里是原因
  `CREATE TABLE IF NOT EXISTS ai_scores (
    project_id     VARCHAR(64)   NOT NULL,
    session_id     VARCHAR(64)   NOT NULL,
    department_id  INT UNSIGNED  NOT NULL,
    status         VARCHAR(8)    NOT NULL,
    total_score    DECIMAL(4,1)  NULL,
    grade          VARCHAR(8)    NOT NULL DEFAULT '',
    dimensions     JSON          NULL,   -- [{name, weight, score}]
    highlights     JSON          NULL,
    issues         JSON          NULL,
    summary        TEXT          NULL,
    improvement    TEXT          NULL,
    raw            JSON          NULL,   -- AI 原始输出（提示词要求的其他字段都在这里）
    error          TEXT          NULL,
    model          VARCHAR(64)   NOT NULL DEFAULT '',
    prompt_hash    CHAR(12)      NOT NULL DEFAULT '',
    tokens_in      INT           NOT NULL DEFAULT 0,
    tokens_out     INT           NOT NULL DEFAULT 0,
    scored_by      VARCHAR(64)   NOT NULL DEFAULT '',  -- 账号名；自动评分是 auto
    scored_at      BIGINT        NOT NULL,
    reviewed       TINYINT       NOT NULL DEFAULT 0,   -- 主管人工复核过
    reviewed_by    VARCHAR(64)   NOT NULL DEFAULT '',
    reviewed_at    BIGINT        NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, session_id),
    KEY idx_dept (department_id, scored_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 群内员工挂靠：企业微信 user_id → SaleSmartly 成员（sys_user_id = 0 表示没挂上）
  `CREATE TABLE IF NOT EXISTS wg_staff (
    user_id      VARCHAR(128) NOT NULL PRIMARY KEY,
    nickname     VARCHAR(128) NOT NULL DEFAULT '',   -- 群昵称（如「技术支持部-蒋海军」），没有就用个人昵称
    raw_name     VARCHAR(128) NOT NULL DEFAULT '',   -- 消息里的个人昵称
    sys_user_id  BIGINT       NOT NULL DEFAULT 0,
    manual       TINYINT      NOT NULL DEFAULT 0,    -- 1 = 手动指定（自动匹配不覆盖）
    last_seen_at BIGINT       NOT NULL DEFAULT 0,
    updated_by   VARCHAR(64)  NOT NULL DEFAULT '',
    updated_at   BIGINT       NOT NULL DEFAULT 0
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 对公群原始消息（选中的群，同步时整批存下来），AI 分问题按消息编号引用
  `CREATE TABLE IF NOT EXISTS wg_messages (
    msg_id       VARCHAR(128) NOT NULL PRIMARY KEY,
    room_id      VARCHAR(128) NOT NULL,
    sender_id    VARCHAR(128) NOT NULL DEFAULT '',
    sender_name  VARCHAR(128) NOT NULL DEFAULT '',
    is_staff     TINYINT      NOT NULL DEFAULT 0,
    is_self      TINYINT      NOT NULL DEFAULT 0,
    msg_type     INT          NOT NULL DEFAULT 0,
    content      MEDIUMTEXT   NOT NULL,
    at_list      JSON         NULL,
    refer_id     VARCHAR(128) NOT NULL DEFAULT '',
    send_time    BIGINT       NOT NULL,
    KEY idx_room_time (room_id, send_time)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 归档服务里的群属于哪个企业（云雾、涟溯两个机器人各采各企业的群，数据合在一起算）：同步时整表刷新，
  // 群问题、会话记录、群筛选按它标出企业
  `CREATE TABLE IF NOT EXISTS wg_rooms (
    room_id      VARCHAR(128) NOT NULL PRIMARY KEY,
    room_name    VARCHAR(255) NOT NULL DEFAULT '',
    corp_id      VARCHAR(64)  NOT NULL DEFAULT '',
    corp_name    VARCHAR(128) NOT NULL DEFAULT '',   -- 采集这个群的机器人所在企业（如「涟溯科技」）
    agent_name   VARCHAR(64)  NOT NULL DEFAULT '',   -- 采集它的机器人账号
    updated_at   BIGINT       NOT NULL DEFAULT 0
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // AI 识别出的对公群问题（一个问题可以跨天，算在开始那天）
  `CREATE TABLE IF NOT EXISTS wg_issues (
    id              BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    department_id   INT UNSIGNED NOT NULL,
    room_id         VARCHAR(128) NOT NULL,
    room_name       VARCHAR(255) NOT NULL DEFAULT '',
    day             CHAR(10)     NOT NULL,             -- 问题开始那天（北京时间）
    updated_day     CHAR(10)     NOT NULL,             -- 最后一次被哪天的分析改过
    anchor_msg_id   VARCHAR(128) NOT NULL,             -- 问题的第一条消息（核对 / 修改按它对应，重跑后也能找回）
    summary         TEXT         NOT NULL,
    customer_ids    JSON         NOT NULL,
    message_ids     JSON         NOT NULL,
    handler_user_id VARCHAR(128) NOT NULL DEFAULT '',  -- 企微 user_id；空 = 没人处理
    handler_reason  TEXT         NULL,
    helper_ids      JSON         NULL,
    status          VARCHAR(12)  NOT NULL,             -- resolved / unresolved / unknown
    resolved_msg_id VARCHAR(128) NOT NULL DEFAULT '',
    evidence        TEXT         NULL,
    first_customer_at BIGINT     NOT NULL DEFAULT 0,
    first_reply_at  BIGINT       NOT NULL DEFAULT 0,   -- 处理人第一次回应（含「稍等」）
    resolved_at     BIGINT       NOT NULL DEFAULT 0,
    created_at      BIGINT       NOT NULL,
    KEY idx_dept_day (department_id, day),
    KEY idx_room_day (room_id, day)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 每个群每天的 AI 分析记录：缓存（输入没变不重调 AI）+ 回滚信息（重跑时撤回这一天的改动）
  `CREATE TABLE IF NOT EXISTS wg_issue_runs (
    department_id  INT UNSIGNED NOT NULL,
    room_id        VARCHAR(128) NOT NULL,
    day            CHAR(10)     NOT NULL,
    chain_hash     CHAR(64)     NOT NULL,     -- 这天的消息 + 之前各天的结果 + 提示词版本 + 模型
    out_hash       CHAR(64)     NOT NULL DEFAULT '',
    status         VARCHAR(8)   NOT NULL,     -- ok / failed
    error          TEXT         NULL,
    output         JSON         NULL,         -- 校验通过的 AI 输出
    applied        TINYINT      NOT NULL DEFAULT 0,
    created_issue_ids JSON      NULL,
    prev_states    JSON         NULL,         -- 这天改过的旧问题改之前的样子
    model          VARCHAR(64)  NOT NULL DEFAULT '',
    tokens_in      INT          NOT NULL DEFAULT 0,
    tokens_out     INT          NOT NULL DEFAULT 0,
    attempts       INT          NOT NULL DEFAULT 0,
    updated_at     BIGINT       NOT NULL,
    PRIMARY KEY (department_id, room_id, day)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 主管对 AI 标出的客户反馈（投诉 / 抱怨 / 表扬）的判定，按消息对应，AI 重跑也不会丢
  `CREATE TABLE IF NOT EXISTS wg_feedback_marks (
    department_id INT UNSIGNED NOT NULL,
    msg_id        VARCHAR(128) NOT NULL,
    decision      VARCHAR(8)   NOT NULL,             -- ok = 算 / no = 不算
    kind          VARCHAR(12)  NULL,                 -- 主管改的类型（complaint / mild / praise），NULL = 按 AI 的
    target_user   VARCHAR(128) NULL,                 -- 主管改的针对谁（企微 user_id），NULL = 按 AI 的
    updated_by    VARCHAR(64)  NOT NULL DEFAULT '',
    updated_at    BIGINT       NOT NULL,
    PRIMARY KEY (department_id, msg_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 主管对问题的核对和修改（按群 + 问题第一条消息对应，AI 重跑也不会丢）
  `CREATE TABLE IF NOT EXISTS wg_issue_marks (
    department_id    INT UNSIGNED NOT NULL,
    room_id          VARCHAR(128) NOT NULL,
    anchor_msg_id    VARCHAR(128) NOT NULL,
    boundary_ok      TINYINT      NULL,      -- 问题边界对不对（1 对 / 0 不对 / NULL 没核对）
    handler_ok       TINYINT      NULL,
    status_ok        TINYINT      NULL,
    note             TEXT         NULL,
    override_handler VARCHAR(128) NULL,      -- 主管改的处理人（企微 user_id；空串 = 没人处理）
    override_status  VARCHAR(12)  NULL,
    updated_by       VARCHAR(64)  NOT NULL DEFAULT '',
    updated_at       BIGINT       NOT NULL,
    PRIMARY KEY (department_id, room_id, anchor_msg_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 绩效考核的人工剔除：reply = 回复率扣分剔除（复核后认为不该扣），bad_review = 差评申诉剔除
  `CREATE TABLE IF NOT EXISTS kpi_exemptions (
    project_id  VARCHAR(64)  NOT NULL,
    session_id  VARCHAR(64)  NOT NULL,
    kind        VARCHAR(16)  NOT NULL,
    created_by  VARCHAR(64)  NOT NULL DEFAULT '',
    created_at  BIGINT       NOT NULL,
    PRIMARY KEY (project_id, session_id, kind)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 技术支持部每月人工录入：主管评分、投诉、扣分（按部门 + 月份 + 客服）
  `CREATE TABLE IF NOT EXISTS kpi_manual (
    department_id  INT UNSIGNED NOT NULL,
    month          CHAR(7)      NOT NULL,   -- YYYY-MM
    sys_user_id    BIGINT       NOT NULL,
    data           JSON         NOT NULL,
    updated_by     VARCHAR(64)  NOT NULL DEFAULT '',
    updated_at     BIGINT       NOT NULL,
    PRIMARY KEY (department_id, month, sys_user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 绩效快照：每次生成报表按「部门 + 时段」存一份（同一时段重新生成会覆盖），可回看历史
  `CREATE TABLE IF NOT EXISTS kpi_snapshots (
    id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    department_id  INT UNSIGNED NOT NULL,
    range_begin    BIGINT       NOT NULL,
    range_end      BIGINT       NOT NULL,
    template       VARCHAR(8)   NOT NULL,
    rules          JSON         NOT NULL,
    results        JSON         NOT NULL,
    created_by     VARCHAR(64)  NOT NULL DEFAULT '',
    created_at     BIGINT       NOT NULL,
    UNIQUE KEY uk_range (department_id, range_begin, range_end)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 主管手动改分（技术支持部）：按「部门 + 报表时段 + 人 + 哪一格」存，重新生成同一时段的报表不覆盖；
  // field = p1 / p2 / p3 / supervisor / total
  `CREATE TABLE IF NOT EXISTS kpi_overrides (
    department_id  INT UNSIGNED NOT NULL,
    range_begin    BIGINT       NOT NULL,
    range_end      BIGINT       NOT NULL,
    sys_user_id    BIGINT       NOT NULL,
    field          VARCHAR(16)  NOT NULL,
    score          DECIMAL(6,1) NOT NULL,
    reason         VARCHAR(500) NOT NULL,
    updated_by     VARCHAR(64)  NOT NULL DEFAULT '',
    updated_at     BIGINT       NOT NULL,
    PRIMARY KEY (department_id, range_begin, range_end, sys_user_id, field)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 改分留痕：每次改 / 恢复一条，记改前改后、当时的系统分、理由、谁、什么时候
  `CREATE TABLE IF NOT EXISTS kpi_override_logs (
    id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    department_id  INT UNSIGNED NOT NULL,
    range_begin    BIGINT       NOT NULL,
    range_end      BIGINT       NOT NULL,
    sys_user_id    BIGINT       NOT NULL,
    field          VARCHAR(16)  NOT NULL,
    action         VARCHAR(8)   NOT NULL,           -- set / clear
    system_score   DECIMAL(6,1) NULL,
    before_score   DECIMAL(6,1) NULL,
    after_score    DECIMAL(6,1) NULL,
    reason         VARCHAR(500) NOT NULL DEFAULT '',
    created_by     VARCHAR(64)  NOT NULL DEFAULT '',
    created_at     BIGINT       NOT NULL,
    KEY idx_range (department_id, range_begin, range_end, sys_user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 群问题评分明细里主管改的分（首次响应 / 平均响应 / 处理时效 / 是否解决）：按问题的第一条消息对应（重新分析后也能找回），
  // pct = 得该项分值的百分之几（分值在考核规则里改了也不乱）。算进处理人的第二项
  `CREATE TABLE IF NOT EXISTS wg_issue_score_overrides (
    department_id  INT UNSIGNED NOT NULL,
    room_id        VARCHAR(128) NOT NULL,
    anchor_msg_id  VARCHAR(128) NOT NULL,
    item           VARCHAR(16)  NOT NULL,
    pct            DECIMAL(6,2) NOT NULL,
    reason         VARCHAR(500) NOT NULL,
    updated_by     VARCHAR(64)  NOT NULL DEFAULT '',
    updated_at     BIGINT       NOT NULL,
    PRIMARY KEY (department_id, room_id, anchor_msg_id, item)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 群问题改分留痕（分数按当时的分值记分数，不是百分比）
  `CREATE TABLE IF NOT EXISTS wg_issue_score_logs (
    id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    department_id  INT UNSIGNED NOT NULL,
    room_id        VARCHAR(128) NOT NULL,
    anchor_msg_id  VARCHAR(128) NOT NULL,
    issue_id       BIGINT       NOT NULL,
    item           VARCHAR(16)  NOT NULL,
    action         VARCHAR(8)   NOT NULL,           -- set / clear
    full_score     DECIMAL(6,1) NOT NULL,
    system_score   DECIMAL(6,1) NULL,
    before_score   DECIMAL(6,1) NULL,
    after_score    DECIMAL(6,1) NULL,
    reason         VARCHAR(500) NOT NULL DEFAULT '',
    created_by     VARCHAR(64)  NOT NULL DEFAULT '',
    created_at     BIGINT       NOT NULL,
    KEY idx_issue (department_id, room_id, anchor_msg_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 每天对账：归档服务的群消息条数 和 平台入库条数按部门按天核对（漏的当场补存）；采集中断按归档服务的存活打点算
  `CREATE TABLE IF NOT EXISTS wg_reconcile (
    department_id  INT UNSIGNED NOT NULL,
    day            CHAR(10)     NOT NULL,
    rooms          INT          NOT NULL DEFAULT 0,      -- 本部门算的群（有消息的）
    archive_cnt    INT          NOT NULL DEFAULT 0,      -- 归档服务里这些群这天的消息
    platform_cnt   INT          NOT NULL DEFAULT 0,      -- 核对时平台里已经有的
    missing_cnt    INT          NOT NULL DEFAULT 0,      -- 核对时平台缺的（当场补存）
    missing_after  INT          NOT NULL DEFAULT 0,      -- 补存后还缺的（应该是 0）
    skipped_cnt    INT          NOT NULL DEFAULT 0,      -- 按群筛选不收的群（内部群、别的部门的群）的消息
    gap_sec        INT          NOT NULL DEFAULT 0,      -- 机器人采集中断的时长
    detail         JSON         NULL,                    -- 缺的按群、中断区间
    checked_at     BIGINT       NOT NULL,
    PRIMARY KEY (department_id, day)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 主管复核群问题（2026-12-09 起，推翻 12-02「完全以 AI 为准」）：按问题第一条消息对应，重新分析后也找得回；
  // 有这一行 = 复核过；handler / status 为 NULL = 没改（按 AI 的），handler = '' = 改成没人处理
  `CREATE TABLE IF NOT EXISTS wg_issue_corrections (
    department_id  INT UNSIGNED NOT NULL,
    room_id        VARCHAR(128) NOT NULL,
    anchor_msg_id  VARCHAR(128) NOT NULL,
    handler        VARCHAR(128) NULL,
    status         VARCHAR(12)  NULL,
    reason         VARCHAR(500) NOT NULL DEFAULT '',
    updated_by     VARCHAR(64)  NOT NULL DEFAULT '',
    updated_at     BIGINT       NOT NULL,
    PRIMARY KEY (department_id, room_id, anchor_msg_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS wg_issue_correction_logs (
    id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    department_id  INT UNSIGNED NOT NULL,
    room_id        VARCHAR(128) NOT NULL,
    anchor_msg_id  VARCHAR(128) NOT NULL,
    issue_id       BIGINT       NOT NULL,
    action         VARCHAR(8)   NOT NULL,            -- confirm AI 判得对 / save 改了 / clear 恢复 AI 判断（回到待复核）
    before_handler VARCHAR(128) NULL,
    before_status  VARCHAR(12)  NULL,
    after_handler  VARCHAR(128) NULL,
    after_status   VARCHAR(12)  NULL,
    reason         VARCHAR(500) NOT NULL DEFAULT '',
    created_by     VARCHAR(64)  NOT NULL DEFAULT '',
    created_at     BIGINT       NOT NULL,
    KEY idx_issue (department_id, room_id, anchor_msg_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 群问题切分抽查：一次随机抽一批问题，逐个标「切分对 / 不对」，算准确率
  `CREATE TABLE IF NOT EXISTS wg_issue_samples (
    id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    department_id  INT UNSIGNED NOT NULL,
    day_from       CHAR(10)     NOT NULL,
    day_to         CHAR(10)     NOT NULL,
    size           INT          NOT NULL,
    created_by     VARCHAR(64)  NOT NULL DEFAULT '',
    created_at     BIGINT       NOT NULL,
    KEY idx_dept (department_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS wg_issue_sample_items (
    sample_id      BIGINT UNSIGNED NOT NULL,
    seq            INT          NOT NULL,
    issue_id       BIGINT UNSIGNED NOT NULL,
    room_id        VARCHAR(128) NOT NULL,
    anchor_msg_id  VARCHAR(128) NOT NULL,
    summary        VARCHAR(500) NOT NULL DEFAULT '',
    verdict        VARCHAR(8)   NULL,                    -- ok 切分对 / bad 不对 / NULL 还没核
    note           VARCHAR(500) NOT NULL DEFAULT '',
    checked_by     VARCHAR(64)  NOT NULL DEFAULT '',
    checked_at     BIGINT       NOT NULL DEFAULT 0,
    PRIMARY KEY (sample_id, seq)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
]

/** 给已有的表补列（MySQL 8 没有 ADD COLUMN IF NOT EXISTS） */
async function addColumn(table: string, column: string, ddl: string): Promise<void> {
  const [row] = await query<{ n: number }>(
    'SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]
  )
  if (!Number(row?.n)) await execute(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
}

export async function ensureSchema(): Promise<void> {
  for (const sql of SCHEMA) await execute(sql)
  // 群消息带引用前缀（企业微信「这是一条引用/回复消息：」/「This is a quote/reply:」）：zh / en / 空
  await addColumn('wg_messages', 'quote_kind', "quote_kind VARCHAR(4) NOT NULL DEFAULT '' AFTER refer_id")
  await execute(
    `UPDATE wg_messages SET quote_kind = IF(content LIKE '这是一条引用/回复消息%', 'zh', 'en')
     WHERE quote_kind = '' AND (content LIKE '这是一条引用/回复消息%' OR content LIKE 'This is a quote/reply%')`
  )
  // 群内员工是哪个企业的账号（同一个人的云雾、涟溯账号是两行，挂靠时要分得清）
  await addColumn('wg_staff', 'corp_name', "corp_name VARCHAR(128) NOT NULL DEFAULT '' AFTER raw_name")
  // AI 给的置信度（0~1，提示词 issue-v9 起有；以前分析的是 NULL）
  await addColumn('wg_issues', 'confidence', 'confidence DECIMAL(3,2) NULL AFTER status')
  // AI 输出的程序校验结果：第一次漏分 / 编号不对几条、重试后怎样、程序补齐几条（工单 TK-20261204-0027 验收第 3 条）
  await addColumn('wg_issue_runs', 'check_info', 'check_info JSON NULL AFTER attempts')
  // 部门有没有在线客服（SaleSmartly）：0 = 只有对公群（渠道事业部），成员由管理员勾选企业微信员工，不从 SaleSmartly 拉
  await addColumn('departments', 'web_chat', 'web_chat TINYINT NOT NULL DEFAULT 1 AFTER group_chat')
  // 会话来源：ss = SaleSmartly；wg = 对公群里 AI 整理出的群问题（渠道号 -2）
  await addColumn('ss_sessions', 'source', "source VARCHAR(8) NOT NULL DEFAULT 'ss' AFTER session_id")
  await addColumn('ss_sessions', 'room_id', "room_id VARCHAR(128) NOT NULL DEFAULT '' AFTER source")
  // 群会话内容指纹：重复同步时内容没变就不重写消息
  await addColumn('ss_sessions', 'content_sig', "content_sig CHAR(64) NOT NULL DEFAULT '' AFTER room_id")
  // 群问题（source = 'wg'）：对应的问题编号、状态（AI 判的）、摘要
  await addColumn('ss_sessions', 'issue_id', "issue_id BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER content_sig")
  await addColumn('ss_sessions', 'issue_status', "issue_status VARCHAR(12) NOT NULL DEFAULT '' AFTER issue_id")
  await addColumn('ss_sessions', 'issue_summary', "issue_summary VARCHAR(255) NOT NULL DEFAULT '' AFTER issue_status")
  // 群问题的首次响应 / 平均响应 / 处理时长（秒，按处理人算；没有就是 NULL），绩效第二项和单题分用
  await addColumn('ss_sessions', 'issue_first_sec', 'issue_first_sec INT NULL AFTER issue_summary')
  await addColumn('ss_sessions', 'issue_avg_sec', 'issue_avg_sec INT NULL AFTER issue_first_sec')
  await addColumn('ss_sessions', 'issue_resolve_sec', 'issue_resolve_sec INT NULL AFTER issue_avg_sec')
  // 处理期间处理人最长多久没同步进度（秒，处理时效用）、难度（1 简单 / 2 一般 / 3 疑难）
  await addColumn('ss_sessions', 'issue_sync_gap_sec', 'issue_sync_gap_sec INT NULL AFTER issue_resolve_sec')
  await addColumn('ss_sessions', 'issue_difficulty', 'issue_difficulty TINYINT NOT NULL DEFAULT 1 AFTER issue_sync_gap_sec')
  // 主管标的难度（NULL = 没标，按简单算）；状态加了「交接完整 handed / 交接不完整 handed_part」
  await addColumn('wg_issue_marks', 'difficulty', 'difficulty TINYINT NULL AFTER override_status')
  // 群问题（提示词 issue-v4）：交接（前一处理人、交接情况）、依赖上游、AI 建议的难度、AI 标出的客户反馈
  await addColumn('wg_issues', 'handed_from', "handed_from VARCHAR(128) NOT NULL DEFAULT '' AFTER helper_ids")
  await addColumn('wg_issues', 'handover', "handover VARCHAR(8) NOT NULL DEFAULT '' AFTER handed_from")
  await addColumn('wg_issues', 'upstream', 'upstream TINYINT NOT NULL DEFAULT 0 AFTER handover')
  await addColumn('wg_issues', 'difficulty_ai', 'difficulty_ai TINYINT NOT NULL DEFAULT 1 AFTER upstream')
  await addColumn('wg_issues', 'feedback', 'feedback JSON NULL AFTER evidence')
  await addColumn('wg_issue_marks', 'override_handed_from', 'override_handed_from VARCHAR(128) NULL AFTER difficulty')
  await addColumn('wg_issue_marks', 'override_handover', 'override_handover VARCHAR(8) NULL AFTER override_handed_from')
  await addColumn('wg_issue_marks', 'override_upstream', 'override_upstream TINYINT NULL AFTER override_handover')
  // 会话记录里的群问题：交接人（成员）、交接情况、依赖上游、是不是按被 @ 的人算的
  await addColumn('ss_sessions', 'issue_handed_from_sys', 'issue_handed_from_sys BIGINT NOT NULL DEFAULT 0 AFTER issue_difficulty')
  await addColumn('ss_sessions', 'issue_handover', "issue_handover VARCHAR(8) NOT NULL DEFAULT '' AFTER issue_handed_from_sys")
  await addColumn('ss_sessions', 'issue_upstream', 'issue_upstream TINYINT NOT NULL DEFAULT 0 AFTER issue_handover')
  // 1 = 我方没人回复、按问题里被 @ 的本部门的人算的（以前是「当班负责人兜底」，2026-11-27 去掉了）
  await addColumn('ss_sessions', 'issue_duty', 'issue_duty TINYINT NOT NULL DEFAULT 0 AFTER issue_upstream')
  // 晾着客户（程序按消息时间算：客户说话后超过 1 小时 / 2 小时没有任何员工回应的次数）
  await addColumn('ss_sessions', 'issue_ignored1h', 'issue_ignored1h TINYINT NOT NULL DEFAULT 0 AFTER issue_duty')
  await addColumn('ss_sessions', 'issue_ignored2h', 'issue_ignored2h TINYINT NOT NULL DEFAULT 0 AFTER issue_ignored1h')
  await addColumn('wg_issue_marks', 'override_ignored', 'override_ignored TINYINT NULL AFTER override_upstream')
  // 群问题首次响应从什么时候开始算（秒）：节假日阶梯、扣吃饭时间用
  await addColumn('ss_sessions', 'issue_first_from', 'issue_first_from BIGINT NOT NULL DEFAULT 0 AFTER issue_ignored2h')
  // 按时间切段的群会话（会话 ID wg_ 开头，source 是 wg 或 wgr；群问题是 wgi_ 开头）2026-11-26 弃用，删掉
  const OLD = "s.source IN ('wg', 'wgr') AND s.session_id LIKE 'wg\\_%'"
  await execute(`DELETE m FROM ss_messages m JOIN ss_sessions s ON s.project_id = m.project_id AND s.session_id = m.session_id WHERE ${OLD}`)
  await execute(`DELETE sc FROM ai_scores sc JOIN ss_sessions s ON s.project_id = sc.project_id AND s.session_id = sc.session_id WHERE ${OLD}`)
  await execute(`DELETE s FROM ss_sessions s WHERE ${OLD}`)
  // 同步结果的补充信息（对公群的挂靠提醒、采集中断等）
  await addColumn('sync_runs', 'detail', 'detail JSON NULL')
  // 早期建的这几张表没写排序规则，用了 MySQL 默认的 utf8mb4_0900_ai_ci，和会话表 JOIN 会报排序规则冲突
  for (const t of ['kpi_exemptions', 'kpi_manual']) {
    const [row] = await query<{ c: string }>(
      'SELECT TABLE_COLLATION c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [t]
    )
    if (row && row.c !== 'utf8mb4_unicode_ci') await execute(`ALTER TABLE ${t} CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
  }
  // 勾选成员（渠道事业部）第一版的 sys_user_id 是负数，平台很多地方按 > 0 认「挂上了成员」，会话记录、群问题都认不出来；
  // 换成 9e12 + |原值|（见 wecom-members.ts 的 WECOM_ID_BASE）。先改引用它的表，最后改成员表；只动负数，可重复执行
  const W = "LIKE 'wecom:%'"
  const BASE = 9_000_000_000_000
  await execute(`UPDATE wg_staff w JOIN members m ON m.sys_user_id = w.sys_user_id AND m.project_id ${W} SET w.sys_user_id = ? - w.sys_user_id WHERE w.sys_user_id < 0`, [BASE])
  await execute(`UPDATE ss_sessions SET sys_user_id = ? - sys_user_id WHERE project_id ${W} AND sys_user_id < 0`, [BASE])
  await execute(`UPDATE ss_sessions SET issue_handed_from_sys = ? - issue_handed_from_sys WHERE project_id ${W} AND issue_handed_from_sys < 0`, [BASE])
  const fixed = await execute(`UPDATE members SET sys_user_id = ? - sys_user_id WHERE project_id ${W} AND sys_user_id < 0`, [BASE])
  if (fixed.affectedRows) console.log(`[db] ${fixed.affectedRows} 个勾选成员的编号从负数换成正数`)
}
