#!/usr/bin/env python3
"""에이전트 채팅방 '브라우저 보관함(localStorage)' 동작 확인.

이 환경에는 브라우저(Chromium)가 없어서, 실제 `app.js` 를 JS 엔진(quickjs)에 그대로 올리고
DOM·localStorage·fetch 만 최소로 흉내 내어 앱 코드를 실제로 돌린다(앱 코드는 손대지 않는다).

확인 항목
1. 보관본이 있는데 서버 피드가 [] (Render /tmp 초기화 흉내) → 지난 회의가 그대로 보인다 + ack 안 보냄.
2. 서버가 같은 id 를 돌려주면 중복 없이 한 번만, 표시는 서버 값(최신).
3. 정리 → 화면만 접히고 보관본은 그대로(cleared_at 만 기록) · 새로고침해도 되돌리기 가능.
4. 되돌리기 → 보관본 그대로 다시 보인다.
5. 보관 상한 200건.
6. 미리보기(?preview=1)는 샘플 대화를 보관하지 않는다.
7. 서버 오류(500)에도 보관본은 화면에 남는다.

사용:
  python3 scripts/archive_check.py      # 전제: pip install quickjs
비밀값·실제 계정은 쓰지 않는다(모두 가짜 값).
"""

from __future__ import annotations

import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]  # projects/ai-office-web
APP_JS = (ROOT / "app.js").read_text(encoding="utf-8")
EMAIL = "test@example.com"
KEY = f"aiOffice.chatHistory.v1:{EMAIL}"

