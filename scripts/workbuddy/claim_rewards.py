#!/usr/bin/env python3
"""claim_rewards —— WorkBuddy / CodeBuddy「活动补偿 + 新手礼包」批量领取（billing 域）

用途：把「DeepSeek 模型服务异常额外补偿 500 积分」这类**运营活动补偿**、以及一次性
新手礼包，在账号池上批量领取。服务端幂等：已领过返回业务错误，不会重复发放。

============================================================
端点与依据（2026-10-16 本机未鉴权路由探测 + 两处独立实现交叉确认）
============================================================
  领取活动补偿  POST {billing}/billing/meter/claim-compensation   body {}  → data.credit
  领取新手礼包  POST {billing}/billing/meter/claim-gift           body {}  → data.credit

  ⚠️ 关键：路径**不带 /v2 前缀**。带前缀的 /v2/billing/meter/claim-compensation
     实测返回 404 {"error_msg":"404 Route Not Found"}（APISIX 网关）。

  路由探测原始结果（无 token、空 body POST，只看路由是否存在）：
    https://www.codebuddy.cn/billing/meter/claim-compensation   → 401（openresty/apisix，路由存在）
    https://www.workbuddy.cn/billing/meter/claim-compensation   → 401（同响应，双域同路由）
    https://www.codebuddy.cn/billing/meter/claim-gift           → 401
    https://www.codebuddy.cn/v2/billing/meter/claim-compensation → 404 Route Not Found

  实现来源（互相独立、口径一致）：
    1. linguo2625469/workbuddy2api-panel · internal/upstream/blackcat.go
         ClaimCompensation/ClaimGift → c.billingJSON(...) → billingBase = https://www.codebuddy.cn
         同文件/flake 记录：企业号返回 400 code 10001「企业账号不支持该操作」
    2. L0NE-6/WorkBuddy-Daily · workbuddy_daily.py · t_gift_compensation()
         BASE = https://www.workbuddy.cn，同样 POST /billing/meter/claim-compensation {}，
         成功取 r["data"]["credit"]，注释为「礼包(每号一次) + 补偿领取(活动开启时)」

  请求头（两处实现的交集 + 本仓既有约定）：
    Authorization: Bearer <access_token>
    X-User-Id: <uid>            X-Domain: <账号 domain，缺省按 host 推导>
    X-CodeBuddy-Request: 1      Origin / Referer: <host>
    Accept / Content-Type: application/json
    User-Agent: WorkBuddy/<ver>（billing/checkin/banner 白名单类用单段 UA）

============================================================
用法
============================================================
  # 只探测路由是否还在（不需要 token、不发写请求）
  python scripts/workbuddy/claim_rewards.py --probe

  # 只读盘点：列出会领哪些账号、将发什么请求（默认 dry-run）
  python scripts/workbuddy/claim_rewards.py ALL

  # 真实领取「活动补偿」
  python scripts/workbuddy/claim_rewards.py ALL --yes

  # 同时补领一次性新手礼包
  python scripts/workbuddy/claim_rewards.py ALL --yes --gift

  # 单账号（uid 前缀 / 指定 json / 环境变量）
  python scripts/workbuddy/claim_rewards.py wb_user_123 --yes
  python scripts/workbuddy/claim_rewards.py WORKBUDDY_TOKEN=env --yes

============================================================
边界与风险
============================================================
  - 补偿能否领取由**服务端活动状态**决定：活动未开 / 已领过 → 业务 code != 0，
    脚本原样打印 code 与 msg，不重试、不伪造。
  - 企业版账号无个人计费权益：上游 400 code 10001，脚本标注「企业号不支持」。
  - 写动作默认 dry-run，必须显式 --yes 才真实 POST；账号间默认间隔 1.5s。
  - 本脚本不查询余额（额度口径见网关面板）；领取结果以响应 data.credit 为准。
"""
import argparse
import glob
import json
import os
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import task_common as tc  # 复用 load_auth / AUTHS（头不同源，故不复用 tc._headers）

try:                      # Windows 控制台默认 GBK，中文报告会乱码
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:         # noqa: BLE001
    pass

