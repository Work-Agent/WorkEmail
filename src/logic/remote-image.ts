// ─── 远程图片安全代理（P1） ─────────────────────────────────────────
//
// 页面传来的 URL 只是“想加载哪些图”，真正的 allowlist 由正文清洗结果
// 决定。下载只允许 http/https 的 80/443，解析后固定 IP 连接以阻断 DNS
// rebinding，逐跳校验重定向，拒绝内网/环回/链路本地地址；响应必须是
// 允许的位图类型且真实字节与声明一致。下载器本身不落盘，只把 data URL
// 返回给调用方，由页面/传输层按缓存策略写入本地缓存。

import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { checkImage } from './mime/image-check'
import {
  INLINE_IMAGE_TYPES,
  isUnknownImageType,
  normalizeImageType,
} from './mime/inline-image'

export const MAX_REMOTE_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_REMOTE_URL_LENGTH = 2048
const MAX_REDIRECTS = 3
const REQUEST_TIMEOUT_MS = 10_000

export interface RemoteImageLoaded {
  url: string
  dataUrl: string
  contentType: string
  size: number
}

const BLOCKED = new BlockList()
// IPv4：未指定、环回、私有、链路本地、CGNAT、文档/基准/保留与组播段。
BLOCKED.addSubnet('0.0.0.0', 8, 'ipv4')
BLOCKED.addSubnet('10.0.0.0', 8, 'ipv4')
BLOCKED.addSubnet('100.64.0.0', 10, 'ipv4')
BLOCKED.addSubnet('127.0.0.0', 8, 'ipv4')
BLOCKED.addSubnet('169.254.0.0', 16, 'ipv4')
BLOCKED.addSubnet('172.16.0.0', 12, 'ipv4')
BLOCKED.addSubnet('192.0.0.0', 24, 'ipv4')
BLOCKED.addSubnet('192.0.2.0', 24, 'ipv4')
BLOCKED.addSubnet('192.168.0.0', 16, 'ipv4')
BLOCKED.addSubnet('198.18.0.0', 15, 'ipv4')
BLOCKED.addSubnet('198.51.100.0', 24, 'ipv4')
BLOCKED.addSubnet('203.0.113.0', 24, 'ipv4')
BLOCKED.addSubnet('224.0.0.0', 4, 'ipv4')
BLOCKED.addSubnet('240.0.0.0', 4, 'ipv4')
// IPv6：未指定、环回、ULA、链路本地、组播、文档段。
BLOCKED.addSubnet('::', 128, 'ipv6')
BLOCKED.addSubnet('::1', 128, 'ipv6')
BLOCKED.addSubnet('fc00::', 7, 'ipv6')
BLOCKED.addSubnet('fe80::', 10, 'ipv6')
BLOCKED.addSubnet('ff00::', 8, 'ipv6')
BLOCKED.addSubnet('2001:db8::', 32, 'ipv6')

/** 下载单张远程图片；失败抛出可展示的脱敏错误。 */
export async function loadRemoteImage(
  rawUrl: string,
): Promise<RemoteImageLoaded> {
  const result = await fetchImage(
    await parseTarget(rawUrl),
    MAX_REDIRECTS,
  )
  return {
    url: rawUrl,
    contentType: result.contentType,
    size: result.bytes.length,
    dataUrl: `data:${result.contentType};base64,${result.bytes.toString('base64')}`,
  }
}

interface Target {
  url: URL
  address: string
  family: 4 | 6
}

interface FetchedImage {
  contentType: string
  bytes: Buffer
}

async function fetchImage(target: Target, redirectsLeft: number): Promise<FetchedImage> {
  const response = await requestOnce(target)
  const status = response.statusCode ?? 0

  if (status >= 300 && status < 400) {
    const location = response.headers.location
    response.resume()
    if (!location) throw new Error('图片重定向缺少目标地址')
    if (redirectsLeft <= 0) throw new Error('图片重定向次数过多')
    const nextUrl = new URL(location, target.url)
    // 禁止 https 降级到 http；协议与端口在 parseTarget 内再次校验。
    if (target.url.protocol === 'https:' && nextUrl.protocol !== 'https:') {
      throw new Error('不允许降级到不安全的图片地址')
    }
    return fetchImage(await parseTarget(nextUrl), redirectsLeft - 1)
  }

  if (status !== 200) {
    response.resume()
    throw new Error(`图片服务器返回 ${status}`)
  }

  const declared = mediaTypeOf(response.headers['content-type']) ?? ''
  if (!isAllowedRemoteImageType(declared)) {
    response.resume()
    throw new Error('图片类型不受支持')
  }
  const length = Number(response.headers['content-length'])
  if (Number.isFinite(length) && length > MAX_REMOTE_IMAGE_BYTES) {
    response.resume()
    throw new Error('图片超过大小上限')
  }

  const bytes = await collect(response)
  const checked = checkImage(bytes, declared)
  if (checked.type === 'unsafe') throw new Error('图片内容与声明类型不符')
  if (checked.type === 'bomb') throw new Error('图片尺寸异常')
  return { contentType: checked.contentType, bytes }
}

