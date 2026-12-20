// i-Pet Cyber Store 2096 lobby + relay server.
//
// One small program that every player connects to over a WebSocket (works
// from browsers, phones and the PC build alike). It:
//   - gives each player a unique tag (Name#1234) and checks their game version,
//   - keeps rooms with a 4-letter code, up to MAX_PLAYERS humans each,
//   - lets the host change match settings and start when everyone is ready,
//   - runs the chat (filtered, rate-limited, quick-chat phrases, reports),
//   - lists public rooms for the "Browse games" screen,
//   - relays game messages between the host and the other players once a
//     match is running (the host's game runs the bots and decides catches).
//
// Run:   npm install   then   node lobby_server.js
// Port:  PORT environment variable (free hosts set this), default 8080.
// Health check: GET / returns "i-Pet Cyber Store 2096 lobby OK".

"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { sendEmail } = require("./email_gateway");
const { cleanText, cleanTag } = require("./filter");
const { Store } = require("./store");
const { createSocial } = require("./social");
const { createCodes, SUPPORTER_HAT } = require("./codes");
const { createConfig, GROUPS: CFG_GROUPS, TEXT_DEFAULTS: CFG_TEXT_DEFAULTS } = require("./config");
const { createAccounts, parseAdminIds } = require("./accounts");
const { createInbox } = require("./inbox");
const { createPayments } = require("./payments");
const { createUpdates } = require("./updates");
const { createSprites, ID_PATTERN: SPRITE_ID_PATTERN } = require("./sprites");
const { createMaps, ID_PATTERN: MAP_ID_PATTERN, BUILTIN: BUILTIN_LEVELS } = require("./maps");
const { createProfileViews, PID_PATTERN } = require("./profile_views");
const { createCatalog, ID_PATTERN: CATALOG_ID_PATTERN } = require("./catalog");
const { setLiveWardrobe } = require("./profile");

const PROTOCOL = 2;              // bump when the message format changes (old games get "please update")
const PORT = parseInt(process.env.PORT || "8080", 10);
const MAX_PLAYERS = 8;           // humans per room (computer pets fill the rest)
const MAX_ROOMS = 200;
const MAX_CLIENTS = 1000;
const CHAT_MAX = 80;             // characters per message
const CHAT_HISTORY = 30;         // messages kept per room (new joiners see these; reports include them)
const RELAY_MAX_BYTES = 16 * 1024;
const SITE_DIR = fs.existsSync(path.join(__dirname, "site"))
  ? path.join(__dirname, "site")
  : fs.existsSync(path.join(__dirname, "website"))
    ? path.join(__dirname, "website")
    : path.resolve(__dirname, "..", "website");
// The auto-updater: /update.json and the installers in server/releases.
const updates = createUpdates();
const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I or O (they look like 1 and 0)
const REPORT_FILE = path.join(__dirname, "reports.log");

// Quick-chat phrases. The game has the same list (net.gd QUICK_CHAT) and
// shows them as buttons; only the number travels over the wire.
const QUICK_CHAT_COUNT = 12;
const ACCOUNT_COOKIE = "peti_session";
const ACCOUNT_BODY_LIMIT = 8 * 1024;
const SPRITE_BODY_LIMIT = 3 * 1024 * 1024 + 64 * 1024;   // a 2 MB PNG as base64 plus the frame list
const MAP_BODY_LIMIT = 768 * 1024;                          // a big map file
const CATALOG_BODY_LIMIT = 400 * 1024;                      // a 250 KB PNG as base64 plus the settings
const ACCOUNT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

// Match settings the host may change, with what's allowed.
const SETTING_RULES = {
  mode: (v) => ["classic", "tag", "infection", "heist", "alpha", "blackout", "freeze", "mole", "lockdown", "bell"].includes(v),
  // Built-in maps, or a live map published from the admin map editor.
  level: (v) => BUILTIN_LEVELS.includes(v) || Boolean(maps && typeof v === "string" && maps.isPublished(v)),
  difficulty: (v) => ["easy", "normal", "hard"].includes(v),
  bots: (v) => Number.isInteger(v) && v >= 0 && v <= 30,
  items_trip: (v) => Number.isInteger(v) && v >= 0 && v <= 5,
  items_adv: (v) => Number.isInteger(v) && v >= 0 && v <= 5,
  items_sab: (v) => Number.isInteger(v) && v >= 0 && v <= 5,
  public: (v) => typeof v === "boolean",
  duration: (v) => [60, 90, 120, 180, 240, 300, 420, 600].includes(v),   // seek-phase seconds (MatchSettings.DURATIONS)
  specials: (v) => typeof v === "boolean",   // special items, bolt tokens and machines (no Paw Points when on)
};
const DEFAULT_SETTINGS = { mode: "classic", level: "megastore", difficulty: "normal", bots: 4, items_trip: 1, items_adv: 1, items_sab: 1, public: false, duration: 180, specials: false };

let nextId = 1;
const clients = new Map();   // id -> client
const rooms = new Map();     // code -> room

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

const TRUSTED_PROXY_ADDRESSES = new Set(
  String(process.env.TRUSTED_PROXIES || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);

function isLoopback(address) {
  const value = String(address || "").replace(/^::ffff:/, "");
  return value === "::1" || value.startsWith("127.");
}

// A proxy on this machine (Caddy from setup_server.sh, the host's front end) is
// always trusted, so players aren't all seen as 127.0.0.1.
function trustedProxy(address) {
  return isLoopback(address) || TRUSTED_PROXY_ADDRESSES.has(String(address || "").replace(/^::ffff:/, ""));
}

// The last X-Forwarded-For entry is the one our proxy added; earlier ones come from the player.
function lastForwarded(req, header) {
  const list = String(req.headers[header] || "").split(",").map((v) => v.trim()).filter(Boolean);
  return list.length ? list[list.length - 1] : "";
}

function jsonResponse(res, status, value, headers = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(value === null ? "" : JSON.stringify(value));
}

// Used for page requests and WebSocket upgrades alike.
function requestIsHttps(req) {
  if (req.socket.encrypted) return true;
  return trustedProxy(req.socket.remoteAddress) && lastForwarded(req, "x-forwarded-proto").toLowerCase() === "https";
}

function requestIsSecure(req) {
  return requestIsHttps(req) || isLoopback(req.socket.remoteAddress);
}

function requestIp(req) {
  const remoteAddress = req.socket.remoteAddress || "";
  return (trustedProxy(remoteAddress) && lastForwarded(req, "x-forwarded-for")) || remoteAddress;
}

// Blocks other websites from sending account/admin requests with the player's
// cookie (the cookie is also SameSite=Strict). Behind a host's proxy (GoDaddy)
// the Host header and protocol the server sees can differ from the browser's
// address, so the browser's Origin (or Referer) host is compared with Host and
// X-Forwarded-Host, and http/https is not compared. A page on another site
// cannot set X-Forwarded-Host on a request without a CORS preflight, which this
// server never approves.
function sameOriginRequest(req) {
  let source = req.headers.origin;
  if (typeof source !== "string" || source === "null" || !source) source = req.headers.referer;
  if (typeof source !== "string" || !source) return false;
  let host;
  try {
    host = new URL(source).host.toLowerCase();
  } catch {
    return false;
  }
  const allowed = [req.headers.host, req.headers["x-forwarded-host"]]
    .flatMap((value) => String(value || "").split(","))
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.includes(host)) return true;
  log(`blocked request from ${host} (host ${allowed.join(" / ") || "none"})`);
  return false;
}

