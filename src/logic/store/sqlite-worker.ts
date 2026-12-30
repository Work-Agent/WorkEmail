// ─── SQLite worker ──────────────────────────────────────────────────
//
// node:sqlite 的 DatabaseSync 只在本文件运行；主进程通过消息调用，
// 不直接把数据库句柄交给逻辑层其他模块。
//
// 本文件必须保持自包含（只依赖 node 内置与 type-only 导入），
// 这样测试可用 `node --experimental-strip-types` 直接加载 .ts 入口。

import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync } from 'node:fs'
import { join as joinPath, sep as pathSep } from 'node:path'
import { parentPort } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import type {
  AttachmentMeta,
  BodyPartRef,
  EmailAddress,
  MailAccount,
} from '../../shared/types'
import type {
  AttachmentRow,
  Cursor,
  FolderState,
  FolderSyncBatch,
  LargeAttachmentSaveRow,
  MailQuery,
  MailRef,
  MailSummary,
  MessageResourceInput,
  MessageResourceKind,
  MessageResourceRow,
  MessageRow,
  Page,
  ResourceCacheState,
  StoreStats,
} from './store'
import { clampLimit, snippetOf } from './store'
import type {
  ContactInput,
  ContactRow,
  DraftAttachment,
  DraftInput,
  DraftRow,
} from './local-store'

export type WorkerOp =
  | 'init'
  | 'syncAccounts'
  | 'upsertFolder'
  | 'getFolder'
  | 'listFolders'
  | 'setFolderCounts'
  | 'applyFolderSync'
  | 'upsertMessages'
  | 'updateFlags'
  | 'syncReadState'
  | 'getMessage'
  | 'getDeletedMessage'
  | 'listMessages'
  | 'listMessagesByUids'
  | 'minUid'
  | 'listMessagesMissingBodyText'
  | 'listUidsNeedingBody'
  | 'bodySyncPlan'
  | 'listDeletedRefs'
  | 'listFolder'
  | 'search'
  | 'removeMessages'
  | 'resetFolder'
  | 'removeAccount'
  | 'setBodyCache'
  | 'listBodyCachedRefs'
  | 'resetBodyCacheFlagsFor'
  | 'resetBodyCacheFlags'
  | 'setBodyText'
  | 'upsertAttachments'
  | 'listAttachments'
  | 'setAttachmentSaved'
  | 'listLargeAttachmentSaves'
  | 'setLargeAttachmentSaved'
  | 'listResources'
  | 'upsertResources'
  | 'listResourcesBySavedPath'
  | 'listResourcesByContentHash'
  | 'migrateMessage'
  | 'stats'
  | 'contacts.list'
  | 'contacts.search'
  | 'contacts.save'
  | 'contacts.delete'
  | 'contacts.touch'
  | 'drafts.save'
  | 'drafts.list'
  | 'drafts.get'
  | 'drafts.delete'
  | 'close'

export interface WorkerRequest {
  id: number
  op: WorkerOp
  payload: unknown
}

export type WorkerResponse =
  | { id: number; ok: true; data?: unknown }
  | { id: number; ok: false; error: string; corrupt?: boolean }

export interface ApplyResult {
  /** 结构变化或已被服务器删除的行；主进程据此删缓存文件。 */
  resetRefs: MailRef[]
}

const SCHEMA_VERSION = 5
const MAX_BODY_TEXT_BYTES = 256 * 1024

const DDL_V1 = `
CREATE TABLE IF NOT EXISTS accounts (
  id            TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  email         TEXT NOT NULL,
  display_name  TEXT,
  imap_host     TEXT NOT NULL,
  imap_port     INTEGER NOT NULL,
  imap_tls      INTEGER NOT NULL,
  smtp_host     TEXT NOT NULL DEFAULT '',
  smtp_port     INTEGER NOT NULL DEFAULT 0,
  smtp_tls      INTEGER NOT NULL DEFAULT 1,
  save_copy     INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS folders (
  account_id     TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  delimiter      TEXT,
  -- RFC 6154 SPECIAL-USE 标志（\Sent、\Drafts 等）；可能为空。
  special_use    TEXT,
  uid_validity   INTEGER NOT NULL DEFAULT 0,
  uid_next       INTEGER NOT NULL DEFAULT 0,
  highest_modseq INTEGER,
  last_sync_at   INTEGER,
  total_count    INTEGER NOT NULL DEFAULT 0,
  unread_count   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, name)
);

CREATE TABLE IF NOT EXISTS messages (
  account_id        TEXT NOT NULL,
  folder            TEXT NOT NULL,
  uid               INTEGER NOT NULL,
  message_id        TEXT,
  in_reply_to       TEXT,
  references_json   TEXT,
  subject           TEXT,
  from_name         TEXT,
  from_addr         TEXT,
  from_text         TEXT,
  to_text           TEXT,
  cc_text           TEXT,
  bcc_text          TEXT,
  to_json           TEXT,
  cc_json           TEXT,
  bcc_json          TEXT,
  reply_to          TEXT,
  date              INTEGER,
  internal_date     INTEGER,
  flags             TEXT NOT NULL DEFAULT '[]',
  unread            INTEGER NOT NULL DEFAULT 1,
  size              INTEGER,
  snippet           TEXT,
  body_text         TEXT,
  body_parts_json   TEXT,
  single_part       INTEGER NOT NULL DEFAULT 0,
  body_cached       INTEGER NOT NULL DEFAULT 0,
  body_bytes        INTEGER NOT NULL DEFAULT 0,
  has_attachments   INTEGER NOT NULL DEFAULT 0,
  attachment_count  INTEGER NOT NULL DEFAULT 0,
  content_hash      TEXT,
  modseq            INTEGER,
  deleted_at        INTEGER,
  updated_at        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, folder, uid),
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS contacts (
  id           TEXT PRIMARY KEY,
  account_id   TEXT,
  name         TEXT,
  email        TEXT NOT NULL,
  org          TEXT,
  note         TEXT,
  last_used_at INTEGER,
  use_count    INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS drafts (
  id               TEXT PRIMARY KEY,
  account_id       TEXT NOT NULL,
  in_reply_to      TEXT,
  references_json  TEXT,
  to_json          TEXT NOT NULL,
  cc_json          TEXT,
  bcc_json         TEXT,
  subject          TEXT,
  body_text        TEXT,
  body_html        TEXT,
  attachments_json TEXT,
  updated_at       INTEGER NOT NULL
);
`

// 索引单独执行：老库表可能存在但缺列（如 date），必须先 ensureSchemaColumns 补列。
const DDL_V1_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_messages_list
  ON messages(account_id, folder, date DESC, uid DESC);
CREATE INDEX IF NOT EXISTS idx_messages_message_id
  ON messages(account_id, message_id);
CREATE INDEX IF NOT EXISTS idx_messages_date
  ON messages(account_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_messages_unread
  ON messages(account_id, folder, unread) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_contacts_email ON contacts(account_id, email);
`

// 普通 FTS5 表：分词在 JS 里做，不用 external content / trigger。
// rowid 与 messages.rowid 一一对应；attachment_text 是普通附件文件名的聚合值，
// 不从业务表冗余存储，重建时从 message_resources(kind='attachment') 现算。
const DDL_V2 = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  subject,
  body_text,
  from_text,
  attachment_text,
  tokenize = 'unicode61 remove_diacritics 2'
);
`

// v5：四类资源（普通附件 / 内嵌图 / 远程图 / 超大附件）统一表。
// resource_key 是稳定身份；part 只用于 IMAP FETCH 定位。
const DDL_V5 = `
CREATE TABLE IF NOT EXISTS message_resources (
  account_id   TEXT NOT NULL,
  folder       TEXT NOT NULL,
  uid          INTEGER NOT NULL,
  resource_key TEXT NOT NULL,
  kind         TEXT NOT NULL,
  part         TEXT,
  filename     TEXT,
  content_type TEXT,
  size         INTEGER,
  content_id   TEXT,
  disposition  TEXT,
  encoding     TEXT,
  url          TEXT,
  item_id      TEXT,
  cache_path   TEXT,
  cache_state  TEXT NOT NULL DEFAULT 'none',
  uid_validity INTEGER,
  fetched_at   INTEGER,
  last_error   TEXT,
  saved_path   TEXT,
  saved_at     INTEGER,
  content_sha256 TEXT,
  created_at   INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, folder, uid, resource_key),
  FOREIGN KEY (account_id, folder, uid)
    REFERENCES messages(account_id, folder, uid) ON DELETE CASCADE
);
`

const DDL_V5_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_message_resources_kind
  ON message_resources(account_id, folder, uid, kind);
CREATE INDEX IF NOT EXISTS idx_message_resources_saved
  ON message_resources(account_id, saved_at DESC);
CREATE INDEX IF NOT EXISTS idx_message_resources_saved_path
  ON message_resources(saved_path);
CREATE INDEX IF NOT EXISTS idx_message_resources_content_sha256
  ON message_resources(content_sha256);
`

class CorruptDatabaseError extends Error {
  readonly corrupt = true
}

class SchemaTooNewError extends Error {}

let db: DatabaseSync | null = null

function database(): DatabaseSync {
  if (!db) throw new Error('数据库尚未初始化')
  return db
}

// ─── 初始化与迁移 ───────────────────────────────────────────────────

function openDatabase(dbPath: string): void {
  if (db) {
    try {
      db.close()
    } catch {
      // 忽略重复初始化时的关闭错误。
    }
    db = null
  }

  const opened = new DatabaseSync(dbPath)
  try {
    opened.exec('PRAGMA busy_timeout = 5000')
    opened.exec('PRAGMA foreign_keys = ON')
    opened.exec('PRAGMA journal_mode = WAL')
    opened.exec('PRAGMA synchronous = NORMAL')

    const integrity = opened.prepare('PRAGMA integrity_check').get()
    const status = String(integrity?.['integrity_check'] ?? '')
    if (status.toLowerCase() !== 'ok') {
      throw new CorruptDatabaseError(`数据库完整性校验失败：${status}`)
    }

    const version = Number(
      opened.prepare('PRAGMA user_version').get()?.['user_version'] ?? 0,
    )
    if (version > SCHEMA_VERSION) {
      throw new SchemaTooNewError(
        `数据库 schema 版本 ${version} 高于当前支持的 ${SCHEMA_VERSION}`,
      )
    }
    if (version < SCHEMA_VERSION) {
      const hasTables = Boolean(
        opened
          .prepare(
            `SELECT 1 FROM sqlite_master
              WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`,
          )
          .get(),
      )
      if ((version > 0 || hasTables) && dbPath !== ':memory:' && existsSync(dbPath)) {
        // 迁移前保留旧库（含 user_version=0 的老库）；失败时原文件仍在。
        // 先 checkpoint，避免 WAL 中尚未落盘的数据没进入备份副本。
        opened.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        copyFileSync(dbPath, `${dbPath}.bak-${version}`)
      }
      opened.exec('BEGIN IMMEDIATE')
      try {
        opened.exec(DDL_V1)
        opened.exec(DDL_V5)
        // CREATE TABLE IF NOT EXISTS 不会给已存在的表补列，按实际结构兜底。
        ensureSchemaColumns(opened)
        opened.exec(DDL_V1_INDEXES)
        opened.exec(DDL_V5_INDEXES)
        migrateLegacyResourceTables(opened)
        // 迁移完成后删除旧表，避免双表并存。
        opened.exec('DROP TABLE IF EXISTS attachments')
        opened.exec('DROP TABLE IF EXISTS large_attachment_saves')
        // 附件文件名来源改为 message_resources，必须全量重建 FTS。
        opened.exec('DROP TABLE IF EXISTS messages_fts')
        opened.exec(DDL_V2)
        rebuildSearchIndex(opened)
        opened.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
        opened.exec('COMMIT')
      } catch (error) {
        try {
          opened.exec('ROLLBACK')
        } catch {
          // 回滚失败不掩盖原始错误。
        }
        throw error
      }
    } else {
      // 结构已就绪时仍执行 IF NOT EXISTS，容忍手工删表与缺列。
      opened.exec(DDL_V1)
      opened.exec(DDL_V5)
      ensureSchemaColumns(opened)
      opened.exec(DDL_V1_INDEXES)
      opened.exec(DDL_V5_INDEXES)
      opened.exec(DDL_V2)
      ensureSearchIndex(opened)
    }
    db = opened
  } catch (error) {
    try {
      opened.close()
    } catch {
      // 忽略。
    }
    throw error
  }
}

/** 老版本可能缺少的非主键列；按 PRAGMA table_info 内省后幂等补齐。 */
const SCHEMA_COLUMN_SPECS: Record<string, Array<[string, string]>> = {
  accounts: [
    ['label', "TEXT NOT NULL DEFAULT ''"],
    ['email', "TEXT NOT NULL DEFAULT ''"],
    ['display_name', 'TEXT'],
    ['imap_host', "TEXT NOT NULL DEFAULT ''"],
    ['imap_port', 'INTEGER NOT NULL DEFAULT 0'],
    ['imap_tls', 'INTEGER NOT NULL DEFAULT 0'],
    ['smtp_host', "TEXT NOT NULL DEFAULT ''"],
    ['smtp_port', 'INTEGER NOT NULL DEFAULT 0'],
    ['smtp_tls', 'INTEGER NOT NULL DEFAULT 1'],
    ['save_copy', 'INTEGER NOT NULL DEFAULT 1'],
    ['created_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
  ],
  folders: [
    ['delimiter', 'TEXT'],
    ['special_use', 'TEXT'],
    ['uid_validity', 'INTEGER NOT NULL DEFAULT 0'],
    ['uid_next', 'INTEGER NOT NULL DEFAULT 0'],
    ['highest_modseq', 'INTEGER'],
    ['last_sync_at', 'INTEGER'],
    ['total_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['unread_count', 'INTEGER NOT NULL DEFAULT 0'],
  ],
  messages: [
    ['message_id', 'TEXT'],
    ['in_reply_to', 'TEXT'],
    ['references_json', 'TEXT'],
    ['subject', 'TEXT'],
    ['from_name', 'TEXT'],
    ['from_addr', 'TEXT'],
    ['from_text', 'TEXT'],
    ['to_text', 'TEXT'],
    ['cc_text', 'TEXT'],
    ['bcc_text', 'TEXT'],
    ['to_json', 'TEXT'],
    ['cc_json', 'TEXT'],
    ['bcc_json', 'TEXT'],
    ['reply_to', 'TEXT'],
    ['date', 'INTEGER'],
    ['internal_date', 'INTEGER'],
    ['flags', "TEXT NOT NULL DEFAULT '[]'"],
    ['unread', 'INTEGER NOT NULL DEFAULT 1'],
    ['size', 'INTEGER'],
    ['snippet', 'TEXT'],
    ['body_text', 'TEXT'],
    ['body_parts_json', 'TEXT'],
    ['single_part', 'INTEGER NOT NULL DEFAULT 0'],
    ['body_cached', 'INTEGER NOT NULL DEFAULT 0'],
    ['body_bytes', 'INTEGER NOT NULL DEFAULT 0'],
    ['has_attachments', 'INTEGER NOT NULL DEFAULT 0'],
    ['attachment_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['content_hash', 'TEXT'],
    ['modseq', 'INTEGER'],
    ['deleted_at', 'INTEGER'],
    ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
  ],
  contacts: [
    ['account_id', 'TEXT'],
    ['name', 'TEXT'],
    ['email', "TEXT NOT NULL DEFAULT ''"],
    ['org', 'TEXT'],
    ['note', 'TEXT'],
    ['last_used_at', 'INTEGER'],
    ['use_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['created_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
  ],
  drafts: [
    ['account_id', "TEXT NOT NULL DEFAULT ''"],
    ['in_reply_to', 'TEXT'],
    ['references_json', 'TEXT'],
    ['to_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['cc_json', 'TEXT'],
    ['bcc_json', 'TEXT'],
    ['subject', 'TEXT'],
    ['body_text', 'TEXT'],
    ['body_html', 'TEXT'],
    ['attachments_json', 'TEXT'],
    ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
  ],
  message_resources: [
    ['kind', "TEXT NOT NULL DEFAULT 'attachment'"],
    ['part', 'TEXT'],
    ['filename', 'TEXT'],
    ['content_type', 'TEXT'],
    ['size', 'INTEGER'],
    ['content_id', 'TEXT'],
    ['disposition', 'TEXT'],
    ['encoding', 'TEXT'],
    ['url', 'TEXT'],
    ['item_id', 'TEXT'],
    ['cache_path', 'TEXT'],
    ['cache_state', "TEXT NOT NULL DEFAULT 'none'"],
    ['uid_validity', 'INTEGER'],
    ['fetched_at', 'INTEGER'],
    ['last_error', 'TEXT'],
    ['saved_path', 'TEXT'],
    ['saved_at', 'INTEGER'],
    ['content_sha256', 'TEXT'],
    ['created_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['updated_at', 'INTEGER NOT NULL DEFAULT 0'],
  ],
}

function ensureSchemaColumns(conn: DatabaseSync): void {
  for (const [table, specs] of Object.entries(SCHEMA_COLUMN_SPECS)) {
    const columns = conn.prepare(`PRAGMA table_info(${table})`).all()
    if (columns.length === 0) continue
    const existing = new Set(columns.map((row) => String(row['name'])))
    for (const [name, definition] of specs) {
      if (existing.has(name)) continue
      conn.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
    }
  }
}

// ─── 资源键（与 src/logic/resource-keys.ts 保持同算法） ─────────────

const RESOURCE_KINDS = new Set<MessageResourceKind>([
  'attachment',
  'inline',
  'remote',
  'large',
])

function normalizeResourceContentIdKey(value: string | undefined): string {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return ''
  let decoded = trimmed
  try {
    decoded = decodeURIComponent(trimmed)
  } catch {
    decoded = trimmed
  }
  return decoded.trim().replace(/^<|>$/g, '').trim().toLowerCase()
}

function normalizeResourceContentType(value: string | undefined): string {
  return (value ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

function normalizeResourceDisposition(value: string | undefined): string {
  const normalized = (value ?? '').trim().toLowerCase()
  return normalized || 'attachment'
}

function attachmentHashOf(attachment: AttachmentMeta): string {
  const payload = `${normalizeResourceDisposition(
    attachment.disposition,
  )}\u0000${normalizeResourceContentType(
    attachment.contentType,
  )}\u0000${Math.trunc(attachment.size || 0)}`
  return createHash('sha256').update(payload).digest('hex')
}

function attachmentBaseResourceKey(attachment: AttachmentMeta): string {
  const cid = normalizeResourceContentIdKey(attachment.contentId)
  if (attachment.isInline) {
    return cid
      ? `inline:${cid}`
      : `inline:sha256:${attachmentHashOf(attachment)}`
  }
  return cid
    ? `attachment:cid:${cid}`
    : `attachment:sha256:${attachmentHashOf(attachment)}`
}

function attachmentResourceKeys(attachments: AttachmentMeta[]): string[] {
  const used = new Map<string, number>()
  return attachments.map((attachment) => {
    const base = attachmentBaseResourceKey(attachment)
    const count = (used.get(base) ?? 0) + 1
    used.set(base, count)
    return count === 1 ? base : `${base}#${count}`
  })
}

