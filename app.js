const MAX_ROWS = 6;
const STORAGE_PREFIX = "wort_mastermind_v15_";

const DEFAULT_SETTINGS = {
  wordLength: 5,
  useUmlauts: false,
  autoFillGreen: true,
  allowAnyWord: false,
  sound: true
};

const FALLBACK_DICT = {
  version: "fallback",
  excluded: ["ADIEU", "KALBE", "GEEIN", "AARAU"],
  lengths: {
    "4": { targets: ["AUTO", "BAUM", "BROT", "HAUS", "WORT", "BILD", "HAND", "TIER"], guesses: ["KALT", "WARM", "LAND", "WALD"] },
    "5": { targets: ["HEUTE", "KRUME", "RAUTE", "TIERE", "SZENE", "NEBEL", "ABEND", "APFEL", "BLUME", "STEIN"], guesses: ["TASTE", "LAUBE", "PENNE", "WONNE", "KINNE", "TAGEN", "MEINE"] },
    "6": { targets: ["GARTEN", "WASSER", "WINTER", "SOMMER", "SCHULE", "BRUDER", "FREUND"], guesses: ["BALKON", "DECKEL", "KOFFER"] }
  }
};

const state = {
  settings: { ...DEFAULT_SETTINGS },
  dictVersion: "fallback",
  dict: { 4: { targets: [], allowed: new Set() }, 5: { targets: [], allowed: new Set() }, 6: { targets: [], allowed: new Set() } },
  mode: "daily",
  targetWord: "",
  guesses: [],
  evaluations: [],
  currentGuess: [],
  selectedCol: -1,
  lockedLetters: [],
  keyStatus: {},
  keyMinCount: {},
  status: "playing",
  isAnimating: false,
  lastInvalidWord: ""
};

let audioCtx = null;
let toastTimer = null;
let keyboardDelegated = false;

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore quota errors
  }
}

function normalizeWord(word, useUmlauts) {
  let w = String(word || "").trim().toUpperCase();
  if (!useUmlauts) {
    w = w
      .replace(/Ä/g, "AE")
      .replace(/Ö/g, "OE")
      .replace(/Ü/g, "UE")
      .replace(/ß/g, "SS");
  }
  return w;
}

function getAllowedRegex(useUmlauts, len) {
  const chars = useUmlauts ? "A-ZÄÖÜß" : "A-Z";
  return new RegExp(`^[${chars}]{${len}}$`);
}

function fnv1a(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getTodayInfo() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const start = new Date(2026, 0, 1);
  const dayNum = Math.floor((now - start) / 86400000) + 1;
  return { key: `${y}-${m}-${d}`, dayNum };
}

function buildActiveDictionary(json) {
  const useUmlauts = state.settings.useUmlauts;
  const excluded = new Set((json.excluded || []).map((w) => normalizeWord(w, useUmlauts)));

  [4, 5, 6].forEach((len) => {
    const block = (json.lengths && json.lengths[String(len)]) || FALLBACK_DICT.lengths[String(len)];
    const re = getAllowedRegex(useUmlauts, len);

    let targets = [...new Set(
      (block.targets || [])
        .map((w) => normalizeWord(w, useUmlauts))
        .filter((w) => re.test(w) && !excluded.has(w))
    )];

    if (targets.length === 0) {
      targets = FALLBACK_DICT.lengths[String(len)].targets.slice();
    }

    const allowed = new Set(targets);
    (block.guesses || []).forEach((w) => {
      const nw = normalizeWord(w, useUmlauts);
      if (re.test(nw) && !excluded.has(nw)) allowed.add(nw);
    });

    state.dict[len] = { targets, allowed };
  });
}

