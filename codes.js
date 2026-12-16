"use strict";
// Gift codes: 12-digit, one-use codes that give bolts, a special item and/or a
// hat. Nigel makes them in the game's hidden admin panel; players type them in
// the Redeem box on their Profile page.
//
// The admin password is never in the game: the game sends what was typed and
// the server compares its hash with the ADMIN_CODE_HASH environment variable
// (the sha256 of "ipet-admin:" + your password). The built-in default hash is
// only a way in while setting up: it stops working once ADMIN_ACCOUNT_IDS names
// an admin account (admin accounts open the panel without any password).
//
// Wrong guesses are limited (8 per 10 minutes per connection and per address),
// so a 12-digit code can't be found by trying them all.

const crypto = require("crypto");
const { NANNY_CELLS } = require("./profile.js");

const BUILTIN_ADMIN_HASH = "011e657bd39861855579066768904194af5cae548e6afd68507c0cc3ea2e093c";

// The password hash in force right now, or "" (password route off).
function adminHash(env = process.env) {
  const own = String(env.ADMIN_CODE_HASH || "").trim().toLowerCase();
  if (/^[a-f0-9]{64}$/.test(own)) return own;
  return String(env.ADMIN_ACCOUNT_IDS || "").trim() ? "" : BUILTIN_ADMIN_HASH;
}
const EXPIRY = { "48h": 48 * 3600e3, "1w": 7 * 24 * 3600e3, "3m": 90 * 24 * 3600e3 };
const MAX_FAILS = 8;
const FAIL_WINDOW_MS = 10 * 60e3;
const MAX_MAKE = 20;          // codes per press
const KEEP_EXPIRED_MS = 30 * 24 * 3600e3;

