// ===================== 플레잉배팅장기 - app.js =====================
// 화면을 그리고, 플레이어의 선택을 서버(functions/index.js)에 전달하는 파일입니다.
// 판정은 모두 서버가 하고, 화면은 아래 두 가지만 실시간으로 받아 봅니다.
//  1) rooms/$roomId              공개 상태 (숨겨진 숫자는 들어있지 않음)
//  2) privateBoards/$roomId/$나  내 말의 실제 값 (나만 읽을 수 있음)

// ==================== 설정 ====================
// 배경음악/효과음: index.html과 같은 위치에 있는 mp3 파일 이름입니다.
const BGM_FILE = "배경음악.mp3";
const MOVE_SFX_FILE = "장기말효과음.mp3";
// 제한시간: 바꾸려면 functions/index.js의 값도 똑같이 바꿔야 합니다.
const TURN_LIMIT_MS = 3 * 60 * 1000;
const PLACEMENT_LIMIT_MS = 5 * 60 * 1000;
const FUNCTIONS_REGION = "asia-southeast1";

const firebaseApp = firebase.initializeApp(firebaseConfig);
const auth = firebase.auth();
const db = firebase.database();
const fx = firebaseApp.functions(FUNCTIONS_REGION);
const server = {};
["createRoom", "joinRoom", "leaveRoom", "submitPlacement", "movePiece", "duelBet", "duelRaise", "duelFold", "duelCall", "claimForfeit", "rematch"]
  .forEach((name) => { server[name] = fx.httpsCallable(name); });

let myUid = null;
let roomId = null;
let room = null;           // 공개 방 상태
let secret = null;         // 내 비밀 정보 { match, placement, pieces }
let myRole = null;         // 'first'(선공) | 'second'(후공)
let clockOffset = 0;       // 서버 시계 - 내 시계 (타이머를 서버 시각에 맞추기 위한 값)
let subscriptions = [];

let selectedPiece = null;  // 배치 단계에서 고른 말
let selectedCell = null;   // 전투 단계에서 고른 내 말의 칸 { r, c }
let localPlacement = {};   // {"r,c": piece} - 확정 전까지는 내 브라우저에만 있음
let betDraft = null;       // 배팅 칸에 입력 중인 값

let busy = false;          // 서버 응답을 기다리는 중
let waitSeq = 0;           // 이 번호 이상의 방 상태가 도착할 때까지 입력을 잠급니다
let waitTimer = null;
let seenMatch = null;
let seenEvent = null;
let seenMove = null;

const $ = (id) => document.getElementById(id);
const other = (side) => (side === "first" ? "second" : "first");
const sideName = (side) => (side === "first" ? "선공" : "후공");
const boardKey = (r, c) => r + "_" + c;
const serverNow = () => Date.now() + clockOffset;
const showPiece = (p) => (p === "star" ? "★" : p);

// ===================== 저장소 (새로고침해도 이어하기) =====================
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 무시 */ } },
  del(k) { try { localStorage.removeItem(k); } catch (e) { /* 무시 */ } }
};

// ===================== 사운드 =====================
let musicOn = false;
function toggleMusic() {
  const bgm = $("bgm-audio");
  musicOn = !musicOn;
  if (musicOn) {
    bgm.volume = 0.4;
    bgm.play().catch(() => { musicOn = false; $("btn-toggle-music").textContent = "🔈"; });
  } else {
    bgm.pause();
  }
  $("btn-toggle-music").textContent = musicOn ? "🔊" : "🔈";
}
function playMoveSound() {
  const sfx = $("sfx-move");
  try { sfx.currentTime = 0; sfx.play().catch(() => {}); } catch (e) { /* 무시 */ }
}

// ===================== 알림 / 서버 호출 =====================
let toastTimer = null;
function toast(message) {
  $("toast").textContent = message;
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("show"), 3500);
}

function errorText(err) {
  const msg = (err && err.message) || "";
  return /[가-힣]/.test(msg) ? msg : "서버와 통신하지 못했습니다. 인터넷 연결을 확인하고 다시 시도해주세요.";
}

function isLocked() {
  return busy || (room && (room.seq || 0) < waitSeq);
}

function updateBusy() {
  $("busy").style.display = isLocked() ? "" : "none";
}

