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


const SUPABASE_DEFAULT_CONFIG = {
  url: "https://uzfibxkffiozzvprkxpo.supabase.co",
  anonKey: "sb_publishable_sKLWHpkoITaJ76Qp_Ek7tQ_xCogxVnq"
};

const duelState = {
  code: "",
  rounds: 5,
  words: [],
  seriesToken: "",
  roundIndex: 0,
  roundResults: [], // { round, word, tries, won, score, ms }
  roundStartMs: 0,
  playerId: "",
  playerName: "",
  players: [],
  pollTimer: null,
  channel: null,
  syncingRematch: false
};

function getDuelPlayerId() {
  const key = `${STORAGE_PREFIX}duel_player_id`;
  let id = localStorage.getItem(key);
  if (!id) {
    id = "p_" + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(key, id);
  }
  return id;
}

function getSupabaseConfig() {
  const saved = readJSON(`${STORAGE_PREFIX}supabase_config`, SUPABASE_DEFAULT_CONFIG);
  return {
    url: String(saved.url || "").trim().replace(/\/+$/, ""),
    anonKey: String(saved.anonKey || "").trim()
  };
}

function saveSupabaseConfig(url, anonKey) {
  writeJSON(`${STORAGE_PREFIX}supabase_config`, {
    url: String(url || "").trim().replace(/\/+$/, ""),
    anonKey: String(anonKey || "").trim()
  });
}

function generateDuelCode(len = 6) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function pickDuelWords(rounds, len) {
  const pool = [...(state.dict[len]?.targets || FALLBACK_DICT.lengths[String(len)].targets)];
  const seed = fnv1a(`${duelState.code}|${state.dictVersion}|${len}|${state.settings.useUmlauts}|${rounds}`);
  const rng = mulberry32(seed);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const count = Math.max(1, Math.min(20, Number(rounds) || 5));
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(pool[i % pool.length]);
  }
  return out;
}

