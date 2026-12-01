// All In — poker night lobby + table tracker.
// The host's browser acts as the room server (peer-to-peer via PeerJS),
// so no backend is needed and the site can live on GitHub Pages.
// The host is the single source of truth: every change happens on the host
// and the full state is broadcast to players.

const PEER_PREFIX = "allin-poker-";
const HOST_ID = "host";
const $ = (id) => document.getElementById(id);

const state = {
  role: null,        // "host" | "player"
  code: null,
  myId: null,
  hostName: "",
  phase: "lobby",    // "lobby" | "table"
  // Seating order. The host is in here too (id "host") and only sits at the
  // table when their buy-in is above 0.
  players: [],       // [{ id, name, buyIn, stack, online }]
  blinds: { sb: "", bb: "" },
  game: null,        // see newGame()
  peer: null,
  conns: new Map(),  // host only: peerConnId -> { conn, playerId }
};

// Host-only, not broadcast
const local = {
  history: [],       // snapshots for Undo
  winners: new Set(),
};

// ---------- helpers ----------

const r2 = (x) => Math.round((Number(x) || 0) * 100) / 100;
const num = (v) => (v === "" || v == null || isNaN(v) ? 0 : Number(v));

function show(viewId) {
  for (const v of ["view-host", "view-join", "view-lobby", "view-game", "view-error"]) {
    $(v).classList.toggle("hidden", v !== viewId);
  }
  $("main").classList.toggle("wide", viewId === "view-game");
}

function fail(msg) {
  $("error-msg").textContent = msg;
  show("view-error");
}

function setStatus(text, kind = "") {
  const el = $("status");
  el.textContent = text;
  el.className = "status" + (kind ? " " + kind : "");
}

function randomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
  let s = "";
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

function randomId() {
  return Math.random().toString(36).slice(2, 10);
}

function cleanName(raw) {
  return raw.trim().replace(/\s+/g, " ").slice(0, 24);
}

