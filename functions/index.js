// ===================== 플레잉배팅장기 - Cloud Functions =====================
// 게임의 모든 판정은 이 파일에서만 이루어집니다. 클라이언트(브라우저)는 DB에 직접
// 쓸 수 없고(database.rules.json), 아래 함수들을 호출해서만 게임을 진행합니다.
//
// [데이터 구조]
//  rooms/$roomId                 공개 상태. board의 각 말은 { owner, id, color, revealed, piece? }
//  privateBoards/$roomId/$uid    본인만 읽을 수 있는 비밀 정보 { match, placement, pieces }
//                                pieces 는 { 말번호(id): 실제 값 } 형태입니다.
//
// 비밀 값은 "위치"가 아니라 "말번호(id)"에 붙어 있습니다. 그래서 말이 움직여도 비밀
// 정보는 고칠 필요가 없고, 모든 진행이 방 하나의 트랜잭션 안에서 한 번에 끝납니다.
// (예전에는 공개판과 비밀판을 따로 고쳐서, 빠르게 두 번 누르면 말이 고장 났습니다.)

const crypto = require("crypto");
const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
admin.initializeApp();
const db = admin.database();

const { PIECE_ORDER, homeCells, goalRow, inBounds, resolveDuel, isValidPlacement, pieceColor } = require("./rules.js");

const HttpsError = functions.https.HttpsError;
const REGION = "asia-southeast1"; // Realtime Database와 같은 리전

// ---- 숫자만 바꾸면 되는 설정 (app.js 맨 위의 값과 똑같이 맞춰주세요) ----
const TURN_LIMIT_MS = 3 * 60 * 1000;      // 한 턴(또는 결투 결정) 제한시간: 3분
const PLACEMENT_LIMIT_MS = 5 * 60 * 1000; // 배치 제한시간: 5분 (넘기면 남은 말은 무작위 배치)
const GRACE_MS = 2000;                    // 통신 지연을 봐주는 시간
const PLACEMENT_GRACE_MS = 8000;
const FOLD_BONUS_RANK = "2";              // 2가 폴드로 이기면
const FOLD_BONUS_AMOUNT = 10;             // 상대 칩 10개를 추가로 가져옵니다

const other = (side) => (side === "first" ? "second" : "first");
const sideName = (side) => (side === "first" ? "선공" : "후공");
const boardKey = (r, c) => r + "_" + c;
const fail = (code, message) => new HttpsError(code, message);

