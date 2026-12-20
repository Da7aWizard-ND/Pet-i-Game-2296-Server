"use strict";
// Buying the Supporter Pack (once per account) and bolt bundles (as often as you like)
// inside the game, through Paystack. Bundle sizes and prices are live settings (config.js).
//
//   buy_check   what the game's Support and Shop windows show; also asks Paystack about this
//               account's open orders, so a late webhook doesn't matter.
//   buy_start   {product} makes an order and returns Paystack's payment page for it.
//   webhook     POST /api/paystack/webhook: Paystack says a payment went through.
//
// Neither the game nor the webhook is trusted about money: every order is checked with
// Paystack (GET /transaction/verify) before anything is given. An order:
//   { reference, product ("supporter_pack" or "bolts_…"; none = the pack), bolts, key (account), pid, email, name, amount (cents), currency, status, created, paid_at, url }
//   status: pending  not paid (yet)
//           paid     delivered
//           refund   paid, but the account already has the pack or is gone: give the money back
//           wrong    paid with the wrong amount or currency: look at it in Paystack
//
// PAYSTACK_SECRET_KEY turns it on and never leaves the server. With a test key (sk_test_…)
// only admin accounts can buy, since test payments are free.

const crypto = require("crypto");
const { SUPPORTER_REWARD } = require("./codes");

const API = "https://api.paystack.co";
const CALLBACK_URL = "https://ipet2096.com/thanks.html";
const CURRENCY = "ZAR";
const DEFAULT_PRICE = 8999;                    // cents
const PACK = "supporter_pack";
const BUNDLES = [["handful", "Handful of bolts", ""], ["bag", "Bag of bolts", "Most popular"],
  ["crate", "Crate of bolts", ""], ["vault", "Vault of bolts", "Best value"]];
const rand = (amount) => `R${(amount / 100).toFixed(2)}`;
const REUSE_MS = 30 * 60e3;                    // a second press opens the same payment page
const CHECK_MS = 48 * 3600e3;                  // buy_check asks Paystack about orders this new (the webhook has no limit)
const CHECK_EVERY_MS = 3000;
const KEEP_UNPAID_MS = 30 * 24 * 3600e3;
const TIMEOUT_MS = 10000;

