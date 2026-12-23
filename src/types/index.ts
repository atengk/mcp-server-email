/**
 * 邮件服务核心数据类型与模型定义
 *
 * @author Ateng
 * @since 2026-10-08
 */

/**
 * 服务端与账户级执行策略模式 (Execution Policy)
 */
export type ExecutionPolicyMode = "full" | "read_only" | "draft_only";

/**
 * 工具动作安全分类
 */
export type ActionCategory = "read" | "download" | "mutate" | "draft" | "send";

/**
 * 邮件外发附件描述
 */
export interface OutboundAttachment {
  /** 附件文件名 */
  filename: string;
  /** 本地文件绝对路径或相对路径（受 Attachment Guard 约束） */
  path?: string;
  /** 直接内容字符串或二进制 Buffer（内存转发或内联内容） */
  content?: string | Buffer;
  /** 内容编码（如 base64、utf-8） */
  encoding?: string;
  /** 内容类型 (MIME Type) */
  contentType?: string;
}

/**
 * 邮件发送入参选项
 */
export interface SendEmailOptions {
  /** 收件人地址列表，多个地址以逗号分隔或数组传入 */
  to: string | string[];
  /** 邮件主题 */
  subject: string;
  /** 纯文本正文内容 */
  text?: string;
  /** HTML 格式正文内容 */
  html?: string;
  /** 抄送地址列表 */
  cc?: string | string[];
  /** 密送地址列表 */
  bcc?: string | string[];
  /** 附件清单 */
  attachments?: OutboundAttachment[];
  /** 原发件人地址覆盖（可选） */
  from?: string;
  /** 关联回复邮件的 Message-ID (RFC 822) */
  inReplyTo?: string;
  /** 关联会话引用链 Message-ID 集合 */
  references?: string | string[];
  /** 指定 RFC 5322 Message-ID（可选，便于草稿反查与归档关联） */
  messageId?: string;
}

/**
 * 邮件摘要信息（用于列表检索展示，严格贯彻 UID-First，不暴露瞬态 seq）
 */
export interface EmailSummary {
  /** 邮件全局唯一 UID */
  uid: number;
  /** 发件人地址 */
  from: string;
  /** 邮件主题 */
  subject: string;
  /** 接收日期 (ISO 格式) */
  date: string;
  /** 是否未读 */
  unseen: boolean;
  /** 是否包含附件 */
  hasAttachments: boolean;
  /** 简要文本预览（最多 150 字符） */
  preview?: string;
}

/**
 * 邮件附件元数据清单（不含原始二进制与大体积 Base64，保护 Token 经济性）
 */
export interface EmailAttachmentMetadata {
  /** 附件在邮件中的唯一标识 ID 或序号（如 "0", "1"） */
  id: string;
  /** 附件名称 */
  filename: string;
  /** 内容类型 (MIME Type) */
  contentType: string;
  /** 文件大小（字节） */
  size: number;
}

/**
 * 邮件详情数据
 */
export interface EmailDetail {
  /** 邮件 UID */
  uid: number;
  /** 发件人名称与地址全文本 */
  from: string;
  /** 发件人纯邮箱地址 */
  fromAddress?: string;
  /** RFC 5322 Reply-To 地址全文本列表 */
  replyTo?: string[];
  /** 首选 Reply-To 纯邮箱地址 */
  replyToAddress?: string;
  /** 收件人列表 */
  to: string[];
  /** 抄送列表 */
  cc?: string[];
  /** 邮件主题 */
  subject: string;
  /** 日期 */
  date: string;
  /** 原始纯文本正文（仅在显式开启 includeRaw 时按需返回，且受 100KB 上限保护） */
  text?: string;
  /** 原始 HTML 正文（仅在显式开启 includeRaw 时按需返回，且受 100KB 上限保护） */
  html?: string;
  /** 原始正文是否因超过 100KB 上限被截断 */
  rawTruncated?: boolean;
  /** 清洗提纯后的 Markdown 正文（默认必返，受 30KB 截断保护） */
  bodyMarkdown?: string;
  /** 邮件提纯正文是否因超过 30KB 阈值触发截断 */
  truncated?: boolean;
  /** 全局唯一 Message-ID (RFC 822) */
  messageId?: string;
  /** 关联上级 Message-ID */
  inReplyTo?: string;
  /** 会话线程引用链条 */
  references?: string[];
  /** 附件元数据清单（不含二进制数据） */
  attachments: EmailAttachmentMetadata[];
}

/**
 * 附件下载落盘结果
 */
