/**
 * device.ts — TRAE CN 设备身份与设备绑定续期（ExchangeToken + DeviceProof）。
 *
 * 背景（2026-12 社区实证，见 GitHub Trae2api-cn#26/#27、trae2api-hub#37、magpie-community/plugins）：
 * 1. Trae CN 的 X-Device-Id 合法域是 ≤ 2^52-2 = 4503599627370494，且官方客户端形状为
 *    15 位十进制数字 device_id + 64 位 hex machine_id；越界/16 位/32-hex 会稳定 4011。
 * 2. /cloudide/... 续出来的 JWT 不带设备绑定；官方客户端走 /trae/api/v3/oauth/ExchangeToken，
 *    携带 DeviceInfo + 由设备 ECDSA P-256 私钥签名的 DeviceProof，续出的 JWT 才绑定设备。
 *
 * 本模块只做纯计算（WebCrypto），网络调用在 upstream.ts 的 exchangeToken。
 */

/** Trae CN 接受的 device_id 最大值：2^52 - 2 = 4503599627370494。 */
export const TRAE_DEVICE_ID_MAX = 4503599627370494n

const encoder = new TextEncoder()

function bytesToHex(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0')
  return s
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  return bytesToHex(new Uint8Array(digest))
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** 15 位纯数字且不超过 2^52-2（15 位最大 999999999999999 本身 < 4503599627370494）。 */
export function isValidTraeDeviceId(value: string | undefined | null): boolean {
  const s = String(value ?? '').trim()
  if (!/^\d{15}$/.test(s)) return false
  return BigInt(s) <= TRAE_DEVICE_ID_MAX
}

/** 64 位十六进制 machine_id（官方客户端 telemetry.machineId 形状）。 */
export function isValidTraeMachineId(value: string | undefined | null): boolean {
  return /^[0-9a-f]{64}$/i.test(String(value ?? '').trim())
}

/**
 * 规范化 device_id：已是合法 15 位数字则原样返回；否则按（原值, uid）确定性派生出 15 位数字。
 * 派生的结果恒落在 [10^14, 10^15-1] 内，必然 ≤ 2^52-2。
 */
export async function normalizeTraeDeviceId(raw: string | undefined | null, uid: string | undefined | null): Promise<string> {
  const id = String(raw ?? '').trim()
  if (isValidTraeDeviceId(id)) return id
  const user = String(uid ?? '').trim()
  if (!id && !user) return id
  const digest = await sha256Hex(`trae-cn-device\0${id}\0${user}`)
  const n = BigInt('0x' + digest.slice(0, 30))
  return String(100_000_000_000_000n + (n % 900_000_000_000_000n))
}

/** 规范化 machine_id：已是 64 位 hex 则小写返回；否则确定性派生 64 位 hex。 */
export async function normalizeTraeMachineId(raw: string | undefined | null, uid: string | undefined | null): Promise<string> {
  const mid = String(raw ?? '').trim()
  if (isValidTraeMachineId(mid)) return mid.toLowerCase()
  const user = String(uid ?? '').trim()
  if (!mid && !user) return mid
  return sha256Hex(`trae-cn-machine\0${mid}\0${user}`)
}

/** 确保账号带合法形状的设备身份（只计算，不落盘；调用方按返回值持久化）。 */
export async function ensureTraeDeviceIdentity(
  deviceId: string | undefined | null,
  machineId: string | undefined | null,
  uid: string | undefined | null
): Promise<{ deviceId: string; machineId: string }> {
  return {
    deviceId: await normalizeTraeDeviceId(deviceId, uid),
    machineId: await normalizeTraeMachineId(machineId, uid),
  }
}

export interface TraeDeviceKeyPair {
  devicePublicKey: string
  devicePrivateKey: string
}

function pemFromBytes(bytes: Uint8Array, label: 'PUBLIC KEY' | 'PRIVATE KEY'): string {
  const b64 = bytesToBase64(bytes)
  const lines = b64.match(/.{1,64}/g) ?? [b64]
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`
}

function bytesFromPem(pem: string): Uint8Array {
  const b64 = String(pem || '').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  return base64ToBytes(b64)
}

/** 生成 ECDSA P-256 设备密钥对（SPKI 公钥 PEM + PKCS8 私钥 PEM），格式对齐官方客户端。 */
export async function generateTraeDeviceKey(): Promise<TraeDeviceKeyPair> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey) as ArrayBuffer)
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey) as ArrayBuffer)
  return {
    devicePublicKey: pemFromBytes(spki, 'PUBLIC KEY'),
    devicePrivateKey: pemFromBytes(pkcs8, 'PRIVATE KEY'),
  }
}

/** 取已存储的设备公钥 PEM 做格式校验（私钥/公钥缺失时视为没有密钥）。 */
export function hasTraeDeviceKey(account: { devicePublicKey?: string; devicePrivateKey?: string }): boolean {
  return !!account.devicePublicKey && !!account.devicePrivateKey
}

// WebCrypto 的 ECDSA 签名是 IEEE P1363（r || s，各 32 字节）；
// 官方客户端/服务端要的是 DER 编码的 ECDSA-Sig-Value（SEQUENCE { INTEGER r, INTEGER s }）。
function derInteger(raw: Uint8Array): Uint8Array {
  let i = 0
  while (i < raw.length - 1 && raw[i] === 0) i++
  const trimmed = raw.slice(i)
  if (trimmed[0] & 0x80) {
    const out = new Uint8Array(trimmed.length + 1)
    out[0] = 0
    out.set(trimmed, 1)
    return out
  }
  return trimmed
}

/** P1363(r||s) → DER ECDSA 签名。 */
export function ecdsaRawToDer(raw: Uint8Array): Uint8Array {
  if (raw.length !== 64) throw new Error('expected 64-byte P1363 ECDSA signature')
  const r = derInteger(raw.slice(0, 32))
  const s = derInteger(raw.slice(32, 64))
  const seqBodyLen = 2 + r.length + 2 + s.length
  const out = new Uint8Array(2 + seqBodyLen)
  out[0] = 0x30
  out[1] = seqBodyLen
  out[2] = 0x02
  out[3] = r.length
  out.set(r, 4)
  const sPos = 4 + r.length
  out[sPos] = 0x02
  out[sPos + 1] = s.length
  out.set(s, sPos + 2)
  return out
}

export interface TraeDeviceProof {
  Signature: string
  Timestamp: number
  Nonce: string
}

/**
 * DeviceProof：对 `POST\n{path}\n{clientId}\n{refreshToken}\n{timestamp}\n{nonce}` 的 ECDSA-SHA256 签名。
 * 签名输出 DER base64（对齐官方客户端与 magpie 参考实现）。
 */
export async function signTraeDeviceProof(
  path: string,
  clientId: string,
  refreshToken: string,
  privateKeyPem: string,
  timestampSec?: number,
  nonce?: string
): Promise<TraeDeviceProof> {
  const Timestamp = timestampSec ?? Math.floor(Date.now() / 1000)
  const Nonce = nonce ?? bytesToHex(crypto.getRandomValues(new Uint8Array(16)))
  const text = ['POST', path, clientId, refreshToken, String(Timestamp), Nonce].join('\n')
  const der = bytesFromPem(privateKeyPem)
  const key = await crypto.subtle.importKey(
    'pkcs8',
    der as unknown as ArrayBufferView,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  )
  const sig = new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    encoder.encode(text) as unknown as ArrayBufferView
  ))
  return { Signature: bytesToBase64(ecdsaRawToDer(sig)), Timestamp, Nonce }
}

/** 供测试/校验用：verify 一个 DER base64 签名对指定文本的签名。 */
export async function verifyTraeDeviceProofSignature(
  publicKeyPem: string,
  plaintext: string,
  signatureDerBase64: string
): Promise<boolean> {
  const der = bytesFromPem(publicKeyPem)
  const key = await crypto.subtle.importKey(
    'spki',
    der as unknown as ArrayBufferView,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  )
  const sigDer = base64ToBytes(signatureDerBase64)
  const raw = derToRawEcdsa(sigDer)
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    raw as unknown as ArrayBufferView,
    encoder.encode(plaintext) as unknown as ArrayBufferView
  )
}

/** DER ECDSA 签名 → P1363(r||s)（仅保留给校验用）。 */
export function derToRawEcdsa(der: Uint8Array): Uint8Array {
  if (der.length < 8 || der[0] !== 0x30) throw new Error('invalid DER signature')
  let pos = 2
  if (der[1] & 0x80) throw new Error('unsupported DER length')
  if (der[pos] !== 0x02) throw new Error('invalid DER signature')
  const rLen = der[pos + 1]
  const rBytes = der.slice(pos + 2, pos + 2 + rLen)
  pos = pos + 2 + rLen
  if (der[pos] !== 0x02) throw new Error('invalid DER signature')
  const sLen = der[pos + 1]
  const sBytes = der.slice(pos + 2, pos + 2 + sLen)
  const out = new Uint8Array(64)
  const copy = (src: Uint8Array, at: number) => {
    let i = 0
    while (i < src.length - 1 && src[i] === 0) i++
    const v = src.slice(i)
    if (v.length > 32) throw new Error('invalid ECDSA integer length')
    out.set(v, at + (32 - v.length))
  }
  copy(rBytes, 0)
  copy(sBytes, 32)
  return out
}
