"use strict";
// Live game settings (Nigel's hidden admin panel → Game Settings).
//
// Only the values Nigel changed are kept, in store.meta.cfg. Games download them
// with GET /config when they start, get them in "welcome" when they connect, and
// get a "cfg" message the moment Nigel saves. The same keys and limits are in
// scripts/game_config.gd in the game: change both together.

const KEYS = {
  "claw.on": [0, 1, "int"], "claw.cost": [0, 100, "int"], "claw.tries": [0, 20, "int"], "claw.win": [0, 100, "num"],
  "arcade.on": [0, 1, "int"], "arcade.cost": [0, 100, "int"], "arcade.tries": [0, 20, "int"],
  "arcade.prize_min": [0, 1000, "int"], "arcade.prize_max": [0, 1000, "int"],
  "slots.on": [0, 1, "int"], "slots.cost": [0, 100, "int"], "slots.pulls": [0, 50, "int"],
  "slots.win": [0, 50, "num"], "slots.jackpot_chance": [0, 10, "num"],
  "slots.p_bone": [0, 10000, "int"], "slots.p_fish": [0, 10000, "int"], "slots.p_bell": [0, 10000, "int"],
  "slots.p_star": [0, 10000, "int"], "slots.p_seven": [0, 10000, "int"], "slots.jackpot": [0, 10000, "int"],
  "vend.on": [0, 1, "int"], "vend.price": [0, 10000, "int"], "vend.protect": [0, 30, "num"], "vend.head_start": [0, 10, "num"],
  "bolts.multiplier": [1, 5, "int"], "bolts.played": [0, 1000, "int"], "bolts.won": [0, 1000, "int"],
  "bolts.finale": [0, 1000, "int"], "bolts.challenge": [0, 1000, "int"], "bolts.bonus": [0, 1000, "int"], "bolts.bonus_price": [0, 5000, "int"],
  "tokens.value": [1, 100, "int"], "tokens.cap": [0, 1000, "int"], "tokens.cap_free": [0, 2000, "int"],
  "bundle.handful.bolts": [1, 100000, "int"], "bundle.handful.price": [1, 10000, "num"],
  "bundle.bag.bolts": [1, 100000, "int"], "bundle.bag.price": [1, 10000, "num"],
  "bundle.crate.bolts": [1, 100000, "int"], "bundle.crate.price": [1, 10000, "num"],
  "bundle.vault.bolts": [1, 100000, "int"], "bundle.vault.price": [1, 10000, "num"],
  "bought.no_bets": [0, 1, "int"],
  "crate.on": [0, 1, "int"], "crate.price": [1, 10000, "int"],
  "crate.common": [0, 100, "num"], "crate.rare": [0, 100, "num"], "crate.epic": [0, 100, "num"],
  "crate.rare_from": [1, 10000, "int"], "crate.epic_from": [1, 10000, "int"],
};