HARNESS = r"""
(function () {
  function makeStorage() {
    var data = {};
    return {
      get length() { return Object.keys(data).length; },
      key: function (i) { return Object.keys(data)[i] || null; },
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
      setItem: function (k, v) { data[k] = String(v); },
      removeItem: function (k) { delete data[k]; },
      clear: function () { Object.keys(data).forEach(function (k) { delete data[k]; }); },
    };
  }

  function URLSearchParams(search) {
    this._m = {};
    String(search || "").replace(/^\?/, "").split("&").forEach(function (part) {
      if (!part) return;
      var i = part.indexOf("=");
      var k = i < 0 ? part : part.slice(0, i);
      var v = i < 0 ? "" : part.slice(i + 1);
      this._m[decodeURIComponent(k)] = decodeURIComponent(v);
    }, this);
  }
  URLSearchParams.prototype.get = function (k) {
    return Object.prototype.hasOwnProperty.call(this._m, k) ? this._m[k] : null;
  };

  function makeClassList(el) {
    function tokens() { return el.className ? String(el.className).split(/\s+/).filter(Boolean) : []; }
    function write(list) { el.className = list.join(" "); }
    var api = {
      add: function () {
        Array.prototype.forEach.call(arguments, function (n) {
          var t = tokens();
          if (n && t.indexOf(n) < 0) { t.push(n); write(t); }
        });
      },
      remove: function () {
        var names = Array.prototype.slice.call(arguments);
        write(tokens().filter(function (n) { return names.indexOf(n) < 0; }));
      },
      contains: function (n) { return tokens().indexOf(n) >= 0; },
      toggle: function (n, force) {
        var has = tokens().indexOf(n) >= 0;
        var want = force === undefined ? !has : Boolean(force);
        if (want && !has) api.add(n);
        else if (!want && has) api.remove(n);
        return want;
      },
    };
    return api;
  }

  function Element(tag) {
    this.tagName = String(tag || "div").toUpperCase();
    this.id = "";
    this.className = "";
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
    this.disabled = false;
    this.value = "";
    this.placeholder = "";
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 400;
    this._text = "";
    this.classList = makeClassList(this);
  }
  Element.prototype.appendChild = function (child) { child.parentNode = this; this.children.push(child); return child; };
  Element.prototype.setAttribute = function (k, v) { this.attributes[k] = String(v); };
  Element.prototype.getAttribute = function (k) {
    return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
  };
  Element.prototype.addEventListener = function (type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); };
  Element.prototype.removeEventListener = function () {};
  Element.prototype.matches = function (sel) {
    var m = /^\.([A-Za-z0-9_-]+)(?:\[data-([A-Za-z0-9_-]+)="([^"]*)"\])?$/.exec(sel);
    if (!m) return false;
    if (!this.classList.contains(m[1])) return false;
    if (m[2] && this.getAttribute("data-" + m[2]) !== m[3]) return false;
    return true;
  };
  Element.prototype._walk = function (out) {
    this.children.forEach(function (c) { out.push(c); c._walk(out); });
    return out;
  };
  Element.prototype.querySelectorAll = function (sel) {
    return this._walk([]).filter(function (n) { return n.matches(sel); });
  };
  Element.prototype.querySelector = function (sel) { return this.querySelectorAll(sel)[0] || null; };
  Element.prototype.closest = function (sel) {
    var n = this;
    while (n) { if (n.matches(sel)) return n; n = n.parentNode; }
    return null;
  };
  Element.prototype.click = function () {
    var self = this;
    (this.listeners.click || []).forEach(function (fn) {
      fn({ target: self, preventDefault: function () {}, stopPropagation: function () {} });
    });
  };
  Object.defineProperty(Element.prototype, "textContent", {
    get: function () {
      var own = this._text || "";
      var kids = this.children.map(function (c) { return c.textContent; }).join(" ");
      return (own + " " + kids).replace(/\s+/g, " ").trim();
    },
    set: function (v) {
      this._text = v === undefined || v === null ? "" : String(v);
      this.children.forEach(function (c) { c.parentNode = null; });
      this.children = [];
    },
  });
  Object.defineProperty(Element.prototype, "innerHTML", {
    get: function () { return this.textContent; },
    set: function (v) {
      this.children.forEach(function (c) { c.parentNode = null; });
      this.children = [];
      this._text = v === undefined || v === null ? "" : String(v);
    },
  });

  var IDS = [
    "login-screen", "app-screen", "login-note", "config-warning", "google-button", "logout-btn",
    "preview-banner", "who", "sync-line", "tab-btn-directive", "tab-btn-chat", "tab-directive",
    "tab-chat", "target-row", "directive-input", "directive-send", "directive-status",
    "directive-answers", "directive-refresh", "chat-feed", "chat-status", "chat-input",
    "chat-send", "turn-pills", "composer-hint", "tidy-btn", "undo-btn", "toast",
  ];
  var byId = {};
  IDS.forEach(function (id) { var el = new Element("div"); el.id = id; byId[id] = el; });

  // index.html 의 초기 클래스 상태
  byId["app-screen"].className = "hidden";
  byId["logout-btn"].className = "ghost small hidden";
  byId["preview-banner"].className = "banner hidden";
  byId["tab-chat"].className = "tab-panel hidden";
  byId["turn-pills"].className = "pills hidden";
  byId["undo-btn"].className = "ghost small hidden";
  byId["toast"].className = "toast hidden";
  byId["chat-feed"].className = "feed";
  [4, 6, 8].forEach(function (turns) {
    var pill = new Element("button");
    pill.className = "pill";
    pill.setAttribute("data-turns", String(turns));
    byId["turn-pills"].appendChild(pill);
  });

  var modeSingle = new Element("button");
  modeSingle.className = "mode active";
  modeSingle.setAttribute("data-mode", "single");
  var modeMeeting = new Element("button");
  modeMeeting.className = "mode";
  modeMeeting.setAttribute("data-mode", "meeting");

  var document = {
    readyState: "complete",
    body: new Element("body"),
    getElementById: function (id) { return byId[id] || null; },
    createElement: function (tag) { return new Element(tag); },
    addEventListener: function () {},
    removeEventListener: function () {},
    querySelector: function (sel) {
      var list = [modeSingle, modeMeeting].concat(Object.keys(byId).map(function (k) { return byId[k]; }));
      for (var i = 0; i < list.length; i += 1) { if (list[i].matches(sel)) return list[i]; }
      return null;
    },
    querySelectorAll: function (sel) {
      return [modeSingle, modeMeeting].filter(function (n) { return n.matches(sel); });
    },
  };

  var window = globalThis;
  globalThis.window = window;
  globalThis.document = document;
  window.document = document;
  window.location = { search: "" };
  window.localStorage = makeStorage();
  window.sessionStorage = makeStorage();
  window.AI_OFFICE_CONFIG = {
    RELAY_URL: "http://relay.test",
    GOOGLE_CLIENT_ID: "test.apps.googleusercontent.com",
  };
  window.google = { accounts: { id: { initialize: function () {}, renderButton: function () {}, disableAutoSelect: function () {} } } };
  window.setTimeout = function () { return 0; };
  window.clearTimeout = function () {};
  window.setInterval = function () { return 0; };
  window.clearInterval = function () {};
  window.URLSearchParams = URLSearchParams;
  window.__CALLS = [];
  window.__ROUTES = {};

  window.fetch = function (url, init) {
    var path = String(url).replace(/^https?:\/\/[^/]+/, "");
    var route = (window.__ROUTES || {})[path] || { status: 404, body: { detail: "not found" } };
    window.__CALLS.push({
      path: path,
      method: (init && init.method) || "GET",
      body: init && init.body ? String(init.body) : null,
    });
    if (route.error) return Promise.reject(new Error(route.error));
    var status = route.status || 200;
    return Promise.resolve({
      status: status,
      ok: status < 400,
      json: function () { return Promise.resolve(route.body || {}); },
    });
  };

  window.__routes = function (routes) { window.__ROUTES = routes; };
  window.__seed = function (opts) {
    opts = opts || {};
    var email = opts.email || "test@example.com";
    window.localStorage.clear();
    window.sessionStorage.clear();
    if (opts.archive) {
      window.localStorage.setItem("aiOffice.chatHistory.v1:" + email, JSON.stringify(opts.archive));
    }
    if (opts.session !== false) {
      window.sessionStorage.setItem(
        "aiOffice.session",
        JSON.stringify({ token: "t", email: email, name: "테스트", exp: Date.now() + 3600000 })
      );
    }
    if (opts.search) window.location.search = opts.search;
  };
  window.__text = function (id) { var el = byId[id]; return el ? el.textContent : ""; };
  window.__count = function (id, cls) {
    var el = byId[id];
    if (!el) return -1;
    return el._walk([]).filter(function (n) { return n.classList.contains(cls); }).length;
  };
  window.__hasClass = function (id, cls) { var el = byId[id]; return Boolean(el && el.classList.contains(cls)); };
  window.__chatKeys = function () {
    var s = window.localStorage;
    var out = [];
    for (var i = 0; i < s.length; i += 1) {
      var k = s.key(i);
      if (k && k.indexOf("aiOffice.chatHistory") === 0) out.push(k);
    }
    return out;
  };
  window.__savedRaw = function (email) {
    return window.localStorage.getItem("aiOffice.chatHistory.v1:" + (email || "test@example.com"));
  };
  window.__calls = function () { return window.__CALLS.map(function (c) { return c.method + " " + c.path; }); };
  window.__ackIds = function () {
    var out = [];
    window.__CALLS.forEach(function (c) {
      if (c.path === "/api/muse-chat/ack" && c.body) {
        JSON.parse(c.body).ids.forEach(function (id) { out.push(id); });
      }
    });
    return out;
  };
  window.__click = function (id) {
    var el = byId[id];
    if (!el) throw new Error("no element " + id);
    el.click();
  };
  window.__setCallCounts = function () { window.__CALLS = []; };
})();
"""