// 서버에 요청 하나를 보냅니다. 응답이 오고 화면이 갱신될 때까지 다른 입력을 막습니다.
async function send(name, data) {
  if (isLocked()) return null;
  busy = true;
  updateBusy();
  try {
    const res = (await server[name](data)).data || {};
    if (res.seq && roomId) {
      waitSeq = res.seq;
      clearTimeout(waitTimer);
      waitTimer = setTimeout(() => { waitSeq = 0; render(); }, 4000);
    }
    return res;
  } catch (err) {
    toast(errorText(err));
    return null;
  } finally {
    busy = false;
    render();
    updateBusy();
  }
}

const play = (name, data) => send(name, Object.assign({ roomId, seq: room ? room.seq || 0 : 0 }, data));

// 서버 함수는 한동안 안 쓰면 잠들어서 첫 호출이 몇 초 걸립니다. 필요하기 전에 미리 깨워 둡니다.
const lastWarm = {};
function warm(names) {
  if (document.hidden || !myUid) return;
  names.forEach((name) => {
    if (Date.now() - (lastWarm[name] || 0) < 5 * 60 * 1000) return;
    lastWarm[name] = Date.now();
    server[name]({ warm: true }).catch(() => {});
  });
}

// ===================== 로그인 (익명) =====================
auth.onAuthStateChanged(async (user) => {
  if (!user) return;
  myUid = user.uid;
  db.ref(".info/serverTimeOffset").on("value", (snap) => { clockOffset = snap.val() || 0; });

  const saved = store.get("jbj_room");
  if (saved && !roomId) await resumeRoom(saved);
  $("auth-status").style.display = "none";
  $("btn-create-room").disabled = false;
  $("btn-join-room").disabled = false;
  if (!roomId) warm(["createRoom", "joinRoom"]);
});

auth.signInAnonymously().catch(() => {
  $("auth-status").textContent = "서버 연결에 실패했습니다. 새로고침 해주세요.";
});

// 새로고침했을 때 하던 게임으로 돌아갑니다.
async function resumeRoom(code) {
  try {
    const value = (await db.ref("rooms/" + code).get()).val();
    const mine = value && value.players && ["host", "guest"].some((k) => value.players[k] && value.players[k].uid === myUid);
    if (mine) enterRoom(code);
    else store.del("jbj_room");
  } catch (e) { /* 로비에서 코드로 다시 들어갈 수 있음 */ }
}

// ===================== 방 생성 / 입장 / 나가기 =====================
async function createRoom() {
  const chips = parseInt($("input-chips").value, 10);
  if (!(chips >= 5 && chips <= 200)) { toast("시작 칩은 5~200개로 입력해주세요."); return; }
  const res = await send("createRoom", { chips, name: $("input-name").value.trim() });
  if (res) enterRoom(res.roomId);
}

async function joinRoom() {
  const code = $("input-join-code").value.trim().toUpperCase();
  if (!/^[A-Z0-9]{5}$/.test(code)) { toast("방 코드 5자리를 입력해주세요."); return; }
  const res = await send("joinRoom", { code, name: $("input-name").value.trim() });
  if (res) enterRoom(code);
}

function enterRoom(code) {
  exitRoom();
  roomId = code;
  store.set("jbj_room", code);
  const roomRef = db.ref("rooms/" + code);
  const secretRef = db.ref(`privateBoards/${code}/${myUid}`);
  const lost = () => toast("서버와 연결이 끊어졌습니다. 새로고침 해주세요.");
  roomRef.on("value", (snap) => {
    room = snap.val();
    if (!room) { exitRoom(); showScreen("lobby"); return; }
    render();
  }, lost);
  secretRef.on("value", (snap) => { secret = snap.val(); render(); }, lost);
  subscriptions = [roomRef, secretRef];
}

function exitRoom() {
  subscriptions.forEach((ref) => ref.off());
  subscriptions = [];
  store.del("jbj_room");
  roomId = room = secret = myRole = seenMatch = seenEvent = seenMove = null;
  waitSeq = 0;
  updateBusy();
}

async function leaveRoom() {
  if (!roomId) return;
  const code = roomId;
  if (!(await send("leaveRoom", { roomId: code }))) return;
  if (roomId === code) exitRoom();
  showScreen("lobby");
}

