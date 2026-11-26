// ─── BODYSTRUCTURE 归一化 ───────────────────────────────────────────
//
// 只产出元数据：正文文本叶子、普通附件、内嵌图片。同步阶段不会请求
// 任何 part 内容；正文叶子按需在 transport 里按 part id 拉取。

import type { AttachmentMeta, BodyPartRef } from '../../shared/types'

/** imapflow MessageStructureObject 的结构子集（避免依赖其运行时类型）。 */
export interface BodyNode {
  part?: string
  type: string
  parameters?: Record<string, string>
  id?: string
  encoding?: string
  size?: number
  disposition?: string
  dispositionParameters?: Record<string, string>
  childNodes?: BodyNode[]
  envelope?: unknown
}

export interface NormalizedBody {
  bodyParts: BodyPartRef[]
  attachments: AttachmentMeta[]
  hasAttachment: boolean
  /**
   * 根节点是非 multipart 叶子。这类邮件的正文用 `BODY[TEXT]` 取，
   * 不能请求 `BODY[1]`；同步时记下，transport 据此改写 part key。
   */
  singlePart: boolean
}

export const MAX_BODY_DEPTH = 20
export const MAX_BODY_PARTS = 64

interface WalkState {
  visited: number
}

interface WalkResult {
  bodyParts: BodyPartRef[]
  attachments: AttachmentMeta[]
}

/** 根节点本身是叶子时 IMAP 不分配 part，按语义记为 "1"。 */
export function normalizeBodyStructure(root: BodyNode): NormalizedBody {
  const state: WalkState = { visited: 0 }
  const result = walk(root, [], 0, state)
  return {
    bodyParts: result.bodyParts,
    attachments: result.attachments,
    hasAttachment: result.attachments.some((item) => !item.isInline),
    singlePart: isSinglePartRoot(root),
  }
}

function isSinglePartRoot(root: BodyNode): boolean {
  const type = (root.type ?? '').toLowerCase()
  return !type.startsWith('multipart/') && !root.childNodes?.length
}

function walk(
  node: BodyNode,
  path: number[],
  depth: number,
  state: WalkState,
): WalkResult {
  if (depth > MAX_BODY_DEPTH || state.visited >= MAX_BODY_PARTS) {
    return { bodyParts: [], attachments: [] }
  }
  state.visited += 1

  const type = (node.type ?? '').toLowerCase()
  if (type.startsWith('multipart/') && node.childNodes?.length) {
    const children = node.childNodes.map((child, index) =>
      walk(child, [...path, index + 1], depth + 1, state),
    )
    const attachments = children.flatMap((child) => child.attachments)
    if (type === 'multipart/alternative') {
      // 同一 alternative 组内每种正文类型只保留第一个，避免重复正文。
      const byType = new Map<string, BodyPartRef>()
      for (const part of children.flatMap((child) => child.bodyParts)) {
        if (!byType.has(part.type)) byType.set(part.type, part)
      }
      return { bodyParts: [...byType.values()], attachments }
    }
    return {
      bodyParts: children.flatMap((child) => child.bodyParts),
      attachments,
    }
  }

  const part = partOf(node, path)
  if (type === 'message/rfc822') {
    // 嵌套邮件整体视为附件，不递归取其正文。
    return { bodyParts: [], attachments: [attachmentOf(node, part, type)] }
  }

  const filename = filenameOf(node)
  // 这里只看显式声明；未声明 disposition 的文本叶子是正文，不是附件。
  const declaredDisposition = (node.disposition ?? '').toLowerCase()
  const isText = type === 'text/plain' || type === 'text/html'

  if (isText && !filename && declaredDisposition !== 'attachment') {
    return {
      bodyParts: [
        {
          part,
          type,
          charset: node.parameters?.['charset'] ?? 'utf-8',
          encoding: node.encoding ?? '7bit',
          size: node.size ?? 0,
        },
      ],
      attachments: [],
    }
  }

  return { bodyParts: [], attachments: [attachmentOf(node, part, type)] }
}

function partOf(node: BodyNode, path: number[]): string {
  if (node.part) return node.part
  return path.length ? path.join('.') : '1'
}

function filenameOf(node: BodyNode): string {
  const dispositionName = node.dispositionParameters?.['filename']
  if (dispositionName) return dispositionName
  return node.parameters?.['name'] ?? ''
}

function dispositionOf(node: BodyNode): 'attachment' | 'inline' {
  const value = (node.disposition ?? '').toLowerCase()
  if (value === 'attachment' || value === 'inline') return value
  // 无显式 disposition：带 Content-ID 的按内嵌资源，其余按附件。
  return contentIdOf(node.id) ? 'inline' : 'attachment'
}

function contentIdOf(id?: string): string | undefined {
  const value = (id ?? '').trim().replace(/^<|>$/g, '')
  return value || undefined
}

function attachmentOf(
  node: BodyNode,
  part: string,
  type: string,
): AttachmentMeta {
  const contentId = contentIdOf(node.id)
  const disposition = dispositionOf(node)
  const isInline =
    disposition === 'inline' ||
    (contentId !== undefined && disposition !== 'attachment')
  return {
    part,
    filename: filenameOf(node),
    contentType: type || 'application/octet-stream',
    size: node.size ?? 0,
    encoding: node.encoding ?? '7bit',
    disposition,
    ...(contentId ? { contentId } : {}),
    isInline,
  }
}
