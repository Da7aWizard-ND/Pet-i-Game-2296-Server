"use strict";
// Admin messages: the in-game inbox, start-up popups and gift messages.
//
// Nigel writes them in the website's admin panel (Messages tab). A message is
// kept once, whoever it's for; each account keeps a small list of what it did
// with each one (read, accepted, declined, deleted, acked = popup closed).
//
//   store.messages     id -> message            (key "i:<id>")
//   store.inboxStates  hashed email -> {message id -> {read, accepted, ...}}   ("is:<key>")
//   store.meta.inbox   {since, welcome}         the automatic welcome message
//
// The welcome message isn't stored per player: every account made after `since`
// simply has one, with whatever text and gift are set now.
//
// Only games that say "inbox1" in hello caps hear about any of this. Guests (no
// account) only get popups for all players; their game remembers the closed ones.

const crypto = require("crypto");
const P = require("./profile");
const { cleanReward } = require("./codes");

const DAY = 24 * 3600e3;
const TITLE_MAX = 60;
const BODY_MAX = 1000;
const KEEP_PER_PLAYER = 50;
const KEEP_DAYS = 90;                  // a message is cleared this long after it goes out
const DEFAULT_DAYS = { note: 30, popup: 30, gift: 14 };
const POPUPS_PER_START = 3;
const ADMIN_LIST_MAX = 100;
const SCHEDULE_MAX_DAYS = 365;
const WELCOME_ID = "welcome";
const WELCOME = {
  on: true, bolts: 50, title: "Welcome to PET-i",
  body: "Thanks for joining i-Pet Cyber Store 2096! Here's a small starter gift. News and gifts from the team arrive in this inbox.",
};

// -1, 0 or 1. "1.16.1 beta" -> 1.16.1
function compareVersions(a, b) {
  const parts = (v) => (String(v).match(/\d+/g) || []).slice(0, 3).map(Number);
  const x = parts(a), y = parts(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1;
  return 0;
}

// Links may only go to our own website.
function linksAllowed(text) {
  return (text.match(/[a-z][a-z0-9+.-]*:\/\/\S*|\bwww\.\S+/gi) || []).every((link) => {
    try {
      const url = new URL(/^www\./i.test(link) ? `https://${link}` : link);
      return url.protocol === "https:" && /^(.+\.)?ipet2096\.com$/.test(url.hostname);
    } catch {
      return false;
    }
  });
}

function cleanLine(value) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim() : "";
}

function cleanBody(value) {
  return typeof value === "string" ? value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim() : "";
}

// Why this title and text can't be sent, or "".
function textProblem(title, body) {
  if (!title || title.length > TITLE_MAX) return `Give the message a title of 1 to ${TITLE_MAX} characters.`;
  if (!body || body.length > BODY_MAX) return `Write a text of 1 to ${BODY_MAX} characters.`;
  if (!linksAllowed(title) || !linksAllowed(body)) return "Links can only go to https://ipet2096.com.";
  return "";
}