# ------------------------------------------------------------------ 가짜 데이터
def turn(i: int, reply: str | None = None) -> dict:
    return {
        "id": f"mtg1-t{i}",
        "meeting_id": "mtg1",
        "topic": "주말 육아 콘텐츠 3편 구성",
        "turn_index": i,
        "max_turns": 4,
        "turns_left": 4 - i,
        "source": "agent-room" if i % 2 else "pickle",
        "status": "done",
        "message": f"[자동 회의 {i}/4] 주말 육아 콘텐츠 3편 구성",
        "reply": f"{i}번째 답변입니다." if reply is None else reply,
        "created_at": f"2026-12-15T02:0{i}:00.000Z",
        "replied_at": f"2026-12-15T02:0{i}:20.000Z",
        "acked": True,
    }


ARCHIVE_4 = [turn(i) for i in range(1, 5)]


def archive_payload(items: list[dict], cleared_at: str | None = None) -> dict:
    return {"version": 1, "saved_at": "2026-12-15T03:00:00.000Z", "cleared_at": cleared_at, "items": items}


BASE_ROUTES = {
    "/api/auth/me": {"status": 200, "body": {"ok": True, "email": EMAIL, "name": "테스트"}},
    "/api/agent-chat/feed": {"status": 200, "body": {"ok": True, "items": [], "count": 0, "server_time": "2026-12-16T04:00:00Z"}},
    "/api/muse-chat/replies": {"status": 200, "body": {"ok": True, "items": []}},
    "/api/muse-chat/ack": {"status": 200, "body": {"ok": True, "acked": [], "missing": []}},
}


# ------------------------------------------------------------------ 실행 도우미
def new_page(quickjs, archive: dict | None, feed_items: list[dict] | None = None,
             feed_status: int = 200, search: str = ""):
    ctx = quickjs.Context()
    ctx.eval(HARNESS)
    routes = json.loads(json.dumps(BASE_ROUTES))
    routes["/api/agent-chat/feed"]["body"]["items"] = feed_items or []
    routes["/api/agent-chat/feed"]["status"] = feed_status
    ctx.set("__OPTS_JSON", json.dumps({"email": EMAIL, "archive": archive, "search": search}))
    ctx.set("__ROUTES_JSON", json.dumps(routes))
    ctx.eval("__seed(JSON.parse(__OPTS_JSON)); __routes(JSON.parse(__ROUTES_JSON));")
    ctx.eval(APP_JS)
    drain(ctx)
    return ctx


