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
function inPlay() {
  const h = hand();
  if (!h) return 0;
  return r2(Object.values(h.contrib).reduce((a, b) => a + b, 0) - (state.game.paid || 0));
}
// Bets on the current street only (these are the chips in front of each player).
function streetBets() { const h = hand(); if (!h) return {}; if (!h.bets) h.bets = {}; return h.bets; }
function streetOf(id) { return streetBets()[id] || 0; }
function maxStreet() { return Math.max(0, ...Object.values(streetBets())); }
// Money already pulled into the middle from earlier streets.
function middleTotal() {
  const bets = r2(Object.values(streetBets()).reduce((a, b) => a + b, 0));
  return r2(inPlay() - (state.game && state.game.stage === "betting" ? bets : 0));
}
function isFolded(id) { const h = hand(); return !!h && h.folded.includes(id); }
function inHand(p) { const h = hand(); return !!h && p.id in h.contrib && !isFolded(p.id); }
function canAct(p) { return inHand(p) && stackOf(p) > 0; }
function hasChips(p) { return stackOf(p) > 0; }
function toCall(p) { return r2(Math.min(stackOf(p), maxStreet() - streetOf(p.id))); }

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
  streetBets()[p.id] = r2(streetOf(p.id) + a);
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
  g.hand = {
    contrib: {}, bets: {}, acted: [], folded: [],
    sbId: roles.sb, bbId: roles.bb, log: [], street: "preflop",
  };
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

// ---------- board: flop / turn / river ----------
const NEXT_STREET = { preflop: "flop", flop: "turn", turn: "river", river: null };
const BOARD_CARDS = { preflop: 0, flop: 3, turn: 4, river: 5 };

// Move to the next street: bets go to the middle, everyone acts again.
function dealStreet(street) {
  const h = hand();
  if (!h || NEXT_STREET[h.street || "preflop"] !== street) return;
  h.street = street;
  h.bets = {};
  h.acted = [];
  logLine(`${street[0].toUpperCase() + street.slice(1)} dealt`);
  // After the flop, action starts with the first player left of the dealer.
  const first = nextAfter(state.game.dealerId, canAct);
  state.game.actionId = first ? first.id : null;
}

// Betting on this street is over when every player who can still bet has
// acted and matched the top bet (all-in players are done already).
function roundComplete() {
  const h = hand();
  const actors = seated().filter(canAct);
  const top = maxStreet();
  if (actors.length === 0) return true;
  if (actors.length === 1) return streetOf(actors[0].id) >= top; // nobody left to bet against
  return actors.every((p) => h.acted.includes(p.id) && streetOf(p.id) >= top);
}

// Deal the next street, or run the board out if nobody can bet any more,
// or go to the showdown after the river.
function advanceStreet() {
  const h = hand();
  let next = NEXT_STREET[h.street || "preflop"];
  if (!next) {
    startAwarding({ auto: true });
    return;
  }
  dealStreet(next);
  // Everyone (or all but one) is all in: deal the rest of the board.
  while (seated().filter(canAct).length < 2 && (next = NEXT_STREET[h.street])) dealStreet(next);
  if (seated().filter(canAct).length < 2) {
    logLine("Board run out — pick the winner");
    startAwarding({ auto: true });
    return;
  }
  broadcast();
}

// Only animate cards the first time they appear, not on every re-render.
let lastHoleHand = null;
let lastBoardKey = "";
let lastStreetKey = "";
let lastBets = [];

// ---------- chips in the middle ----------
const PILE_COLORS = ["#c8323c", "#2457c5", "#1f8a4c", "#c9971f", "#1b1b1b"];

// A pile of chips that grows with the pot (roughly logarithmic so it stays readable).
function renderPile(amount) {
  const pile = $("pile");
  pile.innerHTML = "";
  pile.classList.toggle("hidden", !(amount > 0));
  if (!(amount > 0)) return;
  const unit = num(state.blinds.bb) || 1;
  const count = Math.max(1, Math.min(18, Math.round(Math.log2(amount / unit + 1) * 2.4)));
  const stacks = el("div", "pile-stacks");
  for (let s = 0; s < Math.ceil(count / 6); s++) {
    const col = el("div", "pile-col");
    const inCol = Math.min(6, count - s * 6);
    for (let i = 0; i < inCol; i++) {
      const chip = el("span", "pile-chip");
      chip.style.setProperty("--c", PILE_COLORS[(s * 2 + i) % PILE_COLORS.length]);
      chip.style.bottom = i * 5 + "px";
      col.append(chip);
    }
    stacks.append(col);
  }
  pile.append(stacks, el("span", "pile-amount", money(amount)));
}