export interface DownloadAttachmentResult {
  /** 附件在邮件中的唯一标识 ID 或序号 */
  attachmentId: string;
  /** 附件文件名 */
  filename: string;
  /** MIME 内容类型 */
  contentType: string;
  /** 附件文件字节大小 */
  size: number;
  /** 本地受管沙箱物理绝对路径 */
  filePath: string;
  /** 本地沙箱文件直达 URI (file://...) */
  fileUrl: string;
}

/**
 * 邮件检索过滤条件
 */
export interface SearchEmailFilter {
  /** 邮箱文件夹（支持别名如 inbox, drafts, trash, sent, archive, junk 或物理路径，默认 INBOX） */
  mailbox?: string;
  /** 全文检索关键字（匹配发件人、主题或正文，底层使用高兼容 RFC 3501 OR 组合检索） */
  query?: string;
  /** 发件人包含关键字或地址 */
  from?: string;
  /** 收件人包含关键字或地址 */
  to?: string;
  /** 主题包含关键字 */
  subject?: string;
  /** 仅查询未读邮件 */
  unseenOnly?: boolean;
  /** 仅查询星标/置顶邮件 */
  flaggedOnly?: boolean;
  /** 是否必须包含附件 */
  hasAttachment?: boolean;
  /** 附件探测最大窗口深度（默认 100，最大 500） */
  probeLimit?: number;
  /** 起始日期 (YYYY-MM-DD) */
  since?: string;
  /** 截止日期 (YYYY-MM-DD) */
  before?: string;
  /** 当前页码（从 1 开始，默认 1） */
  page?: number;
  /** 最大返回数量（默认 10） */
  limit?: number;
}

/**
 * 邮件多维检索分页结果
 */
export interface SearchEmailsResult {
  /** 当前页邮件摘要列表 */
  items: EmailSummary[];
  /** 匹配的总记录数（当 probeTruncated 为 true 时表示窗口内命中总数） */
  total: number;
  /** 当前页码 */
  page: number;
  /** 每页大小限制 */
  limit: number;
  /** 是否存在更多后续分页数据 */
  hasMore: boolean;
  /** 当启用 hasAttachment 窗口探测时，是否因超出探测窗口上限而仅扫描了最近部分邮件 */
  probeTruncated?: boolean;
  /** 窗口探测实际扫描的候选邮件数量 */
  scannedCount?: number;
}

/**
 * 单个邮箱文件夹状态指标
 */
export interface MailboxStatus {
  /** 物理邮箱文件夹路径 */
  mailbox: string;
  /** 邮件总数 */
  total: number;
  /** 未读邮件数 */
  unseen: number;
  /** 最近邮件数 */
  recent: number;
}

/**
 * 邮箱状态看板概览报告
 */
export interface MailboxStatusReport {
  /** 各文件夹状态明细列表 */
  mailboxes: MailboxStatus[];
  /** 统计范围内未读邮件总数 */
  totalUnseen: number;
  /** 统计范围内邮件总数 */
  totalMessages: number;
}

/**
 * SMTP 账户配置
 */
export interface SmtpConfig {
  /** SMTP 服务器主机地址 */
  host: string;
  /** 端口号 (如 465 或 587) */
  port: number;
  /** 是否开启 TLS/SSL */
  secure: boolean;
  /** 用户名/邮箱账号 */
  user: string;
  /** 授权码或密码 */
  pass: string;
  /** 默认发件人 (如 Name <user@example.com>) */
  from?: string;
  /** 是否允许自签名或不受信任 TLS 证书（默认 false） */
  allowInsecureTls?: boolean;
}

/**
 * IMAP 账户配置
 */
export interface ImapConfig {
  /** IMAP 服务器主机地址 */
  host: string;
  /** 端口号 (如 993) */
  port: number;
  /** 是否开启 TLS/SSL */
  secure: boolean;
  /** 用户名/邮箱账号 */
  user: string;
  /** 授权码或密码 */
  pass: string;
  /** 是否允许自签名或不受信任 TLS 证书（默认 false） */
  allowInsecureTls?: boolean;
}

/**
 * 完整邮箱账户画像（包含密码凭据，仅限服务端内部受控使用）
 */
export interface AccountProfile {
  /** 账户唯一标识，如 default, work, personal */
  id: string;
  /** 账户别名或名称 */
  name?: string;
  /** 关联邮箱地址 */
  email?: string;
  /** 账户级执行策略覆写（缺省继承全局 MCP_POLICY_MODE） */
  policyMode?: ExecutionPolicyMode;
  /** 账户级允许的外发收件人域名白名单（缺省继承全局 MCP_ALLOWED_RECIPIENT_DOMAINS） */
  allowedRecipientDomains?: string[];
  /** 账户级发信后是否自动归档至 Sent（缺省继承全局 MCP_SAVE_TO_SENT） */
  saveToSent?: boolean;
  /** 账户级是否允许自签名 TLS 证书（缺省继承全局 MCP_ALLOW_INSECURE_TLS） */
  allowInsecureTls?: boolean;
  /** SMTP 外发服务配置 */
  smtp?: SmtpConfig;
  /** IMAP 查收服务配置 */
  imap?: ImapConfig;
}

