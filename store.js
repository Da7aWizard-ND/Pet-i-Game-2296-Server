"use strict";
// Saved data for online profiles, accounts, leaderboards and Packs.
//
// Everything lives in memory while the server runs (it's small: one record per
// player and per Pack) and is written out a few seconds after it changes.
//
// Where it's written:
//   * MySQL, when these environment variables are set. GoDaddy Node.js Hosting
//     sets DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD by itself for its
//     managed MySQL (because mysql2 is in package.json). Elsewhere, set those
//     five yourself. No other connection options (no ssl, no URL) are used.
//     One table, made automatically:  ipet_kv (k VARCHAR(80) PRIMARY KEY, v MEDIUMTEXT).
//   * Otherwise a JSON file: DATA_DIR/ipet_data.json (DATA_DIR defaults to ./data).
//     Fine for testing; on hosting that wipes files when you upload a new
//     version, use MySQL so nothing is lost.

const fs = require("fs");
const path = require("path");

const SAVE_DELAY_MS = 5000;

class Store {
  constructor(log) {
    this.log = log || console.log;
    this.players = new Map(); // pid -> player record
    this.packs = new Map();   // pack id -> pack record
    this.codes = new Map();   // 12-digit gift code -> code record (codes.js)
    this.purchases = new Map(); // payment reference -> order (payments.js)
    this.accounts = new Map(); // hashed email -> account record (accounts.js)
    this.sprites = new Map();  // sheet id -> sprite sheet (sprites.js, admin sprite editor)
    this.maps = new Map();     // map id -> {draft, published, version} (maps.js, admin map editor)
    this.messages = new Map();    // message id -> admin message (inbox.js)
    this.inboxStates = new Map(); // hashed email -> what that account did with each message (inbox.js)
    this.catalog = new Map();  // live item id -> record (catalog.js, Live Asset Studio)
    this.catalogPng = new Map(); // sha256 -> PNG as base64 (catalog.js; keys stay under ipet_kv's 80 chars)
    this.meta = { week: null, season: null, champion: null, lastWeekPacks: [] };
    this._dirty = new Set();  // keys like "p:<pid>", "k:<id>", "meta"
    this._timer = null;
    this._flushing = null;
    this._db = null;
    this._file = path.join(process.env.DATA_DIR || path.join(__dirname, "data"), "ipet_data.json");
    this.kind = "file";
  }