function hasTable(conn: DatabaseSync, table: string): boolean {
  return Boolean(
    conn
      .prepare(
        `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
      )
      .get(table),
  )
}

function tableColumns(conn: DatabaseSync, table: string): Set<string> {
  const rows = conn.prepare(`PRAGMA table_info(${table})`).all()
  return new Set(rows.map((row) => String(row['name'])))
}

function legacySelectList(
  columns: Set<string>,
  expected: string[],
): string {
  return expected
    .map((name) => (columns.has(name) ? `t.${name}` : `NULL AS ${name}`))
    .join(', ')
}

/** 幂等迁移旧 attachments / large_attachment_saves 到 message_resources。 */
function migrateLegacyResourceTables(conn: DatabaseSync): void {
  if (hasTable(conn, 'attachments')) {
    const columns = tableColumns(conn, 'attachments')
    if (
      columns.has('account_id') &&
      columns.has('folder') &&
      columns.has('uid')
    ) {
      const expected = [
        'account_id',
        'folder',
        'uid',
        'part',
        'filename',
        'content_type',
        'size',
        'content_id',
        'disposition',
        'is_inline',
        'encoding',
        'saved_path',
        'saved_at',
      ]
      const rows = conn
        .prepare(
          `SELECT ${legacySelectList(columns, expected)}
             FROM attachments t
            WHERE EXISTS (
              SELECT 1 FROM messages m
               WHERE m.account_id = t.account_id
                 AND m.folder = t.folder
                 AND m.uid = t.uid
            )
            ORDER BY t.rowid`,
        )
        .all() as Record<string, unknown>[]
      const groups = new Map<
        string,
        { ref: MailRef; rows: Record<string, unknown>[] }
      >()
      for (const row of rows) {
        const ref: MailRef = {
          accountId: str(row['account_id']),
          folder: str(row['folder']),
          uid: num(row['uid']),
        }
        const key = `${ref.accountId}\u0000${ref.folder}\u0000${ref.uid}`
        const group = groups.get(key) ?? { ref, rows: [] }
        group.rows.push(row)
        groups.set(key, group)
      }
      for (const group of groups.values()) {
        const attachments = group.rows.map((row) => {
          const encoding = optionalStr(row['encoding'])
          const contentId = optionalStr(row['content_id'])
          const isInline =
            num(row['is_inline']) === 1 ||
            str(row['disposition']) === 'inline'
          return {
            part: str(row['part']),
            filename: str(row['filename']),
            contentType: str(row['content_type']),
            size: num(row['size']),
            ...(encoding !== undefined ? { encoding } : {}),
            disposition: isInline ? ('inline' as const) : ('attachment' as const),
            ...(contentId !== undefined ? { contentId } : {}),
            isInline,
          } satisfies AttachmentMeta
        })
        const keys = attachmentResourceKeys(attachments)
        for (let index = 0; index < attachments.length; index += 1) {
          const attachment = attachments[index]
          const resourceKey = keys[index]
          if (!attachment || !resourceKey) continue
          const oldRow = group.rows[index]
          if (!oldRow) continue
          const oldSavedPath = optionalStr(oldRow['saved_path'])
          const oldSavedAt = optionalNum(oldRow['saved_at'])
          const existingSaved = conn
            .prepare(
              `SELECT saved_path, saved_at FROM message_resources
                WHERE account_id = ? AND folder = ? AND uid = ?
                  AND resource_key = ?`,
            )
            .get(
              group.ref.accountId,
              group.ref.folder,
              group.ref.uid,
              resourceKey,
            ) as Record<string, unknown> | undefined
          const savedPath =
            optionalStr(existingSaved?.['saved_path']) ?? oldSavedPath
          const savedAt =
            optionalNum(existingSaved?.['saved_at']) ?? oldSavedAt
          upsertResourceRow(conn, group.ref, {
            resourceKey,
            kind: attachment.isInline ? 'inline' : 'attachment',
            part: attachment.part,
            filename: attachment.filename || null,
            contentType: attachment.contentType || null,
            size: attachment.size,
            contentId: attachment.contentId ?? null,
            disposition: attachment.disposition,
            encoding: attachment.encoding ?? null,
            ...(savedPath !== undefined ? { savedPath } : {}),
            ...(savedPath !== undefined && savedAt !== undefined
              ? { savedAt }
              : {}),
          })
        }
      }
    }
  }

  if (hasTable(conn, 'large_attachment_saves')) {
    const columns = tableColumns(conn, 'large_attachment_saves')
    if (
      columns.has('account_id') &&
      columns.has('folder') &&
      columns.has('uid') &&
      columns.has('item_id')
    ) {
      const expected = [
        'account_id',
        'folder',
        'uid',
        'item_id',
        'filename',
        'size',
        'saved_path',
        'saved_at',
      ]
      const rows = conn
        .prepare(
          `SELECT ${legacySelectList(columns, expected)}
             FROM large_attachment_saves t
            WHERE EXISTS (
              SELECT 1 FROM messages m
               WHERE m.account_id = t.account_id
                 AND m.folder = t.folder
                 AND m.uid = t.uid
            )
            ORDER BY t.rowid`,
        )
        .all() as Record<string, unknown>[]
      for (const row of rows) {
        const itemId = str(row['item_id'])
        if (!itemId) continue
        const ref: MailRef = {
          accountId: str(row['account_id']),
          folder: str(row['folder']),
          uid: num(row['uid']),
        }
        const resourceKey = `large:${itemId}`
        const existing = conn
          .prepare(
            `SELECT saved_path, saved_at FROM message_resources
              WHERE account_id = ? AND folder = ? AND uid = ?
                AND resource_key = ?`,
          )
          .get(ref.accountId, ref.folder, ref.uid, resourceKey) as
          | Record<string, unknown>
          | undefined
        const savedPath =
          optionalStr(existing?.['saved_path']) ??
          optionalStr(row['saved_path'])
        const savedAt =
          optionalNum(existing?.['saved_at']) ??
          optionalNum(row['saved_at']) ??
          Date.now()
        upsertResourceRow(conn, ref, {
          resourceKey,
          kind: 'large',
          itemId,
          filename: optionalStr(row['filename']) ?? null,
          size: optionalNum(row['size']) ?? 0,
          ...(savedPath !== undefined ? { savedPath, savedAt } : {}),
        })
      }
    }
  }

  // 附件计数以迁移后的资源表为准（也修复老库缺列时的默认 0）。
  conn.exec(`
    UPDATE messages SET
      attachment_count = (
        SELECT COUNT(*) FROM message_resources r
         WHERE r.account_id = messages.account_id
           AND r.folder = messages.folder
           AND r.uid = messages.uid
           AND r.kind = 'attachment'
      ),
      has_attachments = CASE WHEN EXISTS (
        SELECT 1 FROM message_resources r
         WHERE r.account_id = messages.account_id
           AND r.folder = messages.folder
           AND r.uid = messages.uid
           AND r.kind = 'attachment'
      ) THEN 1 ELSE 0 END
  `)
}

/** 重建全文索引；迁移与自愈都显式接收连接，不依赖尚未赋值的全局 db。 */
function rebuildSearchIndex(conn: DatabaseSync): void {
  conn.exec('DELETE FROM messages_fts')
  const insert = conn.prepare(
    `INSERT INTO messages_fts(
       rowid, subject, body_text, from_text, attachment_text
     ) VALUES (?, ?, ?, ?, ?)`,
  )
  const rows = conn
    .prepare(
      `SELECT m.rowid, m.subject, m.body_text, m.from_text,
              (SELECT group_concat(r.filename, ' ')
                 FROM message_resources r
                WHERE r.account_id = m.account_id
                  AND r.folder = m.folder
                  AND r.uid = m.uid
                  AND r.kind = 'attachment'
                  AND r.filename IS NOT NULL
                  AND r.filename <> '') AS attachment_text
         FROM messages m
        ORDER BY m.rowid`,
    )
    .all() as Record<string, unknown>[]
  for (const row of rows) {
    insert.run(
      Number(row['rowid']),
      indexTextOf(str(row['subject'])),
      indexTextOf(str(row['body_text'])),
      indexTextOf(str(row['from_text'])),
      indexTextOf(str(row['attachment_text'])),
    )
  }
  conn.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')")
}

/**
 * 启动自愈：手工删表、回填中断或索引残留都会让行数 / rowid 聚合不一致。
 * 正常情况下只做两次聚合查询，不读正文。
 */
function ensureSearchIndex(conn: DatabaseSync): void {
  const messages = conn
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(rowid), 0) AS total,
         COALESCE(MAX(rowid), 0) AS max FROM messages`,
    )
    .get() as Record<string, unknown>
  const fts = conn
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(rowid), 0) AS total,
         COALESCE(MAX(rowid), 0) AS max FROM messages_fts`,
    )
    .get() as Record<string, unknown>
  if (
    Number(messages['count']) !== Number(fts['count']) ||
    Number(messages['total']) !== Number(fts['total']) ||
    Number(messages['max']) !== Number(fts['max'])
  ) {
    conn.exec('BEGIN IMMEDIATE')
    try {
      rebuildSearchIndex(conn)
      conn.exec('COMMIT')
    } catch (error) {
      try {
        conn.exec('ROLLBACK')
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error
    }
  }
}

function isCorruptError(error: unknown): boolean {
  if (error instanceof CorruptDatabaseError) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /not a database|malformed|database disk image|file is encrypted|integrity check/i.test(
    message,
  )
}

// ─── 请求分发 ───────────────────────────────────────────────────────

parentPort?.on('message', (message: WorkerRequest) => {
  if (!message || typeof message.id !== 'number') return
  let response: WorkerResponse
  try {
    response = { id: message.id, ok: true, data: dispatch(message) }
  } catch (error) {
    response = {
      id: message.id,
      ok: false,
      error: describeError(error),
      ...(isCorruptError(error) ? { corrupt: true } : {}),
    }
  }
  parentPort?.postMessage(response)
})

function dispatch(message: WorkerRequest): unknown {
  switch (message.op) {
    case 'init': {
      const input = message.payload as { dbPath?: unknown }
      const dbPath = typeof input?.dbPath === 'string' ? input.dbPath : ''
      if (!dbPath) throw new Error('缺少数据库路径')
      openDatabase(dbPath)
      return null
    }
    case 'close': {
      if (db) {
        db.close()
        db = null
      }
      return null
    }
    case 'syncAccounts':
      return syncAccounts(message.payload as MailAccount[])
    case 'upsertFolder':
      return upsertFolder(message.payload as FolderState)
    case 'getFolder':
      return getFolder(message.payload as { accountId: string; folder: string })
    case 'listFolders':
      return listFolders(message.payload as { accountId: string })
    case 'setFolderCounts':
      return setFolderCounts(
        message.payload as {
          accountId: string
          folder: string
          totalCount: number
          unreadCount: number
        },
      )
    case 'applyFolderSync':
      return applyFolderSync(message.payload as FolderSyncBatch)
    case 'upsertMessages':
      return upsertMessages(message.payload as MessageRow[])
    case 'updateFlags':
      return updateFlags(
        message.payload as {
          ref: MailRef
          flags: string[]
          modseq?: number
        },
      )
    case 'syncReadState':
      return syncReadState(
        message.payload as {
          accountId: string
          folder: string
          unreadUids: number[]
        },
      )
    case 'getMessage':
      return getMessage(message.payload as MailRef)
    case 'getDeletedMessage':
      return getDeletedMessage(message.payload as MailRef)
    case 'listMessages':
      return listMessages(
        message.payload as { accountId: string; folder: string },
      )
    case 'listMessagesByUids':
      return listMessagesByUids(
        message.payload as {
          accountId: string
          folder: string
          uids: number[]
        },
      )
    case 'minUid':
      return minUid(
        message.payload as { accountId: string; folder: string },
      )
    case 'listMessagesMissingBodyText':
      return listMessagesMissingBodyText(
        message.payload as { limit: number },
      )
    case 'listUidsNeedingBody':
      return listUidsNeedingBody(
        message.payload as {
          accountId: string
          folder: string
          limit?: number
        },
      )
    case 'bodySyncPlan':
      return bodySyncPlan(
        message.payload as { accountId: string; folder: string },
      )
    case 'listDeletedRefs':
      return listDeletedRefs(
        message.payload as { accountId: string; folder: string },
      )
    case 'listFolder':
      return listFolder(
        message.payload as {
          accountId: string
          folder: string
          cursor?: Cursor
          limit?: number
        },
      )
    case 'search':
      return search(message.payload as MailQuery)
    case 'removeMessages':
      return removeMessages(
        message.payload as { refs: MailRef[]; mode: 'soft' | 'expunge' },
      )
    case 'resetFolder':
      return resetFolder(
        message.payload as {
          accountId: string
          folder: string
          uidValidity: number
        },
      )
    case 'removeAccount':
      return removeAccount(message.payload as { accountId: string })
    case 'setBodyCache':
      return setBodyCache(
        message.payload as { ref: MailRef; cached: boolean; bytes: number },
      )
    case 'listBodyCachedRefs':
      return listBodyCachedRefs(
        message.payload as { accountId?: string; folder?: string },
      )
    case 'resetBodyCacheFlagsFor':
      return resetBodyCacheFlagsFor(
        message.payload as { refs: MailRef[] },
      )
    case 'resetBodyCacheFlags':
      return resetBodyCacheFlags(
        message.payload as { accountId?: string },
      )
    case 'setBodyText':
      return setBodyText(message.payload as { ref: MailRef; text: string })
    case 'upsertAttachments':
      return upsertAttachments(
        message.payload as { ref: MailRef; items: AttachmentRow[] },
      )
    case 'listAttachments':
      return listAttachments(message.payload as MailRef)
    case 'setAttachmentSaved':
      return setAttachmentSaved(
        message.payload as {
          ref: MailRef
          part: string
          savedPath: string
          contentSha256?: string
        },
      )
    case 'listLargeAttachmentSaves':
      return listLargeAttachmentSaves(message.payload as MailRef)
    case 'setLargeAttachmentSaved':
      return setLargeAttachmentSaved(
        message.payload as {
          ref: MailRef
          itemId: string
          filename: string
          size: number
          savedPath: string
          contentSha256?: string
        },
      )
    case 'listResources':
      return listResources(
        message.payload as {
          ref: MailRef
          kind?: MessageResourceKind
        },
      )
    case 'upsertResources':
      return upsertResources(
        message.payload as {
          ref: MailRef
          items: MessageResourceInput[]
        },
      )
    case 'listResourcesBySavedPath':
      return listResourcesBySavedPath(
        message.payload as { savedPath: string },
      )
    case 'listResourcesByContentHash':
      return listResourcesByContentHash(
        message.payload as { contentSha256: string },
      )
    case 'migrateMessage':
      return migrateMessage(
        message.payload as {
          fromRef: MailRef
          toRef: MailRef
          uidValidity: number
        },
      )
    case 'stats':
      return stats()
    case 'contacts.list':
      return contactsList(message.payload as { accountId: string | null })
    case 'contacts.search':
      return contactsSearch(
        message.payload as {
          accountId: string | null
          text: string
          limit?: number
        },
      )
    case 'contacts.save':
      return contactsSave(message.payload as ContactInput)
    case 'contacts.delete':
      return contactsDelete(message.payload as { id: string })
    case 'contacts.touch':
      return contactsTouch(message.payload as { id: string })
    case 'drafts.save':
      return draftsSave(message.payload as DraftInput)
    case 'drafts.list':
      return draftsList(message.payload as { accountId: string | null })
    case 'drafts.get':
      return draftsGet(message.payload as { id: string })
    case 'drafts.delete':
      return draftsDelete(message.payload as { id: string })
    default:
      throw new Error(`未知的存储操作：${String((message as WorkerRequest).op)}`)
  }
}

// ─── 账号与文件夹 ───────────────────────────────────────────────────

function syncAccounts(accounts: MailAccount[]): null {
  const conn = database()
  const now = Date.now()
  const statement = conn.prepare(`
    INSERT INTO accounts (
      id, label, email, display_name, imap_host, imap_port, imap_tls,
      smtp_host, smtp_port, smtp_tls, save_copy, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      label = excluded.label,
      email = excluded.email,
      display_name = excluded.display_name,
      imap_host = excluded.imap_host,
      imap_port = excluded.imap_port,
      imap_tls = excluded.imap_tls,
      smtp_host = excluded.smtp_host,
      smtp_port = excluded.smtp_port,
      smtp_tls = excluded.smtp_tls,
      updated_at = excluded.updated_at
  `)
  transaction(() => {
    for (const account of accounts) {
      const smtp = account.smtp
      statement.run(
        account.id,
        account.label || account.email,
        account.email,
        account.displayName ?? null,
        account.imap.host,
        account.imap.port,
        account.imap.secure ? 1 : 0,
        smtp?.host ?? '',
        smtp?.port ?? 0,
        (smtp?.secure ?? true) ? 1 : 0,
        account.smtp ? 1 : 0,
        now,
        now,
      )
    }
  })
  return null
}

function upsertFolder(state: FolderState): null {
  const conn = database()
  conn
    .prepare(
      `
      INSERT INTO folders (
        account_id, name, delimiter, special_use, uid_validity, uid_next,
        highest_modseq, last_sync_at, total_count, unread_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, name) DO UPDATE SET
        delimiter = COALESCE(excluded.delimiter, folders.delimiter),
        -- 只有文件夹枚举会带上 special_use；同步路径不传时不覆盖已有值。
        special_use = COALESCE(excluded.special_use, folders.special_use),
        uid_validity = excluded.uid_validity,
        uid_next = excluded.uid_next,
        highest_modseq = COALESCE(excluded.highest_modseq, folders.highest_modseq),
        last_sync_at = COALESCE(excluded.last_sync_at, folders.last_sync_at),
        -- 服务器文件夹枚举会刷新未读数；同步路径传入的也是当前值。
        total_count = excluded.total_count,
        unread_count = excluded.unread_count
    `,
    )
    .run(
      state.accountId,
      state.name,
      state.delimiter ?? null,
      state.specialUse ?? null,
      state.uidValidity,
      state.uidNext,
      state.highestModseq ?? null,
      state.lastSyncAt ?? null,
      state.totalCount,
      state.unreadCount,
    )
  return null
}

function getFolder(input: {
  accountId: string
  folder: string
}): FolderState | null {
  const row = database()
    .prepare(
      `SELECT * FROM folders WHERE account_id = ? AND name = ?`,
    )
    .get(input.accountId, input.folder)
  return row ? folderOfRow(row) : null
}

function listFolders(input: { accountId: string }): FolderState[] {
  return database()
    .prepare(
      `SELECT * FROM folders WHERE account_id = ? ORDER BY name ASC`,
    )
    .all(input.accountId)
    .map(folderOfRow)
}

/**
 * 服务器 STATUS 是文件夹计数的权威来源：本地只同步最近 N 封，
 * 用本地行重算出的未读数只是窗口内统计，会让 UI 在 716 与 20
 * 之间跳变。同步/写操作完成后用它校准。
 */
function setFolderCounts(input: {
  accountId: string
  folder: string
  totalCount: number
  unreadCount: number
}): null {
  database()
    .prepare(
      `UPDATE folders SET total_count = ?, unread_count = ?
       WHERE account_id = ? AND name = ?`,
    )
    .run(
      Math.max(0, Math.trunc(input.totalCount)),
      Math.max(0, Math.trunc(input.unreadCount)),
      input.accountId,
      input.folder,
    )
  return null
}

function folderOfRow(row: Record<string, unknown>): FolderState {
  const delimiter = optionalStr(row['delimiter'])
  const specialUse = optionalStr(row['special_use'])
  const highestModseq = optionalNum(row['highest_modseq'])
  const lastSyncAt = optionalNum(row['last_sync_at'])
  return {
    accountId: str(row['account_id']),
    name: str(row['name']),
    ...(delimiter !== undefined ? { delimiter } : {}),
    ...(specialUse !== undefined ? { specialUse } : {}),
    uidValidity: num(row['uid_validity']),
    uidNext: num(row['uid_next']),
    ...(highestModseq !== undefined ? { highestModseq } : {}),
    ...(lastSyncAt !== undefined ? { lastSyncAt } : {}),
    totalCount: num(row['total_count']),
    unreadCount: num(row['unread_count']),
  }
}

// ─── 同步事务 ───────────────────────────────────────────────────────

function applyFolderSync(batch: FolderSyncBatch): ApplyResult {
  const conn = database()
  const resetRefs: MailRef[] = []
  transaction(() => {
    upsertFolderRows(batch)
    const existing = existingMessages(batch.accountId, batch.folder)
    for (const message of batch.messages) {
      const previous = existing.get(message.uid)
      const unchanged = previous?.contentHash === message.contentHash
      // 结构未变时以 DB 为准保留正文缓存与摘要。
      const bodyCached = unchanged ? previous.bodyCached : false
      const bodyBytes = unchanged ? previous.bodyBytes : 0
      const bodyText = unchanged ? previous.bodyText : undefined
      const snippet = unchanged ? previous.snippet : undefined
      if (previous && !unchanged) {
        resetRefs.push({
          accountId: batch.accountId,
          folder: batch.folder,
          uid: message.uid,
        })
      }
      // batch 是归属权威；行字段只作数据载体，避免错误归属写入别的账号。
      writeMessageRow(
        conn,
        { ...message, accountId: batch.accountId, folder: batch.folder },
        {
          bodyCached,
          bodyBytes,
          bodyText,
          snippet,
        },
      )
    }
    for (const uid of batch.removedUids) {
      // 必须先删 FTS 再删 messages：反过来子查询就找不到 rowid 了。
      conn
        .prepare(
          `DELETE FROM messages_fts WHERE rowid IN (
             SELECT rowid FROM messages
             WHERE account_id = ? AND folder = ? AND uid = ?
           )`,
        )
        .run(batch.accountId, batch.folder, uid)
      conn
        .prepare(
          `DELETE FROM messages WHERE account_id = ? AND folder = ? AND uid = ?`,
        )
        .run(batch.accountId, batch.folder, uid)
      resetRefs.push({
        accountId: batch.accountId,
        folder: batch.folder,
        uid,
      })
    }
    updateFolderCounts(conn, batch.accountId, batch.folder)
  })
  return { resetRefs }
}

function upsertMessages(rows: MessageRow[]): ApplyResult {
  const conn = database()
  const resetRefs: MailRef[] = []
  const touched = new Set<string>()
  transaction(() => {
    const byFolder = new Map<string, MessageRow[]>()
    for (const row of rows) {
      const key = `${row.accountId}\u0000${row.folder}`
      const list = byFolder.get(key) ?? []
      list.push(row)
      byFolder.set(key, list)
    }
    for (const [key, group] of byFolder) {
      const [accountId, folder] = key.split('\u0000') as [string, string]
      const existing = existingMessages(accountId, folder)
      for (const row of group) {
        const previous = existing.get(row.uid)
        const unchanged = previous?.contentHash === row.contentHash
        if (previous && !unchanged) {
          resetRefs.push({
            accountId: row.accountId,
            folder: row.folder,
            uid: row.uid,
          })
        }
        writeMessageRow(conn, row, {
          bodyCached: unchanged ? previous.bodyCached : false,
          bodyBytes: unchanged ? previous.bodyBytes : 0,
          bodyText: unchanged ? previous.bodyText : undefined,
          snippet: unchanged ? previous.snippet : undefined,
        })
      }
      touched.add(key)
    }
    for (const key of touched) {
      const [accountId, folder] = key.split('\u0000') as [string, string]
      updateFolderCounts(conn, accountId, folder)
    }
  })
  return { resetRefs }
}

function upsertFolderRows(batch: FolderSyncBatch): void {
  database()
    .prepare(
      `
      INSERT INTO folders (
        account_id, name, delimiter, uid_validity, uid_next, highest_modseq,
        last_sync_at, total_count, unread_count
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, 0, 0)
      ON CONFLICT(account_id, name) DO UPDATE SET
        uid_validity = excluded.uid_validity,
        uid_next = excluded.uid_next,
        highest_modseq = COALESCE(excluded.highest_modseq, folders.highest_modseq),
        last_sync_at = excluded.last_sync_at
    `,
    )
    .run(
      batch.accountId,
      batch.folder,
      batch.uidValidity,
      batch.uidNext,
      batch.highestModseq ?? null,
      batch.lastSyncAt,
    )
}

interface ExistingMessage {
  contentHash: string
  bodyCached: boolean
  bodyBytes: number
  bodyText?: string
  snippet?: string
}

function existingMessages(
  accountId: string,
  folder: string,
): Map<number, ExistingMessage> {
  const rows = database()
    .prepare(
      `SELECT uid, content_hash, body_cached, body_bytes, body_text, snippet
       FROM messages WHERE account_id = ? AND folder = ?`,
    )
    .all(accountId, folder)
  const map = new Map<number, ExistingMessage>()
  for (const row of rows) {
    map.set(num(row['uid']), {
      contentHash: str(row['content_hash']),
      bodyCached: num(row['body_cached']) === 1,
      bodyBytes: num(row['body_bytes']),
      ...(optionalStr(row['body_text']) !== undefined
        ? { bodyText: optionalStr(row['body_text']) }
        : {}),
      ...(optionalStr(row['snippet']) !== undefined
        ? { snippet: optionalStr(row['snippet']) }
        : {}),
    })
  }
  return map
}

interface WriteOptions {
  bodyCached: boolean
  bodyBytes: number
  bodyText?: string
  snippet?: string
}

function writeMessageRow(
  conn: DatabaseSync,
  row: MessageRow,
  options: WriteOptions,
): void {
  const flags = normalizeFlags(row.flags)
  const from = row.from ?? []
  const to = row.to ?? []
  const cc = row.cc ?? []
  const bcc = row.bcc ?? []
  const written = conn
    .prepare(
      `
      INSERT INTO messages (
        account_id, folder, uid, message_id, in_reply_to, references_json,
        subject, from_name, from_addr, from_text, to_text, cc_text, bcc_text,
        to_json, cc_json, bcc_json, reply_to, date, internal_date, flags,
        unread, size, snippet, body_text, body_parts_json, single_part,
        body_cached, body_bytes, has_attachments, attachment_count,
        content_hash, modseq, deleted_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(account_id, folder, uid) DO UPDATE SET
        message_id = excluded.message_id,
        in_reply_to = excluded.in_reply_to,
        references_json = excluded.references_json,
        subject = excluded.subject,
        from_name = excluded.from_name,
        from_addr = excluded.from_addr,
        from_text = excluded.from_text,
        to_text = excluded.to_text,
        cc_text = excluded.cc_text,
        bcc_text = excluded.bcc_text,
        to_json = excluded.to_json,
        cc_json = excluded.cc_json,
        bcc_json = excluded.bcc_json,
        reply_to = excluded.reply_to,
        date = excluded.date,
        internal_date = excluded.internal_date,
        flags = excluded.flags,
        unread = excluded.unread,
        size = excluded.size,
        snippet = COALESCE(excluded.snippet, messages.snippet),
        body_text = COALESCE(excluded.body_text, messages.body_text),
        body_parts_json = excluded.body_parts_json,
        single_part = excluded.single_part,
        body_cached = excluded.body_cached,
        body_bytes = excluded.body_bytes,
        has_attachments = excluded.has_attachments,
        attachment_count = excluded.attachment_count,
        content_hash = excluded.content_hash,
        modseq = COALESCE(excluded.modseq, messages.modseq),
        deleted_at = excluded.deleted_at,
        updated_at = excluded.updated_at
      RETURNING rowid, subject, body_text, from_text,
                account_id, folder, uid
    `,
    )
    .get(
      row.accountId,
      row.folder,
      row.uid,
      row.messageId || null,
      row.inReplyTo ?? null,
      row.references?.length ? JSON.stringify(row.references) : null,
      row.subject || '',
      from[0]?.name ?? null,
      from[0]?.addr ?? null,
      addressesText(from),
      addressesText(to),
      addressesText(cc),
      addressesText(bcc),
      JSON.stringify(to),
      JSON.stringify(cc),
      JSON.stringify(bcc),
      null,
      row.date,
      row.internalDate ?? null,
      JSON.stringify(flags),
      flags.includes('\\Seen') ? 0 : 1,
      row.size,
      options.snippet !== undefined ? options.snippet : null,
      options.bodyText !== undefined
        ? truncateBytes(options.bodyText, MAX_BODY_TEXT_BYTES)
        : null,
      JSON.stringify(row.bodyParts ?? []),
      row.singlePart ? 1 : 0,
      options.bodyCached ? 1 : 0,
      options.bodyBytes,
      row.hasAttachment ? 1 : 0,
      row.attachmentCount ??
        (row.attachments ?? []).filter((item) => !item.isInline).length,
      row.contentHash || null,
      row.modseq ?? null,
      null,
      row.updatedAt || Date.now(),
    ) as Record<string, unknown> | undefined

  const ref: MailRef = {
    accountId: row.accountId,
    folder: row.folder,
    uid: row.uid,
  }
  replaceAttachmentResources(conn, ref, row.attachments ?? [], {
    preserveCache: options.bodyCached,
  })
  if (!options.bodyCached) {
    // 结构变化/新邮件时旧缓存文件会被清理，远程图缓存状态也一并重置；
    // 超大附件保存记录与正文无关，保持保留。
    conn
      .prepare(
        `UPDATE message_resources
            SET cache_path = NULL, cache_state = 'none', uid_validity = NULL,
                fetched_at = NULL, last_error = NULL, updated_at = ?
          WHERE account_id = ? AND folder = ? AND uid = ?
            AND kind = 'remote'`,
      )
      .run(Date.now(), row.accountId, row.folder, row.uid)
  }

  // 必须用 UPSERT 后的最终值建索引：body_text 走 COALESCE，同步层在
  // contentHash 未变时传 undefined，用入参会把已有正文索引清空。
  // 附件必须已写入，attachment_text 才能聚合到最新文件名。
  if (written) reindexMessageRow(conn, written)
}

/** 用 messages 的最终行更新全文索引；rowid 是两表的唯一关联。 */
function reindexMessageRow(
  conn: DatabaseSync,
  row: Record<string, unknown>,
): void {
  const rowid = Number(row['rowid'])
  if (!Number.isSafeInteger(rowid)) return
  // 附件是一对多，聚合到邮件行后再分词；filename 为空的内嵌部件跳过。
  const attachments = conn
    .prepare(
      `SELECT group_concat(filename, ' ') AS text
         FROM message_resources
        WHERE account_id = ? AND folder = ? AND uid = ?
          AND kind = 'attachment'
          AND filename IS NOT NULL AND filename <> ''`,
    )
    .get(
      str(row['account_id']),
      str(row['folder']),
      Number(row['uid']),
    ) as Record<string, unknown> | undefined
  conn.prepare('DELETE FROM messages_fts WHERE rowid = ?').run(rowid)
  conn
    .prepare(
      `INSERT INTO messages_fts(
         rowid, subject, body_text, from_text, attachment_text
       ) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      rowid,
      indexTextOf(str(row['subject'])),
      indexTextOf(str(row['body_text'])),
      indexTextOf(str(row['from_text'])),
      indexTextOf(str(attachments?.['text'])),
    )
}

function updateFolderCounts(
  conn: DatabaseSync,
  accountId: string,
  folder: string,
): void {
  conn
    .prepare(
      `
      UPDATE folders SET
        total_count = (
          SELECT COUNT(*) FROM messages
          WHERE account_id = ? AND folder = ? AND deleted_at IS NULL
        ),
        unread_count = (
          SELECT COUNT(*) FROM messages
          WHERE account_id = ? AND folder = ? AND unread = 1
            AND deleted_at IS NULL
        )
      WHERE account_id = ? AND name = ?
    `,
    )
    .run(accountId, folder, accountId, folder, accountId, folder)
}

// ─── 行读取 ─────────────────────────────────────────────────────────

const SUMMARY_COLUMNS = `messages.account_id, messages.folder, messages.uid,
  messages.subject, messages.from_name, messages.from_addr, messages.to_json,
  messages.date, messages.flags, messages.unread, messages.has_attachments,
  messages.snippet`

function summaryOfRow(row: Record<string, unknown>): MailSummary {
  const flags = flagsOf(row['flags'])
  const name = optionalStr(row['from_name'])
  const addr = optionalStr(row['from_addr']) ?? ''
  const snippet = optionalStr(row['snippet'])
  return {
    ref: messageRef(str(row['account_id']), str(row['folder']), num(row['uid'])),
    accountId: str(row['account_id']),
    folder: str(row['folder']),
    uid: num(row['uid']),
    subject: str(row['subject']),
    from: {
      ...(name !== undefined ? { name } : {}),
      addr,
    },
    to: addressesOf(row['to_json']),
    date: num(row['date']),
    unread: num(row['unread']) === 1,
    flagged: flags.includes('\\Flagged'),
    hasAttachment: num(row['has_attachments']) === 1,
    ...(snippet !== undefined ? { snippet } : {}),
  }
}

function getMessage(ref: MailRef): MessageRow | null {
  const row = database()
    .prepare(
      `SELECT m.*, COALESCE(f.uid_validity, 0) AS uid_validity
       FROM messages m
       LEFT JOIN folders f
         ON f.account_id = m.account_id AND f.name = m.folder
       WHERE m.account_id = ? AND m.folder = ? AND m.uid = ?
         AND m.deleted_at IS NULL`,
    )
    .get(ref.accountId, ref.folder, ref.uid)
  if (!row) return null
  return messageRowOf(row, attachmentsOf(ref))
}

function getDeletedMessage(ref: MailRef): MessageRow | null {
  const row = database()
    .prepare(
      `SELECT m.*, COALESCE(f.uid_validity, 0) AS uid_validity
       FROM messages m
       LEFT JOIN folders f
         ON f.account_id = m.account_id AND f.name = m.folder
       WHERE m.account_id = ? AND m.folder = ? AND m.uid = ?
         AND m.deleted_at IS NOT NULL`,
    )
    .get(ref.accountId, ref.folder, ref.uid)
  if (!row) return null
  return messageRowOf(row, attachmentsOf(ref))
}

function listDeletedRefs(input: {
  accountId: string
  folder: string
}): MailRef[] {
  const rows = database()
    .prepare(
      `SELECT account_id, folder, uid FROM messages
       WHERE account_id = ? AND folder = ? AND deleted_at IS NOT NULL
       ORDER BY uid ASC`,
    )
    .all(input.accountId, input.folder)
  return rows.map((row) => ({
    accountId: str(row['account_id']),
    folder: str(row['folder']),
    uid: num(row['uid']),
  }))
}

function listMessages(input: {
  accountId: string
  folder: string
}): MessageRow[] {
  const rows = database()
    .prepare(
      `SELECT m.*, COALESCE(f.uid_validity, 0) AS uid_validity
       FROM messages m
       LEFT JOIN folders f
         ON f.account_id = m.account_id AND f.name = m.folder
       WHERE m.account_id = ? AND m.folder = ? AND m.deleted_at IS NULL
       ORDER BY m.uid ASC`,
    )
    .all(input.accountId, input.folder)
  const attachments = attachmentsByUid(input.accountId, input.folder)
  return rows.map((row) =>
    messageRowOf(row, attachments.get(num(row['uid'])) ?? []),
  )
}

/** 历史回填按 UID 批量取现有行；包含软删行，调用方据此跳过。 */
function listMessagesByUids(input: {
  accountId: string
  folder: string
  uids: number[]
}): MessageRow[] {
  if (input.uids.length === 0) return []
  const placeholders = input.uids.map(() => '?').join(', ')
  const rows = database()
    .prepare(
      `SELECT m.*, COALESCE(f.uid_validity, 0) AS uid_validity
       FROM messages m
       LEFT JOIN folders f
         ON f.account_id = m.account_id AND f.name = m.folder
       WHERE m.account_id = ? AND m.folder = ?
         AND m.uid IN (${placeholders})`,
    )
    .all(input.accountId, input.folder, ...input.uids)
  const attachments = attachmentsByUid(input.accountId, input.folder)
  return rows.map((row) =>
    messageRowOf(row, attachments.get(num(row['uid'])) ?? []),
  )
}

/** 历史回填进度：本地有效行的最小 UID。 */
function minUid(input: { accountId: string; folder: string }): number | null {
  const row = database()
    .prepare(
      `SELECT MIN(uid) AS uid FROM messages
       WHERE account_id = ? AND folder = ? AND deleted_at IS NULL`,
    )
    .get(input.accountId, input.folder)
  const uid = optionalNum(row?.['uid'])
  return uid !== undefined && uid > 0 ? uid : null
}

/** 旧缓存正文回填：已缓存但 body_text 为空的行。 */
function listMessagesMissingBodyText(input: { limit: number }): MessageRow[] {
  const limit = Math.max(1, Math.trunc(input.limit) || 1)
  const rows = database()
    .prepare(
      `SELECT m.*, COALESCE(f.uid_validity, 0) AS uid_validity
       FROM messages m
       LEFT JOIN folders f
         ON f.account_id = m.account_id AND f.name = m.folder
       WHERE m.body_cached = 1
         AND (m.body_text IS NULL OR m.body_text = '')
         AND m.deleted_at IS NULL
       ORDER BY m.uid DESC
       LIMIT ?`,
    )
    .all(limit)
  return rows.map((row) => messageRowOf(row, []))
}

/**
 * 手动正文同步的候选 UID。
 *
 * 语义是“先取最近 N 封窗口，再在窗口内过滤未缓存”，不是“未缓存里取
 * 最近 N 封”：最近 50 封都已缓存时，recent50 必须为 0，而不是把更早
 * 的未缓存邮件算进来。
 */
function listUidsNeedingBody(input: {
  accountId: string
  folder: string
  limit?: number
}): number[] {
  const limit =
    typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(1, Math.trunc(input.limit))
      : null
  const sql = `
    SELECT uid FROM (
      SELECT uid, date, body_cached FROM messages
      WHERE account_id = ? AND folder = ? AND deleted_at IS NULL
      ORDER BY date DESC, uid DESC
      ${limit === null ? '' : 'LIMIT ?'}
    ) WHERE body_cached = 0
    ORDER BY date DESC, uid DESC`
  const statement = database().prepare(sql)
  const rows =
    limit === null
      ? statement.all(input.accountId, input.folder)
      : statement.all(input.accountId, input.folder, limit)
  return rows
    .map((row) => optionalNum(row['uid']))
    .filter((uid): uid is number => uid !== undefined && uid > 0)
}

/** 三档范围的待同步计数；窗口语义与 listUidsNeedingBody 一致。 */
function bodySyncPlan(input: {
  accountId: string
  folder: string
}): { recent50: number; recent200: number; all: number } {
  const row = database()
    .prepare(
      `SELECT
        (SELECT count(*) FROM (
           SELECT body_cached FROM messages
           WHERE account_id = ? AND folder = ? AND deleted_at IS NULL
           ORDER BY date DESC, uid DESC LIMIT 50
         ) WHERE body_cached = 0) AS recent50,
        (SELECT count(*) FROM (
           SELECT body_cached FROM messages
           WHERE account_id = ? AND folder = ? AND deleted_at IS NULL
           ORDER BY date DESC, uid DESC LIMIT 200
         ) WHERE body_cached = 0) AS recent200,
        (SELECT count(*) FROM messages
         WHERE account_id = ? AND folder = ? AND deleted_at IS NULL
           AND body_cached = 0) AS all_count`,
    )
    .get(
      input.accountId,
      input.folder,
      input.accountId,
      input.folder,
      input.accountId,
      input.folder,
    )
  return {
    recent50: num(row?.['recent50']),
    recent200: num(row?.['recent200']),
    // all 是 SQL 关键字，列别名加后缀避免语法错误。
    all: num(row?.['all_count']),
  }
}

function messageRowOf(
  row: Record<string, unknown>,
  attachments: AttachmentMeta[],
): MessageRow {
  const flags = flagsOf(row['flags'])
  const from = fromOf(row)
  const to = addressesOf(row['to_json'])
  const cc = addressesOf(row['cc_json'])
  const bcc = addressesOf(row['bcc_json'])
  const inReplyTo = optionalStr(row['in_reply_to'])
  const references = stringArray(row['references_json'])
  const snippet = optionalStr(row['snippet'])
  const bodyText = optionalStr(row['body_text'])
  const internalDate = optionalNum(row['internal_date'])
  const modseq = optionalNum(row['modseq'])
  const deletedAt = optionalNum(row['deleted_at'])
  return {
    accountId: str(row['account_id']),
    folder: str(row['folder']),
    uid: num(row['uid']),
    unread: num(row['unread']) === 1,
    uidValidity: num(row['uid_validity']),
    messageId: str(row['message_id']),
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    ...(references.length > 0 ? { references } : {}),
    subject: str(row['subject']),
    from,
    to,
    cc,
    ...(bcc.length > 0 ? { bcc } : {}),
    date: num(row['date']),
    size: num(row['size']),
    flags,
    hasAttachment: num(row['has_attachments']) === 1,
    attachments,
    bodyParts: bodyPartsOf(row['body_parts_json']),
    singlePart: num(row['single_part']) === 1,
    bodyCached: num(row['body_cached']) === 1,
    bodyBytes: num(row['body_bytes']),
    contentHash: str(row['content_hash']),
    ...(modseq !== undefined ? { modseq } : {}),
    ...(snippet !== undefined ? { snippet } : {}),
    updatedAt: num(row['updated_at']),
    ...(internalDate !== undefined ? { internalDate } : {}),
    ...(bodyText !== undefined ? { bodyText } : {}),
    ...(deletedAt !== undefined ? { deletedAt } : {}),
    attachmentCount: num(row['attachment_count']),
  }
}

function resourceCacheStateOf(value: unknown): ResourceCacheState {
  return value === 'cached' || value === 'failed' ? value : 'none'
}

function messageExists(conn: DatabaseSync, ref: MailRef): boolean {
  return Boolean(
    conn
      .prepare(
        `SELECT 1 FROM messages
          WHERE account_id = ? AND folder = ? AND uid = ? LIMIT 1`,
      )
      .get(ref.accountId, ref.folder, ref.uid),
  )
}

const RESOURCE_INPUT_COLUMNS: ReadonlyArray<
  readonly [keyof MessageResourceInput, string]
> = [
  ['part', 'part'],
  ['filename', 'filename'],
  ['contentType', 'content_type'],
  ['size', 'size'],
  ['contentId', 'content_id'],
  ['disposition', 'disposition'],
  ['encoding', 'encoding'],
  ['url', 'url'],
  ['itemId', 'item_id'],
  ['cachePath', 'cache_path'],
  ['cacheState', 'cache_state'],
  ['uidValidity', 'uid_validity'],
  ['fetchedAt', 'fetched_at'],
  ['lastError', 'last_error'],
  ['savedPath', 'saved_path'],
  ['savedAt', 'saved_at'],
  ['contentSha256', 'content_sha256'],
]

/** 局部 upsert：未提供的字段保持原值，null 显式清空。 */
function upsertResourceRow(
  conn: DatabaseSync,
  ref: MailRef,
  input: MessageResourceInput,
): void {
  if (
    !input ||
    typeof input.resourceKey !== 'string' ||
    !input.resourceKey ||
    !RESOURCE_KINDS.has(input.kind)
  ) {
    return
  }
  if (!messageExists(conn, ref)) return
  const now = Date.now()
  const normalized: MessageResourceInput = { ...input }
  if (normalized.savedPath !== undefined && normalized.savedAt === undefined) {
    normalized.savedAt = normalized.savedPath === null ? null : now
  }
  const columns = [
    'account_id',
    'folder',
    'uid',
    'resource_key',
    'kind',
    'created_at',
    'updated_at',
  ]
  const values: Array<string | number | null> = [
    ref.accountId,
    ref.folder,
    ref.uid,
    normalized.resourceKey,
    normalized.kind,
    now,
    now,
  ]
  const updates = ['kind = excluded.kind', 'updated_at = excluded.updated_at']
  for (const [field, column] of RESOURCE_INPUT_COLUMNS) {
    const raw = normalized[field]
    if (raw === undefined) continue
    const value = field === 'cacheState' ? resourceCacheStateOf(raw) : raw
    columns.push(column)
    values.push(value as string | number | null)
    updates.push(`${column} = excluded.${column}`)
  }
  conn
    .prepare(
      `INSERT INTO message_resources (${columns.join(', ')})
       VALUES (${columns.map(() => '?').join(', ')})
       ON CONFLICT(account_id, folder, uid, resource_key) DO UPDATE SET
         ${updates.join(', ')}`,
    )
    .run(...values)
}

/** 重建该邮件的附件/内嵌图元数据，按 resource_key 保留保存/缓存瞬态字段。 */
function replaceAttachmentResources(
  conn: DatabaseSync,
  ref: MailRef,
  items: Array<AttachmentMeta | AttachmentRow>,
  options: { preserveCache: boolean },
): void {
  const oldRows = conn
    .prepare(
      `SELECT * FROM message_resources
        WHERE account_id = ? AND folder = ? AND uid = ?
          AND kind IN ('attachment', 'inline')`,
    )
    .all(ref.accountId, ref.folder, ref.uid)
  const oldByKey = new Map<string, Record<string, unknown>>()
  for (const row of oldRows) {
    oldByKey.set(str(row['resource_key']), row)
  }
  const keys = attachmentResourceKeys(items as AttachmentMeta[])
  conn
    .prepare(
      `DELETE FROM message_resources
        WHERE account_id = ? AND folder = ? AND uid = ?
          AND kind IN ('attachment', 'inline')`,
    )
    .run(ref.accountId, ref.folder, ref.uid)
  for (let index = 0; index < items.length; index += 1) {
    const attachment = items[index]
    const resourceKey = keys[index]
    if (!attachment || !resourceKey) continue
    const old = oldByKey.get(resourceKey)
    const explicit = attachment as AttachmentRow
    const input: MessageResourceInput = {
      resourceKey,
      kind: attachment.isInline ? 'inline' : 'attachment',
      part: attachment.part,
      filename: attachment.filename || null,
      contentType: attachment.contentType || null,
      size: attachment.size,
      contentId: attachment.contentId ?? null,
      disposition: attachment.disposition,
      encoding: attachment.encoding ?? null,
    }
    const savedPath =
      explicit.savedPath !== undefined
        ? explicit.savedPath
        : optionalStr(old?.['saved_path'])
    if (savedPath !== undefined) {
      const savedAt =
        explicit.savedPath !== undefined && explicit.savedAt !== undefined
          ? explicit.savedAt
          : (optionalNum(old?.['saved_at']) ?? Date.now())
      input.savedPath = savedPath
      input.savedAt = savedAt
    }
    const oldContentSha256 = optionalStr(old?.['content_sha256'])
    if (oldContentSha256 !== undefined) {
      input.contentSha256 = oldContentSha256
    }
    if (options.preserveCache && old) {
      input.cachePath = optionalStr(old['cache_path']) ?? null
      input.cacheState = resourceCacheStateOf(old['cache_state'])
      input.uidValidity = optionalNum(old['uid_validity']) ?? null
      input.fetchedAt = optionalNum(old['fetched_at']) ?? null
      input.lastError = optionalStr(old['last_error']) ?? null
    }
    upsertResourceRow(conn, ref, input)
  }
}

function resourceRowOf(row: Record<string, unknown>): MessageResourceRow {
  return {
    accountId: str(row['account_id']),
    folder: str(row['folder']),
    uid: num(row['uid']),
    resourceKey: str(row['resource_key']),
    kind: str(row['kind']) as MessageResourceKind,
    ...(optionalStr(row['part']) !== undefined
      ? { part: optionalStr(row['part']) }
      : {}),
    ...(optionalStr(row['filename']) !== undefined
      ? { filename: optionalStr(row['filename']) }
      : {}),
    ...(optionalStr(row['content_type']) !== undefined
      ? { contentType: optionalStr(row['content_type']) }
      : {}),
    ...(optionalNum(row['size']) !== undefined
      ? { size: optionalNum(row['size']) }
      : {}),
    ...(optionalStr(row['content_id']) !== undefined
      ? { contentId: optionalStr(row['content_id']) }
      : {}),
    ...(optionalStr(row['disposition']) !== undefined
      ? { disposition: optionalStr(row['disposition']) }
      : {}),
    ...(optionalStr(row['encoding']) !== undefined
      ? { encoding: optionalStr(row['encoding']) }
      : {}),
    ...(optionalStr(row['url']) !== undefined
      ? { url: optionalStr(row['url']) }
      : {}),
    ...(optionalStr(row['item_id']) !== undefined
      ? { itemId: optionalStr(row['item_id']) }
      : {}),
    ...(optionalStr(row['cache_path']) !== undefined
      ? { cachePath: optionalStr(row['cache_path']) }
      : {}),
    cacheState: resourceCacheStateOf(row['cache_state']),
    ...(optionalNum(row['uid_validity']) !== undefined
      ? { uidValidity: optionalNum(row['uid_validity']) }
      : {}),
    ...(optionalNum(row['fetched_at']) !== undefined
      ? { fetchedAt: optionalNum(row['fetched_at']) }
      : {}),
    ...(optionalStr(row['last_error']) !== undefined
      ? { lastError: optionalStr(row['last_error']) }
      : {}),
    ...(optionalStr(row['saved_path']) !== undefined
      ? { savedPath: optionalStr(row['saved_path']) }
      : {}),
    ...(optionalNum(row['saved_at']) !== undefined
      ? { savedAt: optionalNum(row['saved_at']) }
      : {}),
    ...(optionalStr(row['content_sha256']) !== undefined
      ? { contentSha256: optionalStr(row['content_sha256']) }
      : {}),
    createdAt: num(row['created_at']),
    updatedAt: num(row['updated_at']),
  }
}

function listResources(input: {
  ref: MailRef
  kind?: MessageResourceKind
}): MessageResourceRow[] {
  const { ref, kind } = input
  const rows = kind
    ? database()
        .prepare(
          `SELECT * FROM message_resources
            WHERE account_id = ? AND folder = ? AND uid = ? AND kind = ?
            ORDER BY resource_key ASC`,
        )
        .all(ref.accountId, ref.folder, ref.uid, kind)
    : database()
        .prepare(
          `SELECT * FROM message_resources
            WHERE account_id = ? AND folder = ? AND uid = ?
            ORDER BY kind ASC, resource_key ASC`,
        )
        .all(ref.accountId, ref.folder, ref.uid)
  return rows.map(resourceRowOf)
}

function upsertResources(input: {
  ref: MailRef
  items: MessageResourceInput[]
}): null {
  const conn = database()
  transaction(() => {
    for (const item of input.items) {
      upsertResourceRow(conn, input.ref, item)
    }
  })
  return null
}

function listResourcesBySavedPath(input: {
  savedPath: string
}): MessageResourceRow[] {
  return database()
    .prepare(
      `SELECT * FROM message_resources
        WHERE saved_path = ?
        ORDER BY saved_at DESC, updated_at DESC`,
    )
    .all(input.savedPath)
    .map(resourceRowOf)
}

function listResourcesByContentHash(input: {
  contentSha256: string
}): MessageResourceRow[] {
  return database()
    .prepare(
      `SELECT * FROM message_resources
        WHERE content_sha256 = ?
        ORDER BY saved_at DESC, updated_at DESC`,
    )
    .all(input.contentSha256)
    .map(resourceRowOf)
}

// ─── 资源键/缓存路径（与 body-cache.ts 保持同算法） ─────────────────

function workerSafeSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 120 &&
    value !== '.' &&
    value !== '..' &&
    !/[\\/]/.test(value) &&
    !/[\u0000-\u001f\u007f]/.test(value)
  )
}