# ---- 常量 -----------------------------------------------------------------
HOST_CN = "https://www.codebuddy.cn"        # billing 域主 host（对齐 panel billingBase）
HOST_CN_ALT = "https://www.workbuddy.cn"    # 备用 host（实测同路由）
HOST_GLOBAL = "https://www.workbuddy.ai"    # 国际版 billing 域

PATHS = {
    "compensation": "/billing/meter/claim-compensation",
    "gift": "/billing/meter/claim-gift",
}

CLIENT_UA = "WorkBuddy/5.5.6"   # billing 白名单类单段 UA
BODY = {}                        # 实测：两处实现均发空 JSON 对象

# 「已领取」类业务响应关键词（服务端文案不定，故按语义兜底归类）
ALREADY_HINTS = ("已领", "已经领", "重复", "领取过", "already", "duplicate")

# 备注：上游 10001 是**通用业务拒绝码**（实测：已领过「每人限领一次，您已领取过无法重复领取」，
# 企业号「企业账号不支持该操作」，签到幂等「今天已签到」都用它），故判定一律按 msg 语义。
REJECTED_BY_MESSAGE = ("企业", "enterprise")


def build_headers(auth, host):
    """billing 域请求头：Bearer + X-User-Id + X-Domain + X-CodeBuddy-Request。"""
    h = {
        "Authorization": "Bearer " + auth["token"],
        "Accept": "application/json",
        "Content-Type": "application/json",
        "X-CodeBuddy-Request": "1",
        "Origin": host,
        "Referer": host + "/",
        "User-Agent": CLIENT_UA,
    }
    if auth.get("uid"):
        h["X-User-Id"] = auth["uid"]
    domain = auth.get("domain") or ""
    if not domain:
        if host.endswith("workbuddy.ai"):
            domain = "workbuddy.ai"
        elif host.endswith("workbuddy.cn"):
            domain = "workbuddy.cn"
        else:
            domain = "codebuddy.cn"
    h["X-Domain"] = domain
    return h


def post_json(url, headers, body, timeout=20):
    """POST 并尽力解 JSON；返回 (status, dict|None, raw_text)。网络异常 status=-1。"""
    data = json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            text = r.read().decode("utf-8", "replace")
            return r.status, _loads(text), text
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        return e.code, _loads(text), text
    except Exception as e:                                    # noqa: BLE001
        return -1, None, repr(e)


def _loads(text):
    try:
        obj = json.loads(text)
        return obj if isinstance(obj, dict) else None
    except Exception:                                         # noqa: BLE001
        return None


def classify(status, payload, text):
    """把一次领取响应归一为 (结果, 说明, 原始片段)。

    结果 ∈ OK（code=0 成功发放）/ ALREADY（已领过，幂等拒绝）/ REJECT（其他业务拒绝）/ FAIL。
    注意：上游 10001 是**通用业务拒绝码**（已领过、企业号不支持、参数错都可能用它），
    故必须先看 msg 语义再下结论，不能见到 10001 就归为企业号。
    """
    code = payload.get("code") if payload else None
    msg = str((payload or {}).get("msg") or (payload or {}).get("message") or "")
    data = (payload or {}).get("data")
    snippet = json.dumps(data, ensure_ascii=False)[:200] if data else (text or "")[:120]

    if status == 200 and code == 0:
        credit = (data or {}).get("credit") if isinstance(data, dict) else None
        if credit is not None:
            return "OK", "领取成功：+%s 积分" % credit, snippet
        extra = ("，msg=%s" % msg) if msg else ""
        return "OK", "领取成功（该接口未回传 credit；以服务端已记录为准）" + extra, snippet

    if status in (401, 403):
        return "FAIL", "鉴权失效（token 过期/无权限）：http %s" % status, snippet

    low = msg.lower()
    if any(h in msg or h.lower() in low for h in ALREADY_HINTS):
        return "ALREADY", "已领取过（幂等拒绝）：code %s %s" % (code, msg), snippet
    if any(k in msg or k.lower() in low for k in REJECTED_BY_MESSAGE):
        return "REJECT", "企业号不支持该操作：code %s %s" % (code, msg), snippet
    if code is not None:
        return "REJECT", "业务拒绝：code %s %s" % (code, msg or "—"), snippet
    if status == 404:
        return "FAIL", "路由不存在（http 404）：%s" % text[:80], snippet
    return "FAIL", "http %s：%s" % (status, (text or "")[:120]), snippet