async function sbRequest(path, { method = "GET", body = null, prefer = "" } = {}) {
  const cfg = getSupabaseConfig();
  if (!cfg.url || !cfg.anonKey) {
    throw new Error("Bitte zuerst Supabase URL & Anon Key speichern.");
  }
  const headers = {
    apikey: cfg.anonKey,
    Authorization: `Bearer ${cfg.anonKey}`,
    "Content-Type": "application/json"
  };
  if (prefer) headers.Prefer = prefer;

  const res = await fetch(`${cfg.url}/rest/v1/${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : null
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Supabase HTTP ${res.status}: ${txt.slice(0, 140)}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function getDuelShareUrl(code) {
  const url = new URL(window.location.href);
  url.searchParams.set("duel", code);
  return url.toString();
}

async function copyDuelLink(code) {
  const link = getDuelShareUrl(code);
  if (navigator.share && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) {
    try {
      await navigator.share({
        title: `Wort-Mastermind Duell (${code})`,
        text: `Tritt meinem Wort-Mastermind-Duell bei! Code: ${code}`,
        url: link
      });
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(link);
    showToast(`Duell-Link für ${code} kopiert.`);
  } catch {
    showToast(`Link: ${link}`);
  }
}

function computeDuelTotals(results, rounds) {
  const list = Array.isArray(results) ? results : [];
  let score = 0;
  let ms = 0;
  list.forEach((r) => {
    score += Number(r.score || (r.won ? r.tries : MAX_ROWS + 2));
    ms += Number(r.ms || 0);
  });
  const completed = list.length >= rounds;
  return { score, ms, completed };
}

async function syncDuelResultToSupabase(completedFlag = false) {
  if (state.mode !== "duel" || !duelState.code) return;
  const { score, ms, completed } = computeDuelTotals(duelState.roundResults, duelState.rounds);
  const payload = [{
    code: duelState.code,
    player_id: duelState.playerId || getDuelPlayerId(),
    player_name: duelState.playerName || "Spieler",
    round_results: duelState.roundResults,
    total_score: score,
    total_ms: ms,
    completed: completed || completedFlag,
    updated_at: new Date().toISOString()
  }];
  try {
    await sbRequest("duel_results?on_conflict=code,player_id", {
      method: "POST",
      body: payload,
      prefer: "resolution=merge-duplicates,return=minimal"
    });
    await refreshDuelStandings();
  } catch (err) {
    console.warn("Duel sync failed:", err);
  }
}

async function refreshDuelStandings() {
  if (!duelState.code) return;
  try {
    const [rows, rooms] = await Promise.all([
      sbRequest(
        `duel_results?code=eq.${encodeURIComponent(duelState.code)}&order=completed.desc,total_score.asc,total_ms.asc`
      ),
      sbRequest(
        `duel_rooms?code=eq.${encodeURIComponent(duelState.code)}&select=*`
      )
    ]);

    const room = Array.isArray(rooms) && rooms.length > 0 ? rooms[0] : null;
    const playerRows = Array.isArray(rows) ? rows : [];
    const myRow = playerRows.find(
      (p) => p.player_id === (duelState.playerId || getDuelPlayerId())
    );

    if (room && !duelState.syncingRematch) {
      const roomWords = Array.isArray(room.words) ? room.words : [];
      const roomStamp = room.updated_at || room.created_at || "";
      const roomToken = `${roomStamp}|${room.rounds || 5}|${room.word_length || 5}|${Boolean(room.use_umlauts)}|${roomWords.join(",")}`;
      const localToken = duelState.seriesToken || `${roomStamp}|${duelState.rounds || 5}|${state.settings.wordLength}|${Boolean(state.settings.useUmlauts)}|${(duelState.words || []).join(",")}`;

      const remoteReset =
        duelState.seriesToken &&
        roomToken !== duelState.seriesToken &&
        roomToken !== localToken &&
        (!myRow || !myRow.completed || (Array.isArray(myRow.round_results) && myRow.round_results.length === 0));

      if (remoteReset) {
        state.settings.wordLength = Number(room.word_length) || state.settings.wordLength;
        state.settings.useUmlauts = Boolean(room.use_umlauts);
        writeJSON(`${STORAGE_PREFIX}settings`, state.settings);

        duelState.rounds = Number(room.rounds) || 5;
        duelState.words = roomWords.length ? roomWords : pickDuelWords(duelState.rounds, state.settings.wordLength);
        duelState.seriesToken = roomToken;
        clearDuelRoundState(duelState.code, duelState.playerId || getDuelPlayerId());
        duelState.roundIndex = 0;
        duelState.roundResults = [];
        duelState.players = playerRows;

        closeModal("modal-duel-standings");
        await syncDuelResultToSupabase(false);
        startGame("duel");
        showToast(`Neues Duell im Raum ${duelState.code} gestartet.`);
        return;
      }

      if (!duelState.seriesToken) {
        duelState.seriesToken = roomToken;
      }
    }

    duelState.players = playerRows;
    renderDuelBar();
    renderDuelStandingsModal();
  } catch {
    // ignore transient network errors during polling
  }
}

function renderDuelBar() {
  const bar = document.getElementById("duel-bar");
  if (!bar) return;
  if (state.mode !== "duel" || !duelState.code) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  document.getElementById("duel-round-label").textContent = `Runde ${Math.min(duelState.roundIndex + 1, duelState.rounds)}/${duelState.rounds}`;
  document.getElementById("duel-code-label").textContent = `Code: ${duelState.code}`;
  const doneCount = duelState.players.filter((p) => p.completed).length;
  document.getElementById("duel-players-count").textContent = `${doneCount}/${Math.max(1, duelState.players.length)} fertig`;
}

function getDuelSeriesStatus() {
  const localFinished = duelState.roundResults.length >= duelState.rounds;
  const players = Array.isArray(duelState.players) ? duelState.players : [];
  const doneCount = players.filter((p) => p.completed).length;
  const allPlayersDone = players.length > 0 && doneCount === players.length;
  return { localFinished, players, doneCount, allPlayersDone };
}

function getDuelLeaderInfo(players) {
  if (!Array.isArray(players) || players.length === 0) return null;
  const hasPlayed = (p) =>
    Boolean(p.completed) || (Array.isArray(p.round_results) && p.round_results.length > 0);
  const sorted = [...players].sort((a, b) => {
    const aDone = a.completed ? 1 : 0;
    const bDone = b.completed ? 1 : 0;
    if (aDone !== bDone) return bDone - aDone;

    const aPlayed = hasPlayed(a) ? 1 : 0;
    const bPlayed = hasPlayed(b) ? 1 : 0;
    if (aPlayed !== bPlayed) return bPlayed - aPlayed;

    const scoreDiff = Number(a.total_score || 0) - Number(b.total_score || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return Number(a.total_ms || 0) - Number(b.total_ms || 0);
  });
  const top = sorted[0];
  if (!hasPlayed(top)) return null;
  const topScore = Number(top.total_score || 0);
  const topMs = Number(top.total_ms || 0);
  const tied = sorted.filter(
    (p) =>
      Boolean(p.completed) === Boolean(top.completed) &&
      hasPlayed(p) &&
      Number(p.total_score || 0) === topScore &&
      Number(p.total_ms || 0) === topMs
  );
  return { sorted, top, tied, isTie: tied.length > 1 };
}

function renderDuelStandingsModal() {
  const titleEl = document.getElementById("duel-standings-title");
  const winnerBanner = document.getElementById("duel-winner-banner");
  const winnerBadge = document.getElementById("duel-winner-badge");
  const winnerName = document.getElementById("duel-winner-name");
  const winnerSub = document.getElementById("duel-winner-sub");
  const meta = document.getElementById("duel-standings-meta");
  const list = document.getElementById("duel-standings-list");
  const activeActions = document.getElementById("duel-actions-active");
  const finishedActions = document.getElementById("duel-actions-finished");
  if (!meta || !list) return;

  const { localFinished, players, doneCount, allPlayersDone } = getDuelSeriesStatus();
  const leaderInfo = getDuelLeaderInfo(players);
  const showWinnerBanner = Boolean(leaderInfo) && allPlayersDone;

  if (titleEl) {
    titleEl.textContent = allPlayersDone ? "Duell beendet" : "Duell-Gesamtergebnis";
  }

  if (winnerBanner) {
    winnerBanner.classList.toggle("hidden", !showWinnerBanner);
    winnerBanner.classList.toggle("is-tie", Boolean(leaderInfo && leaderInfo.isTie));
    if (showWinnerBanner && leaderInfo) {
      const sec = Math.round(Number(leaderInfo.top.total_ms || 0) / 1000);
      if (leaderInfo.isTie) {
        const names = leaderInfo.tied.map((p) => p.player_name || "Spieler").join(" & ");
        if (winnerBadge) winnerBadge.textContent = "UNENTSCHIEDEN";
        if (winnerName) winnerName.textContent = names;
        if (winnerSub) winnerSub.textContent = `${leaderInfo.top.total_score} Punkte · ${sec}s Gleichstand`;
      } else {
        const isMe = leaderInfo.top.player_id === (duelState.playerId || getDuelPlayerId());
        if (winnerBadge) winnerBadge.textContent = isMe ? "DU HAST GEWONNEN!" : "SIEGER";
        if (winnerName) winnerName.textContent = leaderInfo.top.player_name || "Spieler";
        if (winnerSub) winnerSub.textContent = `${leaderInfo.top.total_score} Punkte · ${sec}s Gesamtdauer`;
      }
    }
  }

  if (allPlayersDone) {
    meta.textContent = `Raum ${duelState.code} • ${duelState.rounds} Runden • Serie abgeschlossen`;
  } else if (localFinished) {
    meta.textContent = `Raum ${duelState.code} • Deine Runden sind fertig (${doneCount}/${Math.max(1, players.length)} Spieler fertig)`;
  } else {
    meta.textContent = `Raum ${duelState.code} • ${duelState.rounds} Runden • Warte auf Spieler (${doneCount}/${Math.max(1, players.length)} fertig)`;
  }

  list.innerHTML = "";
  if (players.length === 0) {
    list.innerHTML = `<div class="muted">Noch keine Ergebnisse im Raum.</div>`;
  } else {
    const ordered = leaderInfo ? leaderInfo.sorted : players;
    ordered.forEach((p, idx) => {
      const isWinner = showWinnerBanner && leaderInfo && (
        leaderInfo.isTie
          ? leaderInfo.tied.some((t) => t.player_id === p.player_id)
          : p.player_id === leaderInfo.top.player_id
      );
      const isMe = p.player_id === (duelState.playerId || getDuelPlayerId());
      const row = document.createElement("div");
      row.className = `duel-player-row${isWinner ? " is-winner" : ""}${isMe ? " is-me" : ""}`;
      const rSummary = (p.round_results || [])
        .map((r) => `R${r.round}:${r.won ? r.tries + "/" + MAX_ROWS : "X"}`)
        .join(" · ");
      const sec = Math.round((Number(p.total_ms || 0)) / 1000);
      const rankLabel = idx === 0 && showWinnerBanner && !leaderInfo.isTie ? "👑 #1" : `#${idx + 1}`;
      const meTag = isMe ? ` <span class="duel-me-tag">Du</span>` : "";
      const updatedMs = p.updated_at ? Date.parse(p.updated_at) : 0;
      const ageSec = updatedMs ? Math.max(0, Math.round((Date.now() - updatedMs) / 1000)) : 9999;
      let statusBadge = "";
      if (p.completed) {
        statusBadge = `<span class="duel-status-pill is-done">Fertig</span>`;
      } else if (ageSec <= 25) {
        statusBadge = `<span class="duel-status-pill is-active">Aktiv</span>`;
      } else {
        statusBadge = `<span class="duel-status-pill is-idle">Wartet</span>`;
      }
      row.innerHTML = `
        <div class="duel-player-top">
          <span>${rankLabel} ${escapeHtml(p.player_name || "Spieler")}${meTag}${statusBadge}</span>
          <span>${p.total_score} Pkt · ${sec}s</span>
        </div>
        <div class="duel-player-rounds">${rSummary || "Noch keine Runde beendet"}</div>
      `;
      list.appendChild(row);
    });
  }

  const reviewEl = document.getElementById("duel-words-review");
  if (reviewEl) {
    const showReview = (localFinished || allPlayersDone) && Array.isArray(duelState.words) && duelState.words.length > 0;
    reviewEl.classList.toggle("hidden", !showReview);
    if (showReview) {
      let htmlReview = `<div class="duel-review-title">Wort-Übersicht der Serie</div><div class="duel-review-list">`;
      duelState.words.slice(0, duelState.rounds).forEach((word, i) => {
        const rNum = i + 1;
        const perPlayer = players.map((p) => {
          const rObj = Array.isArray(p.round_results) ? p.round_results.find((x) => Number(x.round) === rNum) : null;
          const shortName = escapeHtml((p.player_name || "Spieler").slice(0, 10));
          if (!rObj) return `${shortName}: –`;
          return `${shortName}: ${rObj.won ? rObj.tries + "/" + MAX_ROWS : "X"}`;
        }).join(" · ");
        htmlReview += `<div class="duel-review-row"><span class="duel-review-word">R${rNum}: ${escapeHtml(word)}</span><span class="duel-review-scores">${perPlayer || "–"}</span></div>`;
      });
      htmlReview += `</div>`;
      reviewEl.innerHTML = htmlReview;
    }
  }

  if (activeActions && finishedActions) {
    activeActions.classList.toggle("hidden", localFinished);
    finishedActions.classList.toggle("hidden", !localFinished);
  }

  const nextBtn = document.getElementById("btn-duel-next-round");
  if (nextBtn) {
    const hasMore = duelState.roundResults.length < duelState.rounds;
    nextBtn.disabled = !hasMore;
    nextBtn.textContent = hasMore ? `Runde ${duelState.roundResults.length + 1} starten` : "Serie beendet";
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function startDuelPolling() {
  stopDuelPolling();
  refreshDuelStandings();
  duelState.pollTimer = setInterval(refreshDuelStandings, 4000);
}

function stopDuelPolling() {
  if (duelState.pollTimer) {
    clearInterval(duelState.pollTimer);
    duelState.pollTimer = null;
  }
}

async function createDuelRoom() {
  const savedCreateName = String(readJSON(`${STORAGE_PREFIX}duel_name`, "") || "").trim();
  const name = (document.getElementById("duel-name").value || "").trim() || savedCreateName || "Spieler";
  const rounds = Math.max(1, Math.min(20, Number(document.getElementById("duel-rounds").value) || 5));
  const len = state.settings.wordLength;
  const code = generateDuelCode(6);

  duelState.code = code;
  duelState.rounds = rounds;
  duelState.words = pickDuelWords(rounds, len);
  duelState.seriesToken = `${rounds}|${len}|${Boolean(state.settings.useUmlauts)}|${duelState.words.join(",")}`;
  duelState.roundIndex = 0;
  duelState.roundResults = [];

  writeJSON(`${STORAGE_PREFIX}duel_name`, name);

  const statusEl = document.getElementById("duel-status-msg");
  statusEl.textContent = "Erstelle Raum in Supabase …";

  await sbRequest("duel_rooms", {
    method: "POST",
    body: [{
      code,
      rounds,
      word_length: len,
      use_umlauts: state.settings.useUmlauts,
      dict_version: state.dictVersion,
      words: duelState.words
    }],
    prefer: "return=minimal"
  });

  state.mode = "duel";
  await syncDuelResultToSupabase(false);
  startDuelPolling();
  closeModal("modal-duel");
  startGame("duel");
  await copyDuelLink(code);
}

async function joinDuelRoom(codeInput) {
  const code = String(codeInput || "").trim().toUpperCase();
  if (!code) {
    showToast("Bitte einen Raum-Code eingeben.");
    return;
  }
  const playerId = getDuelPlayerId();
  const savedName = String(readJSON(`${STORAGE_PREFIX}duel_name`, "") || "").trim();
  const inputName = (document.getElementById("duel-name").value || "").trim();
  let name = inputName || savedName;

  const statusEl = document.getElementById("duel-status-msg");
  statusEl.textContent = `Lade Raum ${code} …`;

  const rooms = await sbRequest(`duel_rooms?code=eq.${encodeURIComponent(code)}`);
  if (!Array.isArray(rooms) || rooms.length === 0) {
    throw new Error(`Raum ${code} nicht gefunden.`);
  }
  const room = rooms[0];

  state.settings.wordLength = Number(room.word_length) || state.settings.wordLength;
  state.settings.useUmlauts = Boolean(room.use_umlauts);
  writeJSON(`${STORAGE_PREFIX}settings`, state.settings);

  duelState.code = room.code;
  duelState.rounds = Number(room.rounds) || 5;
  duelState.words = Array.isArray(room.words) && room.words.length
    ? room.words
    : pickDuelWords(duelState.rounds, state.settings.wordLength);
  duelState.seriesToken = `${duelState.rounds}|${state.settings.wordLength}|${Boolean(state.settings.useUmlauts)}|${duelState.words.join(",")}`;
  duelState.roundIndex = 0;
  duelState.roundResults = [];
  duelState.playerId = getDuelPlayerId();
  duelState.playerName = name;

  const existing = await sbRequest(
    `duel_results?code=eq.${encodeURIComponent(code)}&player_id=eq.${encodeURIComponent(playerId)}`
  );
  let existingResults = [];
  if (Array.isArray(existing) && existing.length > 0) {
    const row = existing[0];
    if (!inputName && !savedName && row.player_name) {
      name = String(row.player_name).trim();
    }
    if (Array.isArray(row.round_results)) {
      existingResults = row.round_results;
      duelState.roundResults = row.round_results;
      duelState.roundIndex = Math.min(duelState.roundResults.length, Math.max(0, duelState.rounds - 1));
    }
  }
  if (!name) name = "Spieler";
  duelState.playerId = playerId;
  duelState.playerName = name;
  writeJSON(`${STORAGE_PREFIX}duel_name`, name);

  state.mode = "duel";
  await syncDuelResultToSupabase(false);
  startDuelPolling();
  closeModal("modal-duel");

  // Restore saved in-progress round state if it matches the room series token & round
  const savedRound = readDuelRoundState(code, playerId);
  const seriesMatch = savedRound && savedRound.seriesToken === duelState.seriesToken;
  const alreadyDoneRound = existingResults.some((r) => Number(r.round) === Number(savedRound?.round));

  if (
    seriesMatch &&
    !alreadyDoneRound &&
    Array.isArray(savedRound.guesses) &&
    savedRound.guesses.length > 0 &&
    savedRound.targetWord === duelState.words[Math.min(duelState.roundIndex, duelState.words.length - 1)]
  ) {
    duelState.roundIndex = Math.max(0, Math.min(duelState.rounds - 1, Number(savedRound.round) - 1));
    startGame("duel");
    state.guesses = savedRound.guesses;
    state.evaluations = savedRound.evaluations || [];
    state.status = savedRound.status || "playing";
    recomputeKeyboardAndLocks();
    prepareNextRowGuess();
    renderBoard();
    renderKeyboard();
    renderFooterState();
  } else {
    startGame("duel");
    if (duelState.roundResults.length >= duelState.rounds) {
      renderDuelStandingsModal();
      openModal("modal-duel-standings");
    }
  }
}


function getDuelRoundStorageKey(code, playerId) {
  return `${STORAGE_PREFIX}duel_round_${code}_${playerId}`;
}

function readDuelRoundState(code, playerId) {
  if (!code || !playerId) return null;
  return readJSON(getDuelRoundStorageKey(code, playerId), null);
}

function saveDuelRoundState() {
  if (state.mode !== "duel" || !duelState.code) return;
  const pid = duelState.playerId || getDuelPlayerId();
  const roundNum = duelState.roundIndex + 1;
  writeJSON(getDuelRoundStorageKey(duelState.code, pid), {
    code: duelState.code,
    seriesToken: duelState.seriesToken,
    round: roundNum,
    targetWord: state.targetWord,
    guesses: state.guesses,
    evaluations: state.evaluations,
    status: state.status
  });
}

function clearDuelRoundState(code, playerId) {
  if (!code || !playerId) return;
  try {
    localStorage.removeItem(getDuelRoundStorageKey(code, playerId));
  } catch {
    // ignore
  }
}

function setDuelInviteMode(isInvite) {
  const createWrap = document.getElementById("duel-create-wrap");
  const showCreateBtn = document.getElementById("btn-duel-show-create");
  const joinBtn = document.getElementById("btn-duel-join");
  if (createWrap) createWrap.classList.toggle("hidden", Boolean(isInvite));
  if (showCreateBtn) showCreateBtn.classList.toggle("hidden", !isInvite);
  if (joinBtn) {
    joinBtn.classList.toggle("btn-primary", Boolean(isInvite));
    joinBtn.classList.toggle("btn-secondary", !isInvite);
  }
}

function openDuelModal(options = {}) {
  const inviteMode = Boolean(options.inviteMode);
  const nameEl = document.getElementById("duel-name");
  const codeEl = document.getElementById("duel-join-code");
  const savedName = readJSON(`${STORAGE_PREFIX}duel_name`, "");
  nameEl.value = savedName;
  if (options.code) {
    codeEl.value = String(options.code).toUpperCase();
  } else if (!inviteMode) {
    codeEl.value = duelState.code || "";
  }
  setDuelInviteMode(inviteMode);
  document.getElementById("duel-status-msg").textContent = inviteMode
    ? "Du wurdest über einen Raum-Link eingeladen. Namen eingeben und beitreten."
    : "";
  openModal("modal-duel");
  setTimeout(() => {
    if (!savedName) nameEl.focus();
  }, 50);
}

async function rematchInSameRoom() {
  if (!duelState.code) {
    openDuelModal();
    return;
  }
  const code = duelState.code;
  const rounds = Math.max(1, Math.min(20, Number(duelState.rounds) || 5));
  const len = state.settings.wordLength;
  const playerId = duelState.playerId || getDuelPlayerId();
  const playerName = duelState.playerName || readJSON(`${STORAGE_PREFIX}duel_name`, "") || "Spieler";

  const nextWords = pickDuelWords(rounds, len).map((w, i) => {
    const pool = state.dict[len]?.targets || FALLBACK_DICT.lengths[String(len)].targets;
    const prev = duelState.words[i];
    if (prev && pool.length > 1 && w === prev) {
      const idx = (pool.indexOf(w) + 1 + i) % pool.length;
      return pool[idx];
    }
    return w;
  });

  duelState.syncingRematch = true;
  try {
    await sbRequest(`duel_rooms?code=eq.${encodeURIComponent(code)}`, {
      method: "PATCH",
      body: {
        rounds,
        word_length: len,
        use_umlauts: state.settings.useUmlauts,
        dict_version: state.dictVersion,
        words: nextWords
      },
      prefer: "return=minimal"
    });

    // Reset all players' results in this room so everyone starts fresh in the same room
    await sbRequest(`duel_results?code=eq.${encodeURIComponent(code)}`, {
      method: "PATCH",
      body: {
        round_results: [],
        total_score: 0,
        total_ms: 0,
        completed: false,
        updated_at: new Date().toISOString()
      },
      prefer: "return=minimal"
    });

    const nextToken = `${rounds}|${len}|${Boolean(state.settings.useUmlauts)}|${nextWords.join(",")}`;
    duelState.rounds = rounds;
    duelState.words = nextWords;
    duelState.seriesToken = nextToken;
    clearDuelRoundState(code, playerId);
    duelState.roundIndex = 0;
    duelState.roundResults = [];
    duelState.playerId = playerId;
    duelState.playerName = playerName;

    state.mode = "duel";
    await syncDuelResultToSupabase(false);
    startDuelPolling();
    closeModal("modal-duel-standings");
    startGame("duel");
    showToast(`Neues Duell im Raum ${code} gestartet.`);
  } finally {
    duelState.syncingRematch = false;
  }
}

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

  const duelPostBar = document.getElementById("duel-post-bar");
  const duelNextBtn = document.getElementById("btn-duel-post-next");
  const isDuel = state.mode === "duel" && Boolean(duelState.code);

  if (state.status === "lost") {
    kb.classList.add("hidden");
    if (submitBtn) submitBtn.classList.add("hidden");
    postBar.classList.add("hidden");
    if (duelPostBar) duelPostBar.classList.toggle("hidden", !isDuel);
    const bannerStats = document.getElementById("btn-banner-stats");
    const bannerNew = document.getElementById("btn-banner-new");
    if (bannerStats) bannerStats.classList.toggle("hidden", isDuel);
    if (bannerNew) bannerNew.classList.toggle("hidden", isDuel);
    banner.classList.remove("hidden");
    renderSolutionTiles("solution-banner-tiles");
  } else if (state.status === "won") {
    kb.classList.remove("hidden");
    if (submitBtn) submitBtn.classList.add("hidden");
    banner.classList.add("hidden");
    if (isDuel) {
      postBar.classList.add("hidden");
      if (duelPostBar) duelPostBar.classList.remove("hidden");
    } else {
      if (duelPostBar) duelPostBar.classList.add("hidden");
      postBar.classList.remove("hidden");
    }
  } else {
    kb.classList.remove("hidden");
    if (submitBtn) submitBtn.classList.remove("hidden");
    banner.classList.add("hidden");
    postBar.classList.add("hidden");
    if (duelPostBar) duelPostBar.classList.add("hidden");
  }

  if (duelNextBtn && isDuel) {
    const hasMore = duelState.roundResults.length < duelState.rounds;
    duelNextBtn.disabled = false;
    duelNextBtn.textContent = hasMore ? "Nächstes Wort" : "Ergebnis anzeigen";
  }
  updateSubmitButton();
}