function shuffled(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ===================== 공통 도구 =====================

// 함수 하나를 등록합니다. { warm: true } 로 부르면 아무 일도 하지 않고 서버만 깨웁니다.
// (첫 호출이 몇 초씩 걸리는 현상을 줄이려고, 화면에서 미리 한 번씩 불러 둡니다.)
function callable(handler) {
  return functions.region(REGION).https.onCall(async (data, context) => {
    if (!context.auth) throw fail("unauthenticated", "로그인이 필요합니다. 새로고침 후 다시 시도해주세요.");
    data = data || {};
    if (data.warm) {
      await db.ref("warm").get();
      return { warm: true };
    }
    return handler(context.auth.uid, data);
  });
}

function parseRoomId(value) {
  const id = String(value || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{5}$/.test(id)) throw fail("invalid-argument", "방 코드는 영문과 숫자 5자리입니다.");
  return id;
}

function identityOf(r, uid) {
  if (r.players && r.players.host && r.players.host.uid === uid) return "host";
  if (r.players && r.players.guest && r.players.guest.uid === uid) return "guest";
  return null;
}

function roleOf(r, uid) {
  const identity = identityOf(r, uid);
  if (!identity) throw fail("permission-denied", "이 방의 참가자가 아닙니다.");
  if (!r.roles) throw fail("failed-precondition", "아직 상대가 입장하지 않았습니다.");
  return r.roles.first === identity ? "first" : "second";
}

function uidOfRole(r, role) {
  return r.players[r.roles[role]].uid;
}

async function readRoom(roomId) {
  const snap = await db.ref("rooms/" + roomId).get();
  if (!snap.exists()) throw fail("not-found", "존재하지 않는 방입니다.");
  return snap.val();
}

// 방 상태를 바꾸는 유일한 통로. change(r)가 HttpsError를 던지면 아무것도 바뀌지 않습니다.
async function mutate(roomId, change) {
  let failure = null;
  let output = null;
  const result = await db.ref("rooms/" + roomId).transaction((r) => {
    failure = null;
    output = null;
    if (r === null) return null; // 아직 서버 값을 못 받았거나 방이 없음
    try {
      output = change(r) || {};
      r.seq = (r.seq || 0) + 1;
      output.seq = r.seq;
      return r;
    } catch (e) {
      failure = e;
      return undefined; // 취소
    }
  });
  if (failure) {
    if (failure instanceof HttpsError) throw failure;
    console.error(failure);
    throw fail("internal", "서버 오류가 발생했습니다. 다시 시도해주세요.");
  }
  if (!result.committed || !output) throw fail("not-found", "존재하지 않는 방입니다.");
  return Object.assign({ ok: true }, output);
}

// 화면이 보고 있던 상태와 서버 상태가 다르면(연속 클릭, 늦게 도착한 요청) 거절합니다.
function requireFresh(r, seq) {
  if (seq !== undefined && seq !== null && seq !== (r.seq || 0)) {
    throw fail("aborted", "그 사이 상황이 바뀌었습니다. 화면을 확인하고 다시 선택해주세요.");
  }
}

function addLog(r, msg) {
  r.log = r.log || {};
  r.log[Object.keys(r.log).length] = { t: Date.now(), msg };
}

// ===================== 승패 판정 =====================

function finish(r, winner, reason) {
  r.winner = winner; // "first" | "second" | "draw"
  r.winReason = reason;
  r.status = "finished";
  r.duel = null;
  addLog(r, winner === "draw" ? `무승부 (${reason})` : `${sideName(winner)} 승리 (${reason})`);
}

// finishedSide가 한 턴을 마친 직후의 판정.
// 순서: 칩 0개 -> 말 전멸 -> 끝줄 생존
function judge(r, finishedSide) {
  if (r.chips.first <= 0) return finish(r, "second", "chips");
  if (r.chips.second <= 0) return finish(r, "first", "chips");

  const count = { first: 0, second: 0 };
  for (const k in r.board) count[r.board[k].owner]++;
  if (count.first === 0 && count.second === 0) {
    // 양쪽 전멸: 칩이 많은 쪽이 승리, 칩도 같으면 무승부
    const d = r.chips.first - r.chips.second;
    return finish(r, d > 0 ? "first" : d < 0 ? "second" : "draw", "wipeout");
  }
  if (count.first === 0) return finish(r, "second", "elimination");
  if (count.second === 0) return finish(r, "first", "elimination");

  // 끝줄 생존: 상대가 끝줄에 올려둔 말이 내 턴이 끝날 때까지 살아 있으면 상대 승리.
  // 선공/후공 기록을 따로 두어서, 둘 다 끝줄에 도착해도 먼저 도착한 쪽이 이깁니다.
  const rival = other(finishedSide);
  const goal = r.goalPending && r.goalPending[rival];
  if (goal) {
    const cell = r.board[boardKey(goal.r, goal.c)];
    if (cell && cell.id === goal.id) return finish(r, rival, "goal");
    r.goalPending[rival] = null;
  }
}

function endTurn(r) {
  const finishedSide = r.turn;
  r.duel = null;
  judge(r, finishedSide);
  if (r.winner) return;
  r.turn = other(finishedSide);
  r.turnNumber = (r.turnNumber || 0) + 1;
  r.turnStartedAt = Date.now();
}

function markArrival(r, side, row, col, id) {
  if (row !== goalRow(side)) return;
  r.goalPending = r.goalPending || {};
  r.goalPending[side] = { r: row, c: col, id };
}

function activeSide(r) {
  return r.duel ? r.duel.turnToAct : r.turn;
}

// 제한시간이 지났으면 기권패 처리하고 true
function expire(r) {
  if (r.status !== "battle") return false;
  const startedAt = r.duel ? r.duel.actStartedAt : r.turnStartedAt;
  if (!startedAt || Date.now() - startedAt <= TURN_LIMIT_MS + GRACE_MS) return false;
  finish(r, other(activeSide(r)), "timeout");
  return true;
}

// ===================== 방 생성 / 입장 / 나가기 =====================

exports.createRoom = callable(async (uid, data) => {
  let chips = parseInt(data.chips, 10);
  if (!Number.isFinite(chips)) chips = 30;
  chips = Math.max(5, Math.min(200, chips));
  const name = String(data.name || "").trim().slice(0, 12) || "방장";
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

  for (let attempt = 0; attempt < 8; attempt++) {
    let code = "";
    for (let i = 0; i < 5; i++) code += chars[crypto.randomInt(chars.length)];
    const result = await db.ref("rooms/" + code).transaction((r) => {
      if (r !== null) return undefined; // 이미 있는 코드 - 다시 뽑기
      return {
        createdAt: Date.now(),
        seq: 1,
        chipsStart: chips,
        status: "waiting",
        players: { host: { name, uid } },
        matchNumber: 1,
        chips: { first: chips, second: chips },
        log: { 0: { t: Date.now(), msg: `${name}님이 방을 만들었습니다. (시작 칩 ${chips}개)` } }
      };
    });
    if (result.committed) return { ok: true, roomId: code };
  }
  throw fail("resource-exhausted", "방 코드 생성에 실패했습니다. 다시 시도해주세요.");
});

exports.joinRoom = callable(async (uid, data) => {
  const roomId = parseRoomId(data.code);
  const name = String(data.name || "").trim().slice(0, 12) || "참가자";
  const hostIsFirst = crypto.randomInt(2) === 0;

  return mutate(roomId, (r) => {
    const identity = identityOf(r, uid);
    if (identity) { // 방장/손님 모두 언제든 다시 들어올 수 있습니다
      if (r.left) r.left[identity] = null;
      return { rejoined: true };
    }
    if (r.players.guest) throw fail("failed-precondition", "이미 두 명이 모두 들어온 방입니다.");
    r.players.guest = { name, uid };
    r.roles = hostIsFirst ? { first: "host", second: "guest" } : { first: "guest", second: "host" };
    startPlacement(r);
    addLog(r, `${name}님이 입장했습니다. 선공: ${r.players[r.roles.first].name} / 후공: ${r.players[r.roles.second].name}`);
  });
});

exports.leaveRoom = callable(async (uid, data) => {
  const roomId = parseRoomId(data.roomId);
  const room = await readRoom(roomId);
  if (!identityOf(room, uid)) throw fail("permission-denied", "이 방의 참가자가 아닙니다.");

  if (room.status === "waiting") { // 아무도 안 들어온 방은 지웁니다
    const result = await db.ref("rooms/" + roomId).transaction((r) => {
      if (r === null) return null;
      return r.status === "waiting" ? null : undefined;
    });
    if (result.committed) return { ok: true };
  }
  return mutate(roomId, (r) => {
    const identity = identityOf(r, uid);
    if (r.status === "finished") {
      r.left = r.left || {};
      r.left[identity] = true;
      r.rematch = null;
      return;
    }
    finish(r, other(roleOf(r, uid)), "resign"); // 진행 중에 나가면 기권패
  });
});

// ===================== 배치 =====================

function startPlacement(r) {
  r.status = "placement";
  r.placementStartedAt = Date.now();
  r.placementDone = { first: false, second: false };
  r.chips = { first: r.chipsStart, second: r.chipsStart };
  r.board = null;
  r.turn = "first";
  r.turnNumber = 0;
  r.turnStartedAt = null;
  r.duel = null;
  r.goalPending = null;
  r.lastMove = null;
  r.lastEvent = null;
  r.winner = null;
  r.winReason = null;
  r.rematch = null;
}

function randomPlacement(role) {
  const placement = {};
  const pieces = shuffled(PIECE_ORDER);
  homeCells(role).forEach(({ r, c }, i) => { placement[r + "," + c] = pieces[i]; });
  return placement;
}

// 배치를 비밀 경로에 저장합니다. 한 판에 한 번만 저장되고, 이미 있으면 그대로 둡니다.
async function savePlacement(roomId, uid, role, match, placement) {
  // 말번호는 무작위로 섞어서 붙입니다 (번호를 보고 말의 값을 짐작할 수 없도록).
  const ids = shuffled(PIECE_ORDER.map((_, i) => role[0] + (i + 1)));
  const secret = { match, placement: {}, pieces: {}, cells: {} };
  Object.keys(placement).forEach((key, i) => {
    const cell = key.replace(",", "_");
    secret.placement[cell] = placement[key];
    secret.cells[cell] = ids[i];
    secret.pieces[ids[i]] = placement[key];
  });
  await db.ref(`privateBoards/${roomId}/${uid}`).transaction((old) => {
    if (old && old.match === match) return undefined;
    return secret;
  });
}

async function readSecrets(roomId, room) {
  const sides = ["first", "second"];
  const snaps = await Promise.all(sides.map((s) => db.ref(`privateBoards/${roomId}/${uidOfRole(room, s)}`).get()));
  const secrets = {};
  sides.forEach((s, i) => {
    const v = snaps[i].val();
    secrets[s] = v && v.match === room.matchNumber ? v : null;
  });
  return secrets;
}

// 배치 완료 표시를 하고, 양쪽 다 끝났으면 전투를 시작합니다.
async function completePlacement(roomId, room, role) {
  const match = room.matchNumber;
  const sameStage = (r) => r.status === "placement" && r.matchNumber === match;
  let res = await mutate(roomId, (r) => {
    if (sameStage(r)) r.placementDone[role] = true;
  });
  const secrets = await readSecrets(roomId, room);
  if (!secrets.first || !secrets.second) return res;

  res = await mutate(roomId, (r) => {
    if (!sameStage(r)) return;
    r.board = {};
    for (const side of ["first", "second"]) {
      const s = secrets[side];
      for (const cell in s.cells) {
        const id = s.cells[cell];
        r.board[cell] = { owner: side, id, color: pieceColor(s.pieces[id]), revealed: false };
      }
    }
    r.placementDone = { first: true, second: true };
    r.status = "battle";
    r.turn = "first";
    r.turnNumber = 1;
    r.turnStartedAt = Date.now();
    addLog(r, "양쪽 배치가 끝났습니다. 선공부터 시작합니다.");
  });
  return res;
}

exports.submitPlacement = callable(async (uid, data) => {
  const roomId = parseRoomId(data.roomId);
  const placement = data.placement || {};
  const room = await readRoom(roomId);
  const role = roleOf(room, uid);
  if (room.status !== "placement") throw fail("failed-precondition", "지금은 배치 단계가 아닙니다.");
  const allowed = new Set(homeCells(role).map(({ r, c }) => r + "," + c));
  if (!isValidPlacement(placement) || !Object.keys(placement).every((k) => allowed.has(k))) {
    throw fail("invalid-argument", "내 진영 14칸에 서로 다른 말 14개를 모두 배치해주세요.");
  }
  await savePlacement(roomId, uid, role, room.matchNumber, placement);
  return completePlacement(roomId, room, role);
});

// ===================== 이동 / 결투 시작 =====================

exports.movePiece = callable(async (uid, data) => {
  const roomId = parseRoomId(data.roomId);
  const from = data.from || {};
  const to = data.to || {};
  if (![from.r, from.c, to.r, to.c].every(Number.isInteger) || !inBounds(from.r, from.c) || !inBounds(to.r, to.c)) {
    throw fail("invalid-argument", "판 안의 칸으로만 이동할 수 있습니다.");
  }
  if (Math.max(Math.abs(from.r - to.r), Math.abs(from.c - to.c)) !== 1) {
    throw fail("invalid-argument", "인접한 칸으로만 이동할 수 있습니다.");
  }

  return mutate(roomId, (r) => {
    const role = roleOf(r, uid);
    if (r.status !== "battle") throw fail("failed-precondition", "전투 단계가 아닙니다.");
    if (expire(r)) return { result: "timeout" };
    if (r.duel) throw fail("failed-precondition", "결투 중에는 이동할 수 없습니다.");
    if (r.turn !== role) throw fail("failed-precondition", "내 차례가 아닙니다.");
    requireFresh(r, data.seq);

    const fromKey = boardKey(from.r, from.c);
    const toKey = boardKey(to.r, to.c);
    const mover = r.board[fromKey];
    const target = r.board[toKey];
    if (!mover || mover.owner !== role) throw fail("failed-precondition", "이동할 말이 없습니다.");
    if (target && target.owner === role) throw fail("invalid-argument", "내 말이 있는 칸으로는 이동할 수 없습니다.");
    r.lastMove = { by: role, from: { r: from.r, c: from.c }, to: { r: to.r, c: to.c } };

    if (!target) { // 빈 칸으로 이동
      delete r.board[fromKey];
      r.board[toKey] = mover;
      markArrival(r, role, to.r, to.c, mover.id);
      endTurn(r);
      return { result: "moved" };
    }

    if (mover.color === "star" || target.color === "star") { // ★ 자폭: 배팅 없이 둘 다 제거
      delete r.board[fromKey];
      delete r.board[toKey];
      r.lastEvent = { n: (r.seq || 0) + 1, type: "star", by: role };
      addLog(r, "★ 자폭! 두 말이 함께 제거되었습니다.");
      endTurn(r);
      return { result: "star" };
    }

    // 결투 시작: 양쪽이 기본 1칩씩 겁니다
    const defender = other(role);
    r.chips[role] -= 1;
    r.chips[defender] -= 1;
    r.duel = {
      pos: { r: to.r, c: to.c },
      from: { r: from.r, c: from.c },
      attacker: role,
      defender,
      contrib: { [role]: 1, [defender]: 1 },
      turnToAct: role,
      stage: "opening", // opening(공격자 첫 배팅) -> responding(콜/레이즈/폴드)
      actStartedAt: Date.now()
    };
    addLog(r, `결투 시작! (${sideName(role)}이 공격)`);
    return { result: "duel" };
  });
});

// ===================== 결투 배팅 =====================

function requireDuelTurn(r, uid, stage, seq) {
  const role = roleOf(r, uid);
  if (r.status !== "battle" || !r.duel) throw fail("failed-precondition", "진행 중인 결투가 없습니다.");
  if (r.duel.turnToAct !== role) throw fail("failed-precondition", "상대가 결정할 차례입니다.");
  if (r.duel.stage !== stage) throw fail("failed-precondition", stage === "opening" ? "이미 첫 배팅을 했습니다." : "먼저 첫 배팅을 해야 합니다.");
  requireFresh(r, seq);
  return role;
}

function passAction(r, side) {
  r.duel.stage = "responding";
  r.duel.turnToAct = side;
  r.duel.actStartedAt = Date.now();
}

// 공격자의 첫 배팅: 1 ~ (내 칩과 상대 칩 중 적은 쪽).
// 어느 한쪽의 남은 칩이 0개면 더 걸 수 없으므로 0칩으로 진행합니다.
exports.duelBet = callable(async (uid, data) => {
  const roomId = parseRoomId(data.roomId);
  const amount = Number(data.amount);
  return mutate(roomId, (r) => {
    if (expire(r)) return { result: "timeout" };
    const role = requireDuelTurn(r, uid, "opening", data.seq);
    const rival = other(role);
    const max = Math.min(r.chips[role], r.chips[rival]);
    const min = Math.min(1, max);
    if (!Number.isInteger(amount) || amount < min || amount > max) {
      throw fail("invalid-argument", max === 0 ? "더 걸 수 있는 칩이 없습니다." : `배팅은 ${min}~${max}칩까지 할 수 있습니다.`);
    }
    r.chips[role] -= amount;
    r.duel.contrib[role] += amount;
    passAction(r, rival);
  });
});

// 레이즈: 상대 배팅을 맞춘 뒤 1 ~ (내 남은 칩과 상대 남은 칩 중 적은 쪽)을 더 겁니다.
exports.duelRaise = callable(async (uid, data) => {
  const roomId = parseRoomId(data.roomId);
  const amount = Number(data.amount);
  return mutate(roomId, (r) => {
    if (expire(r)) return { result: "timeout" };
    const role = requireDuelTurn(r, uid, "responding", data.seq);
    const rival = other(role);
    const gap = r.duel.contrib[rival] - r.duel.contrib[role];
    const max = Math.min(r.chips[role] - gap, r.chips[rival]);
    if (max < 1) throw fail("failed-precondition", "더 레이즈할 수 있는 칩이 없습니다. 콜 또는 폴드를 선택해주세요.");
    if (!Number.isInteger(amount) || amount < 1 || amount > max) {
      throw fail("invalid-argument", `레이즈는 1~${max}칩까지 할 수 있습니다.`);
    }
    r.chips[role] -= gap + amount;
    r.duel.contrib[role] += gap + amount;
    passAction(r, rival);
  });
});

// 이긴 쪽 말만 결투 칸에 남깁니다.
function settle(r, winner, reveal) {
  const d = r.duel;
  const fromKey = boardKey(d.from.r, d.from.c);
  const posKey = boardKey(d.pos.r, d.pos.c);
  const survivor = r.board[winner === d.attacker ? fromKey : posKey];
  delete r.board[fromKey];
  r.board[posKey] = Object.assign({}, survivor, reveal ? { revealed: true, piece: reveal } : {});
  r.chips[winner] += d.contrib.first + d.contrib.second;
  if (winner === d.attacker) markArrival(r, winner, d.pos.r, d.pos.c, survivor.id);
}

// 폴드: 폴드한 쪽 말만 제거됩니다. 이긴 말의 숫자는 공개하지 않습니다.
exports.duelFold = callable(async (uid, data) => {
  const roomId = parseRoomId(data.roomId);
  const room = await readRoom(roomId);
  roleOf(room, uid);
  const secrets = await readSecrets(roomId, room);

  return mutate(roomId, (r) => {
    if (expire(r)) return { result: "timeout" };
    const loser = requireDuelTurn(r, uid, "responding", data.seq);
    const winner = other(loser);
    const d = r.duel;
    const cell = winner === d.attacker ? d.from : d.pos;
    const piece = secretPiece(secrets, r, cell);
    const amount = d.contrib[loser];
    settle(r, winner, null);

    let bonus = 0;
    if (piece === FOLD_BONUS_RANK) {
      bonus = Math.min(FOLD_BONUS_AMOUNT, r.chips[loser]);
      r.chips[loser] -= bonus;
      r.chips[winner] += bonus;
    }
    r.lastEvent = { n: (r.seq || 0) + 1, type: "fold", winner, amount, bonus };
    addLog(r, `${sideName(loser)} 폴드. ${sideName(winner)}이 칩 ${amount}개 획득${bonus ? ` + 2의 보너스 ${bonus}개` : ""}`);
    endTurn(r);
  });
});

// 콜: 배팅을 맞추고 서버가 두 말을 비교합니다. 이긴 말만 공개되고, 진 말의 숫자는 비공개입니다.
exports.duelCall = callable(async (uid, data) => {
  const roomId = parseRoomId(data.roomId);
  const room = await readRoom(roomId);
  roleOf(room, uid);
  const secrets = await readSecrets(roomId, room);

  return mutate(roomId, (r) => {
    if (expire(r)) return { result: "timeout" };
    const role = requireDuelTurn(r, uid, "responding", data.seq);
    const rival = other(role);
    const d = r.duel;
    const n = (r.seq || 0) + 1;
    const pay = Math.min(d.contrib[rival] - d.contrib[role], r.chips[role]);
    r.chips[role] -= pay;
    d.contrib[role] += pay;

    const attackerPiece = secretPiece(secrets, r, d.from);
    const defenderPiece = secretPiece(secrets, r, d.pos);
    const outcome = resolveDuel(attackerPiece, defenderPiece); // 'a' | 'b' | 'draw'

    if (outcome === "draw") { // 같은 숫자: 둘 다 제거, 칩 반환
      delete r.board[boardKey(d.from.r, d.from.c)];
      delete r.board[boardKey(d.pos.r, d.pos.c)];
      r.chips.first += d.contrib.first;
      r.chips.second += d.contrib.second;
      r.lastEvent = { n, type: "draw" };
      addLog(r, "결투 무승부! 두 말 모두 제거되고 칩은 돌려받습니다.");
    } else {
      const winner = outcome === "a" ? d.attacker : d.defender;
      const piece = outcome === "a" ? attackerPiece : defenderPiece;
      const amount = d.contrib[other(winner)];
      settle(r, winner, piece);
      r.lastEvent = { n, type: "call", winner, piece, amount };
      addLog(r, `${sideName(winner)}의 ${piece} 승리! 칩 ${amount}개 획득`);
    }
    endTurn(r);
  });
});

function secretPiece(secrets, r, cell) {
  const occ = r.board[boardKey(cell.r, cell.c)];
  const secret = occ && secrets[occ.owner];
  const piece = secret && secret.match === r.matchNumber ? secret.pieces[occ.id] : null;
  if (!piece) throw fail("internal", "말 정보를 확인하지 못했습니다. 다시 시도해주세요.");
  return piece;
}

// ===================== 제한시간 초과 =====================

exports.claimForfeit = callable(async (uid, data) => {
  const roomId = parseRoomId(data.roomId);
  const room = await readRoom(roomId);
  roleOf(room, uid);

  if (room.status === "placement") { // 배치 시간 초과: 아직 확정 안 한 쪽을 무작위로 배치
    if (Date.now() - room.placementStartedAt <= PLACEMENT_LIMIT_MS + PLACEMENT_GRACE_MS) return { ok: true };
    let res = { ok: true };
    for (const side of ["first", "second"]) {
      await savePlacement(roomId, uidOfRole(room, side), side, room.matchNumber, randomPlacement(side));
      res = await completePlacement(roomId, room, side);
    }
    return res;
  }
  if (room.status !== "battle") return { ok: true };
  const startedAt = room.duel ? room.duel.actStartedAt : room.turnStartedAt;
  if (Date.now() - startedAt <= TURN_LIMIT_MS + GRACE_MS) return { ok: true };
  return mutate(roomId, (r) => { expire(r); });
});

// ===================== 재대결 (두 명 모두 동의해야 시작) =====================

exports.rematch = callable(async (uid, data) => {
  const roomId = parseRoomId(data.roomId);
  return mutate(roomId, (r) => {
    const identity = identityOf(r, uid);
    if (!identity) throw fail("permission-denied", "이 방의 참가자가 아닙니다.");
    if (r.status !== "finished") throw fail("failed-precondition", "아직 게임이 끝나지 않았습니다.");
    const rival = identity === "host" ? "guest" : "host";
    if (r.left && r.left[rival]) throw fail("failed-precondition", "상대가 방을 나갔습니다.");
    r.rematch = r.rematch || {};
    r.rematch[identity] = true;
    if (!r.rematch[rival]) return { result: "waiting" };

    // 이긴 사람이 다음 판 후공, 진 사람이 선공. 무승부였다면 선공/후공을 서로 바꿉니다.
    const nextSecond = r.winner === "draw" ? r.roles.first : r.roles[r.winner];
    r.roles = { first: nextSecond === "host" ? "guest" : "host", second: nextSecond };
    r.matchNumber = (r.matchNumber || 1) + 1;
    startPlacement(r);
    addLog(r, `${r.matchNumber}판 시작! 선공: ${r.players[r.roles.first].name} / 후공: ${r.players[r.roles.second].name}`);
    return { result: "started" };
  });
});
