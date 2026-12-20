"use strict";
// The server-side wallet: bolts and vending passes on a signed-in account are
// changed here and nowhere else.
//
//   credit / debit      every change goes through apply(): never below 0, logged
//                       in account.ledger (last 20), and a claim id can only pay once
//                       (account.claims keeps the last 400).
//   rewards             online match (round end), daily / bonus challenges, gift codes.
//   purchases           Wardrobe items (price checked here), bonus challenge slots.
//   bought bolts        account.bought = how many of the bolts were paid for with real
//                       money. Normal spending uses them first; bets (claw, arcade, slots)
//                       and Pack gifts only take earned bolts (setting bought.no_bets).
//   Mystery Crate       one Wardrobe or Pet Room item the account doesn't own, rolled here.
//   machines            claw (win + 5 prizes rolled here), slots (reels rolled here),
//                       vending (pays bolts or a pass), arcade (paid here; a timing
//                       game, so its prize counts toward the unverified cap).
//   unverified          things only the game can see (offline bot matches, bolt tokens,
//                       Pet Room rewards and sales, items turned into bolts...) arrive as local
//                       transactions: spending is always taken, earning is capped at
//                       UNVERIFIED_DAY_CAP bolts a day (UTC).
//
// Prices and odds are the game's defaults (scripts/game_config.gd), overridden by
// the live settings from the admin panel (config.js).

const crypto = require("crypto");
const { GROUPS } = require("./config");
const P = require("./profile");

const LEDGER_MAX = 20;
const CLAIMS_MAX = 400;
const UNVERIFIED_DAY_CAP = 300;
const TX_MAX_PER_SYNC = 50;
const TX_BOLTS_MAX = 1000;              // one local transaction, either way
const SPIN_TTL_MS = 10 * 60 * 1000;
const SPINS_MAX = 6;
const DAILY_CLAIMS = 5;                 // daily challenges a day
const BONUS_CLAIMS = 6;                 // bonus challenges a day (bought slots)
const BETS = [1, 2, 4];
const MATCH_DAY_CAP = 300;              // online match bolts a day (UTC), before the multiplier
const MAX_BONUS_SLOTS = 5;              // MatchSettings.MAX_BONUS_SLOTS
const BONUS_SLOT_MS = 7 * 24 * 3600 * 1000;   // MatchSettings.BONUS_DAYS

const CRATES_KEPT = 50;                 // crates on each account's log, for the admin panel

const DEFAULTS = Object.fromEntries(GROUPS.flatMap((g) => g.rows.map(([key, , def]) => [key, def])));

// scripts/wardrobe.gd prices
const WARDROBE_PRICES = Object.freeze({
  party: 20, antenna: 25, bow: 30, chef: 35, tophat: 45, headphones: 50, propeller: 60, halo: 80, cap: 40, cowboy: 55,
  pirate: 65, wizard: 70, viking: 75, crown: 100, specs: 30, hearts: 35, stars: 40, visor: 45, aviators: 50, catseye: 55,
  flower: 60, pixel: 65, prism: 70, bolt: 75, racer: 80, bowtie: 25, bandana: 30, spikes: 45, chain: 60, backpack: 60,
  cape: 80, wings: 110, jetpack: 120,
  bellcollar: 25, necktie: 30, bonetag: 30, scarf: 35, lei: 40, pearls: 45, ruff: 50, ledcollar: 55, choker: 65, medal: 75, pawpack: 50, bunnypack: 55, bonebag: 60, shellpack: 65, rucksack: 70, fishpack: 80, chestpack: 85, cyberpack: 90, batterypack: 95, rocketpack: 110, locket: 50, giftpack: 75, nerdspecs: 40, pixelshades: 50, hypno: 60, nightvision: 75, santa: 60,
});

