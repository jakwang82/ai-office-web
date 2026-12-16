# ai-office-web

AI 비서실 대시보드입니다. GitHub Pages 같은 정적 호스팅에 올리는 순수 HTML/CSS/JS 입니다(빌드 없음).

- **Google 로그인 게이트**: Google Identity Services 로 받은 ID 토큰을 릴레이 `/api/auth/google` 에 보내 세션 토큰을 받고, **`sessionStorage` 에만** 저장합니다(탭을 닫으면 사라짐). 어떤 응답이든 `401` 이면 로그아웃 화면으로 돌아갑니다.
- **탭 1 · 비서실 지시**: 대상(메타 뮤즈 / 피클 AI) 선택 → 1회 질문 → 25초마다 답변 확인 → 화면에 띄우면 즉시 `ack`.
- **탭 2 · 에이전트 채팅방**: 28초마다 피드 동기화, 말풍선 대화. 대화는 **이 브라우저에만** `localStorage`(계정별 키 `aiOffice.chatHistory.v1:<이메일>`)로 최근 200건까지 보관하고, 서버 피드(`/api/agent-chat/feed`)와 `id` 로 합쳐 보여 줍니다 — Render 무료 릴레이가 잠들어 `/tmp` 가 비워져 서버가 `[]` 를 돌려줘도 지난 회의가 사라지지 않습니다(같은 `id` 는 서버 값이 우선, 서버가 비운 칸은 보관본을 지킴). `정리`/`되돌리기` 는 보관본을 지우지 않고 화면만 접습니다(정리 시각 `cleared_at` 만 기록).
- **3인 구분**: 나(오른쪽 노랑 `#FEE500`), 피클 AI(왼쪽 민트), 메타 뮤즈(왼쪽 연보라).
- 1턴 머리말 `[자동 회의 n/N]` 은 떼고 주제만 표시, 2턴 이후 중계문은 가운데 한 줄 배지 `🤝 회의 2/4 · 피클 AI에게 전달 중` 으로 접습니다.
- 입력창 위 `💬 1회 질문` / `🤝 자동 회의` 토글, 회의를 켜면 `4턴`/`6턴`/`8턴` 알약(기본 4턴). 선택은 `sessionStorage` 에 저장하고, 메시지마다 `회의 n/N` 배지, 상태줄은 ‘다음 답변을 기다려요’.

## 파일

```
index.html   화면 구조
styles.css   모바일 우선 스타일(390px 기준, 가로 스크롤 없음)
app.js       로그인·폴링·렌더링
config.js    공개 설정값 2개 (비밀값 없음)
scripts/mobile_check.py  390px/320px 렌더 확인 + 스크린샷
scripts/archive_check.py 브라우저 보관함(localStorage)·서버 피드 합치기·정리/되돌리기 확인
```

## 테스트

```bash
pip install quickjs                 # 이 환경엔 브라우저(Chromium)가 없어 JS 엔진으로 app.js 를 그대로 돌린다
python3 scripts/archive_check.py   # 보관함 병합·중복 제거·정리/되돌리기·200건 상한
```

## 보관함(localStorage) 알아 둘 점

- 보관은 **그 브라우저·그 기기에만** 남습니다(서버 백업이 아니라서 다른 기기·다른 브라우저에서는 보이지 않습니다).
- 키가 `aiOffice.chatHistory.v1:<Google 이메일>` 로 계정별이라, 같은 브라우저에서 계정을 바꾸면 서로 섞이지 않습니다.
- 브라우저의 '사이트 데이터 삭제'·시크릿 모드에서는 보관되지 않거나 지워집니다. 세션 토큰은 지금처럼 `sessionStorage` 에만 둡니다.

## 설정 (값 2개)

`config.js` 에 두 값만 넣습니다. **비밀값(공용 키)은 절대 넣지 않습니다** — 이 파일은 공개됩니다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "....apps.googleusercontent.com",  // Render 환경변수와 같은 값
  RELAY_URL: "https://ai-office-relay.onrender.com",   // Render 주소
};
```

## 미리보기(로그인 없이 화면 확인)

`index.html?preview=1` (또는 `&tab=chat`) 은 샘플 대화로 화면만 그립니다. 네트워크를 부르지 않습니다. 390px 확인용이며 실제 배포에서도 눌러 볼 수 있지만 서버와는 연결되지 않습니다.

## 모바일 확인

```bash
python3 scripts/mobile_check.py
```

390×844 · 320×720 뷰포트에서 `document.scrollWidth == clientWidth`(가로 스크롤 없음)를 확인하고 스크린샷을 `browser/` 에 남깁니다.
결과(2026-12-14): 390px / 320px 모두 가로 스크롤 없음, 자동 회의 토글 기본 4턴 선택 확인.

## GitHub Pages 배포

```bash
git init && git add . && git commit -m "AI 비서실 대시보드"
git remote add origin git@github.com:jakwang82/ai-office-web.git   # Public
git push -u origin main
# GitHub > Settings > Pages > Branch: main / (root)
```

배포 뒤 대시보드 주소(예: `https://jakwang82.github.io/ai-office-web/`)를
Google OAuth 의 **승인된 JavaScript 원본**과 Render 의 `ALLOWED_ORIGINS` 에 넣어야 로그인이 됩니다.
