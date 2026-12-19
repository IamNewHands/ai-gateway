import { describe, expect, it, vi, afterEach } from 'vitest'
import {
  TRAE_DEVICE_ID_MAX,
  ensureTraeDeviceIdentity,
  generateTraeDeviceKey,
  isValidTraeDeviceId,
  isValidTraeMachineId,
  normalizeTraeDeviceId,
  normalizeTraeMachineId,
  signTraeDeviceProof,
  verifyTraeDeviceProofSignature,
} from './device'
import { exchangeToken, parseAuth, serializeAccount } from './upstream'
import { TRAE_DEVICE_EXCHANGE } from './constants'
import type { TraeAccount } from './types'

const encoder = new TextEncoder()

afterEach(() => {
  vi.unstubAllGlobals()
})

function account(over: Partial<TraeAccount> = {}): TraeAccount {
  return {
    accessToken: 'tok-1',
    refreshToken: 'ref-1',
    expiresAt: 0,
    uid: 'u-1',
    apiHost: 'https://api.trae.cn',
    domain: 'trae.cn',
    deviceId: '123456789012345',
    machineId: 'a'.repeat(64),
    ...over,
  }
}

describe('Trae CN 设备号形态', () => {
  it('合法 15 位数字通过；16 位、hex、越界全部拒绝', () => {
    expect(isValidTraeDeviceId('123456789012345')).toBe(true)
    expect(isValidTraeDeviceId('999999999999999')).toBe(true)
    expect(isValidTraeDeviceId('1234567890123456')).toBe(false)
    expect(isValidTraeDeviceId('e8b8ef2b8f09a1b2c3d4e5f6a7b8c9d0')).toBe(false)
    expect(isValidTraeDeviceId('0')).toBe(false)
    expect(isValidTraeDeviceId('')).toBe(false)
    expect(TRAE_DEVICE_ID_MAX).toBe(4503599627370494n)
  })

  it('非法/缺失 device_id 确定性派生为 15 位数字且 ≤ 2^52-2', async () => {
    const a = await normalizeTraeDeviceId('123456789012345678', 'u-1')
    const b = await normalizeTraeDeviceId('123456789012345678', 'u-1')
    expect(a).toBe(b)
    expect(a).toMatch(/^[1-9]\d{14}$/)
    expect(BigInt(a) <= TRAE_DEVICE_ID_MAX).toBe(true)
    expect(await normalizeTraeDeviceId('123456789012345', 'u-1')).toBe('123456789012345')
    expect(await normalizeTraeDeviceId(undefined, 'u-2')).not.toBe(a)
  })

  it('machine_id 合法形状为 64 位 hex；非法值确定性派生', async () => {
    expect(isValidTraeMachineId('a'.repeat(64))).toBe(true)
    expect(isValidTraeMachineId('a'.repeat(32))).toBe(false)
    const m1 = await normalizeTraeMachineId('a'.repeat(32), 'u-1')
    const m2 = await normalizeTraeMachineId('a'.repeat(32), 'u-1')
    expect(m1).toBe(m2)
    expect(m1).toMatch(/^[0-9a-f]{64}$/)
    expect(await normalizeTraeMachineId('A'.repeat(64), 'u-1')).toBe('a'.repeat(64))
  })

  it('ensureTraeDeviceIdentity 同时规范两个 id', async () => {
    const id = await ensureTraeDeviceIdentity('0123', 'bad', 'u-3')
    expect(isValidTraeDeviceId(id.deviceId)).toBe(true)
    expect(isValidTraeMachineId(id.machineId)).toBe(true)
  })
})

describe('ECDSA P-256 设备密钥与 DeviceProof', () => {
  it('生成 SPKI/PKCS8 PEM 密钥对并签名；DER base64 签名可被公钥验证', async () => {
    const key = await generateTraeDeviceKey()
    expect(key.devicePublicKey).toContain('BEGIN PUBLIC KEY')
    expect(key.devicePrivateKey).toContain('BEGIN PRIVATE KEY')
    const path = TRAE_DEVICE_EXCHANGE.Path
    const clientId = TRAE_DEVICE_EXCHANGE.Identities[0].ClientID
    const proof = await signTraeDeviceProof(path, clientId, 'ref-1', key.devicePrivateKey, 1700000000, 'abcd')
    expect(proof.Timestamp).toBe(1700000000)
    expect(proof.Nonce).toBe('abcd')
    const text = ['POST', path, clientId, 'ref-1', '1700000000', 'abcd'].join('\n')
    expect(await verifyTraeDeviceProofSignature(key.devicePublicKey, text, proof.Signature)).toBe(true)
    const wrong = text.replace('ref-1', 'ref-2')
    expect(await verifyTraeDeviceProofSignature(key.devicePublicKey, wrong, proof.Signature)).toBe(false)
  })
})