// The 403 text names both addresses, so a mismatch behind a new proxy can be
// read straight off the screen.
function originMismatch(res, req) {
  let page = "unknown";
  try { page = new URL(req.headers.origin || req.headers.referer || "").host || "unknown"; } catch {}
  const server = String(req.headers["x-forwarded-host"] || req.headers.host || "unknown");
  return accountApiError(res, 403, `This request could not be verified (page ${page}, server ${server}).`);
}

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const equals = part.indexOf("=");
    if (equals > 0 && part.slice(0, equals).trim() === name) return part.slice(equals + 1).trim();
  }
  return "";
}

function readJsonBody(req, limit = ACCOUNT_BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      reject(Object.assign(new Error("content_type"), { statusCode: 415 }));
      req.resume();
      return;
    }
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("payload_too_large"), { statusCode: 413 }));
        return;
      }
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid_json");
        resolve(body);
      } catch {
        reject(Object.assign(new Error("invalid_json"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function accountApiError(res, status, message) {
  jsonResponse(res, status, { error: message });
}

// The signed-in admin account behind this request, or null (the error is already sent).
function adminSession(req, res) {
  const session = accounts.accountForSession(cookieValue(req, ACCOUNT_COOKIE), requestIsSecure(req));
  if (!session) accountApiError(res, 401, "Sign in with an admin account.");
  else if (!session.admin) accountApiError(res, 403, "This account is not an admin account.");
  else return session;
  return null;
}

// Without "remember me" the cookie ends with the browser session.
function sessionCookie(result, remember, https) {
  const maxAge = Math.max(0, Math.floor((result.expiresAt - Date.now()) / 1000));
  return `${ACCOUNT_COOKIE}=${result.token}; Path=/; HttpOnly; SameSite=Strict${remember ? `; Max-Age=${Math.min(maxAge, ACCOUNT_SESSION_TTL_SECONDS)}` : ""}${https ? "; Secure" : ""}`;
}

async function handleAccountApi(req, res, pathname) {
  if (!accounts) return accountApiError(res, 503, "Account service is unavailable.");
  const secure = requestIsSecure(req);
  const https = requestIsHttps(req);
  const token = cookieValue(req, ACCOUNT_COOKIE);

  if (pathname === "/api/me") {
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET", "cache-control": "no-store" });
      res.end();
      return;
    }
    const session = accounts.accountForSession(token, secure);
    if (!session) return jsonResponse(res, 401, { authenticated: false });
    const player = store.players.get(session.pid) || {};
    return jsonResponse(res, 200, {
      authenticated: true,
      admin: Boolean(session.admin),
      email: session.email,
      profile: session.profile,
      player: {
        tag: typeof player.tag === "string" ? player.tag : "",
        species: Number.isInteger(player.species) ? player.species : 0,
        hat: typeof player.hat === "string" ? player.hat : "",
      },
      online: social ? social.profile({ pid: session.pid }) : null,
    });
  }

  if (!["/api/register", "/api/login", "/api/logout", "/api/password-reset/request", "/api/password-reset/confirm"].includes(pathname)) {
    return accountApiError(res, 404, "Not found.");
  }
  if (req.method !== "POST") {
    res.writeHead(405, {
      allow: "POST",
      "cache-control": "no-store",
    });
    res.end();
    return;
  }
  // Signing out can't hurt anyone, so it skips the same-site check: a proxy
  // that rewrites addresses must never leave a player stuck signed in.
  if (pathname !== "/api/logout" && !sameOriginRequest(req)) return originMismatch(res, req);

  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return accountApiError(res, e.statusCode || 400,
      e.statusCode === 413 ? "Request is too large." : "Send a valid JSON request.");
  }

  if (pathname === "/api/register") {
    const result = await accounts.registerWebsite(body, {
      secure, ip: requestIp(req), remember: body.remember === true,
    });
    if (!result.ok) {
      const status = result.code === "account_secure" ? 403
        : result.code === "account_rate" ? 429
          : result.code === "account_storage" ? 503
            : result.code === "account_exists" || result.code === "account_username" ? 409 : 400;
      return accountApiError(res, status, result.message || "Your account could not be created.");
    }
    const cookie = sessionCookie(result, body.remember === true, https);
    return jsonResponse(res, 200, { authenticated: true, email: result.email }, { "set-cookie": cookie });
  }

  if (pathname === "/api/login") {
    const result = await accounts.authenticate(body.email, body.password, {
      secure, ip: requestIp(req), remember: body.remember === true,
    });
    if (!result.ok) {
      const status = result.code === "account_secure" ? 403
        : result.code === "account_rate" ? 429
          : result.code === "account_storage" ? 503 : 401;
      return accountApiError(res, status, result.message || "Email or password is incorrect.");
    }
    const cookie = sessionCookie(result, body.remember === true, https);
    return jsonResponse(res, 200, { authenticated: true, email: result.email }, { "set-cookie": cookie });
  }

  if (pathname === "/api/logout") {
    const saved = await accounts.revokeSession(token, secure);
    if (!saved) log("account: sign-out save failed; the session is closed in memory and the save will retry");
    const clearCookie = `${ACCOUNT_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${https ? "; Secure" : ""}`;
    return jsonResponse(res, 200, { authenticated: false }, { "set-cookie": clearCookie });
  }

  if (pathname === "/api/password-reset/request") {
    const result = await accounts.requestPasswordReset(body.email, { secure, ip: requestIp(req) });
    if (!result.ok) {
      const status = result.code === "account_secure" ? 403
        : result.code === "account_rate" ? 429 : 503;
      const message = result.code === "account_rate"
        ? "Too many reset attempts. Please wait before trying again."
        : "Password reset email is unavailable. Please contact the server owner.";
      return accountApiError(res, status, message);
    }
    return jsonResponse(res, 200, {
      ok: true,
      message: "If an account matches that email, a reset code will arrive shortly.",
    });
  }

  const result = await accounts.resetPassword(body.email, body.code, body.password, {
    secure, ip: requestIp(req),
  });
  if (!result.ok) {
    const status = result.code === "account_secure" ? 403
      : result.code === "account_rate" ? 429
        : result.code === "account_storage" ? 503
          : result.code === "account_reset_input" ? 400 : 400;
    const message = result.code === "account_reset_input"
      ? "Use the six-digit code and a new password of 10–128 characters."
      : result.code === "account_rate"
        ? "Too many reset attempts. Please wait before trying again."
        : result.code === "account_storage"
          ? "Your password could not be saved. Please try again."
          : "The code is incorrect or expired, or the email is not eligible for reset.";
    return accountApiError(res, status, message);
  }
  return jsonResponse(res, 200, { ok: true, message: "Password updated. Sign in with your new password." });
}

// Paw Points, leaderboards and Packs (see social.js); saved by store.js.
const store = new Store(log);
let social = null;
let config = null;
let accounts = null;
let sprites = null;
let maps = null;
let profileViews = null;
let catalog = null;
let payments = null;
let inbox = null;

// ------------------------------------------------------------------ helpers --

function send(client, msg) {
  if (client.ws.readyState === 1) client.ws.send(JSON.stringify(msg));
}

function error(client, code, text) {
  send(client, { t: "error", code, text });
}

function newCode() {
  for (let tries = 0; tries < 1000; tries++) {
    let c = "";
    for (let i = 0; i < 4; i++) c += CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}

function publicPlayer(c) {
  const room = c.room ? rooms.get(c.room) : null;
  const key = room ? mapKey(room) : "";
  return { id: c.id, tag: c.tag, species: c.species, ready: c.ready, has_map: Boolean(key) && c.haveMap === key,
    ...(social ? social.badge(c) : {}) };
}

// ------------------------------------------------------------------ live maps --
// A room may play a live map only if every player's game can load them
// ("maps1" in hello caps), and a match starts only when everyone has the
// published version of it (they say so with "have_map").

function liveMapOf(room) {
  const level = room.settings.level;
  return BUILTIN_LEVELS.includes(level) || !maps ? null : maps.publishedMap(level);
}

function canPlayLiveMaps(c) {
  return Array.isArray(c.caps) && c.caps.includes("maps1");
}

// Can this game play the room's map? Live maps need "maps1"; a live map that
// uses Live Asset Studio props also needs "assets1" (older games would build
// different walls and hiding spots).
function canPlayRoomMap(room, c) {
  const live = liveMapOf(room);
  if (!live) return true;
  if (!canPlayLiveMaps(c)) return false;
  const usesLiveProps = Array.isArray(live.map.props) && live.map.props.some((p) => p && p.live);
  return !usesLiveProps || canUseLiveAssets(c);
}

// Live Asset Studio items (catalog.js) for games that can show them ("assets1").
function canUseLiveAssets(c) {
  return Array.isArray(c.caps) && c.caps.includes("assets1");
}

function mapKey(room) {
  const live = liveMapOf(room);
  return live ? `${room.settings.level}@${live.version}` : "";
}

function roomState(room) {
  return {
    t: "room",
    code: room.code,
    host: room.host,
    started: room.started,
    max: MAX_PLAYERS,
    settings: room.settings,
    map_version: (liveMapOf(room) || {}).version || "",
    pack: room.pack ? social.packTagOf(room.pack) : "",
    players: room.players.map((id) => publicPlayer(clients.get(id))).filter(Boolean),
  };
}

// Online match bolts (economy.js): every signed-in player who finished is paid
// once per match (finishing + winning, × the double-bolts multiplier). Players
// without an account keep earning in their own save, as before.
const MATCH_BOLTS_MIN_MS = process.env.IPET_MIN_MATCH_MS !== undefined ? Number(process.env.IPET_MIN_MATCH_MS) || 0 : 60 * 1000;
function payMatchBolts(room, result, players) {
  if (!accounts || !result || typeof result !== "object") return;
  if (Date.now() - (room.startedAt || Date.now()) < MATCH_BOLTS_MIN_MS || players.length < 2) return;
  const rows = result.pp && typeof result.pp === "object" ? result.pp : {};
  const hidersWon = result.hiders_won === true;
  const matchId = `${room.code}:${room.startedAt}`;
  for (const c of players) {
    const row = rows[String(c.id)] || {};
    const won = (row.role === "catcher") !== hidersWon;
    accounts.matchReward(c, { matchId, won }).catch((e) => log("match bolts:", e && e.message));
  }
}

function broadcast(room, msg, exceptId = 0) {
  for (const id of room.players) {
    if (id === exceptId) continue;
    const c = clients.get(id);
    if (c) send(c, msg);
  }
}

function pushRoom(room) {
  broadcast(room, roomState(room));
}

function systemChat(room, text) {
  const msg = { t: "chat", from: 0, tag: "", text, system: true, at: Date.now() };
  remember(room, msg);
  broadcast(room, msg);
}

function remember(room, msg) {
  room.history.push(msg);
  if (room.history.length > CHAT_HISTORY) room.history.shift();
}

// Tags are unique among everyone online: Name#1234. Players keep their
// number between visits (the game saves it); we only change it on a clash.
function uniqueTag(base, wanted) {
  const taken = new Set([...clients.values()].map((c) => c.tag));
  let num = Number.isInteger(wanted) && wanted >= 1000 && wanted <= 9999 ? wanted : 1000 + Math.floor(Math.random() * 9000);
  for (let tries = 0; tries < 50; tries++) {
    const tag = `${base}#${num}`;
    if (!taken.has(tag)) return tag;
    num = 1000 + Math.floor(Math.random() * 9000);
  }
  return `${base}#${Date.now() % 10000}`;
}

// ------------------------------------------------------------------- rooms --

function leaveRoom(client, why = "left") {
  const room = rooms.get(client.room);
  client.room = null;
  client.ready = false;
  if (!room) return;
  room.players = room.players.filter((id) => id !== client.id);
  if (room.players.length === 0) {
    rooms.delete(room.code);
    log(`room ${room.code} closed`);
    return;
  }
  systemChat(room, `${client.tag} ${why === "dropped" ? "lost connection" : "left"}.`);
  if (room.host === client.id) {
    if (room.started) {
      // The host's game was running the match; it can't carry on without it.
      room.started = false;
      broadcast(room, { t: "match_over", reason: "host_left" });
      systemChat(room, "The host left, so the match ended.");
    }
    room.host = room.players[0];
    const h = clients.get(room.host);
    if (h) systemChat(room, `${h.tag} is the host now.`);
  } else if (room.started) {
    // Tell the host so a computer pet takes over this player's pet.
    const h = clients.get(room.host);
    if (h) send(h, { t: "peer_left", id: client.id });
  }
  for (const id of room.players) clients.get(id).ready = false;
  pushRoom(room);
}

function joinRoom(client, room) {
  if (room.players.length >= MAX_PLAYERS) return error(client, "full", "That game is full.");
  if (room.started) return error(client, "started", "That game has already started. Try again when it's back in the lobby.");
  if (room.banned.has(client.ip)) return error(client, "banned", "You can't join that game.");
  if (!social.canJoinPackRoom(client, room)) return error(client, "pack_only", "That game is only for its Pack's members.");
  if (!canPlayRoomMap(room, client)) {
    return error(client, "map_update", "That game is on a new live map. Update i-Pet Cyber Store 2096 to join it.");
  }
  if (client.room) leaveRoom(client);
  client.room = room.code;
  client.ready = false;
  room.players.push(client.id);
  send(client, { t: "joined", code: room.code });
  for (const m of room.history) send(client, m);
  systemChat(room, `${client.tag} joined.`);
  pushRoom(room);
}

// ---------------------------------------------------------------- messages --

const handlers = {
  hello(c, m) {
    if (m.protocol !== PROTOCOL) {
      return error(c, "version", "Your game is a different version from the server. Please update i-Pet Cyber Store 2096.");
    }
    const base = cleanTag(m.tag);
    if (!base) return error(c, "bad_tag", "Pick a tag of 3–14 letters or numbers (and keep it friendly).");
    if (c.tag) c.tag = null;  // re-hello: let them take a fresh unique tag
    c.tag = uniqueTag(base, m.num);
    c.species = Number.isInteger(m.species) ? m.species : 0;
    c.version = String(m.version || "").slice(0, 20);
    c.hat = typeof m.hat === "string" ? m.hat.replace(/[^a-z0-9_-]/g, "").slice(0, 40) : "";   // live items have _ and digits
    c.caps = Array.isArray(m.caps) ? m.caps.filter((x) => typeof x === "string").slice(0, 10).map((x) => x.slice(0, 20)) : [];
    c.haveMap = false;
    c.hello = true;
    social.identify(c, m.key);
    c.localPid = c.pid;
    const account = accounts ? accounts.restoreSession(c, m.account_token) : null;
    const inboxFields = inbox ? inbox.welcomeFields(c, m.platform) : {};
    send(c, { t: "welcome", id: c.id, tag: c.tag, protocol: PROTOCOL, max_players: MAX_PLAYERS, quick_count: QUICK_CHAT_COUNT,
      profile: social.profile(c), cfg: config.current(), cfg_updated: config.updated(),
      account: account ? { email: account.email, admin: Boolean(account.admin) } : null, account_profile: account ? account.profile : null,
      account_profile_revision: account ? account.profileRevision : 0,
      buy: payments ? payments.mode : "",      // the Supporter Pack: "on", "test" (admins only) or ""
      crate: 1,                // this server has the Mystery Crate (crate_info, crate_open)
      profile_api: 3,          // 2: profile_get / profile_save; 3: + the server wallet (economy.js)
      maps: maps && canPlayLiveMaps(c) ? maps.published() : [],
      ...(catalog && canUseLiveAssets(c) ? { catalog_rev: catalog.revision() } : {}),
      ...inboxFields });         // inbox_unread and popups, for games with "inbox1"
  },

  create(c, m) {
    if (rooms.size >= MAX_ROOMS) return error(c, "busy", "The server is busy right now. Try again in a minute.");
    const code = newCode();
    if (!code) return error(c, "busy", "Couldn't make a room code. Try again.");
    const room = { code, host: c.id, players: [], started: false, settings: { ...DEFAULT_SETTINGS }, history: [], banned: new Set(), created: Date.now() };
    applySettings(room, m.settings || {});
    if (!canPlayRoomMap(room, c)) room.settings.level = DEFAULT_SETTINGS.level;
    if (m.settings && m.settings.pack_only) {
      room.pack = social.packRoomFor(c);
      if (!room.pack) return error(c, "no_pack", "Join a Pack first to make a Pack-only game.");
      room.settings.specials = false;   // Pack games always count for the Pack Heist
    }
    rooms.set(code, room);
    log(`room ${code} opened by ${c.tag}`);
    joinRoom(c, room);
  },

  join(c, m) {
    const code = String(m.code || "").toUpperCase().replace(/[^A-Z]/g, "");
    const room = rooms.get(code);
    if (!room) return error(c, "no_room", `No game with code ${code || "(blank)"}. Check the letters with your friend.`);
    joinRoom(c, room);
  },

  // Player Profile pop-up: by player id (leaderboards, Packs) or room id (lobby).
  profile_public(c, m) {
    if (!profileViews) return;
    const now = Date.now();
    c.publicAsks = (c.publicAsks || []).filter((t) => now - t < 10000);
    if (c.publicAsks.length >= 8) return error(c, "profile_rate", "Slow down a little, then try again.");
    c.publicAsks.push(now);
    let pid = typeof m.pid === "string" && PID_PATTERN.test(m.pid) ? m.pid : "";
    const id = Number.isInteger(m.id) ? m.id : 0;
    if (!pid && id) {
      const other = clients.get(id);
      pid = other && typeof other.pid === "string" ? other.pid : "";
    }
    const profile = pid ? profileViews.publicView(pid) : null;
    if (!profile) return send(c, { t: "profile_public", ok: false, id, pid, text: "That player's profile isn't available." });
    send(c, { t: "profile_public", ok: true, id, pid, profile });
  },

  list(c) {
    const out = [];
    for (const r of rooms.values()) {
      if (r.started || r.players.length >= MAX_PLAYERS) continue;
      const mine = r.pack && social.canJoinPackRoom(c, r);
      if (!mine && (!r.settings.public || r.pack)) continue;
      const h = clients.get(r.host);
      out.push({ code: r.code, host: h ? h.tag : "?", players: r.players.length, max: MAX_PLAYERS, mode: r.settings.mode, level: r.settings.level,
        pack: r.pack ? social.packTagOf(r.pack) : "" });
      if (out.length >= 30) break;
    }
    send(c, { t: "list", rooms: out });
  },

  leave(c) {
    leaveRoom(c);
    send(c, { t: "left" });
  },

  pet(c, m) {
    if (!Number.isInteger(m.species)) return;
    c.species = m.species;
    const room = rooms.get(c.room);
    if (room) pushRoom(room);
  },

  ready(c, m) {
    const room = rooms.get(c.room);
    if (!room || room.started) return;
    c.ready = !!m.ready;
    pushRoom(room);
  },

  settings(c, m) {
    const room = rooms.get(c.room);
    if (!room || room.host !== c.id || room.started) return;
    const previousLevel = room.settings.level;
    applySettings(room, m.settings || {});
    if (room.pack) room.settings.specials = false;
    if (room.settings.level !== previousLevel && liveMapOf(room)) {
      const old = room.players.map((id) => clients.get(id)).filter((p) => p && !canPlayRoomMap(room, p));
      if (old.length) {
        room.settings.level = previousLevel;
        error(c, "map_update", `${old.map((p) => p.tag).join(", ")} must update the game to play live maps.`);
      }
    }
    // Changing the match un-readies everyone so nobody starts something they didn't agree to.
    for (const id of room.players) if (id !== room.host) clients.get(id).ready = false;
    pushRoom(room);
  },

  start(c) {
    const room = rooms.get(c.room);
    if (!room || room.host !== c.id || room.started) return;
    if (room.players.length < 2) return error(c, "alone", "You need at least one other player to start an online game.");
    const waiting = room.players.map((id) => clients.get(id)).filter((p) => p.id !== room.host && !p.ready);
    if (waiting.length) return error(c, "not_ready", `Waiting for ${waiting.map((p) => p.tag).join(", ")} to press Ready.`);
    if (!BUILTIN_LEVELS.includes(room.settings.level)) {
      if (!liveMapOf(room)) return error(c, "map_gone", "That live map isn't available any more. Pick another map.");
      const key = mapKey(room);
      const missing = room.players.map((id) => clients.get(id)).filter((p) => p.haveMap !== key);
      if (missing.length) return error(c, "map_loading", `Waiting for ${missing.map((p) => p.tag).join(", ")} to download the map.`);
    }
    room.started = true;
    room.startedAt = Date.now();
    room.startPlayers = [...room.players];
    const seed = Math.floor(Math.random() * 2 ** 31);
    broadcast(room, { t: "started", seed, host: room.host, settings: room.settings, players: room.players.map((id) => publicPlayer(clients.get(id))),
      turf: social.turf()[room.settings.level] || null });
    systemChat(room, "The night shift begins!");
    pushRoom(room);
    log(`room ${room.code} started (${room.players.length} players, ${room.settings.mode}/${room.settings.level})`);
  },

  // The host says the match is over: everyone goes back to the room.
  end(c, m) {
    const room = rooms.get(c.room);
    if (!room || room.host !== c.id || !room.started) return;
    room.started = false;
    for (const id of room.players) clients.get(id).ready = false;
    broadcast(room, { t: "match_over", reason: "finished", result: m.result || null });
    const finishers = (room.startPlayers || []).map((id) => clients.get(id)).filter((p) => p && p.room === room.code);
    social.awardMatch(room, m.result, finishers);
    payMatchBolts(room, m.result, finishers);
    pushRoom(room);
  },

  chat(c, m) {
    const room = rooms.get(c.room);
    if (!room) return;
    const now = Date.now();
    c.chatTimes = c.chatTimes.filter((t) => now - t < 10000);
    if (c.chatTimes.length >= 5 || now - (c.chatTimes[c.chatTimes.length - 1] || 0) < 700) {
      return error(c, "slow", "Slow down a little.");
    }
    if (now < c.mutedUntil) return error(c, "muted", "Chat is paused for you for a moment.");
    c.chatTimes.push(now);
    const team = m.team === "hiders" || m.team === "catchers" ? m.team : "";
    let msg;
    if (Number.isInteger(m.quick) && m.quick >= 0 && m.quick < QUICK_CHAT_COUNT) {
      msg = { t: "chat", from: c.id, tag: c.tag, quick: m.quick, team, at: now };
    } else {
      const text = cleanText(String(m.text || "").slice(0, CHAT_MAX));
      if (!text) return;
      // Someone typing lots of starred-out words gets a short time-out.
      if ((text.match(/\*{3,}/g) || []).length >= 2) c.mutedUntil = now + 30000;
      msg = { t: "chat", from: c.id, tag: c.tag, text, team, at: now };
    }
    // Team chat during a match goes only to players the host says are on
    // that team (the host keeps the server's team list up to date).
    if (team && room.started && room.teams) {
      remember(room, msg);
      for (const id of room.players) {
        if (room.teams[id] === team || id === c.id) send(clients.get(id), msg);
      }
      return;
    }
    remember(room, msg);
    broadcast(room, msg);
  },

  // Host keeps the server told who is on which side (for team chat).
  teams(c, m) {
    const room = rooms.get(c.room);
    if (!room || room.host !== c.id) return;
    room.teams = {};
    for (const [id, team] of Object.entries(m.teams || {})) {
      if (team === "hiders" || team === "catchers") room.teams[Number(id)] = team;
    }
  },

  report(c, m) {
    // A few reports a minute: each one is a line in reports.log on the server's disk.
    const now = Date.now();
    c.reportTimes = (c.reportTimes || []).filter((t) => now - t < 60000);
    if (c.reportTimes.length >= 3) return error(c, "slow", "Thanks, we already have your reports. Try again in a minute.");
    c.reportTimes.push(now);
    const room = rooms.get(c.room);
    const target = clients.get(m.id);
    const line = JSON.stringify({
      at: new Date().toISOString(),
      by: c.tag,
      against: target ? target.tag : String(m.id).slice(0, 20),
      room: room ? room.code : null,
      chat: room ? room.history.slice(-15) : [],
    });
    fs.appendFile(REPORT_FILE, line + "\n", () => {});
    send(c, { t: "reported" });
    log(`report by ${c.tag} against ${target ? target.tag : String(m.id).slice(0, 20)}`);
  },

  // Host only: remove a player from the room (and keep them out of this room).
  kick(c, m) {
    const room = rooms.get(c.room);
    const target = clients.get(m.id);
    if (!room || room.host !== c.id || !target || target.room !== room.code || target.id === c.id) return;
    room.banned.add(target.ip);
    leaveRoom(target, "left");
    send(target, { t: "kicked" });
  },

  // Game traffic once a match runs. to = player id, or 0 = everyone else.
  relay(c, m, raw) {
    const room = rooms.get(c.room);
    if (!room || !room.started) return;
    if (raw.length > RELAY_MAX_BYTES) return;
    const out = JSON.stringify({ t: "relay", from: c.id, d: m.d });
    if (m.to) {
      const target = clients.get(m.to);
      if (target && target.room === room.code && target.ws.readyState === 1) target.ws.send(out);
      return;
    }
    for (const id of room.players) {
      if (id === c.id) continue;
      const p = clients.get(id);
      if (p && p.ws.readyState === 1) p.ws.send(out);
    }
  },

  ping(c, m) {
    send(c, { t: "pong", at: m.at });
  },

  // The game has downloaded (and built) a live map: "<id>@<version>".
  have_map(c, m) {
    const key = `${String(m.id || "").slice(0, 40)}@${String(m.version || "").slice(0, 20)}`;
    if (c.haveMap === key) return;
    c.haveMap = key;
    const room = rooms.get(c.room);
    if (room) pushRoom(room);
  },
};

function applySettings(room, s) {
  for (const [k, v] of Object.entries(s)) {
    if (SETTING_RULES[k] && SETTING_RULES[k](v)) room.settings[k] = v;
  }
}

// ------------------------------------------------------ admin sprite editor --
// /api/admin/sprites            GET list
// /api/admin/sprites/<id>       GET sheet, PUT save {name, frames, fps, texture_path, image?}, DELETE
// /api/admin/sprites/<id>/image GET the PNG
// Only a signed-in admin account (ADMIN_ACCOUNT_IDS) may use them.

async function handleSpriteApi(req, res, pathname) {
  if (!accounts || !sprites) return accountApiError(res, 503, "The sprite editor is unavailable.");
  const session = adminSession(req, res);
  if (!session) return;
  const parts = pathname.slice("/api/admin/sprites".length).split("/").filter(Boolean);
  if (parts.length > 2 || (parts.length === 2 && parts[1] !== "image")) return accountApiError(res, 404, "Not found.");
  const id = parts[0] || "";
  if (id && !SPRITE_ID_PATTERN.test(id)) return accountApiError(res, 404, "Not found.");
  const who = session.email;

  if (!id) {
    if (req.method !== "GET") return accountApiError(res, 405, "Use GET.");
    return jsonResponse(res, 200, { sheets: sprites.list() });
  }
  if (parts[1] === "image") {
    if (req.method !== "GET") return accountApiError(res, 405, "Use GET.");
    const png = sprites.image(id);
    if (!png) return accountApiError(res, 404, "This sheet has no picture.");
    res.writeHead(200, {
      "content-type": "image/png", "content-length": png.length, "cache-control": "no-store",
      "x-content-type-options": "nosniff", "content-disposition": `inline; filename="${id}.png"`,
    });
    res.end(png);
    return;
  }
  if (req.method === "GET") {
    const sheet = sprites.get(id);
    return sheet ? jsonResponse(res, 200, { sheet }) : accountApiError(res, 404, "That sheet doesn't exist.");
  }
  if (req.method !== "PUT" && req.method !== "DELETE") return accountApiError(res, 405, "Use GET, PUT or DELETE.");
  if (!sameOriginRequest(req)) return originMismatch(res, req);
  if (req.method === "DELETE") {
    const result = await sprites.remove(id, who);
    return result.ok ? jsonResponse(res, 200, { ok: true }) : accountApiError(res, 404, result.message);
  }
  let body;
  try {
    body = await readJsonBody(req, SPRITE_BODY_LIMIT);
  } catch (e) {
    return accountApiError(res, e.statusCode || 400,
      e.statusCode === 413 ? "The picture is too big (2 MB at most)." : "Send a valid JSON request.");
  }
  const result = await sprites.save(id, body, who);
  return result.ok ? jsonResponse(res, 200, { sheet: result.sheet }) : accountApiError(res, 400, result.message);
}

// ----------------------------------------------------- admin profile viewer --
// /api/admin/profiles?q=<text>&page=<n>   GET search players (tag, username, email, id)
// /api/admin/profiles/<pid>               GET everything about one player
// Only a signed-in admin account (ADMIN_ACCOUNT_IDS) may use them. Read-only:
// the Profile Viewer saves edits through /api/admin/panel {action: "admin_profile_edit"}.

async function handleProfilesApi(req, res, pathname, query) {
  if (!accounts || !profileViews) return accountApiError(res, 503, "The profile viewer is unavailable.");
  const session = adminSession(req, res);
  if (!session) return;
  if (req.method !== "GET") return accountApiError(res, 405, "Use GET.");
  const parts = pathname.slice("/api/admin/profiles".length).split("/").filter(Boolean);
  if (parts.length > 1) return accountApiError(res, 404, "Not found.");
  if (!parts.length) {
    return jsonResponse(res, 200, profileViews.adminList(query.get("q") || "", Number(query.get("page")) || 0),
      { "cache-control": "no-store" });
  }
  const detail = PID_PATTERN.test(parts[0]) ? profileViews.adminDetail(parts[0]) : null;
  if (!detail) return accountApiError(res, 404, "No player with that id.");
  log(`admin ${session.email} viewed profile ${parts[0]}`);
  return jsonResponse(res, 200, detail, { "cache-control": "no-store" });
}

// ------------------------------------------------------ admin control panel --
// The website version of the game's hidden admin panel (website/admin/panel.html).
// /api/admin/panel   GET  settings rows, current values and recent gift codes
//                    POST {action, ...} runs one of the game's admin messages
// The actions are the same handlers the game uses over the WebSocket, run for
// the signed-in admin account, so the rules (limits, self-protection) match.
// Only a signed-in admin account (ADMIN_ACCOUNT_IDS or made admin) may use it.

const PANEL_ACTIONS = new Set([
  "admin_list", "admin_make", "admin_supporter_make", "admin_supporter_list", "admin_purchases", "admin_crates", "admin_cfg",
  "admin_user_list", "admin_user_get", "admin_user_update",
  "admin_user_suspend", "admin_user_set_admin", "admin_user_delete",
  "admin_profile_edit",
  "msg_send", "msg_list", "msg_withdraw", "msg_test", "msg_welcome",
]);
const PANEL_BODY_LIMIT = 256 * 1024;
const PAYSTACK_BODY_LIMIT = 256 * 1024;

async function runPanelAction(session, action, body) {
  const out = [];
  const fake = {
    id: 0, tag: `web:${session.email}`, admin: true, accountAdmin: true, hello: false,
    account: session.key, pid: session.pid, localPid: session.pid, ip: "web", secure: true, caps: [],
    ws: { readyState: 1, send: (s) => { try { out.push(JSON.parse(s)); } catch { /* ignore */ } } },
  };
  await handlers[action](fake, body || {});
  const err = out.find((m) => m.t === "error");
  // admin_cfg answers by broadcasting to connected games; the web page isn't one.
  if (!err && action === "admin_cfg" && !out.some((m) => m.t === "cfg")) {
    out.push({ t: "cfg", values: config.current(), updated: config.updated() });
  }
  return { ok: !err, error: err ? err.text : "", messages: out };
}

async function handlePanelApi(req, res, pathname) {
  if (!accounts || !config) return accountApiError(res, 503, "The admin panel is unavailable.");
  const session = adminSession(req, res);
  if (!session) return;
  if (pathname !== "/api/admin/panel") return accountApiError(res, 404, "Not found.");
  if (req.method === "GET") {
    const codes = await runPanelAction(session, "admin_list", {});
    const list = codes.messages.find((m) => m.t === "admin");
    return jsonResponse(res, 200, {
      groups: CFG_GROUPS, text_defaults: CFG_TEXT_DEFAULTS,
      values: config.current(), updated: config.updated(),
      codes: list ? list.codes : [], me: { email: session.email, pid: session.pid },
    }, { "cache-control": "no-store" });
  }
  if (req.method !== "POST") return accountApiError(res, 405, "Use GET or POST.");
  if (!sameOriginRequest(req)) return originMismatch(res, req);
  let body;
  try {
    body = await readJsonBody(req, PANEL_BODY_LIMIT);
  } catch (e) {
    return accountApiError(res, e.statusCode || 400, e.statusCode === 413 ? "That request is too big." : "Send a valid JSON request.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return accountApiError(res, 400, "Send a valid JSON request.");
  const action = String(body.action || "");
  if (!PANEL_ACTIONS.has(action) || typeof handlers[action] !== "function") {
    return accountApiError(res, 400, "Unknown admin action.");
  }
  const msg = Object.assign({}, body, { t: action });
  delete msg.action;
  const result = await runPanelAction(session, action, msg);
  log(`admin ${session.email} used the website panel: ${action}${result.ok ? "" : " (refused)"}`);
  return jsonResponse(res, result.ok ? 200 : 400, result, { "cache-control": "no-store" });
}

// --------------------------------------------------------- admin map editor --
// /api/admin/maps                      GET list + templates + catalog
// /api/admin/maps/templates/<id>       GET a built-in map to start from
// /api/admin/maps/<id>                 GET draft, PUT save draft, DELETE
// /api/admin/maps/<id>/publish         POST (players get the current draft)
// /api/admin/maps/<id>/unpublish       POST
// Public, for the game: GET /maps and GET /maps/<id>.json (published maps only).

async function handleMapApi(req, res, pathname) {
  if (!accounts || !maps) return accountApiError(res, 503, "The map editor is unavailable.");
  const session = adminSession(req, res);
  if (!session) return;
  const parts = pathname.slice("/api/admin/maps".length).split("/").filter(Boolean);
  const who = session.email;

  if (parts.length === 0) {
    if (req.method !== "GET") return accountApiError(res, 405, "Use GET.");
    return jsonResponse(res, 200, { maps: maps.list(), templates: maps.templates(), catalog: maps.catalog() });
  }
  if (parts[0] === "templates" && parts.length === 2) {
    if (req.method !== "GET") return accountApiError(res, 405, "Use GET.");
    const map = maps.template(parts[1]);
    return map ? jsonResponse(res, 200, { map }) : accountApiError(res, 404, "No built-in map with that id.");
  }
  const id = parts[0];
  if (!MAP_ID_PATTERN.test(id) || parts.length > 2) return accountApiError(res, 404, "Not found.");
  if (parts.length === 2) {
    if (parts[1] !== "publish" && parts[1] !== "unpublish") return accountApiError(res, 404, "Not found.");
    if (req.method !== "POST") return accountApiError(res, 405, "Use POST.");
    if (!sameOriginRequest(req)) return originMismatch(res, req);
    const result = await maps.publish(id, who, parts[1] === "publish");
    if (result.ok && parts[1] === "publish") broadcastMaps();
    return result.ok ? jsonResponse(res, 200, { map: result.map }) : accountApiError(res, result.status || 404, result.message);
  }
  if (req.method === "GET") {
    const map = maps.get(id);
    return map ? jsonResponse(res, 200, { map }) : accountApiError(res, 404, "That map doesn't exist.");
  }
  if (req.method !== "PUT" && req.method !== "DELETE") return accountApiError(res, 405, "Use GET, PUT or DELETE.");
  if (!sameOriginRequest(req)) return originMismatch(res, req);
  if (req.method === "DELETE") {
    const result = await maps.remove(id, who);
    return result.ok ? jsonResponse(res, 200, { ok: true }) : accountApiError(res, 404, result.message);
  }
  let body;
  try {
    body = await readJsonBody(req, MAP_BODY_LIMIT);
  } catch (e) {
    return accountApiError(res, e.statusCode || 400, e.statusCode === 413 ? "The map is too big." : "Send a valid JSON request.");
  }
  const result = await maps.save(id, body, who);
  return result.ok ? jsonResponse(res, 200, { map: result.map }) : accountApiError(res, 400, result.message);
}

// Tells connected games that the published maps changed, so they fetch them.
function broadcastMaps() {
  const list = maps.published();
  for (const c of clients.values()) {
    if (c.hello && canPlayLiveMaps(c)) send(c, { t: "maps", maps: list });
  }
}

function handlePublicMaps(req, res, requestPath) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" });
    res.end();
    return;
  }
  if (requestPath === "/maps") return jsonResponse(res, 200, { maps: maps ? maps.published() : [] });
  const match = /^\/maps\/([a-z0-9][a-z0-9_-]{0,39})\.json$/.exec(requestPath);
  const live = match && maps ? maps.publishedMap(match[1]) : null;
  if (!live) return jsonResponse(res, 404, { error: "No published map with that id." });
  return jsonResponse(res, 200, live);
}

// ------------------------------------------------------ Live Asset Studio --
// /api/admin/catalog                       GET all items (draft, published, retired) + revision
// /api/admin/catalog/draft                 POST save a draft {id, category, name, config, image?}
// /api/admin/catalog/<id>/approve          POST draft -> published (catalog_rev + 1, games told)
// /api/admin/catalog/<id>/retire           POST published -> retired (catalog_rev + 1, games told)
// /api/admin/catalog/<id>/discard          POST throw away a pending draft
// /api/admin/catalog/png/<sha256>.png      GET any picture, drafts too
// Only a signed-in admin account (ADMIN_ACCOUNT_IDS) may use them.
// Public, for the game: /api/catalog/delta?since=<rev>, /api/catalog/item/<id>,
// /api/catalog/png/<sha256>.png (published and retired pictures only, cached forever).

function sendPng(res, req, png, immutable) {
  res.writeHead(200, {
    "content-type": "image/png", "content-length": png.length, "x-content-type-options": "nosniff",
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-store",
  });
  res.end(req.method === "HEAD" ? undefined : png);
}

async function handleCatalogAdminApi(req, res, pathname) {
  if (!accounts || !catalog) return accountApiError(res, 503, "The Live Asset Studio is unavailable.");
  const session = adminSession(req, res);
  if (!session) return;
  const parts = pathname.slice("/api/admin/catalog".length).split("/").filter(Boolean);
  const who = session.email;

  if (parts.length === 0) {
    if (req.method !== "GET") return accountApiError(res, 405, "Use GET.");
    return jsonResponse(res, 200, catalog.list());
  }
  if (parts[0] === "png" && parts.length === 2) {
    if (req.method !== "GET" && req.method !== "HEAD") return accountApiError(res, 405, "Use GET.");
    const png = catalog.png(parts[1].replace(/\.png$/, ""), { admin: true });
    return png ? sendPng(res, req, png, false) : accountApiError(res, 404, "No picture with that id.");
  }
  if (req.method !== "POST") return accountApiError(res, 405, "Use POST.");
  if (!sameOriginRequest(req)) return originMismatch(res, req);
  let result;
  if (parts[0] === "draft" && parts.length === 1) {
    let body;
    try {
      body = await readJsonBody(req, CATALOG_BODY_LIMIT);
    } catch (e) {
      return accountApiError(res, e.statusCode || 400,
        e.statusCode === 413 ? "The picture is too big (250 KB at most)." : "Send a valid JSON request.");
    }
    result = await catalog.saveDraft(body, who);
    return result.ok ? jsonResponse(res, 200, { item: result.item }) : accountApiError(res, result.status, result.message);
  }
  const action = parts[1];
  if (parts.length !== 2 || !CATALOG_ID_PATTERN.test(parts[0]) || !["approve", "retire", "discard"].includes(action)) {
    return accountApiError(res, 404, "Not found.");
  }
  result = await catalog[action](parts[0], who);
  if (!result.ok) return accountApiError(res, result.status, result.message);
  if (action !== "discard") broadcastCatalog();
  return jsonResponse(res, 200, { item: result.item, revision: catalog.revision() });
}

// Tells connected games the catalog changed; they fetch the delta themselves.
function broadcastCatalog() {
  const msg = { t: "catalog_bump", revision: catalog.revision() };
  for (const c of clients.values()) {
    if (c.hello && canUseLiveAssets(c)) send(c, msg);
  }
}

// The Supporter Pack's hat: added to the live catalog with the first supporter codes
// (code only, not in the shop), so games get it without an update. It sits like the Royal Crown.
async function ensureFounderCrown() {
  if (catalog.wardrobe(SUPPORTER_HAT)) return true;
  try {
    if (!catalog.get(SUPPORTER_HAT)) {
      const png = fs.readFileSync(path.join(SITE_DIR, "img", "founder_crown.png"));
      const saved = await catalog.saveDraft({ id: SUPPORTER_HAT, category: "wardrobe", name: "Founder Crown",
        image: `data:image/png;base64,${png.toString("base64")}`,
        config: { slot: "hat", price_bolts: 0, fit: { default: { x: 0, y: -6.7, scale: 0.93 } }, reward: { unlock_type: "code_only" } } }, "server");
      if (!saved.ok) throw new Error(saved.message);
    }
    const live = await catalog.approve(SUPPORTER_HAT, "server");
    if (!live.ok) throw new Error(live.message);
    broadcastCatalog();
    return true;
  } catch (e) {
    log("supporter: couldn't add the Founder Crown:", e.message);
    return false;
  }
}

function handlePublicCatalog(req, res, requestPath, query) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" });
    res.end();
    return;
  }
  if (!catalog) return jsonResponse(res, 503, { error: "The catalog is unavailable." });
  if (requestPath === "/api/catalog/delta") {
    const since = /^\d{1,9}$/.test(query.get("since") || "") ? Number(query.get("since")) : 0;
    return jsonResponse(res, 200, catalog.delta(since));
  }
  let match = /^\/api\/catalog\/item\/([a-z0-9][a-z0-9_-]{0,39})$/.exec(requestPath);
  if (match) {
    const item = catalog.item(match[1]);
    return item ? jsonResponse(res, 200, { item }) : jsonResponse(res, 404, { error: "No item with that id." });
  }
  match = /^\/api\/catalog\/png\/([a-f0-9]{64})\.png$/.exec(requestPath);
  const png = match ? catalog.png(match[1]) : null;
  if (!png) return jsonResponse(res, 404, { error: "Not found." });
  return sendPng(res, req, png, true);
}

// ------------------------------------------------------------------ server --

// Admin and account APIs: [path prefix, handler, name for the log]. First match wins.
const API_ROUTES = [
  ["/api/admin/maps", handleMapApi, "map"],
  ["/api/admin/profiles", handleProfilesApi, "profile"],
  ["/api/admin/panel", handlePanelApi, "admin panel"],
  ["/api/admin/catalog", handleCatalogAdminApi, "catalog admin"],
  ["/api/admin/sprites", handleSpriteApi, "sprite"],
];

function under(requestPath, prefix) {
  return requestPath === prefix || requestPath.startsWith(prefix + "/");
}

function runApi(handler, name, req, res, requestPath) {
  Promise.resolve().then(() => handler(req, res, requestPath, new URL(req.url, "http://localhost").searchParams)).catch((e) => {
    log(`${name} HTTP handler error:`, e && e.message ? e.message : "unknown_error");
    if (!res.headersSent) accountApiError(res, 500, "The request could not be completed. Please try again.");
    else res.destroy();
  });
}

// Paystack's payment notices. The signature covers the exact bytes, so the body is read raw.
function handlePaystackWebhook(req, res) {
  if (req.method !== "POST") return accountApiError(res, 405, "Use POST.");
  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size <= PAYSTACK_BODY_LIMIT) chunks.push(chunk);
  });
  req.on("error", () => res.destroy());
  req.on("end", async () => {
    if (size > PAYSTACK_BODY_LIMIT) return accountApiError(res, 413, "That request is too big.");
    const status = payments ? await payments.webhook(Buffer.concat(chunks), req.headers["x-paystack-signature"]).catch(() => 500) : 503;
    jsonResponse(res, status, { ok: status === 200 });
  });
}