function workerFolderDirName(folder: string): string {
  const encoded = encodeURIComponent(folder)
  if (workerSafeSegment(encoded)) return encoded
  return `h-${createHash('sha256').update(folder).digest('hex')}`
}

function workerAccountDirName(accountId: string): string {
  return workerSafeSegment(accountId)
    ? accountId
    : `h-${createHash('sha256').update(accountId).digest('hex')}`
}

function cacheBodyPrefix(ref: MailRef): string {
  return joinPath(
    'cache',
    workerAccountDirName(ref.accountId),
    'folders',
    workerFolderDirName(ref.folder),
    'bodies',
    String(ref.uid),
  )
}

function migratedCachePath(
  cachePath: string | undefined,
  fromRef: MailRef,
  toRef: MailRef,
): string | null {
  if (cachePath === undefined) return null
  const oldPrefix = cacheBodyPrefix(fromRef)
  const newPrefix = cacheBodyPrefix(toRef)
  if (cachePath === oldPrefix) return newPrefix
  if (cachePath.startsWith(`${oldPrefix}${pathSep}`)) {
    return `${newPrefix}${cachePath.slice(oldPrefix.length)}`
  }
  return cachePath
}

/** 邮件移动到新位置：保留资源保存记录/内容哈希，只迁移归属与缓存元数据。 */
function migrateMessage(input: {
  fromRef: MailRef
  toRef: MailRef
  uidValidity: number
}): null {
  const conn = database()
  const fromRef = input.fromRef
  const toRef = input.toRef
  if (
    fromRef.accountId !== toRef.accountId ||
    (fromRef.folder === toRef.folder && fromRef.uid === toRef.uid)
  ) {
    return null
  }
  transaction(() => {
    const oldRow = conn
      .prepare(
        `SELECT rowid AS __rowid, * FROM messages
          WHERE account_id = ? AND folder = ? AND uid = ?`,
      )
      .get(fromRef.accountId, fromRef.folder, fromRef.uid) as
      | Record<string, unknown>
      | undefined
    if (!oldRow) return
    const oldRowid = num(oldRow['__rowid'])
    // 目标行若已存在（例如同步提前建行），先移除它再以源行为准重建；
    // 级联删除其资源，避免主键冲突。
    const existingTarget = conn
      .prepare(
        `SELECT rowid AS __rowid FROM messages
          WHERE account_id = ? AND folder = ? AND uid = ?`,
      )
      .get(toRef.accountId, toRef.folder, toRef.uid) as
      | Record<string, unknown>
      | undefined
    if (existingTarget) {
      conn
        .prepare('DELETE FROM messages_fts WHERE rowid = ?')
        .run(num(existingTarget['__rowid']))
      conn
        .prepare(
          `DELETE FROM messages WHERE account_id = ? AND folder = ? AND uid = ?`,
        )
        .run(toRef.accountId, toRef.folder, toRef.uid)
    }
    // 先读旧资源行，再移动 messages 主键（外键要求目标行先存在）。
    const resources = conn
      .prepare(
        `SELECT resource_key, cache_path, uid_validity FROM message_resources
          WHERE account_id = ? AND folder = ? AND uid = ?
          ORDER BY resource_key ASC`,
      )
      .all(fromRef.accountId, fromRef.folder, fromRef.uid) as Record<
      string,
      unknown
    >[]
    conn
      .prepare('DELETE FROM messages_fts WHERE rowid = ?')
      .run(oldRowid)
    const columns = (
      conn.prepare('PRAGMA table_info(messages)').all() as Record<
        string,
        unknown
      >[]
    ).map((column) => str(column['name']))
    const now = Date.now()
    const values = columns.map((column): string | number | null => {
      if (column === 'folder') return toRef.folder
      if (column === 'uid') return toRef.uid
      if (column === 'deleted_at') return null
      if (column === 'updated_at') return now
      const value = oldRow[column]
      if (typeof value === 'string' || typeof value === 'number') return value
      if (typeof value === 'bigint') return Number(value)
      return null
    })
    const inserted = conn
      .prepare(
        `INSERT INTO messages (${columns.join(', ')})
         VALUES (${columns.map(() => '?').join(', ')})
         RETURNING rowid`,
      )
      .get(...values) as Record<string, unknown> | undefined
    for (const row of resources) {
      const hadUidValidity = optionalNum(row['uid_validity']) !== undefined
      conn
        .prepare(
          `UPDATE message_resources
              SET folder = ?, uid = ?, cache_path = ?,
                  uid_validity = ?, updated_at = ?
            WHERE account_id = ? AND folder = ? AND uid = ?
              AND resource_key = ?`,
        )
        .run(
          toRef.folder,
          toRef.uid,
          migratedCachePath(optionalStr(row['cache_path']), fromRef, toRef),
          hadUidValidity ? input.uidValidity : null,
          now,
          fromRef.accountId,
          fromRef.folder,
          fromRef.uid,
          str(row['resource_key']),
        )
    }
    conn
      .prepare(
        `DELETE FROM messages
          WHERE account_id = ? AND folder = ? AND uid = ?`,
      )
      .run(fromRef.accountId, fromRef.folder, fromRef.uid)
    if (inserted) {
      reindexMessageRow(conn, {
        rowid: num(inserted['rowid']),
        subject: oldRow['subject'],
        body_text: oldRow['body_text'],
        from_text: oldRow['from_text'],
        account_id: toRef.accountId,
        folder: toRef.folder,
        uid: toRef.uid,
      })
    }
    updateFolderCounts(conn, fromRef.accountId, fromRef.folder)
    if (toRef.folder !== fromRef.folder) {
      updateFolderCounts(conn, toRef.accountId, toRef.folder)
    }
  })
  return null
}