// scripts/room_catalog.gd prices (not the retired ones): Pet Room decor a Mystery Crate can hold.
const DECOR_PRICES = Object.freeze({
  rug: 25, cat_tree: 40, hanging_plant: 20, leash_rack: 20, sale_sign: 15, cage_stand: 30, trolley: 30, bin: 10,
  mop_bucket: 15, planter: 25, fluff: 30, fountain: 60, dryer: 70, tank: 90, pod: 120, kennel: 45, carrier: 35, arcade: 110,
  claw_machine: 100, vending_machine: 90, slot_machine: 80, clown_car: 70, box_fort: 20, crate_stack: 40, target: 35,
  hamster_wheel: 60, toy_castle: 75, holo_pet: 130, treat_shelf: 30, gear_rack: 30, jackpot_sign: 25, gold_star: 25,
  fish_plaque: 20, golden_paw: 35, crawl_tube: 45, ball_pit: 65,
});
const CRATE_TIERS = ["common", "rare", "epic"];

// scripts/special_items.gd rarities (vending sells common and rare)
const RARITY = Object.freeze({
  tennis: "common", laser: "legendary", spring: "common", wheel: "common", screws: "rare", chess: "rare", carrot: "common",
  dust: "rare", sock: "common", bag: "rare", pebble: "common", mic: "rare", tunnel: "rare", car: "common", bell: "common",
  castle: "legendary", holo: "rare", fog: "common", collar: "common", blink: "rare", soldout: "common", sinkey: "legendary",
  flare: "common", trolley: "common", drone: "rare", magnet: "common", can: "common", shield: "rare",
});
const RARITY_ODDS = { common: 70, rare: 25, legendary: 5 };
const ITEM_DAILY_CAP = 6;               // SpecialItems.DAILY_CAP
const ITEM_OVERFLOW_BOLTS = 10;         // SpecialItems.OVERFLOW_BOLTS
// SlotMachine.SYMBOLS order; the last one (paw) is the jackpot.
const SLOT_SYMBOLS = [["bone", 40], ["fish", 25], ["bell", 17], ["star", 10], ["seven", 8], ["paw", 0]];