def probe():
    """无鉴权路由探测：401 = 路由存在（需鉴权），404 = 路径不存在。只读，不写数据。"""
    print("== 路由探测（无 token、空 body；401 = 路由存在，404 = 不存在）==")
    for host in (HOST_CN, HOST_CN_ALT):
        for name, path in PATHS.items():
            url = host + path
            st, payload, text = post_json(url, {"Content-Type": "application/json",
                                                "User-Agent": CLIENT_UA}, BODY)
            verdict = {401: "存在（需鉴权）", 403: "存在（被拒）",
                       404: "不存在", 200: "存在（未鉴权即通，异常）"}.get(st, "未知")
            print("  %-4s %-28s %s" % (st, verdict, url))
    print("  提示：带 /v2 前缀的形态实测 404 Route Not Found，勿加前缀。")


def normalize(obj, source):
    """把一条账号对象归一为 {token, uid, domain, nick, file}（兼容三种既有格式）。

    与 task_common.load_auth 的取值口径一致，但额外支持**列表型凭证文件**
    （如网关导出的 auths/workbuddy-accounts.json：一个 JSON 数组装多账号）。
    """
    if "auth" in obj and isinstance(obj["auth"], dict):
        a, acc = obj["auth"], obj.get("account") or {}
        token = a.get("accessToken") or a.get("access_token") or ""
        uid = acc.get("uid") or a.get("uid") or obj.get("uid") or ""
        nick = acc.get("nickname") or obj.get("nickname") or ""
    elif "token" in obj and isinstance(obj["token"], dict):
        t = obj["token"]
        token = t.get("access_token") or t.get("accessToken") or ""
        uid = obj.get("uid") or t.get("uid") or ""
        nick = obj.get("nickname") or ""
    else:
        token = obj.get("access_token") or obj.get("accessToken") or obj.get("token") or ""
        uid = obj.get("uid") or ""
        nick = obj.get("nickname") or ""
    token, uid = str(token or ""), str(uid or "")
    if not token:
        raise ValueError("无 access_token")
    claims = tc._parse_jwt(token)                      # noqa: SLF001（复用同目录既有解析）
    uid = uid or claims.get("uid") or claims.get("sub") or "unknown_user"
    domain = str(obj.get("domain") or claims.get("domain") or "")
    return {"token": token, "uid": uid, "domain": domain, "nick": nick or uid, "file": source}


def accounts_from_file(path):
    """读一个凭证文件，返回 [(auth_dict, 显示标签), ...]。

    文件内容既可以是单个 JSON 对象，也可以是 JSON 数组（网关导出的多账号池）。
    单条解析失败只跳过该条，不影响其余账号。
    """
    base = os.path.basename(path)
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    items = data if isinstance(data, list) else [data]
    out = []
    for i, obj in enumerate(items):
        if not isinstance(obj, dict):
            continue
        try:
            auth = normalize(obj, base)
        except Exception as e:                                  # noqa: BLE001
            print("[SKIP] %s[%d]: %s" % (base, i, e))
            continue
        out.append((auth, base if len(items) == 1 else "%s#%d" % (base, i + 1)))
    return out