def drain(ctx, limit: int = 100) -> None:
    for _ in range(limit):
        if not ctx.execute_pending_job():
            break


def click(ctx, element_id: str) -> None:
    ctx.eval(f"__click({element_id!r})")
    drain(ctx)


def ping_chat(ctx) -> None:
    """채팅방 동기화 한 번(탭을 다시 누르면 즉시 loadFeed 가 돈다)."""
    click(ctx, "tab-btn-chat")


def saved(ctx) -> dict | None:
    raw = ctx.eval("__savedRaw()")
    return json.loads(raw) if raw else None


def text(ctx, element_id: str) -> str:
    return ctx.eval(f"__text({element_id!r})")


def js(ctx, expr: str):
    """JS 값을 JSON 으로 받아 파이썬 값으로 돌려준다(quickjs 객체는 그대로 못 쓴다)."""
    return json.loads(ctx.eval(f"JSON.stringify({expr})"))


# ------------------------------------------------------------------ 테스트
def test_render_reset_keeps_history(quickjs, out: list[str]) -> None:
    ctx = new_page(quickjs, archive_payload(ARCHIVE_4), feed_items=[])  # 서버 /tmp 초기화 흉내
    ping_chat(ctx)
    body = text(ctx, "chat-feed")
    bubbles = ctx.eval("__count('chat-feed','bubble')")
    badges = ctx.eval("__count('chat-feed','relay-badge')")
    assert bubbles == 5, f"말풍선 5개(질문1+답4) 여야 하는데 {bubbles}개"
    assert badges == 3, f"2턴 이후 중계 배지 3개여야 하는데 {badges}개"
    assert "주말 육아 콘텐츠 3편 구성" in body and "4번째 답변입니다." in body, f"지난 회의가 안 보임: {body!r}"
    assert "12월 15일" in body, f"날짜 구분선 없음: {body!r}"
    data = saved(ctx)
    assert data and len(data["items"]) == 4, f"서버 [] 로 보관본이 덮였다: {data}"
    acks = js(ctx, "__ackIds()")
    assert not acks, f"서버에 없는 항목에 ack 를 보냈다: {acks}"
    out.append("1) 서버 [] (Render 초기화 흉내) → 보관본 4건 그대로 표시 · localStorage 유지 · ack 없음")


def test_dedupe_prefers_server(quickjs, out: list[str]) -> None:
    server = [turn(1, "서버 최신 답변입니다.")] + [turn(i) for i in range(2, 5)]
    ctx = new_page(quickjs, archive_payload(ARCHIVE_4), feed_items=server)
    ping_chat(ctx)
    body = text(ctx, "chat-feed")
    bubbles = ctx.eval("__count('chat-feed','bubble')")
    data = saved(ctx) or {}
    ids = [item["id"] for item in data.get("items", [])]
    assert bubbles == 5, f"중복 제거 후 말풍선 5개여야 하는데 {bubbles}개"
    assert "서버 최신 답변입니다." in body, "서버 값이 우선되지 않음"
    assert "1번째 답변입니다." not in body, "보관본의 옛 답변이 함께 그려짐"
    assert len(ids) == len(set(ids)) == 4, f"보관본에 중복 id: {ids}"
    out.append("2) 서버 같은 id → 중복 없이 1건 · 표시는 서버 최신 값 · 보관본 4건 유지")


def test_tidy_undo(quickjs, out: list[str]) -> None:
    ctx = new_page(quickjs, archive_payload(ARCHIVE_4), feed_items=[])
    ping_chat(ctx)
    assert ctx.eval("__count('chat-feed','bubble')") == 5, "정리 전 대화가 안 보임"

    click(ctx, "tidy-btn")
    body = text(ctx, "chat-feed")
    data = saved(ctx) or {}
    assert "보관 중" in body, f"정리 안내 문구가 없다: {body!r}"
    assert ctx.eval("__count('chat-feed','bubble')") == 0, "정리했는데 말풍선이 남음"
    assert not ctx.eval("__hasClass('undo-btn','hidden')"), "정리 뒤 되돌리기 버튼이 안 보임"
    assert len(data.get("items", [])) == 4, f"정리가 보관본을 지웠다: {data}"
    assert data.get("cleared_at"), "정리 시각이 저장되지 않음"

    # 새로고침(=같은 localStorage 로 앱을 다시 부팅)
    ctx2 = new_page(quickjs, data, feed_items=[])
    ping_chat(ctx2)
    after = saved(ctx2) or {}
    assert len(after.get("items", [])) == 4, f"새로고침 뒤 보관본이 줄었다: {after}"
    assert not ctx2.eval("__hasClass('undo-btn','hidden')"), "새로고침 뒤 되돌리기 버튼이 사라짐"
    assert ctx2.eval("__count('chat-feed','bubble')") == 0, "정리한 화면이 새로고침에서 되살아남"

    click(ctx2, "undo-btn")
    assert ctx2.eval("__count('chat-feed','bubble')") == 5, "되돌리기로 대화가 안 돌아옴"
    undone = saved(ctx2) or {}
    assert len(undone.get("items", [])) == 4 and not undone.get("cleared_at"), f"되돌리기 저장 상태: {undone}"
    out.append("3) 정리 → 화면만 접힘·보관본 4건 유지(cleared_at 기록) · 새로고침 뒤에도 되돌리기로 복원")


