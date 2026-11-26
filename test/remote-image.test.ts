import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  loadRemoteImage,
  MAX_REMOTE_URL_LENGTH,
} from '../src/logic/remote-image'

// 这些地址都在建立连接前被拒绝，不会产生网络请求。

test('远程图片只接受 http/https', async () => {
  await assert.rejects(
    () => loadRemoteImage('file:///etc/passwd'),
    /只允许 http\/https/,
  )
  await assert.rejects(
    () => loadRemoteImage('ftp://example.com/a.png'),
    /只允许 http\/https/,
  )
  await assert.rejects(() => loadRemoteImage('not a url'), /格式不正确/)
})

test('远程图片拒绝 URL 中的凭证与非常规端口', async () => {
  await assert.rejects(
    () => loadRemoteImage('http://user:pass@example.com/a.png'),
    /不能包含凭证/,
  )
  await assert.rejects(
    () => loadRemoteImage('http://example.com:8080/a.png'),
    /端口不受支持/,
  )
})

test('远程图片拒绝环回、私网、链路本地与 IPv6 本地地址', async () => {
  for (const url of [
    'http://127.0.0.1/a.png',
    'http://10.0.0.1/a.png',
    'http://172.16.0.1/a.png',
    'http://192.168.1.1/a.png',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/a.png',
    'http://[fc00::1]/a.png',
    'http://[fe80::1]/a.png',
  ]) {
    await assert.rejects(
      () => loadRemoteImage(url),
      /不可访问/,
      url,
    )
  }
})

test('远程图片拒绝过长地址', async () => {
  const url = `https://example.com/${'a'.repeat(MAX_REMOTE_URL_LENGTH)}`
  await assert.rejects(() => loadRemoteImage(url), /地址过长/)
})