async function resign() {
  if (confirm("정말 기권할까요? 이번 판은 패배로 끝납니다.")) await send("leaveRoom", { roomId });
}

async function copyCode() {
  try {
    await navigator.clipboard.writeText(roomId);
    toast("방 코드를 복사했습니다: " + roomId);
  } catch (e) {
    toast("복사하지 못했습니다. 코드를 직접 전달해주세요: " + roomId);
  }
}

// ===================== 화면 고르기 =====================
function showScreen(name) {
  ["lobby", "waiting", "placement", "battle", "result"].forEach((s) => {
    $("screen-" + s).style.display = s === name ? "" : "none";
  });
}

function render() {
  if (!room || !roomId) return;
  const me = ["host", "guest"].find((k) => room.players[k] && room.players[k].uid === myUid);
  myRole = room.roles && me ? (room.roles.first === me ? "first" : "second") : null;

  if (room.matchNumber !== seenMatch) { // 새 판: 지난 판의 선택을 비웁니다
    seenMatch = room.matchNumber;
    selectedPiece = selectedCell = betDraft = null;
    loadDraft();
  }
  if (room.turn !== myRole || room.duel) selectedCell = null;
  if (!room.duel) betDraft = null;
  noticeChanges();

  if (room.status === "waiting") {
    $("room-code-display").textContent = roomId;
    showScreen("waiting");
  } else if (room.status === "placement") {
    renderPlacement();
    showScreen("placement");
    warm(["submitPlacement", "movePiece", "duelBet", "duelRaise", "duelFold", "duelCall"]);
  } else if (room.status === "battle") {
    renderBattle();
    showScreen("battle");
  } else if (room.status === "finished") {
    renderResult();
    showScreen("result");
  }
  updateTimers();
  updateBusy();
}

// 상대가 움직였을 때 효과음, 결투가 끝났을 때 알림
function noticeChanges() {
  const move = room.lastMove ? JSON.stringify(room.lastMove) + room.turnNumber : "";
  if (seenMove !== null && move && move !== seenMove && room.lastMove.by !== myRole) playMoveSound();
  seenMove = move;
  const event = room.lastEvent ? room.lastEvent.n : 0;
  if (seenEvent !== null && event && event !== seenEvent) {
    toast(eventText(room.lastEvent));
    ["last-event", "result-event"].forEach((id) => {
      $(id).classList.remove("flash");
      void $(id).offsetWidth;
      $(id).classList.add("flash");
    });
  }
  seenEvent = event;
}

function nameOf(side) {
  const player = room.players[room.roles[side]];
  return (player && player.name) || sideName(side);
}

// ===================== 말 / 판 그리기 =====================
const isBlack = (v) => v === "black" || ["2", "4", "6", "8", "10", "Q"].includes(v);
const pieceImage = (v) => (v === "star" ? "assets/star.png" : isBlack(v) ? "assets/black.png" : "assets/white.png");

// 화면에 그릴 말 정보: 내 말이거나 공개된 말이면 숫자까지, 아니면 색만
function pieceInfo(occ) {
  if (!occ) return null;
  const mine = occ.owner === myRole;
  let value = occ.revealed ? occ.piece : null;
  if (!value && mine && secret && secret.match === room.matchNumber) value = secret.pieces[occ.id];
  return { mine, value: value || null, color: occ.color, revealed: !!occ.revealed };
}

// 내 말은 파란 테두리, 상대 말은 빨간 테두리로 구분합니다.
function makePiece(info) {
  const wrap = document.createElement("div");
  wrap.className = "piece " + (info.mine ? "mine" : "theirs") + (info.revealed ? " revealed" : "");
  const img = document.createElement("img");
  img.src = pieceImage(info.value || info.color);
  img.alt = "";
  wrap.appendChild(img);
  if (info.value && info.value !== "star") {
    const label = document.createElement("span");
    label.className = "piece-rank";
    label.textContent = info.value;
    wrap.appendChild(label);
  }
  return wrap;
}