// Slide the chips that were in front of players into the pile.
function collectChips(fromBets) {
  const table = document.querySelector(".poker-table");
  const layer = $("flying");
  const tr = table.getBoundingClientRect();
  const target = $("pile").getBoundingClientRect();
  const tx = target.width ? ((target.left + target.width * 0.3 - tr.left) / tr.width) * 100 : 50;
  const ty = target.height ? ((target.top + target.height / 2 - tr.top) / tr.height) * 100 : 50;
  for (const b of fromBets) {
    const chip = el("div", "bet flying-bet");
    chip.append(el("span", "mini-chip"), document.createTextNode(money(b.amount)));
    chip.style.left = b.x + "%";
    chip.style.top = b.y + "%";
    layer.append(chip);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      chip.style.left = tx + "%";
      chip.style.top = ty + "%";
      chip.style.opacity = "0";
    }));
    setTimeout(() => chip.remove(), 700);
  }
  const pile = $("pile");
  pile.classList.remove("bump");
  void pile.offsetWidth;
  pile.classList.add("bump");
}

function renderBoard(g) {
  const h = g.hand;
  const count = h ? BOARD_CARDS[h.street || "preflop"] : 0;
  const board = $("board");
  $("felt-logo").classList.toggle("hidden", count > 0);
  board.classList.toggle("hidden", count === 0);
  board.innerHTML = "";
  if (!count) return;
  const prevCount = lastBoardKey.startsWith(g.handNo + ":") ? Number(lastBoardKey.split(":")[1]) : 0;
  for (let i = 0; i < 5; i++) {
    const slot = el("span", i < count ? "card-back board-card" : "card-slot");
    if (i < count && i >= prevCount) {
      slot.classList.add("dealing");
      slot.style.animationDelay = (i - prevCount) * 0.12 + "s";
    }
    board.append(slot);
  }
  lastBoardKey = `${g.handNo}:${count}`;
}

function afterAction(p, topBefore) {
  const g = state.game;
  const h = hand();
  const live = seated().filter((x) => inHand(x));
  if (live.length === 1) {
    awardAllTo(live[0].id);
    return;
  }
  // A raise reopens the action: everyone else has to respond again.
  if (topBefore != null && streetOf(p.id) > topBefore) h.acted = [p.id];
  else if (!h.acted.includes(p.id)) h.acted.push(p.id);

  if (roundComplete()) {
    advanceStreet();
    return;
  }
  const next = nextAfter(p.id, (x) => canAct(x) && !(h.acted.includes(x.id) && streetOf(x.id) >= maxStreet()));
  g.actionId = next ? next.id : null;
  broadcast();
}

function actCall(p) {
  snapshot();
  const need = toCall(p);
  if (need <= 0) logLine(`${p.name} checks`);
  else {
    put(p, need);
    // Say the matched total ("calls $10"), which is what everyone sees on the table.
    logLine(`${p.name} calls ${money(streetOf(p.id))}${stackOf(p) === 0 ? " — all in" : ""}`);
  }
  afterAction(p);
}

// `to` is the player's total bet on this street after the raise
// ("raise to $10"), not an amount added on top of the current bet.
function actRaise(p, to) {
  to = r2(to);
  const top = maxStreet();
  if (!(to > top)) return false;
  snapshot();
  const a = put(p, to - streetOf(p.id));
  const verb = top > 0 ? "raises to" : "bets";
  logLine(`${p.name} ${verb} ${money(streetOf(p.id))}${stackOf(p) === 0 ? " — all in" : ""}`);
  afterAction(p, top);
  return a;
}

function actAllIn(p) {
  snapshot();
  const top = maxStreet();
  const a = put(p, stackOf(p));
  logLine(`${p.name} goes all in for ${money(a)}`);
  afterAction(p, top);
}

function actFold(p) {
  snapshot();
  hand().folded.push(p.id);
  logLine(`${p.name} folds`);
  afterAction(p);
}