async function loadDictionary() {
  try {
    const res = await fetch(`./words-de.json?v=${encodeURIComponent(STORAGE_PREFIX)}`);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const json = await res.json();
    state.dictVersion = json.version || "custom";
    writeJSON(`${STORAGE_PREFIX}dict_cache`, json);
    buildActiveDictionary(json);
    updateDictInfo();
    return true;
  } catch {
    const cached = readJSON(`${STORAGE_PREFIX}dict_cache`, null);
    if (cached) {
      state.dictVersion = `${cached.version} (offline)`;
      buildActiveDictionary(cached);
    } else {
      state.dictVersion = "fallback (lokal)";
      buildActiveDictionary(FALLBACK_DICT);
    }
    updateDictInfo();
    return false;
  }
}

function updateDictInfo() {
  const len = state.settings.wordLength;
  const d = state.dict[len];
  const el = document.getElementById("dict-info");
  if (el && d) {
    el.textContent = `Wörterbuch ${state.dictVersion} • ${len} Buchst.: ${d.targets.length} Ziel- / ${d.allowed.size} Ratewörter`;
  }
}

const ONLINE_DICT_CACHE_KEY = `${STORAGE_PREFIX}online_dict_cache`;
const onlineDictCache = new Map(Object.entries(readJSON(ONLINE_DICT_CACHE_KEY, {})));

function saveOnlineDictCache() {
  const obj = {};
  onlineDictCache.forEach((v, k) => {
    obj[k] = v;
  });
  writeJSON(ONLINE_DICT_CACHE_KEY, obj);
}

async function isWordValidOnline(word) {
  const key = String(word || "").trim().toLowerCase();
  if (!key) return false;
  if (onlineDictCache.has(key)) return onlineDictCache.get(key);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);

  try {
    const url = `https://de.wiktionary.org/w/api.php?action=query&format=json&origin=*&titles=${encodeURIComponent(key)}`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    const pages = data?.query?.pages || {};
    const exists = Object.values(pages).some((p) => !("missing" in p));
    onlineDictCache.set(key, exists);
    saveOnlineDictCache();
    return exists;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}


function evaluateGuess(guess, target) {
  const len = target.length;
  const result = new Array(len).fill("absent");
  const counts = {};
  for (const ch of target) counts[ch] = (counts[ch] || 0) + 1;

  for (let i = 0; i < len; i++) {
    if (guess[i] === target[i]) {
      result[i] = "correct";
      counts[guess[i]]--;
    }
  }
  for (let i = 0; i < len; i++) {
    if (result[i] !== "correct" && counts[guess[i]] > 0) {
      result[i] = "present";
      counts[guess[i]]--;
    }
  }
  return result;
}

function recomputeKeyboardAndLocks() {
  const len = state.settings.wordLength;
  const locked = new Array(len).fill("");
  const status = {};
  const minCount = {};
  const rank = { absent: 1, present: 2, correct: 3 };

  const targetCounts = {};
  for (const ch of (state.targetWord || "")) {
    targetCounts[ch] = (targetCounts[ch] || 0) + 1;
  }

  state.guesses.forEach((guess, rIdx) => {
    const ev = state.evaluations[rIdx];

    for (let i = 0; i < len; i++) {
      const ch = guess[i];
      const st = ev[i];
      if (!status[ch] || rank[st] > rank[status[ch]]) status[ch] = st;
      if (st === "correct") locked[i] = ch;
      if ((st === "correct" || st === "present") && targetCounts[ch] >= 2) {
        minCount[ch] = targetCounts[ch];
      }
    }
  });

  state.lockedLetters = locked;
  state.keyStatus = status;
  state.keyMinCount = minCount;
}

function prepareNextRowGuess() {
  const len = state.settings.wordLength;
  if (state.settings.autoFillGreen) {
    state.currentGuess = state.lockedLetters.map((c) => c || "");
  } else {
    state.currentGuess = new Array(len).fill("");
  }
  state.selectedCol = findFirstFreeCol(0);
}

function isPositionLocked(idx) {
  return state.settings.autoFillGreen && Boolean(state.lockedLetters[idx]);
}

