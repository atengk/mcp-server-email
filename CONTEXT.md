# MCP Server Email

A Model Context Protocol (MCP) server providing standard email outbound delivery (SMTP) and inbound mailbox query and retrieval (IMAP) capabilities.

## Language

**Message**:
An electronic mail record comprising headers (sender, recipients, subject, date), text or HTML content, and optional attachments.
_Avoid_: Letter, dispatch, mail document

**Mailbox**:
A remote folder or container on an email server (such as INBOX, Sent, Archive, Trash, Drafts) holding messages.
_Avoid_: Directory, folder, bucket

**Transport (SMTP)**:
The outbound transmission protocol interface responsible for routing and delivering messages to target recipient servers.
_Avoid_: Dispatcher, mail sender, push engine

**Store (IMAP)**:
The inbound mail access protocol interface responsible for querying, searching, filtering, and fetching messages from mailboxes.
_Avoid_: Receiver, pop agent, puller

**Attachment**:
A discrete file or binary asset attached to and transmitted alongside a message.
_Avoid_: Enclosure, payload, raw file

**MCP Transport**:
The communication protocol between the MCP client and this server, supporting local standard input/output (`Stdio`), modern remote `Streamable HTTP`, and legacy `SSE` compatibility mode.
_Avoid_: Socket channel, pipe mode

**Credential Configuration**:
The server configuration parameters supplied strictly via environment variables prefixed with `MCP_SMTP_` and `MCP_IMAP_` to maintain credential boundary isolation from the LLM prompt context.
_Avoid_: Tool auth params, inline secrets

**Draft**:
An unsent message created and stored in the Drafts mailbox to allow human verification before final transmission.
_Avoid_: Temporary letter, draft note, pending mail

**Flag**:
A status indicator attached to a message in an IMAP mailbox, denoting read state (Seen/Unseen) or priority (Flagged/Starred).
_Avoid_: Tag, label, badge

**Preview Snippet**:
A short, sanitized plain-text excerpt of a message body (up to 150 characters) returned in search results to minimize LLM token consumption.
_Avoid_: Abstract, blurb, summary text

**On-Demand Attachment Materialization**:
The process of saving an email attachment into a local storage path only when explicitly requested, returning a local filesystem URI rather than large Base64 blobs in the conversation context.
_Avoid_: Payload injection, inline blob dump

**Special-Use Mailbox**:
A logical mailbox role (such as INBOX, Drafts, Trash, Sent, Archive, Junk) that the server automatically resolves from standard aliases to the provider's physical mailbox path.
_Avoid_: System directory, default path, hardcoded folder

**Attachment Sandbox**:
A secured and isolated directory hierarchy (partitioned by account, mailbox, and message UID with bounded retention) where downloaded email attachments are materialized, fortified with strict filename and path traversal defenses.
_Avoid_: Dump directory, arbitrary export path

**Email Account Profile**:
A named configuration mapping a dedicated SMTP transport and IMAP store under a unique identifier (such as `personal` or `work`).
_Avoid_: Mailbox identity, credential profile, user tenant

**Multi-Account Routing**:
The dynamic selection mechanism that resolves an optional tool parameter `account` to an active Email Account Profile, with automatic fallback to `MCP_DEFAULT_ACCOUNT` or the single configured account.
_Avoid_: Tenant switching, context multiplexing

**Message Thread**:
A connected conversational sequence of related messages linked together through standard `In-Reply-To` and `References` headers.
_Avoid_: Mail chain, email chat, reply tree

**Attachment Guard**:
The security policy mechanism that validates real filesystem paths for outgoing local attachments against the Attachment Sandbox and explicitly authorized directories, preventing symlink escape and credential exfiltration.
_Avoid_: File blocker, path firewall

**Windowed Probe**:
The bounded lookahead scanning strategy that inspects up to 100 recent messages to satisfy IMAP post-filters (such as attachment presence) before applying pagination slices, eliminating sparse result pages.
_Avoid_: Full mailbox scan, brute-force filter

**Message UID (Unique Identifier)**:
The persistent, strictly monotonically increasing 32-bit unsigned integer assigned by the IMAP server that uniquely identifies a message within a mailbox across sessions, remaining invariant even when other messages are deleted. All MCP tools and service interactions strictly mandate a UID-First paradigm (`{ uid: true }`).
_Avoid_: Message ID (which denotes the RFC 822 Message-ID header), Sequence number, mail pointer

**Message Sequence Number**:
The transient, 1-based sequential slot position (1 through N) of a message within an open mailbox session, subject to immediate renumbering whenever earlier messages are deleted or moved. Sequence numbers must never be exposed as public identifiers or substituted for UIDs.
_Avoid_: Persistent message index, stable row ID

**Execution Policy**:
The operational safety posture (`full`, `read_only`, or `draft_only`) governing which outbound delivery or mailbox mutation actions are permitted globally or per Email Account Profile.
_Avoid_: Permission mode, feature flag, role

**Recipient Guard**:
The outbound delivery policy enforcing allowed recipient domains and maximum recipient counts per message to prevent prompt-injected data exfiltration or mass-mailing abuse.
_Avoid_: Address filter, email whitelist

**Reply Draft**:
An unsent Draft pre-populated with `In-Reply-To` and `References` headers from an existing message so human review can occur without breaking the Message Thread.
_Avoid_: Pending reply, queued response

**Message Forwarding**:
The workflow of relaying an existing message's quoted content and selected original attachments to new recipients directly from the mail store without touching local host files.
_Avoid_: Mail relay, resend, bounce

**Thread Reconstruction**:
The cross-mailbox assembly of related messages into a chronological Message Thread using RFC threading headers, falling back to normalized subjects when headers are absent.
_Avoid_: Conversation query, subject grouping