// ---------- side pots ----------
// Every distinct amount a still-live player has put in is a "level". Each
// level makes a pot that only players who reached it can win. Folded money
// stays in the pots; a bet nobody could match becomes a one-player pot that
// simply goes back to the bettor.
function computePots() {
  const h = hand();
  if (!h) return [];
  const all = Object.entries(h.contrib);
  const live = all.filter(([id]) => !h.folded.includes(id));
  const levels = [...new Set(live.map(([, c]) => c).filter((c) => c > 0))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const L of levels) {
    const amount = r2(all.reduce((s, [, c]) => s + Math.min(c, L) - Math.min(c, prev), 0));
    const eligible = live.filter(([, c]) => c >= L).map(([id]) => id);
    // A one-player pot made only of that player's own chips is a bet nobody called.
    const uncalled = eligible.length === 1 && !all.some(([id, c]) => id !== eligible[0] && c > prev);
    const last = pots[pots.length - 1];
    if (last && last.eligible.join() === eligible.join()) {
      last.amount = r2(last.amount + amount);
      last.uncalled = last.uncalled && uncalled;
    } else if (amount > 0) pots.push({ amount, eligible, uncalled });
    prev = L;
  }
  // Folded money above the top live level still belongs to the last pot.
  const total = r2(all.reduce((s, [, c]) => s + c, 0));
  const counted = r2(pots.reduce((s, p) => s + p.amount, 0));
  if (total > counted) {
    if (pots.length) pots[pots.length - 1].amount = r2(pots[pots.length - 1].amount + total - counted);
    else pots.push({ amount: r2(total - counted), eligible: live.map(([id]) => id) });
  }
  return pots;
}

function potLabel(i) { return i === 0 ? "Main pot" : `Side pot ${i}`; }

function payPot(pot, i, ids) {
  const g = state.game;
  const share = Math.floor((pot.amount * 100) / ids.length) / 100;
  let remainder = r2(pot.amount - share * ids.length);
  for (const id of ids) {
    const p = byId(id);
    if (!p) continue;
    p.stack = r2(stackOf(p) + share + remainder);
    remainder = 0;
  }
  g.paid = r2((g.paid || 0) + pot.amount);
  const names = ids.map((id) => byId(id)?.name || "?");
  const label = g.pots.length > 1 ? potLabel(i) : "the pot";
  let msg;
  if (pot.uncalled && i > 0) msg = `${names[0]} gets back ${money(pot.amount)} nobody called`;
  else if (names.length === 1) msg = `${names[0]} wins ${label} (${money(pot.amount)})`;
  else msg = `${names.join(" & ")} split ${label} (${money(pot.amount)})`;
  g.results.push(msg);
}

function startAwarding({ auto = false } = {}) {
  if (!auto) snapshot();
  const g = state.game;
  g.pots = computePots();
  g.potIndex = 0;
  g.results = [];
  g.paid = 0;
  g.stage = "awarding";
  g.actionId = null;
  local.winners.clear();
  advancePots();
}

// Pay out any pot only one player can win, then stop at the next real decision.
function advancePots() {
  const g = state.game;
  while (g.potIndex < g.pots.length && g.pots[g.potIndex].eligible.length === 1) {
    const pot = g.pots[g.potIndex];
    payPot(pot, g.potIndex, pot.eligible);
    g.potIndex++;
  }
  if (g.potIndex >= g.pots.length) finishHand();
  else broadcast();
}

function awardCurrentPot(ids) {
  const g = state.game;
  const pot = g.pots[g.potIndex];
  const valid = ids.filter((id) => pot.eligible.includes(id));
  if (!valid.length) return;
  snapshot();
  payPot(pot, g.potIndex, valid);
  g.potIndex++;
  local.winners.clear();
  advancePots();
}

// Everyone else folded: the last player standing takes every pot.
function awardAllTo(id) {
  const g = state.game;
  g.pots = computePots();
  g.results = [];
  g.paid = 0;
  const total = r2(g.pots.reduce((s, p) => s + p.amount, 0));
  payPot({ amount: total, eligible: [id] }, 0, [id]);
  g.results = [`${byId(id).name} wins ${money(total)} — everyone else folded`];
  finishHand();
}