/** 解析并校验 URL + DNS；返回固定 IP，供连接阶段直接使用。 */
async function parseTarget(value: string | URL): Promise<Target> {
  const url = value instanceof URL ? value : safeUrl(value)
  if (url.username || url.password) throw new Error('图片地址不能包含凭证')
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('只允许 http/https 图片地址')
  }
  const port = url.port
    ? Number(url.port)
    : url.protocol === 'https:'
      ? 443
      : 80
  if (port !== 80 && port !== 443) {
    throw new Error('图片地址端口不受支持')
  }
  if (!url.hostname || url.hostname.length > 253) {
    throw new Error('图片地址无效')
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const literal = isIP(hostname)
  if (literal) {
    if (isBlocked(hostname)) throw new Error('图片地址不可访问')
    return { url, address: hostname, family: literal as 4 | 6 }
  }

  let results: Array<{ address: string; family: number }>
  try {
    results = await lookup(hostname, { all: true, verbatim: true })
  } catch {
    throw new Error('无法解析图片地址')
  }
  if (results.length === 0) throw new Error('无法解析图片地址')
  for (const item of results) {
    if (isBlocked(item.address)) throw new Error('图片地址不可访问')
  }
  const first = results[0]!
  return {
    url,
    address: first.address,
    family: first.family === 6 ? 6 : 4,
  }
}

function safeUrl(value: string): URL {
  if (value.length > MAX_REMOTE_URL_LENGTH) throw new Error('图片地址过长')
  try {
    return new URL(value)
  } catch {
    throw new Error('图片地址格式不正确')
  }
}

function requestOnce(target: Target): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolve, reject) => {
    let settled = false
    const settle = (error: Error | null, response?: IncomingMessage): void => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(response!)
    }

    const secure = target.url.protocol === 'https:'
    const options = {
      hostname: target.address,
      port: secure ? 443 : 80,
      path: `${target.url.pathname}${target.url.search}`,
      method: 'GET',
      headers: {
        Host: target.url.host,
        'User-Agent': 'WorkStudio-Email/1.0',
        Accept: 'image/png,image/jpeg,image/gif,image/webp,image/bmp;q=0.9',
        'Accept-Encoding': 'identity',
      },
      // 证书仍按原始域名校验；连接落到上面固定并校验过的 IP。
      ...(secure ? { servername: target.url.hostname } : {}),
      lookup: (
        _hostname: string,
        _options: unknown,
        callback: (
          error: NodeJS.ErrnoException | null,
          address: string,
          family: number,
        ) => void,
      ) => callback(null, target.address, target.family),
      agent: false,
      timeout: REQUEST_TIMEOUT_MS,
      maxHeaderSize: 32 * 1024,
    } as const

    const request = secure
      ? httpsRequest(options, (response) => settle(null, response))
      : httpRequest(options, (response) => settle(null, response))
    request.on('error', (error) => {
      settle(new Error(`图片下载失败：${describeError(error)}`))
    })
    request.on('timeout', () => {
      request.destroy(new Error('图片下载超时'))
    })
    request.end()
  })
}

function collect(response: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      reject(error)
    }
    response.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_REMOTE_IMAGE_BYTES) {
        fail(new Error('图片超过大小上限'))
        response.destroy()
        return
      }
      chunks.push(chunk)
    })
    response.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    response.on('error', (error) => {
      fail(new Error(`图片下载失败：${describeError(error)}`))
    })
    response.on('aborted', () => fail(new Error('图片下载中断')))
  })
}

/**
 * 允许的响应声明类型。
 *
 * 很多 CDN 把图片标成 application/octet-stream（甚至不返回 Content-Type），
 * 这类未知二进制交给 checkImage 按 magic bytes 校验；其余声明仍必须是
 * 位图白名单，避免把明显不是图片的响应当成图片读取。
 */
export function isAllowedRemoteImageType(value: string): boolean {
  if (isUnknownImageType(value)) return true
  return INLINE_IMAGE_TYPES.has(normalizeImageType(value))
}

function mediaTypeOf(value: string | string[] | undefined): string | null {
  if (typeof value !== 'string') return null
  const type = value.split(';')[0]?.trim().toLowerCase() ?? ''
  return type || null
}

function isBlocked(address: string): boolean {
  if (isIP(address) === 4) return BLOCKED.check(address, 'ipv4')
  if (isIP(address) === 6) {
    if (BLOCKED.check(address, 'ipv6')) return true
    // getaddrinfo 可能返回 IPv4 映射地址（::ffff:127.0.0.1）。
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
    return mapped ? BLOCKED.check(mapped[1]!, 'ipv4') : false
  }
  return true
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误')
}