function attachmentsOf(ref: MailRef): AttachmentMeta[] {
  return database()
    .prepare(
      `SELECT * FROM message_resources
       WHERE account_id = ? AND folder = ? AND uid = ?
         AND kind IN ('attachment', 'inline')
       ORDER BY part ASC, resource_key ASC`,
    )
    .all(ref.accountId, ref.folder, ref.uid)
    .map(attachmentMetaOf)
}

function attachmentsByUid(
  accountId: string,
  folder: string,
): Map<number, AttachmentMeta[]> {
  const rows = database()
    .prepare(
      `SELECT * FROM message_resources
       WHERE account_id = ? AND folder = ? AND kind IN ('attachment', 'inline')
       ORDER BY part ASC, resource_key ASC`,
    )
    .all(accountId, folder)
  const map = new Map<number, AttachmentMeta[]>()
  for (const row of rows) {
    const uid = num(row['uid'])
    const list = map.get(uid) ?? []
    list.push(attachmentMetaOf(row))
    map.set(uid, list)
  }
  return map
}

function attachmentMetaOf(row: Record<string, unknown>): AttachmentMeta {
  const encoding = optionalStr(row['encoding'])
  const contentId = optionalStr(row['content_id'])
  const isInline = str(row['kind']) === 'inline'
  return {
    part: str(row['part']),
    filename: str(row['filename']),
    contentType: str(row['content_type']),
    size: num(row['size']),
    ...(encoding !== undefined ? { encoding } : {}),
    disposition:
      str(row['disposition']) === 'inline' || isInline
        ? 'inline'
        : 'attachment',
    ...(contentId !== undefined ? { contentId } : {}),
    isInline,
  }
}

