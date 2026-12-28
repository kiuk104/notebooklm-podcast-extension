const scanBtn = document.getElementById("scan");
const scanAllBtn = document.getElementById("scan-all");
const statusEl = document.getElementById("status");
const coverEl = document.getElementById("cover");
const nbTitleEl = document.getElementById("nb-title");
const nbDateEl = document.getElementById("nb-date");
const cardsEl = document.getElementById("cards");
const bulkBarEl = document.getElementById("bulk-bar");
const selectAllEl = document.getElementById("select-all");
const bulkDlBtn = document.getElementById("bulk-dl");
const versionLineEl = document.getElementById("version-line");

// i18n: 옵션 페이지에서 사용자가 선택한 uiLang (chrome.storage.sync, 다기기 동기화)
// 또는 chrome.i18n.getUILanguage() (Chrome 브라우저 UI 언어) 기준. popup 자체엔
// 셀렉터 없음 — 옵션 페이지 셀렉터가 single source of truth. popup 매번 첫 오픈 시
// 초기화. sync 비어있으면 옛 local 위치도 fallback (background.js 의 마이그레이션이
// 완료되기 전 popup 이 먼저 열리는 경우 안전망).
async function initI18n() {
  const [s, l] = await Promise.all([
    chrome.storage.sync.get(["uiLang"]).catch(() => ({})),
    chrome.storage.local.get(["uiLang"]).catch(() => ({})),
  ]);
  let lang = s.uiLang ?? l.uiLang;
  if (!lang) {
    const chromeLang = (chrome.i18n?.getUILanguage?.() || navigator.language || "ko").toLowerCase().slice(0, 2);
    lang = chromeLang;
  }
  i18nSetLang(["ko", "en", "de"].includes(lang) ? lang : "ko");
  // bulk-dl 초기 텍스트 — data-i18n 으론 못 잡음 (선택 카운트가 동적).
  bulkDlBtn.textContent = t("popup.bulkDl", { n: 0 });
  // version line — data-i18n 이 textContent 를 이미 채웠으니 그 위에 prefix.
  if (versionLineEl) {
    const v = chrome.runtime.getManifest().version;
    versionLineEl.textContent = `v${v} · ${versionLineEl.textContent}`;
  }
}

// episodeTitle → state span. background 의 push:result 메시지를 받았을 때 매칭용.
const stateByTitle = new Map();
// episodeTitle → { checkbox, btn }. bulk 진행 중 disable / re-enable.
const controlsByTitle = new Map();

// 현재 popup 의 모드 — "single" (active 노트북 스캔 결과) 또는 "all" (cross-notebook
// 결과). 모드에 따라 [선택 받기] 가 active tab 의 content script 직접 호출 vs.
// background 의 bulk:remote 호출로 분기.
let viewMode = "single";
// "all" 모드일 때 카드 → notebookUrl 매핑. notebookUrl + cardIndex 로 다운로드 라우팅.
const cardMeta = new Map(); // li → { notebookUrl, cardIndex, episodeTitle, isPlaceholder, alreadyPushed }

function setStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = "status" + (kind ? " " + kind : "");
}

async function activeNotebookTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  // NotebookLM 은 2026-08 "Gemini Notebook" 리브랜딩으로 notebook.google.com 도메인으로
  // 이동 (구 notebooklm.google.com 은 redirect). 두 호스트 모두 허용 (§33).
  if (!/^https:\/\/(notebook|notebooklm)\.google\.com\/notebook\//.test(tab?.url || "")) {
    return null;
  }
  return tab;
}

function setRow(state, kind, text, title = "") {
  state.className = "ep-state" + (kind ? " " + kind : "");
  state.textContent = text;
  state.title = title;
}

function shortIdOf(artifactId) {
  if (!artifactId) return "";
  const m = /^([0-9a-f]{8})/.exec(artifactId);
  return m ? m[1] : "";
}

// cover-subtitle-date 의 title 속성은 Date.toString() 포맷
// ("Wed May 21 2025 11:10:26 GMT+0200 …") 라 Date.parse 가 그대로 처리.
// 파싱 실패(dateAttr 빈 값 등)는 -Infinity 로 목록 맨 뒤로 보낸다.
function coverCreatedMs(nb) {
  const s = nb?.cover?.dateAttr || "";
  const t = s ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? -Infinity : t;
}