function findFirstFreeCol(fromIdx = 0) {
  const len = state.settings.wordLength;
  for (let i = fromIdx; i < len; i++) {
    if (!isPositionLocked(i) && !state.currentGuess[i]) return i;
  }
  for (let i = 0; i < fromIdx; i++) {
    if (!isPositionLocked(i) && !state.currentGuess[i]) return i;
  }
  return -1;
}

function getNextSelectableCol(afterIdx) {
  const len = state.settings.wordLength;
  for (let i = afterIdx + 1; i < len; i++) {
    if (!isPositionLocked(i) && !state.currentGuess[i]) return i;
  }
  for (let i = afterIdx + 1; i < len; i++) {
    if (!isPositionLocked(i)) return i;
  }
  return -1;
}

function getPrevSelectableCol(beforeIdx) {
  for (let i = beforeIdx - 1; i >= 0; i--) {
    if (!isPositionLocked(i)) return i;
  }
  return -1;
}

function ensureValidSelectedCol() {
  const len = state.settings.wordLength;
  if (
    state.selectedCol >= 0 &&
    state.selectedCol < len &&
    !isPositionLocked(state.selectedCol)
  ) {
    return;
  }
  state.selectedCol = findFirstFreeCol(0);
}


function playBeep(freq = 440, duration = 0.08, type = "sine") {
  if (!state.settings.sound) return;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    gain.gain.value = 0.06;
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + duration);
  } catch {
    // ignore audio block
  }
}

let boardDelegated = false;

function buildBoardDOM() {
  const board = document.getElementById("board");
  const len = state.settings.wordLength;
  board.innerHTML = "";
  for (let r = 0; r < MAX_ROWS; r++) {
    const row = document.createElement("div");
    row.className = "board-row";
    row.style.gridTemplateColumns = `repeat(${len}, 1fr)`;
    for (let c = 0; c < len; c++) {
      const tile = document.createElement("div");
      tile.className = "tile";
      tile.id = `tile-${r}-${c}`;
      tile.dataset.row = String(r);
      tile.dataset.col = String(c);
      row.appendChild(tile);
    }
    board.appendChild(row);
  }

  if (!boardDelegated) {
    boardDelegated = true;
    board.addEventListener("click", (e) => {
      if (state.status !== "playing" || state.isAnimating) return;
      const tile = e.target.closest(".tile");
      if (!tile) return;
      const r = Number(tile.dataset.row);
      const c = Number(tile.dataset.col);
      if (r !== state.guesses.length) return;
      if (isPositionLocked(c)) return;
      state.selectedCol = c;
      playBeep(480, 0.03);
      renderBoard();
    });
  }
}

function renderBoard(skipRow = -1) {
  const len = state.settings.wordLength;
  const activeRow = state.guesses.length;

  for (let r = 0; r < MAX_ROWS; r++) {
    if (r === skipRow) continue;
    for (let c = 0; c < len; c++) {
      const tile = document.getElementById(`tile-${r}-${c}`);
      if (!tile) continue;
      const keepFlip = tile.classList.contains("flip");
      const flipDelay = tile.style.getPropertyValue("--flip-index");
      tile.className = "tile";
      tile.textContent = "";

      if (r < state.guesses.length) {
        tile.textContent = state.guesses[r][c];
        tile.classList.add(state.evaluations[r][c]);
      } else if (r === activeRow && state.status === "playing") {
        const ch = state.currentGuess[c] || "";
        tile.textContent = ch;
        if (ch && isPositionLocked(c)) {
          tile.classList.add("locked");
        } else {
          if (ch) tile.classList.add("filled");
          tile.classList.add("editable");
          if (c === state.selectedCol) tile.classList.add("selected");
        }
      }

      if (keepFlip) {
        if (flipDelay) tile.style.setProperty("--flip-index", flipDelay);
        tile.classList.add("flip");
      }
    }
  }
  updateSubmitButton();
}

