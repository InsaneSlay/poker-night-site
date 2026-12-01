// All In — poker night lobby.
// The host's browser acts as the room server (peer-to-peer via PeerJS),
// so no backend is needed and the site can live on GitHub Pages.

const PEER_PREFIX = "allin-poker-";
const $ = (id) => document.getElementById(id);

const state = {
  role: null,        // "host" | "player"
  code: null,
  myId: null,
  hostName: "",
  phase: "lobby",    // "lobby" | "table"
  players: [],       // [{ id, name, buyIn, online }] — order = seating order
  peer: null,
  conns: new Map(),  // host only: peerConnId -> { conn, playerId }
};

// ---------- helpers ----------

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
  if (n == null || n === "" || isNaN(n)) return "—";
  return "$" + Number(n).toLocaleString(undefined, {
    minimumFractionDigits: Number.isInteger(Number(n)) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function totalBuyIns() {
  return state.players.reduce((sum, p) => sum + (Number(p.buyIn) || 0), 0);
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

// ---------- rendering ----------

let lastPhase = null;

function render() {
  if (state.phase !== lastPhase) {
    lastPhase = state.phase;
    window.scrollTo(0, 0);
  }
  if (state.phase === "table") {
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
  const caret = focusId ? focused.selectionStart : null;

  const list = $("player-list");
  list.innerHTML = "";
  state.players.forEach((p, i) => {
    const li = el("li", p.online === false ? "offline" : "");

    if (isHost) {
      const order = el("div", "order");
      const up = el("button", "icon-btn", "▲");
      up.type = "button";
      up.title = "Move up";
      up.disabled = i === 0;
      up.onclick = () => movePlayer(i, -1);
      const down = el("button", "icon-btn", "▼");
      down.type = "button";
      down.title = "Move down";
      down.disabled = i === state.players.length - 1;
      down.onclick = () => movePlayer(i, 1);
      order.append(up, down);
      li.append(order);
    }

    li.append(el("span", "avatar", p.name.charAt(0).toUpperCase()));
    const nameWrap = el("span", "pname", p.name);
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
      input.placeholder = "Buy-in";
      input.value = p.buyIn ?? "";
      input.dataset.buyinFor = p.id;
      input.setAttribute("aria-label", `Buy-in for ${p.name}`);
      input.addEventListener("input", () => setBuyIn(p.id, input.value));
      box.append(input);
      li.append(box);

      const remove = el("button", "icon-btn remove", "✕");
      remove.type = "button";
      remove.title = `Remove ${p.name}`;
      remove.onclick = () => removePlayer(p.id);
      li.append(remove);
    } else {
      li.append(el("span", "buyin-text", money(p.buyIn)));
    }

    list.append(li);
  });

  if (focusId) {
    const again = list.querySelector(`[data-buyin-for="${focusId}"]`);
    if (again) {
      again.focus();
      try { again.setSelectionRange(caret, caret); } catch { /* number inputs */ }
    }
  }

  const n = state.players.length;
  $("player-count").textContent = n;
  $("empty").classList.toggle("hidden", n > 0);
  $("total-row").classList.toggle("hidden", n === 0);
  $("lobby-total").textContent = money(totalBuyIns());
  $("start-btn").classList.toggle("hidden", !isHost);
  $("start-btn").disabled = n === 0;
  $("waiting-start").classList.toggle("hidden", isHost || n === 0);
}

function renderTable() {
  $("game-bank").textContent = state.hostName || "—";
  $("game-total").textContent = money(totalBuyIns());
  $("back-btn").classList.toggle("hidden", state.role !== "host");

  const seats = $("seats");
  seats.innerHTML = "";
  const n = state.players.length;
  state.players.forEach((p, i) => {
    // Seat 1 at the top, then clockwise around the oval.
    const angle = -Math.PI / 2 + (i / n) * Math.PI * 2;
    const x = 50 + 50 * Math.cos(angle);
    const y = 50 + 50 * Math.sin(angle);

    const seat = el("div", "seat" + (p.id === state.myId ? " me" : "") + (p.online === false ? " offline" : ""));
    seat.style.left = x + "%";
    seat.style.top = y + "%";
    seat.append(el("div", "seat-num", String(i + 1)));
    seat.append(el("div", "seat-name", p.name));
    const stack = el("div", "seat-stack");
    stack.append(el("span", "mini-chip"), document.createTextNode(money(p.buyIn)));
    seat.append(stack);
    seats.append(seat);
  });
}

// ---------- host ----------

function saveHost() {
  sessionStorage.setItem("allin-host", JSON.stringify({
    name: state.hostName,
    code: state.code,
    phase: state.phase,
    players: state.players,
  }));
}

function startHost(saved) {
  state.role = "host";
  state.hostName = saved.name;
  state.code = saved.code;
  state.phase = saved.phase || "lobby";
  // After a host refresh, everyone shows as offline until they reconnect.
  state.players = (saved.players || []).map((p) => ({ ...p, online: false }));
  state.myId = "host";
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
  if (!name || !playerId) return;

  state.conns.set(conn.connectionId, { conn, playerId });
  const existing = state.players.find((p) => p.id === playerId);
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
  // Keep their seat and buy-in (phones sleep, pages refresh) — just mark offline.
  const stillHere = [...state.conns.values()].some((c) => c.playerId === entry.playerId);
  const p = state.players.find((x) => x.id === entry.playerId);
  if (p && !stillHere) p.online = false;
  broadcast();
}

function setBuyIn(playerId, value) {
  const p = state.players.find((x) => x.id === playerId);
  if (!p) return;
  p.buyIn = value === "" ? "" : Math.max(0, Number(value));
  $("lobby-total").textContent = money(totalBuyIns());
  broadcast({ render: false }); // don't rebuild the list mid-typing
}

function movePlayer(index, dir) {
  const to = index + dir;
  if (to < 0 || to >= state.players.length) return;
  const [p] = state.players.splice(index, 1);
  state.players.splice(to, 0, p);
  broadcast();
}

function removePlayer(playerId) {
  const p = state.players.find((x) => x.id === playerId);
  if (!p || !confirm(`Remove ${p.name} from the room?`)) return;
  state.players = state.players.filter((x) => x.id !== playerId);
  for (const [cid, entry] of state.conns) {
    if (entry.playerId === playerId) {
      if (entry.conn.open) entry.conn.send({ type: "removed" });
      state.conns.delete(cid);
    }
  }
  broadcast();
}

function setPhase(phase) {
  state.phase = phase;
  broadcast();
}

function broadcast({ render: doRender = true } = {}) {
  saveHost();
  if (doRender) render();
  const payload = {
    type: "lobby",
    hostName: state.hostName,
    phase: state.phase,
    players: state.players,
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
      if (msg.type === "lobby") {
        state.hostName = msg.hostName;
        state.phase = msg.phase || "lobby";
        state.players = msg.players || [];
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

$("start-btn").addEventListener("click", () => setPhase("table"));
$("back-btn").addEventListener("click", () => setPhase("lobby"));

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