function attachmentRowOf(row: Record<string, unknown>): AttachmentRow {
  const savedPath = optionalStr(row['saved_path'])
  const savedAt = optionalNum(row['saved_at'])
  return {
    ...attachmentMetaOf(row),
    ...(savedPath !== undefined ? { savedPath } : {}),
    ...(savedAt !== undefined ? { savedAt } : {}),
  }
}

// ─── 列表与搜索 ─────────────────────────────────────────────────────

function listFolder(input: {
  accountId: string
  folder: string
  cursor?: Cursor
  limit?: number
}): Page<MailSummary> {
  const limit = clampLimit(input.limit, 50)
  const cursor = input.cursor
  const rows = cursor
    ? database()
        .prepare(
          `SELECT ${SUMMARY_COLUMNS} FROM messages
           WHERE account_id = ? AND folder = ? AND deleted_at IS NULL
             AND (date < ? OR (date = ? AND uid < ?))
           ORDER BY date DESC, uid DESC
           LIMIT ?`,
        )
        .all(
          input.accountId,
          input.folder,
          cursor.date,
          cursor.date,
          cursor.uid,
          limit + 1,
        )
    : database()
        .prepare(
          `SELECT ${SUMMARY_COLUMNS} FROM messages
           WHERE account_id = ? AND folder = ? AND deleted_at IS NULL
           ORDER BY date DESC, uid DESC
           LIMIT ?`,
        )
        .all(input.accountId, input.folder, limit + 1)
  return pageOf(rows, limit)
}