// 어느 쪽이든 내 진영이 항상 아래에 오도록 후공은 판을 180도 돌려서 봅니다.
function drawBoard(el, paint) {
  el.innerHTML = "";
  for (let i = 0; i < ROWS; i++) {
    for (let j = 0; j < COLS; j++) {
      const r = myRole === "second" ? ROWS - 1 - i : i;
      const c = myRole === "second" ? COLS - 1 - j : j;
      const cell = document.createElement("div");
      cell.className = "cell";
      cell.dataset.cell = boardKey(r, c);
      paint(cell, r, c);
      el.appendChild(cell);
    }
  }
}

// ===================== 배치 단계 =====================
const draftKey = () => `jbj_draft_${roomId}_${room.matchNumber}`;
function loadDraft() {
  localPlacement = {};
  try { localPlacement = JSON.parse(store.get("jbj_draft_key") === draftKey() ? store.get("jbj_draft") : "{}") || {}; } catch (e) { /* 무시 */ }
}
function saveDraft() {
  store.set("jbj_draft_key", draftKey());
  store.set("jbj_draft", JSON.stringify(localPlacement));
}

function renderPlacement() {
  const done = room.placementDone && room.placementDone[myRole];
  const rivalDone = room.placementDone && room.placementDone[other(myRole)];
  const locked = done || isLocked();
  const saved = secret && secret.match === room.matchNumber ? secret.placement : null;
  const placement = {};
  if (done && saved) for (const k in saved) placement[k.replace("_", ",")] = saved[k];
  else Object.assign(placement, localPlacement);

  $("placement-role").textContent = `나는 ${sideName(myRole)} · 상대는 ${nameOf(other(myRole))}`;
  $("placement-status").textContent = done
    ? "배치 완료! 상대를 기다리는 중..."
    : "아래에서 말을 고른 뒤 내 진영 칸을 눌러 배치하세요." + (rivalDone ? " (상대는 배치를 끝냈습니다)" : "");

  const home = new Set(homeCells(myRole).map(({ r, c }) => r + "," + c));
  drawBoard($("placement-board"), (cell, r, c) => {
    const key = r + "," + c;
    if (!home.has(key)) return;
    cell.classList.add("mine-zone");
    const piece = placement[key];
    if (piece) cell.appendChild(makePiece({ mine: true, value: piece }));
    if (locked) return;
    cell.classList.add("clickable");
    cell.onclick = () => {
      if (selectedPiece) { // 이미 말이 있는 칸이면 그 말은 팔레트로 돌아갑니다
        localPlacement[key] = selectedPiece;
        selectedPiece = null;
        playMoveSound();
      } else if (piece) {
        delete localPlacement[key];
        selectedPiece = piece;
      }
      saveDraft();
      renderPlacement();
    };
  });

  const used = new Set(Object.values(placement));
  $("placement-palette").innerHTML = "";
  PIECE_ORDER.filter((p) => !used.has(p)).forEach((p) => {
    const chip = document.createElement("button");
    chip.className = "piece-chip" + (selectedPiece === p ? " selected" : "");
    chip.textContent = showPiece(p);
    chip.disabled = locked;
    chip.onclick = () => { selectedPiece = selectedPiece === p ? null : p; renderPlacement(); };
    $("placement-palette").appendChild(chip);
  });
  $("btn-random-placement").disabled = locked || used.size === PIECE_ORDER.length;
  $("btn-confirm-placement").disabled = locked || used.size !== PIECE_ORDER.length;
}

function fillRandom() {
  const used = new Set(Object.values(localPlacement));
  const rest = PIECE_ORDER.filter((p) => !used.has(p));
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  homeCells(myRole).forEach(({ r, c }) => {
    if (!localPlacement[r + "," + c]) localPlacement[r + "," + c] = rest.pop();
  });
  selectedPiece = null;
  saveDraft();
  renderPlacement();
}

const confirmPlacement = () => play("submitPlacement", { placement: localPlacement });

// ===================== 전투 단계 =====================
const sameCell = (a, r, c) => !!a && a.r === r && a.c === c;