function clearList() {
  cardsEl.innerHTML = "";
  stateByTitle.clear();
  controlsByTitle.clear();
  cardMeta.clear();
  bulkBarEl.style.display = "none";
}

function appendCardRow({ idx, audio, alreadyPushed, isSkipped, notebookUrl, isRemote, tabId }) {
  const li = document.createElement("li");

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "sel";
  // 우선순위: pushed > skipped > placeholder > new. skipped/placeholder 는 비활성.
  // skipped 는 사용자가 영구 제외한 카드 — runBulkRemote choke-point 가 어차피 거르므로
  // 다시 "신규" 로 잡혀 기본 체크되지 않게 막는다 (options renderPickTree 와 동일 처리).
  if (isSkipped && !alreadyPushed) {
    checkbox.disabled = true;
    checkbox.checked = false;
    checkbox.title = t("popup.skipped.tip");
  } else if (audio.isPlaceholder) {
    checkbox.disabled = true;
    checkbox.checked = false;
    checkbox.title = t("popup.placeholder.cbTip");
  } else {
    checkbox.checked = !alreadyPushed;
  }
  checkbox.addEventListener("change", refreshBulkBar);

  const titleStr = audio.title || t("popup.untitled");
  const title = document.createElement("span");
  title.className = "ep-title";
  title.title = titleStr;
  title.textContent = `${idx + 1}. ${titleStr}`;

  const state = document.createElement("span");
  state.className = "ep-state";
  if (audio.title) stateByTitle.set(audio.title, state);

  const sid = shortIdOf(audio.artifactId);
  const skippedActive = isSkipped && !alreadyPushed;

  const btn = document.createElement("button");
  btn.className = "dl";
  btn.textContent = t("popup.cardDl");
  if (alreadyPushed) {
    setRow(state, "muted", t("popup.alreadyPushed"), t("popup.alreadyPushed.tip"));
  } else if (isSkipped) {
    // 스킵 카드는 받기 대신 [스킵 해제] 노출 — 받기 버튼은 숨김 (해제 시 되살림).
    btn.style.display = "none";
    setRow(state, "muted", t("popup.skipped"), t("popup.skipped.tip"));
  } else if (audio.isPlaceholder) {
    btn.disabled = true;
    btn.title = t("popup.placeholder.btnTip");
    setRow(state, "muted", t("popup.placeholder.state"), t("popup.placeholder.stateTip"));
  }
  btn.addEventListener("click", () => {
    if (isRemote) {
      // remote 단건도 bulk:remote 1건으로 처리.
      runBulkRemote([{
        notebookUrl, cardIndex: idx,
        artifactId: audio.artifactId || "",
        episodeTitle: audio.title,
      }]);
    } else {
      downloadOneSingle(tabId, idx, audio.artifactId);
    }
  });

  // [스킵 해제] — 영구 스킵을 풀고 이 행을 일반 신규 카드로 전환 (체크박스/받기 활성).
  // 스킵됐고 아직 push 안 된 카드에만. (이미 받은 카드는 스킵 여부 무관 — 안 띄움.)
  const unskipBtn = document.createElement("button");
  unskipBtn.className = "unskip";
  unskipBtn.textContent = t("popup.unskip");
  unskipBtn.title = t("popup.unskip.tip");
  if (!skippedActive) unskipBtn.style.display = "none";
  unskipBtn.addEventListener("click", async () => {
    if (!sid) return;
    unskipBtn.disabled = true;
    setRow(state, "", t("popup.unskip.doing"));
    let resp;
    try {
      resp = await chrome.runtime.sendMessage({ type: "skip:remove", shortId: sid });
    } catch (e) {
      resp = { ok: false, error: e.message };
    }
    if (!resp?.ok) {
      setRow(state, "err", "✗", resp?.error || t("popup.unskip.fail"));
      unskipBtn.disabled = false;
      return;
    }
    // 해제 성공 — 일반 신규 카드로 전환.
    unskipBtn.style.display = "none";
    setRow(state, "", "");
    btn.style.display = "";
    btn.disabled = false;
    btn.title = "";
    checkbox.disabled = false;
    checkbox.checked = true;
    const meta = cardMeta.get(li);
    if (meta) meta.isSkipped = false;
    refreshBulkBar();
  });

  li.append(checkbox, title, state, btn, unskipBtn);
  cardsEl.appendChild(li);

  cardMeta.set(li, {
    notebookUrl,
    cardIndex: idx,
    artifactId: audio.artifactId || "",
    episodeTitle: audio.title,
    isPlaceholder: audio.isPlaceholder,
    alreadyPushed,
    isSkipped: skippedActive,
    isRemote,
  });
  if (audio.title) controlsByTitle.set(audio.title, { checkbox, btn });
}