function buildKeyboardDOM() {
  const kb = document.getElementById("keyboard");
  kb.innerHTML = "";
  const rows = state.settings.useUmlauts
    ? [
        ["Q", "W", "E", "R", "T", "Z", "U", "I", "O", "P", "Ü"],
        ["A", "S", "D", "F", "G", "H", "J", "K", "L", "Ö", "Ä"],
        ["Y", "X", "C", "V", "B", "N", "M", "ß", "BACK"]
      ]
    : [
        ["Q", "W", "E", "R", "T", "Z", "U", "I", "O", "P"],
        ["A", "S", "D", "F", "G", "H", "J", "K", "L"],
        ["Y", "X", "C", "V", "B", "N", "M", "BACK"]
      ];

  rows.forEach((rowKeys) => {
    const rowEl = document.createElement("div");
    rowEl.className = "kb-row";
    rowKeys.forEach((key) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "key";
      btn.dataset.key = key;
      if (key === "ENTER") {
        btn.classList.add("wide");
        btn.textContent = "ENTER";
      } else if (key === "BACK") {
        btn.classList.add("wide");
        btn.textContent = "⌫";
      } else {
        btn.textContent = key;
      }
      rowEl.appendChild(btn);
    });
    kb.appendChild(rowEl);
  });

  if (!keyboardDelegated) {
    keyboardDelegated = true;
    kb.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-key]");
      if (!btn) return;
      const key = btn.getAttribute("data-key");
      if (!key) return;
      if (state.status !== "playing") state.status = "playing";
      state.isAnimating = false;
      onKeyPress(key);
    });
  }

  renderKeyboard();
}

function renderKeyboard() {
  document.querySelectorAll("#keyboard .key").forEach((btn) => {
    const k = btn.dataset.key;
    btn.classList.remove("correct", "present", "absent");
    const oldBadge = btn.querySelector(".key-badge");
    if (oldBadge) oldBadge.remove();

    if (k === "ENTER" || k === "BACK") return;
    if (state.keyStatus[k]) btn.classList.add(state.keyStatus[k]);
    if (state.keyMinCount[k] >= 2) {
      const badge = document.createElement("span");
      badge.className = "key-badge";
      badge.textContent = `${state.keyMinCount[k]}×`;
      btn.appendChild(badge);
    }
  });
}

function renderSolutionTiles(containerId) {
  const el = document.getElementById(containerId);
  el.innerHTML = "";
  for (const ch of state.targetWord) {
    const t = document.createElement("div");
    t.className = "sol-tile";
    t.textContent = ch;
    el.appendChild(t);
  }
}

function updateSubmitButton(checking = false) {
  const btn = document.getElementById("btn-submit");
  if (!btn) return;
  const len = state.settings.wordLength;
  const filledCount = Array.isArray(state.currentGuess)
    ? state.currentGuess.filter(Boolean).length
    : 0;

  if (checking) {
    btn.disabled = true;
    btn.textContent = "PRÜFE …";
    return;
  }

  const ready = state.status === "playing" && !state.isAnimating && filledCount === len;
  btn.disabled = !ready;
  btn.textContent = filledCount < len ? `BESTÄTIGEN (${filledCount}/${len})` : "BESTÄTIGEN";
}

function renderFooterState() {
  const kb = document.getElementById("keyboard");
  const submitBtn = document.getElementById("btn-submit");
  const banner = document.getElementById("solution-banner");
  const postBar = document.getElementById("post-game-bar");

  if (state.status === "lost") {
    kb.classList.add("hidden");
    if (submitBtn) submitBtn.classList.add("hidden");
    postBar.classList.add("hidden");
    banner.classList.remove("hidden");
    renderSolutionTiles("solution-banner-tiles");
  } else if (state.status === "won") {
    kb.classList.remove("hidden");
    if (submitBtn) submitBtn.classList.add("hidden");
    banner.classList.add("hidden");
    postBar.classList.remove("hidden");
  } else {
    kb.classList.remove("hidden");
    if (submitBtn) submitBtn.classList.remove("hidden");
    banner.classList.add("hidden");
    postBar.classList.add("hidden");
  }
  updateSubmitButton();
}

