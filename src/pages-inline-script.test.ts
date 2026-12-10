/**
 * pages-inline-script.test.ts — 校验 pages.ts 渲染出的内联 <script> 是合法 JS。
 *
 * 为什么需要：pages.ts 是一个巨型 TS 模板字面量，客户端 JS 对 tsc 而言只是字符串，
 * 语法错误不会被 tsc 或 esbuild 发现，只会在浏览器控制台报 "xxx is not defined"，
 * 极难排查（见 pages.ts 文件头铁律 #5：改完必须 node --check 生成的 <script> 内容）。
 *
 * 本测试用 new Function() 等价地做同一件事：把每个 <script> 块内容交给 JS 解析器，
 * 任何语法错误（含 \\' 转义写错导致的字符串提前闭合）都会立即失败。
 */
import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv, Provider } from './types'
import { renderAdminPage, CLINE_UP_UI_VERSION } from './pages'
import { setProviders } from './storage'

function makeEnv() {
  const map = new Map<string, string>()
  const kv = {
    get: async (k: string) => map.get(k) ?? null,
    put: async (k: string, v: string) => { map.set(k, v) },
    delete: async (k: string) => { map.delete(k) },
  }
  return { KV: kv } as unknown as AppEnv['Bindings']
}

/** 含 TRAE 提供商的播种数据：确保 TRAE 账号池面板（本次改动区域）被渲染出来。 */
function traeProvider(): Provider {
  return {
    id: 'trae',
    name: 'TRAE SOLO',
    baseUrl: 'https://trae-api-cn.mchost.guru',
    apiType: 'openai',
    apiKeys: [{ key: JSON.stringify({ uid: 'u1', accessToken: 't', refreshToken: 'r', expiresAt: 1 }), enabled: true }],
    models: [{ id: 'glm-5.2', enabled: true }],
    enabled: true,
    createdAt: 'a',
    updatedAt: 'a',
  }
}

/** 含 Cline 提供商的播种数据：面板区块（上游渠道与固定）只在 cline 提供商上渲染。 */
function clineProvider(): Provider {
  return {
    id: 'cline',
    name: 'Cline',
    baseUrl: 'https://api.cline.bot/api/v1',
    apiType: 'openai',
    apiKeys: [{ key: 'rt-cline-test', enabled: true }],
    models: [{ id: 'cline-free/deepseek-v4.1-flash', enabled: true }],
    enabled: true,
    createdAt: 'a',
    updatedAt: 'a',
  } as unknown as Provider
}

async function render(providers: Provider[]): Promise<string> {
  const app = new Hono<AppEnv>()
  app.get('/admin', (c) => renderAdminPage(c))
  const env = makeEnv()
  await setProviders(env as never, providers)
  const res = await app.request('/admin', {}, env as never)
  return await res.text()
}

/**
 * 抽取所有「可执行 JS」的内联 <script> 块内容。
 * 排除两类非 JS 块：
 *  - 带 src 的外链脚本
 *  - 带 type 且非 JS 的块（如 <script type="text/plain" id="eff-dd-tpl"> 模板数据块，
 *    其内容是 HTML 片段，交给 JS 解析器必然报 "Unexpected token '<'"）
 */
function inlineScripts(html: string): string[] {
  const out: string[] = []
  // 结束标签按 HTML 解析器的实际行为匹配：`</script` 之后空格、斜杠、制表/换行或任意属性杂字符
  // 直到 `>` 都算合法结束标签（script-data-end-tag-open-state → before-attribute-name），
  // 所以用 `[^>]*`；只写 `</script>`（或只放行 `\s*\/?>`）会漏掉 `</script >`、`</script\t\n bar>`
  // 这类块 —— 漏掉就等于少校验一段客户端脚本（CodeQL js/bad-tag-filter 亦会报）。
  const re = /<script([^>]*)>([\s\S]*?)<\/script[^>]*>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1] || ''
    if (/\bsrc=/i.test(attrs)) continue
    const typeMatch = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)
    if (typeMatch) {
      const t = typeMatch[1].toLowerCase()
      const isJs = t === 'text/javascript' || t === 'application/javascript' || t === 'module'
      if (!isJs) continue
    }
    out.push(m[2])
  }
  return out
}

describe('管理页内联脚本语法（pages.ts 模板转义铁律 #5）', () => {
  it('渲染含 TRAE 提供商的页面：每个内联 <script> 都能被 JS 解析器接受', async () => {
    const html = await render([traeProvider()])
    const scripts = inlineScripts(html)
    // 至少要有内联脚本（主控制台脚本 + 数据注入）
    expect(scripts.length).toBeGreaterThan(0)
    for (let i = 0; i < scripts.length; i++) {
      // new Function 只解析不执行，等价于 node --check：语法错误即刻抛出
      expect(
        () => new Function(scripts[i]),
        `内联 script #${i} 存在语法错误（多半是 \\' 转义写成了单反斜杠）`
      ).not.toThrow()
    }
  })

  it('新增的 TRAE 积分明细渲染函数已进入客户端脚本，且折叠绑定标记存在', async () => {
    const html = await render([traeProvider()])
    const js = inlineScripts(html).join('\n')
    expect(js).toContain('function traePackExpireHtml')
    expect(js).toContain('function traePackDetailHtml')
    // 折叠按钮绑定标记：无账号时不会渲染 data-traepkg 元素，但绑定代码必须在
    expect(js).toContain('data-traepkg')
    // 到期时间三态渲染分支
    expect(js).toContain('长期')
    expect(js).toContain('已过期')
    expect(js).toContain('积分明细')
  })

  it('TRAE 的「API 地址」带 Remote 补路径提示；档位说明与实现一致；其它提供商不带提示', async () => {
    const traeHtml = await render([traeProvider()])
    // API 地址提示三要素：聊天路径不读这一格 / Remote 会自动补路径 / 留空用默认
    expect(traeHtml).toContain('不读这一格')
    expect(traeHtml).toContain('/api/remote/v1')
    expect(traeHtml).toContain('留空')
    // 档位说明必须与**实现**一致：带 tools 的请求**不会**被自动改档。
    // （源侧 TRAE_REMOTE_CALLER_TOOLS_USE_WORK 的自动路由刻意未移植——两档模型目录
    //  不通用，自动切换会让「模型在另一档不存在」变成每个带 tools 请求都硬失败。）
    expect(traeHtml).toContain('显式选择')
    expect(traeHtml).not.toContain('带 tools 的请求按源侧口径路由到 Work 档位')

    // 非 TRAE 提供商的 API 地址字段是**真在用**的，提示只会成噪声 → 不渲染
    const clineHtml = await render([clineProvider()])
    expect(clineHtml).not.toContain('不读这一格')
  })

  it('无 TRAE 提供商时同样语法合法（新增代码不依赖 TRAE 存在）', async () => {
    const html = await render([{
      id: 'plain', name: 'plain', baseUrl: 'https://example.com/v1', apiType: 'openai',
      apiKeys: [], models: [{ id: 'm1', enabled: true }], enabled: true, createdAt: 'a', updatedAt: 'a',
    }])
    for (const s of inlineScripts(html)) {
      expect(() => new Function(s)).not.toThrow()
    }
  })
})

/**
 * 抽取客户端「3 天内到期」判定纯函数块（WB_EXPIRY_BEGIN/END 标记之间），
 * 用桩 escapeHtml 实例化后直接跑行为断言。
 *
 * 为什么要单独跑：这段是后端挑号规则（src/credit-expiry.ts：CST 墙钟解释 + remain>0 +
 * 3 天窗口含边界）在浏览器侧的镜像。只做"存在性 + 语法"检查的话，口径漂移
 * （比如把窗口写成 3 天、把 remain 判定漏掉）在 UI 上完全看不出来，但徽章会误导使用者。
 */
function wbExpiryApi(html: string): any {
  const js = inlineScripts(html).join('\n')
  const m = js.match(/\/\* WB_EXPIRY_BEGIN \*\/([\s\S]*?)\/\* WB_EXPIRY_END \*\//)
  if (!m) throw new Error('未找到 WB_EXPIRY 标记块：客户端到期判定块被删除或改名了？')
  const factory = new Function(
    'escapeHtml',
    m[1] + '\nreturn { wbParseCstWallClock, wbPackExpiring7d, wbPackExpireHtml, wbExpiringBadge, wbPackageDisplayList, traePackDisplayList, WB_EXPIRY_WINDOW_MS, WB_EXPIRY_LABEL }'
  )
  return factory((s: unknown) => String(s))
}

/** 执行实际渲染脚本，用内存容器观察包明细；不运行页面初始化或发起上游请求。 */
function packageRenderApi(html: string) {
  const js = inlineScripts(html).join('\n')
  const definitions = ['renderOauthPoolAccounts', 'renderQoderPoolAccounts', 'traePackDetailHtml', 'traePackExpireHtml'].map((name) => {
    const m = js.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}'))
    if (!m) throw new Error('未找到权益包渲染函数：' + name)
    return m[0]
  }).join('\n')
  const makeBox = () => ({ innerHTML: '', querySelectorAll: () => [] })
  const wbBox = makeBox(), qoderBox = makeBox()
  const boxes = new Map([['wbp-acc-workbuddy', wbBox], ['qdp-acc-qoder', qoderBox]])
  const factory = new Function(
    'document', 'escapeHtml', 'escapeJsAttr', 'preferAutoOption', 'preferBarHtml', 'poolToggleBtn', 'toggleCollapse', 'wb',
    'const { wbPackExpiring7d, wbExpiringBadge, wbPackExpireHtml, wbPackageDisplayList, traePackDisplayList, WB_EXPIRY_LABEL } = wb;\n' +
    definitions + '\nreturn { renderOauthPoolAccounts, renderQoderPoolAccounts, traePackDetailHtml };'
  )
  const api = factory(
    { getElementById: (id: string) => boxes.get(id) ?? null },
    (s: unknown) => String(s), (s: unknown) => String(s),
    () => '', () => '', () => '', () => {}, wbExpiryApi(html)
  )
  return { api, wbBox, qoderBox }
}

/**
 * 抽取客户端「Cline 上游渠道」纯映射块（CLINE_UP_BEGIN/END 标记之间）。
 *
 * 为什么单独跑：状态→徽章映射与成本文案是面板使用者的**判断依据**——把「限流」显示成不可用
 * 会让人白白换渠道，把校验成本算错会让人误以为可以随手全跑（校验是逐渠道真实请求且串行，
 * 会占用 Cline 队列）。只做语法/存在性检查看不出这类口径漂移。
 */
