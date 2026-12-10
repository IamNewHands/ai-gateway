/**
 * url-host.test.ts — baseUrl 主机判定的唯一实现。
 *
 * 回归对象：CodeQL `js/incomplete-url-substring-sanitization`（#80/#81，以及 2026-12-10 的 #137）。
 * `baseUrl.includes('chat.deepseek.com')` 会把 `https://chat.deepseek.com.evil.com`
 * 与 `https://evil.com/?u=chat.deepseek.com` 一起放行 → provider 被路由到本模块、
 * 面板被渲染成「自家上游」。这里把「必须拒绝」和「必须接受」两侧都钉住。
 *
 * 第二组（`hostnameOf` / `urlHostIsOrSubdomain`）覆盖 #137：TRAE 导出用 domain 标签
 * 判定国内外站，原先也是子串写法。
 */

import { describe, it, expect } from 'vitest'
import { baseUrlHostIs, hostnameOf, urlHostIsOrSubdomain } from './url-host'

const HOST = 'chat.deepseek.com'

describe('baseUrlHostIs', () => {
  it('接受 hostname 精确命中的 URL（路径/端口/大小写/尾斜杠都不影响）', () => {
    for (const ok of [
      'https://chat.deepseek.com',
      'https://chat.deepseek.com/',
      'https://chat.deepseek.com/api/v0/chat/completion',
      'https://chat.deepseek.com:443',
      'http://chat.deepseek.com',
      'https://CHAT.DeepSeek.COM/v1',
    ]) {
      expect(baseUrlHostIs(ok, HOST), ok).toBe(true)
    }
  })

  it('拒绝子串/后缀伪装与任意拼接主机', () => {
    for (const evil of [
      'https://chat.deepseek.com.evil.com',
      'https://chat.deepseek.com.evil.com/v1',
      'https://evil.com/?u=chat.deepseek.com',
      'https://evil.com/chat.deepseek.com',
      'https://evil.com#chat.deepseek.com',
      'https://notchat.deepseek.com',
      'https://chat.deepseek.com.cn',
      'https://user:pass@evil.com/chat.deepseek.com',
    ]) {
      expect(baseUrlHostIs(evil, HOST), evil).toBe(false)
    }
  })

  it('非字符串 / 空串 / 不可解析的输入一律 false（不猜测）', () => {
    for (const bad of [undefined, null, '', 'chat.deepseek.com', '/v1', 'not a url', 42, {}]) {
      expect(baseUrlHostIs(bad as never, HOST), String(bad)).toBe(false)
    }
  })
})

describe('hostnameOf：域名标签或完整 URL 都能取 hostname', () => {
  it('裸域与完整 URL 等价', () => {
    expect(hostnameOf('trae.cn')).toBe('trae.cn')
    expect(hostnameOf('https://api.trae.cn')).toBe('api.trae.cn')
    expect(hostnameOf('https://api.trae.cn/some/path?x=1')).toBe('api.trae.cn')
    expect(hostnameOf('api.trae.cn:8443')).toBe('api.trae.cn')
    expect(hostnameOf('  TRAE.CN  ')).toBe('trae.cn')
    expect(hostnameOf('trae.cn.')).toBe('trae.cn')
  })

  it('取不出 hostname 的值返回空串，不回落成原文', () => {
    for (const bad of [undefined, null, '', '   ', 42, {}, []]) {
      expect(hostnameOf(bad as never), String(bad)).toBe('')
    }
  })
})

describe('urlHostIsOrSubdomain：必须按点边界匹配', () => {
  it('同域与子域命中', () => {
    expect(urlHostIsOrSubdomain('trae.cn', 'trae.cn')).toBe(true)
    expect(urlHostIsOrSubdomain('api.trae.cn', 'trae.cn')).toBe(true)
    expect(urlHostIsOrSubdomain('https://api.trae.com.cn', 'trae.com.cn')).toBe(true)
  })

  it('**后缀拼接不算命中**（子串写法会中招的那一批）', () => {
    for (const evil of [
      'trae.cn.evil.com',
      'https://trae.cn.evil.com/x',
      'xtraecn',
      'nottrae.cn',
      'trae.com.cn.evil.com',
      'evil.com/?u=trae.cn',
      'evil.com/trae.cn',
    ]) {
      expect(urlHostIsOrSubdomain(evil, 'trae.cn'), evil).toBe(false)
    }
  })

  it('空值 / 空目标一律 false', () => {
    expect(urlHostIsOrSubdomain('', 'trae.cn')).toBe(false)
    expect(urlHostIsOrSubdomain('trae.cn', '')).toBe(false)
    expect(urlHostIsOrSubdomain(undefined, 'trae.cn')).toBe(false)
  })
})