function paintBattleCell(cell, r, c) {
  const board = room.board || {};
  const duel = room.duel;
  const occ = board[boardKey(r, c)];
  if (room.lastMove && (sameCell(room.lastMove.from, r, c) || sameCell(room.lastMove.to, r, c))) cell.classList.add("last-move");

  if (duel && sameCell(duel.pos, r, c)) { // 결투 중인 칸: 공격자(왼쪽)와 수비자(오른쪽)
    const pair = document.createElement("div");
    pair.className = "duel-pair";
    pair.appendChild(makePiece(pieceInfo(board[boardKey(duel.from.r, duel.from.c)])));
    pair.appendChild(makePiece(pieceInfo(occ)));
    cell.appendChild(pair);
  } else if (occ && !(duel && sameCell(duel.from, r, c))) {
    cell.appendChild(makePiece(pieceInfo(occ)));
  }
}

function renderBattle() {
  const rival = other(myRole);
  $("name-mine").textContent = `나 (${sideName(myRole)})`;
  $("name-opp").textContent = `${nameOf(rival)} (${sideName(rival)})`;
  $("chip-mine").textContent = room.chips[myRole];
  $("chip-opp").textContent = room.chips[rival];

  const myTurn = (room.duel ? room.duel.turnToAct : room.turn) === myRole;
  $("turn-indicator").textContent = room.duel
    ? (myTurn ? "결투 중 - 내가 결정할 차례" : "결투 중 - 상대가 결정하는 중")
    : (myTurn ? "내 차례입니다" : "상대 차례입니다");
  $("turn-indicator").className = "turn-indicator " + (myTurn ? "my-turn" : "opp-turn");

  const canMove = myTurn && !room.duel && !isLocked();
  if (!canMove) selectedCell = null;
  drawBoard($("battle-board"), (cell, r, c) => {
    paintBattleCell(cell, r, c);
    if (!canMove) return;
    const occ = room.board[boardKey(r, c)];
    const mine = occ && occ.owner === myRole;
    const reachable = selectedCell && !mine && Math.max(Math.abs(selectedCell.r - r), Math.abs(selectedCell.c - c)) === 1;
    if (sameCell(selectedCell, r, c)) cell.classList.add("selected");
    if (reachable) cell.classList.add(occ ? "can-attack" : "can-move");
    if (mine || reachable) cell.classList.add("clickable");
    cell.onclick = () => {
      if (mine) {
        selectedCell = sameCell(selectedCell, r, c) ? null : { r, c };
        renderBattle();
      } else if (reachable) {
        const from = selectedCell;
        selectedCell = null;
        playMoveSound();
        play("movePiece", { from, to: { r, c } });
        renderBattle();
      } else if (selectedCell) {
        selectedCell = null;
        renderBattle();
      }
    };
  });

  const goal = room.goalPending || {};
  const danger = goal[rival] && room.turn === myRole;
  const chance = goal[myRole] && room.turn === rival;
  $("goal-warning").style.display = danger || chance ? "" : "none";
  $("goal-warning").classList.toggle("chance", !danger);
  $("goal-warning").textContent = danger
    ? "⚠ 상대 말이 내 끝줄에 도착했습니다! 이번 턴에 없애지 못하면 패배합니다."
    : "내 말이 상대 끝줄에 도착했습니다! 상대가 이번 턴에 없애지 못하면 승리합니다.";

  $("last-event").style.display = room.lastEvent && !room.duel ? "" : "none";
  $("last-event").textContent = room.lastEvent ? "지난 결투: " + eventText(room.lastEvent) : "";
  renderDuel();
}

