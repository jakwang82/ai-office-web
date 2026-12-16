/* AI 비서실 대시보드 (정적 · GitHub Pages)
 * - 세션 토큰은 sessionStorage 에만 둔다(탭을 닫으면 사라진다).
 * - 비밀값은 이 앱에 없다. 공용 키는 서버(Render)에만 있고, 여기서는 쓰지 않는다.
 * - 401 을 받으면 즉시 로그아웃 화면으로 돌아간다.
 */
(function () {
  "use strict";

  var CONFIG = window.AI_OFFICE_CONFIG || {};
  var STORAGE = {
    session: "aiOffice.session",
    mode: "aiOffice.mode",
    turns: "aiOffice.turns",
    chatHistory: "aiOffice.chatHistory.v1",
  };
  var DIRECTIVE_POLL_MS = 25000; // 비서실 지시 · 25초
  var CHAT_SYNC_MS = 28000; // 에이전트 채팅방 · 28초
  var ARCHIVE_LIMIT = 200; // 브라우저 보관함에 남기는 최근 대화 수
  var ARCHIVE_MAX_CHARS = 1600000; // 보관함 JSON 길이 상한(약 1.5MB)
  var ARCHIVE_FIELDS = [
    "id",
    "meeting_id",
    "topic",
    "turn_index",
    "max_turns",
    "turns_left",
    "source",
    "status",
    "message",
    "reply",
    "created_at",
    "replied_at",
    "acked",
    "acked_at",
  ];
  var params = new URLSearchParams(window.location.search);
  var PREVIEW = params.get("preview") === "1";

  var state = {
    session: null,
    tab: "directive",
    target: "agent-room",
    mode: sessionStorage.getItem(STORAGE.mode) === "meeting" ? "meeting" : "single",
    turns: Number(sessionStorage.getItem(STORAGE.turns)) || 4,
    feed: [],
    cleared: false,
    clearedAt: null,
    archive: [], // localStorage 에 보관 중인 전체 대화(서버 피드와 합친 결과)
    archiveLoaded: false,
    archiveBody: null, // 마지막으로 저장한 내용 · 같으면 다시 쓰지 않는다
    serverIds: new Set(), // 이번 동기화에서 서버가 돌려준 id
    sent: new Map(),
    answers: new Map(),
    acked: new Set(),
    directiveTimer: null,
    chatTimer: null,
    busy: false,
  };

  var el = {};

  // -------------------------------------------------------------- 작은 도우미
  function $(id) {
    return document.getElementById(id);
  }

  function isPlaceholder(value) {
    return !value || /YOUR|REPLACE|여기에|example\.com|xxxx/i.test(String(value));
  }

  function relayBase() {
    return String(CONFIG.RELAY_URL || "").replace(/\/+$/, "");
  }

  function labelFor(source) {
    if (source === "pickle") return "피클 AI";
    if (source === "agent-room") return "메타 뮤즈";
    return "메타 뮤즈";
  }

  function whoFor(source) {
    return source === "pickle" ? "pickle" : "muse";
  }

  function stripMeetingHeader(text) {
    return String(text || "")
      .replace(/^\[자동 회의\s*\d+\s*\/\s*\d+\]\s*/, "")
      .trim();
  }

  function formatTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    try {
      return d.toLocaleTimeString("ko-KR", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
    } catch (err) {
      return "";
    }
  }

  function dayLabel(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.getMonth() + 1 + "월 " + d.getDate() + "일";
  }

  function showToast(message) {
    el.toast.textContent = message;
    el.toast.classList.remove("hidden");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(function () {
      el.toast.classList.add("hidden");
    }, 2600);
  }

  function setNodeText(node, text) {
    node.textContent = text || "";
  }

  // -------------------------------------------------------------- API
  function ApiError(message, status) {
    this.name = "ApiError";
    this.message = message;
    this.status = status;
  }
  ApiError.prototype = Object.create(Error.prototype);

  function api(path, options) {
    options = options || {};
    if (PREVIEW) {
      return Promise.reject(new ApiError("미리보기 모드", 0));
    }
    var base = relayBase();
    if (!base) {
      return Promise.reject(new ApiError("config.js 의 RELAY_URL 이 비어 있어요.", 0));
    }
    var headers = { "Content-Type": "application/json" };
    if (state.session && state.session.token) {
      headers.Authorization = "Bearer " + state.session.token;
    }
    var init = {
      method: options.method || "GET",
      headers: headers,
      cache: "no-store",
    };
    if (options.body !== undefined) {
      init.body = JSON.stringify(options.body);
    }
    return fetch(base + path, init).then(function (response) {
      if (response.status === 401) {
        handleUnauthorized();
        throw new ApiError("세션이 끝났어요.", 401);
      }
      return response
        .json()
        .catch(function () {
          return {};
        })
        .then(function (data) {
          if (!response.ok) {
            throw new ApiError(data.detail || "요청에 실패했어요 (" + response.status + ")", response.status);
          }
          return data;
        });
    });
  }

  // -------------------------------------------------------------- 세션
  function readSession() {
    try {
      var raw = sessionStorage.getItem(STORAGE.session);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) return null;
      if (parsed.exp && parsed.exp <= Date.now()) return null;
      return parsed;
    } catch (err) {
      return null;
    }
  }

  function saveSession(session) {
    state.session = session;
    try {
      sessionStorage.setItem(STORAGE.session, JSON.stringify(session));
    } catch (err) {
      /* 사파리 프라이빗 모드 등 */
    }
  }

  function clearSession() {
    state.session = null;
    try {
      sessionStorage.removeItem(STORAGE.session);
    } catch (err) {
      /* noop */
    }
  }

  function stopTimers() {
    if (state.directiveTimer) {
      clearInterval(state.directiveTimer);
      state.directiveTimer = null;
    }
    if (state.chatTimer) {
      clearInterval(state.chatTimer);
      state.chatTimer = null;
    }
  }

  function handleUnauthorized() {
    stopTimers();
    clearSession();
    showLogin("세션이 끝나서 로그아웃했어요. 다시 로그인해 주세요.");
  }

  // -------------------------------------------------------------- 화면 전환
  function showLogin(message) {
    el.loginScreen.classList.remove("hidden");
    el.appScreen.classList.add("hidden");
    el.logoutBtn.classList.add("hidden");
    setNodeText(el.loginNote, message || "");
    el.loginNote.classList.toggle("error", Boolean(message));
    renderGoogleButton();
  }

  function enterApp() {
    el.loginScreen.classList.add("hidden");
    el.appScreen.classList.remove("hidden");
    el.logoutBtn.classList.remove("hidden");
    var session = state.session || {};
    setNodeText(el.who, session.email || "로그인됨");
    setMode(state.mode);
    setTurns(state.turns);
    switchTab(state.tab, { silent: true });
    if (state.tab === "chat") {
      loadFeed({ quiet: true });
    } else {
      pollDirective({ quiet: true });
    }
    startTabTimers();
  }

  function switchTab(tab, options) {
    options = options || {};
    state.tab = tab === "chat" ? "chat" : "directive";
    var isChat = state.tab === "chat";
    el.tabDirective.classList.toggle("hidden", isChat);
    el.tabChat.classList.toggle("hidden", !isChat);
    el.tabBtnDirective.classList.toggle("active", !isChat);
    el.tabBtnChat.classList.toggle("active", isChat);
    el.tabBtnDirective.setAttribute("aria-selected", String(!isChat));
    el.tabBtnChat.setAttribute("aria-selected", String(isChat));
    if (!options.silent) {
      startTabTimers();
      if (isChat) loadFeed({ quiet: true });
      else pollDirective({ quiet: true });
    }
  }

  function startTabTimers() {
    stopTimers();
    if (PREVIEW) return;
    if (state.tab === "directive") {
      state.directiveTimer = setInterval(function () {
        pollDirective({ quiet: true });
      }, DIRECTIVE_POLL_MS);
    } else {
      state.chatTimer = setInterval(function () {
        loadFeed({ quiet: true });
      }, CHAT_SYNC_MS);
    }
  }

  // -------------------------------------------------------------- Google 로그인
  function renderGoogleButton() {
    if (PREVIEW) return;
    var clientId = CONFIG.GOOGLE_CLIENT_ID;
    if (isPlaceholder(clientId)) {
      el.configWarning.classList.remove("hidden");
      setNodeText(
        el.configWarning,
        "config.js 의 GOOGLE_CLIENT_ID 가 아직 비어 있어요. Google Cloud 의 웹 클라이언트 ID 를 넣어 주세요."
      );
      return;
    }
    if (isPlaceholder(relayBase())) {
      el.configWarning.classList.remove("hidden");
      setNodeText(
        el.configWarning,
        "config.js 의 RELAY_URL 이 아직 비어 있어요. Render 주소(https://…onrender.com)를 넣어 주세요."
      );
    }
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (window.google && window.google.accounts && window.google.accounts.id) {
        clearInterval(timer);
        window.google.accounts.id.initialize({
          client_id: clientId,
          callback: onGoogleCredential,
          auto_select: false,
          cancel_on_tap_outside: true,
          ux_mode: "popup",
        });
        window.google.accounts.id.renderButton(el.googleButton, {
          type: "standard",
          theme: "filled_black",
          size: "large",
          shape: "pill",
          text: "signin_with",
          logo_alignment: "left",
          width: 260,
        });
      } else if (tries > 40) {
        clearInterval(timer);
        setNodeText(el.loginNote, "Google 로그인 스크립트를 불러오지 못했어요. 새로고침해 주세요.");
      }
    }, 250);
  }

  function onGoogleCredential(response) {
    if (!response || !response.credential) {
      setNodeText(el.loginNote, "Google 로그인 응답이 비어 있어요.");
      return;
    }
    setNodeText(el.loginNote, "확인 중…");
    fetch(relayBase() + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id_token: response.credential }),
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            if (!res.ok) {
              throw new ApiError(data.detail || "로그인에 실패했어요 (" + res.status + ")", res.status);
            }
            return data;
          });
      })
      .then(function (data) {
        saveSession({
          token: data.token,
          email: data.email,
          name: data.name || "",
          exp: Date.now() + (Number(data.expires_in) || 86400) * 1000,
        });
        setNodeText(el.loginNote, "");
        enterApp();
      })
      .catch(function (error) {
        setNodeText(el.loginNote, error.message || "로그인에 실패했어요.");
        el.loginNote.classList.add("error");
      });
  }

  // -------------------------------------------------------------- 탭 1 · 비서실 지시
  function setDirectiveStatus(text) {
    setNodeText(el.directiveStatus, text);
  }

  function sendDirective() {
    if (state.busy) return;
    var text = el.directiveInput.value.trim();
    if (!text) {
      setDirectiveStatus("질문을 먼저 적어 주세요.");
      return;
    }
    state.busy = true;
    el.directiveSend.disabled = true;
    setDirectiveStatus("보내는 중…");
    api("/api/muse-chat/send", {
      method: "POST",
      body: { message: text, source: state.target, meeting_turns: 1 },
    })
      .then(function (data) {
        var item = data.item || {};
        state.sent.set(item.id, {
          message: text,
          source: state.target,
          created_at: item.created_at,
        });
        el.directiveInput.value = "";
        setDirectiveStatus(
          labelFor(state.target) + "에게 보냈어요. 25초마다 답변을 확인합니다."
        );
        showToast("질문을 보냈어요.");
        pollDirective({ quiet: true });
      })
      .catch(function (error) {
        if (error.status === 401) return;
        setDirectiveStatus(error.message || "보내지 못했어요.");
      })
      .then(function () {
        state.busy = false;
        el.directiveSend.disabled = false;
      });
  }

  function pollDirective(options) {
    options = options || {};
    if (PREVIEW || !state.session) return;
    api("/api/muse-chat/replies?limit=50")
      .then(function (data) {
        var items = data.items || [];
        var fresh = [];
        items.forEach(function (item) {
          if (state.sent.has(item.id) && !state.answers.has(item.id)) {
            state.answers.set(item.id, item);
            fresh.push(item.id);
          }
        });
        renderAnswers();
        if (fresh.length) {
          ackItems(fresh);
          if (!options.quiet) showToast("새 답변이 도착했어요.");
        }
        if (!options.quiet) {
          setDirectiveStatus(
            "25초마다 답변을 확인합니다 · 마지막 확인 " + formatTime(new Date().toISOString())
          );
        } else if (state.answers.size === 0) {
          setDirectiveStatus("25초마다 답변을 확인해요.");
        }
      })
      .catch(function (error) {
        if (error.status === 401) return;
        if (!options.quiet) setDirectiveStatus(error.message || "답변을 확인하지 못했어요.");
      });
  }

  function renderAnswers() {
    el.directiveAnswers.innerHTML = "";
    if (!state.answers.size) {
      var empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "아직 답변이 없어요.";
      el.directiveAnswers.appendChild(empty);
      return;
    }
    var list = Array.from(state.answers.values()).sort(function (a, b) {
      return String(a.replied_at || "").localeCompare(String(b.replied_at || ""));
    });
    list.reverse().forEach(function (item) {
      var question = state.sent.get(item.id) || {};
      var card = document.createElement("div");
      card.className = "answer";

      var q = document.createElement("p");
      q.className = "answer-q";
      q.textContent = "Q. " + (question.message || item.topic || "(질문)");
      card.appendChild(q);

      var body = document.createElement("p");
      body.className = "answer-body";
      body.textContent = item.reply || "";
      card.appendChild(body);

      var meta = document.createElement("p");
      meta.className = "answer-meta";
      meta.textContent =
        labelFor(item.source) + " · " + formatTime(item.replied_at || item.created_at);
      card.appendChild(meta);

      el.directiveAnswers.appendChild(card);
    });
  }

  function ackItems(ids) {
    if (PREVIEW || !ids.length) return;
    var todo = ids.filter(function (id) {
      return !state.acked.has(id);
    });
    if (!todo.length) return;
    todo.forEach(function (id) {
      state.acked.add(id);
    });
    api("/api/muse-chat/ack", { method: "POST", body: { ids: todo } }).catch(function () {
      todo.forEach(function (id) {
        state.acked.delete(id);
      });
    });
  }

  // -------------------------------------------------------------- 탭 2 · 에이전트 채팅방
  // ---------------------------------------------------- 브라우저 보관함(localStorage)
  // Render 무료 릴레이가 잠들면 임시 저장소(/tmp)가 비어 서버 피드가 [] 이 된다.
  // 그래서 화면에 올라온 대화를 이 브라우저에 남겨 두고, 서버 피드와 id 로 합쳐서 보여 준다.
  // (서버·환경변수·DB 를 새로 두지 않는 순수 클라이언트 보관이다. 비밀값은 저장하지 않는다.)
  function archiveKey() {
    var email = (state.session && state.session.email) || "";
    return STORAGE.chatHistory + (email ? ":" + String(email).toLowerCase() : "");
  }

  function isFeedItem(item) {
    return Boolean(item && typeof item === "object" && typeof item.id === "string" && item.id);
  }

  // 보관에는 화면에 쓰는 칸만 남긴다(크기를 예측할 수 있게).
  function pickItem(item) {
    var copy = {};
    ARCHIVE_FIELDS.forEach(function (key) {
      if (Object.prototype.hasOwnProperty.call(item, key)) copy[key] = item[key];
    });
    return copy;
  }

  function compareFeed(a, b) {
    var ka = String(a.created_at || "");
    var kb = String(b.created_at || "");
    if (ka !== kb) return ka < kb ? -1 : 1;
    var ia = String(a.id || "");
    var ib = String(b.id || "");
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  }

  function capArchive(items) {
    var sorted = (items || []).filter(isFeedItem).slice().sort(compareFeed);
    return sorted.length > ARCHIVE_LIMIT ? sorted.slice(sorted.length - ARCHIVE_LIMIT) : sorted;
  }

  // 보관본을 먼저 깔고 같은 id 는 서버 값으로 덮는다(서버가 최신).
  // 다만 서버가 null 로 보낸 칸(예: 아직 답이 없는 reply)은 보관본을 지킨다.
  function mergeFeed(serverItems, savedItems) {
    var byId = new Map();
    (savedItems || []).forEach(function (item) {
      if (isFeedItem(item)) byId.set(item.id, pickItem(item));
    });
    (serverItems || []).forEach(function (item) {
      if (!isFeedItem(item)) return;
      var merged = byId.get(item.id) || {};
      var fresh = pickItem(item);
      Object.keys(fresh).forEach(function (key) {
        if (fresh[key] !== null && fresh[key] !== undefined) merged[key] = fresh[key];
      });
      byId.set(item.id, merged);
    });
    return Array.from(byId.values()).sort(compareFeed);
  }

  function readArchive() {
    var empty = { items: [], clearedAt: null };
    var raw = null;
    try {
      raw = window.localStorage.getItem(archiveKey());
    } catch (err) {
      return empty; // 사파리 프라이빗 모드 등
    }
    if (!raw) return empty;
    var parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return empty;
    }
    var items = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.items) ? parsed.items : [];
    var clearedAt =
      parsed && !Array.isArray(parsed) && typeof parsed.cleared_at === "string" ? parsed.cleared_at : null;
    return { items: capArchive(items.map(pickItem)), clearedAt: clearedAt };
  }

  // items 를 보관함에 쓴다. cleared_at 은 '정리한 시각'만 기록하고, 대화 항목은 지우지 않는다.
  function writeArchive(items, clearedAt) {
    if (PREVIEW) return; // 미리보기 샘플 대화는 보관하지 않는다
    if (!state.session) return;
    var capped = capArchive(items);
    var body = JSON.stringify(capped);
    while (capped.length > 1 && body.length > ARCHIVE_MAX_CHARS) {
      capped = capped.slice(Math.ceil(capped.length / 10)); // 오래된 것부터 버린다
      body = JSON.stringify(capped);
    }
    var cleared = clearedAt || null;
    var signature = JSON.stringify({ cleared_at: cleared, items: capped });
    if (signature === state.archiveBody) return; // 28초마다 같은 내용을 다시 쓰지 않는다
    try {
      window.localStorage.setItem(
        archiveKey(),
        JSON.stringify({
          version: 1,
          saved_at: new Date().toISOString(),
          cleared_at: cleared,
          items: capped,
        })
      );
      state.archiveBody = signature;
    } catch (err) {
      /* 용량 초과·프라이빗 모드 — 보관만 못 할 뿐 화면은 그대로 쓴다 */
    }
  }

  // 로그인 뒤 처음 한 번만: 보관본을 읽어 화면 상태(정리 여부)와 피드를 맞춘다.
  function loadArchive() {
    if (state.archiveLoaded) return;
    state.archiveLoaded = true;
    var archive = readArchive();
    state.archive = archive.items;
    state.cleared = Boolean(archive.clearedAt);
    state.clearedAt = archive.clearedAt;
    el.undoBtn.classList.toggle("hidden", !state.cleared);
    if (archive.items.length) {
      // 서버 응답을 기다리지 않고 지난 대화부터 보여 준다(릴레이가 자고 있어도 화면은 남는다).
      state.feed = archive.items.slice();
      renderChat();
      updateChatStatus();
    }
  }

  function loadFeed(options) {
    options = options || {};
    if (PREVIEW || !state.session) return;
    loadArchive();
    api("/api/agent-chat/feed")
      .then(function (data) {
        var serverItems = (data.items || []).filter(isFeedItem);
        state.serverIds = new Set(
          serverItems.map(function (item) {
            return item.id;
          })
        );
        // 서버가 [] 를 돌려줘도(=/tmp 초기화) 보관본을 빈 배열로 덮지 않고 합친다.
        var merged = capArchive(mergeFeed(serverItems, state.archive));
        state.feed = merged;
        state.archive = merged;
        writeArchive(merged, state.cleared ? state.clearedAt : null);
        renderChat();
        updateChatStatus();
        setNodeText(el.syncLine, "마지막 동기화 " + formatTime(data.server_time));
        // 화면에 올라온 대화는 바로 확인 처리한다(서버가 오래된 항목을 100건까지만 남기고 지울 수 있게).
        // 대기 중인 항목과, 보관본에만 남은 지난 대화는 확인 요청을 보내지 않는다.
        ackItems(
          merged
            .filter(function (item) {
              return item.status === "done" && item.acked === false && state.serverIds.has(item.id);
            })
            .map(function (item) {
              return item.id;
            })
        );
        if (!options.quiet && !state.feed.length) {
          setNodeText(el.chatStatus, "아직 대화가 없어요. 첫 질문을 보내 보세요.");
        }
      })
      .catch(function (error) {
        if (error.status === 401) return;
        setNodeText(el.chatStatus, error.message || "대화를 불러오지 못했어요.");
        if (state.feedRendered !== true) renderChat();
      });
  }

  function makeAvatar(who) {
    var avatar = document.createElement("div");
    avatar.className = "avatar " + who;
    avatar.textContent = who === "me" ? "나" : who === "pickle" ? "피" : "뮤";
    avatar.setAttribute("aria-hidden", "true");
    return avatar;
  }

  function makeBubbleRow(options) {
    var row = document.createElement("div");
    row.className = "row " + (options.who === "me" ? "me" : "ai");
    row.appendChild(makeAvatar(options.who));

    var stack = document.createElement("div");
    stack.className = "stack";

    if (options.who !== "me") {
      var name = document.createElement("span");
      name.className = "name";
      name.textContent = options.name || "";
      stack.appendChild(name);
    }

    var bubble = document.createElement("div");
    bubble.className = "bubble " + options.who;
    bubble.textContent = options.text || "";
    stack.appendChild(bubble);

    var meta = document.createElement("div");
    meta.className = "meta";
    if (options.turnBadge) {
      var badge = document.createElement("span");
      badge.className = "turn-badge";
      badge.textContent = options.turnBadge;
      meta.appendChild(badge);
    }
    var time = document.createElement("span");
    time.textContent = options.time || "";
    meta.appendChild(time);
    stack.appendChild(meta);

    row.appendChild(stack);
    return row;
  }

  function renderChat() {
    var feed = el.chatFeed;
    var stickToBottom =
      state.feedRendered !== true ||
      feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48;
    feed.innerHTML = "";
    var all = (state.feed || []).slice().sort(compareFeed);
    var clearedAt = state.cleared && state.clearedAt ? state.clearedAt : null;
    // '정리' 는 화면만 접는다. 보관본은 그대로 두고, 정리한 시각 뒤에 온 대화는 계속 보인다.
    var items = clearedAt
      ? all.filter(function (item) {
          return String(item.created_at || "") > clearedAt;
        })
      : all;
    var hiddenCount = all.length - items.length;
    if (!items.length) {
      var empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = clearedAt && hiddenCount
        ? "화면에서만 정리했어요. 지난 대화 " +
          hiddenCount +
          "건은 이 브라우저에 그대로 보관 중이고, 되돌리기로 다시 볼 수 있어요."
        : "아직 대화가 없어요. 아래에서 첫 질문을 보내 보세요.";
      el.chatFeed.appendChild(empty);
      return;
    }

    var lastDay = "";
    items.forEach(function (item) {
      var day = dayLabel(item.created_at);
      if (day && day !== lastDay) {
        lastDay = day;
        var line = document.createElement("span");
        line.className = "dayline";
        line.textContent = day;
        el.chatFeed.appendChild(line);
      }

      var turnBadge = item.meeting_id
        ? "회의 " + (item.turn_index || 1) + "/" + (item.max_turns || 1)
        : "";

      if (item.meeting_id && Number(item.turn_index) > 1) {
        // 2턴 이후 중계문은 말풍선 대신 가운데 한 줄 배지로 접는다(펼치기 없음).
        var relay = document.createElement("div");
        relay.className = "relay-badge";
        relay.textContent =
          "🤝 회의 " +
          item.turn_index +
          "/" +
          item.max_turns +
          " · " +
          labelFor(item.source) +
          "에게 전달 중";
        el.chatFeed.appendChild(relay);
      } else {
        el.chatFeed.appendChild(
          makeBubbleRow({
            who: "me",
            text: stripMeetingHeader(item.message),
            time: formatTime(item.created_at),
            turnBadge: turnBadge,
          })
        );
      }

      if (item.reply) {
        var who = whoFor(item.source);
        el.chatFeed.appendChild(
          makeBubbleRow({
            who: who,
            name: labelFor(item.source),
            text: item.reply,
            time: formatTime(item.replied_at),
            turnBadge: turnBadge,
          })
        );
      }
    });

    state.feedRendered = true;
    if (stickToBottom) {
      feed.scrollTop = feed.scrollHeight;
    }
  }

  function updateChatStatus() {
    var pending = (state.feed || []).filter(function (item) {
      // 보관본에만 남은 지난 대기 항목은 서버에 없어 답이 오지 않는다 — 기다림으로 세지 않는다.
      return item.status === "pending" && state.serverIds.has(item.id);
    });
    var inMeeting = pending.filter(function (item) {
      return item.meeting_id;
    });
    if (!pending.length) {
      setNodeText(el.chatStatus, "대기 중인 질문이 없어요 · 28초마다 대화를 맞춰요.");
      return;
    }
    if (inMeeting.length) {
      var head = inMeeting[0];
      setNodeText(
        el.chatStatus,
        "다음 답변을 기다려요 · 회의 " +
          head.turn_index +
          "/" +
          head.max_turns +
          " 진행 중 · 28초마다 대화를 맞춰요."
      );
    } else {
      setNodeText(el.chatStatus, "다음 답변을 기다려요 · 28초마다 대화를 맞춰요.");
    }
  }

  function sendChat() {
    if (state.busy) return;
    var text = el.chatInput.value.trim();
    if (!text) {
      showToast("보낼 내용을 적어 주세요.");
      return;
    }
    var body =
      state.mode === "meeting"
        ? { message: text, meeting_turns: state.turns }
        : { message: text, source: "web", meeting_turns: 1 };

    state.busy = true;
    el.chatSend.disabled = true;
    api("/api/muse-chat/send", { method: "POST", body: body })
      .then(function () {
        el.chatInput.value = "";
        state.cleared = false;
        state.clearedAt = null;
        el.undoBtn.classList.add("hidden");
        showToast(
          state.mode === "meeting"
            ? "자동 회의 " + state.turns + "턴을 시작했어요."
            : "질문을 보냈어요."
        );
        return loadFeed({ quiet: true });
      })
      .catch(function (error) {
        if (error.status === 401) return;
        setNodeText(el.chatStatus, error.message || "보내지 못했어요.");
      })
      .then(function () {
        state.busy = false;
        el.chatSend.disabled = false;
      });
  }

  function setMode(mode) {
    state.mode = mode === "meeting" ? "meeting" : "single";
    try {
      sessionStorage.setItem(STORAGE.mode, state.mode);
    } catch (err) {
      /* noop */
    }
    var isMeeting = state.mode === "meeting";
    el.modeSingle.classList.toggle("active", !isMeeting);
    el.modeMeeting.classList.toggle("active", isMeeting);
    el.turnPills.classList.toggle("hidden", !isMeeting);
    el.chatInput.placeholder = isMeeting
      ? "회의 안건을 적어 주세요 (예: 주말 육아 콘텐츠 3편 구성)"
      : "뮤즈에게 한 번 물어보기";
    el.composerHint.textContent = isMeeting
      ? "뮤즈가 시작하고 피클과 " + state.turns + "턴까지 주고받아요. 마지막 턴에서 멈춥니다."
      : "메타 뮤즈가 한 번 답하고 끝나요.";
  }

  function setTurns(turns) {
    var allowed = [4, 6, 8];
    state.turns = allowed.indexOf(Number(turns)) >= 0 ? Number(turns) : 4;
    try {
      sessionStorage.setItem(STORAGE.turns, String(state.turns));
    } catch (err) {
      /* noop */
    }
    Array.prototype.forEach.call(el.turnPills.querySelectorAll(".pill"), function (pill) {
      var isActive = Number(pill.getAttribute("data-turns")) === state.turns;
      pill.classList.toggle("active", isActive);
      pill.setAttribute("aria-pressed", String(isActive));
    });
    setMode(state.mode);
  }

  // -------------------------------------------------------------- 미리보기(390px 확인용)
  function previewItems() {
    var now = Date.now();
    function at(minutesAgo) {
      return new Date(now - minutesAgo * 60000).toISOString();
    }
    return [
      {
        id: "demo-1",
        meeting_id: "mtg_demo",
        topic: "주말 육아 콘텐츠 3편 구성",
        turn_index: 1,
        max_turns: 4,
        turns_left: 3,
        source: "agent-room",
        status: "done",
        message: "[자동 회의 1/4] 주말 육아 콘텐츠 3편 구성",
        reply:
          "주말 아빠 육아 루틴을 3편으로 나눠 보면 좋겠어요. 1편 아침 준비, 2편 외출 준비물, 3편 저녁 재우기 루틴입니다.",
        created_at: at(52),
        replied_at: at(51),
        acked: true,
      },
      {
        id: "demo-2",
        meeting_id: "mtg_demo",
        topic: "주말 육아 콘텐츠 3편 구성",
        turn_index: 2,
        max_turns: 4,
        turns_left: 2,
        source: "pickle",
        status: "done",
        message: "[자동 회의 2/4] 주말 육아 콘텐츠 3편 구성",
        reply:
          "1편은 실제로 해 봤으니 사진 4장이 있어요. 2편 외출 준비물은 기저귀 가방 실사용컷으로, 3편은 재우기 루틴 시간대 기록으로 만들 수 있습니다.",
        created_at: at(51),
        replied_at: at(49),
        acked: true,
      },
      {
        id: "demo-3",
        meeting_id: "mtg_demo",
        topic: "주말 육아 콘텐츠 3편 구성",
        turn_index: 3,
        max_turns: 4,
        turns_left: 1,
        source: "agent-room",
        status: "done",
        message: "[자동 회의 3/4] 주말 육아 콘텐츠 3편 구성",
        reply:
          "제목은 모델명보다 상황으로 잡는 게 좋아요. '신생아 외출 준비물 7가지, 실제로 챙긴 것만' 같은 식으로요.",
        created_at: at(49),
        replied_at: at(47),
        acked: true,
      },
      {
        id: "demo-4",
        meeting_id: "mtg_demo",
        topic: "주말 육아 콘텐츠 3편 구성",
        turn_index: 4,
        max_turns: 4,
        turns_left: 0,
        source: "pickle",
        status: "done",
        message: "[자동 회의 4/4] 주말 육아 콘텐츠 3편 구성",
        reply:
          "정리하면 토요일 09시에 1편, 18시에 2편, 일요일 09시에 3편을 올리면 됩니다. 원고와 사진은 제가 준비해 둘게요.",
        created_at: at(47),
        replied_at: at(45),
        acked: true,
      },
      {
        id: "demo-5",
        meeting_id: null,
        topic: null,
        turn_index: 1,
        max_turns: 1,
        turns_left: 0,
        source: "web",
        status: "pending",
        message: "하티 예방접종 일정 정리해 줘",
        reply: null,
        created_at: at(3),
        replied_at: null,
        acked: false,
      },
    ];
  }

  function startPreview() {
    state.session = { token: "preview", email: "미리보기", name: "" };
    state.sent.set("demo-d", { message: "이번 주 블로그 글 소재 3개만 뽑아 줘", source: "agent-room" });
    state.answers.set("demo-d", {
      id: "demo-d",
      source: "agent-room",
      reply:
        "1) 신생아 밤중 수유 준비물 2) 겨울 아기 목욕 순서 3) 아빠 육아 4주 기록. 세 가지 모두 실제 사용컷으로 쓰기 좋아요.",
      replied_at: new Date(Date.now() - 8 * 60000).toISOString(),
    });
    el.previewBanner.classList.remove("hidden");
    el.loginScreen.classList.add("hidden");
    el.appScreen.classList.remove("hidden");
    el.logoutBtn.classList.add("hidden");
    setNodeText(el.who, "미리보기 화면");
    setNodeText(el.syncLine, "미리보기");
    state.feed = previewItems();
    state.serverIds = new Set(
      state.feed.map(function (item) {
        return item.id;
      })
    );
    setMode(state.mode);
    setTurns(state.turns);
    var tab = params.get("tab") === "chat" ? "chat" : "directive";
    switchTab(tab, { silent: true });
    renderChat();
    updateChatStatus();
    renderAnswers();
  }

  // -------------------------------------------------------------- 시작
  function boot() {
    el.loginScreen = $("login-screen");
    el.appScreen = $("app-screen");
    el.loginNote = $("login-note");
    el.configWarning = $("config-warning");
    el.googleButton = $("google-button");
    el.logoutBtn = $("logout-btn");
    el.previewBanner = $("preview-banner");
    el.who = $("who");
    el.syncLine = $("sync-line");
    el.tabBtnDirective = $("tab-btn-directive");
    el.tabBtnChat = $("tab-btn-chat");
    el.tabDirective = $("tab-directive");
    el.tabChat = $("tab-chat");
    el.targetRow = $("target-row");
    el.directiveInput = $("directive-input");
    el.directiveSend = $("directive-send");
    el.directiveStatus = $("directive-status");
    el.directiveAnswers = $("directive-answers");
    el.directiveRefresh = $("directive-refresh");
    el.chatFeed = $("chat-feed");
    el.chatStatus = $("chat-status");
    el.chatInput = $("chat-input");
    el.chatSend = $("chat-send");
    el.modeSingle = document.querySelector('.mode[data-mode="single"]');
    el.modeMeeting = document.querySelector('.mode[data-mode="meeting"]');
    el.turnPills = $("turn-pills");
    el.composerHint = $("composer-hint");
    el.tidyBtn = $("tidy-btn");
    el.undoBtn = $("undo-btn");
    el.toast = $("toast");

    // 탭
    el.tabBtnDirective.addEventListener("click", function () {
      switchTab("directive");
    });
    el.tabBtnChat.addEventListener("click", function () {
      switchTab("chat");
    });

    // 비서실 지시
    el.directiveRefresh.textContent = "새로고침";
    el.targetRow.addEventListener("click", function (event) {
      var button = event.target.closest(".target");
      if (!button) return;
      state.target = button.getAttribute("data-target") === "pickle" ? "pickle" : "agent-room";
      Array.prototype.forEach.call(el.targetRow.querySelectorAll(".target"), function (node) {
        node.classList.toggle("active", node === button);
      });
    });
    el.directiveSend.addEventListener("click", sendDirective);
    el.directiveRefresh.addEventListener("click", function () {
      pollDirective({ quiet: false });
    });

    // 채팅방
    el.chatSend.addEventListener("click", sendChat);
    el.modeSingle.addEventListener("click", function () {
      setMode("single");
    });
    el.modeMeeting.addEventListener("click", function () {
      setMode("meeting");
    });
    el.turnPills.addEventListener("click", function (event) {
      var pill = event.target.closest(".pill");
      if (!pill) return;
      setTurns(Number(pill.getAttribute("data-turns")));
    });
    el.tidyBtn.addEventListener("click", function () {
      state.cleared = true;
      state.clearedAt = new Date().toISOString();
      el.undoBtn.classList.remove("hidden");
      renderChat();
      // 대화 항목은 지우지 않고 '정리한 시각'만 남긴다(되돌리기·새 대화가 그대로 동작).
      writeArchive(state.feed, state.clearedAt);
      showToast("화면에서만 정리했어요. 기록은 이 브라우저에 그대로 보관돼요.");
    });
    el.undoBtn.addEventListener("click", function () {
      state.cleared = false;
      state.clearedAt = null;
      el.undoBtn.classList.add("hidden");
      renderChat();
      writeArchive(state.feed, null);
      showToast("정리하기 전으로 되돌렸어요.");
    });

    // 로그아웃(GIS 계정 선택까지 끊으려면 revoke 가 필요하지만, 세션만 지우면 충분하다)
    el.logoutBtn.addEventListener("click", function () {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        try {
          window.google.accounts.id.disableAutoSelect();
        } catch (err) {
          /* noop */
        }
      }
      stopTimers();
      clearSession();
      // 보관함(localStorage)은 이 기기에 남겨 둔다. 다음 로그인 때 같은 계정이면 그대로 다시 보인다.
      state.feed = [];
      state.archive = [];
      state.archiveLoaded = false;
      state.archiveBody = null;
      state.serverIds = new Set();
      state.cleared = false;
      state.clearedAt = null;
      state.feedRendered = false;
      el.undoBtn.classList.add("hidden");
      state.sent.clear();
      state.answers.clear();
      showLogin("로그아웃했어요.");
    });

    if (PREVIEW) {
      startPreview();
      return;
    }

    var session = readSession();
    if (!session) {
      showLogin("");
      return;
    }
    state.session = session;
    api("/api/auth/me")
      .then(function (data) {
        saveSession({
          token: session.token,
          email: data.email || session.email,
          name: data.name || session.name,
          exp: session.exp,
        });
        enterApp();
      })
      .catch(function () {
        if (!state.session) return; // 401 로 이미 로그인 화면으로 갔다
        showLogin("로그인 상태를 확인하지 못했어요. 다시 로그인해 주세요.");
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