function money(n) {
  if (n === "" || n == null || isNaN(n)) return "—";
  const v = r2(n);
  return "$" + v.toLocaleString(undefined, {
    minimumFractionDigits: Number.isInteger(v) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function inviteUrl(code) {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("room", code);
  return url.toString();
}

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

function button(text, onClick, className = "btn") {
  const b = el("button", className, text);
  b.type = "button";
  b.onclick = onClick;
  return b;
}

// ---------- game model ----------

function byId(id) { return state.players.find((p) => p.id === id); }
function seated() { return state.players.filter((p) => num(p.buyIn) > 0); }
function stackOf(p) { return p.stack == null ? num(p.buyIn) : p.stack; }
function potTotal() { return r2(state.players.reduce((s, p) => s + num(p.buyIn), 0)); }
function hand() { return state.game && state.game.hand; }
function contribOf(id) { const h = hand(); return h ? h.contrib[id] || 0 : 0; }
function inPlay() { const h = hand(); return h ? r2(Object.values(h.contrib).reduce((a, b) => a + b, 0)) : 0; }
function maxContrib() { const h = hand(); return h ? Math.max(0, ...Object.values(h.contrib)) : 0; }
function isFolded(id) { const h = hand(); return !!h && h.folded.includes(id); }
function inHand(p) { const h = hand(); return !!h && p.id in h.contrib && !isFolded(p.id); }
function canAct(p) { return inHand(p) && stackOf(p) > 0; }
function hasChips(p) { return stackOf(p) > 0; }
function toCall(p) { return r2(Math.min(stackOf(p), maxContrib() - contribOf(p.id))); }

// Next seated player clockwise (seat order) after `id` that matches `pred`.
function nextAfter(id, pred) {
  const order = seated();
  if (!order.length) return null;
  const start = order.findIndex((p) => p.id === id);
  for (let k = 1; k <= order.length; k++) {
    const p = order[(Math.max(start, 0) + k - (start < 0 ? 1 : 0)) % order.length];
    if (pred(p)) return p;
  }
  return null;
}

// Dealer / small blind / big blind for a dealer seat.
function rolesFor(dealerId) {
  const live = seated().filter(hasChips);
  if (live.length < 2 || !dealerId) return null;
  const d = live.some((p) => p.id === dealerId) ? byId(dealerId) : nextAfter(dealerId, hasChips);
  if (live.length === 2) {
    // Heads-up: the dealer posts the small blind.
    return { d: d.id, sb: d.id, bb: nextAfter(d.id, hasChips).id };
  }
  const sb = nextAfter(d.id, hasChips);
  const bb = nextAfter(sb.id, hasChips);
  return { d: d.id, sb: sb.id, bb: bb.id };
}

function currentRoles() {
  const g = state.game;
  if (!g || !g.dealerId) return null;
  const h = g.hand;
  if (h) return { d: g.dealerId, sb: h.sbId, bb: h.bbId };
  return rolesFor(g.dealerId);
}

function ensureStacks() {
  for (const p of seated()) if (p.stack == null) p.stack = num(p.buyIn);
}

// ---------- host: game actions ----------

function snapshot() {
  local.history.push(JSON.stringify({ players: state.players, game: state.game }));
  if (local.history.length > 40) local.history.shift();
}

function undo() {
  const last = local.history.pop();
  if (!last) return;
  const s = JSON.parse(last);
  // Keep current online flags/names; restore chips + game.
  const online = new Map(state.players.map((p) => [p.id, p.online]));
  state.players = s.players.map((p) => ({ ...p, online: online.get(p.id) ?? p.online }));
  state.game = s.game;
  local.winners.clear();
  broadcast();
}

function logLine(text) {
  const h = hand();
  if (h) h.log = [text, ...h.log].slice(0, 4);
  state.game.lastMsg = text;
}

function put(p, amount) {
  const a = r2(Math.min(stackOf(p), Math.max(0, amount)));
  p.stack = r2(stackOf(p) - a);
  hand().contrib[p.id] = r2(contribOf(p.id) + a);
  return a;
}

function pickDealer(id) {
  snapshot();
  state.game.dealerId = id;
  state.game.stage = "ready";
  state.game.lastMsg = `${byId(id).name} is the dealer.`;
  broadcast();
}

function dealHand() {
  ensureStacks();
  const roles = rolesFor(state.game.dealerId);
  if (!roles) {
    state.game.lastMsg = "Need at least 2 players with chips to deal.";
    broadcast();
    return;
  }
  snapshot();
  const g = state.game;
  g.dealerId = roles.d;
  g.handNo = (g.handNo || 0) + 1;
  g.hand = { contrib: {}, folded: [], sbId: roles.sb, bbId: roles.bb, log: [] };
  for (const p of seated().filter(hasChips)) g.hand.contrib[p.id] = 0;
  const sb = byId(roles.sb), bb = byId(roles.bb);
  const a = put(sb, num(state.blinds.sb));
  const b = put(bb, num(state.blinds.bb));
  logLine(`${sb.name} posts SB ${money(a)}, ${bb.name} posts BB ${money(b)}`);
  g.stage = "betting";
  // First to act pre-flop: the player after the big blind.
  const first = nextAfter(bb.id, canAct);
  g.actionId = first ? first.id : null;
  broadcast();
}

function afterAction(p) {
  const g = state.game;
  const live = seated().filter((x) => inHand(x));
  if (live.length === 1) {
    award([live[0].id], true);
    return;
  }
  const next = nextAfter(p.id, canAct);
  g.actionId = next ? next.id : null;
  broadcast();
}

function actCall(p) {
  snapshot();
  const need = toCall(p);
  if (need <= 0) logLine(`${p.name} checks`);
  else {
    const a = put(p, need);
    logLine(stackOf(p) === 0 ? `${p.name} calls ${money(a)} — all in` : `${p.name} calls ${money(a)}`);
  }
  afterAction(p);
}

function actRaise(p, by) {
  by = r2(by);
  if (!(by > 0)) return;
  snapshot();
  const a = put(p, toCall(p) + by);
  logLine(stackOf(p) === 0
    ? `${p.name} raises to ${money(contribOf(p.id))} — all in`
    : `${p.name} raises ${money(by)} (to ${money(contribOf(p.id))})`);
  afterAction(p);
  return a;
}

function actAllIn(p) {
  snapshot();
  const a = put(p, stackOf(p));
  logLine(`${p.name} goes all in for ${money(a)}`);
  afterAction(p);
}

function actFold(p) {
  snapshot();
  hand().folded.push(p.id);
  logLine(`${p.name} folds`);
  afterAction(p);
}

function award(ids, auto = false) {
  if (!ids.length) return;
  if (!auto) snapshot();
  const g = state.game;
  const total = inPlay();
  const share = Math.floor((total * 100) / ids.length) / 100;
  let remainder = r2(total - share * ids.length);
  for (const id of ids) {
    const p = byId(id);
    if (!p) continue;
    p.stack = r2(stackOf(p) + share + remainder);
    remainder = 0;
  }
  const names = ids.map((id) => byId(id)?.name).filter(Boolean);
  const msg = names.length === 1
    ? `${names[0]} wins ${money(total)}${auto ? " — everyone else folded" : ""}`
    : `${names.join(" & ")} split ${money(total)}`;
  g.hand = null;
  g.actionId = null;
  g.stage = "ready";
  // Rotate the button clockwise to the next player who still has chips.
  const next = nextAfter(g.dealerId, hasChips);
  if (next) g.dealerId = next.id;
  g.lastMsg = msg;
  local.winners.clear();
  broadcast();
}

// ---------- rendering ----------

let lastView = null;

function render() {
  const view = state.phase === "table" ? "view-game" : "view-lobby";
  if (view !== lastView) {
    lastView = view;
    window.scrollTo(0, 0);
  }
  if (view === "view-game") {
    show("view-game");
    renderTable();
  } else {
    show("view-lobby");
    renderLobby();
  }
}

function renderLobby() {
  const isHost = state.role === "host";
  $("lobby-code").textContent = state.code;
  $("bank-name").textContent = state.hostName || "—";

  // Keep focus on a buy-in box if the list re-renders while the host is typing.
  const focused = document.activeElement;
  const focusId = focused && focused.dataset ? focused.dataset.buyinFor : null;

  const list = $("player-list");
  list.innerHTML = "";
  state.players.forEach((p, i) => {
    const isBank = p.id === HOST_ID;
    const sittingOut = isBank && num(p.buyIn) <= 0;
    const li = el("li", [p.online === false ? "offline" : "", isBank ? "bank-row" : ""].join(" "));

    if (isHost) {
      const order = el("div", "order");
      const up = button("▲", () => movePlayer(i, -1), "icon-btn");
      up.title = "Move up";
      up.disabled = i === 0;
      const down = button("▼", () => movePlayer(i, 1), "icon-btn");
      down.title = "Move down";
      down.disabled = i === state.players.length - 1;
      order.append(up, down);
      li.append(order);
    }

    li.append(el("span", "avatar", p.name.charAt(0).toUpperCase()));
    const nameWrap = el("span", "pname", p.name);
    if (isBank) nameWrap.append(el("span", "tag tag-bank", sittingOut ? "bank · not playing" : "bank"));
    if (p.online === false) nameWrap.append(el("span", "tag", "offline"));
    if (p.id === state.myId) nameWrap.append(el("span", "tag you", "you"));
    li.append(nameWrap);

    if (isHost) {
      const box = el("label", "buyin");
      box.append(el("span", "", "$"));
      const input = el("input");
      input.type = "number";
      input.min = "0";
      input.step = "any";
      input.inputMode = "decimal";
      input.placeholder = isBank ? "0" : "Buy-in";
      input.value = p.buyIn ?? "";
      input.dataset.buyinFor = p.id;
      input.setAttribute("aria-label", `Buy-in for ${p.name}`);
      input.addEventListener("input", () => setBuyIn(p.id, input.value));
      box.append(input);
      li.append(box);

      if (isBank) li.append(el("span", "remove-spacer"));
      else {
        const remove = button("✕", () => removePlayer(p.id), "icon-btn remove");
        remove.title = `Remove ${p.name}`;
        li.append(remove);
      }
    } else {
      li.append(el("span", "buyin-text", sittingOut ? "—" : money(p.buyIn)));
    }

    list.append(li);
  });

  if (focusId) {
    const again = list.querySelector(`[data-buyin-for="${focusId}"]`);
    if (again) again.focus();
  }

  const guests = state.players.filter((p) => p.id !== HOST_ID).length;
  $("player-count").textContent = guests;
  $("empty").classList.toggle("hidden", guests > 0);
  $("total-row").classList.toggle("hidden", state.players.length === 0);
  $("lobby-total").textContent = money(potTotal());

  // Blinds
  $("blinds-host").classList.toggle("hidden", !isHost);
  $("blinds-view").classList.toggle("hidden", isHost);
  $("blinds-text").textContent = state.blinds.sb !== "" && state.blinds.bb !== ""
    ? `${money(state.blinds.sb)} / ${money(state.blinds.bb)}` : "not set yet";
  if (isHost) {
    if (document.activeElement !== $("sb-input")) $("sb-input").value = state.blinds.sb;
    if (document.activeElement !== $("bb-input")) $("bb-input").value = state.blinds.bb;
  }

  // Start / resume
  const problem = startProblem();
  $("start-btn").classList.toggle("hidden", !isHost);
  $("start-btn").disabled = !!problem;
  $("start-btn").textContent = state.game ? "Back to the table" : "Start game";
  $("start-hint").textContent = problem || "";
  $("start-hint").classList.toggle("hidden", !isHost || !problem);
  $("reset-btn").classList.toggle("hidden", !isHost || !state.game);
  $("waiting-start").classList.toggle("hidden", isHost);
}

function startProblem() {
  if (seated().length < 2) return "Enter buy-ins for at least 2 players to start.";
  const sb = num(state.blinds.sb), bb = num(state.blinds.bb);
  if (!(sb > 0) || !(bb > 0)) return "Set the small and big blinds to start.";
  if (bb < sb) return "The big blind should be at least the small blind.";
  return "";
}

function renderTable() {
  const isHost = state.role === "host";
  const g = state.game || { stage: "pickDealer" };
  const h = g.hand;
  const roles = currentRoles();

  $("game-bank").textContent = state.hostName || "—";
  $("game-blinds").textContent = `${money(state.blinds.sb)}/${money(state.blinds.bb)}`;
  $("game-pot").textContent = money(potTotal());
  $("game-inplay").textContent = money(inPlay());
  $("game-log").textContent = g.lastMsg || "";

  const seats = $("seats");
  const bets = $("bets");
  seats.innerHTML = "";
  bets.innerHTML = "";
  const order = seated();
  const n = order.length;

  order.forEach((p, i) => {
    // Seat 1 at the top, then clockwise around the oval.
    const angle = -Math.PI / 2 + (i / n) * Math.PI * 2;
    const pos = (r) => ({ x: 50 + r * Math.cos(angle), y: 50 + r * Math.sin(angle) });
    const at = pos(50);

    const classes = ["seat"];
    if (p.id === state.myId) classes.push("me");
    if (p.online === false && p.id !== HOST_ID) classes.push("offline");
    if (h && isFolded(p.id)) classes.push("folded");
    if (h && !(p.id in h.contrib)) classes.push("folded"); // sat out this hand
    if (!h && !hasChips(p)) classes.push("busted");
    if (g.actionId === p.id && g.stage === "betting") classes.push("acting");
    if (g.stage === "awarding" && local.winners.has(p.id)) classes.push("winner");
    if (isHost) classes.push("clickable");

    const seat = el("div", classes.join(" "));
    seat.style.left = at.x + "%";
    seat.style.top = at.y + "%";
    seat.append(el("div", "seat-num", String(i + 1)));

    const badges = el("div", "badges");
    if (roles && roles.d === p.id) badges.append(el("span", "badge dealer", "D"));
    if (roles && roles.sb === p.id) badges.append(el("span", "badge sb", "SB"));
    if (roles && roles.bb === p.id) badges.append(el("span", "badge bb", "BB"));
    if (badges.childElementCount) seat.append(badges);

    seat.append(el("div", "seat-name", p.name));
    const stack = el("div", "seat-stack");
    stack.append(el("span", "mini-chip"), document.createTextNode(money(stackOf(p))));
    seat.append(stack);
    if (h && isFolded(p.id)) seat.append(el("div", "seat-note", "folded"));
    else if (h && p.id in h.contrib && stackOf(p) === 0) seat.append(el("div", "seat-note allin", "all in"));
    else if (!h && !hasChips(p)) seat.append(el("div", "seat-note", "out"));

    if (isHost) seat.onclick = () => onSeatClick(p);
    seats.append(seat);

    // Chips bet this hand, pushed toward the middle of the felt.
    const c = contribOf(p.id);
    if (h && c > 0) {
      const bp = pos(31);
      const bet = el("div", "bet");
      bet.style.left = bp.x + "%";
      bet.style.top = bp.y + "%";
      bet.append(el("span", "mini-chip"), document.createTextNode(money(c)));
      bets.append(bet);
    }
  });

  renderControls(g);
  renderActionPanel(g);
}

function onSeatClick(p) {
  const g = state.game;
  if (!g) return;
  if (g.stage === "pickDealer") {
    if (hasChips(p)) pickDealer(p.id);
  } else if (g.stage === "betting") {
    if (inHand(p)) {
      g.actionId = p.id;
      broadcast();
    }
  } else if (g.stage === "awarding") {
    if (!inHand(p)) return;
    if (local.winners.has(p.id)) local.winners.delete(p.id);
    else local.winners.add(p.id);
    renderTable();
  }
}

function renderControls(g) {
  const isHost = state.role === "host";
  const row = $("controls-row");
  row.innerHTML = "";
  const msg = $("game-msg");
  const actor = g.actionId ? byId(g.actionId) : null;

  if (!isHost) {
    msg.textContent = {
      pickDealer: "The host is choosing the dealer…",
      ready: "Waiting for the next hand to be dealt…",
      betting: actor ? `Action on ${actor.name}` : "Hand in progress",
      awarding: "The host is settling the hand…",
    }[g.stage] || "";
    return;
  }

  const undoBtn = button("Undo", undo, "btn btn-ghost");
  undoBtn.disabled = local.history.length === 0;
  const lobbyBtn = button("Back to lobby", () => setPhase("lobby"), "btn btn-ghost");

  if (g.stage === "pickDealer") {
    msg.textContent = "Tap a seat to choose the dealer.";
    row.append(lobbyBtn);
  } else if (g.stage === "ready") {
    const roles = rolesFor(g.dealerId);
    msg.textContent = roles
      ? `Next hand: ${byId(roles.d).name} deals, ${byId(roles.sb).name} SB, ${byId(roles.bb).name} BB.`
      : "Need at least 2 players with chips. Add buy-ins in the lobby.";
    const deal = button("Deal hand", dealHand);
    deal.disabled = !roles;
    row.append(deal,
      button("Change dealer", () => { state.game.stage = "pickDealer"; broadcast(); }, "btn btn-ghost"),
      undoBtn, lobbyBtn);
  } else if (g.stage === "betting") {
    msg.textContent = actor
      ? `Action on ${actor.name}. Tap any seat to act for someone else.`
      : "Betting done — end the hand to pick the winner.";
    row.append(
      button("End hand", () => { state.game.stage = "awarding"; state.game.actionId = null; local.winners.clear(); broadcast(); }),
      undoBtn, lobbyBtn);
  } else if (g.stage === "awarding") {
    const n = local.winners.size;
    msg.textContent = "Tap the winner. Tap more than one to split it evenly.";
    const ok = button(n > 1 ? `Split ${money(inPlay())} ${n} ways` : `Award ${money(inPlay())}`,
      () => award([...local.winners]));
    ok.disabled = n === 0;
    row.append(ok,
      button("Back to betting", () => { state.game.stage = "betting"; local.winners.clear(); broadcast(); }, "btn btn-ghost"));
  }
}

function renderActionPanel(g) {
  const panel = $("action-panel");
  const p = g.actionId ? byId(g.actionId) : null;
  const show = state.role === "host" && g.stage === "betting" && p && canAct(p);
  panel.classList.toggle("hidden", !show);
  if (!show) return;
  const need = toCall(p);
  $("ap-name").textContent = p.name;
  $("ap-sub").textContent = `Stack ${money(stackOf(p))} · in this hand ${money(contribOf(p.id))}`;
  $("ap-call").textContent = need > 0 ? `Call ${money(need)}` : "Check";
  $("ap-raise-btn").textContent = maxContrib() - contribOf(p.id) > 0 || maxContrib() > 0 ? "Raise" : "Bet";
  $("ap-raise").placeholder = maxContrib() > 0 ? "Raise by" : "Bet";
  $("ap-allin").textContent = `All in (${money(stackOf(p))})`;
  panel.dataset.for = p.id;
}

// ---------- host: lobby + room ----------

function saveHost() {
  sessionStorage.setItem("allin-host", JSON.stringify({
    name: state.hostName,
    code: state.code,
    phase: state.phase,
    players: state.players,
    blinds: state.blinds,
    game: state.game,
  }));
}

function startHost(saved) {
  state.role = "host";
  state.hostName = saved.name;
  state.code = saved.code;
  state.phase = saved.phase || "lobby";
  state.blinds = saved.blinds || { sb: "", bb: "" };
  state.game = saved.game || null;
  // After a host refresh, everyone shows as offline until they reconnect.
  state.players = (saved.players || []).map((p) => ({ ...p, online: p.id === HOST_ID }));
  let me = byId(HOST_ID);
  if (!me) {
    me = { id: HOST_ID, buyIn: "", online: true };
    state.players.unshift(me);
  }
  me.name = saved.name;
  state.myId = HOST_ID;
  saveHost();

  $("invite").classList.remove("hidden");
  $("host-note").classList.remove("hidden");
  $("invite-link").value = inviteUrl(state.code);
  if (navigator.share) $("share-btn").classList.remove("hidden");
  history.replaceState(null, "", window.location.pathname);
  render();
  openHostPeer(0);
}

function openHostPeer(attempt) {
  setStatus("Opening room…");
  const peer = new Peer(PEER_PREFIX + state.code);
  state.peer = peer;

  peer.on("open", () => setStatus("Room open", "ok"));

  peer.on("connection", (conn) => {
    conn.on("data", (msg) => handleHostMessage(conn, msg));
    conn.on("close", () => dropConnection(conn));
    conn.on("error", () => dropConnection(conn));
  });

  peer.on("disconnected", () => {
    setStatus("Reconnecting…", "bad");
    peer.reconnect();
  });

  peer.on("error", (err) => {
    if (err.type === "unavailable-id") {
      // After a refresh the old room id can linger for a few seconds.
      peer.destroy();
      if (attempt < 6) setTimeout(() => openHostPeer(attempt + 1), 2500);
      else fail("That room code is already in use. Go back and create a new room.");
    } else if (err.type === "network" || err.type === "server-error") {
      setStatus("Connection problem", "bad");
    } else {
      console.warn("peer error", err);
    }
  });
}

function handleHostMessage(conn, msg) {
  if (!msg || msg.type !== "join") return;
  const name = cleanName(String(msg.name || ""));
  const playerId = String(msg.playerId || "").slice(0, 16);
  if (!name || !playerId || playerId === HOST_ID) return;

  state.conns.set(conn.connectionId, { conn, playerId });
  const existing = byId(playerId);
  if (existing) {
    existing.name = name;
    existing.online = true;
  } else {
    state.players.push({ id: playerId, name, buyIn: "", online: true });
  }
  broadcast();
}

function dropConnection(conn) {
  const entry = state.conns.get(conn.connectionId);
  if (!entry) return;
  state.conns.delete(conn.connectionId);
  // Keep their seat and chips (phones sleep, pages refresh) — just mark offline.
  const stillHere = [...state.conns.values()].some((c) => c.playerId === entry.playerId);
  const p = byId(entry.playerId);
  if (p && !stillHere) p.online = false;
  broadcast();
}

function setBuyIn(playerId, value) {
  const p = byId(playerId);
  if (!p) return;
  const before = num(p.buyIn);
  p.buyIn = value === "" ? "" : Math.max(0, r2(value));
  // Mid-game, a changed buy-in (e.g. a rebuy) adjusts their chips by the difference.
  if (p.stack != null) p.stack = r2(Math.max(0, p.stack + num(p.buyIn) - before));
  $("lobby-total").textContent = money(potTotal());
  // Update the bank tag / start button without rebuilding the input being typed in.
  broadcast({ render: false });
  const problem = startProblem();
  $("start-btn").disabled = !!problem;
  $("start-hint").textContent = problem;
  $("start-hint").classList.toggle("hidden", !problem);
  if (playerId === HOST_ID) {
    const tag = document.querySelector(".bank-row .tag-bank");
    if (tag) tag.textContent = num(p.buyIn) > 0 ? "bank" : "bank · not playing";
  }
}

function setBlind(which, value) {
  state.blinds[which] = value === "" ? "" : Math.max(0, r2(value));
  broadcast({ render: false });
  const problem = startProblem();
  $("start-btn").disabled = !!problem;
  $("start-hint").textContent = problem;
  $("start-hint").classList.toggle("hidden", !problem);
}

function movePlayer(index, dir) {
  const to = index + dir;
  if (to < 0 || to >= state.players.length) return;
  const [p] = state.players.splice(index, 1);
  state.players.splice(to, 0, p);
  broadcast();
}

function removePlayer(playerId) {
  const p = byId(playerId);
  if (!p || playerId === HOST_ID || !confirm(`Remove ${p.name} from the room?`)) return;
  state.players = state.players.filter((x) => x.id !== playerId);
  if (state.game && state.game.actionId === playerId) state.game.actionId = null;
  for (const [cid, entry] of state.conns) {
    if (entry.playerId === playerId) {
      if (entry.conn.open) entry.conn.send({ type: "removed" });
      state.conns.delete(cid);
    }
  }
  broadcast();
}

function setPhase(phase) {
  if (phase === "table") {
    if (startProblem()) return;
    ensureStacks();
    if (!state.game) state.game = { stage: "pickDealer", dealerId: null, hand: null, actionId: null, lastMsg: "" };
  }
  state.phase = phase;
  broadcast();
}

function resetGame() {
  if (!confirm("Reset the game? Everyone's chips go back to their buy-in and the dealer is cleared.")) return;
  for (const p of state.players) delete p.stack;
  state.game = null;
  local.history = [];
  broadcast();
}

function broadcast({ render: doRender = true } = {}) {
  saveHost();
  if (doRender) render();
  const payload = {
    type: "state",
    hostName: state.hostName,
    phase: state.phase,
    players: state.players,
    blinds: state.blinds,
    game: state.game,
  };
  for (const { conn } of state.conns.values()) {
    if (conn.open) conn.send(payload);
  }
}

// ---------- player ----------

function startPlayer(name) {
  state.role = "player";
  state.myId = sessionStorage.getItem("allin-pid") || randomId();
  sessionStorage.setItem("allin-pid", state.myId);
  sessionStorage.setItem("allin-name-" + state.code, name);

  render();
  connectToHost(name, 0);
}

function connectToHost(name, attempt) {
  setStatus("Finding room…");
  if (state.peer) state.peer.destroy();
  const peer = new Peer();
  state.peer = peer;
  let joined = false;
  let removed = false;

  const retry = () => {
    if (attempt < 5) setTimeout(() => connectToHost(name, attempt + 1), 2000);
    else fail("Couldn't reach this room. Make sure the host still has the page open, then try the link again.");
  };

  peer.on("open", () => {
    const conn = peer.connect(PEER_PREFIX + state.code, { reliable: true });

    conn.on("open", () => {
      joined = true;
      setStatus("Connected", "ok");
      conn.send({ type: "join", name, playerId: state.myId });
    });

    conn.on("data", (msg) => {
      if (!msg) return;
      if (msg.type === "state") {
        state.hostName = msg.hostName;
        state.phase = msg.phase || "lobby";
        state.players = msg.players || [];
        state.blinds = msg.blinds || { sb: "", bb: "" };
        state.game = msg.game || null;
        render();
      } else if (msg.type === "removed") {
        removed = true;
        sessionStorage.removeItem("allin-name-" + state.code);
        peer.destroy();
        fail("The host removed you from this room.");
      }
    });

    conn.on("close", () => {
      if (removed) return;
      setStatus("Host disconnected", "bad");
      connectToHost(name, 0);
    });
  });

  peer.on("error", (err) => {
    if (err.type !== "peer-unavailable") {
      console.warn("peer error", err);
      setStatus("Connection problem", "bad");
    }
    if (!joined) retry();
  });
}

// ---------- wiring ----------

$("host-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = cleanName($("host-name").value);
  if (!name) return;
  startHost({ name, code: randomCode() });
});

$("join-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = cleanName($("player-name").value);
  if (!name) return;
  startPlayer(name);
});

$("sb-input").addEventListener("input", (e) => setBlind("sb", e.target.value));
$("bb-input").addEventListener("input", (e) => setBlind("bb", e.target.value));
$("start-btn").addEventListener("click", () => setPhase("table"));
$("reset-btn").addEventListener("click", resetGame);

const actingPlayer = () => byId($("action-panel").dataset.for);
$("ap-close").addEventListener("click", () => { state.game.actionId = null; broadcast(); });
$("ap-fold").addEventListener("click", () => { const p = actingPlayer(); if (p) actFold(p); });
$("ap-call").addEventListener("click", () => { const p = actingPlayer(); if (p) actCall(p); });
$("ap-allin").addEventListener("click", () => { const p = actingPlayer(); if (p) actAllIn(p); });
function doRaise() {
  const p = actingPlayer();
  const by = num($("ap-raise").value);
  if (!p || !(by > 0)) { $("ap-raise").focus(); return; }
  $("ap-raise").value = "";
  actRaise(p, by);
}
$("ap-raise-btn").addEventListener("click", doRaise);
$("ap-raise").addEventListener("keydown", (e) => { if (e.key === "Enter") doRaise(); });

$("copy-btn").addEventListener("click", async () => {
  const input = $("invite-link");
  try {
    await navigator.clipboard.writeText(input.value);
  } catch {
    input.select();
    document.execCommand("copy");
  }
  $("copy-btn").textContent = "Copied!";
  setTimeout(() => ($("copy-btn").textContent = "Copy"), 1500);
});

$("share-btn").addEventListener("click", () => {
  navigator.share({
    title: "All In — Poker Night",
    text: `Join ${state.hostName}'s poker night on All In`,
    url: $("invite-link").value,
  }).catch(() => {});
});

if (typeof Peer === "undefined") {
  fail("Couldn't load the connection library. Check your internet connection and refresh.");
} else {
  const params = new URLSearchParams(window.location.search);
  const room = (params.get("room") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const savedHost = JSON.parse(sessionStorage.getItem("allin-host") || "null");

  if (room) {
    state.code = room;
    const savedName = sessionStorage.getItem("allin-name-" + room);
    if (savedName) {
      startPlayer(savedName); // refresh: rejoin automatically
    } else {
      $("join-code").textContent = room;
      show("view-join");
      $("player-name").focus();
    }
  } else if (savedHost) {
    startHost(savedHost); // host refreshed: reopen the same room with its players
  } else {
    show("view-host");
    $("host-name").focus();
  }
}