// What a code gives, checked: bolts 0-10000, item "" / an item id / "random:<rarity>", hat "" / a hat id.
function cleanReward(r) {
  r = r && typeof r === "object" ? r : {};
  const bolts = Math.max(0, Math.min(10000, Math.floor(Number(r.bolts) || 0)));
  let item = typeof r.item === "string" ? r.item : "";
  if (!/^(random:(common|rare|legendary)|[a-z]{2,12})?$/.test(item)) item = "";
  let hat = typeof r.hat === "string" ? r.hat : "";
  if (!/^([a-z0-9][a-z0-9_-]{0,39})?$/.test(hat)) hat = "";   // built-in or Live Asset Studio id
  const note = typeof r.note === "string" ? r.note.replace(/[^\w .,!?'-]/g, "").slice(0, 40) : "";
  const vend = Math.max(0, Math.min(10, Math.floor(Number(r.vend) || 0)));   // one-use vending passes
  const cell = Object.prototype.hasOwnProperty.call(NANNY_CELLS, r.cell) ? r.cell : "";   // one Nanny Bot battery
  return { bolts, item, hat, note, vend, cell };
}

// creditAccount(c, reward, codeId) (optional): pays a signed-in player's account on the server
// and returns what it paid, or null (not signed in: the game adds the reward itself).
function createCodes({ store, send, error, log, playerOf, creditAccount = null }) {
  const fails = new Map();    // "c:<id>" / "ip:<addr>" -> [times]
  if (!/^[a-f0-9]{64}$/i.test(String(process.env.ADMIN_CODE_HASH || "").trim())) {
    log(String(process.env.ADMIN_ACCOUNT_IDS || "").trim()
      ? "codes: admin password off (no ADMIN_CODE_HASH); admin accounts open the panel"
      : "codes: WARNING the built-in admin password is on until ADMIN_ACCOUNT_IDS or ADMIN_CODE_HASH is set");
  }

  function blocked(c) {
    const now = Date.now();
    for (const k of ["c:" + c.id, "ip:" + c.ip]) {
      const list = (fails.get(k) || []).filter((t) => now - t < FAIL_WINDOW_MS);
      fails.set(k, list);
      if (list.length >= MAX_FAILS) return true;
    }
    return false;
  }

  function failed(c) {
    for (const k of ["c:" + c.id, "ip:" + c.ip]) {
      const list = fails.get(k) || [];
      list.push(Date.now());
      fails.set(k, list);
    }
  }

  function hash(text) {
    return crypto.createHash("sha256").update("ipet-admin:" + text).digest("hex");
  }

  function newCode() {
    for (let i = 0; i < 50; i++) {
      let s = String(crypto.randomInt(1, 10));
      for (let j = 0; j < 11; j++) s += String(crypto.randomInt(0, 10));
      if (!store.codes.has(s)) return s;
    }
    return null;
  }

  function view(code) {
    const now = Date.now();
    const status = code.used ? "used" : code.expires < now ? "expired" : "ready";
    return { code: code.code, made: code.made, expires: code.expires, reward: code.reward, status,
      used_by: code.used ? code.used.tag : "", used_at: code.used ? code.used.at : 0 };
  }

  function recent() {
    const now = Date.now();
    for (const code of [...store.codes.values()]) {
      if (code.expires < now - KEEP_EXPIRED_MS) store.dropCode(code.code);
    }
    return [...store.codes.values()].sort((a, b) => b.made - a.made).slice(0, 40).map(view);
  }

  const handlers = {
    // A player types a code. Also how the admin panel is opened: anything that
    // isn't 12 digits is checked as the admin password.
    async redeem(c, m) {
      const text = String(m.code || "").replace(/[\s-]/g, "").slice(0, 40);
      if (blocked(c)) return send(c, { t: "redeem", ok: false, why: "slow", text: "Too many tries. Wait a few minutes." });
      if (!/^\d{12}$/.test(text)) {
        const want = adminHash();
        if (want && text.length >= 6 && crypto.timingSafeEqual(Buffer.from(hash(text)), Buffer.from(want))) {
          c.admin = true;
          log(`admin panel opened by ${c.tag}`);
          return send(c, { t: "admin", ok: true, codes: recent() });
        }
        failed(c);
        return send(c, { t: "redeem", ok: false, why: "bad", text: "That code isn't right. Codes are 12 digits." });
      }
      const code = store.codes.get(text);
      if (!code) {
        failed(c);
        return send(c, { t: "redeem", ok: false, why: "bad", text: "That code isn't right. Check the digits and try again." });
      }
      if (code.used) return send(c, { t: "redeem", ok: false, why: "used", text: "That code has already been used." });
      if (code.expires < Date.now()) return send(c, { t: "redeem", ok: false, why: "expired", text: "That code has expired." });
      const p = playerOf(c);
      const previousUsed = code.used;
      code.used = { pid: p ? p.pid : "", tag: c.tag || "?", at: Date.now() };
      store.touchCode(code);
      if (!await store.flush()) {
        code.used = previousUsed;
        store.touchCode(code);
        return send(c, { t: "redeem", ok: false, why: "storage", text: "The code could not be saved. Please try again." });
      }
      log(`code ${text.slice(0, 4)}… redeemed by ${c.tag}`);
      const credited = creditAccount ? await creditAccount(c, code.reward, text) : null;
      send(c, { t: "redeem", ok: true, reward: code.reward,
        credited: credited ? { bolts: credited.bolts, vend: credited.vend, hat: credited.hat, hat_bolts: credited.hat_bolts,
          cell: credited.cell, cell_bolts: credited.cell_bolts } : null });
    },

    admin_make(c, m) {
      if (!c.admin) return error(c, "admin", "Not allowed.");
      const life = EXPIRY[m.expiry];
      if (!life) return error(c, "admin", "Pick 48 hours, 1 week or 3 months.");
      const n = Math.max(1, Math.min(MAX_MAKE, Math.floor(Number(m.count) || 1)));
      const reward = cleanReward(m.reward);
      const made = [];
      for (let i = 0; i < n; i++) {
        const s = newCode();
        if (!s) break;
        const code = { code: s, made: Date.now(), expires: Date.now() + life, reward, used: null };
        store.codes.set(s, code);
        store.touchCode(code);
        made.push(s);
      }
      log(`admin ${c.tag} made ${made.length} code(s), ${m.expiry}`);
      send(c, { t: "admin", ok: true, made, codes: recent() });
    },

    admin_list(c) {
      if (!c.admin) return error(c, "admin", "Not allowed.");
      send(c, { t: "admin", ok: true, codes: recent() });
    },
  };

  return { handlers, hash };
}

module.exports = { adminHash, cleanReward, createCodes, EXPIRY };
