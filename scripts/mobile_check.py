#!/usr/bin/env python3
"""390px 모바일 뷰포트에서 대시보드가 가로 스크롤 없이 그려지는지 확인하고 스크린샷을 남긴다.

사용:
  python3 scripts/mobile_check.py            # 결과 PNG: browser/ai-office-web-mobile*.png
전제: playwright(python) + chromium headless. 로컬 정적 서버는 이 스크립트가 직접 띄운다.
"""

from __future__ import annotations

import functools
import http.server
import pathlib
import socketserver
import sys
import threading

ROOT = pathlib.Path(__file__).resolve().parents[1]  # projects/ai-office-web
WORKSPACE = ROOT.parents[1]
OUT_DIR = WORKSPACE / "browser"
PORT = 8899
VIEWPORT = {"width": 390, "height": 844}


def serve() -> socketserver.TCPServer:
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def main() -> int:
    from playwright.sync_api import sync_playwright

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    httpd = serve()
    failures: list[str] = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport=VIEWPORT, device_scale_factor=2)
            page.on("pageerror", lambda exc: failures.append(f"pageerror: {exc}"))

            # 채팅방은 '처음부터 보기'(위)와 '최신'(아래) 두 장을 남긴다.
            targets = [
                ("preview=1&tab=directive", "ai-office-web-mobile-directive.png", None),
                ("preview=1&tab=chat", "ai-office-web-mobile.png", "top"),
                ("preview=1&tab=chat", "ai-office-web-mobile-latest.png", "bottom"),
            ]
            for query, filename, feed_position in targets:
                page.goto(f"http://127.0.0.1:{PORT}/index.html?{query}", wait_until="load")
                page.wait_for_timeout(600)
                if feed_position:
                    page.evaluate(
                        """(pos) => {
                            const feed = document.getElementById('chat-feed');
                            feed.style.scrollBehavior = 'auto';
                            feed.scrollTop = pos === 'top' ? 0 : feed.scrollHeight;
                        }""",
                        feed_position,
                    )
                    page.wait_for_timeout(250)
                metrics = page.evaluate(
                    """() => ({
                        scrollWidth: document.documentElement.scrollWidth,
                        clientWidth: document.documentElement.clientWidth,
                        bodyScrollWidth: document.body.scrollWidth,
                        innerWidth: window.innerWidth,
                        bubbles: document.querySelectorAll('.bubble').length,
                        relayBadges: document.querySelectorAll('.relay-badge').length,
                        pills: document.querySelectorAll('.pill').length,
                        tabs: document.querySelectorAll('.tab').length,
                    })"""
                )
                print(filename, metrics)
                if metrics["scrollWidth"] > metrics["clientWidth"]:
                    failures.append(
                        f"{filename}: 가로 스크롤 발생 ({metrics['scrollWidth']} > {metrics['clientWidth']})"
                    )
                page.screenshot(path=str(OUT_DIR / filename))

            # 회의 모드 토글·알약 동작(화면에서만)
            page.goto(f"http://127.0.0.1:{PORT}/index.html?preview=1&tab=chat", wait_until="load")
            page.click('.mode[data-mode="meeting"]')
            page.wait_for_timeout(200)
            state = page.evaluate(
                """() => ({
                    pillsVisible: !document.getElementById('turn-pills').classList.contains('hidden'),
                    activePill: document.querySelector('.pill.active')?.textContent,
                    hint: document.getElementById('composer-hint').textContent,
                    placeholder: document.getElementById('chat-input').placeholder,
                    stored: sessionStorage.getItem('aiOffice.turns'),
                })"""
            )
            print("meeting toggle", state)
            if not state["pillsVisible"] or state["activePill"] != "4턴":
                failures.append("자동 회의 토글에서 4턴 알약이 기본 선택으로 보이지 않습니다")
            page.screenshot(path=str(OUT_DIR / "ai-office-web-mobile-meeting.png"))

            # 320px(작은 기기)에서도 가로 스크롤이 없는지
            page.set_viewport_size({"width": 320, "height": 720})
            page.wait_for_timeout(300)
            narrow = page.evaluate(
                "() => ({sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth})"
            )
            print("320px", narrow)
            if narrow["sw"] > narrow["cw"]:
                failures.append(f"320px 가로 스크롤 ({narrow['sw']} > {narrow['cw']})")
            page.screenshot(path=str(OUT_DIR / "ai-office-web-320.png"))

            browser.close()
    finally:
        httpd.shutdown()

    if failures:
        print("\n실패:")
        for item in failures:
            print(" -", item)
        return 1
    print("\nOK · 390px 가로 스크롤 없음, 스크린샷 저장:", OUT_DIR)
    return 0


if __name__ == "__main__":
    sys.exit(main())
