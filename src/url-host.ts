/**
 * url-host.ts — baseUrl / domain 标签 → 主机判定（唯一实现）。
 *
 * 为什么必须解析后精确比对：`baseUrl.includes('chat.deepseek.com')` 这种子串判定
 * 会把 `https://evil.com/?u=chat.deepseek.com`、`https://chat.deepseek.com.evil.com`
 * 一并认成自家上游（CWE-20），CodeQL `js/incomplete-url-substring-sanitization`
 * 报的就是它。解析失败（空串 / 非 URL / 相对路径）一律返回 false，绝不猜测。
 *
 * 只做 hostname 精确比对：调用方要的是「这个 baseUrl 是不是指向某固定主机」，
 * 子域/路径/端口差异都不算命中（端口不影响 hostname 比较）。
 */
export function baseUrlHostIs(baseUrl: unknown, host: string): boolean {
  if (typeof baseUrl !== 'string' || baseUrl === '') return false
  try {
    return new URL(baseUrl).hostname.toLowerCase() === host
  } catch {
    return false
  }
}

/**
 * 从「域名标签」里取出 hostname：既接受裸域（`trae.cn`）、带端口的裸域，
 * 也接受完整 URL（`https://api.trae.cn/x`）。取不出来返回 ''。
 *
 * 用 `URL` 解析而不是切字符串，是为了让 `trae.cn.evil.com`、`evil.com/trae.cn`
 * 这类值自然落到「不是我们」的那一侧（CWE-20）。
 */
export function hostnameOf(value: unknown): string {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  if (raw === '') return ''
  // 裸域没有 scheme，先补一个再交给 URL；带 scheme 的按原样解析。
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`
  try {
    return new URL(candidate).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return ''
  }
}

/**
 * hostname 是否等于 `host` 或它的子域（点边界）。
 *
 * `urlHostIsOrSubdomain('api.trae.cn', 'trae.cn')` → true
 * `urlHostIsOrSubdomain('trae.cn.evil.com', 'trae.cn')` → false（无点边界不匹配）
 * `urlHostIsOrSubdomain('xtraecn', 'trae.cn')` → false
 */
export function urlHostIsOrSubdomain(value: unknown, host: string): boolean {
  const h = hostnameOf(value)
  const target = host.toLowerCase().replace(/\.$/, '')
  if (h === '' || target === '') return false
  return h === target || h.endsWith(`.${target}`)
}