function appendNotebookHeader({ title, dateAttr, audios }) {
  const li = document.createElement("li");
  li.className = "nb-header";
  const tEl = document.createElement("span");
  tEl.className = "nb-h-title";
  tEl.textContent = title || t("popup.untitled");
  const d = document.createElement("span");
  d.className = "nb-h-date";
  d.textContent = dateAttr ? `· ${dateAttr.split(" ").slice(1, 4).join(" ")}` : "";
  li.append(tEl, d);
  if (!audios || audios.length === 0) {
    const empty = document.createElement("span");
    empty.className = "nb-h-empty";
    empty.textContent = t("popup.notebookEmpty");
    li.appendChild(empty);
  }
  cardsEl.appendChild(li);
}

function refreshBulkBar() {
  const eligible = cardsEl.querySelectorAll('input.sel:not(:disabled)').length;
  if (eligible === 0) {
    bulkBarEl.style.display = "none";
    return;
  }
  bulkBarEl.style.display = "flex";
  const selected = cardsEl.querySelectorAll('input.sel:checked').length;
  bulkDlBtn.textContent = t("popup.bulkDl", { n: selected });
  bulkDlBtn.disabled = selected === 0;
  if (selected === 0) {
    selectAllEl.checked = false;
    selectAllEl.indeterminate = false;
  } else if (selected === eligible) {
    selectAllEl.checked = true;
    selectAllEl.indeterminate = false;
  } else {
    selectAllEl.checked = false;
    selectAllEl.indeterminate = true;
  }
}

selectAllEl.addEventListener("change", () => {
  const checked = selectAllEl.checked;
  cardsEl.querySelectorAll('input.sel:not(:disabled)').forEach((cb) => {
    cb.checked = checked;
  });
  refreshBulkBar();
});

// ----- Single 모드 다운로드 (active 탭의 content script 직접 호출) -----

async function downloadOneSingle(tabId, index, artifactId) {
  const liEls = cardsEl.querySelectorAll("li");
  // single 모드는 헤더 없이 카드만 있으므로 nth li = idx 와 일치 — viewMode === "single".
  const li = liEls[index];
  if (!li) return;
  const checkbox = li.querySelector("input.sel");
  const btn = li.querySelector("button.dl");
  const state = li.querySelector(".ep-state");
  if (checkbox) checkbox.disabled = true;
  if (btn) btn.disabled = true;
  setRow(state, "", t("popup.dl.fetching"));
  let resp;
  try {
    resp = await chrome.tabs.sendMessage(tabId, { type: "download", index, artifactId });
  } catch (e) {
    setRow(state, "err", "✗", e.message);
    if (btn) btn.disabled = false;
    if (checkbox) checkbox.disabled = false;
    return;
  }
  if (resp?.ok) {
    setRow(state, "ok", t("popup.dl.fetched"));
  } else {
    setRow(state, "err", "✗", resp?.error || t("popup.dl.fail"));
    if (btn) btn.disabled = false;
    if (checkbox) checkbox.disabled = false;
    return;
  }
  if (resp.episodeTitle) await awaitPushResult(resp.episodeTitle);
  if (btn) btn.disabled = false;
  if (checkbox) checkbox.disabled = false;
}