function clineUpApi(html: string): any {
  const js = inlineScripts(html).join('\n')
  const m = js.match(/\/\* CLINE_UP_BEGIN \*\/([\s\S]*?)\/\* CLINE_UP_END \*\//)
  if (!m) throw new Error('未找到 CLINE_UP 标记块：客户端渠道映射块被删除或改名了？')
  const factory = new Function(m[1] + '\nreturn { clineUpBadge, clineUpCostText, clineUpPinSummary, clineUpState, clineUpNextState, clineUpApplyState, clineUpChannelBadge, clineUpChannelTitle, clineUpExcludeUnresolved, clineUpVerdict, clineUpVerifyText }')
  return factory()
}

describe('Cline 面板「上游渠道与固定」客户端映射', () => {
  it('限流显示为可用但暂忙（黄色），不能显示成不可用——否则会误导用户换渠道', async () => {
    const api = clineUpApi(await render([traeProvider()]))
    expect(api.clineUpBadge('ok')).toEqual(['bd-on', '可用'])
    expect(api.clineUpBadge('limited')).toEqual(['bd-warn', '限流'])
    expect(api.clineUpBadge('bad')).toEqual(['bd-danger', '不可钉'])
    expect(api.clineUpBadge('auth')).toEqual(['bd-danger', '认证失败'])
    // 未知状态不猜可用：默认是中性徽章而不是绿色
    expect(api.clineUpBadge('nonsense')[0]).toBe('bd-off')
  })

  it('校验成本按「渠道数 × 队列间隔」换算，并说明会阻塞其它 Cline 请求', async () => {
    const api = clineUpApi(await render([traeProvider()]))
    expect(api.clineUpCostText(0, 800)).toBe('')
    expect(api.clineUpCostText(16, 800)).toContain('16 次')
    expect(api.clineUpCostText(16, 800)).toContain('13 秒')
    expect(api.clineUpCostText(16, 800)).toContain('排队')
    // 间隔缺省回落 800ms（与后端 MIN_GAP_MS 一致）
    expect(api.clineUpCostText(10)).toContain('8 秒')
  })

  it('固定摘要区分「只用这几个/优先」并带排序（面板回显用）', async () => {
    const api = clineUpApi(await render([traeProvider()]))
    expect(api.clineUpPinSummary(null)).toBe('')
    expect(api.clineUpPinSummary({ upstreams: [] })).toBe('')
    expect(api.clineUpPinSummary({ upstreams: ['alibaba'] })).toBe('alibaba · 只用这几个')
    expect(api.clineUpPinSummary({ upstreams: ['alibaba'], pinMode: 'preferred' })).toBe('alibaba · 优先')
    expect(api.clineUpPinSummary({ upstreams: ['alibaba'], pinMode: 'strict', sort: 'cost' })).toBe('alibaba · 只用这几个 · cost')
    // 多选：只列第一个 + 总数，避免十几个渠道把摘要撑爆
    expect(api.clineUpPinSummary({ upstreams: ['a', 'b', 'c'], pinMode: 'preferred' })).toBe('a 等 3 个 · 优先')
  })

  it('固定摘要必须回显排除项（否则用户改完排除会以为没保存上）', async () => {
    const api = clineUpApi(await render([traeProvider()]))
    expect(api.clineUpPinSummary({ exclude: ['wafer', 'novita'] })).toBe('不指定渠道 · 排除 2 个')
    expect(api.clineUpPinSummary({ upstreams: ['alibaba'], exclude: ['wafer'] })).toBe('alibaba · 只用这几个 · 排除 1 个')
    // 与后端同口径：exclude 优先于 upstreams —— 同一个渠道既勾选又排除时，勾选作废
    expect(api.clineUpPinSummary({ upstreams: ['wafer'], exclude: ['wafer'] })).toBe('不指定渠道 · 排除 1 个')
  })

  it('点徽章三态循环：自动 → 勾选 → 排除 → 自动（两个列表互斥）', async () => {
    const api = clineUpApi(await render([traeProvider()]))
    expect(api.clineUpState({}, 'a')).toBe('auto')
    expect(api.clineUpState({ upstreams: ['a'] }, 'a')).toBe('allow')
    expect(api.clineUpState({ exclude: ['a'] }, 'a')).toBe('deny')
    expect(api.clineUpNextState('auto')).toBe('allow')
    expect(api.clineUpNextState('allow')).toBe('deny')
    expect(api.clineUpNextState('deny')).toBe('auto')

    expect(api.clineUpApplyState({}, 'a', 'allow')).toEqual({ upstreams: ['a'], exclude: [] })
    // 勾选 → 排除：先从 upstreams 摘掉再进 exclude —— 互斥，不可能同时出现在两边
    expect(api.clineUpApplyState({ upstreams: ['a', 'b'], exclude: ['c'] }, 'a', 'deny'))
      .toEqual({ upstreams: ['b'], exclude: ['c', 'a'] })
    // 排除 → 自动：两个列表里都摘掉
    expect(api.clineUpApplyState({ upstreams: ['a'], exclude: ['b'] }, 'b', 'auto'))
      .toEqual({ upstreams: ['a'], exclude: [] })
  })

  it('徽章状态类与序号：勾选带序号、排除划线、自动中性', async () => {
    const api = clineUpApi(await render([traeProvider()]))
    expect(api.clineUpChannelBadge('ok', 'auto', 0)).toEqual(['bd-on', '可用'])
    expect(api.clineUpChannelBadge('ok', 'allow', 2)).toEqual(['bd-on is-allowed', '2 可用'])
    expect(api.clineUpChannelBadge('limited', 'deny', 0)).toEqual(['bd-warn is-excluded', '✕ 限流'])
    // 悬停说明必须写出「再点一下会变成什么」，否则三态循环只能靠试
    expect(api.clineUpChannelTitle('allow', 'x')).toContain('勾选')
    expect(api.clineUpChannelTitle('allow', 'x')).toContain('永不使用')
  })

  it('「配了排除但清单缺失 → 排除未生效」必须能在面板上标出来（留档 7 天过期就属于这种）', async () => {
    const api = clineUpApi(await render([traeProvider()]))
    expect(api.clineUpExcludeUnresolved({ exclude: ['wafer'] }, { upstreams: ['alibaba'] })).toBe(false)
    expect(api.clineUpExcludeUnresolved({ exclude: ['wafer'] }, { upstreams: [] })).toBe(true)
    expect(api.clineUpExcludeUnresolved({ exclude: ['wafer'] }, undefined)).toBe(true)
    // 没配排除就不该报警
    expect(api.clineUpExcludeUnresolved({ upstreams: ['alibaba'] }, { upstreams: [] })).toBe(false)
    expect(api.clineUpExcludeUnresolved(null, {})).toBe(false)
  })

  it('「验证钉住」的结论映射：unknown 绝不能显示成生效（那是把"没验证"伪装成"已验证"）', async () => {
    const api = clineUpApi(await render([traeProvider()]))
    expect(api.clineUpVerdict('ok')).toEqual(['bd-on', '生效'])
    expect(api.clineUpVerdict('mismatch')).toEqual(['bd-danger', '未生效'])
    expect(api.clineUpVerdict('fallback')).toEqual(['bd-warn', '走了兜底'])
    expect(api.clineUpVerdict('unpinned')[0]).toBe('bd-off')
    // 读不到路由信息 → 中性徽章，且与 ok 明显不同
    expect(api.clineUpVerdict('unknown')[0]).toBe('bd-off')
    expect(api.clineUpVerdict('unknown')[1]).not.toBe(api.clineUpVerdict('ok')[1])
    expect(api.clineUpVerdict('nonsense')).toEqual(api.clineUpVerdict('unknown'))
    expect(api.clineUpVerifyText(null)).toBe('')
    expect(api.clineUpVerifyText({ note: '实际走 alibaba', verifiedAt: 0 })).toBe('实际走 alibaba')
  })

  // 2026-10-06 用户反馈：「固定到 / 模式 / 排序 三个字段选字框里字显示不全」。
  // 根因是全局 select{width:100%} 撞上 .tbl td{min-width:0}，在 auto 表格布局里被压到比选中项还窄。
  it('面板表格里的下拉按内容自适应，且控件列按内容定宽（否则选中项又被裁）', async () => {
    const html = await render([traeProvider()])
    const js = inlineScripts(html).join('\n')
    expect(html).toMatch(/\.tbl select[^{]*\{[^}]*width:\s*auto/)
    expect(html).toMatch(/\.tbl td\.cell-fit[^{]*\{[^}]*width:\s*1%/)
    // 规则不能是死的：模型行里的控件单元格都得带上 cell-fit（模型/模式/排序/操作）
    expect((js.match(/class="cell-fit"/g) || []).length).toBeGreaterThanOrEqual(4)
    // 三种渠道状态必须一眼可分（勾选实心边 / 排除划线），否则「看不出哪个被排除了」会反复出现
    expect(html).toMatch(/button\.bd\.is-excluded[^{]*\{[^}]*text-decoration:\s*line-through/)
    expect(html).toMatch(/button\.bd\.is-allowed[^{]*\{[^}]*box-shadow/)
  })

  it('面板带脚本版本戳（没有它就无法判断浏览器是否加载了新脚本）', async () => {
    const html = await render([clineProvider()])
    expect(html).toContain('面板脚本 ' + CLINE_UP_UI_VERSION)
    // 非 cline 提供商不该渲染这个区块（不误伤别的 provider）
    expect(await render([traeProvider()])).not.toContain('面板脚本 ' + CLINE_UP_UI_VERSION)
  })
})

/**
 * 面板渲染与保存的 DOM 替身 harness。
 *
 * 为什么必须写：面板的「点击 → 改状态 → 重渲染 → 即时 PUT → 用服务端结果回渲染」全在客户端，
 * tsc 与内联脚本语法检查都看不出「保存时读 DOM 而不是读状态」「保存后不回渲染」这类错。
 * 2026-10-06 用户报的「模式/排序/排除保存后不生效」正属于这一类，而当时 8 个用例全绿——
 * 因为它们只覆盖了纯映射函数。这里直接断言**渲染出的 HTML** 与 **PUT 的载荷**。
 */
function makePanel(html: string) {
  const js = inlineScripts(html).join('\n')
  const ui = js.match(/\/\* CLINE_UP_UI_BEGIN \*\/([\s\S]*?)\/\* CLINE_UP_UI_END \*\//)
  const pure = js.match(/\/\* CLINE_UP_BEGIN \*\/([\s\S]*?)\/\* CLINE_UP_END \*\//)
  if (!ui || !pure) throw new Error('未找到 CLINE_UP / CLINE_UP_UI 标记块：面板渲染/保存块被删除或改名了？')

  const box = { innerHTML: '', querySelectorAll: (_sel: string) => [] as any[] }
  const status = { textContent: '' }
  const document = {
    getElementById: (id: string) => (id === 'cu-tb-cline' ? box : (id === 'cu-st-cline' ? status : null)),
  }
  const net = {
    /** 默认 null = 回显请求载荷（模拟「存下来的就是发上去的」）；用例可覆盖成归一后的结果。 */
    reply: null as any,
    /** /verify 的响应（与保存分开，验证回的是结论而不是整表）。 */
    verifyReply: null as any,
    calls: [] as Array<{ url: string; body: any }>,
  }
  // 行内按钮替身：从渲染出的 HTML 里抠出 data-cu-* 属性，渲染时挂上的 onclick 会被保留在
  // 这些对象上（每次 querySelectorAll 返回同一批引用），测试才能真的「点」它们。
  /** 徽章替身：渲染时的 onclick 会读 data-cu-row 与 data-cu-ch 两个属性，两个都得给。 */
  const grabBadges = () => {
    const out: any[] = []
    const re = /data-cu-row="(\d+)" data-cu-ch="(\d+)"/g
    let mm: RegExpExecArray | null
    while ((mm = re.exec(box.innerHTML)) !== null) {
      const attrs: Record<string, string> = { 'data-cu-row': mm[1], 'data-cu-ch': mm[2] }
      out.push({ getAttribute: (k: string) => attrs[k] ?? null })
    }
    return out
  }
  const grabVerify = () => {
    const out: any[] = []
    const re = /data-cu-verify="(\d+)"/g
    let mm: RegExpExecArray | null
    while ((mm = re.exec(box.innerHTML)) !== null) {
      const idx = mm[1]
      out.push({ getAttribute: (k: string) => (k === 'data-cu-verify' ? idx : null) })
    }
    return out
  }
  let badgeEls: any[] = []
  let verifyEls: any[] = []
  box.querySelectorAll = (sel: string) => {
    if (sel === '[data-cu-ch]') { badgeEls = grabBadges(); return badgeEls }
    if (sel === '[data-cu-verify]') { verifyEls = grabVerify(); return verifyEls }
    return []
  }
  const fetchStub = (url: string, init: any) => {
    const body = JSON.parse(String(init?.body || '{}'))
    net.calls.push({ url, body })
    if (String(url).includes('/verify')) {
      return Promise.resolve({ json: async () => net.verifyReply ?? { success: true, data: {} } })
    }
    const reply = net.reply ?? { success: true, data: { clinePinByModel: body.clinePinByModel } }
    return Promise.resolve({ json: async () => reply })
  }
  const factory = new Function(
    'document', 'fetch', 'escapeHtml',
    pure[1] + '\n' + ui[1] + '\nreturn {' +
      ' setData: function (d) { _clineUpData["cline"] = d },' +
      ' pins: function () { return _clineUpData["cline"].pins },' +
      ' render: clineUpstreamsRender, save: clineUpstreamsSave, bulk: clineUpstreamsBulk,' +
      ' trafficText: clineUpTrafficText, trafficBad: clineUpTrafficAnomalyText,' +
      ' queue: queueProviderWrite }'
  )
  const api = factory(document, fetchStub, (s: string) => String(s))
  return { api, box, status, net, badges: () => badgeEls, verifies: () => verifyEls }
}

describe('Cline 账号行：冷却/额度状态徽章与「展开即读取」（DOM 替身驱动客户端代码）', () => {
  /**
   * 只跑 CLINE_UP_UI 块，注入 document/fetch/window 替身。
   *
   * 为什么必须有这一组：2026-10-02 用户报「部署了但看不到运行状态徽章」，根因有两个，且都
   * 在客户端接线里——① 刷新后卡片本来就是展开的（从 localStorage 恢复），而恢复展开态的加载
   * 列表里**没有 Cline**，于是什么都没读；② 账号池只装启用账号，留档下标与面板下标错位。
   * 语法检查（本文件前半段）与 tsc 对这两类错完全无感。
   */
  function makeAcctPanel(html: string, opts: { stale?: boolean; accounts?: unknown[]; checkAccounts?: unknown[] } = {}) {
    const js = inlineScripts(html).join('\n')
    const ui = js.match(/\/\* CLINE_UP_UI_BEGIN \*\/([\s\S]*?)\/\* CLINE_UP_UI_END \*\//)
    const pure = js.match(/\/\* CLINE_UP_BEGIN \*\/([\s\S]*?)\/\* CLINE_UP_END \*\//)
    if (!ui || !pure) throw new Error('未找到 CLINE_UP / CLINE_UP_UI 标记块：面板渲染块被删除或改名了？')

    const els: Record<string, any> = {}
    /** 预建元素替身：徽章（krun-）与状态行（cline-chk-）是本组用例唯一会碰的两个。 */
    const ensure = (id: string) => (els[id] = els[id] || { id, textContent: '', className: '', title: '', style: { display: '' } })
    ensure('cline-chk-cline')
    ensure('krun-cline-0')
    ensure('krun-cline-1')
    const document = { getElementById: (id: string) => els[id] ?? null, querySelectorAll: () => [] }
    const calls: Array<{ url: string; method?: string }> = []
    const fetchStub = (url: string, init?: any) => {
      calls.push({ url: String(url), method: init && init.method })
      if (String(url).includes('cline-account-states')) {
        return Promise.resolve({ json: async () => ({ success: true, data: { accounts: opts.accounts || [] } }) })
      }
      // 检测端点（POST）：用 checkAccounts 驱动，验证「点检测后也会排到点重取」
      return Promise.resolve({ json: async () => ({ success: true, data: { accounts: opts.checkAccounts || [], summary: '有效 1 / 共 1' } }) })
    }
    const windowStub = { _clineStale: opts.stale ? { cline: true } : {} }
    // setTimeout / clearTimeout 替身：冷却「到点自动重取」是定时器行为，真等 52 秒没法测。
    // 注入假定时器后能直接断言「排了几次、睡多久、到点做什么」，且不给测试进程留下长命 handle。
    const timers: Array<{ fn: () => void; ms: number; cancelled?: boolean }> = []
    const fakeSetTimeout = (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length }
    const fakeClearTimeout = (id: number) => { const t = timers[id - 1]; if (t) t.cancelled = true }
    const factory = new Function(
      'document', 'fetch', 'window', 'escapeHtml', 'setTimeout', 'clearTimeout',
      pure[1] + '\n' + ui[1] + '\nreturn { paint: clinePaintRunBadge, load: clineLoadStates, check: clineCheckAccounts, onOpen: clineOnCardOpen }'
    )
    const api = factory(document, fetchStub, windowStub, (s: string) => String(s), fakeSetTimeout, fakeClearTimeout)
    return { api, els, calls, timers, flush: () => new Promise((r) => setTimeout(r, 0)) }
  }

  it('展开卡片：读取只读留档（GET，不打上游）并写出读取结果，未记录到冷却时明说', async () => {
    const p = makeAcctPanel(await render([clineProvider()]), { accounts: [] })
    expect(p.api.onOpen('cline')).toBe(true)
    await p.flush()
    expect(p.calls).toHaveLength(1)
    expect(p.calls[0].url).toContain('/cline-account-states')
    // 只读：绝不能是 POST 到会探测上游的 check 端点
    expect(p.calls[0].method).toBeUndefined()
    // 「读取成功但没有冷却记录」必须与「没读」区分开——否则用户分不清功能是否生效
    expect(p.els['cline-chk-cline'].textContent).toContain('冷却留档已读取')
    expect(p.els['cline-chk-cline'].textContent).toContain('未记录到冷却')
  })

  it('有冷却记录：徽章写文案/颜色/tooltip，状态行点数', async () => {
    const p = makeAcctPanel(await render([clineProvider()]), {
      accounts: [
        { index: 0, enabled: true, cooling: true, stateKind: 'quota_empty', stateLabel: '额度耗尽 · 冷却 52s', stateTitle: '原因：额度耗尽' },
        { index: 1, enabled: true, cooling: false, stateKind: null, stateLabel: '', stateTitle: '' },
      ],
    })
    await p.api.load('cline')
    // 红 = 现在真的不可用；文案直接来自服务端（面板不自己算时间）
    expect(p.els['krun-cline-0'].textContent).toBe('额度耗尽 · 冷却 52s')
    expect(p.els['krun-cline-0'].className).toBe('bd bd-danger')
    expect(p.els['krun-cline-0'].style.display).toBe('')
    expect(p.els['krun-cline-0'].title).toContain('额度耗尽')
    // 没冷却的那行不显示徽章（不猜、不画假的绿）
    expect(p.els['krun-cline-1'].style.display).toBe('none')
    expect(p.els['cline-chk-cline'].textContent).toContain('冷却中 1')
  })

  it('冷却中：按服务端 remainingMs 排一次「到点重取」（客户端只睡觉，不自己算时间）', async () => {
    const p = makeAcctPanel(await render([clineProvider()]), {
      accounts: [{ index: 0, enabled: true, cooling: true, stateKind: 'quota_empty', stateLabel: '额度耗尽 · 冷却 52s', stateTitle: 'x', remainingMs: 52_000 }],
    })
    await p.api.load('cline')
    // 只排一次（同一 provider 反复读取不会堆积定时器）
    expect(p.timers).toHaveLength(1)
    // 上限定为 30 分钟一轮：402 的 12h 冷却不该留一个睡 12h 的定时器
    expect(p.timers[0].ms).toBeLessThanOrEqual(30 * 60 * 1000 + 1000)
    expect(p.timers[0].ms).toBeGreaterThanOrEqual(52_000)
    // 到点后真正重取一次——仍走只读留档（GET），绝不升级成会换 token 的检测
    p.timers[0].fn()
    await p.flush()
    const statesCalls = p.calls.filter((c) => c.url.includes('cline-account-states'))
    expect(statesCalls).toHaveLength(2)
    expect(statesCalls.every((c) => c.method === undefined)).toBe(true)
  })

  it('没有冷却记录 → 不排任何定时器（不空转、不猜）', async () => {
    const p = makeAcctPanel(await render([clineProvider()]), { accounts: [] })
    await p.api.load('cline')
    expect(p.timers).toHaveLength(0)
  })

  it('「检测全部账号」返回冷却 → 同样排到点重取（两条显示路径同一口径）', async () => {
    const p = makeAcctPanel(await render([clineProvider()]), {
      checkAccounts: [{ index: 0, valid: true, masked: '****aaaa', cooling: true, stateKind: 'quota_empty', stateLabel: '额度耗尽 · 冷却 3m', stateTitle: 'x', remainingMs: 180_000 }],
    })
    await p.api.check()
    expect(p.timers).toHaveLength(1)
    expect(p.timers[0].ms).toBeGreaterThanOrEqual(180_000)
    // 到点后重取走的是**只读**留档（不是再做一次有副作用的检测）
    p.timers[0].fn()
    await p.flush()
    expect(p.calls.filter((c) => c.url.includes('cline-account-states'))).toHaveLength(1)
    expect(p.calls.filter((c) => c.url.includes('cline-accounts/check'))).toHaveLength(1)
  })

  it('已禁用优先于冷却：文案先说禁用，颜色走中性', async () => {
    const p = makeAcctPanel(await render([clineProvider()]), {
      accounts: [{ index: 0, enabled: false, cooling: true, stateKind: 'auth', stateLabel: '凭据失效 · 冷却 8m', stateTitle: '原因：凭据失效' }],
    })
    await p.api.load('cline')
    expect(p.els['krun-cline-0'].textContent).toBe('已禁用 · 凭据失效 · 冷却 8m')
    expect(p.els['krun-cline-0'].className).toBe('bd bd-off')
    expect(p.els['krun-cline-0'].title).toContain('该密钥已禁用')
  })

  it('保存/授权后标记过「待检测」：走真实检测（POST），不走只读留档', async () => {
    const p = makeAcctPanel(await render([clineProvider()]), { stale: true })
    p.api.onOpen('cline')
    await p.flush()
    expect(p.calls[0].url).toContain('/cline-accounts/check')
    expect(p.calls[0].method).toBe('POST')
  })

  it('非 Cline 卡片（没有状态行元素）→ 什么都不做，也不发请求', async () => {
    const p = makeAcctPanel(await render([clineProvider()]))
    expect(p.api.onOpen('deepseek')).toBe(false)
    await p.flush()
    expect(p.calls).toHaveLength(0)
  })

  it('徽章元素缺失时不抛错（老 HTML 缓存 / 行被删）', async () => {
    const p = makeAcctPanel(await render([clineProvider()]), {
      accounts: [{ index: 9, enabled: true, cooling: true, stateKind: 'auth', stateLabel: 'x', stateTitle: 'y' }],
    })
    await expect(p.api.load('cline')).resolves.toBe(true)
  })

  /**
   * 恢复展开态也要加载 Cline —— 这条用**源码断言**而不是 DOM 驱动。
   *
   * 为什么接受源码断言：restoreAdminState 依赖 localStorage / requestAnimationFrame / 全页元素，
   * 造一个完整的替身环境成本远高于收益；而这里的失败模式恰恰是「加载器列表里漏了一项」
   * （2026-10-02 实际就漏了 Cline），一行断言正好钉住它。
   */
  it('刷新后恢复展开态：恢复路径里包含 Cline 的加载入口', async () => {
    const html = await render([clineProvider()])
    const js = inlineScripts(html).join('\n')
    const restore = js.slice(js.indexOf('function restoreAdminState'))
    const body = restore.slice(0, restore.indexOf('\n}'))
    // 必须带**恢复出来的 pid**：写死成别的 id（或漏传）等于没加载当前卡片
    expect(body).toContain('clineOnCardOpen(pid)')
  })
})

describe('Cline 面板：渲染回显与即时保存（DOM 替身驱动客户端代码）', () => {
  const probe = (upstreams: string[]) => ({ M: { upstreams, pipeline: 'planner' } })
  /** 排空微任务：保存链有 4 层 then，只 await 一个 Promise.resolve() 清不掉 in-flight 标记。 */
  const flush = () => new Promise((r) => setTimeout(r, 0))

  it('渲染回显：勾选带序号、排除带划线态、模式/排序按服务端数据选中', async () => {
    const p = makePanel(await render([traeProvider()]))
    p.api.setData({
      models: ['M'],
      pins: { M: { upstreams: ['alibaba', 'novita'], pinMode: 'preferred', sort: 'cost', exclude: ['wafer'] } },
      probes: probe(['alibaba', 'novita', 'wafer']),
      checks: {},
    })
    p.api.render('cline')
    const html = p.box.innerHTML
    // 用户报的「重进看不出哪个被排除了」：排除态必须回到渲染结果里
    expect(html).toContain('bd-off is-excluded')
    expect(html).toContain('✕ 未知')
    expect(html).toMatch(/is-allowed/)
    expect(html).toMatch(/value="preferred" selected/)
    expect(html).toMatch(/value="cost" selected/)
    // 勾选序号 = 优先顺序（多选时用户要能看出网关先试谁）
    expect(html).toContain('1 未知')
    expect(html).toContain('2 未知')
  })

  it('点徽章 = 三态循环 + 即时保存；PUT 载荷是本地整表（含刚点出来的排除）', async () => {
    const p = makePanel(await render([traeProvider()]))
    p.api.setData({ models: ['M'], pins: {}, probes: probe(['alibaba', 'wafer']), checks: {} })
    p.api.render('cline')
    expect(p.badges()).toHaveLength(2)

    p.badges()[1].onclick() // wafer：自动 → 勾选
    await flush()
    expect(p.api.pins().M.upstreams).toEqual(['wafer'])
    expect(p.net.calls[0].body).toEqual({ clinePinByModel: { M: { upstreams: ['wafer'], pinMode: 'strict' } } })

    p.badges()[1].onclick() // wafer：勾选 → 排除
    await flush()
    expect(p.api.pins().M.exclude).toEqual(['wafer'])
    // 载荷里必须没有 upstreams：勾选与排除互斥，切到排除时勾选要被摘掉
    expect(p.net.calls[1].body).toEqual({ clinePinByModel: { M: { exclude: ['wafer'] } } })

    p.badges()[1].onclick() // wafer：排除 → 自动
    await flush()
    expect(p.net.calls[2].body).toEqual({ clinePinByModel: {} })
  })

  it('保存后用**服务端返回的**结果回渲染（面板显示的是存下来的，不是我以为的）', async () => {
    const p = makePanel(await render([traeProvider()]))
    p.api.setData({
      models: ['M'],
      pins: { M: { upstreams: ['alibaba'], pinMode: 'strict' } },
      probes: probe(['alibaba']),
      checks: {},
    })
    // 服务端归一后多出 sort、少掉 pinMode —— 面板必须照服务端的来
    p.net.reply = { success: true, data: { clinePinByModel: { M: { upstreams: ['alibaba'], sort: 'cost' } } } }
    await p.api.save('cline')
    expect(p.box.innerHTML).toMatch(/value="cost" selected/)
    expect(p.box.innerHTML).toMatch(/value="strict" selected/)
    expect(p.status.textContent).toContain('已保存')
  })

  it('保存失败：不回渲染、状态行明确说「改动未存」（不能假装成功）', async () => {
    const p = makePanel(await render([traeProvider()]))
    p.api.setData({ models: ['M'], pins: { M: { exclude: ['wafer'] } }, probes: probe(['wafer']), checks: {} })
    p.net.reply = { success: false, message: '提供商不存在' }
    await p.api.save('cline')
    expect(p.status.textContent).toContain('保存失败')
    expect(p.status.textContent).toContain('改动未存')
  })

  it('全选按可用状态排序（顺序 = 推荐优先级），清空回到自动', async () => {
    const p = makePanel(await render([traeProvider()]))
    p.api.setData({
      models: ['M'],
      pins: { M: { exclude: ['wafer'] } },
      probes: probe(['baseten', 'alibaba', 'wafer']),
      checks: { M: { baseten: { status: 'bad' }, alibaba: { status: 'ok' } } },
    })
    p.net.reply = { success: true, data: {} }
    p.api.bulk('cline', 'all')
    expect(p.api.pins().M.upstreams).toEqual(['alibaba', 'wafer', 'baseten'])
    expect(p.api.pins().M.exclude).toEqual([])
    await flush()

    p.api.bulk('cline', 'clear')
    expect(p.api.pins().M.upstreams).toEqual([])
    expect(p.api.pins().M.exclude).toEqual([])
  })

  // 2026-10-06 用户实测：「选完模式页面自动保存了，再点下面的保存更改，这次改动就丢了」。
  // 根因不是字段被覆盖，而是**丢更新**：服务端 PUT 是整份 providers 数组的读-改-写
  // （storage.ts updateProvider: getProvidersFresh → merge → setProviders），同页面两次并发 PUT
  // 中后写的那次带着先读的旧快照，把对方刚改的字段整块抹掉。修法：providers blob 的所有写者
  // 共用一条串行队列（面板即时保存 / 卡片「保存更改」/ 启用开关）。
  it('providers 的两次写必须串行：后一次要等前一次完成（否则并发 PUT 会丢更新）', async () => {
    const p = makePanel(await render([traeProvider()]))
    const order: string[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })

    const first = p.api.queue(async () => { order.push('a-start'); await gate; order.push('a-end') })
    const second = p.api.queue(async () => { order.push('b-start') })
    await flush()
    expect(order).toEqual(['a-start']) // 第二次必须还没开始

    release()
    await Promise.all([first, second])
    expect(order).toEqual(['a-start', 'a-end', 'b-start'])
  })

  it('面板即时保存走同一条写队列（被前一次写挡住时不发 PUT，放行后只发一次）', async () => {
    const p = makePanel(await render([traeProvider()]))
    p.api.setData({ models: ['M'], pins: { M: { upstreams: ['alibaba'] } }, probes: probe(['alibaba']), checks: {} })
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const blocker = p.api.queue(() => gate)
    await flush()

    p.api.save('cline')
    await flush()
    expect(p.net.calls).toHaveLength(0) // 队列被占，PUT 还没发出去

    release()
    await blocker
    await flush()
    expect(p.net.calls).toHaveLength(1)
    expect(p.net.calls[0].body).toEqual({ clinePinByModel: { M: { upstreams: ['alibaba'], pinMode: 'strict' } } })
  })

  // 「验证钉住」：唯一能证明"上游真的照做了"的动作（日志只能证明我们发出去了）
  it('点「验证」把后端结论渲染到该行（未生效要显示成未生效）', async () => {
    const p = makePanel(await render([traeProvider()]))
    p.api.setData({ models: ['M'], pins: { M: { upstreams: ['alibaba'] } }, probes: probe(['alibaba']), checks: {} })
    p.net.verifyReply = {
      success: true,
      data: {
        model: 'M', verdict: 'mismatch', finalProvider: 'baseten', fallbacksAvailable: [],
        note: '实际走 baseten，不在白名单 [alibaba] 内——钉住没生效', verifiedAt: 0,
      },
    }
    p.api.render('cline')
    expect(p.verifies()).toHaveLength(1)
    p.verifies()[0].onclick()
    await flush()
    expect(p.net.calls.some((c) => c.url.includes('/cline-upstreams/verify'))).toBe(true)
    expect(p.box.innerHTML).toContain('未生效')
    expect(p.box.innerHTML).toContain('baseten')
    expect(p.status.textContent).toContain('未生效')
  })

  it('没配钉住的模型不发验证请求（省一次真实请求，并明确告诉用户先去勾选）', async () => {
    const p = makePanel(await render([traeProvider()]))
    p.api.setData({ models: ['M'], pins: {}, probes: probe(['alibaba']), checks: {} })
    p.api.render('cline')
    p.verifies()[0].onclick()
    await flush()
    expect(p.net.calls).toHaveLength(0)
    expect(p.status.textContent).toContain('还没配钉住')
  })

  it('验证前先等保存落库（否则验的是上一次存下来的配置，结论没有意义）', async () => {
    const p = makePanel(await render([traeProvider()]))
    p.api.setData({ models: ['M'], pins: { M: { upstreams: ['alibaba'] } }, probes: probe(['alibaba']), checks: {} })
    p.net.verifyReply = { success: true, data: { model: 'M', verdict: 'ok', note: '实际走 alibaba', verifiedAt: 0 } }
    p.api.render('cline')

    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const blocker = p.api.queue(() => gate)
    await flush()
    p.api.save('cline') // 占住队列 = 保存中
    await flush()

    p.verifies()[0].onclick()
    await flush()
    expect(p.net.calls.some((c) => c.url.includes('/verify'))).toBe(false) // 被保存挡住，还没验

    release()
    await blocker
    await flush()
    expect(p.net.calls.some((c) => c.url.includes('/verify'))).toBe(true)
  })

  // 真实流量的路由画像：手动「验证钉住」只是抽样一次，这一行才是全量证据（每条真实请求都留档）。
  // 面板上最容易出的错不是算错数，而是把「读不到路由信息」渲染成「生效」——那正是这套东西要消灭的。
  describe('真实流量画像', () => {
    const rec = (over: Record<string, unknown> = {}) => ({
      model: 'M', requests: 12, routed: 12,
      providers: { alibaba: 10, baseten: 2 },
      verdicts: { ok: 10, mismatch: 2 },
      last: {
        at: 1759700000000, finalProvider: 'baseten', fallbacksAvailable: [],
        verdict: 'mismatch', note: '实际走 baseten，不在白名单 [alibaba] 内——钉住没生效', ok: true,
      },
      anomalies: [{
        at: 1759700000000, finalProvider: 'baseten', fallbacksAvailable: [],
        verdict: 'mismatch', note: '实际走 baseten，不在白名单 [alibaba] 内——钉住没生效', ok: true,
      }],
      sent: { only: ['alibaba'], order: [], sort: null }, from: 1, updatedAt: 9,
      ...over,
    })

    it('一行说清：多少流量、读没读到路由、实走哪些渠道各几次、判定计数、最近一次', async () => {
      const p = makePanel(await render([traeProvider()]))
      const t = p.api.trafficText(rec())
      expect(t).toContain('真实流量 12 次')
      expect(t).toContain('读到路由 12 次')
      // 按次数降序：用户要一眼看出主走哪个渠道
      expect(t).toContain('实走 alibaba×10 · baseten×2')
      expect(t).toContain('判定 生效×10 · 未生效×2')
      expect(t).toContain('→ baseten')
    })

    it('渠道多时只列前 3，其余折成「等 N 个」（一行不能撑爆表格）', async () => {
      const p = makePanel(await render([traeProvider()]))
      const t = p.api.trafficText(rec({ providers: { a: 1, b: 5, c: 3, d: 2, e: 9 } }))
      expect(t).toContain('实走 e×9 · b×5 · c×3 · 等 5 个')
    })

    it('读不到路由信息 → 明说「无法判定」，且**不出现任何"生效"字样**（不许把没验证伪装成验证过）', async () => {
      const p = makePanel(await render([traeProvider()]))
      const t = p.api.trafficText(rec({
        routed: 0, providers: {}, verdicts: { unknown: 12 },
        last: { at: 1, finalProvider: null, fallbacksAvailable: null, verdict: 'unknown', note: '未读到路由元数据', ok: true },
      }))
      expect(t).toContain('没读到路由信息（无法判定）')
      expect(t).not.toContain('生效')
    })

    it('异常单独一行带最近一次原文（计数说不出"是配置错了还是上游不服从"）', async () => {
      const p = makePanel(await render([traeProvider()]))
      expect(p.api.trafficBad(rec())).toContain('实测未生效 1 次')
      expect(p.api.trafficBad(rec())).toContain('不在白名单 [alibaba] 内')
      expect(p.api.trafficBad(rec({ anomalies: [] }))).toBe('')
      // 没有留档时两个函数都必须返回空串（面板据此决定不渲染那一行）
      expect(p.api.trafficText(null)).toBe('')
      expect(p.api.trafficText(rec({ requests: 0 }))).toBe('')
    })

    it('渲染进模型行；没有留档就不渲染那一行（不显示 undefined/空行）', async () => {
      const p = makePanel(await render([traeProvider()]))
      p.api.setData({
        models: ['M'], pins: { M: { upstreams: ['alibaba'] } },
        probes: { M: { upstreams: ['alibaba'], pipeline: 'planner' } }, checks: {}, traffic: { M: rec() },
      })
      p.api.render('cline')
      expect(p.box.innerHTML).toContain('真实流量 12 次')
      expect(p.box.innerHTML).toContain('⚠ 实测未生效 1 次')

      p.api.setData({
        models: ['M'], pins: {}, probes: { M: { upstreams: ['alibaba'], pipeline: 'planner' } }, checks: {},
      })
      p.api.render('cline')
      expect(p.box.innerHTML).not.toContain('真实流量')
      expect(p.box.innerHTML).not.toContain('undefined')
    })
  })
})

describe('WorkBuddy 面板「即将到期」标记（客户端口径 = 后端挑号口径）', () => {
  const DAY = 24 * 60 * 60 * 1000
  /** 构造一个包：expireInMs=null → 长期（expireAt 空串），CST 墙钟串由 epoch 反推。 */
  const pkg = (expireInMs: number | null, over: { name?: string; size?: number; used?: number } = {}) => {
    const at = expireInMs === null ? '' : (() => {
      const d = new Date(Date.now() + expireInMs + 8 * 3600_000)
      const p = (n: number) => String(n).padStart(2, '0')
      return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
    })()
    return { name: over.name ?? '包', expireAt: at, size: over.size ?? 100, used: over.used ?? 0 }
  }

  it('到期串按 CST(+08:00) 解释，而不是浏览器本地/UTC', async () => {
    const api = wbExpiryApi(await render([traeProvider()]))
    expect(api.wbParseCstWallClock('2026-09-30 23:59:59')).toBe(Date.UTC(2026, 8, 30, 15, 59, 59))
    expect(api.wbParseCstWallClock('2026-09-30 23:59:59 UTC+8')).toBe(Date.UTC(2026, 8, 30, 15, 59, 59))
    expect(Number.isNaN(api.wbParseCstWallClock(''))).toBe(true)
    expect(Number.isNaN(api.wbParseCstWallClock(undefined))).toBe(true)
  })

  it('窗口 3 天含边界；窗口外、长期、已用尽、已过期都不计入', async () => {
    const api = wbExpiryApi(await render([traeProvider()]))
    const now = Date.now()
    const soon = api.wbPackExpiring7d([
      pkg(2 * DAY, { name: 'soon' }),
      pkg(api.WB_EXPIRY_WINDOW_MS + 3600_000, { name: 'out' }), // 窗口外
      pkg(null, { name: 'long' }),                              // 长期
      pkg(1 * DAY, { name: 'empty', size: 10, used: 10 }),       // 已用尽
      pkg(-1 * DAY, { name: 'expired' }),                       // 已过期
    ], now)
    expect(soon.map((p: any) => p.name)).toEqual(['soon'])
    // 边界：正好落在窗口边界（略减 1 分钟抵消取整）仍算窗口内
    const edge = api.wbPackExpiring7d([pkg(api.WB_EXPIRY_WINDOW_MS - 60_000, { name: 'edge' })], now)
    expect(edge).toHaveLength(1)
  })

  it('按到期升序返回，徽章显示数量与最早到期包的信息', async () => {
    const api = wbExpiryApi(await render([traeProvider()]))
    const pkgs = [pkg(2.5 * DAY, { name: 'later' }), pkg(1 * DAY, { name: 'sooner' })]
    const soon = api.wbPackExpiring7d(pkgs)
    expect(soon.map((p: any) => p.name)).toEqual(['sooner', 'later'])
    const badge = api.wbExpiringBadge(pkgs)
    expect(badge).toContain('⏳ 2 个包 3 天内到期')
    expect(badge).toContain('sooner')
    // 无待救积分（长期 + 已用尽）→ 不渲染徽章
    expect(api.wbExpiringBadge([pkg(null), pkg(1 * DAY, { size: 5, used: 5 })])).toBe('')
    expect(api.wbExpiringBadge(undefined)).toBe('')
  })

  it('到期时间单元格四态：长期 / 已过期 / 窗口内琥珀+优先消耗 / 更远期无色', async () => {
    const api = wbExpiryApi(await render([traeProvider()]))
    expect(api.wbPackExpireHtml('')).toContain('长期')
    expect(api.wbPackExpireHtml(pkg(-1 * DAY).expireAt)).toContain('已过期')
    const soonHtml = api.wbPackExpireHtml(pkg(2 * DAY).expireAt)
    expect(soonHtml).toContain('d97706')
    expect(soonHtml).toContain('优先消耗')
    const farHtml = api.wbPackExpireHtml(pkg(30 * DAY).expireAt)
    expect(farHtml).toContain('inherit')
    expect(farHtml).not.toContain('优先消耗')
  })

  it('WorkBuddy 账号行已接上徽章与新的到期渲染（折叠表 + 池状态优先）', async () => {
    // 用 browser 登录流提供商渲染：WorkBuddy 池面板（含新文案）只在该分支出现
    const html = await render([{
      ...traeProvider(),
      id: 'workbuddy',
      name: 'WorkBuddy',
      authType: 'oauth-device',
      oauth: { flowType: 'browser' },
    } as Provider])
    const js = inlineScripts(html).join('\n')
    expect(js).toContain('function wbExpiringBadge')
    expect(js).toContain('function wbPackExpireHtml')
    // 数据源：池状态 a.packages 优先，回退签到结果 ci.packages
    expect(js).toContain('Array.isArray(a.packages) ? a.packages')
    expect(js).toContain('wbExpiringBadge(pkgs)')
    expect(js).toContain('wbPackExpireHtml(p.expireAt)')
    // 静态说明文案已声明新规则
    expect(html).toContain('3 天内到期的积分优先消耗')
  })

  it('展示列表：已用完的包被隐藏，快到期的排最上面（两个面板同口径）', async () => {
    const api = wbExpiryApi(await render([traeProvider()]))

    // ---- WorkBuddy：size>0 且无剩余 = 已用完 → 隐藏；容量未下发（size 0）不隐藏 ----
    const wbPacks = [
      pkg(30 * DAY, { name: '远期' }),
      pkg(2 * DAY, { name: '即将到期' }),
      pkg(null, { name: '长期' }),
      pkg(1 * DAY, { name: '用完了', size: 100, used: 100 }),
      pkg(1 * DAY, { name: '超额用完', size: 100, used: 130 }),
      pkg(3 * DAY, { name: '容量未下发', size: 0, used: 0 }),
    ]
    const wb = api.wbPackageDisplayList(wbPacks)
    expect(wb.total).toBe(6)
    expect(wb.hidden).toBe(2)
    // 到期升序、长期最后；容量未下发（无到期键 → 长期）排在长期组
    expect(wb.rows.map((p: any) => p.name)).toEqual(['即将到期', '容量未下发', '远期', '长期'])
    // 不改入参（renderOauthPoolAccounts 复用同一数组算徽章）
    expect(wbPacks).toHaveLength(6)
    // 全部用完 → 展示列表为空（面板据此显示「已全部用完」而不是空表）
    expect(api.wbPackageDisplayList([pkg(1 * DAY, { size: 10, used: 10 })]).rows).toEqual([])

    // ---- TRAE：limit>0 且剩余<=0 = 已用完 → 隐藏；limit 未下发（0）不隐藏 ----
    const epoch = (left: number) => Math.floor((Date.now() + left) / 1000)
    const traePacks = [
      { name: '远期', limit: 100, used: 0, rem: 100, isWork: false, expireAt: epoch(30 * DAY) },
      { name: '即将到期', limit: 100, used: 0, rem: 100, isWork: false, expireAt: epoch(2 * DAY) },
      { name: '长期', limit: 100, used: 0, rem: 100, isWork: false, expireAt: 0 },
      { name: '用完了', limit: 100, used: 100, rem: 0, isWork: false, expireAt: epoch(1 * DAY) },
      { name: '容量未下发', limit: 0, used: 0, rem: 0, isWork: true, expireAt: epoch(3 * DAY) },
    ]
    const tr = api.traePackDisplayList(traePacks)
    expect(tr.total).toBe(5)
    expect(tr.hidden).toBe(1)
    expect(tr.rows.map((p: any) => p.name)).toEqual(['即将到期', '容量未下发', '远期', '长期'])
    expect(traePacks).toHaveLength(5)

    // 空 / 缺省 / 脏数据不炸
    expect(api.wbPackageDisplayList(null)).toEqual({ rows: [], hidden: 0, total: 0 })
    expect(api.traePackDisplayList(undefined)).toEqual({ rows: [], hidden: 0, total: 0 })
  })

  it('已到期的包即使有余额或容量未知也隐藏；长期、到期未知与未来包保留', async () => {
    const api = wbExpiryApi(await render([traeProvider()]))
    const now = Date.UTC(2026, 10, 8, 7)
    const cst = (left: number) => new Date(now + left + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')
    const cases = [
      { name: '过期有余额', left: -DAY, size: 100, used: 10 },
      { name: '过期容量未知', left: -DAY, size: 0, used: 0 },
      { name: '正好到期', left: 0, size: 100, used: 0 },
      { name: '过期且用完', left: -DAY, size: 100, used: 100 },
      { name: '未来容量未知', left: DAY, size: 0, used: 0 },
      { name: '未来有余额', left: 2 * DAY, size: 100, used: 20 },
      { name: '长期', left: null, size: 100, used: 0 },
    ]
    const wbPacks = Object.freeze([
      ...cases.map((p) => Object.freeze({ name: p.name, expireAt: p.left === null ? '' : cst(p.left), size: p.size, used: p.used })),
      Object.freeze({ name: '到期未知', expireAt: '到期未知', size: 100, used: 0 }),
    ])
    const traePacks = Object.freeze([
      ...cases.map((p, i) => Object.freeze({ name: p.name, expireAt: p.left === null ? 0 : (now + p.left) / 1000, limit: p.size, used: p.used, rem: p.size - p.used, isWork: i % 2 === 0 })),
      Object.freeze({ name: '到期未知', limit: 100, used: 0, rem: 100, isWork: false }),
    ])
    const expected = ['未来容量未知', '未来有余额', ...['长期', '到期未知'].sort((a, b) => a.localeCompare(b))]
    for (const disp of [api.wbPackageDisplayList(wbPacks, now), api.traePackDisplayList(traePacks, now)]) {
      expect(disp.rows.map((p: any) => p.name)).toEqual(expected)
      expect(disp.hidden).toBe(4) // 既过期又用完只计一次
      expect(disp.total).toBe(8)
    }
    // 同一批快照随时间跨过到期点：不依赖再次签到/刷新上游。
    expect(api.wbPackageDisplayList([wbPacks[2]], now - 1).rows).toHaveLength(1)
    expect(api.traePackDisplayList([traePacks[2]], now - 1).rows).toHaveLength(1)
  })

  it.each(['workbuddy', 'qoder'])('%s 实际账号行：过期包不出现在表格，池快照与签到回退同规则', async (id) => {
    const html = await render([{
      ...traeProvider(), id, name: id, authType: 'oauth-device', oauth: { flowType: id === 'qoder' ? 'qoder' : 'browser' },
    } as Provider])
    const { api, wbBox, qoderBox } = packageRenderApi(html)
    const box = id === 'qoder' ? qoderBox : wbBox
    const expired = pkg(-DAY, { name: '过期签到奖励', size: 100, used: 10 })
    const exhausted = pkg(DAY, { name: '已耗尽奖励', size: 100, used: 100 })
    const packages = [pkg(null, { name: '长期包' }), pkg(30 * DAY, { name: '远期包' }), expired, pkg(2 * DAY, { name: '临期包' }), exhausted]
    const account = { uid: 'u1', nickname: '测试账号', credits: 777, packages }
    const renderAccounts = (a: object, ci: object) => {
      if (id === 'qoder') api.renderQoderPoolAccounts(id, [a], { u1: ci }, [ci], '')
      else api.renderOauthPoolAccounts(id, [a], { u1: ci }, {}, [ci], '')
      return box.innerHTML
    }
    const output = renderAccounts(account, { packages: [pkg(DAY, { name: '旧签到快照' })], totalRemain: 777, totalUsed: 123 })
    expect(output).not.toContain('过期签到奖励')
    expect(output).not.toContain('已耗尽奖励')
    expect(output).not.toContain('旧签到快照')
    expect(output).toContain('已过期或用完 2 个已隐藏')
    expect(output).toContain('明细（3）')
    expect(output.indexOf('<td>临期包')).toBeLessThan(output.indexOf('<td>远期包'))
    expect(output.indexOf('<td>远期包')).toBeLessThan(output.indexOf('<td>长期包'))
    expect(output).toContain('积分=777')
    expect(output).toContain('可用 777 · 已用 123')
    expect(packages).toHaveLength(5)
    const fallback = renderAccounts({ uid: 'u1', credits: 777 }, { packages })
    expect(fallback).not.toContain('过期签到奖励')
    expect(fallback).toContain('<td>临期包')
    const allHidden = renderAccounts({ uid: 'u1', packages: [expired, exhausted] }, {})
    expect(allHidden).toContain('2 个包已全部过期或用完')
    expect(allHidden).not.toContain('<table')
    expect(allHidden).not.toContain('过期签到奖励')
  })

  it('TRAE 实际明细：通用/Work 过期包都隐藏；全部隐藏时不用空表冒充未探测', async () => {
    const { api } = packageRenderApi(await render([traeProvider()]))
    const epoch = (left: number) => Math.floor((Date.now() + left) / 1000)
    const expired = { name: '过期通用包', limit: 100, used: 10, rem: 90, isWork: false, expireAt: epoch(-DAY) }
    const workExpired = { name: '过期Work包', limit: 100, used: 0, rem: 100, isWork: true, expireAt: epoch(-DAY) }
    const future = { name: '有效Work包', limit: 100, used: 20, rem: 80, isWork: true, expireAt: epoch(2 * DAY) }
    const output = api.traePackDetailHtml('u1', [expired, workExpired, future], 0, 0)
    expect(output).not.toContain('过期通用包')
    expect(output).not.toContain('过期Work包')
    expect(output).toContain('有效Work包')
    expect(output).toContain('已过期或用完 2 个已隐藏')
    expect(output).toContain('积分明细（1 个包 · 可用 270 / 总额 300）') // 展示过滤不改上游汇总
    expect(output).toContain('1 个 3 天内到期')
    const allHidden = api.traePackDetailHtml('u1', [expired, workExpired], 0, 0)
    expect(allHidden).toContain('2 个包已全部过期或用完')
    expect(allHidden).not.toContain('<table')
    expect(api.traePackDetailHtml('u1', undefined, 0, 0)).toContain('未探测')
    expect(api.traePackDetailHtml('u1', [], 0, 0)).toContain('上游未下发权益包')
  })

  it('两个面板已改用展示列表（隐藏已过期或用完 + 到期优先排序 + 隐藏计数提示）', async () => {
    const html = await render([{
      ...traeProvider(), id: 'workbuddy', name: 'WorkBuddy', authType: 'oauth-device', oauth: { flowType: 'browser' },
    } as Provider])
    const js = inlineScripts(html).join('\n')
    expect(js).toContain('const pkgDisp = wbPackageDisplayList(pkgs)')
    expect(js).toContain('const disp = traePackDisplayList(packs)')
    expect(js).toContain('个已隐藏')
    expect(js).toContain('个包已全部过期或用完')
  })

  /**
   * Qoder 池的账号行也接上同一套到期渲染（2026-10-02）。
   * 只断言「页面里有这些函数」是不够的：函数全局存在、而 Qoder 卡片仍在用旧的纯文本渲染，
   * 面板照样能跑、语法照样合法，但「到期天数」和「⏳ 3 天内到期」在 Qoder 上永远不出现。
   * 所以这里把 renderQoderPoolAccounts 的函数体抠出来，逐项确认它真的用了这些口径。
   */
  it('Qoder 池账号行真的用了同一套到期渲染（函数体级断言，防「函数在但没接上」）', async () => {
    const html = await render([{
      ...traeProvider(), id: 'qoder', name: 'QoderWork', authType: 'oauth-device', oauth: { flowType: 'qoder' },
    } as Provider])
    const js = inlineScripts(html).join('\n')
    const m = js.match(/function renderQoderPoolAccounts\(([^)]*)\) \{([\s\S]*?)\n\}/)
    expect(m, '未找到 renderQoderPoolAccounts：Qoder 账号池渲染被删除或改名了？').not.toBeNull()
    const body = m![2]
    // 数据源：池状态 a.packages 优先，回退签到结果 ci.packages（与 WorkBuddy 同口径）
    expect(body).toContain('Array.isArray(a.packages) ? a.packages')
    expect(body).toContain('wbExpiringBadge(pkgs)')
    expect(body).toContain('wbPackageDisplayList(pkgs)')
    expect(body).toContain('wbPackExpireHtml(p.expireAt)')
    // 折叠表 id 前缀 + 折叠绑定（没有绑定就点不开明细）
    expect(body).toContain("'qdpkg-'")
    expect(body).toContain("querySelectorAll('[data-pkg]')")
    // 静态说明文案已声明新规则
    expect(html).toContain('3 天内到期的积分优先消耗')
    expect(html).toContain('额度包明细')
    // 任务1 的修复也要在文案里说明（签到成功清禁用，避免用户以为要重新登录）
    expect(html).toContain('签到成功也一并清除')
    // 账号行标识（2026-10-07 用户要求「像 workbuddy 那样显示昵称」）：
    // uid 必须常显——它才是「首选账号 / X-Qoder-Account」要填的值；昵称跟在括号里做快速识人。
    // 旧写法 `a.nickname ? 昵称 : 'uid=' + uid` 一旦 nickname 被写成 uid（历史脏数据），
    // 面板就只剩一长串 UUID 且看不出那是 uid，这里把新口径钉住。
    expect(body).toContain("'uid=' + escapeHtml(a.uid)")
    expect(body).toContain("(a.nickname ? '（' + escapeHtml(a.nickname) + '）' : '')")
    expect(body).not.toContain("a.nickname ? escapeHtml(a.nickname) : 'uid='")
  })

  /**
   * 第三轮移植项的**面板接线**（2026-10-08）。
   *
   * 为什么必须函数体级断言：后端能力（Pro 包 / 兑换码 / 模型级冷却）全部就绪、
   * 页面语法也合法，但按钮没接上或账号行没渲染 —— 用户在面板上就是看不到、点不到，
   * 而这在 tsc 与语法检查里完全无感（函数全局存在 ≠ 被用上）。
   */
  it('P1/P2：面板有「领 Pro 包」「领兑换码」入口，且指向正确的管理接口', async () => {
    const html = await render([{
      ...traeProvider(), id: 'qoder', name: 'QoderWork', authType: 'oauth-device', oauth: { flowType: 'qoder' },
    } as Provider])
    const js = inlineScripts(html).join('\n')
    // 两个入口的函数与按钮都在
    expect(js).toContain('function qoderProClaim')
    expect(js).toContain('function qoderCouponClaim')
    expect(html).toContain("qoderProClaim('qoder')")
    expect(html).toContain("qoderCouponClaim('qoder')")
    // 端点路径不能拼错（拼错 = 点了报 404）
    expect(js).toContain("'/admin/api/oauth/' + encodeURIComponent(id) + '/pro-claim'")
    expect(js).toContain("'/admin/api/oauth/' + encodeURIComponent(id) + '/coupons'")
    // 领完必须刷新账号池：Pro 包改变积分、兑换码要显示到账号行上
    expect(js).toMatch(/function qoderProClaim[\s\S]*?qoderPoolStatus\(id\)/)
    expect(js).toMatch(/function qoderCouponClaim[\s\S]*?qoderPoolStatus\(id\)/)
    // 兑换码结果必须直接显示（码只回一次，藏在日志里等于丢了）
    expect(js).toMatch(/function qoderCouponClaim[\s\S]*?showResult\(st, true/)
  })

  it('P2/P3：Qoder 账号行渲染兑换码与模型级冷却徽章（后端有数据也要能看见）', async () => {
    const html = await render([{
      ...traeProvider(), id: 'qoder', name: 'QoderWork', authType: 'oauth-device', oauth: { flowType: 'qoder' },
    } as Provider])
    const js = inlineScripts(html).join('\n')
    const m = js.match(/function renderQoderPoolAccounts\(([^)]*)\) \{([\s\S]*?)\n\}/)
    expect(m, '未找到 renderQoderPoolAccounts').not.toBeNull()
    const body = m![2]
    // 兑换码：读 a.campaignCodes 并给复制按钮（不可恢复资产，必须可复制）
    expect(body).toContain('a.campaignCodes')
    expect(body).toContain('兑换码')
    expect(body).toContain('copyText(')
    // 模型级冷却：读 a.modelCooldowns 并显示模型名 + 剩余秒数
    expect(body).toContain('a.modelCooldowns')
    expect(body).toContain('模型限流')
  })
})

/**
 * DeepSeek App（token 注入型）面板：上游硬卡密码登录，凭据只能从浏览器取一次。
 * 面板必须把「怎么取 token」讲清楚，否则这个 provider 无法被使用。
 */
function deepseekProvider(): Provider {
  return {
    id: 'deepseek-app',
    name: 'DeepSeek App',
    baseUrl: 'https://chat.deepseek.com',
    apiType: 'openai',
    apiKeys: [],
    models: [{ id: 'deepseek-flash', enabled: true }],
    enabled: true,
    createdAt: 'a',
    updatedAt: 'a',
  }
}

describe('DeepSeek App token 注入面板', () => {
  it('为 deepseek-app 渲染面板，且把取 token 的四步写进界面', async () => {
    const html = await render([deepseekProvider()])
    expect(html).toContain('id="ds-fs-deepseek-app"')
    // 四步指引的要点必须在页面上（少一步用户就取不到凭据）
    expect(html).toContain('Local Storage')
    expect(html).toContain('userToken')
    expect(html).toContain('deepseek-device-id:chat')
    // 按钮绑定
    expect(html).toContain("deepseekTokenAdd('deepseek-app')")
    expect(html).toContain("deepseekTokenList('deepseek-app')")
    // 列表容器（展开时自动加载依赖它）
    expect(html).toContain('id="ds-list-deepseek-app"')
  })

  it('客户端函数与展开自动加载钩子都在脚本里', async () => {
    const js = inlineScripts(await render([deepseekProvider()])).join('\n')
    for (const fn of ['deepseekTokenList', 'deepseekTokenAdd', 'deepseekTokenVerify', 'deepseekTokenRemove']) {
      expect(js).toContain(`function ${fn}`)
    }
    expect(js).toContain("document.getElementById('ds-list-' + id)")
    // 面板走的是管理接口，不能拼错路径
    expect(js).toContain("'/admin/api/deepseek/' + encodeURIComponent(id) + '/tokens'")
    expect(js).toContain("'/tokens/verify'")
    expect(js).toContain("'/tokens/remove'")
  })

  it('含 DeepSeek 提供商时内联脚本仍能通过 JS 解析（\\\' 转义铁律）', async () => {
    const html = await render([deepseekProvider(), traeProvider()])
    const scripts = inlineScripts(html)
    expect(scripts.length).toBeGreaterThan(0)
    for (let i = 0; i < scripts.length; i++) {
      expect(() => new Function(scripts[i]), `内联 script #${i} 语法错误`).not.toThrow()
    }
  })

  it('非 DeepSeek 提供商不渲染该面板（不误伤别的 provider）', async () => {
    const html = await render([{
      id: 'plain', name: 'plain', baseUrl: 'https://example.com/v1', apiType: 'openai',
      apiKeys: [], models: [{ id: 'm1', enabled: true }], enabled: true, createdAt: 'a', updatedAt: 'a',
    }])
    expect(html).not.toContain('id="ds-fs-plain"')
    // 但函数仍在脚本里（共享脚本），语法必须合法
    for (const s of inlineScripts(html)) expect(() => new Function(s)).not.toThrow()
  })

  it('渲染「默认关闭深度思考」开关，且说明优先级', async () => {
    const html = await render([deepseekProvider()])
    expect(html).toContain('id="ds-thinkoff-deepseek-app"')
    expect(html).toContain('默认关闭深度思考')
    // 优先级必须写在界面上：否则用户勾了之后不知道个别请求还能开回来
    expect(html).toContain('客户端显式声明')
  })

  it('开关状态回显已保存的值（勾上后刷新仍是勾上）', async () => {
    const on = await render([{ ...deepseekProvider(), deepseekThinkingOff: true } as Provider])
    expect(on).toMatch(/id="ds-thinkoff-deepseek-app"[^>]*checked/)
    const off = await render([deepseekProvider()])
    expect(off).not.toMatch(/id="ds-thinkoff-deepseek-app"[^>]*checked/)
  })

  it('保存时把开关值发给后端（否则勾选丢失）', async () => {
    const js = inlineScripts(await render([deepseekProvider()])).join('\n')
    expect(js).toContain("document.getElementById('ds-thinkoff-' + id)")
    expect(js).toContain('deepseekThinkingOff')
  })

  /**
   * 处罚 park 的面板呈现。
   *
   * 为什么必须渲染：被封禁的 token 是**永久**停用，只有人工能解除。如果界面不显示
   * 「已封禁」和「解除停用」按钮，用户看到的只是「请求一直失败」，没有任何出路提示。
   */
  it('池列表渲染处罚状态与「解除停用」按钮（封禁只能人工解除）', async () => {
    const js = inlineScripts(await render([deepseekProvider()])).join('\n')
    expect(js).toContain('function deepseekTokenUnpark')
    expect(js).toContain("'/tokens/unpark'")
    expect(js).toContain('解除停用')
    // 三种处罚要分别显示成中文，而不是把 kind 原样吐出来
    expect(js).toContain('已封禁')
    expect(js).toContain('已禁言')
    expect(js).toContain('设备风险')
    // 永久 park 必须明确说「永久」，否则用户会等一个永远不来的解禁
    expect(js).toContain('永久')
    // 只有 park 的条目才出现解除按钮
    expect(js).toContain('t.parked ?')
  })

  /**
   * 池账号的人工禁用/启用（2026-10-18 新增：WorkBuddy 国内/国际 + Qoder + TRAE）。
   *
   * 为什么必须渲染：账号被自动判死后原本只能「移除 + 重新登录」，用户没有单账号止损/放回
   * 的手段。这里断言到端点字符串，避免按钮画出来却没接线（点下去永远没反应）。
   */
  it('池列表渲染人工「禁用/启用」按钮并接上 toggle 端点', async () => {
    const js = inlineScripts(await render([deepseekProvider()])).join('\n')
    expect(js).toContain('function poolToggleBtn')
    expect(js).toContain('function oauthPoolToggle')
    expect(js).toContain("'/pool/toggle'")
    expect(js).toContain('function traeToggleAccount')
    expect(js).toContain("'/account/toggle'")
    // 人工停用的显示态与自动判死分开，否则用户分不清「我停的」和「被判死的」
    expect(js).toContain('已停用')
  })

  /**
   * 按钮画出来 ≠ 能点：onclick 里的函数名必须与已定义的函数逐字相同。
   *
   * 2026-10-18 事故：WorkBuddy 行调用 poolToggleBtn('oauthPool', ...) 少写了 Toggle 后缀，
   * 按钮渲染正常，点击才在浏览器里抛 `oauthPool is not defined` —— 上面的字符串断言
   * 只查「函数存在」和「端点存在」，恰好漏掉这种调用点写错。这里直接校验每个调用点的实参。
   */
  it('禁用/启用按钮的 onclick 指向真实存在的函数（写错只会点击时炸）', async () => {
    const js = inlineScripts(await render([deepseekProvider()])).join('\n')
    const targets = Array.from(js.matchAll(/poolToggleBtn\('([^']+)'/g)).map(function (m) { return m[1] })
    expect(targets.length).toBeGreaterThan(0)
    for (const fn of targets) {
      expect(js, 'poolToggleBtn 传入的函数名必须已定义：' + fn).toContain('function ' + fn + '(')
    }
  })

  it('池摘要里显示「已停用」计数与 park 提示', async () => {
    const js = inlineScripts(await render([deepseekProvider()])).join('\n')
    expect(js).toContain('已停用')
    expect(js).toContain('sum.parked')
  })

  it('面板说明里讲清「自动停用」机制与封禁需人工解除', async () => {
    const html = await render([deepseekProvider()])
    expect(html).toContain('禁言/封禁/判设备风险')
    expect(html).toContain('解除停用')
  })
})

/**
 * 「厂商预设」下拉里必须有 deepseek-app。
 *
 * 事故背景（2026-09-30 线上）：deepseek-app 的 token 注入面板只在**已存在的**提供商
 * 详情页渲染，而它当时没被加进 PROVIDER_PRESETS —— 于是「添加提供商」界面上根本没有
 * 这个入口，用户无从创建，功能等于不可用。这类「模块齐了但入口没接」的缺口不会被
 * 类型检查发现，只能由断言下拉内容来兜住。
 */
describe('厂商预设下拉必须包含 deepseek-app（添加入口不可缺失）', () => {
  it('SSR 下拉里出现 DeepSeek App 选项', async () => {
    const html = await render([deepseekProvider()])
    // 预设 select 的 option 由 PROVIDER_PRESETS 渲染，value 用预设键名
    expect(html).toContain('<option value="deepseek-app">')
    expect(html).toContain('DeepSeek App')
  })

  it('预置了唯一的模型 deepseek-flash，避免用户手填错 ID', async () => {
    const js = inlineScripts(await render([deepseekProvider()])).join('\n')
    // 预设数据注入到客户端脚本，供 applyProviderPreset 消费
    expect(js).toContain('"deepseek-app"')
    expect(js).toContain('deepseek-flash')
    // 选中预设后要给出「创建后去详情页注入 token」的提示，而不是让 Key 留空无解释
    expect(js).toContain('function applyDeepseekKeyHint')
  })

  it('选中预设后填好 ID / 地址，创建时无需手填', async () => {
    const js = inlineScripts(await render([deepseekProvider()])).join('\n')
    // baseUrl 必须落在 isDeepseekAppProviderUI / isDeepseekAppProvider 的判定域内
    expect(js).toContain('https://chat.deepseek.com')
  })
})

/**
 * 概览顶部「3 天内到期积分」明细卡（替代原「已配置 / 存储 Cloudflare KV」展示格）。
 *
 * 为什么直接跑客户端代码：这块是**异步渲染**的——服务端只给空容器，行由
 * loadOverviewKpi 拉 /admin/api/overview 后写进去。语法检查与「函数存在」断言都看不出
 * 「接口字段名写错 / 容器 id 对不上 / 空态没兜底」这类错，而那正是用户唯一能看见的部分。
 */
describe('概览「3 天内到期积分」明细卡（DOM 替身驱动客户端渲染）', () => {
  /** 抠出 loadOverviewKpi IIFE，注入 document/fetch 替身跑一遍，返回被写入的元素。 */
  async function runKpi(payload: unknown) {
    const js = inlineScripts(await render([traeProvider()])).join('\n')
    const m = js.match(/;\(async function loadOverviewKpi\(\) \{[\s\S]*?\n\}\)\(\)/)
    if (!m) throw new Error('未找到 loadOverviewKpi：概览 KPI 客户端脚本被删除或改名了？')
    const els: Record<string, any> = {
      'overview-kpi': { innerHTML: '' },
      'overview-expiring': { innerHTML: '', hidden: true, title: '' },
    }
    const documentStub = { getElementById: (id: string) => els[id] ?? null }
    const fetchStub = () => Promise.resolve({ json: async () => payload })
    const factory = new Function(
      'document', 'fetch', 'escapeHtml',
      m[0] + '\nreturn new Promise(function (res) { setTimeout(res, 0) })'
    )
    await factory(documentStub, fetchStub, (s: unknown) => String(s == null ? '' : s))
    return els
  }

  const data = (expiring: unknown) => ({
    success: true,
    data: {
      checkin: { checkedIn: 2, totalAccounts: 2 },
      workbuddy: { remain: 8151, size: 18747, accounts: 2 },
      qoder: { remain: 895, size: 1300, accounts: 2 },
      trae: { remain: 187, size: 1199, accounts: 2, soloRemain: 107, workRemain: 80 },
      expiring,
    },
  })

  it('每个渠道一行：渠道名 + 额度 + 到期倒计时，且容器从 hidden 转可见', async () => {
    const soon = Date.now() + 3 * 24 * 60 * 60 * 1000
    const els = await runKpi(data({
      windowDays: 7, total: 170, soonestAt: soon,
      channels: [
        { key: 'trae-work', label: 'TRAE Work', amount: 20, soonestAt: Date.now() + 24 * 60 * 60 * 1000, packs: 1, dataAt: Date.now() - 90 * 60 * 1000 },
        { key: 'workbuddy', label: 'WorkBuddy', amount: 150, soonestAt: soon, packs: 2, dataAt: Date.now() - 3 * 24 * 60 * 60 * 1000 },
      ],
    }))
    const html = els['overview-expiring'].innerHTML
    expect(els['overview-expiring'].hidden).toBe(false)
    // 两个渠道都要列出来（用户要的就是「这几个渠道的都列出来」）
    expect(html).toContain('TRAE Work')
    expect(html).toContain('WorkBuddy')
    expect(html).toContain('150')
    expect(html).toContain('20')
    // 倒计时按自然日向上取整
    expect(html).toContain('1 天后')
    expect(html).toContain('3 天后')
    // 表头给出跨渠道合计与最早到期
    expect(html).toContain('3 天内到期')
    expect(html).toContain('共 2 个渠道')
    expect(html).toContain('合计 170')
  })

  /**
   * 数据时点标注。这个数字来自上次签到/积分探测的快照，标不出来就会被当成实时值——
   * 用户会以为「刚才看过是 150，现在还是 150」，而实际可能是两天前的读数。
   */
  it('每行标出数据时点（相对时间 + 绝对时间 tooltip），未探测过则明说「未知」', async () => {
    const els = await runKpi(data({
      windowDays: 7, total: 170, soonestAt: Date.now() + 3 * 24 * 60 * 60 * 1000,
      channels: [
        { key: 'workbuddy', label: 'WorkBuddy', amount: 150, soonestAt: Date.now() + 3 * 24 * 60 * 60 * 1000, packs: 2, dataAt: Date.now() - 90 * 60 * 1000 },
        { key: 'trae-solo', label: 'TRAE SOLO', amount: 20, soonestAt: Date.now() + 2 * 24 * 60 * 60 * 1000, packs: 1, dataAt: Date.now() - 3 * 24 * 60 * 60 * 1000 },
        { key: 'qoder', label: 'QoderWork', amount: 5, soonestAt: Date.now() + 4 * 24 * 60 * 60 * 1000, packs: 1, dataAt: null },
      ],
    }))
    const html = els['overview-expiring'].innerHTML
    expect(html).toContain('数据 1 小时前')
    expect(html).toContain('数据 3 天前')
    // 没有时点不能沉默：沉默会让人以为它是新鲜的
    expect(html).toContain('数据时点未知')
    // tooltip 给绝对值（只给「3 天前」看不出到底是哪天探的）
    expect(html).toMatch(/title="数据时点：[^"]+"/)
  })

  it('窗口内没有到期积分：卡片保留并说明「暂无」（不能整块消失，否则分不清是坏了还是没数据）', async () => {
    const els = await runKpi(data({ windowDays: 7, total: 0, soonestAt: null, channels: [] }))
    const html = els['overview-expiring'].innerHTML
    expect(els['overview-expiring'].hidden).toBe(false)
    expect(html).toContain('3 天内到期')
    expect(html).toContain('暂无')
    expect(html).not.toContain('admin-expiring__row')
  })

  it('额度卡的容器不被这次改动破坏（同一份响应仍渲染 4 张卡）', async () => {
    const els = await runKpi(data({ windowDays: 7, total: 0, soonestAt: null, channels: [] }))
    const html = els['overview-kpi'].innerHTML
    expect(html).toContain('WorkBuddy 可用额度')
    expect(html).toContain('QoderWork 可用额度')
    expect(html).toContain('TRAE 可用额度')
    expect(html).toContain('今日签到')
  })

  it('静态 HTML 里已删除「已配置 / 存储 / Cloudflare KV」展示格，改挂到期容器', async () => {
    const html = await render([traeProvider()])
    expect(html).toContain('id="overview-expiring"')
    expect(html).not.toContain('<p>存储</p>')
    expect(html).not.toContain('>Cloudflare KV<')
    // 样式必须在同一份页面 CSS 里（否则明细行会挤成一行文本）
    expect(html).toMatch(/\.admin-expiring__row[^{]*\{[^}]*grid-template-columns/)
  })
})

/**
 * 账号池「首选账号」：三个池（WorkBuddy / Qoder / TRAE）共用同一份下拉与保存实现，
 * 且「自动挑选」的文案必须写出真实规则（3 天内到期的积分优先）。
 *
 * 为什么要盯文案：TRAE 面板曾经写「自动挑选（按可用积分）」，而实际挑号是两段式
 * ——读文案的人会以为网关只比积分高低，从而得出「这个池不救快过期的额度」的错误结论。
 */
describe('账号池「首选账号」：三个池同一交互与文案', () => {
  /** 从一个顶层 function 定义切到下一个顶层 function（不依赖大括号配对，避免被嵌套块截断）。 */
  function fnBody(js: string, name: string): string {
    const start = js.indexOf('function ' + name + '(')
    expect(start, `未找到 function ${name}：函数被删除或改名了？`).toBeGreaterThanOrEqual(0)
    const rest = js.slice(start)
    const next = rest.indexOf('\nfunction ')
    return next < 0 ? rest : rest.slice(0, next)
  }

  const qoderProviderUi = () => ({
    ...traeProvider(), id: 'qoder', name: 'QoderWork', authType: 'oauth-device', oauth: { flowType: 'qoder' },
  } as Provider)

  it('Qoder 池渲染首选账号下拉，并把它接到该池自己的保存与重取上', async () => {
    const js = inlineScripts(await render([qoderProviderUi()])).join('\n')
    const body = fnBody(js, 'renderQoderPoolAccounts')
    expect(body).toContain("preferBarHtml('qdp', id, preferOpts, 'qoderPoolSetPrefer')")
    // 状态接口回显的首选值必须传进渲染函数，否则下拉框永远显示「自动挑选」
    expect(js).toContain("renderQoderPoolAccounts(id, pool, ciByUid, ciAccounts, (d.data && d.data.preferUid) || '')")
    // 面板静态说明也要提到这个入口（否则用户不知道存在）
    const html = await render([qoderProviderUi()])
    expect(html).toContain('「首选账号」可按 uid 固定使用某个账号')
    expect(html).toContain('X-Qoder-Account')
  })

  it('三个池都走共享实现，自动挑选文案统一写明「3 天内到期的积分优先」', async () => {
    const js = inlineScripts(await render([traeProvider(), qoderProviderUi()])).join('\n')
    for (const prefix of ['wbp', 'qdp', 'trae']) {
      expect(js, `${prefix} 池没有接上共享的首选账号控件`).toContain(`preferBarHtml('${prefix}'`)
    }
    // 天数由窗口常量派生（Math.round(WB_EXPIRY_WINDOW_MS / 86400000)），故断言拼接形态而非字面量
    expect(js).toContain("自动挑选（' + Math.round(WB_EXPIRY_WINDOW_MS / 86400000) + ' 天内到期的积分优先）")
    // 旧的误导文案不得残留（与实际的两段式挑号不符）
    expect(js).not.toContain('自动挑选（按可用积分）')
    // tooltip 要讲清「指定压过自动」与「自动时窗口内优先」两件事
    expect(js).toContain("留空 = 自动挑选：池内有 ' + Math.round(WB_EXPIRY_WINDOW_MS / 86400000) + ' 天内到期且仍有剩余的积分时只在其中挑")
  })

  it('保存后按服务端结果回显，并各自重取自己的池（三个 reload 都要传对）', async () => {
    const js = inlineScripts(await render([traeProvider(), qoderProviderUi()])).join('\n')
    expect(js).toContain('reload: oauthPoolStatus')
    expect(js).toContain('reload: qoderPoolStatus')
    expect(js).toContain('reload: traeStatus')
    // 三处 save 不能各写一遍 fetch：共享实现只出现一次
    expect((js.match(/function poolSetPrefer\(/g) || []).length).toBe(1)
    expect(js).toContain("opts.prefix + '-prefer-' + id")
  })

  it('TRAE 面板说明写明双通道各自按自己的包判到期（不混用）', async () => {
    const html = await render([traeProvider()])
    expect(html).toContain('两个通道各自按「3 天内到期且有剩余的权益包」优先')
    expect(html).toContain('SOLO 只看通用包、Work 只看 Work 包')
  })
})