/**
 * 对外脱敏公开的账户画像（隐藏密码凭据）
 */
export interface SanitizedAccountProfile {
  /** 账户唯一标识 */
  id: string;
  /** 账户别名或名称 */
  name?: string;
  /** 关联邮箱地址 */
  email?: string;
  /** 是否为当前默认账户 */
  isDefault: boolean;
  /** 账户运行模式：full（收发一体）| send_only（纯发信模式）| receive_only（纯收信模式） */
  mode: "full" | "send_only" | "receive_only";
  /** 当前生效的执行策略 */
  policyMode: ExecutionPolicyMode;
  /** 当前生效的收件人域名白名单（空数组表示未限制） */
  allowedRecipientDomains?: string[];
  /** 发信后是否自动归档至 Sent */
  saveToSent?: boolean;
  /** 账户功能支持能力特性 */
  capabilities: {
    /** 是否支持通过 SMTP 外发邮件 */
    canSend: boolean;
    /** 是否支持通过 IMAP 检索与查收邮件 */
    canReceive: boolean;
  };
  /** SMTP 脱敏配置 */
  smtp?: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    from?: string;
  };
  /** IMAP 脱敏配置 */
  imap?: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
  };
}

/**
 * 单项服务连通性检查结果
 */
export interface ServiceCheckResult {
  /** 是否已配置该服务 */
  configured: boolean;
  /** 是否联通成功 */
  success: boolean;
  /** 服务器主机 */
  host?: string;
  /** 端口 */
  port?: number;
  /** 错误信息 */
  error?: string;
}

/**
 * 账户连通性综合体检报告
 */
export interface ConnectionVerifyReport {
  /** 检查的账户标识 */
  account: string;
  /** SMTP 检查结果 */
  smtp: ServiceCheckResult;
  /** IMAP 检查结果 */
  imap: ServiceCheckResult;
  /** 综合是否完全成功 */
  overallSuccess: boolean;
  /** 综合诊断汇总说明提示（包含当前运行模式与服务就绪状态） */
  message?: string;
}

/**
 * 邮件已读标记流转操作结果
 */
export interface MarkEmailReadResult {
  /** 操作是否成功 */
  success: boolean;
  /** 涉及修改的邮件数量 */
  count: number;
  /** 设置的目标已读状态 */
  read: boolean;
}

/**
 * 邮件星标标记操作结果
 */
export interface FlagEmailResult {
  /** 操作是否成功 */
  success: boolean;
  /** 涉及修改的邮件数量 */
  count: number;
  /** 设置的目标星标状态 */
  flagged: boolean;
}

/**
 * 邮件跨文件夹移动与软删除操作结果
 */
export interface MoveEmailResult {
  /** 操作是否成功 */
  success: boolean;
  /** 移动的邮件数量 */
  count: number;
  /** 源邮箱文件夹物理路径 */
  sourceMailbox: string;
  /** 目标邮箱文件夹物理路径 */
  targetMailbox: string;
}

/**
 * 创建草稿结果
 */
export interface CreateDraftResult {
  /** 是否创建成功 */
  success: boolean;
  /** 物理草稿箱路径 */
  mailbox: string;
  /** 新草稿的唯一 UID（优先来自 UIDPLUS，不支持时经 Message-ID 反查回填） */
  uid?: number;
  /** 新草稿的 RFC Message-ID */
  messageId?: string;
  /** 若为回复草稿，记录所关联的原邮件 Message-ID */
  inReplyTo?: string;
}

/**
 * 更新草稿结果（新写草稿 + 旧草稿软删入 Trash）
 */
export interface UpdateDraftResult {
  /** 是否更新成功 */
  success: boolean;
  /** 物理草稿箱路径 */
  mailbox: string;
  /** 新版草稿 UID */
  uid?: number;
  /** 被替换的旧草稿 UID */
  replacedUid: number;
  /** 旧草稿是否已成功软移至 Trash */
  archivedToTrash: boolean;
  /** 新草稿 RFC Message-ID */
  messageId?: string;
  /** 非致命告警信息（如旧草稿移入回收站失败） */
  warning?: string;
}

/**
 * 发送草稿结果
 */
