#!/usr/bin/env python3
"""대시보드 ↔ 릴레이 실제 연결 확인(E2E).

Google 로그인만 진짜 계정이 필요해서 건너뛰고, 서버가 발급하는 것과 같은 형식의
세션 토큰을 sessionStorage 에 넣어 나머지 경로(전송·회의 4턴·피드·ack)를 실제로 돌린다.

사용:
  RELAY_SHARED_KEY="$RELAY_SHARED_KEY" python3 scripts/e2e_with_relay.py
  (LD_LIBRARY_PATH 에 chromium 라이브러리 경로가 필요할 수 있다)
"""

from __future__ import annotations

import functools
import http.server
import json
import os
import pathlib
import socketserver
import subprocess
import sys
import threading
import time
import urllib.request

WEB = pathlib.Path(__file__).resolve().parents[1]  # projects/ai-office-web
RELAY = WEB.parent / "ai-office-relay"
RELAY_PORT = 8920
WEB_PORT = 8921
SESSION_SECRET = "e2e-session-secret"
ALLOWED_EMAIL = "jakwang82@gmail.com"

sys.path.insert(0, str(RELAY))
from app import auth  # noqa: E402


def api(method: str, path: str, *, body=None, key=None) -> dict:
    url = f"http://127.0.0.1:{RELAY_PORT}{path}"
    data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    request = urllib.request.Request(url, data=data, method=method)
    if key:
        request.add_header("X-API-Key", key)
    if data is not None:
        request.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.loads(response.read().decode())


def wait_relay() -> None:
    for _ in range(80):
        try:
            api("GET", "/healthz")
            return
        except Exception:
            time.sleep(0.25)
    raise SystemExit("릴레이가 뜨지 않았습니다.")