def test_cap_200(quickjs, out: list[str]) -> None:
    many = []
    for i in range(250):
        item = turn(1)
        item.update(
            {
                "id": f"old-{i:03d}",
                "meeting_id": None,
                "turn_index": 1,
                "max_turns": 1,
                "topic": None,
                "source": "web",
                "message": f"지난 질문 {i:03d}",
                "reply": f"지난 답변 {i:03d}",
            }
        )
        item["created_at"] = f"2026-11-{1 + i % 28:02d}T{i // 60:02d}:{i % 60:02d}:00.000Z"
        item["replied_at"] = item["created_at"]
        many.append(item)
    many.sort(key=lambda x: x["created_at"])

    ctx = new_page(quickjs, archive_payload(many), feed_items=[])
    ping_chat(ctx)
    data = saved(ctx) or {}
    items = data.get("items", [])
    assert len(items) == 200, f"상한 200건이어야 하는데 {len(items)}건"
    assert items[-1]["id"] == many[-1]["id"], "가장 최근 항목이 남지 않음"
    assert items[0]["id"] == many[-200]["id"], "오래된 항목이 잘못 잘렸음"
    out.append("4) 250건 보관본 → 최근 200건으로 정리 · 최신 항목 유지")


def test_preview_not_persisted(quickjs, out: list[str]) -> None:
    ctx = new_page(quickjs, None, search="?preview=1&tab=chat")
    drain(ctx)
    keys = js(ctx, "__chatKeys()")
    bubbles = ctx.eval("__count('chat-feed','bubble')")
    assert keys == [], f"미리보기 샘플 대화가 보관됨: {keys}"
    assert bubbles >= 5, f"미리보기 화면이 안 그려짐: {bubbles}"
    out.append("5) 미리보기(?preview=1)는 localStorage 에 아무것도 쓰지 않음")


def test_server_error_keeps_archive(quickjs, out: list[str]) -> None:
    ctx = new_page(quickjs, archive_payload(ARCHIVE_4), feed_items=[], feed_status=500)
    ping_chat(ctx)
    bubbles = ctx.eval("__count('chat-feed','bubble')")
    data = saved(ctx) or {}
    assert bubbles == 5, f"서버 오류 때 보관본이 사라짐: {bubbles}"
    assert len(data.get("items", [])) == 4, f"서버 오류로 보관본이 바뀜: {data}"
    assert "대화를 불러오지 못했어요" in text(ctx, "chat-status") or "500" in text(ctx, "chat-status"), \
        f"오류 안내가 없다: {text(ctx, 'chat-status')!r}"
    out.append("6) 서버 500 이어도 보관본 4건은 그대로 표시")


def main() -> int:
    try:
        import quickjs  # type: ignore
    except ImportError:
        print("quickjs 가 없습니다: pip install quickjs", file=sys.stderr)
        return 2

    out: list[str] = []
    failures: list[str] = []
    tests = [
        ("render_reset", test_render_reset_keeps_history),
        ("dedupe", test_dedupe_prefers_server),
        ("tidy_undo", test_tidy_undo),
        ("cap_200", test_cap_200),
        ("preview", test_preview_not_persisted),
        ("server_error", test_server_error_keeps_archive),
    ]
    for name, fn in tests:
        try:
            fn(quickjs, out)
        except AssertionError as exc:
            failures.append(f"[{name}] {exc}")
        except Exception as exc:  # noqa: BLE001
            failures.append(f"[{name}] {type(exc).__name__}: {exc}")

    for line in out:
        print("PASS", line)
    for line in failures:
        print("FAIL", line)
    print("----", "OK" if not failures else f"{len(failures)} failed")
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