// ===================== 결투(배팅) 단계 =====================
function renderDuel() {
  const d = room.duel;
  $("duel-box").style.display = d ? "" : "none";
  if (!d) return;
  const rival = other(myRole);
  const attacking = d.attacker === myRole;
  $("duel-title").textContent = attacking ? "결투! (내가 공격)" : "결투! (상대가 공격)";
  $("duel-pot").textContent = d.contrib.first + d.contrib.second;
  $("duel-my-contrib").textContent = d.contrib[myRole];
  $("duel-opp-contrib").textContent = d.contrib[rival];

  const attacker = pieceInfo(room.board[boardKey(d.from.r, d.from.c)]);
  const defender = pieceInfo(room.board[boardKey(d.pos.r, d.pos.c)]);
  const versus = $("duel-versus");
  versus.innerHTML = "";
  versus.appendChild(makePiece(attacking ? attacker : defender));
  versus.appendChild(document.createTextNode("VS"));
  versus.appendChild(makePiece(attacking ? defender : attacker));

  const actions = $("duel-actions");
  actions.innerHTML = "";
  if (d.turnToAct !== myRole) {
    actions.textContent = "상대의 결정을 기다리는 중...";
    return;
  }
  const locked = isLocked();
  const button = (text, onclick, cls) => {
    const b = document.createElement("button");
    b.textContent = text;
    b.className = cls || "";
    b.disabled = locked;
    b.onclick = onclick;
    return b;
  };
  // 칩 개수를 입력하고 보내는 줄
  const amountRow = (max, label, name) => {
    const row = document.createElement("div");
    row.className = "bet-row";
    const input = document.createElement("input");
    Object.assign(input, { type: "number", min: 1, max, disabled: locked, value: betDraft === null ? 1 : betDraft });
    input.setAttribute("aria-label", label);
    input.oninput = () => { betDraft = input.value; };
    input.onfocus = () => setTimeout(() => input.select(), 0); // 누르고 바로 숫자를 치면 새 값이 되도록
    const submit = () => {
      const n = Number(input.value);
      if (!Number.isInteger(n) || n < 1 || n > max) { toast(`1~${max} 사이의 숫자를 입력해주세요.`); return; }
      betDraft = null;
      play(name, { amount: n });
    };
    row.append(input, button(`${label} (1~${max})`, submit));
    return row;
  };

  const mine = room.chips[myRole];
  const theirs = room.chips[rival];
  if (d.stage === "opening") {
    const max = Math.min(mine, theirs);
    if (max >= 1) actions.appendChild(amountRow(max, "배팅", "duelBet"));
    else actions.appendChild(button("추가 배팅 없이 진행", () => play("duelBet", { amount: 0 })));
    return;
  }
  const gap = d.contrib[rival] - d.contrib[myRole];
  const raiseMax = Math.min(mine - gap, theirs);
  const row = document.createElement("div");
  row.className = "bet-row";
  row.append(button(gap ? `콜 (${gap}칩 추가)` : "콜", () => play("duelCall")), button("폴드", () => play("duelFold"), "danger"));
  actions.appendChild(row);
  if (raiseMax >= 1) actions.appendChild(amountRow(raiseMax, "레이즈", "duelRaise"));
}

// 결투 결과 문장. 콜로 진 말의 숫자는 룰에 따라 알려주지 않습니다.
function eventText(e) {
  if (e.type === "star") return "★ 자폭! 두 말이 함께 제거되었습니다.";
  if (e.type === "draw") return "무승부! 같은 숫자라 두 말 모두 제거되고 칩은 돌려받았습니다.";
  const won = e.winner === myRole;
  if (e.type === "call") {
    return won ? `승리! (내 말 ${e.piece}) 칩 ${e.amount}개를 얻었습니다.` : `패배. (상대 말 ${e.piece}) 칩 ${e.amount}개를 잃었습니다.`;
  }
  const bonus = e.bonus ? ` 2의 폴드 보너스로 ${e.bonus}개를 더 ${won ? "얻었습니다" : "잃었습니다"}.` : "";
  return (won ? `상대가 폴드해 칩 ${e.amount}개를 얻었습니다.` : `폴드해서 칩 ${e.amount}개를 잃었습니다.`) + bonus;
}

// ===================== 타이머 =====================
function showRemain(el, startedAt, limit) {
  const remain = Math.min(limit, Math.max(0, limit - (serverNow() - startedAt)));
  const sec = Math.ceil(remain / 1000);
  el.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  el.parentElement.classList.toggle("urgent", sec <= 30);
  return serverNow() - startedAt - limit; // 넘긴 시간(ms). 음수면 아직 남음
}

let lastClaim = 0;
function claimTimeout() {
  if (Date.now() - lastClaim < 4000) return;
  lastClaim = Date.now();
  server.claimForfeit({ roomId }).catch(() => {});
}