function createPayments({ store, clients, send, error, log, accounts, ensureHat, thank = () => {}, env = process.env,
  fetchFn = (...a) => fetch(...a), now = () => Date.now() }) {
  const secret = String(env.PAYSTACK_SECRET_KEY || "").trim();
  const mode = /^sk_live_\w+$/.test(secret) ? "on" : /^sk_test_\w+$/.test(secret) ? "test" : "";
  const cents = Number(env.SUPPORTER_PRICE_CENTS);
  const price = Number.isInteger(cents) && cents >= 100 ? cents : DEFAULT_PRICE;
  const settling = new Map();                  // reference -> the check that's running
  const starting = new Set();                  // account keys with a buy_start running
  const checked = new Map();                   // account key -> when its orders were last checked
  log(mode === "on" ? "payments: Paystack is on"
    : mode === "test" ? "payments: Paystack TEST key, only admin accounts can buy"
      : secret ? "payments: off (PAYSTACK_SECRET_KEY must start with sk_live_ or sk_test_)" : "payments: off (no PAYSTACK_SECRET_KEY)");

  const openTo = (account) => mode === "on" || (mode === "test" && accounts.isAdminAccount(account));
  const accountOf = (order) => store.accounts.get(order.key) || [...store.accounts.values()].find((a) => a.pid === order.pid) || null;
  const pendingOf = (account) => [...store.purchases.values()].filter((o) => o.status === "pending" && accountOf(o) === account);

  async function paystack(path, body) {
    const res = await fetchFn(API + path, {
      method: body ? "POST" : "GET", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { authorization: `Bearer ${secret}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.status !== true || !json.data) throw new Error(`Paystack said ${res.status}${json && json.message ? `: ${json.message}` : ""}`);
    return json.data;
  }

  const bundles = () => BUNDLES.map(([id, name, tag]) => ({ id: `bolts_${id}`, name, tag,
    bolts: accounts.economy.setting(`bundle.${id}.bolts`), amount: Math.round(accounts.economy.setting(`bundle.${id}.price`) * 100) }));
  const productOf = (id) => (id === PACK ? { id, name: "Supporter Pack", bolts: SUPPORTER_REWARD.bolts, amount: price } : bundles().find((b) => b.id === id));
  const isPack = (order) => (order.product || PACK) === PACK;

  function state(account, extra = {}) {
    return { t: "buy", on: Boolean(account) && openTo(account), owned: Boolean(account && account.supporter),
      price: rand(price), bundles: bundles().map(({ amount, ...b }) => ({ ...b, price: rand(amount) })), test: mode === "test",
      open: Boolean(account) && pendingOf(account).some((o) => now() - o.created < CHECK_MS), ...extra };
  }

  async function finish(order, status) {
    order.status = status;
    if (!order.paid_at) order.paid_at = now();
    store.touchPurchase(order);
    log(`payments: ${order.reference} ${status}`);
    if (!await store.flush()) throw new Error("the order could not be saved");
  }

  // Asks Paystack about a pending order and delivers it if it's paid. Runs once at a
  // time per order. Throws when it should be tried again (Paystack or saving failed).
  function settle(order) {
    if (order.status !== "pending") return Promise.resolve(order.status);
    if (!settling.has(order.reference)) {
      settling.set(order.reference, settleNow(order).finally(() => settling.delete(order.reference)));
    }
    return settling.get(order.reference);
  }

  async function settleNow(order) {
    const paid = await paystack(`/transaction/verify/${encodeURIComponent(order.reference)}`);
    if (paid.status !== "success") return "pending";
    if (paid.reference !== order.reference || paid.amount !== order.amount || paid.currency !== order.currency) {
      await finish(order, "wrong");
      return order.status;
    }
    const account = accountOf(order);
    if (!account) {
      await finish(order, "refund");
      return order.status;
    }
    if (isPack(order) && !await ensureHat()) throw new Error("the Founder Crown isn't ready");
    // The order is saved together with the account, so a restart can't deliver it twice.
    order.status = "paid";
    order.paid_at = now();
    store.touchPurchase(order);
    const given = isPack(order) ? await accounts.grantSupporter(account, SUPPORTER_REWARD, order.reference)
      : await accounts.grantBundle(account, order.bolts, order.reference);
    if (!given.ok && given.why === "supporter") {
      await finish(order, "refund");
      return order.status;
    }
    if (!given.ok && !given.duplicate) {
      order.status = "pending";
      order.paid_at = 0;
      store.touchPurchase(order);
      throw new Error("it could not be saved");
    }
    log(`payments: ${order.reference} paid, ${order.product || PACK} delivered to ${account.pid}`);
    thank(account, order);
    const news = isPack(order) ? { granted: true } : { got: order.bolts };
    for (const c of clients.values()) if (accounts.signedInAccount(c) === account) send(c, state(account, news));
    return order.status;
  }

  // Tries every recent open order of this account; problems are logged, not thrown.
  async function settleAll(account) {
    for (const order of pendingOf(account).filter((o) => now() - o.created < CHECK_MS)) {
      try {
        await settle(order);
      } catch (e) {
        log(`payments: couldn't check ${order.reference}:`, e.message);
        return false;
      }
    }
    return true;
  }

  const handlers = {
    async buy_check(c) {
      const account = accounts.signedInAccount(c);
      if (!account) return send(c, state(null));
      if (mode && now() - (checked.get(account.emailKey) || 0) >= CHECK_EVERY_MS) {
        checked.set(account.emailKey, now());
        await settleAll(account);
      }
      send(c, state(account));
    },

    async buy_start(c, m = {}) {
      const account = accounts.signedInAccount(c);
      const refuse = (why, text) => send(c, state(account, { why, text }));
      if (!account) return refuse("account", "Sign in to your account first.");
      if (!openTo(account)) return refuse("off", "Buying isn't available right now.");
      const product = productOf(m.product === undefined ? PACK : m.product);      // 1.16.4 only buys the pack
      if (!product) return refuse("product", "That isn't for sale any more.");
      if (product.id === PACK && account.supporter) return refuse("supporter", "You already have the Supporter Pack. Thank you!");
      if (starting.has(account.emailKey)) return;
      starting.add(account.emailKey);
      try {
        // An earlier order may be paid already: never ask for money twice.
        const mine = (o) => (o.product || PACK) === product.id;
        const before = pendingOf(account).filter(mine);
        if (!await settleAll(account)) return refuse("paystack", "The payment service can't be reached. Please try again in a minute.");
        if (before.some((o) => o.status === "paid") || (product.id === PACK && account.supporter)) return;            // just delivered: the game has been told
        const open = pendingOf(account).find((o) => mine(o) && now() - o.created < REUSE_MS && o.amount === product.amount
          && (o.bolts || product.bolts) === product.bolts);
        if (open) return send(c, state(account, { url: open.url }));
        if (product.id === PACK && !await ensureHat()) return refuse("hat", "The Supporter Pack isn't ready yet. Please try again later.");
        for (const o of [...store.purchases.values()]) {
          if (o.status === "pending" && now() - o.created > KEEP_UNPAID_MS) store.dropPurchase(o.reference);
        }
        const order = { reference: `ipet-${crypto.randomBytes(12).toString("hex")}`, product: product.id, bolts: product.bolts, key: account.emailKey, pid: account.pid,
          email: account.email, name: String(account.username || ""), amount: product.amount, currency: CURRENCY, status: "pending", created: now(), paid_at: 0, url: "" };
        const page = await paystack("/transaction/initialize", { email: account.email, amount: product.amount, currency: CURRENCY,
          reference: order.reference, callback_url: CALLBACK_URL, metadata: { account_id: account.pid, product: product.id } });
        if (!String(page.authorization_url).startsWith("https://checkout.paystack.com/")) throw new Error("Paystack sent an unexpected payment page");
        order.url = page.authorization_url;
        store.purchases.set(order.reference, order);
        store.touchPurchase(order);
        if (!await store.flush()) {               // unsaved, a payment could not be matched to the account
          store.dropPurchase(order.reference);
          return refuse("storage", "The order could not be saved. Please try again.");
        }
        log(`payments: ${order.reference} (${product.id}) started by ${account.pid}`);
        send(c, state(account, { url: order.url }));
      } catch (e) {
        log("payments: couldn't start an order:", e.message);
        refuse("paystack", "The payment service can't be reached. Please try again in a minute.");
      } finally {
        starting.delete(account.emailKey);
      }
    },

    // Admin accounts only (it shows email addresses): the typed admin password isn't enough.
    admin_purchases(c) {
      if (!c.admin || !c.accountAdmin) return error(c, "admin", "Not allowed.");
      send(c, { t: "admin_purchases", mode, purchases: [...store.purchases.values()].sort((a, b) => b.created - a.created)
        .map(({ reference, product = PACK, bolts = SUPPORTER_REWARD.bolts, email, name, amount, currency, status, created, paid_at }) => (
          { reference, product, bolts, email, name, amount, currency, status, created, paid_at })) });
    },
  };

  // Returns the HTTP status for Paystack: anything but 200 and it sends the event again.
  // Payments that aren't ours (the website's payment page) are fine and ignored.
  async function webhook(raw, signature) {
    if (!mode) return 503;
    const want = crypto.createHmac("sha512", secret).update(raw).digest();
    const got = Buffer.from(/^[a-f0-9]{128}$/i.test(signature || "") ? signature : "", "hex");
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return 401;
    let event;
    try { event = JSON.parse(raw.toString("utf8")); } catch { return 400; }
    const order = event && event.event === "charge.success" && event.data ? store.purchases.get(String(event.data.reference)) : null;
    if (!order) return 200;
    try {
      // Paystack says it's paid, so "pending" here means its own check is behind: ask to send it again.
      return await settle(order) === "pending" ? 500 : 200;
    } catch (e) {
      log(`payments: webhook for ${order.reference} failed:`, e.message);
      return 500;
    }
  }

  return { handlers, webhook, mode };
}

module.exports = { createPayments };