function updateHeaderInfo() {
  const { dayNum } = getTodayInfo();
  const modeLabel = state.mode === "daily" ? "Tageswort" : "Freies Spiel";
  const umLabel = state.settings.useUmlauts ? "Ä/Ö/Ü/ß" : "A–Z";
  document.getElementById("subtitle").textContent = `${modeLabel} • ${state.settings.wordLength} Buchst. • ${umLabel}`;
  document.getElementById("badge-info").textContent = state.mode === "daily" ? `#${dayNum}` : "Frei";
  document.getElementById("btn-mode-daily").classList.toggle("active", state.mode === "daily");
  document.getElementById("btn-mode-free").classList.toggle("active", state.mode === "free");
  document.getElementById("btn-sound").textContent = state.settings.sound ? "🔊" : "🔇";
}

function showToast(msg, showAllowAction = false) {
  const toast = document.getElementById("toast");
  const text = document.getElementById("toast-text");
  const btn = document.getElementById("btn-toast-allow");
  text.textContent = msg;
  btn.classList.toggle("hidden", !showAllowAction);
  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), showAllowAction ? 4500 : 2200);
}

function onKeyPress(key) {
  if (state.status !== "playing" || state.isAnimating) return;
  if (key === "ENTER") handleEnter();
  else if (key === "BACK") handleBackspace();
  else handleChar(key);
}

function handleChar(ch) {
  const len = state.settings.wordLength;
  if (!Array.isArray(state.currentGuess) || state.currentGuess.length !== len) {
    state.currentGuess = new Array(len).fill("");
  }
  ensureValidSelectedCol();
  let targetIdx = state.selectedCol;
  if (targetIdx === -1) {
    targetIdx = findFirstFreeCol(0);
  }
  if (targetIdx === -1 || targetIdx >= len || isPositionLocked(targetIdx)) return;

  state.currentGuess[targetIdx] = ch;
  const nextCol = getNextSelectableCol(targetIdx);
  if (nextCol !== -1) {
    state.selectedCol = nextCol;
  } else {
    state.selectedCol = findFirstFreeCol(0);
  }
  playBeep(520, 0.04);
  renderBoard();
}

function handleBackspace() {
  const len = state.settings.wordLength;
  if (state.selectedCol >= 0 && state.selectedCol < len && !isPositionLocked(state.selectedCol)) {
    if (state.currentGuess[state.selectedCol]) {
      state.currentGuess[state.selectedCol] = "";
      playBeep(320, 0.04);
      renderBoard();
      return;
    }
    const prevCol = getPrevSelectableCol(state.selectedCol);
    if (prevCol !== -1) {
      state.selectedCol = prevCol;
      state.currentGuess[prevCol] = "";
      playBeep(320, 0.04);
      renderBoard();
      return;
    }
  }
  for (let i = len - 1; i >= 0; i--) {
    if (!isPositionLocked(i) && state.currentGuess[i]) {
      state.currentGuess[i] = "";
      state.selectedCol = i;
      playBeep(320, 0.04);
      renderBoard();
      return;
    }
  }
}