function finishHand() {
  const g = state.game;
  g.lastMsg = g.results.join(" · ");
  g.hand = null;
  g.pots = null;
  g.results = null;
  g.paid = 0;
  g.actionId = null;
  g.stage = "ready";
  // Rotate the button clockwise to the next player who still has chips.
  const next = nextAfter(g.dealerId, hasChips);
  if (next) g.dealerId = next.id;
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
    if (p.manual) nameWrap.append(el("span", "tag", "no phone"));
    if (p.rebuys) nameWrap.append(el("span", "tag", `${p.rebuys} rebuy${p.rebuys > 1 ? "s" : ""}`));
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
  $("lobby-add-btn").classList.toggle("hidden", !isHost);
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

  // Main / side pot breakdown whenever there's more than one pot.
  // While betting, only show the split once someone is actually all in, and
  // leave out "uncalled" money (someone may still call it).
  const anyAllIn = h && seated().some((p) => inHand(p) && stackOf(p) === 0);
  const pots = g.stage === "awarding" && g.pots ? g.pots
    : h && anyAllIn ? computePots().filter((p, i) => !(i > 0 && p.uncalled)) : [];
  const potsEl = $("game-pots");
  potsEl.innerHTML = "";
  if (pots.length > 1) {
    pots.forEach((pot, i) => {
      const done = g.stage === "awarding" && i < g.potIndex;
      const current = g.stage === "awarding" && i === g.potIndex;
      const uncalled = i > 0 && pot.uncalled;
      const chip = el("span", "pot-chip" + (done ? " done" : "") + (current ? " current" : "") + (uncalled ? " uncalled" : ""),
        uncalled
          ? `${byId(pot.eligible[0])?.name}'s uncalled ${money(pot.amount)}`
          : `${potLabel(i)} ${money(pot.amount)}`);
      chip.title = pot.eligible.map((id) => byId(id)?.name).join(", ");
      potsEl.append(chip);
    });
  }

  const seats = $("seats");
  const bets = $("bets");
  seats.innerHTML = "";
  bets.innerHTML = "";
  const order = seated();
  const n = order.length;
  const shownBets = [];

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
    if (g.stage === "awarding" && g.pots && !isFolded(p.id) && h && p.id in h.contrib
        && !g.pots[g.potIndex].eligible.includes(p.id)) classes.push("ineligible");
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

    // Two face-down hole cards for everyone dealt in and still in the hand.
    if (h && inHand(p)) {
      const hole = el("div", "hole" + (lastHoleHand === g.handNo ? "" : " dealing"));
      hole.append(el("span", "card-back"), el("span", "card-back"));
      seat.append(hole);
      seat.classList.add("has-cards");
    }

    seat.append(el("div", "seat-name", p.name));
    const stack = el("div", "seat-stack");
    stack.append(el("span", "mini-chip"), document.createTextNode(money(stackOf(p))));
    seat.append(stack);
    if (h && isFolded(p.id)) seat.append(el("div", "seat-note", "folded"));
    else if (h && p.id in h.contrib && stackOf(p) === 0) seat.append(el("div", "seat-note allin", "all in"));
    else if (!h && !hasChips(p)) seat.append(el("div", "seat-note", "out"));

    if (isHost) seat.onclick = () => onSeatClick(p);
    seats.append(seat);

    // Chips bet on this street, in front of the player.
    const c = g.stage === "betting" ? streetOf(p.id) : 0;
    if (h && c > 0) {
      // Tall (phone) table vs wide table need different spacing to clear the seats.
      const tall = window.matchMedia("(max-width: 640px)").matches;
      const bp = {
        x: 50 + (tall ? 22 : 36) * Math.cos(angle),
        y: 50 + (tall ? 40 : 31) * Math.sin(angle),
      };
      const bet = el("div", "bet");
      bet.style.left = bp.x + "%";
      bet.style.top = bp.y + "%";
      bet.append(el("span", "mini-chip"), document.createTextNode(money(c)));
      bets.append(bet);
      shownBets.push({ x: bp.x, y: bp.y, amount: c });
    }
  });

  renderBoard(g);
  renderPile(h ? middleTotal() : 0);

  // When a street ends, slide the old bets into the middle pile.
  const streetKey = h ? `${g.handNo}:${h.street}:${g.stage}` : "";
  if (streetKey !== lastStreetKey && lastBets.length && h && lastStreetKey.startsWith(g.handNo + ":")) {
    collectChips(lastBets);
  }
  lastStreetKey = streetKey;
  lastBets = shownBets;

  if (h) lastHoleHand = g.handNo;
  renderControls(g);
  renderActionPanel(g);
  renderSeatPanel(g);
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
    if (!g.pots[g.potIndex].eligible.includes(p.id)) return;
    if (local.winners.has(p.id)) local.winners.delete(p.id);
    else local.winners.add(p.id);
    renderTable();
  } else if (g.stage === "ready") {
    openSeatPanel(p.id);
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
      awarding: playersMsg(g) || "The host is settling the hand…",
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
    const next = NEXT_STREET[g.hand.street || "preflop"];
    msg.textContent = (actor
      ? `Action on ${actor.name}. Tap any seat to act for someone else.`
      : "Tap a seat to act.")
      + (next ? ` The ${next} deals itself once everyone has acted.` : " The showdown starts once everyone has acted.");
    row.append(button("End hand now", () => startAwarding(), "btn btn-ghost"), undoBtn, lobbyBtn);
  } else if (g.stage === "awarding") {
    const pot = g.pots[g.potIndex];
    const label = g.pots.length > 1 ? potLabel(g.potIndex) : "Pot";
    const names = pot.eligible.map((id) => byId(id)?.name || "?");
    const n = local.winners.size;
    msg.textContent = `${label} ${money(pot.amount)} — tap the winner (${names.join(", ")}). Tap more than one to split it.`;
    const ok = button(n > 1 ? `Split ${label.toLowerCase()} ${n} ways` : `Award ${label.toLowerCase()}`,
      () => awardCurrentPot([...local.winners]));
    ok.disabled = n === 0;
    row.append(ok, undoBtn);
  }
  if (g.stage === "ready" || g.stage === "pickDealer") {
    row.append(button("Add player", openAddPanel, "btn btn-ghost"));
  }
}