function search(query: MailQuery): Page<MailSummary> {
  const limit = clampLimit(query.limit)
  const clauses: string[] = ['messages.deleted_at IS NULL']
  const params: Array<string | number> = []
  const ftsExpressions: string[] = []

  if (query.accountIds) {
    if (query.accountIds.length === 0) return { items: [] }
    clauses.push(
      `messages.account_id IN (${query.accountIds.map(() => '?').join(', ')})`,
    )
    params.push(...query.accountIds)
  }
  if (query.folders) {
    if (query.folders.length === 0) return { items: [] }
    clauses.push(
      `messages.folder IN (${query.folders.map(() => '?').join(', ')})`,
    )
    params.push(...query.folders)
  }
  // 顶部搜索框匹配主题、正文与附件文件名；发件人走独立的 from 条件。
  if (query.text) {
    const match = buildTextMatch(
      query.text,
      'subject body_text attachment_text',
    )
    ftsExpressions.push(...match.ftsExpressions)
    // 只有单字汉字 / 纯符号这些 FTS 覆盖不到的片段才走字面包含。
    for (const pattern of match.likePatterns) {
      clauses.push(
        `(messages.subject LIKE ? ESCAPE '\\'
          OR messages.body_text LIKE ? ESCAPE '\\'
          OR EXISTS (
            SELECT 1 FROM message_resources r
             WHERE r.account_id = messages.account_id
               AND r.folder = messages.folder
               AND r.uid = messages.uid
               AND r.kind = 'attachment'
               AND r.filename LIKE ? ESCAPE '\\'
          ))`,
      )
      params.push(pattern, pattern, pattern)
    }
  }
  if (query.from) {
    const match = buildTextMatch(query.from, 'from_text')
    ftsExpressions.push(...match.ftsExpressions)
    // 中文单字姓名在 bigram 索引里不可见，只对 from_text 做字面包含。
    for (const pattern of match.likePatterns) {
      clauses.push(`messages.from_text LIKE ? ESCAPE '\\'`)
      params.push(pattern)
    }
  }
  if (query.subject) {
    clauses.push(`messages.subject LIKE ? ESCAPE '\\'`)
    params.push(likePattern(query.subject))
  }
  if (query.since !== undefined) {
    clauses.push('messages.date >= ?')
    params.push(query.since)
  }
  if (query.before !== undefined) {
    clauses.push('messages.date < ?')
    params.push(query.before)
  }
  if (query.unreadOnly) clauses.push('messages.unread = 1')
  if (query.hasAttachments) clauses.push('messages.has_attachments = 1')
  // 所有搜索都按日期倒序，游标与普通列表一致，可稳定翻页。
  if (query.cursor) {
    clauses.push(
      '(messages.date < ? OR (messages.date = ? AND messages.uid < ?))',
    )
    params.push(query.cursor.date, query.cursor.date, query.cursor.uid)
  }
  params.push(limit + 1)

  const fts =
    ftsExpressions.length > 0 ? ftsExpressions.join(' AND ') : null
  const rows = fts
    ? (database()
        .prepare(
          `SELECT ${SUMMARY_COLUMNS} FROM messages
           JOIN messages_fts ON messages_fts.rowid = messages.rowid
           WHERE messages_fts MATCH ? AND ${clauses.join(' AND ')}
           ORDER BY messages.date DESC, messages.uid DESC
           LIMIT ?`,
        )
        .all(fts, ...params) as Record<string, unknown>[])
    : (database()
        .prepare(
          `SELECT ${SUMMARY_COLUMNS} FROM messages
           WHERE ${clauses.join(' AND ')}
           ORDER BY messages.date DESC, messages.uid DESC
           LIMIT ?`,
        )
        .all(...params) as Record<string, unknown>[])

  return pageOf(rows, limit)
}

function pageOf(
  rows: Record<string, unknown>[],
  limit: number,
): Page<MailSummary> {
  const hasMore = rows.length > limit
  const items = rows.slice(0, limit).map(summaryOfRow)
  const last = items[items.length - 1]
  return {
    items,
    ...(hasMore && last
      ? { nextCursor: { date: last.date, uid: last.uid } }
      : {}),
  }
}

// ─── flags / 删除 / 清理 ────────────────────────────────────────────

function updateFlags(input: {
  ref: MailRef
  flags: string[]
  modseq?: number
}): null {
  const conn = database()
  const flags = normalizeFlags(input.flags)
  transaction(() => {
    const result = conn
      .prepare(
        `UPDATE messages SET flags = ?, unread = ?, modseq = COALESCE(?, modseq),
           updated_at = ?
         WHERE account_id = ? AND folder = ? AND uid = ? AND deleted_at IS NULL`,
      )
      .run(
        JSON.stringify(flags),
        flags.includes('\\Seen') ? 0 : 1,
        input.modseq ?? null,
        Date.now(),
        input.ref.accountId,
        input.ref.folder,
        input.ref.uid,
      )
    if (Number(result.changes) > 0) {
      updateFolderCounts(conn, input.ref.accountId, input.ref.folder)
    }
  })
  return null
}