async function handleEnter() {
  const len = state.settings.wordLength;
  if (state.guesses.length >= MAX_ROWS) return;
  const guess = state.currentGuess.join("");
  if (guess.length !== len) {
    showToast(`Bitte ${len} Buchstaben eingeben.`);
    playBeep(180, 0.12, "sawtooth");
    return;
  }

  const allowed = state.dict[len].allowed;
  if (!state.settings.allowAnyWord && !allowed.has(guess)) {
    state.isAnimating = true;
    updateSubmitButton(true);
    showToast(`Prüfe „${guess}“ online …`);
    const validOnline = await isWordValidOnline(guess);
    state.isAnimating = false;
    updateSubmitButton(false);

    if (validOnline === true) {
      allowed.add(guess);
    } else {
      state.lastInvalidWord = guess;
      const msg = validOnline === false
        ? `„${guess}“ wurde auch online nicht gefunden.`
        : `„${guess}“ steht nicht im Wörterbuch.`;
      showToast(msg, true);
      playBeep(180, 0.12, "sawtooth");
      return;
    }
  }

  const rowIdx = state.guesses.length;
  const evaluation = evaluateGuess(guess, state.targetWord);
  const staggerMs = 140;
  const flipDurationMs = 460;
  const totalFlipMs = Math.max(0, len - 1) * staggerMs + flipDurationMs;
  state.isAnimating = true;

  state.guesses.push(guess);
  state.evaluations.push(evaluation);

  const won = guess === state.targetWord;
  const lost = !won && state.guesses.length >= MAX_ROWS;

  if (won) {
    state.status = "won";
    recordStat(true, state.guesses.length);
  } else if (lost) {
    state.status = "lost";
    recordStat(false, 0);
  } else {
    recomputeKeyboardAndLocks();
    prepareNextRowGuess();
  }

  saveDailyState();
  renderBoard(rowIdx);

  // Set letters on rowIdx as filled (neutral) before staggered reveal
  for (let c = 0; c < len; c++) {
    const tile = document.getElementById(`tile-${rowIdx}-${c}`);
    if (!tile) continue;
    tile.className = "tile filled";
    tile.textContent = guess[c];
    tile.style.setProperty("--flip-index", String(c));
    tile.classList.remove("flip");
    void tile.offsetWidth;
    tile.classList.add("flip");

    const revealAt = c * staggerMs + Math.round(flipDurationMs * 0.5);
    setTimeout(() => {
      const t = document.getElementById(`tile-${rowIdx}-${c}`);
      if (!t) return;
      t.classList.remove("filled", "locked", "correct", "present", "absent");
      t.classList.add(evaluation[c]);
      playBeep(evaluation[c] === "correct" ? 620 : evaluation[c] === "present" ? 480 : 320, 0.05);
    }, revealAt);

    const clearFlipAt = c * staggerMs + flipDurationMs;
    setTimeout(() => {
      const t = document.getElementById(`tile-${rowIdx}-${c}`);
      if (t) t.classList.remove("flip");
    }, clearFlipAt);
  }

  setTimeout(() => {
    recomputeKeyboardAndLocks();
    renderKeyboard();
    renderFooterState();
    if (!won && !lost) {
      renderBoard();
    }
    state.isAnimating = false;

    if (lost) {
      renderSolutionTiles("modal-solution-tiles");
      openModal("modal-solution");
    } else if (won) {
      playBeep(660, 0.15);
      openStatsModal();
    }
  }, totalFlipMs + 40);
}

function getStatsKey() {
  return `${STORAGE_PREFIX}stats_len${state.settings.wordLength}`;
}

function loadStats() {
  return readJSON(getStatsKey(), { played: 0, won: 0, streak: 0, maxStreak: 0, dist: [0, 0, 0, 0, 0, 0] });
}

function recordStat(won, tries) {
  const s = loadStats();
  s.played += 1;
  if (won) {
    s.won += 1;
    s.streak += 1;
    s.maxStreak = Math.max(s.maxStreak, s.streak);
    if (tries >= 1 && tries <= 6) s.dist[tries - 1] += 1;
  } else {
    s.streak = 0;
  }
  writeJSON(getStatsKey(), s);
}

function openStatsModal() {
  const s = loadStats();
  document.getElementById("stats-scope-label").textContent = `Wortlänge ${state.settings.wordLength} • ${state.settings.useUmlauts ? "Ä/Ö/Ü/ß" : "A–Z"}`;
  document.getElementById("stat-played").textContent = s.played;
  document.getElementById("stat-winpct").textContent = s.played ? `${Math.round((s.won / s.played) * 100)}%` : "0%";
  document.getElementById("stat-streak").textContent = s.streak;
  document.getElementById("stat-max").textContent = s.maxStreak;

  const distEl = document.getElementById("stats-dist");
  const maxVal = Math.max(1, ...s.dist);
  distEl.innerHTML = "";
  s.dist.forEach((val, idx) => {
    const row = document.createElement("div");
    row.className = "dist-row";
    const pct = val > 0 ? Math.max(12, Math.round((val / maxVal) * 100)) : 8;
    const barClass = `dist-bar dist-bar-${idx + 1}`;
    row.innerHTML = `<span>${idx + 1}</span><div class="dist-track"><div class="${barClass}" style="width:${pct}%">${val}</div></div>`;
    distEl.appendChild(row);
  });

  openModal("modal-stats");
}