// The admin window's rows (scripts/game_config.gd GROUPS): key, label, default,
// min, max, step, kind ("int", "num", "pct" = shown as %, "bool" = 0/1). The
// website's admin panel (website/admin/panel.html) draws them from here.
const GROUPS = [
  { name: "Claw machine", rows: [
    ["claw.on", "Claw machine on", 1, 0, 1, 1, "bool"],
    ["claw.cost", "Cost per try (bolts)", 2, 0, 100, 1, "int"],
    ["claw.tries", "Tries per match", 3, 0, 20, 1, "int"],
    ["claw.win", "Win chance", 20, 0, 100, 1, "pct"],
  ] },
  { name: "Arcade: Neon Stop", rows: [
    ["arcade.on", "Arcade machine on", 1, 0, 1, 1, "bool"],
    ["arcade.cost", "Cost per try (bolts)", 2, 0, 100, 1, "int"],
    ["arcade.tries", "Tries per match", 3, 0, 20, 1, "int"],
    ["arcade.prize_min", "Smallest prize (bolts)", 8, 0, 1000, 1, "int"],
    ["arcade.prize_max", "Biggest prize (bolts)", 20, 0, 1000, 1, "int"],
  ] },
  { name: "Slot machine: Lucky Paws", rows: [
    ["slots.on", "Slot machine on", 1, 0, 1, 1, "bool"],
    ["slots.cost", "Cost of a 1X pull (bolts)", 5, 0, 100, 1, "int"],
    ["slots.pulls", "Pulls per match", 5, 0, 50, 1, "int"],
    ["slots.win", "Win chance (any 3 of a kind)", 8.5, 0, 50, 0.5, "pct"],
    ["slots.jackpot_chance", "Jackpot chance", 0.5, 0, 10, 0.1, "pct"],
    ["slots.p_bone", "3 bones pay", 15, 0, 10000, 1, "int"],
    ["slots.p_fish", "3 fish pay", 25, 0, 10000, 1, "int"],
    ["slots.p_bell", "3 bells pay", 50, 0, 10000, 1, "int"],
    ["slots.p_star", "3 stars pay", 100, 0, 10000, 1, "int"],
    ["slots.p_seven", "3 sevens pay", 150, 0, 10000, 1, "int"],
    ["slots.jackpot", "Jackpot: 3 golden paws pay", 250, 0, 10000, 1, "int"],
  ] },
  { name: "Vending machine", rows: [
    ["vend.on", "Vending machine on", 1, 0, 1, 1, "bool"],
    ["vend.price", "Price without a code (bolts)", 100, 0, 10000, 5, "int"],
    ["vend.protect", "Protection with a code or pass (s)", 8, 0, 30, 1, "num"],
    ["vend.head_start", "Head start after (s)", 2, 0, 10, 0.5, "num"],
  ] },
  { name: "Bolts", rows: [
    ["bolts.multiplier", "Bolt rewards multiplier (2 = double-bolts event)", 1, 1, 5, 1, "int"],
    ["bolts.played", "For finishing a match", 5, 0, 1000, 1, "int"],
    ["bolts.won", "Extra for winning", 10, 0, 1000, 1, "int"],
    ["bolts.finale", "Extra for surviving the final 30 s", 5, 0, 1000, 1, "int"],
    ["bolts.challenge", "Each daily challenge", 15, 0, 1000, 5, "int"],
    ["bolts.bonus", "Each bonus challenge", 50, 0, 1000, 5, "int"],
    ["bolts.bonus_price", "Bonus slot price (7 days)", 200, 0, 5000, 10, "int"],
    ["tokens.value", "Bolt token worth (bolts)", 10, 1, 100, 1, "int"],
    ["tokens.cap", "Token bolts per match", 50, 0, 1000, 5, "int"],
    ["tokens.cap_free", "Token bolts per match in Free Roam", 100, 0, 2000, 5, "int"],
  ] },
  { name: "Shop: bolt bundles (real money)", rows: [
    ["bundle.handful.bolts", "Handful: bolts", 250, 1, 100000, 1, "int"],
    ["bundle.handful.price", "Handful: price (rand)", 19.99, 1, 10000, 0.01, "num"],
    ["bundle.bag.bolts", "Bag: bolts", 700, 1, 100000, 1, "int"],
    ["bundle.bag.price", "Bag: price (rand)", 49.99, 1, 10000, 0.01, "num"],
    ["bundle.crate.bolts", "Crate: bolts", 1500, 1, 100000, 1, "int"],
    ["bundle.crate.price", "Crate: price (rand)", 99.99, 1, 10000, 0.01, "num"],
    ["bundle.vault.bolts", "Vault: bolts", 3500, 1, 100000, 1, "int"],
    ["bundle.vault.price", "Vault: price (rand)", 199.99, 1, 10000, 0.01, "num"],
    ["bought.no_bets", "Keep bought bolts out of the slots, claw and arcade", 1, 0, 1, 1, "bool"],
  ] },
  { name: "Shop: Mystery Crate", rows: [
    ["crate.on", "Mystery Crate on", 1, 0, 1, 1, "bool"],
    ["crate.price", "Price (bolts)", 150, 1, 10000, 5, "int"],
    ["crate.common", "Common chance", 70, 0, 100, 0.5, "pct"],
    ["crate.rare", "Rare chance", 25, 0, 100, 0.5, "pct"],
    ["crate.epic", "Epic chance", 5, 0, 100, 0.5, "pct"],
    ["crate.rare_from", "Rare: items that cost at least (bolts)", 60, 1, 10000, 5, "int"],
    ["crate.epic_from", "Epic: items that cost at least (bolts)", 100, 1, 10000, 5, "int"],
  ] },
];
// Text settings' defaults (scripts/game_config.gd TEXTS).
const TEXT_DEFAULTS = { "video.url": "https://youtu.be/UhGFwTFarVM", "theme.festive": "none" };

// The festive theme every game shows (scripts/festive.gd THEMES): change both together.
const THEMES = ["none", "christmas", "birthday"];

// Text settings: key -> check. The How to Play video must be a YouTube link;
// the festive theme must be one of THEMES.
const VIDEO_RE = /^https:\/\/(www\.|m\.)?(youtube\.com\/(watch\?v=|shorts\/|embed\/)|youtu\.be\/)[A-Za-z0-9_-]{6,20}([?&][A-Za-z0-9_=&%.-]*)?$/;
const TEXTS = {
  "video.url": (v) => typeof v === "string" && v.length <= 120 && VIDEO_RE.test(v),
  "theme.festive": (v) => typeof v === "string" && THEMES.includes(v),
};

function createConfig({ store, clients, send, error, log }) {
  function current() {
    return store.meta.cfg || {};
  }

  function updated() {
    return store.meta.cfgUpdated || "";
  }

  // Merges a change: known keys only, clamped to their limits; null puts a key back to its default.
  function merge(values) {
    const out = Object.assign({}, current());
    if (!values || typeof values !== "object") return out;
    for (const [k, v] of Object.entries(values)) {
      if (TEXTS[k]) {
        if (v === null) delete out[k];
        else if (TEXTS[k](v)) out[k] = v;
        continue;
      }
      const spec = KEYS[k];
      if (!spec) continue;
      if (v === null) {
        delete out[k];
        continue;
      }
      let x = Number(v);
      if (!Number.isFinite(x)) continue;
      x = Math.max(spec[0], Math.min(spec[1], x));
      out[k] = spec[2] === "int" ? Math.round(x) : Math.round(x * 100) / 100;
    }
    return out;
  }

  const handlers = {
    admin_cfg(c, m) {
      if (!c.admin) return error(c, "admin", "Not allowed.");
      store.meta.cfg = merge(m.values);
      store.meta.cfgUpdated = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
      store.touchMeta();
      log(`admin ${c.tag} saved game settings (${Object.keys(store.meta.cfg).length} changed)`);
      const msg = { t: "cfg", values: current(), updated: updated() };
      for (const other of clients.values()) if (other.hello) send(other, msg);
    },
  };

  return { handlers, current, updated };
}

module.exports = { createConfig, KEYS, TEXTS, GROUPS, TEXT_DEFAULTS, THEMES };