function playersMsg(g) {
  if (g.stage !== "awarding" || !g.pots) return "";
  const pot = g.pots[g.potIndex];
  const label = g.pots.length > 1 ? potLabel(g.potIndex) : "the pot";
  return `The host is awarding ${label} (${money(pot.amount)})…`;
}

function renderActionPanel(g) {
  const panel = $("action-panel");
  const p = g.actionId ? byId(g.actionId) : null;
  const show = state.role === "host" && g.stage === "betting" && p && canAct(p);
  panel.classList.toggle("hidden", !show);
  if (!show) return;
  const need = toCall(p);
  $("ap-name").textContent = p.name;
  const top = maxStreet();
  const mine = streetOf(p.id);
  $("ap-sub").textContent = `Stack ${money(stackOf(p))} · bet this round ${money(mine)}`
    + (top > mine ? ` · to match ${money(top)}` : "");
  // Show the total they'll have in front of them, plus the extra chips it takes.
  $("ap-call").textContent = need > 0 ? `Call ${money(mine + need)} (+${money(need)})` : "Check";
  $("ap-raise-btn").textContent = top > 0 ? "Raise to" : "Bet";
  $("ap-raise").placeholder = top > 0 ? `Raise to (more than ${money(top)})` : "Bet amount";
  $("ap-raise").min = String(top);
  $("ap-raise").max = String(r2(mine + stackOf(p)));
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
  state.players = (saved.players || []).map((p) => ({ ...p, online: p.id === HOST_ID || !!p.manual }));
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
  if (!p) return;
  const g = state.game;
  const h = hand();
  const chips = p.stack != null ? ` They're leaving with ${money(p.stack)} in chips.` : "";
  const deadMoney = h && contribOf(playerId) > 0 ? ` Their ${money(contribOf(playerId))} bet this hand stays in the pot.` : "";
  if (!confirm(`Remove ${p.name} from the game?${chips}${deadMoney}`)) return;
  snapshot();
  // Mid-hand, they fold: their chips already bet stay in the pot as dead money.
  if (h && playerId in h.contrib && !h.folded.includes(playerId)) h.folded.push(playerId);
  // Keep the dealer button moving correctly if the dealer leaves.
  if (g && g.dealerId === playerId && !h) {
    const next = nextAfter(playerId, (x) => x.id !== playerId && hasChips(x));
    g.dealerId = next ? next.id : null;
    if (!g.dealerId) g.stage = "pickDealer";
  }
  if (g && g.actionId === playerId) {
    const next = nextAfter(playerId, (x) => x.id !== playerId && canAct(x));
    g.actionId = next ? next.id : null;
  }
  if (g) g.lastMsg = `${p.name} left the game${p.stack != null ? ` with ${money(p.stack)}` : ""}.`;
  local.seatPanelId = null;

  if (playerId === HOST_ID) {
    // The host can't leave their own room — they just stop playing.
    p.buyIn = "";
    delete p.stack;
    delete p.rebuys;
    broadcast();
    return;
  }

  state.players = state.players.filter((x) => x.id !== playerId);
  // If only one player is left in the hand, they win it.
  if (h && g.stage === "betting") {
    const live = seated().filter((x) => inHand(x));
    if (live.length === 1) { awardAllTo(live[0].id); return; }
  }
  for (const [cid, entry] of state.conns) {
    if (entry.playerId === playerId) {
      if (entry.conn.open) entry.conn.send({ type: "removed" });
      state.conns.delete(cid);
    }
  }
  broadcast();
}