describe('exchangeToken 设备绑定续期', () => {
  it('CN 站点优先 POST /trae/api/v3/oauth/ExchangeToken，携带 DeviceInfo + DeviceProof，并返回规范化后的身份与密钥', async () => {
    const calls: Array<{ url: string; body: any; headers: any }> = []
    vi.stubGlobal('fetch', async (input: any, init: any) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body || '{}')), headers: init?.headers || {} })
      return new Response(JSON.stringify({ Result: { Token: 'new-tok', RefreshToken: 'new-ref', TokenExpireAt: Math.floor(Date.now() / 1000) + 3600 } }), { status: 200 })
    })
    const a = account({ deviceId: '1234567890123456', machineId: 'bad' })
    const res = await exchangeToken(a)
    expect(res.accessToken).toBe('new-tok')
    expect(res.refreshToken).toBe('new-ref')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://api.trae.cn' + TRAE_DEVICE_EXCHANGE.Path)
    expect(calls[0].body.ClientID).toBe(TRAE_DEVICE_EXCHANGE.Identities[0].ClientID)
    expect(calls[0].body.RefreshToken).toBe('ref-1')
    expect(calls[0].body.DeviceInfo.DeviceID).toBe(res.deviceId)
    expect(calls[0].body.DeviceInfo.MachineID).toBe(res.machineId)
    expect(isValidTraeDeviceId(res.deviceId)).toBe(true)
    expect(isValidTraeMachineId(res.machineId)).toBe(true)
    expect(calls[0].body.DeviceInfo.DevicePublicKey).toBe(res.devicePublicKey)
    expect(calls[0].body.DeviceInfo.PlatformCode).toBe('SOLO_PC')
    const proof = calls[0].body.DeviceProof
    const text = ['POST', TRAE_DEVICE_EXCHANGE.Path, calls[0].body.ClientID, 'ref-1', String(proof.Timestamp), proof.Nonce].join('\n')
    expect(await verifyTraeDeviceProofSignature(res.devicePublicKey!, text, proof.Signature)).toBe(true)
  })

  it('设备端点非 2xx 时回退旧 /cloudide ExchangeToken，且不返回新设备身份', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (input: any) => {
      const url = String(input)
      urls.push(url)
      if (url.includes('/trae/api/v3/oauth/ExchangeToken')) {
        return new Response(JSON.stringify({ code: 403, message: 'Api Scope Forbidden' }), { status: 403 })
      }
      return new Response(JSON.stringify({ Result: { Token: 'legacy-tok', RefreshToken: 'legacy-ref' } }), { status: 200 })
    })
    const res = await exchangeToken(account())
    expect(res.accessToken).toBe('legacy-tok')
    // 先按 SOLO_PC、IDE_PC 两个客户端身份各试一次设备端点，均拒绝后才回退旧端点
    expect(urls.slice(0, 2).every((u) => u.includes('/trae/api/v3/oauth/ExchangeToken'))).toBe(true)
    expect(urls[2]).toContain('/cloudide/api/v3/trae/oauth/ExchangeToken')
    expect(res.devicePublicKey).toBeUndefined()
  })

  it('网络层失败直接抛出 transport，不换端点重试', async () => {
    let n = 0
    vi.stubGlobal('fetch', async () => {
      n++
      throw new Error('The operation was aborted')
    })
    await expect(exchangeToken(account())).rejects.toMatchObject({ kind: 'transport' })
    expect(n).toBe(1)
  })

  it('已有设备密钥时沿用，不重新生成', async () => {
    const key = await generateTraeDeviceKey()
    let sentPublicKey = ''
    vi.stubGlobal('fetch', async (_input: any, init: any) => {
      sentPublicKey = JSON.parse(String(init?.body || '{}')).DeviceInfo.DevicePublicKey
      return new Response(JSON.stringify({ Result: { Token: 't', RefreshToken: 'r' } }), { status: 200 })
    })
    const res = await exchangeToken(account({ devicePublicKey: key.devicePublicKey, devicePrivateKey: key.devicePrivateKey }))
    expect(sentPublicKey).toBe(key.devicePublicKey)
    expect(res.devicePrivateKey).toBe(key.devicePrivateKey)
  })
})

describe('账号凭证持久化设备密钥', () => {
  it('parseAuth / serializeAccount 往返保留 devicePublicKey 与 devicePrivateKey', async () => {
    const key = await generateTraeDeviceKey()
    const a = account({ devicePublicKey: key.devicePublicKey, devicePrivateKey: key.devicePrivateKey })
    const parsed = parseAuth(serializeAccount(a))
    expect(parsed.devicePublicKey).toBe(key.devicePublicKey)
    expect(parsed.devicePrivateKey).toBe(key.devicePrivateKey)
    expect(parsed.deviceId).toBe(a.deviceId)
    expect(parsed.machineId).toBe(a.machineId)
  })
})