function updateHeaderInfo() {
  const { dayNum } = getTodayInfo();
  const modeLabel = state.mode === "daily" ? "Tageswort" : state.mode === "duel" ? "Duell" : "Freies Spiel";
  const umLabel = state.settings.useUmlauts ? "Ä/Ö/Ü/ß" : "A–Z";
  document.getElementById("subtitle").textContent = `${modeLabel} • ${state.settings.wordLength} Buchst. • ${umLabel}`;
  document.getElementById("badge-info").textContent = state.mode === "daily" ? `#${dayNum}` : state.mode === "duel" ? duelState.code || "Duell" : "Frei";
  document.getElementById("btn-mode-daily").classList.toggle("active", state.mode === "daily");
  document.getElementById("btn-mode-free").classList.toggle("active", state.mode === "free");
  const duelBtn = document.getElementById("btn-mode-duel");
  if (duelBtn) duelBtn.classList.toggle("active", state.mode === "duel");
  document.getElementById("btn-sound").textContent = state.settings.sound ? "🔊" : "🔇";
  renderDuelBar();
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
    if (state.mode === "duel") {
      const elapsed = Math.max(0, Date.now() - (duelState.roundStartMs || Date.now()));
      const rNum = duelState.roundIndex + 1;
      if (!duelState.roundResults.some((r) => Number(r.round) === rNum)) {
        duelState.roundResults.push({
          round: rNum,
          word: state.targetWord,
          tries: state.guesses.length,
          won: true,
          score: state.guesses.length,
          ms: elapsed
        });
      }
      clearDuelRoundState(duelState.code, duelState.playerId || getDuelPlayerId());
      syncDuelResultToSupabase(duelState.roundResults.length >= duelState.rounds);
    } else {
      recordStat(true, state.guesses.length);
    }
  } else if (lost) {
    state.status = "lost";
    if (state.mode === "duel") {
      const elapsed = Math.max(0, Date.now() - (duelState.roundStartMs || Date.now()));
      const rNum = duelState.roundIndex + 1;
      if (!duelState.roundResults.some((r) => Number(r.round) === rNum)) {
        duelState.roundResults.push({
          round: rNum,
          word: state.targetWord,
          tries: MAX_ROWS,
          won: false,
          score: MAX_ROWS + 2,
          ms: elapsed
        });
      }
      clearDuelRoundState(duelState.code, duelState.playerId || getDuelPlayerId());
      syncDuelResultToSupabase(duelState.roundResults.length >= duelState.rounds);
    } else {
      recordStat(false, 0);
    }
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
      if (state.mode === "duel") {
        renderDuelStandingsModal();
        if (duelState.roundResults.length >= duelState.rounds) {
          openModal("modal-duel-standings");
        }
      } else {
        renderSolutionTiles("modal-solution-tiles");
        openModal("modal-solution");
      }
    } else if (won) {
      playBeep(660, 0.15);
      if (state.mode === "duel") {
        renderDuelStandingsModal();
        if (duelState.roundResults.length >= duelState.rounds) {
          openModal("modal-duel-standings");
        }
      } else {
        openStatsModal();
      }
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
  if (state.mode === "duel") {
    saveDuelRoundState();
    return;
  }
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
  } else if (mode === "duel") {
    const idx = Math.min(duelState.roundIndex, Math.max(0, duelState.words.length - 1));
    state.targetWord = duelState.words[idx] || pickRandomWord();
    duelState.roundStartMs = Date.now();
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

  document.getElementById("btn-mode-daily").addEventListener("click", () => {
    stopDuelPolling();
    startGame("daily");
  });
  document.getElementById("btn-mode-free").addEventListener("click", () => {
    stopDuelPolling();
    startGame("free");
  });
  document.getElementById("btn-mode-duel").addEventListener("click", () => openDuelModal());
  document.getElementById("btn-duel-share").addEventListener("click", () => copyDuelLink(duelState.code));
  document.getElementById("btn-duel-copy-link").addEventListener("click", () => copyDuelLink(duelState.code));
  document.getElementById("btn-duel-standings").addEventListener("click", () => {
    refreshDuelStandings();
    openModal("modal-duel-standings");
  });
  document.getElementById("btn-duel-lobby").addEventListener("click", () => openDuelModal());
  const leaveBtn = document.getElementById("btn-duel-leave");
  if (leaveBtn) {
    leaveBtn.addEventListener("click", () => {
      if (window.confirm(`Duell-Raum ${duelState.code} wirklich verlassen?`)) {
        exitDuelToMode("free");
        showToast("Duell-Raum verlassen.");
      }
    });
  }

  document.getElementById("btn-duel-create").addEventListener("click", async () => {
    try {
      await createDuelRoom();
    } catch (err) {
      document.getElementById("duel-status-msg").textContent = err.message;
    }
  });
  const showCreateBtn = document.getElementById("btn-duel-show-create");
  if (showCreateBtn) {
    showCreateBtn.addEventListener("click", () => {
      setDuelInviteMode(false);
      document.getElementById("duel-status-msg").textContent = "";
    });
  }
  document.getElementById("btn-duel-join").addEventListener("click", async () => {
    try {
      await joinDuelRoom(document.getElementById("duel-join-code").value);
    } catch (err) {
      document.getElementById("duel-status-msg").textContent = err.message;
    }
  });
  const exitDuelToMode = (targetMode = "free") => {
    stopDuelPolling();
    if (duelState.code) {
      clearDuelRoundState(duelState.code, duelState.playerId || getDuelPlayerId());
    }
    duelState.code = "";
    duelState.words = [];
    duelState.seriesToken = "";
    duelState.roundIndex = 0;
    duelState.roundResults = [];
    duelState.players = [];
    closeModal("modal-duel-standings");
    startGame(targetMode);
  };

  const advanceDuelRound = () => {
    if (duelState.roundResults.length >= duelState.rounds) {
      refreshDuelStandings();
      openModal("modal-duel-standings");
      return;
    }
    duelState.roundIndex = duelState.roundResults.length;
    closeModal("modal-duel-standings");
    startGame("duel");
  };
  document.getElementById("btn-duel-next-round").addEventListener("click", advanceDuelRound);
  document.getElementById("btn-duel-post-next").addEventListener("click", advanceDuelRound);
  document.getElementById("btn-duel-post-standings").addEventListener("click", () => {
    refreshDuelStandings();
    openModal("modal-duel-standings");
  });
  document.getElementById("btn-duel-rematch").addEventListener("click", async () => {
    const confirmed = window.confirm(
      `Neues Duell im Raum ${duelState.code} starten?\n\nAlle Spielerstände in diesem Raum werden auf 0 zurückgesetzt und es gibt neue Wörter.`
    );
    if (!confirmed) return;
    try {
      await rematchInSameRoom();
    } catch (err) {
      showToast(err.message || "Revanche fehlgeschlagen.");
    }
  });
  document.getElementById("btn-duel-exit").addEventListener("click", () => exitDuelToMode("free"));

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
    if (e.key === "Escape") {
      const closable = ["modal-help", "modal-settings", "modal-stats", "modal-duel", "modal-duel-standings"];
      for (const id of closable) {
        const el = document.getElementById(id);
        if (el && !el.classList.contains("hidden")) {
          closeModal(id);
          return;
        }
      }
    }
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

  loadDictionary().then(async (loaded) => {
    if (loaded && state.guesses.length === 0 && state.mode !== "duel") {
      startGame(state.mode);
    }
    const params = new URLSearchParams(window.location.search);
    const duelCode = (params.get("duel") || "").trim().toUpperCase();
    if (duelCode) {
      const cfg = getSupabaseConfig();
      const savedName = String(readJSON(`${STORAGE_PREFIX}duel_name`, "") || "").trim();
      if (cfg.url && cfg.anonKey && savedName) {
        try {
          await joinDuelRoom(duelCode);
        } catch {
          openDuelModal({ inviteMode: true, code: duelCode });
        }
      } else {
        openDuelModal({ inviteMode: true, code: duelCode });
      }
    }
  });

  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

init();