// ---------- host: add players, rebuys ----------

function openAddPanel() {
  local.seatPanelId = null;
  $("seat-panel").classList.add("hidden");
  $("add-name").value = "";
  $("add-buyin").value = "";
  $("add-panel").classList.remove("hidden");
  $("add-name").focus();
}

function closeAddPanel() {
  $("add-panel").classList.add("hidden");
}

function addPlayer(name, buyIn) {
  const p = {
    id: "m-" + randomId(),
    name,
    buyIn: buyIn > 0 ? r2(buyIn) : "",
    online: true,
    manual: true, // added by the host, no device of their own
  };
  if (state.game && buyIn > 0) p.stack = r2(buyIn);
  state.players.push(p);
  if (state.game) state.game.lastMsg = `${name} joined${buyIn > 0 ? ` with ${money(buyIn)}` : ""}.`;
  broadcast();
}

function rebuy(playerId, amount) {
  const p = byId(playerId);
  amount = r2(amount);
  if (!p || !(amount > 0)) return;
  snapshot();
  p.buyIn = r2(num(p.buyIn) + amount);
  p.stack = r2(stackOf(p) + amount);
  p.rebuys = (p.rebuys || 0) + 1;
  if (state.game) state.game.lastMsg = `${p.name} rebuys for ${money(amount)}.`;
  broadcast();
}

function openSeatPanel(playerId) {
  closeAddPanel();
  local.seatPanelId = playerId;
  $("sp-rebuy").value = "";
  renderSeatPanel(state.game || {});
  $("sp-rebuy").focus();
}

function renderSeatPanel(g) {
  const p = local.seatPanelId ? byId(local.seatPanelId) : null;
  const show = state.role === "host" && p && g.stage === "ready";
  $("seat-panel").classList.toggle("hidden", !show);
  if (!show) {
    local.seatPanelId = null;
    return;
  }
  $("sp-name").textContent = p.name;
  const rebuys = p.rebuys ? ` · ${p.rebuys} rebuy${p.rebuys > 1 ? "s" : ""}` : "";
  $("sp-sub").textContent = `Chips ${money(stackOf(p))} · bought in ${money(p.buyIn)}${rebuys}`;
  $("sp-remove").textContent = p.id === HOST_ID ? "Stop playing (stay as bank)" : "Remove from game";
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
$("lobby-add-btn").addEventListener("click", openAddPanel);
$("add-close").addEventListener("click", closeAddPanel);
$("add-panel").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = cleanName($("add-name").value);
  if (!name) return;
  addPlayer(name, num($("add-buyin").value));
  closeAddPanel();
});
$("sp-close").addEventListener("click", () => { local.seatPanelId = null; renderSeatPanel(state.game || {}); });
function doRebuy() {
  const amount = num($("sp-rebuy").value);
  if (!(amount > 0)) { $("sp-rebuy").focus(); return; }
  $("sp-rebuy").value = "";
  rebuy(local.seatPanelId, amount);
}
$("sp-rebuy-btn").addEventListener("click", doRebuy);
$("sp-rebuy").addEventListener("keydown", (e) => { if (e.key === "Enter") doRebuy(); });
$("sp-remove").addEventListener("click", () => removePlayer(local.seatPanelId));
$("reset-btn").addEventListener("click", resetGame);

const actingPlayer = () => byId($("action-panel").dataset.for);
$("ap-close").addEventListener("click", () => { state.game.actionId = null; broadcast(); });
$("ap-fold").addEventListener("click", () => { const p = actingPlayer(); if (p) actFold(p); });
$("ap-call").addEventListener("click", () => { const p = actingPlayer(); if (p) actCall(p); });
$("ap-allin").addEventListener("click", () => { const p = actingPlayer(); if (p) actAllIn(p); });
function doRaise() {
  const p = actingPlayer();
  const input = $("ap-raise");
  if (!p) return;
  const top = maxStreet();
  const most = r2(streetOf(p.id) + stackOf(p));
  // More than they have = all in for what they have.
  const to = Math.min(num(input.value), most);
  if (!(to > top)) {
    input.value = "";
    input.placeholder = top > 0 ? `Must be more than ${money(top)}` : "Enter a bet";
    input.focus();
    return;
  }
  input.value = "";
  actRaise(p, to);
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

// Re-place bets when the table flips between tall (phone) and wide layouts.
window.addEventListener("resize", () => { if (state.phase === "table") renderTable(); });