def main() -> int:
    from playwright.sync_api import sync_playwright

    key = os.environ["RELAY_SHARED_KEY"].strip()
    state_path = RELAY / ".e2e-state.json"
    if state_path.exists():
        state_path.unlink()

    env = dict(os.environ)
    env.update(
        RELAY_SHARED_KEY=key,
        GOOGLE_CLIENT_ID="e2e-client.apps.googleusercontent.com",
        ALLOWED_EMAILS=ALLOWED_EMAIL,
        ALLOWED_ORIGINS=f"http://127.0.0.1:{WEB_PORT}",
        SESSION_SECRET=SESSION_SECRET,
        STATE_PATH=str(state_path),
    )
    relay = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "app.main:create_app",
            "--factory",
            "--host",
            "127.0.0.1",
            "--port",
            str(RELAY_PORT),
            "--log-level",
            "warning",
        ],
        cwd=str(RELAY),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.STDOUT,
    )

    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(WEB))
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", WEB_PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    token = auth.create_session_token(
        email=ALLOWED_EMAIL, name="자광", secret=SESSION_SECRET, ttl_hours=1
    )
    config_js = (
        "window.AI_OFFICE_CONFIG = {"
        'GOOGLE_CLIENT_ID: "e2e-client.apps.googleusercontent.com",'
        f'RELAY_URL: "http://127.0.0.1:{RELAY_PORT}"'
        "};"
    )
    failures: list[str] = []

    try:
        wait_relay()
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
            page.on("pageerror", lambda exc: failures.append(f"pageerror: {exc}"))
            page.route(
                "**/config.js",
                lambda route: route.fulfill(
                    status=200, content_type="application/javascript", body=config_js
                ),
            )

            page.goto(f"http://127.0.0.1:{WEB_PORT}/index.html", wait_until="load")
            page.evaluate(
                "token => sessionStorage.setItem('aiOffice.session', JSON.stringify({token, email: '%s', name: '자광', exp: Date.now()+3600000}))"
                % ALLOWED_EMAIL,
                token,
            )
            page.reload(wait_until="load")
            page.wait_for_timeout(800)

            if page.is_hidden("#app-screen") or not page.is_visible("#app-screen"):
                failures.append("세션 토큰으로 로그인 후 본 화면이 열리지 않았습니다")
            print("who:", page.inner_text("#who"))

            # 채팅방에서 4턴 회의 시작
            page.click("#tab-btn-chat")
            page.wait_for_timeout(300)
            page.click('.mode[data-mode="meeting"]')
            page.click('.pill[data-turns="4"]')
            page.fill("#chat-input", "주말 육아 콘텐츠 3편 구성")
            page.click("#chat-send")
            page.wait_for_timeout(700)

            pending = api("GET", "/api/muse-chat/pending?source=agent-room", key=key)["items"]
            if not pending:
                failures.append("회의 첫 턴(agent-room)이 만들어지지 않았습니다")
            else:
                topic = pending[0]["topic"]
                answers = {
                    "pickle": "사진 4장과 함께 1편부터 만들 수 있습니다.",
                    "agent-room": "제목은 상황 중심으로 잡는 게 좋습니다.",
                }
                for turn in range(1, 4):
                    item = pending[0]
                    reply = answers[item["source"]]
                    api("POST", "/api/muse-chat/reply", body={"id": item["id"], "reply": reply}, key=key)
                    pending = api("GET", "/api/muse-chat/pending?source=agent-room,pickle", key=key)["items"]
                    if not pending:
                        break
                if pending:
                    api(
                        "POST",
                        "/api/muse-chat/reply",
                        body={"id": pending[0]["id"], "reply": "토요일 09시·18시, 일요일 09시로 정리합니다."},
                        key=key,
                    )

                # 탭을 껐다 켜면 피드를 다시 읽는다(28초 주기 대신)
                page.click("#tab-btn-directive")
                page.wait_for_timeout(200)
                page.click("#tab-btn-chat")
                page.wait_for_timeout(900)

                stats = page.evaluate(
                    """() => ({
                        bubbles: [...document.querySelectorAll('.bubble')].map(b => b.className),
                        myText: document.querySelector('.bubble.me')?.textContent,
                        relayBadges: [...document.querySelectorAll('.relay-badge')].map(b => b.textContent),
                        status: document.getElementById('chat-status').textContent,
                    })"""
                )
                print(json.dumps(stats, ensure_ascii=False, indent=2))

                if stats["myText"] != topic:
                    failures.append(f"1턴이 내 말풍선(주제 원문)으로 보이지 않습니다: {stats['myText']!r}")
                if len(stats["relayBadges"]) != 3:
                    failures.append(f"2~4턴 배지가 3개가 아닙니다: {stats['relayBadges']}")
                if "다음 답변을 기다려요" in stats["status"]:
                    failures.append("회의가 끝났는데도 '다음 답변을 기다려요'로 남아 있습니다")
                if not any("pickle" in c for c in stats["bubbles"]) or not any(
                    "muse" in c for c in stats["bubbles"]
                ):
                    failures.append("피클·뮤즈 말풍선이 색으로 구분되지 않습니다")

                feed = api("GET", "/api/agent-chat/feed", key=key)
                meeting_items = [i for i in feed["items"] if i["meeting_id"]]
                if len(meeting_items) != 4 or any(i["status"] != "done" for i in meeting_items):
                    failures.append(f"회의 항목이 4건 완료가 아닙니다: {len(meeting_items)}")
                if not all(i["acked"] for i in meeting_items):
                    failures.append("화면에 올라온 회의 항목이 ack 되지 않았습니다")
                if [i["turn_index"] for i in meeting_items] != [1, 2, 3, 4]:
                    failures.append("턴 순서가 1~4가 아닙니다")

                page.screenshot(path=str(WEB.parent.parent / "browser" / "ai-office-web-e2e.png"))

                # 세션 토큰이 틀리면 401 → 로그아웃 화면으로 돌아가야 한다
                page.evaluate(
                    "() => sessionStorage.setItem('aiOffice.session', JSON.stringify({token: 'v1.bad.signature', email: 'x', exp: Date.now() + 3600000}))"
                )
                page.reload(wait_until="load")
                page.wait_for_timeout(900)
                if not page.is_visible("#login-screen") or page.is_visible("#app-screen"):
                    failures.append("잘못된 세션(401)에서 로그아웃 화면으로 돌아가지 않았습니다")
                else:
                    print("401 → 로그인 화면 복귀 확인")

            browser.close()
    finally:
        httpd.shutdown()
        relay.terminate()
        try:
            relay.wait(timeout=5)
        except subprocess.TimeoutExpired:
            relay.kill()
        if state_path.exists():
            state_path.unlink()

    if failures:
        print("\n실패:")
        for item in failures:
            print(" -", item)
        return 1
    print("\nE2E OK · 대시보드 ↔ 릴레이 4턴 회의·피드·ack 정상")
    return 0


if __name__ == "__main__":
    sys.exit(main())
