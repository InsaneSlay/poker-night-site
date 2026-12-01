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
  players: [],       // [{ id, name }]
  peer: null,
  conns: new Map(),  // host only: peerConnId -> { conn, playerId }
};

// ---------- helpers ----------

function show(viewId) {
  for (const v of ["view-host", "view-join", "view-lobby", "view-error"]) {
    $(v).classList.toggle("hidden", v !== viewId);
  }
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

function inviteUrl(code) {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("room", code);
  return url.toString();
}

function renderLobby() {
  $("lobby-code").textContent = state.code;
  $("bank-name").textContent = state.hostName || "—";
  const list = $("player-list");
  list.innerHTML = "";
  for (const p of state.players) {
    const li = document.createElement("li");
    const av = document.createElement("span");
    av.className = "avatar";
    av.textContent = p.name.charAt(0).toUpperCase();
    const nm = document.createElement("span");
    nm.textContent = p.name;
    li.append(av, nm);
    if (p.id === state.myId) {
      const you = document.createElement("span");
      you.className = "you";
      you.textContent = "you";
      li.append(you);
    }
    list.append(li);
  }
  $("player-count").textContent = state.players.length;
  $("empty").classList.toggle("hidden", state.players.length > 0);
}

// ---------- host ----------

function startHost(name, code) {
  state.role = "host";
  state.hostName = name;
  state.code = code;
  state.myId = "host";
  sessionStorage.setItem("allin-host", JSON.stringify({ name, code }));

  show("view-lobby");
  $("invite").classList.remove("hidden");
  $("host-note").classList.remove("hidden");
  $("invite-link").value = inviteUrl(code);
  if (navigator.share) $("share-btn").classList.remove("hidden");
  history.replaceState(null, "", window.location.pathname);
  renderLobby();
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
  if (existing) existing.name = name;
  else state.players.push({ id: playerId, name });

  broadcast();
}

function dropConnection(conn) {
  const entry = state.conns.get(conn.connectionId);
  if (!entry) return;
  state.conns.delete(conn.connectionId);
  // Only remove the player if they have no other live connection (e.g. a refresh).
  const stillHere = [...state.conns.values()].some((c) => c.playerId === entry.playerId);
  if (!stillHere) state.players = state.players.filter((p) => p.id !== entry.playerId);
  broadcast();
}

function broadcast() {
  renderLobby();
  const payload = { type: "lobby", hostName: state.hostName, players: state.players };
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

  show("view-lobby");
  renderLobby();
  connectToHost(name, 0);
}

function connectToHost(name, attempt) {
  setStatus("Finding room…");
  if (state.peer) state.peer.destroy();
  const peer = new Peer();
  state.peer = peer;
  let joined = false;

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
      if (msg && msg.type === "lobby") {
        state.hostName = msg.hostName;
        state.players = msg.players || [];
        renderLobby();
      }
    });

    conn.on("close", () => {
      setStatus("Host disconnected", "bad");
      connectToHost(name, 0);
    });
  });

  peer.on("error", (err) => {
    if (err.type === "peer-unavailable") {
      if (!joined) retry();
    } else {
      console.warn("peer error", err);
      setStatus("Connection problem", "bad");
      if (!joined) retry();
    }
  });
}

// ---------- wiring ----------

$("host-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = cleanName($("host-name").value);
  if (!name) return;
  startHost(name, randomCode());
});

$("join-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = cleanName($("player-name").value);
  if (!name) return;
  startPlayer(name);
});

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
    startHost(savedHost.name, savedHost.code); // host refreshed: reopen the same room
  } else {
    show("view-host");
    $("host-name").focus();
  }
}