function getDailyKey() {
  const { key } = getTodayInfo();
  const um = state.settings.useUmlauts ? "u" : "a";
  return `${STORAGE_PREFIX}daily_${key}_${state.settings.wordLength}_${um}`;
}

function pickDailyWord() {
  const len = state.settings.wordLength;
  const targets = state.dict[len].targets;
  const { key } = getTodayInfo();
  const seed = fnv1a(`${state.dictVersion}|${key}|${len}|${state.settings.useUmlauts}`);
  const rng = mulberry32(seed);
  return targets[Math.floor(rng() * targets.length)];
}

function pickRandomWord() {
  const len = state.settings.wordLength;
  const targets = state.dict[len].targets;
  return targets[Math.floor(Math.random() * targets.length)];
}

function saveDailyState() {
  if (state.mode !== "daily") return;
  writeJSON(getDailyKey(), {
    targetWord: state.targetWord,
    guesses: state.guesses,
    evaluations: state.evaluations,
    status: state.status
  });
}

function startGame(mode) {
  state.mode = mode;
  state.isAnimating = false;
  state.guesses = [];
  state.evaluations = [];
  state.lockedLetters = [];
  state.keyStatus = {};
  state.keyMinCount = {};
  state.status = "playing";

  if (mode === "daily") {
    const target = pickDailyWord();
    const saved = readJSON(getDailyKey(), null);
    if (saved && saved.targetWord === target) {
      state.targetWord = saved.targetWord;
      state.guesses = saved.guesses || [];
      state.evaluations = saved.evaluations || [];
      state.status = saved.status || "playing";
      recomputeKeyboardAndLocks();
    } else {
      state.targetWord = target;
    }
  } else {
    state.targetWord = pickRandomWord();
  }

  prepareNextRowGuess();
  updateHeaderInfo();
  buildBoardDOM();
  buildKeyboardDOM();
  renderBoard();
  renderFooterState();
}

function openModal(id) {
  document.getElementById(id).classList.remove("hidden");
}

function closeModal(id) {
  document.getElementById(id).classList.add("hidden");
}