function createInbox({ store, clients, send, error, log, accounts, now = () => Date.now() }) {
  if (!store.meta.inbox) {
    store.meta.inbox = { since: now(), welcome: { ...WELCOME } };
    store.touchMeta();
  }
  let lastTick = now();

  // ---------------------------------------------------- who gets what --

  const canInbox = (c) => Boolean(c.hello) && Array.isArray(c.caps) && c.caps.includes("inbox1");
  const statesOf = (account) => store.inboxStates.get(account.emailKey) || {};
  const isLive = (m, t) => !m.withdrawn && m.start <= t && m.end > t;

  function isFor(m, account) {
    if (m.existingOnly && !(account.createdAt <= m.created)) return false;
    switch (m.to.type) {
      case "all": return true;
      case "player": return m.to.key === account.emailKey;
      case "admins": return accounts.isAdminAccount(account);
      case "android": return account.lastPlatform === "Android";
      case "ios": return account.lastPlatform === "iOS";
      case "version": return Boolean(account.lastVersion) && compareVersions(account.lastVersion, m.to.below) < 0;
      default: return false;
    }
  }

  function welcomeFor(account) {
    const { since, welcome } = store.meta.inbox;
    if (!welcome.on || !(account.createdAt >= since)) return null;
    return {
      id: WELCOME_ID, kind: welcome.bolts > 0 ? "gift" : "note", title: welcome.title, body: welcome.body,
      gift: welcome.bolts > 0 ? cleanReward({ bolts: welcome.bolts }) : null,
      created: account.createdAt, start: account.createdAt, end: account.createdAt + KEEP_DAYS * DAY,
    };
  }

  // This account's messages right now, newest first. A player who already opened a
  // group message keeps it when they leave the group (e.g. after updating).
  function visible(account) {
    const t = now();
    const states = statesOf(account);
    const list = [...store.messages.values()].filter((m) => isLive(m, t) && (states[m.id] || isFor(m, account)));
    const welcome = welcomeFor(account);
    if (welcome && isLive(welcome, t)) list.push(welcome);
    return list.filter((m) => !(states[m.id] && states[m.id].deleted))
      .sort((a, b) => b.start - a.start).slice(0, KEEP_PER_PLAYER);
  }

  function view(m, state = {}) {
    return {
      id: m.id, kind: m.kind, title: m.title, body: m.body, at: m.start, end: m.end, read: Boolean(state.read),
      ...(m.kind === "gift" ? { gift: m.gift, status: state.accepted ? "accepted" : state.declined ? "declined" : "" } : {}),
    };
  }

  function unread(account) {
    const states = statesOf(account);
    return visible(account).filter((m) => !(states[m.id] && states[m.id].read)).length;
  }

  function mark(account, id, ...flags) {
    const states = statesOf(account);
    const state = { ...states[id] };
    for (const flag of flags) if (!state[flag]) state[flag] = now();
    states[id] = state;
    store.inboxStates.set(account.emailKey, states);
    store.touchInbox(account.emailKey);
  }

  const isPopup = (m) => m.kind === "popup" || (m.kind === "gift" && m.popup === true);

  // What "welcome" tells a game: the unread count and the popups to show, oldest first.
  // A guest gets every live popup for all players: only the game knows which it closed.
  function welcomeFields(c, platform) {
    const account = accounts.signedInAccount(c);
    if (account) {
      const p = typeof platform === "string" ? platform.replace(/[^A-Za-z0-9 ]/g, "").slice(0, 20) : "";
      if (account.lastVersion !== c.version || account.lastPlatform !== p) {
        account.lastVersion = c.version;
        account.lastPlatform = p;
        store.touchAccount(account);
      }
    }
    if (!canInbox(c)) return {};
    if (!account) {
      const t = now();
      const open = [...store.messages.values()].filter((m) => m.kind === "popup" && m.to.type === "all" && !m.existingOnly && isLive(m, t));
      return { inbox_unread: 0, popups: open.sort((a, b) => a.start - b.start).slice(-KEEP_PER_PLAYER).map((m) => view(m)) };
    }
    const states = statesOf(account);
    const waiting = visible(account).reverse().filter((m) => isPopup(m) && !(states[m.id] && states[m.id].acked));
    return { inbox_unread: unread(account), popups: waiting.slice(0, POPUPS_PER_START).map((m) => view(m, states[m.id])) };
  }

  // Tells online players about a new message, or (no `fresh`) that their inbox changed.
  function push(m, fresh = true) {
    for (const c of clients.values()) {
      const account = canInbox(c) ? accounts.signedInAccount(c) : null;
      if (!account || !(statesOf(account)[m.id] || isFor(m, account))) continue;
      send(c, { t: "inbox_new", unread: unread(account), ...(fresh ? { message: view(m) } : {}) });
    }
  }

  // Every few seconds: scheduled messages go out, old ones are cleared.
  function tick() {
    const t = now();
    const dropped = [];
    for (const m of [...store.messages.values()]) {
      if (m.start > lastTick && m.start <= t && m.start > m.created && !m.withdrawn) push(m);
      if (m.start + KEEP_DAYS * DAY < t) {
        store.dropMessage(m.id);
        dropped.push(m.id);
      }
    }
    lastTick = t;
    if (!dropped.length) return;
    for (const [key, states] of store.inboxStates) {
      const gone = dropped.filter((id) => states[id]);
      for (const id of gone) delete states[id];
      if (gone.length) store.touchInbox(key);
    }
  }

  // ------------------------------------------------------ game messages --

  // The signed-in account and its message `id`; answers the game itself when there's none.
  function open(c, m) {
    const account = accounts.signedInAccount(c);
    if (!account) {
      error(c, "inbox_account", "Sign in to use your inbox.");
      return null;
    }
    const msg = visible(account).find((x) => x.id === m.id);
    if (msg) return { account, msg, state: statesOf(account)[msg.id] || {} };
    send(c, { t: "inbox_done", id: String(m.id || "").slice(0, 40), ok: false, why: "gone", text: "That message is no longer available.", unread: unread(account) });
    return null;
  }

  function done(c, account, id, action, extra = {}) {
    send(c, { t: "inbox_done", id, action, ok: true, ...extra, unread: unread(account) });
  }

  const handlers = {
    inbox_list(c) {
      const account = accounts.signedInAccount(c);
      if (!account) return send(c, { t: "inbox", signed_in: false, messages: [], unread: 0 });
      const states = statesOf(account);
      send(c, { t: "inbox", signed_in: true, messages: visible(account).map((m) => view(m, states[m.id])), unread: unread(account) });
    },

    inbox_read(c, m) {
      const o = open(c, m);
      if (!o) return;
      mark(o.account, o.msg.id, "read");
      done(c, o.account, o.msg.id, "read");
    },

    popup_ack(c, m) {
      const o = accounts.signedInAccount(c) ? open(c, m) : null;      // a guest's game remembers it itself
      if (!o) return;
      mark(o.account, o.msg.id, "read", "acked");
      done(c, o.account, o.msg.id, "ack");
    },

    // The claim is marked before anything waits, so a second Accept (another tap,
    // another device) always finds it taken. If saving fails it's undone.
    async inbox_accept(c, m) {
      const o = open(c, m);
      if (!o) return;
      const { account, msg, state } = o;
      const refuse = (why, text) => done(c, account, msg.id, "accept", { ok: false, why, text });
      if (msg.kind !== "gift") return refuse("bad", "There's no gift in that message.");
      if (state.accepted) return refuse("accepted", "You already accepted this gift.");
      if (state.declined) return refuse("declined", "You declined this gift.");
      mark(account, msg.id, "read", "acked", "accepted");
      const paid = await accounts.creditGift(account, msg.gift, `msg-${msg.id}`);
      if (!paid.ok && !paid.duplicate) {
        statesOf(account)[msg.id] = state;
        store.touchInbox(account.emailKey);
        return refuse("storage", "The gift could not be saved. Please try again.");
      }
      if (paid.duplicate) return refuse("accepted", "You already accepted this gift.");
      log(`inbox: gift ${msg.id} accepted by ${account.pid}`);
      done(c, account, msg.id, "accept", { reward: msg.gift,
        credited: { bolts: paid.bolts, vend: paid.vend, hat: paid.hat, hat_bolts: paid.hat_bolts,
          cell: paid.cell, cell_bolts: paid.cell_bolts } });
    },

    inbox_decline(c, m) {
      const o = open(c, m);
      if (!o) return;
      if (o.msg.kind !== "gift" || o.state.accepted) {
        return done(c, o.account, o.msg.id, "decline", { ok: false, why: "accepted", text: "That gift can't be declined any more." });
      }
      mark(o.account, o.msg.id, "read", "acked", "declined");
      log(`inbox: gift ${o.msg.id} declined by ${o.account.pid}`);
      done(c, o.account, o.msg.id, "decline");
    },

    inbox_delete(c, m) {
      const o = open(c, m);
      if (!o) return;
      if (o.msg.kind === "gift" && !o.state.accepted && !o.state.declined) {
        return done(c, o.account, o.msg.id, "delete", { ok: false, why: "gift", text: "Accept or decline the gift first." });
      }
      mark(o.account, o.msg.id, "read", "acked", "deleted");
      done(c, o.account, o.msg.id, "delete");
    },

    // ---------------------------------------------------- admin panel --

    async msg_send(c, m) {
      if (!adminOnly(c)) return;
      const made = build(c, m, m.to);
      if (made.problem) return error(c, "msg_input", made.problem);
      return deliver(c, made.message);
    },

    // The same message, now, to the admin's own account only.
    async msg_test(c, m) {
      if (!adminOnly(c)) return;
      const made = build(c, { ...m, start: 0, end: 0, existing_only: false }, { type: "player", pid: c.pid });
      if (made.problem) return error(c, "msg_input", made.problem);
      made.message.test = true;
      return deliver(c, made.message);
    },

    msg_list(c) {
      if (adminOnly(c)) sendAdmin(c);
    },

    async msg_withdraw(c, m) {
      if (!adminOnly(c)) return;
      const msg = store.messages.get(String(m.id || ""));
      if (!msg) return error(c, "msg_missing", "That message doesn't exist any more.");
      if (!msg.withdrawn) {
        msg.withdrawn = now();
        store.touchMessage(msg);
        if (!await store.flush()) {
          msg.withdrawn = 0;
          store.touchMessage(msg);
          return error(c, "msg_storage", "The message could not be withdrawn. Please try again.");
        }
        log(`inbox: admin ${c.pid} (${c.tag}) withdrew message ${msg.id}`);
        push(msg, false);
      }
      sendAdmin(c);
    },

    async msg_welcome(c, m) {
      if (!adminOnly(c)) return;
      const title = cleanLine(m.title), body = cleanBody(m.body);
      const problem = textProblem(title, body);
      if (problem) return error(c, "msg_input", problem);
      const before = store.meta.inbox.welcome;
      store.meta.inbox.welcome = { on: m.on === true, title, body, bolts: cleanReward({ bolts: m.bolts }).bolts };
      store.touchMeta();
      if (!await store.flush()) {
        store.meta.inbox.welcome = before;
        store.touchMeta();
        return error(c, "msg_storage", "The welcome message could not be saved. Please try again.");
      }
      log(`inbox: admin ${c.pid} (${c.tag}) changed the welcome message`);
      sendAdmin(c);
    },
  };

  // ------------------------------------------------------------- admin --

  // Admin accounts only: the typed admin password (codes.js) isn't enough here.
  function adminOnly(c) {
    if (c.admin && c.accountAdmin) return true;
    error(c, "admin", "Not allowed.");
    return false;
  }

  function audience(to) {
    const type = to && typeof to === "object" ? to.type : "";
    if (["all", "android", "ios", "admins"].includes(type)) return { to: { type } };
    if (type === "version") {
      const below = String(to.below || "").trim();
      return /^\d{1,3}(\.\d{1,3}){1,2}$/.test(below) ? { to: { type, below } } : { problem: "Type the version like 1.17.0." };
    }
    if (type === "player") {
      const account = [...store.accounts.values()].find((a) => a.pid === to.pid && a.verifiedAt);
      // By account, not player id: the id changes when a website account first plays.
      return account ? { to: { type, key: account.emailKey, pid: account.pid, name: account.username || account.email } }
        : { problem: "Choose a player first." };
    }
    return { problem: "Choose who the message is for." };
  }

  function giftProblem(gift, asked) {
    if (gift.item && !gift.item.startsWith("random:") && !P.SPECIAL_IDS.includes(gift.item)) return "That special item doesn't exist.";
    if (gift.hat !== (asked.hat || "") || (gift.hat && !P.wardrobeSlot(gift.hat))) return "That Wardrobe item doesn't exist.";
    if (gift.cell !== (asked.cell || "")) return "That battery doesn't exist.";
    return gift.bolts || gift.vend || gift.item || gift.hat || gift.cell ? "" : "Put something in the gift first (bolts, a pass, an item, a Wardrobe item or a battery).";
  }

  function build(c, m, wanted) {
    const kind = Object.prototype.hasOwnProperty.call(DEFAULT_DAYS, m.kind) ? m.kind : "";
    if (!kind) return { problem: "Choose message, popup or gift." };
    const title = cleanLine(m.title), body = cleanBody(m.body);
    const wrong = textProblem(title, body);
    if (wrong) return { problem: wrong };
    const { to, problem } = audience(wanted);
    if (problem) return { problem };
    let gift = null;
    if (kind === "gift") {
      const asked = m.gift && typeof m.gift === "object" ? m.gift : {};
      gift = cleanReward(asked);
      const bad = giftProblem(gift, asked);
      if (bad) return { problem: bad };
    }
    const created = now();
    const start = Number(m.start) > created ? Math.floor(Number(m.start)) : created;
    const end = Number(m.end) ? Math.floor(Number(m.end)) : start + DEFAULT_DAYS[kind] * DAY;
    if (start > created + SCHEDULE_MAX_DAYS * DAY) return { problem: "Pick a send time within a year." };
    if (!(end > start) || end > start + KEEP_DAYS * DAY) return { problem: `The end date must be after the send time, and at most ${KEEP_DAYS} days later.` };
    return { message: {
      id: crypto.randomBytes(8).toString("hex"), kind, title, body, to, gift, popup: kind === "gift" && m.popup === true,
      existingOnly: to.type !== "player" && m.existing_only === true, created, start, end, withdrawn: 0, by: String(c.pid || ""),
    } };
  }

  async function deliver(c, message) {
    store.messages.set(message.id, message);
    store.touchMessage(message);
    if (!await store.flush()) {
      store.dropMessage(message.id);
      return error(c, "msg_storage", "The message could not be saved. Please try again.");
    }
    log(`inbox: admin ${message.by} (${c.tag}) sent ${message.test ? "test " : ""}${message.kind} ${message.id} to ${message.to.pid || message.to.type}`
      + `${message.to.below ? ` below ${message.to.below}` : ""}: ${message.title}`);
    if (message.start <= now()) push(message);
    sendAdmin(c, { sent: message.id });
  }

  function sendAdmin(c, extra = {}) {
    const t = now();
    const people = [...store.accounts.values()].filter((a) => a.verifiedAt);
    const messages = [...store.messages.values()].sort((a, b) => b.created - a.created).slice(0, ADMIN_LIST_MAX).map((m) => {
      const n = { sent_to: 0, read: 0, accepted: 0, declined: 0 };
      for (const account of people) {
        const state = statesOf(account)[m.id];
        if (state || isFor(m, account)) n.sent_to++;
        for (const flag of ["read", "accepted", "declined"]) if (state && state[flag]) n[flag]++;
      }
      const { key, ...to } = m.to;         // the account key stays on the server
      return { id: m.id, kind: m.kind, title: m.title, body: m.body, to, gift: m.gift, popup: Boolean(m.popup), existing_only: m.existingOnly,
        test: Boolean(m.test), created: m.created, start: m.start, end: m.end, by: m.by, ...n,
        status: m.withdrawn ? "withdrawn" : m.end <= t ? "expired" : m.start > t ? "scheduled" : "live" };
    });
    send(c, { t: "admin_msgs", messages, welcome: store.meta.inbox.welcome, ...extra });
  }

  // A message from the server itself to one player (payments.js).
  function note(account, title, body) {
    const created = now();
    const message = { id: crypto.randomBytes(8).toString("hex"), kind: "note", title, body,
      to: { type: "player", key: account.emailKey, pid: account.pid, name: account.username || account.email },
      gift: null, popup: false, existingOnly: false, created, start: created, end: created + KEEP_DAYS * DAY, withdrawn: 0, by: "server" };
    store.messages.set(message.id, message);
    store.touchMessage(message);
    push(message);
  }

  return { handlers, welcomeFields, tick, note };
}

module.exports = { createInbox, compareVersions, linksAllowed, KEEP_DAYS, KEEP_PER_PLAYER };