// background.js 의 PUSH_HARD_TIMEOUT (900_000ms, 15분) 과 일치 — 큰 파일 (40MB+) push 가
// 3분 넘어도 popup 이 먼저 포기해 결과가 표시되지 않던 버그 수정.
function awaitPushResult(episodeTitle, timeoutMs = 900_000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (msg) => {
      if (done) return;
      done = true;
      chrome.runtime.onMessage.removeListener(handler);
      clearTimeout(timer);
      resolve(msg);
    };
    const handler = (msg) => {
      if (msg?.type === "push:result" && msg.episodeTitle === episodeTitle) finish(msg);
    };
    chrome.runtime.onMessage.addListener(handler);
    const timer = setTimeout(() => finish({ timeout: true }), timeoutMs);
  });
}

// ----- Bulk 받기 (single + all 양쪽 진입점) -----

bulkDlBtn.addEventListener("click", async () => {
  const items = collectSelected();
  if (items.length === 0) return;
  if (viewMode === "single") {
    const tab = await activeNotebookTab();
    if (!tab) {
      setStatus(t("popup.notNotebookPage"), "error");
      return;
    }
    await runBulkLocal(tab.id, items);
  } else {
    runBulkRemote(items.map((i) => ({
      notebookUrl: i.notebookUrl, cardIndex: i.cardIndex,
      artifactId: i.artifactId, episodeTitle: i.episodeTitle,
    })));
  }
});

function collectSelected() {
  const out = [];
  cardsEl.querySelectorAll("li").forEach((li) => {
    const cb = li.querySelector("input.sel");
    if (!cb || !cb.checked) return;
    const meta = cardMeta.get(li);
    if (meta) out.push(meta);
  });
  return out;
}

async function runBulkLocal(tabId, items) {
  scanBtn.disabled = true;
  scanAllBtn.disabled = true;
  bulkDlBtn.disabled = true;
  selectAllEl.disabled = true;
  setStatus(t("popup.bulk.progress", { n: items.length, done: 0, total: items.length }), "");
  let done = 0;
  for (const item of items) {
    await downloadOneSingle(tabId, item.cardIndex, item.artifactId);
    done += 1;
    setStatus(t("popup.bulk.progress", { n: items.length, done, total: items.length }), "");
  }
  setStatus(t("popup.bulk.localDone", { n: items.length }), "success");
  scanBtn.disabled = false;
  scanAllBtn.disabled = false;
  selectAllEl.disabled = false;
  refreshBulkBar();
}

async function runBulkRemote(selections) {
  scanBtn.disabled = true;
  scanAllBtn.disabled = true;
  bulkDlBtn.disabled = true;
  selectAllEl.disabled = true;
  setStatus(t("popup.bulk.remoteStart", { n: selections.length }), "");
  // 시작 카드 상태 모두 "대기"
  for (const s of selections) {
    const state = stateByTitle.get(s.episodeTitle);
    if (state) setRow(state, "", t("popup.dl.waiting"));
  }
  const ack = await chrome.runtime.sendMessage({ type: "bulk:remote", selections });
  if (!ack?.ok) {
    setStatus(t("popup.bulk.startFail", { error: ack?.error || "?" }), "error");
    scanBtn.disabled = false;
    scanAllBtn.disabled = false;
    selectAllEl.disabled = false;
    refreshBulkBar();
  }
  // 완료는 onMessage 의 bulk:remote:done 에서 처리.
}

// ----- background → popup 이벤트 -----

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;

  if (msg.type === "push:result") {
    const state = stateByTitle.get(msg.episodeTitle);
    if (!state) return;
    const feedNote = feedSuffix(msg);
    if (msg.skipped) {
      const isWarn = msg.skipKind === "no-config";
      const label = isWarn ? t("popup.push.noconfig") : t("popup.push.skipped");
      setRow(state, isWarn ? "warn" : "ok", label + feedNote, msg.reason || "");
    } else if (msg.ok) {
      setRow(state, "ok", t("popup.push.ok") + feedNote, msg.filename);
    } else {
      setRow(state, "err", t("popup.push.fail"), msg.error || "");
    }
    return;
  }

  if (msg.type === "scan:all:progress") {
    if (msg.message) setStatus(msg.message, "");
    return;
  }

  if (msg.type === "scan:all:done") {
    if (!msg.ok) {
      setStatus(t("popup.scan.failPrefix", { error: msg.error }), "error");
      scanBtn.disabled = false;
      scanAllBtn.disabled = false;
      return;
    }
    renderAggregate(msg.notebooks, { cacheUsed: !!msg.cacheUsed, cacheAgeMs: msg.cacheAgeMs });
    return;
  }

  if (msg.type === "bulk:remote:progress") {
    if (msg.episodeTitle) {
      const state = stateByTitle.get(msg.episodeTitle);
      if (state) setRow(state, "", t("popup.dl.fetching"));
    } else if (msg.message) {
      setStatus(msg.message, "");
    }
    return;
  }

  if (msg.type === "bulk:remote:result") {
    const state = stateByTitle.get(msg.episodeTitle);
    if (state && !msg.ok) setRow(state, "err", "✗", msg.error || t("popup.dl.fail"));
    return;
  }

  if (msg.type === "bulk:remote:done") {
    if (msg.ok) {
      setStatus(t("popup.bulk.remoteDone", { n: msg.done }), "success");
    } else {
      setStatus(t("popup.bulk.startFail", { error: msg.error }), "error");
    }
    scanBtn.disabled = false;
    scanAllBtn.disabled = false;
    selectAllEl.disabled = false;
    refreshBulkBar();
    return;
  }
});