export interface SendDraftResult {
  /** 是否发送成功 */
  success: boolean;
  /** 外发邮件 Message-ID */
  messageId: string;
  /** SMTP 接收投递的地址列表 */
  accepted: string[];
  /** 主收件人列表 */
  to: string[];
  /** 抄送列表 */
  cc?: string[];
  /** 邮件主题 */
  subject: string;
  /** 原草稿是否已软移至 Trash */
  archivedToTrash: boolean;
  /** 是否已同步归档至 Sent */
  savedToSent?: boolean;
  /** 非致命告警信息 */
  warning?: string;
}

/**
 * 转发邮件入参选项
 */
export interface ForwardEmailOptions {
  /** 被转发原邮件 UID */
  originalUid: number;
  /** 原邮件所在邮箱文件夹，默认 INBOX */
  mailbox?: string;
  /** 转发目标收件人 */
  to: string | string[];
  /** 抄送地址 */
  cc?: string | string[];
  /** 密送地址 */
  bcc?: string | string[];
  /** 附加在转发内容顶部的纯文本说明 */
  text?: string;
  /** 附加在转发内容顶部的 HTML 说明 */
  html?: string;
  /** 是否自动携带原邮件附件（默认 true） */
  includeAttachments?: boolean;
  /** 指定转发的原附件 ID 序号或文件名子集（传入时仅转发匹配项） */
  attachmentIds?: string[];
  /** 额外追加的本地或内联附件 */
  attachments?: OutboundAttachment[];
}

/**
 * 转发邮件结果
 */
export interface ForwardEmailResult {
  /** 新发出邮件的 Message-ID */
  messageId: string;
  /** SMTP 接收投递的地址列表 */
  accepted: string[];
  /** 收件人列表 */
  to: string[];
  /** 抄送列表 */
  cc?: string[];
  /** 转发邮件主题 */
  subject: string;
  /** 随邮件一并转发的原附件文件名清单 */
  forwardedAttachments: string[];
  /** 是否已同步归档至 Sent */
  savedToSent?: boolean;
  /** 非致命告警信息 */
  warning?: string;
}

/**
 * 会话线程中的单封邮件条目
 */
export interface ThreadMessageItem {
  /** 邮件 UID */
  uid: number;
  /** 邮件所在物理邮箱路径 */
  mailbox: string;
  /** 发件人 */
  from: string;
  /** 收件人列表 */
  to: string[];
  /** 抄送列表 */
  cc?: string[];
  /** 主题 */
  subject: string;
  /** 时间 (ISO 格式) */
  date: string;
  /** RFC Message-ID */
  messageId?: string;
  /** 关联上级 Message-ID */
  inReplyTo?: string;
  /** 引用链 */
  references?: string[];
  /** 提纯后的 Markdown 正文 */
  bodyMarkdown: string;
  /** 单封正文是否被截断 */
  truncated: boolean;
  /** 附件元数据清单 */
  attachments: EmailAttachmentMetadata[];
}

/**
 * 因线程预算截断而被省略的历史邮件索引项
 */
export interface ThreadOmittedItem {
  /** 邮件 UID */
  uid: number;
  /** 所在邮箱物理路径 */
  mailbox: string;
  /** 发件人 */
  from: string;
  /** 主题 */
  subject: string;
  /** 日期 */
  date: string;
}

/**
 * 跨目录会话线程聚合结果
 */
export interface EmailThreadResult {
  /** 查询锚点邮件 UID */
  anchorUid: number;
  /** 锚点邮件所在物理邮箱 */
  mailbox: string;
  /** 归一化后的会话主题 */
  subject: string;
  /** 线程重构策略：headers（RFC 线程头关联）| subject_fallback（缺头时归一化主题降级） */
  strategy: "headers" | "subject_fallback";
  /** 匹配的线程邮件总数 */
  totalMessages: number;
  /** 实际返回的邮件数 */
  returnedCount: number;
  /** 因数量或 Token 预算省略的较早邮件数 */
  omittedCount: number;
  /** 是否触发了数量或 60KB 总预算截断 */
  truncatedByBudget: boolean;
  /** 被省略的较早邮件轻量索引（便于按需再调 get_email_detail） */
  omittedMessages?: ThreadOmittedItem[];
  /** 按时间正序排列的会话邮件列表 */
  messages: ThreadMessageItem[];
}

/**
 * 内存提取的完整邮件及其附件二进制载荷（用于转发与草稿发送，避免落盘）
 */
export interface RawParsedEmail {
  uid: number;
  mailbox: string;
  from: string;
  fromAddress?: string;
  replyTo?: string[];
  replyToAddress?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  date: string;
  text?: string;
  html?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  attachments: Array<{
    id: string;
    filename: string;
    contentType: string;
    size: number;
    content: Buffer;
  }>;
}