  // MySQL settings present: MySQL or nothing. Falling back to an empty file
  // would sign every player out and lose what's saved meanwhile, so after a few
  // tries open() throws and the server stops (the host restarts it).
  async open({ tries = 3, waitMs = 2000 } = {}) {
    if (process.env.DB_HOST) {
      const mysql = require("mysql2/promise");
      for (let attempt = 1; ; attempt++) {
        try {
          this._db = mysql.createPool({
            host: process.env.DB_HOST,
            port: parseInt(process.env.DB_PORT || "3306", 10),
            database: process.env.DB_NAME,
            user: process.env.DB_USER,
            password: process.env.DB_PASSWORD,
            connectionLimit: 4,
          });
          await this._db.query("CREATE TABLE IF NOT EXISTS ipet_kv (k VARCHAR(80) PRIMARY KEY, v MEDIUMTEXT NOT NULL)");
          const [rows] = await this._db.query("SELECT k, v FROM ipet_kv");
          for (const r of rows) this._take(r.k, JSON.parse(r.v));
          this.kind = "mysql";
          this.log(`store: MySQL, ${this.players.size} players, ${this.packs.size} packs, ${this.accounts.size} accounts`);
          return;
        } catch (e) {
          if (this._db) this._db.end().catch(() => {});
          this._db = null;
          this.log(`store: MySQL not available (try ${attempt} of ${tries}):`, e.message);
          if (attempt >= tries) throw new Error(`MySQL is set up but could not be reached: ${e.message}`);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
      }
    }
    try {
      const all = JSON.parse(fs.readFileSync(this._file, "utf8"));
      for (const [k, v] of Object.entries(all)) this._take(k, v);
    } catch (e) {
      if (e.code !== "ENOENT") this.log("store: couldn't read the data file:", e.message);
    }
    this.log(`store: file ${this._file}, ${this.players.size} players, ${this.packs.size} packs, ${this.accounts.size} accounts`);
  }

  _take(k, v) {
    if (k === "meta") Object.assign(this.meta, v);
    else if (k.startsWith("p:")) this.players.set(k.slice(2), v);
    else if (k.startsWith("k:")) this.packs.set(k.slice(2), v);
    else if (k.startsWith("c:")) this.codes.set(k.slice(2), v);
    else if (k.startsWith("b:")) this.purchases.set(k.slice(2), v);
    else if (k.startsWith("a:")) this.accounts.set(k.slice(2), v);
    else if (k.startsWith("s:")) this.sprites.set(k.slice(2), v);
    else if (k.startsWith("m:")) this.maps.set(k.slice(2), v);
    else if (k.startsWith("i:")) this.messages.set(k.slice(2), v);
    else if (k.startsWith("is:")) this.inboxStates.set(k.slice(3), v);
    else if (k.startsWith("lc:")) this.catalog.set(k.slice(3), v);
    else if (k.startsWith("lp:")) this.catalogPng.set(k.slice(3), v);
  }

  touchPlayer(p) { this._mark("p:" + p.pid); }
  touchPack(k) { this._mark("k:" + k.id); }
  touchMeta() { this._mark("meta"); }
  touchCode(c) { this._mark("c:" + c.code); }
  touchPurchase(o) { this._mark("b:" + o.reference); }
  touchAccount(a) { this._mark("a:" + a.emailKey); }
  touchSprite(s) { this._mark("s:" + s.id); }
  touchMap(m) { this._mark("m:" + m.id); }
  touchMessage(m) { this._mark("i:" + m.id); }
  touchInbox(emailKey) { this._mark("is:" + emailKey); }
  touchCatalog(item) { this._mark("lc:" + item.id); }
  touchCatalogPng(sha) { this._mark("lp:" + sha); }
  dropMessage(id) {
    this.messages.delete(id);
    this._mark("i:" + id);
  }
  dropInbox(emailKey) {
    this.inboxStates.delete(emailKey);
    this._mark("is:" + emailKey);
  }
  dropCatalog(id) {
    this.catalog.delete(id);
    this._mark("lc:" + id);
  }
  dropCatalogPng(sha) {
    this.catalogPng.delete(sha);
    this._mark("lp:" + sha);
  }
  dropMap(id) {
    this.maps.delete(id);
    this._mark("m:" + id);
  }
  dropSprite(id) {
    this.sprites.delete(id);
    this._mark("s:" + id);
  }
  dropAccount(emailKey) {
    this.accounts.delete(emailKey);
    this._mark("a:" + emailKey);
  }
  dropCode(code) {
    this.codes.delete(code);
    this._mark("c:" + code);
  }
  dropPurchase(reference) {
    this.purchases.delete(reference);
    this._mark("b:" + reference);
  }
  dropPack(id) {
    this.packs.delete(id);
    this._mark("k:" + id);
  }

  _mark(key) {
    this._dirty.add(key);
    if (!this._timer) this._timer = setTimeout(() => this.flush(), SAVE_DELAY_MS);
  }

  _value(key) {
    if (key === "meta") return this.meta;
    if (key.startsWith("p:")) return this.players.get(key.slice(2));
    if (key.startsWith("k:")) return this.packs.get(key.slice(2));
    if (key.startsWith("c:")) return this.codes.get(key.slice(2));
    if (key.startsWith("b:")) return this.purchases.get(key.slice(2));
    if (key.startsWith("a:")) return this.accounts.get(key.slice(2));
    if (key.startsWith("s:")) return this.sprites.get(key.slice(2));
    if (key.startsWith("m:")) return this.maps.get(key.slice(2));
    if (key.startsWith("i:")) return this.messages.get(key.slice(2));
    if (key.startsWith("is:")) return this.inboxStates.get(key.slice(3));
    if (key.startsWith("lc:")) return this.catalog.get(key.slice(3));
    if (key.startsWith("lp:")) return this.catalogPng.get(key.slice(3));
    return undefined;
  }

  async flush() {
    clearTimeout(this._timer);
    this._timer = null;
    if (this._flushing) {
      if (!await this._flushing) return false;
      return this.flush();
    }
    const keys = [...this._dirty];
    this._dirty.clear();
    if (!keys.length) return true;
    this._flushing = (async () => {
      try {
        if (this._db) {
          for (const k of keys) {
            const v = this._value(k);
            if (v === undefined) await this._db.query("DELETE FROM ipet_kv WHERE k = ?", [k]);
            else await this._db.query("REPLACE INTO ipet_kv (k, v) VALUES (?, ?)", [k, JSON.stringify(v)]);
          }
        } else {
          const all = { meta: this.meta };
          for (const [pid, p] of this.players) all["p:" + pid] = p;
          for (const [id, k] of this.packs) all["k:" + id] = k;
          for (const [code, v] of this.codes) all["c:" + code] = v;
          for (const [reference, v] of this.purchases) all["b:" + reference] = v;
          for (const [key, v] of this.accounts) all["a:" + key] = v;
          for (const [id, v] of this.sprites) all["s:" + id] = v;
          for (const [id, v] of this.maps) all["m:" + id] = v;
          for (const [id, v] of this.messages) all["i:" + id] = v;
          for (const [key, v] of this.inboxStates) all["is:" + key] = v;
          for (const [id, v] of this.catalog) all["lc:" + id] = v;
          for (const [sha, v] of this.catalogPng) all["lp:" + sha] = v;
          // Written in the background so games keep playing while a big file saves.
          await fs.promises.mkdir(path.dirname(this._file), { recursive: true });
          const tmp = this._file + ".tmp";
          await fs.promises.writeFile(tmp, JSON.stringify(all));
          await fs.promises.rename(tmp, this._file);
        }
        return true;
      } catch (e) {
        this.log("store: save failed, will retry:", e.message);
        for (const k of keys) this._dirty.add(k);
        if (!this._timer) this._timer = setTimeout(() => this.flush(), SAVE_DELAY_MS * 3);
        return false;
      }
    })();
    const result = await this._flushing;
    this._flushing = null;
    if (result && this._dirty.size) return this.flush();
    return result;
  }
}

module.exports = { Store };