const server = http.createServer((req, res) => {
  const requestPath = (req.url || "").split("?")[0].replace(/\/+$/, "");
  const route = API_ROUTES.find(([prefix]) => under(requestPath, prefix));
  if (route) return runApi(route[1], route[2], req, res, requestPath);
  if (under(requestPath, "/maps")) return handlePublicMaps(req, res, requestPath);
  if (requestPath.startsWith("/api/catalog/")) {
    return handlePublicCatalog(req, res, requestPath, new URL(req.url, "http://localhost").searchParams);
  }
  if (requestPath === "/api/paystack/webhook") return handlePaystackWebhook(req, res);
  if (requestPath.startsWith("/api/")) return runApi(handleAccountApi, "account", req, res, requestPath);
  if (req.method === "GET" && requestPath === "/status") {
    const online = [...clients.values()].filter((client) => client.hello).length;
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ online }));
    return;
  }
  // The game downloads the live game settings here when it starts (GameConfig).
  if (requestPath === "/config") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ values: config ? config.current() : {}, updated: config ? config.updated() : "" }));
    return;
  }
  // Auto-updates: the manifest the game checks at launch, and the installers.
  // Returns false for every other path, so the website below is unaffected.
  if (updates(req, res)) {
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" });
    res.end();
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url || "/", "http://localhost").pathname);
  } catch {
    res.writeHead(400);
    res.end("Bad request");
    return;
  }
  if (pathname === "/") pathname = "/index.html";
  const file = path.resolve(SITE_DIR, `.${pathname}`);
  const relative = path.relative(SITE_DIR, file);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "content-type": CONTENT_TYPES[path.extname(file).toLowerCase()] || "application/octet-stream",
      "content-length": stat.size,
      "cache-control": "no-cache",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(file);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