/**
 * 一次性按未读 UID 集合校准文件夹的已读状态：集合内为未读，其余为
 * 已读。只增删 \Seen 位并保留其他 flags；软删行不动。
 */
function syncReadState(input: {
  accountId: string
  folder: string
  unreadUids: number[]
}): number {
  const conn = database()
  const unread = new Set(
    input.unreadUids.filter(
      (uid): uid is number =>
        typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0,
    ),
  )
  let changed = 0
  transaction(() => {
    const rows = conn
      .prepare(
        `SELECT uid, flags FROM messages
         WHERE account_id = ? AND folder = ? AND deleted_at IS NULL`,
      )
      .all(input.accountId, input.folder) as Array<Record<string, unknown>>
    const update = conn.prepare(
      `UPDATE messages SET flags = ?, unread = ?, updated_at = ?
       WHERE account_id = ? AND folder = ? AND uid = ? AND deleted_at IS NULL`,
    )
    const now = Date.now()
    for (const row of rows) {
      const uid = Number(row['uid'])
      const flags = flagsOf(row['flags'])
      const shouldUnread = unread.has(uid)
      const hasSeen = flags.includes('\\Seen')
      if (shouldUnread === !hasSeen) continue
      const next = shouldUnread
        ? flags.filter((flag) => flag !== '\\Seen')
        : normalizeFlags([...flags, '\\Seen'])
      update.run(
        JSON.stringify(next),
        shouldUnread ? 1 : 0,
        now,
        input.accountId,
        input.folder,
        uid,
      )
      changed += 1
    }
  })
  return changed
}

function removeMessages(input: {
  refs: MailRef[]
  mode: 'soft' | 'expunge'
}): null {
  const conn = database()
  transaction(() => {
    const folders = new Set<string>()
    for (const ref of input.refs) {
      if (input.mode === 'soft') {
        conn
          .prepare(
            `UPDATE messages SET deleted_at = ?, updated_at = ?
             WHERE account_id = ? AND folder = ? AND uid = ?
               AND deleted_at IS NULL`,
          )
          .run(Date.now(), Date.now(), ref.accountId, ref.folder, ref.uid)
      } else {
        conn
          .prepare(
            `DELETE FROM messages_fts WHERE rowid IN (
               SELECT rowid FROM messages
               WHERE account_id = ? AND folder = ? AND uid = ?
             )`,
          )
          .run(ref.accountId, ref.folder, ref.uid)
        conn
          .prepare(
            `DELETE FROM messages WHERE account_id = ? AND folder = ? AND uid = ?`,
          )
          .run(ref.accountId, ref.folder, ref.uid)
      }
      folders.add(`${ref.accountId}\u0000${ref.folder}`)
    }
    for (const key of folders) {
      const [accountId, folder] = key.split('\u0000') as [string, string]
      updateFolderCounts(conn, accountId, folder)
    }
  })
  return null
}

function resetFolder(input: {
  accountId: string
  folder: string
  uidValidity: number
}): null {
  const conn = database()
  transaction(() => {
    conn
      .prepare(
        `DELETE FROM messages_fts WHERE rowid IN (
           SELECT rowid FROM messages WHERE account_id = ? AND folder = ?
         )`,
      )
      .run(input.accountId, input.folder)
    conn
      .prepare(`DELETE FROM messages WHERE account_id = ? AND folder = ?`)
      .run(input.accountId, input.folder)
    conn
      .prepare(
        `
        INSERT INTO folders (
          account_id, name, delimiter, uid_validity, uid_next, highest_modseq,
          last_sync_at, total_count, unread_count
        ) VALUES (?, ?, NULL, ?, 0, NULL, 0, 0, 0)
        ON CONFLICT(account_id, name) DO UPDATE SET
          uid_validity = excluded.uid_validity,
          uid_next = 0,
          highest_modseq = NULL,
          last_sync_at = 0,
          total_count = 0,
          unread_count = 0
      `,
      )
      .run(input.accountId, input.folder, input.uidValidity)
  })
  return null
}

function removeAccount(input: { accountId: string }): null {
  const conn = database()
  transaction(() => {
    // FK 级联不会清 FTS，必须在删 accounts 之前按 rowid 清掉。
    conn
      .prepare(
        `DELETE FROM messages_fts WHERE rowid IN (
           SELECT rowid FROM messages WHERE account_id = ?
         )`,
      )
      .run(input.accountId)
    // contacts/drafts 没有 FK，需要显式删除。
    conn.prepare(`DELETE FROM contacts WHERE account_id = ?`).run(input.accountId)
    conn.prepare(`DELETE FROM drafts WHERE account_id = ?`).run(input.accountId)
    conn.prepare(`DELETE FROM accounts WHERE id = ?`).run(input.accountId)
  })
  return null
}

function setBodyCache(input: {
  ref: MailRef
  cached: boolean
  bytes: number
}): null {
  database()
    .prepare(
      `UPDATE messages SET body_cached = ?, body_bytes = ?
       WHERE account_id = ? AND folder = ? AND uid = ?`,
    )
    .run(
      input.cached ? 1 : 0,
      input.cached ? Math.max(0, Math.trunc(input.bytes)) : 0,
      input.ref.accountId,
      input.ref.folder,
      input.ref.uid,
    )
  return null
}

/** 标记为已缓存的全部有效行；用于与磁盘上的缓存文件核对。 */
function listBodyCachedRefs(input: {
  accountId?: string
  folder?: string
}): MailRef[] {
  const conditions = ['body_cached = 1', 'deleted_at IS NULL']
  const params: string[] = []
  if (input.accountId) {
    conditions.push('account_id = ?')
    params.push(input.accountId)
  }
  if (input.folder) {
    conditions.push('folder = ?')
    params.push(input.folder)
  }
  const rows = database()
    .prepare(
      `SELECT account_id, folder, uid FROM messages
       WHERE ${conditions.join(' AND ')}`,
    )
    .all(...params) as Record<string, unknown>[]
  return rows
    .map((row) => ({
      accountId: String(row['account_id']),
      folder: String(row['folder']),
      uid: optionalNum(row['uid']) ?? 0,
    }))
    .filter((ref) => ref.uid > 0)
}

/** 批量把指定邮件重置为未缓存；按文件夹分批，避免 IN 参数过多。 */
function resetBodyCacheFlagsFor(input: { refs: MailRef[] }): number {
  const byFolder = new Map<
    string,
    { accountId: string; folder: string; uids: number[] }
  >()
  for (const ref of input.refs) {
    const key = `${ref.accountId}\u0000${ref.folder}`
    const group = byFolder.get(key)
    if (group) group.uids.push(ref.uid)
    else {
      byFolder.set(key, {
        accountId: ref.accountId,
        folder: ref.folder,
        uids: [ref.uid],
      })
    }
  }
  const conn = database()
  let changed = 0
  const now = Date.now()
  transaction(() => {
    for (const group of byFolder.values()) {
      for (let i = 0; i < group.uids.length; i += 500) {
        const batch = group.uids.slice(i, i + 500)
        const placeholders = batch.map(() => '?').join(',')
        const result = conn
          .prepare(
            `UPDATE messages SET body_cached = 0, body_bytes = 0
             WHERE body_cached = 1 AND account_id = ? AND folder = ?
               AND uid IN (${placeholders})`,
          )
          .run(group.accountId, group.folder, ...batch)
        changed += Number(result.changes)
        conn
          .prepare(
            `UPDATE message_resources
                SET cache_path = NULL, cache_state = 'none',
                    uid_validity = NULL, fetched_at = NULL,
                    last_error = NULL, updated_at = ?
              WHERE account_id = ? AND folder = ? AND kind IN ('inline', 'remote')
                AND uid IN (${placeholders})`,
          )
          .run(now, group.accountId, group.folder, ...batch)
      }
    }
  })
  return changed
}

/** 正文缓存清理后重置标记；不传 accountId 时覆盖全部账号。 */
function resetBodyCacheFlags(input: { accountId?: string }): number {
  const conn = database()
  const now = Date.now()
  let changed = 0
  transaction(() => {
    const result = input.accountId
      ? conn
          .prepare(
            `UPDATE messages SET body_cached = 0, body_bytes = 0
             WHERE body_cached = 1 AND account_id = ?`,
          )
          .run(input.accountId)
      : conn
          .prepare(
            `UPDATE messages SET body_cached = 0, body_bytes = 0
             WHERE body_cached = 1`,
          )
          .run()
    changed = Number(result.changes)
    if (input.accountId) {
      conn
        .prepare(
          `UPDATE message_resources
              SET cache_path = NULL, cache_state = 'none',
                  uid_validity = NULL, fetched_at = NULL,
                  last_error = NULL, updated_at = ?
            WHERE account_id = ? AND kind IN ('inline', 'remote')`,
        )
        .run(now, input.accountId)
    } else {
      conn
        .prepare(
          `UPDATE message_resources
              SET cache_path = NULL, cache_state = 'none',
                  uid_validity = NULL, fetched_at = NULL,
                  last_error = NULL, updated_at = ?
            WHERE kind IN ('inline', 'remote')`,
        )
        .run(now)
    }
  })
  return changed
}

function setBodyText(input: { ref: MailRef; text: string }): null {
  const conn = database()
  transaction(() => {
    const written = conn
      .prepare(
        `UPDATE messages SET body_text = ?, snippet = ?, updated_at = ?
         WHERE account_id = ? AND folder = ? AND uid = ?
         RETURNING rowid, subject, body_text, from_text,
                   account_id, folder, uid`,
      )
      .get(
        truncateBytes(input.text, MAX_BODY_TEXT_BYTES),
        snippetOf(input.text),
        Date.now(),
        input.ref.accountId,
        input.ref.folder,
        input.ref.uid,
      ) as Record<string, unknown> | undefined
    // 行不存在时不建索引，避免给不存在的 ref 插入幽灵行。
    if (written) reindexMessageRow(conn, written)
  })
  return null
}

// ─── 附件元数据 ────────────────────────────────────────────────────

function upsertAttachments(input: {
  ref: MailRef
  items: AttachmentRow[]
}): null {
  const conn = database()
  transaction(() => {
    replaceAttachmentResources(conn, input.ref, input.items, {
      preserveCache: true,
    })
    // 附件文件名参与 FTS，文件名变化后必须重建该邮件的索引。
    const written = conn
      .prepare(
        `SELECT rowid, subject, body_text, from_text,
                account_id, folder, uid
           FROM messages
          WHERE account_id = ? AND folder = ? AND uid = ?`,
      )
      .get(
        input.ref.accountId,
        input.ref.folder,
        input.ref.uid,
      ) as Record<string, unknown> | undefined
    if (written) reindexMessageRow(conn, written)
  })
  return null
}

function listAttachments(ref: MailRef): AttachmentRow[] {
  return database()
    .prepare(
      `SELECT * FROM message_resources
       WHERE account_id = ? AND folder = ? AND uid = ?
         AND kind IN ('attachment', 'inline')
       ORDER BY part ASC, resource_key ASC`,
    )
    .all(ref.accountId, ref.folder, ref.uid)
    .map(attachmentRowOf)
}

function setAttachmentSaved(input: {
  ref: MailRef
  part: string
  savedPath: string
  contentSha256?: string
}): null {
  const now = Date.now()
  database()
    .prepare(
      `UPDATE message_resources
          SET saved_path = ?, saved_at = ?,
              content_sha256 = COALESCE(?, content_sha256),
              updated_at = ?
        WHERE account_id = ? AND folder = ? AND uid = ?
          AND kind IN ('attachment', 'inline')
          AND part = ?`,
    )
    .run(
      input.savedPath,
      now,
      input.contentSha256 ?? null,
      now,
      input.ref.accountId,
      input.ref.folder,
      input.ref.uid,
      input.part,
    )
  return null
}

function largeAttachmentSaveRowOf(
  row: Record<string, unknown>,
): LargeAttachmentSaveRow {
  return {
    accountId: str(row['account_id']),
    folder: str(row['folder']),
    uid: num(row['uid']),
    itemId: str(row['item_id']),
    filename: optionalStr(row['filename']) ?? '',
    size: optionalNum(row['size']) ?? 0,
    savedPath: str(row['saved_path']),
    savedAt: num(row['saved_at']),
  }
}

function listLargeAttachmentSaves(ref: MailRef): LargeAttachmentSaveRow[] {
  return database()
    .prepare(
      `SELECT * FROM message_resources
       WHERE account_id = ? AND folder = ? AND uid = ?
         AND kind = 'large'
         AND item_id IS NOT NULL AND item_id <> ''
         AND saved_path IS NOT NULL AND saved_path <> ''
       ORDER BY item_id ASC`,
    )
    .all(ref.accountId, ref.folder, ref.uid)
    .map(largeAttachmentSaveRowOf)
}

function setLargeAttachmentSaved(input: {
  ref: MailRef
  itemId: string
  filename: string
  size: number
  savedPath: string
  contentSha256?: string
}): null {
  const conn = database()
  upsertResourceRow(conn, input.ref, {
    resourceKey: `large:${input.itemId}`,
    kind: 'large',
    itemId: input.itemId,
    filename: input.filename || null,
    size: input.size,
    savedPath: input.savedPath,
    savedAt: Date.now(),
    ...(input.contentSha256 ? { contentSha256: input.contentSha256 } : {}),
  })
  return null
}

// ─── 统计 ──────────────────────────────────────────────────────────

function stats(): StoreStats {
  const conn = database()
  const count = (sql: string): number =>
    num(conn.prepare(sql).get()?.['n'])
  const pageCount = num(conn.prepare('PRAGMA page_count').get()?.['page_count'])
  const pageSize = num(conn.prepare('PRAGMA page_size').get()?.['page_size'])
  return {
    accounts: count('SELECT COUNT(*) AS n FROM accounts'),
    folders: count('SELECT COUNT(*) AS n FROM folders'),
    messages: count(
      'SELECT COUNT(*) AS n FROM messages WHERE deleted_at IS NULL',
    ),
    unread: count(
      'SELECT COUNT(*) AS n FROM messages WHERE unread = 1 AND deleted_at IS NULL',
    ),
    attachments: count(
      `SELECT COUNT(*) AS n FROM message_resources
        WHERE kind IN ('attachment', 'inline')`,
    ),
    bodyBytes: count(
      'SELECT COALESCE(SUM(body_bytes), 0) AS n FROM messages WHERE deleted_at IS NULL',
    ),
    databaseBytes: pageCount * pageSize,
    bodyCacheBytes: 0,
  }
}