def iter_accounts(who):
    """把 CLI 的 who 展开为 [(auth_dict, 显示标签), ...]。

    ALL → auths/ 下 workbuddy-*.json（优先）与其余 *.json；
    否则按「凭证文件路径 / uid 前缀 / env（WORKBUDDY_TOKEN）」交给 tc.load_auth 语义解析。
    """
    if who != "ALL":
        p = who
        if not os.path.isabs(p) and not os.path.exists(p):
            cand = os.path.join(tc.AUTHS, p)
            if os.path.exists(cand):
                p = cand
        if os.path.isfile(p):
            out = accounts_from_file(p)
            if not out:
                raise SystemExit("凭证文件 %s 里没有可用账号。" % p)
            return out
        return [(tc.load_auth(who), who)]

    files = sorted(set(glob.glob(os.path.join(tc.AUTHS, "workbuddy-*.json"))
                       + glob.glob(os.path.join(tc.AUTHS, "*.json"))))
    if not files:
        raise SystemExit("未找到任何凭证：%s 为空。\n"
                         "请按 scripts/workbuddy/README.md 的三种方式之一配置"
                         "（凭证文件 / WORKBUDDY_TOKEN 环境变量 / 单账号 json 路径）。" % tc.AUTHS)

    out = []
    for path in files:
        try:
            out.extend(accounts_from_file(path))
        except Exception as e:                                  # noqa: BLE001
            print("[SKIP] %s: 无法解析 JSON（%s）" % (os.path.basename(path), e))
    if not out:
        raise SystemExit("凭证目录 %s 里没有可用账号。" % tc.AUTHS)
    return out


def run(args):
    kinds = ["gift", "compensation"] if args.gift else [args.only]
    host = args.host or (HOST_GLOBAL if args.global_realm else HOST_CN)

    tally = {"OK": 0, "ALREADY": 0, "REJECT": 0, "FAIL": 0}
    for idx, (auth, label) in enumerate(iter_accounts(args.who)):
        if idx:
            time.sleep(max(args.gap, 0))
        print("-- %s（%s）uid=%s" % (label, auth["nick"], auth["uid"]))
        for kind in kinds:
            url = host + PATHS[kind]
            tag = "补偿" if kind == "compensation" else "礼包"
            if not args.yes:
                print("   [DRY] %s → POST %s  body={}  " % (tag, url))
                print("         headers: Authorization=Bearer %s... X-User-Id=%s X-Domain=%s"
                      % (auth["token"][:8], auth["uid"], build_headers(auth, host)["X-Domain"]))
                continue
            st, payload, text = post_json(url, build_headers(auth, host), BODY)
            result, note, raw = classify(st, payload, text)
            tally[result] += 1
            print("   [%s] %s: %s" % (result, tag, note))
            if raw:
                print("         raw: %s" % raw)
            if result == "FAIL" and st >= 500:
                time.sleep(2)
                st, payload, text = post_json(url, build_headers(auth, host), BODY)
                result, note, raw = classify(st, payload, text)
                tally["FAIL"] -= 1
                if result != "FAIL":
                    tally[result] += 1
                print("   [%s] %s（5xx 重试一次）: %s" % (result, tag, note))
    if args.yes:
        print("\n汇总：成功 %d · 已领过 %d · 被拒 %d · 失败 %d"
              % (tally["OK"], tally["ALREADY"], tally["REJECT"], tally["FAIL"]))
    else:
        print("\n以上为 dry-run（未发出任何写请求）。确认无误后追加 --yes 正式执行。")


def main():
    ap = argparse.ArgumentParser(description="WorkBuddy/CodeBuddy 活动补偿与新手礼包领取")
    ap.add_argument("who", nargs="?", default="ALL",
                    help="uid 前缀 / 凭证 json 路径 / ALL（auths 目录全量）/ env（读 WORKBUDDY_TOKEN）")
    ap.add_argument("--yes", action="store_true", help="真实 POST（缺省 dry-run，只打印将发的请求）")
    ap.add_argument("--probe", action="store_true", help="无鉴权路由探测，然后退出")
    ap.add_argument("--gift", action="store_true", help="同时领取一次性新手礼包 claim-gift")
    ap.add_argument("--only", choices=sorted(PATHS), default="compensation",
                    help="只领某一项（默认 compensation = 活动补偿）")
    ap.add_argument("--host", default="", help="覆盖 billing host（默认 %s）" % HOST_CN)
    ap.add_argument("--global-realm", action="store_true",
                    help="国际版账号：改用 %s" % HOST_GLOBAL)
    ap.add_argument("--gap", type=float, default=1.5, help="账号间隔秒数（默认 1.5）")
    args = ap.parse_args()

    if args.probe:
        probe()
        return
    run(args)


if __name__ == "__main__":
    main()