wss.on("connection", (ws, req) => {
  if (clients.size >= MAX_CLIENTS) {
    ws.close(1013, "busy");
    return;
  }
  const c = { id: nextId++, ws, ip: requestIp(req), secure: requestIsSecure(req), tag: null, species: 0, ready: false, room: null, hello: false, chatTimes: [], mutedUntil: 0, alive: true, msgCount: 0, msgWindow: Date.now() };
  clients.set(c.id, c);

  ws.on("pong", () => (c.alive = true));
  ws.on("message", (data) => {
    // Flood guard: 120 messages a second is far more than the game sends.
    const now = Date.now();
    if (now - c.msgWindow > 1000) {
      c.msgWindow = now;
      c.msgCount = 0;
    }
    if (++c.msgCount > 120) return;
    const raw = data.toString();
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (!m || typeof m.t !== "string" || !handlers[m.t]) return;
    if (!c.hello && m.t !== "hello" && m.t !== "ping") return error(c, "hello_first", "Say hello first.");
    try {
      const result = handlers[m.t](c, m, raw);
      if (result && typeof result.then === "function") {
        result.catch((e) => {
          log("async handler error", m.t, e && e.message ? e.message : "unknown_error");
          error(c, "server_error", "The request could not be completed. Please try again.");
        });
      }
    } catch (e) {
      log("handler error", m.t, e);
    }
  });
  ws.on("close", () => {
    if (c.room) leaveRoom(c, "dropped");
    clients.delete(c.id);
  });
  ws.on("error", () => {});
});