// ─── 联系人 ────────────────────────────────────────────────────────

function contactsList(input: { accountId: string | null }): ContactRow[] {
  return database()
    .prepare(
      `SELECT * FROM contacts
       WHERE (? IS NULL OR account_id IS NULL OR account_id = ?)
       ORDER BY COALESCE(last_used_at, 0) DESC, use_count DESC, updated_at DESC`,
    )
    .all(input.accountId, input.accountId)
    .map(contactOfRow)
}

function contactsSearch(input: {
  accountId: string | null
  text: string
  limit?: number
}): ContactRow[] {
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 20), 1), 100)
  const pattern = likePattern(input.text)
  return database()
    .prepare(
      `SELECT * FROM contacts
       WHERE (? IS NULL OR account_id IS NULL OR account_id = ?)
         AND (name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')
       ORDER BY COALESCE(last_used_at, 0) DESC, use_count DESC, updated_at DESC
       LIMIT ?`,
    )
    .all(input.accountId, input.accountId, pattern, pattern, limit)
    .map(contactOfRow)
}

function contactsSave(input: ContactInput): ContactRow {
  const conn = database()
  const now = Date.now()
  const id = input.id?.trim() || randomUUID()
  transaction(() => {
    const existing = conn
      .prepare(`SELECT id FROM contacts WHERE id = ?`)
      .get(id)
    if (existing) {
      conn
        .prepare(
          `UPDATE contacts SET account_id = ?, name = ?, email = ?, org = ?,
             note = ?, updated_at = ?, last_used_at = COALESCE(last_used_at, ?)
           WHERE id = ?`,
        )
        .run(
          input.accountId ?? null,
          input.name ?? null,
          input.email,
          input.org ?? null,
          input.note ?? null,
          now,
          now,
          id,
        )
    } else {
      conn
        .prepare(
          `INSERT INTO contacts (
            id, account_id, name, email, org, note, last_used_at,
            use_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`,
        )
        .run(
          id,
          input.accountId ?? null,
          input.name ?? null,
          input.email,
          input.org ?? null,
          input.note ?? null,
          now,
          now,
        )
    }
  })
  const row = conn.prepare(`SELECT * FROM contacts WHERE id = ?`).get(id)
  if (!row) throw new Error('联系人保存失败')
  return contactOfRow(row)
}

function contactsDelete(input: { id: string }): null {
  database().prepare(`DELETE FROM contacts WHERE id = ?`).run(input.id)
  return null
}

function contactsTouch(input: { id: string }): null {
  database()
    .prepare(
      `UPDATE contacts SET use_count = use_count + 1, last_used_at = ?
       WHERE id = ?`,
    )
    .run(Date.now(), input.id)
  return null
}

function contactOfRow(row: Record<string, unknown>): ContactRow {
  const accountId = optionalStr(row['account_id'])
  const name = optionalStr(row['name'])
  const org = optionalStr(row['org'])
  const note = optionalStr(row['note'])
  const lastUsedAt = optionalNum(row['last_used_at'])
  return {
    id: str(row['id']),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(name !== undefined ? { name } : {}),
    email: str(row['email']),
    ...(org !== undefined ? { org } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
    useCount: num(row['use_count']),
    createdAt: num(row['created_at']),
    updatedAt: num(row['updated_at']),
  }
}

// ─── 草稿 ──────────────────────────────────────────────────────────

function draftsSave(input: DraftInput): DraftRow {
  const conn = database()
  const now = Date.now()
  const id = input.id?.trim() || randomUUID()
  transaction(() => {
    conn
      .prepare(
        `
        INSERT INTO drafts (
          id, account_id, in_reply_to, references_json, to_json, cc_json,
          bcc_json, subject, body_text, body_html, attachments_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          account_id = excluded.account_id,
          in_reply_to = excluded.in_reply_to,
          references_json = excluded.references_json,
          to_json = excluded.to_json,
          cc_json = excluded.cc_json,
          bcc_json = excluded.bcc_json,
          subject = excluded.subject,
          body_text = excluded.body_text,
          body_html = excluded.body_html,
          attachments_json = excluded.attachments_json,
          updated_at = excluded.updated_at
      `,
      )
      .run(
        id,
        input.accountId,
        input.inReplyTo ?? null,
        JSON.stringify(input.references ?? []),
        JSON.stringify(input.to ?? []),
        JSON.stringify(input.cc ?? []),
        JSON.stringify(input.bcc ?? []),
        input.subject ?? '',
        input.bodyText ?? null,
        input.bodyHtml ?? null,
        JSON.stringify(input.attachments ?? []),
        now,
      )
  })
  const row = conn.prepare(`SELECT * FROM drafts WHERE id = ?`).get(id)
  if (!row) throw new Error('草稿保存失败')
  return draftOfRow(row)
}

function draftsList(input: { accountId: string | null }): DraftRow[] {
  return database()
    .prepare(
      `SELECT * FROM drafts
       WHERE (? IS NULL OR account_id = ?)
       ORDER BY updated_at DESC`,
    )
    .all(input.accountId, input.accountId)
    .map(draftOfRow)
}

function draftsGet(input: { id: string }): DraftRow | null {
  const row = database()
    .prepare(`SELECT * FROM drafts WHERE id = ?`)
    .get(input.id)
  return row ? draftOfRow(row) : null
}

function draftsDelete(input: { id: string }): null {
  database().prepare(`DELETE FROM drafts WHERE id = ?`).run(input.id)
  return null
}

function draftOfRow(row: Record<string, unknown>): DraftRow {
  const inReplyTo = optionalStr(row['in_reply_to'])
  const bodyText = optionalStr(row['body_text'])
  const bodyHtml = optionalStr(row['body_html'])
  return {
    id: str(row['id']),
    accountId: str(row['account_id']),
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    references: stringArray(row['references_json']),
    to: addressesOf(row['to_json']),
    cc: addressesOf(row['cc_json']),
    bcc: addressesOf(row['bcc_json']),
    subject: str(row['subject']),
    ...(bodyText !== undefined ? { bodyText } : {}),
    ...(bodyHtml !== undefined ? { bodyHtml } : {}),
    attachments: draftAttachmentsOf(row['attachments_json']),
    updatedAt: num(row['updated_at']),
  }
}

function draftAttachmentsOf(value: unknown): DraftAttachment[] {
  const result: DraftAttachment[] = []
  for (const item of unknownArray(value)) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    if (typeof entry['path'] !== 'string' || !entry['path']) continue
    result.push({
      path: entry['path'],
      ...(typeof entry['name'] === 'string' ? { name: entry['name'] } : {}),
      ...(typeof entry['size'] === 'number' ? { size: entry['size'] } : {}),
    })
  }
  return result
}

// ─── 工具 ──────────────────────────────────────────────────────────

function transaction<T>(run: () => T): T {
  const conn = database()
  conn.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    conn.exec('COMMIT')
    return result
  } catch (error) {
    try {
      conn.exec('ROLLBACK')
    } catch {
      // 回滚失败不掩盖原始错误。
    }
    throw error
  }
}

function messageRef(accountId: string, folder: string, uid: number): string {
  // 与 logic/ref.ts 的 messageRef 保持一致；worker 保持自包含不引用它。
  return `email://${accountId}/${encodeURIComponent(folder)}/${uid}`
}

function fromOf(row: Record<string, unknown>): EmailAddress[] {
  const addr = optionalStr(row['from_addr'])
  if (!addr) return []
  const name = optionalStr(row['from_name'])
  return [{ ...(name !== undefined ? { name } : {}), addr }]
}

function addressesOf(value: unknown): EmailAddress[] {
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    if (!Array.isArray(parsed)) return []
    const result: EmailAddress[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const raw = item as { name?: unknown; addr?: unknown }
      if (typeof raw.addr !== 'string' || !raw.addr) continue
      result.push({
        ...(typeof raw.name === 'string' && raw.name
          ? { name: raw.name }
          : {}),
        addr: raw.addr,
      })
    }
    return result
  } catch {
    return []
  }
}

function bodyPartsOf(value: unknown): BodyPartRef[] {
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    if (!Array.isArray(parsed)) return []
    const result: BodyPartRef[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const raw = item as Record<string, unknown>
      if (
        typeof raw['part'] !== 'string' ||
        (raw['type'] !== 'text/plain' && raw['type'] !== 'text/html')
      ) {
        continue
      }
      result.push({
        part: raw['part'],
        type: raw['type'],
        charset: str(raw['charset']),
        encoding: str(raw['encoding']),
        size: num(raw['size']),
      })
    }
    return result
  } catch {
    return []
  }
}

function addressesText(addresses: EmailAddress[]): string {
  return addresses
    .map((item) =>
      item.name ? `${item.name} <${item.addr}>` : item.addr,
    )
    .join(', ')
}

function likePattern(value: string): string {
  const escaped = value.replace(/[\\%_]/g, '\\$&')
  return `%${escaped}%`
}

// ─── 全文检索分词 ───────────────────────────────────────────────────

const HAN_SEGMENT = /^\p{Script=Han}+$/u
const HAN_SPLIT = /(\p{Script=Han}+)/u
const WORD = /[\p{L}\p{N}]+/gu

/**
 * 索引与查询共用的切分：先按汉字 / 非汉字切段，再分别生成 token。
 * - 连续汉字按 code point 生成相邻 2-gram（“季度报告”→ 季度 度报 报告）；
 * - 非汉字段按字母 / 数字整词切分并转小写，标点只作分隔符。
 */
interface TextSegment {
  kind: 'han' | 'word' | 'symbol'
  /** 段的原始文本，单字汉字 / 纯符号做 LIKE 时使用。 */
  text: string
  /** 写入索引、或用于构造 phrase 的 token。 */
  tokens: string[]
}

function textSegmentsOf(text: string): TextSegment[] {
  const segments: TextSegment[] = []
  for (const part of text.split(HAN_SPLIT)) {
    if (!part) continue
    if (HAN_SEGMENT.test(part)) {
      const chars = Array.from(part)
      const tokens: string[] = []
      if (chars.length === 1) {
        tokens.push(chars[0]!)
      } else {
        for (let index = 0; index + 1 < chars.length; index += 1) {
          tokens.push(chars[index]! + chars[index + 1]!)
        }
      }
      segments.push({ kind: 'han', text: part, tokens })
      continue
    }
    const tokens: string[] = []
    for (const match of part.matchAll(WORD)) {
      tokens.push(match[0].toLowerCase())
    }
    segments.push({
      kind: tokens.length > 0 ? 'word' : 'symbol',
      text: part,
      tokens,
    })
  }
  return segments
}

function searchTokensOf(text: string): string[] {
  if (!text) return []
  const tokens: string[] = []
  for (const segment of textSegmentsOf(text)) {
    tokens.push(...segment.tokens)
  }
  return tokens
}

function indexTextOf(text: string): string {
  return searchTokensOf(text).join(' ')
}

interface TextMatch {
  /** 可交给 FTS5 的 phrase，彼此用 AND 连接。 */
  ftsExpressions: string[]
  /** FTS 覆盖不到的片段，按字面包含匹配。 */
  likePatterns: string[]
}

/** 固定列名，不接受用户输入拼进 MATCH。 */
type FtsColumns =
  | 'subject'
  | 'from_text'
  | 'subject body_text attachment_text'

/**
 * 用户输入 → 查询约束：
 * - 按空白拆词项，词项之间 AND；
 * - 词项内部按汉字 / 字母数字切段：段内用 phrase 保证相邻，段之间 AND；
 *   因此“国内v4.26.7”要求“国内”和“v4 26 7”分别出现，不会因为原文
 *   写成“国内运营V4.26.7”而失配；
 * - 单字汉字无法被 bigram 覆盖，只对该段走 LIKE；单字母 / 数字仍是
 *   独立 token，可以正常走 FTS；
 * - 纯符号段保留字面包含语义。
 * 原始输入永远不直接拼进 MATCH。
 */
function buildTextMatch(text: string, columns?: FtsColumns): TextMatch {
  const terms = text.trim().split(/\s+/u).filter(Boolean)
  const ftsExpressions: string[] = []
  const likePatterns: string[] = []
  if (terms.length === 0) {
    likePatterns.push(likePattern(text))
    return { ftsExpressions, likePatterns }
  }
  for (const term of terms) {
    const segments = textSegmentsOf(term)
    if (segments.length === 0) {
      likePatterns.push(likePattern(term))
      continue
    }
    for (const segment of segments) {
      if (segment.kind === 'han' && Array.from(segment.text).length === 1) {
        // 单字汉字在 bigram 索引里不可见，只对这个片段做字面包含。
        likePatterns.push(likePattern(segment.text))
        continue
      }
      if (segment.tokens.length === 0) {
        likePatterns.push(likePattern(segment.text))
        continue
      }
      const phrase = `"${segment.tokens.join(' ')}"`
      ftsExpressions.push(columns ? `{${columns}} : ${phrase}` : phrase)
    }
  }
  return { ftsExpressions, likePatterns }
}

function normalizeFlags(flags: unknown): string[] {
  if (!Array.isArray(flags)) return []
  return [...new Set(flags.filter((item): item is string => typeof item === 'string'))].sort()
}

function flagsOf(value: unknown): string[] {
  if (typeof value !== 'string') return []
  try {
    const parsed = JSON.parse(value) as unknown
    return normalizeFlags(parsed)
  } catch {
    return []
  }
}

function stringArray(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

function unknownArray(value: unknown): unknown[] {
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function truncateBytes(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, 'utf8')
  if (buffer.byteLength <= maxBytes) return value
  return buffer
    .subarray(0, maxBytes)
    .toString('utf8')
    .replace(/�+$/u, '')
}

function num(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return fallback
}

function optionalNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return undefined
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function optionalStr(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}