function feedSuffix(msg) {
  if (msg.feedError) return " ⚠ feed";
  if (msg.feed?.ok) return " + feed";
  return "";
}

// ----- 스캔: 단일 노트북 -----

scanBtn.addEventListener("click", async () => {
  scanBtn.disabled = true;
  scanAllBtn.disabled = true;
  setStatus(t("popup.scanning"));
  clearList();
  coverEl.style.display = "none";
  viewMode = "single";
  try {
    const tab = await activeNotebookTab();
    if (!tab) {
      setStatus(t("popup.notNotebookPage"), "error");
      return;
    }
    const resp = await chrome.tabs.sendMessage(tab.id, { type: "scan" });
    if (!resp?.ok) {
      setStatus(t("popup.noResponse"), "error");
      return;
    }
    nbTitleEl.textContent = resp.cover.title || t("popup.untitled");
    nbDateEl.textContent = resp.cover.dateAttr || t("popup.coverNoDate");
    coverEl.style.display = "block";

    // 옵션 페이지의 에피소드 목록 [편집 ↗] 바로가기가 다음에도 활성화되도록 — 이
    // 한 노트북 (slug → URL) 을 영구 맵에 넣어 두기. 매 스캔마다 호출, await 안 함.
    if (resp.cover.title) {
      chrome.runtime.sendMessage({
        type: "notebook:url:remember",
        title: resp.cover.title,
        url: tab.url,
      }).catch(() => {});
    }

    const [pushed, skip] = await Promise.all([
      chrome.runtime.sendMessage({ type: "list:pushed" }).catch(() => ({ ok: false, shortIds: [] })),
      chrome.runtime.sendMessage({ type: "skip:list" }).catch(() => ({ ok: false, shortIds: [] })),
    ]);
    const pushedShortIds = pushed?.shortIds || [];
    const skippedShortIds = skip?.shortIds || [];

    const total = resp.audios.length;
    const pending = resp.audios.filter((a) => a.isPlaceholder).length;
    const alreadyCount = resp.audios.filter((a) => {
      const sid = shortIdOf(a.artifactId);
      return sid && pushedShortIds.includes(sid);
    }).length;
    const skippedCount = resp.audios.filter((a) => {
      const sid = shortIdOf(a.artifactId);
      return sid && !pushedShortIds.includes(sid) && skippedShortIds.includes(sid);
    }).length;

    if (!total) setStatus(t("popup.audioCount0"), "");
    else if (pending === total) setStatus(t("popup.audioAllPlaceholder", { n: total }), "");
    else {
      const parts = [t("popup.audioCount", { n: total })];
      if (pending > 0) parts.push(t("popup.placeholderN", { n: pending }));
      if (alreadyCount > 0) parts.push(t("popup.alreadyN", { n: alreadyCount }));
      if (skippedCount > 0) parts.push(t("popup.skippedN", { n: skippedCount }));
      setStatus(parts.join(" · "), "success");
    }

    resp.audios.forEach((audio, idx) => {
      const sid = shortIdOf(audio.artifactId);
      const alreadyPushed = sid && pushedShortIds.includes(sid);
      const isSkipped = sid && skippedShortIds.includes(sid);
      appendCardRow({
        idx, audio, alreadyPushed, isSkipped,
        notebookUrl: tab.url, isRemote: false, tabId: tab.id,
      });
    });
    refreshBulkBar();
  } catch (e) {
    setStatus(t("popup.error", { msg: e.message }), "error");
  } finally {
    scanBtn.disabled = false;
    scanAllBtn.disabled = false;
  }
});