function bindEvents() {
  const submitBtn = document.getElementById("btn-submit");
  if (submitBtn) {
    submitBtn.addEventListener("click", () => onKeyPress("ENTER"));
  }
  document.getElementById("btn-help").addEventListener("click", () => openModal("modal-help"));
  document.getElementById("btn-stats").addEventListener("click", () => openStatsModal());
  document.getElementById("btn-settings").addEventListener("click", () => openModal("modal-settings"));
  document.getElementById("btn-sound").addEventListener("click", () => {
    state.settings.sound = !state.settings.sound;
    writeJSON(`${STORAGE_PREFIX}settings`, state.settings);
    updateHeaderInfo();
  });

  document.getElementById("btn-mode-daily").addEventListener("click", () => startGame("daily"));
  document.getElementById("btn-mode-free").addEventListener("click", () => startGame("free"));

  document.getElementById("btn-post-stats").addEventListener("click", () => openStatsModal());
  document.getElementById("btn-post-new").addEventListener("click", () => startGame("free"));
  document.getElementById("btn-banner-stats").addEventListener("click", () => openStatsModal());
  document.getElementById("btn-banner-new").addEventListener("click", () => startGame("free"));
  document.getElementById("btn-stats-new-game").addEventListener("click", () => {
    closeModal("modal-stats");
    startGame("free");
  });

  document.getElementById("btn-solution-to-stats").addEventListener("click", () => {
    closeModal("modal-solution");
    openStatsModal();
  });

  document.getElementById("btn-toast-allow").addEventListener("click", () => {
    state.settings.allowAnyWord = true;
    document.getElementById("opt-allow-any").checked = true;
    writeJSON(`${STORAGE_PREFIX}settings`, state.settings);
    document.getElementById("toast").classList.add("hidden");
    handleEnter();
  });

  document.querySelectorAll(".modal-close").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.close));
  });

  document.querySelectorAll("#length-selector .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const len = Number(btn.dataset.len);
      if (state.settings.wordLength === len) return;
      state.settings.wordLength = len;
      document.querySelectorAll("#length-selector .seg-btn").forEach((b) =>
        b.classList.toggle("active", Number(b.dataset.len) === len)
      );
      writeJSON(`${STORAGE_PREFIX}settings`, state.settings);
      updateDictInfo();
      startGame(state.mode);
    });
  });

  document.getElementById("opt-umlauts").addEventListener("change", (e) => {
    state.settings.useUmlauts = e.target.checked;
    writeJSON(`${STORAGE_PREFIX}settings`, state.settings);
    const cached = readJSON(`${STORAGE_PREFIX}dict_cache`, null);
    buildActiveDictionary(cached || FALLBACK_DICT);
    updateDictInfo();
    startGame(state.mode);
  });

  document.getElementById("opt-autofill").addEventListener("change", (e) => {
    state.settings.autoFillGreen = e.target.checked;
    writeJSON(`${STORAGE_PREFIX}settings`, state.settings);
    if (state.status === "playing") {
      prepareNextRowGuess();
      renderBoard();
    }
  });

  document.getElementById("opt-allow-any").addEventListener("change", (e) => {
    state.settings.allowAnyWord = e.target.checked;
    writeJSON(`${STORAGE_PREFIX}settings`, state.settings);
  });

  window.addEventListener("keydown", (e) => {
    if (!document.getElementById("modal-solution").classList.contains("hidden")) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Enter") onKeyPress("ENTER");
    else if (e.key === "Backspace") onKeyPress("BACK");
    else if (e.key === "ArrowLeft") {
      const prev = getPrevSelectableCol(state.selectedCol >= 0 ? state.selectedCol : state.settings.wordLength);
      if (prev !== -1) { state.selectedCol = prev; renderBoard(); }
    } else if (e.key === "ArrowRight") {
      const next = getNextSelectableCol(state.selectedCol >= 0 ? state.selectedCol : -1);
      if (next !== -1) { state.selectedCol = next; renderBoard(); }
    }
    else if (e.key.length === 1) {
      const ch = e.key.toUpperCase();
      if (!state.settings.useUmlauts) {
        if (ch === "Ä") { handleChar("A"); handleChar("E"); return; }
        if (ch === "Ö") { handleChar("O"); handleChar("E"); return; }
        if (ch === "Ü") { handleChar("U"); handleChar("E"); return; }
        if (ch === "ß") { handleChar("S"); handleChar("S"); return; }
        if (/^[A-Z]$/.test(ch)) onKeyPress(ch);
      } else if (/^[A-ZÄÖÜß]$/.test(ch)) {
        onKeyPress(ch);
      }
    }
  });
}

function init() {
  state.settings = { ...DEFAULT_SETTINGS, ...readJSON(`${STORAGE_PREFIX}settings`, {}) };
  document.getElementById("opt-umlauts").checked = state.settings.useUmlauts;
  document.getElementById("opt-autofill").checked = state.settings.autoFillGreen;
  document.getElementById("opt-allow-any").checked = state.settings.allowAnyWord;
  document.querySelectorAll("#length-selector .seg-btn").forEach((b) =>
    b.classList.toggle("active", Number(b.dataset.len) === state.settings.wordLength)
  );

  buildActiveDictionary(FALLBACK_DICT);
  bindEvents();
  startGame("daily");

  loadDictionary().then((loaded) => {
    if (loaded && state.guesses.length === 0) {
      startGame(state.mode);
    }
  });

  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

init();