// Local transaction reasons the game may send, and whether they may add bolts.
const LOCAL_REASONS = Object.freeze({
  bot_match: true, tokens: true, freeroam: true, machine_offline: true, item_overflow: true, pet_bond: true, pack_reward: true,
  care_food: false, care_toy: false, care_theme: false, care_decor: false, care_nanny: false, care_sell: true, bonus_slot: false, legacy_sync: true, other: true,
});

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function createEconomy({ config = null, log = () => {}, now = () => Date.now(), rng = Math.random,
  crateRng = () => crypto.randomInt(2 ** 32) / 2 ** 32 } = {}) {
  function setting(key) {
    const live = config && typeof config.current === "function" ? config.current() : {};
    const v = Number(live[key]);
    return Number.isFinite(v) ? v : DEFAULTS[key];
  }

  // The account's full profile; anything old or missing a section is filled in first.
  function profileOf(account) {
    const p = account.profile;
    const whole = p && p.version === P.PROFILE_VERSION
      && ["identity", "wallet", "items", "wardrobe", "progress", "extra"].every((k) => isObj(p[k]));
    if (!whole) account.profile = P.normalizeStored(p);
    return account.profile;
  }

  function wallet(account) {
    const w = profileOf(account).wallet;
    return { bolts: w.bolts, vending_passes: w.vending_passes, bought: boughtOf(account) };
  }

  // Never more than the bolts there are (an admin can lower those directly).
  function boughtOf(account) {
    return Math.min(Math.max(0, Math.trunc(Number(account.bought) || 0)), profileOf(account).wallet.bolts);
  }

  function hasClaim(account, id) {
    return Array.isArray(account.claims) && account.claims.includes(id);
  }

  function addClaim(account, id) {
    account.claims = (Array.isArray(account.claims) ? account.claims : []).concat([id]).slice(-CLAIMS_MAX);
  }

  function log20(account, reason, deltaBolts, deltaPasses, balance) {
    const entry = { timestamp: now(), reason: String(reason).slice(0, 40), delta_bolts: deltaBolts, balance_after: balance };
    if (deltaPasses) entry.delta_passes = deltaPasses;
    account.ledger = (Array.isArray(account.ledger) ? account.ledger : []).concat([entry]).slice(-LEDGER_MAX);
  }

  // The one way to change the wallet. A debit that can't be paid changes nothing.
  // bought: these bolts were paid for. earnedOnly: a bet or gift, refused when only bought
  // bolts could pay it. earnedFirst: already spent in the game, takes bought bolts last.
  // Returns {ok, duplicate?, short?, bought_only?, bolts, vending_passes, bought}.
  function apply(account, deltaBolts, reason, { claimId = "", deltaPasses = 0, allowPartial = false,
    bought = false, earnedOnly = false, earnedFirst = false } = {}) {
    const w = profileOf(account).wallet;
    if (claimId && hasClaim(account, claimId)) return { ok: false, duplicate: true, ...wallet(account) };
    let db = Math.trunc(Number(deltaBolts) || 0);
    const dp = Math.trunc(Number(deltaPasses) || 0);
    if (w.bolts + db < 0) {
      if (!allowPartial) return { ok: false, short: true, ...wallet(account) };
      db = -w.bolts;
    }
    if (w.vending_passes + dp < 0) return { ok: false, short: true, ...wallet(account) };
    const had = boughtOf(account);
    if (earnedOnly && setting("bought.no_bets") && w.bolts - had + db < 0) {
      return { ok: false, short: true, bought_only: true, ...wallet(account) };
    }
    w.bolts = Math.min(P.MAX_BOLTS, w.bolts + db);
    w.vending_passes = Math.min(99, w.vending_passes + dp);
    if (bought) account.bought = Math.min(w.bolts, had + db);
    else if (had || account.bought) account.bought = db < 0 && !earnedOnly && !earnedFirst ? Math.max(0, had + db) : Math.min(had, w.bolts);
    if (claimId) addClaim(account, claimId);
    if (db || dp) log20(account, reason, db, dp, w.bolts);
    return { ok: true, delta_bolts: db, ...wallet(account) };
  }

  // Bolts only the game can vouch for: at most UNVERIFIED_DAY_CAP a day.
  function unverifiedRoom(account) {
    const d = dayOf(now());
    if (!isObj(account.unverified) || account.unverified.day !== d) account.unverified = { day: d, bolts: 0 };
    return Math.max(0, UNVERIFIED_DAY_CAP - account.unverified.bolts);
  }

  function creditUnverified(account, bolts, reason, claimId = "") {
    if (claimId && hasClaim(account, claimId)) return { ok: false, duplicate: true, credited: 0, ...wallet(account) };
    const credited = Math.min(Math.max(0, Math.trunc(bolts)), unverifiedRoom(account));
    account.unverified.bolts += credited;
    const r = apply(account, credited, reason, { claimId });
    return { ...r, ok: true, credited, capped: credited < bolts };
  }

  // ----------------------------------------------------------- rewards --

  // Online match: finishing pays, winning pays extra (× the double-bolts multiplier),
  // up to MATCH_DAY_CAP a day: the host's game reports the result, so it can't be trusted for more.
  function matchReward(account, { matchId, won = false, finale = false }) {
    const mult = Math.max(1, setting("bolts.multiplier"));
    const full = (setting("bolts.played") + (won ? setting("bolts.won") : 0) + (finale ? setting("bolts.finale") : 0)) * mult;
    const claimId = `m:${matchId}`;
    if (hasClaim(account, claimId)) return { ok: false, duplicate: true, reward: 0, ...wallet(account) };
    const d = dayOf(now());
    if (!isObj(account.matchDay) || account.matchDay.day !== d) account.matchDay = { day: d, bolts: 0 };
    const bolts = Math.min(full, Math.max(0, MATCH_DAY_CAP * mult - account.matchDay.bolts));
    account.matchDay.bolts += bolts;
    return { ...apply(account, bolts, won ? "match_won" : "match", { claimId }), reward: bolts, capped: bolts < full };
  }

  // Bonus challenge slots the server saw being paid for (wallet_sync "bonus_slot"),
  // as expiry times. Accounts from before this was kept get the slots their recent
  // bonus claims show (most claimed on one day in the last week), for one week.
  function bonusSlots(account) {
    const t = now();
    if (!Array.isArray(account.bonusSlots)) {
      const since = dayOf(t - BONUS_SLOT_MS);
      const perDay = {};
      for (const c of account.claims || []) {
        const m = /^ch:bonus:(\d{4}-\d{2}-\d{2}):/.exec(c);
        if (m && m[1] >= since) perDay[m[1]] = (perDay[m[1]] || 0) + 1;
      }
      const n = Math.min(MAX_BONUS_SLOTS, Math.max(0, ...Object.values(perDay)));
      account.bonusSlots = Array(n).fill(t + BONUS_SLOT_MS);
    }
    account.bonusSlots = account.bonusSlots.filter((until) => until > t);
    return account.bonusSlots;
  }

  // A daily (kind "daily") or bonus challenge, once per day + challenge id.
  function challengeClaim(account, { kind, date, id }) {
    if (kind !== "daily" && kind !== "bonus") return { ok: false, why: "bad" };
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof id !== "string" || !/^[a-z0-9_]{1,32}$/.test(id)) {
      return { ok: false, why: "bad" };
    }
    // The game's day may be a few hours off UTC; nothing older than yesterday.
    const yesterday = dayOf(now() - 36 * 3600 * 1000);
    const tomorrow = dayOf(now() + 14 * 3600 * 1000);
    if (date < yesterday || date > tomorrow) return { ok: false, why: "old" };
    const count = (account.claims || []).filter((c) => c.startsWith(`ch:${kind}:${date}:`)).length;
    // One bonus challenge a day per running slot (MatchSettings.bonus_challenges).
    const limit = kind === "daily" ? DAILY_CLAIMS : Math.min(BONUS_CLAIMS, bonusSlots(account).length);
    if (count >= limit) return { ok: false, why: "limit" };
    const mult = Math.max(1, setting("bolts.multiplier"));
    const bolts = (kind === "daily" ? setting("bolts.challenge") : setting("bolts.bonus")) * mult;
    return { ...apply(account, bolts, `challenge_${kind}`, { claimId: `ch:${kind}:${date}:${id}` }), reward: bolts };
  }

  // A gift code's bolts, vending passes, battery and Wardrobe item (already owned: its price in bolts).
  function creditCode(account, reward, codeId, reason = "gift_code", bought = false) {
    const r = isObj(reward) ? reward : {};
    const prof = profileOf(account);
    const claimId = `code:${codeId}`;
    if (hasClaim(account, claimId)) return { ok: false, duplicate: true };
    let bolts = Math.max(0, Math.min(10000, Math.trunc(Number(r.bolts) || 0)));
    const vend = Math.max(0, Math.min(10, Math.trunc(Number(r.vend) || 0)));
    let hat = "";
    let hatBolts = 0;
    const live = typeof r.hat === "string" && !WARDROBE_PRICES[r.hat] ? P.liveWardrobeItem(r.hat) : null;
    if (typeof r.hat === "string" && (WARDROBE_PRICES[r.hat] || live)) {
      if (prof.wardrobe.owned_wardrobe.includes(r.hat)) hatBolts = WARDROBE_PRICES[r.hat] || (live ? live.price : 0);
      else { hat = r.hat; prof.wardrobe.owned_wardrobe.push(hat); }
    }
    // A Nanny Bot battery goes on the account (no room for another spare: its price in bolts).
    let cell = "";
    let cellBolts = 0;
    if (typeof r.cell === "string" && Object.prototype.hasOwnProperty.call(P.NANNY_CELLS, r.cell)) {
      const nanny = P.cleanNanny(prof.extra.nanny || {});
      const have = nanny.cells[r.cell] || 0;
      if (have >= P.ROOM_MAX_COPIES) cellBolts = P.NANNY_CELLS[r.cell];
      else {
        cell = r.cell;
        nanny.cells[cell] = have + 1;
        prof.extra.nanny = nanny;
      }
    }
    bolts += hatBolts + cellBolts;
    const res = apply(account, bolts, reason, { claimId, deltaPasses: vend, bought });
    return { ...res, ok: true, bolts, vend, hat, hat_bolts: hatBolts, cell, cell_bolts: cellBolts };
  }

  // --------------------------------------------------------- purchases --

  function wardrobeBuy(account, id) {
    if (typeof id !== "string") return { ok: false, why: "bad" };
    let price = WARDROBE_PRICES[id];
    if (!price) {
      const live = P.liveWardrobeItem(id);       // Live Asset Studio item
      if (!live || !live.buyable) return { ok: false, why: "bad" };
      price = live.price;
    }
    const prof = profileOf(account);
    if (prof.wardrobe.owned_wardrobe.includes(id)) return { ok: false, why: "owned", ...wallet(account) };
    const r = apply(account, -price, `wardrobe:${id}`);
    if (!r.ok) return { ok: false, why: "bolts", price, ...wallet(account) };
    prof.wardrobe.owned_wardrobe.push(id);
    return { ok: true, id, price, ...wallet(account), owned_wardrobe: prof.wardrobe.owned_wardrobe.slice() };
  }

  // ----------------------------------------------------- Mystery Crate --

  // The items this account doesn't own yet, by rarity (an item's price decides its rarity).
  // Pet Room decor only counts once the game has sent the room, or we can't know what's owned.
  function crateItems(account) {
    const prof = profileOf(account);
    const room = isObj(prof.extra.pet_room) && isObj(prof.extra.pet_room.items) ? prof.extra.pet_room.items : null;
    const left = { common: [], rare: [], epic: [] };
    const total = { common: 0, rare: 0, epic: 0 };
    const add = (kind, prices, owned) => {
      for (const [id, price] of Object.entries(prices)) {
        const rarity = price >= setting("crate.epic_from") ? "epic" : price >= setting("crate.rare_from") ? "rare" : "common";
        total[rarity] += 1;
        if (!owned(id)) left[rarity].push({ kind, id });
      }
    };
    add("wardrobe", WARDROBE_PRICES, (id) => prof.wardrobe.owned_wardrobe.includes(id));
    if (room) add("decor", DECOR_PRICES, (id) => room[id] > 0);
    return { left, total };
  }

  // Price and this account's real odds, as shown before buying. A rarity with nothing left
  // to win gives its chance to the next one (epic to common).
  function crateInfo(account, { left, total } = crateItems(account)) {
    const weights = CRATE_TIERS.map((r) => setting(`crate.${r}`));
    const sum = weights.reduce((a, b) => a + b, 0);
    const chance = [0, 0, 0];
    weights.forEach((w, i) => {
      const to = [0, 1, 2].map((n) => (i + n) % 3).find((n) => left[CRATE_TIERS[n]].length > 0);
      if (to !== undefined && sum > 0) chance[to] += w / sum * 100;
    });
    return { on: Boolean(setting("crate.on")) && sum > 0, price: setting("crate.price"),
      odds: CRATE_TIERS.map((rarity, i) => ({ rarity, chance: Math.round(chance[i] * 100) / 100, left: left[rarity].length, total: total[rarity] })) };
  }

  // price: what the game showed, so nobody pays a price that has just changed.
  function crateOpen(account, price) {
    const items = crateItems(account);
    const info = crateInfo(account, items);
    const refuse = (why) => ({ ok: false, why, crate: info, ...wallet(account) });
    if (!info.on) return refuse("off");
    if (!info.odds.some((o) => o.left > 0)) return refuse("complete");       // nothing is charged
    if (Number(price) !== info.price) return refuse("price");
    if (!apply(account, -info.price, "loot_box").ok) return refuse("bolts");
    let pick = crateRng() * info.odds.reduce((a, o) => a + o.chance, 0);
    const won = info.odds.filter((o) => o.chance > 0).find((o, i, all) => (pick -= o.chance) < 0 || i === all.length - 1).rarity;
    const prize = items.left[won][Math.floor(crateRng() * items.left[won].length)];
    const prof = profileOf(account);
    if (prize.kind === "wardrobe") prof.wardrobe.owned_wardrobe.push(prize.id);
    else {
      prof.extra.pet_room.items[prize.id] = 1;
      account.crateOwed = (account.crateOwed || []).concat([prize.id]);       // see keepCrateDecor
    }
    account.crates = (account.crates || []).concat([{ at: now(), ...prize, rarity: won, price: info.price }]).slice(-CRATES_KEPT);
    return { ok: true, ...prize, rarity: won, crate: crateInfo(account), ...wallet(account), owned_wardrobe: prof.wardrobe.owned_wardrobe.slice() };
  }

  // The game's saves replace the whole Pet Room. Decor from a crate stays in it until a save
  // has it, so a lost answer can't lose the prize. True if something had to be put back.
  function keepCrateDecor(account, sent, merged) {
    const room = isObj(sent.extra) && isObj(sent.extra.pet_room) ? sent.extra.pet_room : null;
    if (!room || !Array.isArray(account.crateOwed)) return false;
    const missing = account.crateOwed.filter((id) => !(room.items[id] > 0));
    for (const id of missing) merged.extra.pet_room.items[id] = 1;
    account.crateOwed = missing;
    return missing.length > 0;
  }

  // Admin: the newest crates of every account.
  function crateLog(accounts) {
    return [...accounts].flatMap((a) => (a.crates || []).map((c) => ({ ...c, name: String(a.username || ""), email: a.email })))
      .sort((a, b) => b.at - a.at).slice(0, 200);
  }

  // ---------------------------------------------------------- machines --

  function rollItem() {
    const r = Math.floor(rng() * 100) + 1;
    const rarity = r <= RARITY_ODDS.common ? "common" : r <= RARITY_ODDS.common + RARITY_ODDS.rare ? "rare" : "legendary";
    const pool = Object.keys(RARITY).filter((id) => RARITY[id] === rarity);
    return pool[Math.floor(rng() * pool.length) % pool.length];
  }

  // Like MatchSettings.add_special: 6 finds a day, 5 of a kind; otherwise +10 bolts.
  function addItem(account, id, reason) {
    const prof = profileOf(account);
    const d = dayOf(now());
    const daily = isObj(prof.extra.special_daily) && prof.extra.special_daily.day === d
      ? prof.extra.special_daily : { day: d, n: 0 };
    let why = "";
    if ((Number(daily.n) || 0) >= ITEM_DAILY_CAP) why = "daily";
    else {
      daily.n = (Number(daily.n) || 0) + 1;
      prof.extra.special_daily = daily;
      if ((prof.items.special_items[id] || 0) >= P.MAX_ITEM) why = "full";
      else prof.items.special_items[id] = (prof.items.special_items[id] || 0) + 1;
    }
    if (why) apply(account, ITEM_OVERFLOW_BOLTS, `${reason}_overflow`);
    return { item: id, added: !why, why, bolts: why ? ITEM_OVERFLOW_BOLTS : 0 };
  }

  function pruneSpins(account) {
    const t = now();
    account.spins = (Array.isArray(account.spins) ? account.spins : []).filter((s) => t - s.at < SPIN_TTL_MS).slice(-SPINS_MAX);
  }

  function rollSlots() {
    const r = rng() * 100;
    const jackpot = setting("slots.jackpot_chance");
    if (r < jackpot) return [5, 5, 5];
    if (r < jackpot + setting("slots.win")) {
      const total = SLOT_SYMBOLS.reduce((a, s) => a + s[1], 0);
      let pick = Math.floor(rng() * total);
      for (let i = 0; i < SLOT_SYMBOLS.length; i++) {
        pick -= SLOT_SYMBOLS[i][1];
        if (pick < 0) return [i, i, i];
      }
    }
    const n = SLOT_SYMBOLS.length;
    const a = Math.floor(rng() * n) % n;
    const b = rng() < 0.45 ? a : Math.floor(rng() * n) % n;
    let c = Math.floor(rng() * n) % n;
    while (c === a && c === b) c = (c + 1) % n;
    const out = [a, b, c];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1)) % (i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  function slotPayout(r) {
    if (r[0] !== r[1] || r[1] !== r[2]) return 0;
    return r[0] === 5 ? setting("slots.jackpot") : setting(`slots.p_${SLOT_SYMBOLS[r[0]][0]}`);
  }

  // Start a machine. claw/arcade return a spin id to finish with; slots and
  // vending are done in one go.
  function machineStart(account, machine, opts = {}) {
    pruneSpins(account);
    if (machine === "slots") {
      if (!setting("slots.on")) return { ok: false, why: "off" };
      const bet = BETS.includes(Number(opts.bet)) ? Number(opts.bet) : 1;
      const cost = setting("slots.cost") * bet;
      const paid = apply(account, -cost, "slots_pull", { earnedOnly: true });
      if (!paid.ok) return { ok: false, why: "bolts", bought_only: Boolean(paid.bought_only), cost, ...wallet(account) };
      const reels = rollSlots();
      const prize = slotPayout(reels) * bet;
      if (prize > 0) apply(account, prize, reels[0] === 5 ? "slots_jackpot" : "slots_win");
      return { ok: true, machine, bet, cost, reels, prize, ...wallet(account) };
    }
    if (machine === "vending") {
      if (!setting("vend.on")) return { ok: false, why: "off" };
      const id = String(opts.item || "");
      if (!RARITY[id] || RARITY[id] === "legendary") return { ok: false, why: "bad" };
      const paid = opts.pass ? apply(account, 0, "vending_pass", { deltaPasses: -1 })
        : apply(account, -setting("vend.price"), "vending");
      if (!paid.ok) return { ok: false, why: opts.pass ? "pass" : "bolts", ...wallet(account) };
      const got = addItem(account, id, "vending");
      return { ok: true, machine, cost: opts.pass ? 0 : setting("vend.price"), pass: Boolean(opts.pass), ...got,
        ...wallet(account), special_items: { ...profileOf(account).items.special_items } };
    }
    if (machine === "claw" || machine === "arcade") {
      if (!setting(`${machine}.on`)) return { ok: false, why: "off" };
      const cost = setting(`${machine}.cost`);
      const paid = apply(account, -cost, `${machine}_try`, { earnedOnly: true });
      if (!paid.ok) return { ok: false, why: "bolts", bought_only: Boolean(paid.bought_only), cost, ...wallet(account) };
      const spin = { id: `${now().toString(36)}${Math.floor(rng() * 1e9).toString(36)}`, machine, at: now() };
      if (machine === "claw") {
        spin.win = rng() < setting("claw.win") / 100;
        spin.prizes = [0, 1, 2, 3, 4].map(() => rollItem());
      }
      account.spins.push(spin);
      return { ok: true, machine, spin_id: spin.id, cost, win: spin.win, prizes: spin.prizes, ...wallet(account) };
    }
    return { ok: false, why: "bad" };
  }

  // claw: {target: 0-4} picks the prize slot (a win pays prizes[target]).
  // arcade: {hit: true} if the light stopped in the zone; the prize is rolled here
  // and counts toward the unverified daily cap.
  function machineFinish(account, spinId, opts = {}) {
    pruneSpins(account);
    const i = account.spins.findIndex((s) => s.id === spinId);
    if (i < 0) return { ok: false, why: "spin" };
    const spin = account.spins.splice(i, 1)[0];
    if (spin.machine === "claw") {
      if (!spin.win) return { ok: true, machine: "claw", win: false, ...wallet(account) };
      const target = Math.max(0, Math.min(4, Math.trunc(Number(opts.target) || 0)));
      const got = addItem(account, spin.prizes[target], "claw");
      return { ok: true, machine: "claw", win: true, target, ...got, ...wallet(account),
        special_items: { ...profileOf(account).items.special_items } };
    }
    if (!opts.hit) return { ok: true, machine: "arcade", prize: 0, ...wallet(account) };
    const lo = Math.min(setting("arcade.prize_min"), setting("arcade.prize_max"));
    const hi = Math.max(setting("arcade.prize_min"), setting("arcade.prize_max"));
    const prize = lo + Math.floor(rng() * (hi - lo + 1));
    const r = creditUnverified(account, prize, "arcade_win");
    return { ok: true, machine: "arcade", prize: r.credited, capped: r.capped, ...wallet(account) };
  }

  // -------------------------------------------------- local transactions --

  // [{id, reason, delta}] from the game. Each id counts once. Spending always
  // goes through (down to 0); earning is capped per day. Returns the ids done.
  function localSync(account, txs) {
    const done = [];
    let capped = 0;
    if (!Array.isArray(txs)) return { done, capped, ...wallet(account) };
    for (const tx of txs.slice(0, TX_MAX_PER_SYNC)) {
      if (!isObj(tx) || typeof tx.id !== "string" || !/^[A-Za-z0-9_-]{6,40}$/.test(tx.id)) continue;
      const reason = Object.prototype.hasOwnProperty.call(LOCAL_REASONS, tx.reason) ? tx.reason : "other";
      const delta = Math.max(-TX_BOLTS_MAX, Math.min(TX_BOLTS_MAX, Math.trunc(Number(tx.delta) || 0)));
      const claimId = `tx:${tx.id}`;
      if (hasClaim(account, claimId)) { done.push(tx.id); continue; }
      if (delta < 0) {
        const paid = apply(account, delta, reason, { claimId, allowPartial: true, earnedFirst: reason === "machine_offline" });
        // A bonus slot paid in full (MatchSettings.buy_bonus_slot) opens bonus challenges.
        if (reason === "bonus_slot" && -paid.delta_bolts >= setting("bolts.bonus_price")
            && bonusSlots(account).length < MAX_BONUS_SLOTS) {
          account.bonusSlots.push(now() + BONUS_SLOT_MS);
        }
      } else if (delta > 0 && LOCAL_REASONS[reason]) {
        const r = creditUnverified(account, delta, reason, claimId);
        capped += delta - r.credited;
      } else {
        addClaim(account, claimId);
        if (delta > 0) capped += delta;
      }
      done.push(tx.id);
    }
    return { done, capped, ...wallet(account) };
  }

  // A 1.14 game sends its total: a drop is spending, a rise is capped earning.
  function legacyTotals(account, bolts, passes) {
    const w = wallet(account);
    const target = Math.max(0, Math.trunc(Number(bolts) || 0));
    if (target < w.bolts) apply(account, target - w.bolts, "legacy_sync", { allowPartial: true });
    else if (target > w.bolts) creditUnverified(account, target - w.bolts, "legacy_sync");
    const p = Math.max(0, Math.min(99, Math.trunc(Number(passes) || 0)));
    if (p < w.vending_passes) apply(account, 0, "legacy_sync", { deltaPasses: p - w.vending_passes });
    return wallet(account);
  }

  // Pack gift: the sender's account pays (if they have one), the receiver's is paid.
  function giftSend(account, bolts, toTag) {
    return apply(account, -Math.max(0, Math.trunc(bolts)), `gift_to:${String(toTag).slice(0, 24)}`, { earnedOnly: true });
  }
  function giftReceive(account, bolts, fromTag) {
    return apply(account, Math.max(0, Math.trunc(bolts)), `gift_from:${String(fromTag).slice(0, 22)}`);
  }

  // A change made elsewhere (admin edit, welcome bonus): just the ledger line.
  function record(account, reason, deltaBolts, deltaPasses = 0) {
    if (deltaBolts || deltaPasses) log20(account, reason, deltaBolts, deltaPasses, profileOf(account).wallet.bolts);
  }

  // For the website and admin: the last 20 changes, newest first.
  function ledgerOf(account) {
    return (Array.isArray(account.ledger) ? account.ledger : []).slice().reverse();
  }

  return {
    apply, wallet, matchReward, challengeClaim, creditCode, wardrobeBuy, crateInfo, crateOpen, keepCrateDecor, crateLog, machineStart, machineFinish,
    localSync, legacyTotals, creditUnverified, bonusSlots, giftSend, giftReceive, ledgerOf, record, setting, rollSlots, slotPayout,
  };
}

module.exports = {
  createEconomy, WARDROBE_PRICES, DECOR_PRICES, RARITY, LEDGER_MAX, UNVERIFIED_DAY_CAP, MATCH_DAY_CAP, LOCAL_REASONS, DEFAULTS,
};