function updateTimers() {
  if (!room || !myRole) return;
  if (room.status === "battle") {
    const over = showRemain($("timer-display"), room.duel ? room.duel.actStartedAt : room.turnStartedAt, TURN_LIMIT_MS);
    if (over > 2500) claimTimeout();
    warm(["movePiece", "duelBet", "duelRaise", "duelFold", "duelCall"]);
  } else if (room.status === "placement") {
    const over = showRemain($("placement-timer"), room.placementStartedAt, PLACEMENT_LIMIT_MS);
    if (over > 0 && over < 6000 && !room.placementDone[myRole] && !isLocked()) { // 시간 종료: 남은 말을 채워서 자동 확정
      fillRandom();
      confirmPlacement();
    } else if (over > 8500) claimTimeout();
  }
}
setInterval(updateTimers, 500);

// ===================== 결과 화면 =====================
function renderResult() {
  const draw = room.winner === "draw";
  const won = room.winner === myRole;
  $("result-title").textContent = draw ? "무승부입니다" : won ? "🎉 승리했습니다!" : "패배했습니다";
  const reasons = {
    chips: ["상대의 칩을 모두 땄습니다.", "칩을 모두 잃었습니다."],
    goal: ["내 말이 상대 진영 끝줄에서 1턴을 버텼습니다.", "상대 말이 내 진영 끝줄에서 1턴을 버텼습니다."],
    elimination: ["상대의 말을 모두 제거했습니다.", "내 말이 모두 제거되었습니다."],
    timeout: ["상대가 제한시간 3분을 넘겼습니다.", "제한시간 3분을 넘겼습니다."],
    resign: ["상대가 기권했습니다.", "기권했습니다."],
    wipeout: ["양쪽 말이 모두 사라졌고, 내 칩이 더 많습니다.", "양쪽 말이 모두 사라졌고, 상대 칩이 더 많습니다."]
  };
  $("result-reason").textContent = draw ? "양쪽 말이 모두 사라졌고 칩 개수도 같습니다." : (reasons[room.winReason] || ["", ""])[won ? 0 : 1];
  $("result-chips").textContent = `남은 칩 - 나 ${room.chips[myRole]} : ${room.chips[other(myRole)]} ${nameOf(other(myRole))}`;
  $("result-event").style.display = room.lastEvent ? "" : "none";
  $("result-event").textContent = room.lastEvent ? "마지막 결투: " + eventText(room.lastEvent) : "";

  const me = room.roles[myRole];
  const rival = me === "host" ? "guest" : "host";
  const gone = room.left && room.left[rival];
  const asked = room.rematch && room.rematch[me];
  const invited = room.rematch && room.rematch[rival];
  $("btn-rematch").disabled = !!(gone || asked || isLocked());
  $("btn-rematch").textContent = invited ? "재대결 수락하기" : "다시하기 (재대결)";
  $("rematch-status").textContent = gone ? "상대가 방을 나갔습니다."
    : asked ? "상대의 수락을 기다리는 중..."
    : invited ? "상대가 재대결을 원합니다!"
    : draw ? "다음 판은 선공과 후공이 바뀝니다." : "다음 판은 이긴 사람이 후공, 진 사람이 선공입니다.";

  drawBoard($("result-board"), paintBattleCell);
}

// ===================== 버튼 연결 =====================
window.addEventListener("DOMContentLoaded", () => {
  $("bgm-audio").src = BGM_FILE;
  $("sfx-move").src = MOVE_SFX_FILE;
  $("input-name").value = store.get("jbj_name") || "";
  $("input-name").onchange = () => store.set("jbj_name", $("input-name").value.trim());
  $("btn-create-room").onclick = createRoom;
  $("btn-join-room").onclick = joinRoom;
  $("btn-copy-code").onclick = copyCode;
  $("btn-cancel-room").onclick = leaveRoom;
  $("btn-random-placement").onclick = fillRandom;
  $("btn-confirm-placement").onclick = confirmPlacement;
  document.querySelectorAll(".btn-resign").forEach((b) => { b.onclick = resign; });
  $("btn-rematch").onclick = () => play("rematch");
  $("btn-back-lobby").onclick = leaveRoom;
  $("btn-toggle-music").onclick = toggleMusic;
  $("btn-rules").onclick = () => { $("rules-dialog").showModal(); $("rules-dialog").scrollTop = 0; };
  $("btn-close-rules").onclick = () => $("rules-dialog").close();
});