// ----- 스캔: 모든 노트북 (cross-notebook) -----

// Shift-click 시 캐시 우회 강제 풀 스캔. 일반 클릭은 background 가 30분 이내 캐시면
// 자동 재사용 (체감 0초 마무리). 사용자가 NotebookLM 에서 새 음성개요 만든 직후엔
// shift-click 으로 풀 스캔. 또는 옵션 페이지 [지우기] 버튼으로 캐시 폐기.
scanAllBtn.addEventListener("click", async (e) => {
  scanBtn.disabled = true;
  scanAllBtn.disabled = true;
  clearList();
  coverEl.style.display = "none";
  viewMode = "all";
  const force = e.shiftKey;
  setStatus(force ? t("popup.scanAllForceStart") : t("popup.scanAllStart"), "");
  const ack = await chrome.runtime.sendMessage({ type: "scan:all", force });
  if (!ack?.ok) {
    setStatus(t("popup.startFail", { error: ack?.error || "?" }), "error");
    scanBtn.disabled = false;
    scanAllBtn.disabled = false;
  }
  // progress / done 은 onMessage 핸들러에서 처리.
});
// 사용자 발견 가능성을 높이려 tooltip 추가. data-i18n title 은 i18n.js 갱신 후 자동 반영.
scanAllBtn.title = t("popup.scanAllTooltip");

async function renderAggregate(notebooks, opts = {}) {
  clearList();
  viewMode = "all";

  if (!notebooks || notebooks.length === 0) {
    setStatus(t("popup.noNotebooks"), "error");
    scanBtn.disabled = false;
    scanAllBtn.disabled = false;
    return;
  }

  const [pushed, skip] = await Promise.all([
    chrome.runtime.sendMessage({ type: "list:pushed" }).catch(() => ({ ok: false, shortIds: [] })),
    chrome.runtime.sendMessage({ type: "skip:list" }).catch(() => ({ ok: false, shortIds: [] })),
  ]);
  const pushedShortIds = pushed?.shortIds || [];
  const skippedShortIds = skip?.shortIds || [];

  let totalCards = 0;
  let totalEligible = 0;
  let totalAlready = 0;
  let totalPlaceholder = 0;
  let totalSkipped = 0;

  // 생성일(cover-subtitle-date) 기준 최신순 정렬 — NotebookLM 홈의 기본 순서가
  // 생성순이 아니라 들쭉날쭉하므로, 스캔 목록은 생성일 내림차순으로 보여준다.
  const ordered = [...notebooks].sort((a, b) => coverCreatedMs(b) - coverCreatedMs(a));

  for (const nb of ordered) {
    appendNotebookHeader({
      title: nb.cover?.title,
      dateAttr: nb.cover?.dateAttr,
      audios: nb.audios,
    });
    (nb.audios || []).forEach((audio, idx) => {
      const sid = shortIdOf(audio.artifactId);
      const alreadyPushed = sid && pushedShortIds.includes(sid);
      // 우선순위: pushed > skipped > placeholder > new (요약 카운트도 동일).
      const isSkipped = sid && !alreadyPushed && skippedShortIds.includes(sid);
      totalCards++;
      if (alreadyPushed) totalAlready++;
      else if (isSkipped) totalSkipped++;
      else if (audio.isPlaceholder) totalPlaceholder++;
      else totalEligible++;
      appendCardRow({
        idx, audio, alreadyPushed, isSkipped,
        notebookUrl: nb.url, isRemote: true,
      });
    });
  }

  const parts = [
    t("popup.notebookN", { n: notebooks.length }),
    t("popup.cardN", { n: totalCards }),
  ];
  if (totalPlaceholder > 0) parts.push(t("popup.placeholderShort", { n: totalPlaceholder }));
  if (totalAlready > 0) parts.push(t("popup.alreadyN", { n: totalAlready }));
  if (totalSkipped > 0) parts.push(t("popup.skippedN", { n: totalSkipped }));
  if (totalEligible > 0) parts.push(t("popup.newN", { n: totalEligible }));
  if (totalCards === 0) parts.push(t("popup.noOverviews"));
  // 캐시 재사용 안내. 직전 스캔이 30분 이내라 background 가 풀 스캔 안 한 케이스 —
  // shift-click 으로 강제 풀 스캔 가능함을 사용자에게 알림.
  if (opts.cacheUsed) {
    const ms = opts.cacheAgeMs || 0;
    const ageMin = Math.round(ms / 60000);
    const ageStr = ageMin < 1
      ? t("popup.scanAgo.sec", { n: Math.round(ms / 1000) })
      : t("popup.scanAgo.min", { n: ageMin });
    parts.push(t("popup.scanAllCacheUsed", { age: ageStr }));
  }
  setStatus(parts.join(" · "), totalCards > 0 ? "success" : "");

  refreshBulkBar();
  scanBtn.disabled = false;
  scanAllBtn.disabled = false;
}