// Drop connections that stopped answering (closed laptops, lost signal).
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) {
      c.ws.terminate();
      continue;
    }
    c.alive = false;
    try {
      c.ws.ping();
    } catch {}
  }
}, 20000);

async function main() {
  await store.open();
  // Live Asset Studio items; profiles and the wallet ask it about live Wardrobe items.
  catalog = createCatalog({ store, log });
  setLiveWardrobe(catalog.wardrobe);
  // Pack gifts and rewards pay through the account wallet (accounts is made below).
  social = createSocial({ store, clients, send, error, log, cleanText, cleanTag, wallet: {
    pay: (c, bolts, toTag) => (accounts ? accounts.wallet.pay(c, bolts, toTag) : null),
    receive: (pid, bolts, fromTag, reason) => (accounts ? accounts.wallet.receive(pid, bolts, fromTag, reason) : false),
  } });
  Object.assign(handlers, social.handlers);
  Object.assign(handlers, createCodes({ store, send, error, log, playerOf: social.playerOf,
    creditAccount: (c, reward, codeId) => (accounts ? accounts.creditCode(c, reward, codeId) : null),
    creditSupporter: (c, reward, codeId) => accounts.creditSupporter(c, reward, codeId), ensureHat: ensureFounderCrown }).handlers);
  config = createConfig({ store, clients, send, error, log });
  Object.assign(handlers, config.handlers);
  const mailer = { sendMail: sendEmail };
  accounts = createAccounts({
    store, clients, send, error, log, mailer, config,     // config: live prices and odds for the economy
    secret: process.env.ACCOUNT_SECRET || "",
    onPasswordReset(accountKey) {
      for (const client of clients.values()) {
        if (client.account !== accountKey) continue;
        client.account = null;
        client.accountToken = "";
        client.accountExpiresAt = 0;
        client.pid = client.localPid || client.pid;
      }
    },
  });
  Object.assign(handlers, accounts.handlers);
  inbox = createInbox({ store, clients, send, error, log, accounts });
  Object.assign(handlers, inbox.handlers);
  payments = createPayments({ store, clients, send, error, log, accounts, ensureHat: ensureFounderCrown,
    thank: (account, order) => (String(order.product).startsWith("bolts_")
      ? inbox.note(account, "Your bolts are here!", `${order.bolts} bolts are on your account. Thank you for supporting the game! Payment reference: ${order.reference}`)
      : inbox.note(account, "Thanks for supporting the game!",
        "Your Supporter Pack is here: 600 bolts and the Founder Crown are on your account. You'll find the crown in the Wardrobe, under Hats.")) });
  Object.assign(handlers, payments.handlers);
  setInterval(inbox.tick, 10000);
  sprites = createSprites({ store, log });
  maps = createMaps({ store, log, liveProps: () => catalog.props() });
  profileViews = createProfileViews({
    store, social,
    adminIds: parseAdminIds(process.env.ADMIN_ACCOUNT_IDS),
  });
  server.listen(PORT, () => log(`i-Pet Cyber Store 2096 lobby listening on port ${PORT}`));
}

// Save before the host stops or restarts the server.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    await store.flush();
    process.exit(0);
  });
}

// A store that can't load must stop the server (the host restarts it), never
// run it empty: players would be signed out and new data lost.
main().catch((e) => {
  log("server could not start:", e && e.message ? e.message : e);
  process.exit(1);
});