// popup 첫 오픈 시: i18n 초기화 후 직전 스캔 결과 자동 복원.
// 11분짜리 sweep 이후 popup 이 닫혔다 다시 열릴 때 [모든 노트북 스캔] 을 또 누르지
// 않아도 카드 list 가 그대로 보이도록. 단 (a) 진행 중인 task 가 있으면 그 흐름에
// 양보 (b) 30분 이상 지난 결과는 무시.
(async () => {
  await initI18n();
  try {
    const taskR = await chrome.runtime.sendMessage({ type: "task:state:get" });
    if (taskR?.state?.status === "running") return; // 진행 중이면 안 건드림.
    const r = await chrome.runtime.sendMessage({ type: "scan:result:get" });
    if (!r?.result?.notebooks?.length) return;
    const ageMs = Date.now() - (r.result.scannedAt || 0);
    if (ageMs > 30 * 60 * 1000) return; // 30분 넘으면 stale 로 보고 무시.
    // 자동 복원은 캐시-재사용 시그널 안 줌 — 사용자가 scan 을 트리거한 게 아니라 그냥
    // popup 다시 열었을 뿐. cacheUsed:false 로 둬서 평소 통계만 보여줌.
    await renderAggregate(r.result.notebooks, { cacheUsed: false });
    const ageMin = Math.round(ageMs / 60000);
    const ageStr = ageMin < 1
      ? t("popup.scanAgo.sec", { n: Math.round(ageMs / 1000) })
      : t("popup.scanAgo.min", { n: ageMin });
    setStatus(
      (statusEl.textContent || "").replace(/^\s*/, "") + t("popup.scanAgo.suffix", { age: ageStr }),
      "success",
    );
  } catch {}
})();

document.getElementById("open-options").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

document.getElementById("open-help").addEventListener("click", (e) => {
  e.preventDefault();
  // 현재 언어에 맞는 help 파일로 — options 페이지의 도움말 링크 라우팅과 동일.
  const lang = i18nGetLang();
  const file = lang === "en" ? "help-en.html" : lang === "de" ? "help-de.html" : "help.html";
  chrome.tabs.create({ url: chrome.runtime.getURL(`src/help/${file}`) });
});

document.getElementById("open-feedback-github").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: "https://github.com/kiuk104/notebooklm-podcast-extension/issues/new" });
});

// 이메일 경로 — mailto 는 OS 기본 메일 클라이언트가 처리하므로 preventDefault 없이
// 앵커 그대로 둠 (chrome.tabs.create 로 열면 빈 about:blank 탭이 남음). 제목에 버전을
// 넣어 사용자가 어떤 빌드에서 보고하는지 바로 파악.
const feedbackEmailLink = document.getElementById("open-feedback-email");
if (feedbackEmailLink) {
  const ver = chrome.runtime.getManifest().version;
  const subject = encodeURIComponent(`[NotebookLM Podcast Sync v${ver}] ${t("sidebar.feedback")}`);
  feedbackEmailLink.href = `mailto:kiuk104@gmail.com?subject=${subject}`;
}
