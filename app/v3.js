// The v3 page: platform configs, launches, trading on the curve (exact in
// and exact out, with referrals), creator rewards, vesting, graduation, the
// pool, and "verify this program". Every number shown comes from
// launchpad_v3.js, which computes exactly what the program does. Names come
// from the chain, so they are only ever set as text.

import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import * as v3 from "./launchpad_v3.js";
import { compilerAt, onMain, rawSourcesAt, sourceSha256, sourcesAt, verify } from "./verify_v3.js";
import * as charts from "./charts.js";

const params = new URLSearchParams(location.search);

// A background read the public RPC refused (a rate limit) that nothing
// caught: say the numbers may be a moment old, once a minute at most,
// rather than fail silently. Anything else is left to surface as an error.
let busyShown = 0;
addEventListener("unhandledrejection", (e) => {
  if (!/\b429\b|rate limit/i.test(String(e.reason?.message ?? e.reason))) return;
  e.preventDefault();
  if (Date.now() - busyShown > 60_000 && typeof toast === "function") {
    busyShown = Date.now();
    toast("The RPC is busy (rate-limited): the numbers here may be a moment old. Reopen the launch to refresh.", null, true);
  }
});
const DEVNET_RPC = "https://api.devnet.solana.com";
const RPC = params.get("rpc") ?? DEVNET_RPC;
/** The test scripts' state file (their quote token and config): ?state=<name>.json in this folder, for a local validator. */
const STATE = /^[\w-]+\.json$/.test(params.get("state") ?? "") ? params.get("state") : "devnet_v3.json";
/** A referrer from a link (?ref=<wallet>): they get the config's referral share of fees. */
const REF = (() => { try { return params.get("ref") ? new PublicKey(params.get("ref")) : null; } catch { return null; } })();
/** The query parameters a launch's link keeps: the referrer, and a non-default RPC and state file. */
const kept = () => [
  REF ? `ref=${REF.toBase58()}` : "",
  params.get("rpc") ? `rpc=${encodeURIComponent(RPC)}` : "",
  params.get("state") ? `state=${encodeURIComponent(STATE)}` : "",
].filter(Boolean);

async function retryingFetch(url, init) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, init);
    // The public RPC limits bursts per connection: back off (with jitter) for up to about two minutes.
    if (res.status !== 429 || i >= 8) return res;
    await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** i, 20_000) * (0.75 + Math.random() / 2)));
  }
}
const conn = new Connection(RPC, { commitment: "confirmed", fetch: retryingFetch, disableRetryOnRateLimit: true });
const $ = (id) => document.getElementById(id);
const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}?${RPC === DEVNET_RPC ? "cluster=devnet" : `cluster=custom&customUrl=${encodeURIComponent(RPC)}`}`;

let wallet = null;
let configs = []; // decoded configs, with .quote = { decimals, symbol }
let launches = [];
let slot = 0n;
let open = null; // { curve, config, keys, name, symbol }
let pool = null;
let side = "buy";
let mode = "in";

$("program-link").href = explorer("address", v3.PROGRAM_ID.toBase58());
// Another RPC (a local validator, ?rpc=): say so, not devnet.
if (RPC !== DEVNET_RPC) $("cluster-pill").textContent = `v3 · ${/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(RPC) ? "local" : new URL(RPC).host}`;

// ----------------------------------------------------------------- format

const short = (k) => `${k.slice(0, 4)}…${k.slice(-4)}`;
const pct = (bps) => `${(Number(bps) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}%`;
function units(n, decimals, digits = 4) {
  return (Number(n) / 10 ** Number(decimals)).toLocaleString(undefined, { maximumFractionDigits: digits });
}
const quoteText = (c, n) => `${units(n, c.quote.decimals)} ${c.quote.symbol}`;
const tokenText = (c, n) => units(n, c.tokenDecimals, 2);

function parseAmount(text, decimals) {
  const t = text.trim();
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const [whole, frac = ""] = t.split(".");
  if (frac.length > Number(decimals)) return null;
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt(frac.padEnd(Number(decimals), "0") || "0");
}

function toast(text, link, error = false) {
  const el = document.createElement("div");
  el.className = `toast${error ? " error" : ""}`;
  el.textContent = text;
  if (link) {
    const a = document.createElement("a");
    a.href = link; a.target = "_blank"; a.rel = "noopener"; a.textContent = " View transaction";
    el.append(a);
  }
  $("toasts").append(el);
  setTimeout(() => el.remove(), 12_000);
}

function explain(e) {
  const text = String(e?.message ?? e);
  const m = text.match(/"Custom":(\d+)/) ?? text.match(/custom program error: 0x([0-9a-f]+)/);
  if (m) {
    const code = m[0].includes("0x") ? parseInt(m[1], 16) : Number(m[1]);
    return v3.ERRORS[code] ?? `error ${code}`;
  }
  return text.slice(0, 200);
}

// ----------------------------------------------------------------- wallet

const provider = () => window.phantom?.solana ?? window.solflare ?? window.backpack ?? window.solana ?? null;

async function showBalance() {
  $("connect").textContent = `${short(wallet.publicKey.toBase58())} · ${units(await conn.getBalance(wallet.publicKey), 9)} SOL`;
}

$("connect").onclick = async () => {
  const p = provider();
  if (!p) return toast("No Solana wallet found. Install Phantom, Solflare or Backpack, and switch it to devnet.", null, true);
  try {
    await p.connect();
    wallet = p;
    await showBalance();
    if (!$("view-launch").hidden) goStep(step);
    if (!$("view-dashboard").hidden) loadDashboard();
    if (!$("view-platform").hidden) loadPlatform();
    if (open) await showDetail(open.curve.address);
  } catch (e) {
    toast(`Wallet: ${e.message ?? e}`, null, true);
  }
};

/** Signs with the wallet, then with any new accounts' keypairs, and sends. */
// The slot of the last transaction the page landed: reads after it ask the
// RPC for state at least that new, so a node that is behind can't hand the
// page the state from before its own trade (and a stale quote).
let landed = 0;

/** An account as of `landed` or later (retrying while the node catches up). */
async function freshAccount(address) {
  for (let i = 0; ; i++) {
    try {
      return await conn.getAccountInfo(address, { commitment: "confirmed", minContextSlot: landed });
    } catch (e) {
      if (i >= 20 || !/context slot/i.test(String(e?.message ?? e))) throw e;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

const rateLimited = (e) => /\b429\b|rate limit|Too many requests/i.test(String(e?.message ?? e));
/** `fn()`, tried again while the RPC refuses it for rate limits (up to about 3 more minutes). */
async function patient(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!rateLimited(e) || i >= 4) throw e;
      await new Promise((r) => setTimeout(r, 10_000 * (i + 1)));
    }
  }
}

async function send(tx, what, signers = []) {
  let sig = null;
  try {
    // The app unwraps the SOL it wraps for a trade by closing the wrapped-SOL
    // account after. If you already had that account (with wrapped SOL of
    // your own in it), it stays open: only what the app opened is closed.
    const wsol = v3.ata(wallet.publicKey, v3.NATIVE_MINT);
    const closes = tx.instructions.filter((i) => i.programId.equals(v3.TOKEN_PROGRAM_ID) && i.data.length === 1 && i.data[0] === 9 && i.keys[0].pubkey.equals(wsol));
    let kept = false;
    if (closes.length && (await patient(() => conn.getAccountInfo(wsol)))) {
      tx.instructions = tx.instructions.filter((i) => !closes.includes(i));
      kept = true;
    }
    const { blockhash, lastValidBlockHeight } = await patient(() => conn.getLatestBlockhash());
    tx.feePayer = wallet.publicKey;
    tx.recentBlockhash = blockhash;
    // The compute limit from a simulation, and the priority fee chosen in the
    // header (capped at v3.PRIORITY_CAP_LAMPORTS), before anything signs.
    const fee = await patient(() => v3.setPriority(conn, tx, $("priority").value));
    if (signers.length) tx.partialSign(...signers);
    const signed = await wallet.signTransaction(tx);
    sig = await patient(() => conn.sendRawTransaction(signed.serialize()));
    // Sent: from here a busy RPC must not report it as failed (it may well have landed).
    await patient(() => conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed"));
    const status = await patient(() => conn.getSignatureStatus(sig));
    if (status.value?.err) throw new Error(JSON.stringify(status.value.err));
    if (status.value?.slot) landed = Math.max(landed, status.value.slot);
    const feeNote = fee.lamports > 0n ? ` Priority fee ${(Number(fee.lamports) / 1e9).toFixed(6)} SOL.` : "";
    toast(`${what}: done.${feeNote}${kept ? " Your wrapped-SOL account was already open, so it stays open (unwrap it in your wallet when you like)." : ""}`, explorer("tx", sig));
    // The transaction landed: a refresh the RPC refuses (a rate limit) mustn't report it as failed.
    await showBalance().catch(() => {});
    return sig;
  } catch (e) {
    if (sig && rateLimited(e)) {
      toast(`${what}: sent, but the RPC is too busy to confirm it. Check it in the explorer before trying again.`, explorer("tx", sig), true);
      return null;
    }
    toast(`${what} failed: ${explain(e)}`, null, true);
    return null;
  }
}

// ---------------------------------------------------------------- configs

async function quoteInfo(mint) {
  if (mint.equals(v3.NATIVE_MINT)) return { decimals: 9n, symbol: "SOL" };
  const a = await conn.getAccountInfo(mint);
  return { decimals: BigInt(a?.data?.[44] ?? 6), symbol: short(mint.toBase58()) };
}

async function loadConfigs() {
  // Filled in full before it replaces the list: the forms read configs (and
  // their option indexes) while this awaits.
  const fresh = await v3.fetchConfigs(conn);
  const known = await fetch(STATE).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  for (const c of fresh) {
    c.quote = await quoteInfo(c.quoteMint);
    if (known.quoteMint && c.quoteMint.toBase58() === known.quoteMint) c.quote.symbol = "tUSDC";
  }
  configs = fresh;
  const sel = $("config");
  sel.textContent = "";
  for (const [i, c] of configs.entries()) {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = `${short(c.address.toBase58())} · raises ${quoteText(c, c.threshold)} · ${v3.FEE_MODES[Number(c.feeMode)]} fee`;
    sel.append(o);
  }
  if (!configs.length) $("terms").textContent = "No platform configs yet.";
  showConfig();
}

/** A config's terms in words: its policy, as the wizard and the console show it. */
function configLines(c) {
  return [
    `Quote: ${c.quote.symbol} · supply ${tokenText(c, c.totalSupply)} (${c.tokenDecimals} decimals), ${tokenText(c, c.saleAmount)} for sale in ${c.segments.length} segment${c.segments.length > 1 ? "s" : ""}`,
    `Fee: ${c.feeMode === 0n ? pct(c.feeStartBps) : `${pct(c.feeStartBps)} falling ${v3.FEE_MODES[Number(c.feeMode)]}ly to ${pct(c.feeEndBps)} over ${c.feePeriod}${c.feeMode === 2n ? "-slot steps" : " slots"}`}${c.dynMaxBps > 0n ? `, plus up to ${pct(c.dynMaxBps)} when volatile` : ""}`,
    ...(c.baseFees ? ["Buys pay their fee in the tokens bought, sells in the quote: fees accrue in both"] : []),
    ...(c.holderShareBps > 0n ? [`Holders who stake: ${pct(c.holderShareBps)} of each fee first (curve trades, until graduation); the rest splits as below`] : []),
    `Of each fee: creator ${pct(c.creatorShareBps)}, ${c.referralShareBps > 0n ? `referrer ${pct(c.referralShareBps)} of the rest${c.referrerAllowlist ? " (allowed referrers only)" : ""}` : "no referrals"}, platform the remainder`,
    c.graduateCpmm
      ? `Graduates at ${quoteText(c, c.threshold)} into Raydium CPMM (AmmConfig ${c.cpmmIndex}, LP ${c.burnLp ? "burned" : "locked"}); migration fee ${pct(c.migrationFeeBps)}; Raydium's creator fee ${pct(c.lpCreatorBps)} creator / ${pct(10_000n - c.lpCreatorBps)} platform`
      : `Graduates at ${quoteText(c, c.threshold)}; migration fee ${pct(c.migrationFeeBps)}; locked liquidity ${pct(c.lpCreatorBps)} creator / ${pct(10_000n - c.lpCreatorBps)} platform; pool fee ${pct(c.poolFeeBps)}`,
    c.vestAmount > 0n ? `Creator vesting: ${tokenText(c, c.vestAmount)} tokens over ${c.vestDuration} slots after a ${c.vestCliff}-slot cliff, from graduation` : "No creator vesting",
    `Metadata: ${v3.POLICIES[Number(c.metadataPolicy)]}`,
  ];
}

function showConfig() {
  const c = configs[Number($("config").value)];
  if (!c) return;
  const lines = configLines(c);
  $("terms").replaceChildren(...lines.map((t) => Object.assign(document.createElement("div"), { textContent: t })));
  $("first-buy-label").textContent = `First buy (${c.quote.symbol})`;
  $("meta-note").textContent = c.metadataPolicy === 0n
    ? "This config makes metadata immutable: the name, symbol and URI are final."
    : `After launch, the ${c.metadataPolicy === 1n ? "creator" : "platform"} can update the metadata.`;
  $("preview-unit").textContent = `${c.quote.symbol} per token`;
  const start = priceAt(c, 0n), end = priceAt(c, c.saleAmount);
  const g = v3.graduation(c);
  fact([
    ["Starting price", priceText(c, start)],
    ["Final price", priceText(c, end)],
    ["Price rises", `${charts.compact(end / start)}×`],
    ["Raises", quoteText(c, c.threshold)],
    ["Into the pool", `${quoteText(c, g.poolQuote)} + ${tokenText(c, g.poolTokens)} tokens`],
    ["Market cap at graduation", priceText(c, end * (Number(c.totalSupply) / 10 ** Number(c.tokenDecimals)))],
  ]);
  updatePreview();
}

function fact(rows) {
  $("facts").replaceChildren(...rows.map(([k, v]) => {
    const d = document.createElement("div");
    d.append(Object.assign(document.createElement("span"), { textContent: k }), Object.assign(document.createElement("strong"), { textContent: v }));
    return d;
  }));
}

/** What the first buy would get at launch: the fee is the launch slot's. */
function firstBuyQuote(c) {
  const amount = parseAmount($("first-buy").value || "0", c.quote.decimals);
  if (amount === null) return { error: "That isn't a number." };
  if (amount === 0n) return null;
  const fresh = { state: 0, sold: 0n, reserve: 0n, launchSlot: slot, vol: 0n, volSlot: slot };
  const q = v3.quoteTrade(c, fresh, v3.KIND.buyExactIn, amount, 0n, slot, false);
  return q.error ? { error: v3.ERRORS[q.error] } : q;
}

/** Redraws the wizard's chart, with the first buy filled in. */
function updatePreview() {
  const c = configs[Number($("config").value)];
  if (!c) return;
  const q = firstBuyQuote(c);
  const buy = q && !q.error ? q : null;
  drawCurve($("preview"), c, buy ? buy.tokens : null);
  $("legend-buy").hidden = !buy;
  const rows = [];
  rows.push(["Config", short(c.address.toBase58())]);
  rows.push(["Token", `${$("name").value.trim() || "—"} (${$("symbol").value.trim() || "—"})`]);
  if (q?.error) rows.push(["First buy", `✗ ${q.error}`]);
  else if (buy) {
    rows.push(["First buy", `${tokenText(c, buy.receives)} tokens for ${quoteText(c, buy.pays)}`]);
    rows.push(["Of the sale", `${((Number(buy.tokens) / Number(c.saleAmount)) * 100).toFixed(2)}%, fee ${buy.feeInBase ? `${tokenText(c, buy.fee)} tokens` : quoteText(c, buy.fee)} (${pct(buy.rate)})`]);
  } else rows.push(["First buy", "none"]);
  rows.push(["You also pay", "the rent for the launch's accounts, and the network fee, in SOL"]);
  $("review").replaceChildren(...rows.map(([k, v]) => {
    const d = Object.assign(document.createElement("div"), { className: "row" });
    d.append(Object.assign(document.createElement("span"), { textContent: k }), Object.assign(document.createElement("b"), { textContent: v }));
    return d;
  }));
}

$("config").onchange = showConfig;
$("first-buy").oninput = updatePreview;
$("name").oninput = updatePreview;
$("symbol").oninput = updatePreview;

// ------------------------------------------------------------------ wizard

let step = 1;
function goStep(n) {
  if (n >= 2 && !configs.length) return toast("There's no platform config to launch on yet.", null, true);
  if (n >= 3 && (!$("name").value.trim() || !$("symbol").value.trim())) {
    goStep(2);
    return toast("A name and a symbol, please.", null, true);
  }
  step = n;
  document.querySelectorAll(".pane").forEach((p) => (p.hidden = Number(p.dataset.pane) !== n));
  document.querySelectorAll(".step").forEach((s) => {
    s.classList.toggle("active", Number(s.dataset.step) === n);
    s.classList.toggle("done", Number(s.dataset.step) < n);
  });
  $("wiz-back").hidden = n === 1;
  $("wiz-next").hidden = n === 3;
  $("launch").hidden = n !== 3;
  $("launch").disabled = !wallet || !configs.length;
  $("launch").textContent = wallet ? "Launch" : "Connect a wallet to launch";
  updatePreview();
}
$("wiz-next").onclick = () => goStep(step + 1);
$("wiz-back").onclick = () => goStep(step - 1);
document.querySelectorAll(".step").forEach((s) => (s.onclick = () => goStep(Number(s.dataset.step))));

// ------------------------------------------------------------------- views

function showView(name) {
  document.querySelectorAll(".view").forEach((v) => (v.hidden = v.id !== `view-${name}`));
  document.querySelectorAll(".nav-tab").forEach((t) => t.classList.toggle("active", t.dataset.view === name));
  if (name === "dashboard") loadDashboard();
  if (name === "platform") loadPlatform();
  if (name === "launch") goStep(step);
}
document.querySelectorAll(".nav-tab").forEach((t) => (t.onclick = () => showView(t.dataset.view)));

/** The marginal price at `s` tokens sold, in whole quote per whole token. */
function priceAt(c, s) {
  const at = s < c.saleAmount ? s : c.saleAmount - 1n;
  return v3.priceFloat(c, at) * 10 ** Number(c.tokenDecimals - c.quote.decimals);
}
const priceText = (c, p) => `${charts.compact(p)} ${c.quote.symbol}`;

/** Price along the curve, with the sold part filled when `sold` is given. */
function drawCurve(svg, c, sold) {
  const n = 160;
  const points = [];
  for (let i = 0; i <= n; i++) points.push([i / n, priceAt(c, (c.saleAmount * BigInt(i)) / BigInt(n))]);
  // The exact sold point, so even a small fill shows where it ends.
  if (sold !== null && sold > 0n && sold < c.saleAmount) {
    points.push([Number(sold) / Number(c.saleAmount), priceAt(c, sold)]);
    points.sort((x, y) => x[0] - y[0]);
  }
  charts.drawCurve(svg, {
    points,
    marks: c.segments.slice(0, -1).map((g) => Number(g.end) / Number(c.saleAmount)),
    sold: sold === null ? null : Number(sold) / Number(c.saleAmount),
    unit: `${c.quote.symbol} per token`,
    end: `graduates at ${quoteText(c, c.threshold)}`,
  });
}

// ---------------------------------------------------------------- launches

async function loadLaunches() {
  try {
    const [curves, s] = await Promise.all([v3.fetchCurves(conn), conn.getSlot()]);
    slot = BigInt(s);
    const metas = await conn.getMultipleAccountsInfo(curves.map((c) => v3.launchKeys(c.address).metadata));
    launches = curves.map((curve, i) => {
      const m = v3.decodeMetadata(metas[i]?.data);
      return { curve, config: configs.find((c) => c.address.equals(curve.config)), name: m?.name ?? "?", symbol: m?.symbol ?? "", uri: m?.uri ?? "" };
    }).filter((l) => l.config).sort((a, b) => Number(b.curve.launchSlot - a.curve.launchSlot));
  } catch (e) {
    $("grid").textContent = `Couldn't load launches: ${e.message}`;
    return;
  }
  renderGrid();
}

let filter = "all";
document.querySelectorAll(".chip[data-filter]").forEach((ch) => (ch.onclick = () => {
  filter = ch.dataset.filter;
  document.querySelectorAll(".chip[data-filter]").forEach((x) => x.classList.toggle("active", x === ch));
  renderGrid();
}));

/** Launches the test scripts make (E2E …, Rattle v3/SOL/both + a number): hidden unless asked for. */
const isTest = (l) => /^(E2E v3|Rattle v3|Rattle SOL|Rattle both) \d+$/.test(l.name);

/** A small avatar: the token's image, or its initials on a color from its mint. */
function avatar(l) {
  const box = Object.assign(document.createElement("span"), { className: "avatar" });
  const key = l.curve.mint?.toBase58?.() ?? l.name;
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) % 360;
  box.style.background = `hsl(${h} 45% 32%)`;
  box.textContent = (l.symbol || l.name || "?").slice(0, 2).toUpperCase();
  tokenImage(l).then((url) => {
    if (!url) return;
    const img = new Image();
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.decoding = "async";
    img.onload = () => box.replaceChildren(img);
    img.src = url;
  });
  return box;
}

/** The image named by a launch's metadata URI (JSON with an "image"), https only; cached. */
const images = new Map();
function tokenImage(l) {
  const uri = l.uri ?? "";
  if (!/^https:\/\//.test(uri)) return Promise.resolve(null);
  if (!images.has(uri)) {
    images.set(uri, fetch(uri, { referrerPolicy: "no-referrer" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => (typeof j?.image === "string" && /^https:\/\//.test(j.image) ? j.image : null))
      .catch(() => null));
  }
  return images.get(uri);
}

function card(l) {
  const c = l.config;
  const b = document.createElement("button");
  b.className = "token";
  const top = Object.assign(document.createElement("div"), { className: "token-top" });
  const title = Object.assign(document.createElement("div"), { className: "token-title" });
  const h = Object.assign(document.createElement("h3"), { textContent: l.name, title: l.name });
  title.append(h, Object.assign(document.createElement("span"), { className: "muted sym", textContent: l.symbol }));
  top.append(avatar(l), title, Object.assign(document.createElement("span"), { className: `badge state-${l.curve.state}`, textContent: v3.STATES[l.curve.state] }));
  const row = (k, v) => {
    const d = Object.assign(document.createElement("div"), { className: "row" });
    d.append(Object.assign(document.createElement("span"), { textContent: k }), Object.assign(document.createElement("b"), { textContent: v, title: v }));
    return d;
  };
  const done = l.curve.state > 0;
  const raised = done ? c.threshold : l.curve.reserve;
  const progress = Object.assign(document.createElement("div"), { className: "progress" });
  const bar = document.createElement("i");
  bar.style.width = `${Math.min(100, (Number(raised) / Number(c.threshold)) * 100)}%`;
  progress.append(bar);
  const p = l.price ?? priceAt(c, l.curve.sold);
  const supply = Number(c.totalSupply) / 10 ** Number(c.tokenDecimals);
  const q = (n) => charts.compact(Number(n) / 10 ** Number(c.quote.decimals));
  b.append(top,
    row("Price", priceText(c, p)),
    row("Market cap", priceText(c, p * supply)),
    row("Raised", `${q(raised)} / ${q(c.threshold)} ${c.quote.symbol}`),
    progress);
  b.onclick = () => showDetail(l.curve.address);
  return b;
}

/** Worst-case cards for the layout test (?layout-test): the longest names and symbols, each quote. */
function layoutTestLaunches() {
  return configs.flatMap((c, i) => [0, 1, 2].map((state) => ({
    name: ["W".repeat(32), "Ünïcödé naмe wíth wide glyphs ✦✦", "x"][state], symbol: ["WWWWWWWWWW", "MMMMMMMMMM", "Q"][state], config: c, uri: "",
    curve: { address: c.address, mint: null, state, sold: (c.saleAmount * BigInt(state + 1)) / 4n, reserve: c.threshold / BigInt(5 - state) },
    price: [123456789.123, 0.000000001234, 1][state] * (i + 1),
  })));
}

function renderGrid() {
  const grid = $("grid");
  grid.textContent = "";
  const tests = $("show-tests").checked;
  const all = params.has("layout-test") ? [...layoutTestLaunches(), ...launches] : launches;
  const shown = all.filter((l) => (tests || !isTest(l)) && (filter === "all" || String(l.curve.state) === filter || (filter === "0" && l.curve.state === 1)));
  const hidden = launches.filter(isTest).length;
  $("launch-count").textContent = launches.length ? `· ${shown.length}${!tests && hidden ? ` (${hidden} test launches hidden)` : ""}` : "";
  if (!shown.length) grid.append(Object.assign(document.createElement("p"), { className: "muted", textContent: launches.length ? "None here." : "No launches yet." }));
  for (const l of shown) grid.append(card(l));
}

$("refresh").onclick = loadLaunches;
$("show-tests").onchange = () => renderGrid();
if (params.has("layout-test")) $("show-tests").checked = true;

$("launch").onclick = async () => {
  const c = configs[Number($("config").value)];
  const name = $("name").value.trim();
  const symbol = $("symbol").value.trim();
  if (!name || !symbol) return toast("A name and a symbol, please.", null, true);
  const firstBuy = parseAmount($("first-buy").value || "0", c.quote.decimals);
  if (firstBuy === null) return toast("The first buy isn't a number.", null, true);
  $("launch").disabled = true;
  const built = await v3.launchTx(conn, wallet.publicKey, c, { name, symbol, uri: $("uri").value.trim() }, { maxIn: firstBuy, minOut: 0n });
  const sig = await send(built.tx, `Launch ${name}`, [built.curve]);
  $("launch").disabled = false;
  if (sig) {
    $("name").value = ""; $("symbol").value = ""; $("uri").value = ""; $("first-buy").value = "0";
    step = 1;
    showView("explore");
    await loadLaunches();
    await showDetail(built.curve.publicKey);
  }
};

// ------------------------------------------------------------------ detail

// While a launch is being (re)read, <body data-loading> is set: the page's
// form is about to be redrawn (the browser test waits for it to clear).
let loading = 0;
async function showDetail(address) {
  loading++;
  document.body.dataset.loading = "1";
  try {
    return await showDetailNow(address);
  } finally {
    if (--loading === 0) delete document.body.dataset.loading;
  }
}

async function showDetailNow(address) {
  const [info, s] = await Promise.all([freshAccount(address), conn.getSlot()]);
  slot = BigInt(s);
  const curve = v3.decodeCurve(info.data, address);
  if (!curve) return toast("That isn't a v3 launch.", null, true);
  const l = launches.find((x) => x.curve.address.equals(address));
  const config = configs.find((c) => c.address.equals(curve.config));
  if (!config) return toast("That launch's platform config isn't loaded.", null, true);
  const keys = { ...v3.launchKeys(address), config: config.address };
  // Showing the same launch again (after an action) keeps its verification result.
  const same = open?.curve.address.equals(address);
  open = { curve, config, keys, name: l?.name ?? "?", symbol: l?.symbol ?? "" };
  const shown = open;
  const c = config;
  $("d-name").textContent = `${open.name} `;
  $("d-avatar").replaceChildren(avatar({ ...open, curve: { mint: keys.mint }, uri: l?.uri ?? "" }));
  $("d-badge").textContent = "";
  $("d-badge").append(Object.assign(document.createElement("span"), { className: `badge${curve.state === 2 ? " grad" : ""}`, textContent: v3.STATES[curve.state] }));
  $("d-key").textContent = `curve ${address.toBase58()} · mint ${keys.mint.toBase58()}`;
  const p = curve.state === 2 ? null : priceAt(c, curve.sold);
  $("d-price").textContent = p === null ? "…" : priceText(c, p);
  $("d-mcap").textContent = p === null ? "…" : priceText(c, p * (Number(c.totalSupply) / 10 ** Number(c.tokenDecimals)));
  $("d-raised").textContent = quoteText(c, curve.state === 2 ? c.threshold : curve.reserve);
  $("d-sold").textContent = `${((Number(curve.sold) / Number(c.saleAmount)) * 100).toFixed(1)}%`;
  $("d-fee").textContent = curve.state === 0 ? pct(v3.rate(c, curve, slot))
    : !c.graduateCpmm ? `pool ${pct(c.poolFeeBps)}`
    : curve.state === 1 || v3.inCpmm(c, curve) ? "Raydium CPMM" : `pool ${pct(v3.FALLBACK_POOL_FEE_BPS)}`; // after the fallback: pool v3
  open.trades = null;
  showChart(open);
  loadHolders(open);

  const commit = v3.sourceCommit(curve);
  $("d-proof").textContent = commit ? `Built from commit ${commit.slice(0, 10)}.` : "No source commit recorded.";
  $("verify").hidden = !commit;
  if (!same) $("verify-result").textContent = "";
  showVerified(commit);
  checkSourceHash(open, commit);

  // Keep showing (and quoting against) the pool already loaded until the
  // fresh one arrives: a trade typed meanwhile must not find it gone.
  let fresh = null;
  if (curve.state === 2) {
    const pk = v3.poolKeys(keys.mint);
    fresh = v3.decodePool((await conn.getAccountInfo(pk.pool))?.data, pk.pool);
  }
  // The dialog may have closed (open = null) or switched launch while the
  // pool loaded: don't refresh, quote, or reopen for a launch no longer shown.
  if (open !== shown) return;
  pool = fresh;
  if (pool) {
    // The pool's price, once graduated: quote per whole token.
    const pp = (Number(pool.quote) / Number(pool.base)) * 10 ** Number(c.tokenDecimals - c.quote.decimals);
    $("d-price").textContent = priceText(c, pp);
    $("d-mcap").textContent = priceText(c, pp * (Number(c.totalSupply) / 10 ** Number(c.tokenDecimals)));
  }
  await refreshWallet();
  if (open !== shown) return;
  updateQuote();
  showStaking(open).catch((e) => toast(`Holder rewards: ${explain(e)}`, null, true));
  if (!$("detail").open) $("detail").showModal();
  history.replaceState(null, "", `?${[`curve=${address.toBase58()}`, ...kept()].join("&")}`);
}

// The token page's chart: the curve, or the trades read from the program's log.
let chartKind = "curve";
for (const t of document.querySelectorAll(".tab[data-chart]")) {
  t.onclick = () => {
    // Trades again: read them again (the RPC may have indexed newer ones).
    if (open && t.dataset.chart === "trades" && chartKind === "trades") open.trades = null;
    chartKind = t.dataset.chart;
    document.querySelectorAll(".tab[data-chart]").forEach((x) => x.classList.toggle("active", x === t));
    if (open) showChart(open);
  };
}

/** Trades already read, by signature: a refresh reads only new transactions. */
const tradeCache = new Map();

async function showChart(o) {
  const c = o.config;
  if (chartKind === "curve") {
    $("chart-note").textContent = o.curve.state === 2 ? "sold out and graduated" : `${((Number(o.curve.sold) / Number(c.saleAmount)) * 100).toFixed(1)}% sold`;
    drawCurve($("chart"), c, o.curve.state === 0 ? o.curve.sold : c.saleAmount);
    return;
  }
  $("chart-note").textContent = "Reading trades…";
  // The public RPC rate-limits bursts: try a few times, waiting longer each time.
  for (let i = 0; !o.trades; i++) {
    try {
      o.trades = await v3.fetchTrades(conn, o.curve.address, 60, tradeCache);
    } catch (e) {
      if (i >= 3) {
        if (open === o) $("chart-note").textContent = `Couldn't read trades (${e.message.slice(0, 60)}): click Trades to try again`;
        return;
      }
      if (open === o) $("chart-note").textContent = "Reading trades… (the RPC is busy, retrying)";
      await new Promise((r) => setTimeout(r, 3_000 * 2 ** i));
    }
  }
  if (open !== o || chartKind !== "trades") return;
  const scale = 10 ** Number(c.tokenDecimals - c.quote.decimals);
  const points = o.trades.map((t) => ({
    time: t.time,
    price: (Number(t.quote) / Number(t.tokens)) * scale,
    volume: Number(t.quote) / 10 ** Number(c.quote.decimals),
    buy: t.buy,
  }));
  charts.drawTrades($("chart"), points, { unit: `${c.quote.symbol} per token` });
  const vol = o.trades.reduce((a, t) => a + t.quote, 0n);
  $("chart-note").textContent = `${o.trades.length} curve trade${o.trades.length === 1 ? "" : "s"} · volume ${quoteText(c, vol)}`;
}

/**
 * Holders. Where the RPC allows it (one try, no retries: public devnet
 * rate-limits this call hard), wallets with a balance among the 20 largest
 * accounts, the vaults left out. Otherwise a lower bound: wallets that
 * traded on the curve and still hold some, shown as "≥ n".
 */
async function loadHolders(o) {
  $("d-holders").textContent = "…";
  $("d-holders").title = "";
  const skip = new Set([o.keys.baseVault.toBase58(), v3.poolKeys(o.keys.mint).baseVault.toBase58()]);
  try {
    const res = await fetch(RPC, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenLargestAccounts", params: [o.keys.mint.toBase58(), { commitment: "confirmed" }] }),
    });
    const value = (await res.json())?.result?.value;
    if (!Array.isArray(value)) throw new Error("not allowed");
    const held = value.filter((a) => a.amount !== "0" && !skip.has(a.address));
    if (open === o) $("d-holders").textContent = value.length >= 20 ? `${held.length}+` : String(held.length);
    return;
  } catch { /* fall back below */ }
  try {
    if (!o.trades) o.trades = await v3.fetchTrades(conn, o.curve.address, 60);
    const traders = [...new Set(o.trades.map((t) => t.trader.toBase58()))].map((k) => new PublicKey(k));
    const accounts = traders.length ? await conn.getMultipleAccountsInfo(traders.map((t) => v3.ata(t, o.keys.mint))) : [];
    const n = accounts.filter((a) => v3.tokenAmount(a?.data) > 0n).length;
    if (open !== o) return;
    $("d-holders").textContent = `≥ ${n}`;
    $("d-holders").title = "Wallets that bought on the curve and still hold. Tokens moved by transfer or bought in the pool aren't counted.";
  } catch {
    if (open === o) $("d-holders").textContent = "–";
  }
}

// A commit that verified once shows its badge on every launch built from it,
// for the rest of this browser session (Verify again after an upgrade).
// What is deployed now: the slots both programs were last deployed in. A
// verification is kept for these, so an upgrade (even to bytes from the same
// commit) asks for it again.
async function deployedKey() {
  const progs = await conn.getMultipleAccountsInfo([v3.PROGRAM_ID, v3.POOL_PROGRAM_ID]);
  const data = progs.map((a) => new PublicKey(a.data.slice(4, 36)));
  const pds = await conn.getMultipleAccountsInfo(data, { dataSlice: { offset: 4, length: 8 } });
  return pds.map((a) => a.data.readBigUInt64LE(0).toString()).join(":");
}

async function showVerified(commit) {
  const o = open;
  document.querySelector("#d-badge .verified")?.remove();
  if (!commit) return;
  let key;
  try { key = `verified:${commit}:${await deployedKey()}`; } catch { return; }
  if (open !== o) return;
  document.querySelector("#d-badge .verified")?.remove();
  const kept = sessionStorage.getItem(key);
  if (!kept) return;
  $("d-badge").append(Object.assign(document.createElement("span"), { className: "badge verified", textContent: "✓ source verified", title: kept }));
}

// The sha256 of its program's sources a launch recorded, recomputed from
// the repository's files at the recorded commit: a match shows a badge.
async function checkSourceHash(o, commit) {
  document.querySelector("#d-badge .sha")?.remove();
  const recorded = v3.sourceSha256(o.curve);
  if (!recorded || !commit) return;
  const badge = Object.assign(document.createElement("span"), { className: "badge sha", textContent: "sha256 …" });
  badge.title = `This launch's program recorded the sha256 of its sources: ${recorded}. Checking it against the repository at ${commit.slice(0, 10)}…`;
  $("d-badge").append(badge);
  try {
    const key = `sha:${commit}`;
    const computed = sessionStorage.getItem(key) ?? (await sourceSha256(await rawSourcesAt(commit)));
    sessionStorage.setItem(key, computed);
    if (open !== o) return;
    const same = computed === recorded;
    badge.classList.add(same ? "ok" : "bad");
    badge.textContent = same ? `✓ sha256 ${recorded.slice(0, 8)}` : "✗ sha256 differs";
    badge.title = same
      ? `The sha256 of the program's sources this launch recorded (${recorded}) matches the repository's programs/v3 at commit ${commit}.`
      : `Recorded ${recorded}; the repository at ${commit} hashes to ${computed}.`;
  } catch (e) {
    badge.textContent = "sha256 unchecked";
    badge.title = `Couldn't fetch the sources: ${e.message}`;
  }
}

$("share").onclick = async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    toast("Link copied.");
  } catch {
    toast(location.href);
  }
};

/** Re-reads balances and the pool box; if the RPC stays rate-limited, says so rather than failing. */
async function refreshWallet() {
  try {
    await refreshWalletNow();
  } catch (e) {
    if (!/429|rate limit|Too many requests/i.test(String(e?.message ?? e))) throw e;
    toast("The RPC is busy (rate-limited): the numbers here may be a moment old. Reopen the launch to refresh.", null, true);
  }
}

async function refreshWalletNow() {
  // The dialog can close (or show another launch) while this loads: write
  // only to the launch it started for, and stop if it's no longer shown.
  const o = open;
  if (!o) return; // dialog closed before the refresh started
  const { curve, config: c, keys } = o;
  const me = wallet?.publicKey;
  const [quoteBal, baseBal] = me ? await Promise.all([v3.fetchBalance(conn, me, c.quoteMint), v3.fetchBalance(conn, me, keys.mint)]) : [0n, 0n];
  o.quoteBal = c.quoteMint.equals(v3.NATIVE_MINT) && me ? BigInt(await conn.getBalance(me)) : quoteBal;
  o.baseBal = baseBal;
  if (open !== o) return;
  if (me) $("holding").textContent = `You hold ${tokenText(c, baseBal)} ${open.symbol} and ${quoteText(c, open.quoteBal)}.`;
  // The header's button is behind this dialog (a launch's link opens it first): connect from here too.
  else $("holding").replaceChildren(Object.assign(document.createElement("button"), { id: "detail-connect", className: "linkish", textContent: "Connect a wallet", onclick: () => $("connect").onclick() }), " to trade.");
  $("graduate").hidden = !(me && curve.state === 1);
  $("graduate").textContent = c.graduateCpmm ? "Graduate into Raydium CPMM" : "Graduate into its pool";
  $("graduate-cost").hidden = !(me && curve.state === 1 && c.graduateCpmm);
  if (me && curve.state === 1 && c.graduateCpmm) showCpmmCost(o).catch(() => {});
  // Sold out a day ago and not graduated into CPMM: anyone may graduate it
  // into pool v3 instead (SPEC-v3, Graduation to Raydium CPMM).
  $("graduate-fallback").hidden = true;
  if (me && curve.state === 1 && c.graduateCpmm) {
    patient(() => conn.getSlot("confirmed")).then((slot) => {
      if (open === o) $("graduate-fallback").hidden = !v3.cpmmFallbackOpen(curve, slot);
    }).catch(() => {});
  }
  showCpmm(o);
  $("mode-out").hidden = curve.state === 2; // the pool swaps exact in

  const isCreator = me && curve.creator.equals(me);
  const isPlatform = me && c.feeRecipient.equals(me);
  const both = (n, nb) => (nb > 0n || c.baseFees ? `${quoteText(c, n)} + ${tokenText(c, nb)} ${o.symbol}` : quoteText(c, n));
  $("d-cfees").textContent = both(curve.creatorFees, curve.creatorBaseFees);
  $("d-cterms").textContent = `(${pct(c.creatorShareBps)} of every fee${c.migrationCreatorBps > 0n ? `, ${pct(c.migrationCreatorBps)} of the migration fee` : ""})`;
  $("claim-creator").hidden = !(isCreator && (curve.creatorFees > 0n || curve.creatorBaseFees > 0n));
  $("d-pfees").textContent = both(curve.platformFees, curve.platformBaseFees);
  $("claim-platform").hidden = !(isPlatform && (curve.platformFees > 0n || curve.platformBaseFees > 0n));

  $("vest-line").hidden = c.vestAmount === 0n;
  const due = v3.vested(c, curve, slot);
  $("d-vest").textContent = curve.state === 2
    ? `${tokenText(c, curve.vestClaimed)} of ${tokenText(c, c.vestAmount)} claimed; ${tokenText(c, due)} claimable now`
    : `${tokenText(c, c.vestAmount)} tokens, unlocking after graduation`;
  $("claim-vest").hidden = !(isCreator && due > 0n);

  $("pool-box").hidden = !pool;
  $("lpfee-line").hidden = !pool;
  if (pool) {
    // Until this render knows the claims, the button from the last one stays hidden.
    o.lpClaims = [];
    $("claim-lp").hidden = true;
    const pk = v3.poolKeys(keys.mint);
    const scale = 10 ** Number(c.tokenDecimals - c.quote.decimals);
    $("p-price").textContent = priceText(c, (Number(pool.quote) / Number(pool.base)) * scale);
    $("p-liq").textContent = `${quoteText(c, pool.quote)} + ${charts.compact(Number(pool.base) / 10 ** Number(c.tokenDecimals))} ${open.symbol}`;
    $("p-fee").textContent = pct(pool.feeBps);
    const lpState = pool.lpEnabled ? v3.decodeLpState((await conn.getAccountInfo(pk.lpState))?.data) : null;
    if (open !== o) return;
    o.lpState = lpState;
    $("p-state").textContent = lpState
      ? `${pool.shares.toLocaleString()} LP tokens in all (mint ${short(pk.lpMint.toBase58())}), ${lpState.staked.toLocaleString()} staked, the locked liquidity's included. Staked LP earns its share of every fee; unstaked LP's fees go into the reserve, shared by all LP.`
      : `${pool.shares.toLocaleString()} shares in all. Fees accrue to every position, locked or not, by its shares.`;
    $("lp-enable-line").hidden = !!lpState || !me;
    const positions = await conn.getMultipleAccountsInfo([pk.creatorPosition, pk.platformPosition, me ? v3.positionAddress(pk.pool, me) : pk.pool]);
    if (open !== o) return;
    const [cp, pp, mine] = positions.map((a, i) => v3.decodePosition(a?.data, [pk.creatorPosition, pk.platformPosition, me ? v3.positionAddress(pk.pool, me) : null][i]));
    const fees = [];
    o.lpClaims = [];
    const rows = [];
    for (const [label, pos] of [["Creator's locked position", cp], ["Platform's locked position", pp], ["Your position", mine]]) {
      if (!pos) continue;
      const amount = v3.claimable(pool, pos);
      const share = pool.shares > 0n ? Number((pos.shares * 1_000_000n) / pool.shares) / 10_000 : 0;
      const yours = me && pos.owner.equals(me);
      const worthQ = pool.shares > 0n ? (pool.quote * pos.shares) / pool.shares : 0n;
      const worthB = pool.shares > 0n ? (pool.base * pos.shares) / pool.shares : 0n;
      rows.push({ label: `${label}${yours && label !== "Your position" ? " (yours)" : ""}`, locked: pos.locked, share, worth: `${quoteText(c, worthQ)} + ${charts.compact(Number(worthB) / 10 ** Number(c.tokenDecimals))} ${o.symbol}`, fees: quoteText(c, amount), yours });
      if (yours) {
        fees.push(`${quoteText(c, amount)}${pos.locked ? " (locked)" : ""}`);
        if (amount > 0n) o.lpClaims.push(pos.address);
      }
    }
    $("p-positions").replaceChildren(...rows.map((r) => {
      const d = Object.assign(document.createElement("div"), { className: `position${r.yours ? " mine" : ""}` });
      const head = Object.assign(document.createElement("div"), { className: "pos-head" });
      head.append(Object.assign(document.createElement("strong"), { textContent: r.label }),
        Object.assign(document.createElement("span"), { className: `badge${r.locked ? " lock" : ""}`, textContent: r.locked ? "locked" : "unlocked" }));
      const body = Object.assign(document.createElement("div"), { className: "pos-body muted" });
      body.textContent = `${r.share.toFixed(2)}% of the pool · worth ${r.worth} · claimable fees ${r.fees}`;
      d.append(head, body);
      return d;
    }));
    $("d-lpfees").textContent = fees.length ? fees.join(" + ") : `${quoteText(c, cp ? v3.claimable(pool, cp) : 0n)} creator, ${quoteText(c, pp ? v3.claimable(pool, pp) : 0n)} platform`;
    $("claim-lp").hidden = !o.lpClaims.length;
    o.myShares = mine && !mine.locked ? mine.shares : 0n;
    o.myLp = lpState && me ? ((await conn.getAccountInfo(v3.ata(me, pk.lpMint)))?.data?.readBigUInt64LE(64) ?? 0n) : 0n;
    if (open !== o) return;
    if (lpState) {
      const parts = [o.myLp > 0n ? `${o.myLp.toLocaleString()} LP tokens` : "", o.myShares > 0n ? `${o.myShares.toLocaleString()} staked` : ""].filter(Boolean);
      $("lp-mine").textContent = parts.length ? `Your liquidity: ${parts.join(", ")}` : "";
    } else {
      $("lp-mine").textContent = o.myShares > 0n ? `Your liquidity: ${o.myShares.toLocaleString()} shares` : "";
    }
    $("lp-stake").hidden = !(lpState && o.myLp > 0n);
    $("lp-unstake").hidden = !(lpState && o.myShares > 0n);
    $("lp-remove").hidden = lpState ? !(o.myLp > 0n) : !(o.myShares > 0n);
    $("lp-remove").textContent = lpState ? "Burn LP for its share" : "Remove all";
    $("lp-add").disabled = !me;
  }
}

$("close").onclick = () => $("detail").close();
$("detail").addEventListener("close", () => {
  open = null;
  if (!$("view-dashboard").hidden) loadDashboard();
  history.replaceState(null, "", location.pathname + (kept().length ? `?${kept().join("&")}` : ""));
});

// The priority level, remembered between visits.
try {
  const saved = localStorage.getItem("priority");
  if (["off", "normal", "fast"].includes(saved)) $("priority").value = saved;
} catch {}
$("priority").onchange = () => {
  try { localStorage.setItem("priority", $("priority").value); } catch {}
};

$("verify").onclick = async () => {
  const commit = v3.sourceCommit(open.curve);
  $("verify-result").textContent = "Fetching the sources and compiling…";
  try {
    if (!(await onMain(commit))) {
      $("verify-result").textContent = `✗ Commit ${commit.slice(0, 10)} is not on the repository's main branch: not verified.`;
      return;
    }
    const files = await sourcesAt(commit);
    const wasm = await compilerAt(commit);
    const a = await verify(conn, v3.PROGRAM_ID, "launchpad.rt", files, wasm);
    const b = await verify(conn, v3.POOL_PROGRAM_ID, "pool.rt", files, wasm);
    $("verify-result").textContent = a.same && b.same
      ? `✓ The deployed launchpad and pool are exactly what commit ${commit.slice(0, 10)} compiles to (${a.size} and ${b.size} bytes).`
      : `✗ Launchpad: ${a.why}; pool: ${b.why}. The programs were upgraded since, or not built from that commit.`;
    if (a.same && b.same) {
      sessionStorage.setItem(`verified:${commit}:${await deployedKey()}`, $("verify-result").textContent);
      await showVerified(commit);
    }
  } catch (e) {
    $("verify-result").textContent = `Couldn't verify: ${e.message}`;
  }
};

// ------------------------------------------------------------------- trade

for (const t of document.querySelectorAll(".tab[data-side]")) {
  t.onclick = () => {
    side = t.dataset.side;
    document.querySelectorAll(".tab[data-side]").forEach((x) => x.classList.toggle("active", x === t));
    updateQuote();
  };
}
for (const t of document.querySelectorAll(".tab[data-mode]")) {
  t.onclick = () => {
    mode = t.dataset.mode;
    document.querySelectorAll(".tab[data-mode]").forEach((x) => x.classList.toggle("active", x === t));
    updateQuote();
  };
}
$("amount").oninput = updateQuote;
$("slippage").oninput = updateQuote;

/** What the trade form would send now: { kind, a, b, text } or { error }. */
function plan() {
  const { curve, config: c } = open;
  const buy = side === "buy";
  const poolMode = curve.state === 2;
  const exactIn = mode === "in" || poolMode;
  // Exact in: buys pay quote, sells give tokens. Exact out: buys get tokens, sells get quote.
  const inQuote = buy === exactIn;
  $("amount-label").textContent = exactIn ? (buy ? `Pay (${c.quote.symbol})` : `Sell (${open.symbol})`) : (buy ? `Get (${open.symbol})` : `Get (${c.quote.symbol})`);
  $("trade").textContent = `${buy ? "Buy" : "Sell"}${poolMode ? " in the pool" : ""}`;
  const amount = parseAmount($("amount").value, inQuote ? c.quote.decimals : c.tokenDecimals);
  const slip = Number($("slippage").value);
  if (!amount || !(slip >= 0 && slip < 50)) return null;
  const keep = BigInt(Math.round((1 - slip / 100) * 10_000));
  const extra = BigInt(Math.round((1 + slip / 100) * 10_000));
  if (poolMode) {
    if (!pool) return null; // still loading
    const q = v3.quoteSwap(pool, buy ? 0 : 1, amount);
    if (q.error) return { error: v3.ERRORS[q.error] };
    const min = (q.out * keep) / 10_000n;
    return { pool: true, side: buy ? 0 : 1, amount, min, text: `≈ ${buy ? `${tokenText(c, q.out)} ${open.symbol}` : quoteText(c, q.out)} (at least ${buy ? tokenText(c, min) : quoteText(c, min)}); pool fee ${pct(pool.feeBps)}` };
  }
  // Quote at the next slot, the earliest the trade can land.
  const at = slot + 1n;
  const ref = REF && !REF.equals(wallet?.publicKey ?? v3.PROGRAM_ID);
  let kind, a, b;
  if (buy && exactIn) { kind = v3.KIND.buyExactIn; a = amount; b = 0n; }
  else if (buy) { kind = v3.KIND.buyExactOut; a = amount; b = 0n; }
  else if (exactIn) { kind = v3.KIND.sellExactIn; a = amount; b = 0n; }
  else { kind = v3.KIND.sellExactOut; a = amount; b = open.baseBal; }
  const q = v3.quoteTrade(c, curve, kind, a, kind === v3.KIND.buyExactOut ? 1n << 62n : b, at, ref);
  if (q.error) return { error: v3.ERRORS[q.error] };
  // A buy that would leave you no tokens (the sale's last, fee-in-tokens buy can) isn't worth sending.
  if (buy && q.receives === 0n) return { error: "this buy would get you no tokens after the fee" };
  if (kind === v3.KIND.buyExactIn) b = (q.receives * keep) / 10_000n;
  if (kind === v3.KIND.buyExactOut) b = (q.pays * extra) / 10_000n;
  if (kind === v3.KIND.sellExactIn) b = (q.gets * keep) / 10_000n;
  if (kind === v3.KIND.sellExactOut) b = (q.tokens * extra) / 10_000n;
  const feeText = (n) => (q.feeInBase ? `${tokenText(c, n)} ${open.symbol}` : quoteText(c, n));
  const fee = `fee ${feeText(q.fee)} (${pct(q.rate)})${ref ? `, ${feeText(q.referral)} of it to your referrer` : ""}`;
  const text = buy
    ? `${tokenText(c, q.receives)} ${open.symbol} for ${quoteText(c, q.pays)}; ${fee}${q.newSold === c.saleAmount ? "; this buy sells out the curve" : ""}`
    : `${tokenText(c, q.tokens)} ${open.symbol} for ${quoteText(c, q.gets)}; ${fee}`;
  return { kind, a, b, ref, text, feeInBase: q.feeInBase };
}

function updateQuote() {
  if (!open || open.baseBal === undefined) return;
  let p = null;
  try { p = plan(); } catch { p = null; }
  $("quote").textContent = p ? (p.error ? `✗ ${p.error}` : p.text) : "\u00a0";
  $("trade").disabled = !wallet || !p || !!p.error || open.curve.state === 1;
}

// Shows a launch again after an action, if the dialog still shows it
// (it may have been closed, or switched, while the transaction ran).
async function reshow(o) {
  if (open === o) await showDetail(o.curve.address);
}

$("trade").onclick = async () => {
  const p = plan();
  const o = open;
  if (!o) return;
  if (!p || p.error || !wallet) return;
  const { config: c, keys } = o;
  const me = wallet.publicKey;
  let tx;
  if (p.pool) {
    tx = v3.swapTx(keys.mint, c.quoteMint, me, p.side, p.amount, p.min, !!pool?.lpEnabled);
  } else {
    let referrer = null;
    // The referral share is paid in the fee's token: the referrer needs an account for it.
    const refMint = p.feeInBase ? keys.mint : c.quoteMint;
    if (p.ref && (await conn.getAccountInfo(v3.ata(REF, refMint)))) referrer = v3.ata(REF, refMint);
    // On an allow-list config, a referrer the partner hasn't allowed would be refused: leave them out.
    let entry = null;
    if (referrer && c.referrerAllowlist) {
      entry = v3.referrerEntry(c.address, REF);
      if (!(await conn.getAccountInfo(entry))) referrer = entry = null;
    }
    tx = v3.tradeTx(keys, c.quoteMint, me, p.kind, p.a, p.b, referrer, entry);
  }
  if (await send(tx, `${side === "buy" ? "Buy" : "Sell"} ${o.name}`)) await reshow(o);
};

/** What graduating into CPMM costs the caller: CPMM's create-pool fee (from its AmmConfig) and its rents. */
async function showCpmmCost(o) {
  const c = o.config;
  const k = v3.cpmmKeys(o.keys, c.quoteMint, c.cpmmIndex);
  const a = await patient(() => conn.getAccountInfo(k.ammConfig));
  if (open !== o || !a) return;
  const fee = v3.cpmmCreatePoolFee(a.data);
  o.cpmmFee = fee;
  $("graduate-cost").textContent = `Graduating creates the pool on Raydium's CPMM. Whoever graduates pays its create-pool fee, ${sol(fee)} SOL, and about 0.042 SOL of rent for its accounts (the pool, its observations, LP mint and vaults, and the locked LP's account), and gets nothing back for it: the platform or the creator is expected to. (The transaction lends ${sol(fee + v3.CPMM_RENT_ALLOWANCE)} SOL and gives back what CPMM doesn't use.) If nobody graduates it within about a day, anyone can graduate it into this launchpad's own pool instead, with its liquidity locked.`;
}
const sol = (lamports) => (Number(lamports) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 });

/** A CPMM launch's pool, once graduated: a link to it, and the creator fee anyone may collect into the curve. */
function showCpmm(o) {
  const c = o.config, curve = o.curve;
  const shown = v3.inCpmm(c, curve); // not after the fallback into pool v3
  $("cpmm-box").hidden = !shown;
  if (!shown) return;
  $("cpmm-link").href = v3.raydiumPoolUrl(curve.pool);
  $("cpmm-terms").textContent = `The liquidity is ${c.burnLp ? "burned LP: nobody can withdraw it" : "locked with this launch's authority for good"}. Raydium's creator fee on the pool's swaps goes to this launch: collecting it (anyone may) adds it to the rewards above, ${pct(c.lpCreatorBps)} creator / ${pct(10_000n - c.lpCreatorBps)} platform.`;
  $("cpmm-collect").hidden = !wallet?.publicKey;
}

$("cpmm-collect").onclick = async () => {
  const o = open;
  if (!o) return;
  // A collect sweeps the launch's accounts too, so they hold tokens only if
  // someone sent them some: then sweep those in (CPMM refuses a collect
  // when it owes nothing); otherwise collect from CPMM.
  const held = (await Promise.all([o.keys.mint, o.config.quoteMint].map((m) => patient(() => v3.fetchBalance(conn, o.keys.authority, m))))).some((n) => n > 0n);
  if (await send(v3.claimCpmmFeesTx(o.keys, o.config, wallet.publicKey, held), `Collect pool fees for ${o.name}`)) await reshow(o);
};

$("graduate-fallback").onclick = async () => {
  const o = open;
  if (!o) return;
  if (await send(v3.graduateTx(o.keys, o.config, wallet.publicKey), `Graduate ${o.name} into this launchpad's pool`)) {
    await loadLaunches();
    await reshow(o);
  }
};

$("graduate").onclick = async () => {
  const o = open;
  if (!o) return;
  const tx = o.config.graduateCpmm ? v3.graduateCpmmTx(o.keys, o.config, wallet.publicKey) : v3.graduateTx(o.keys, o.config, wallet.publicKey);
  if (await send(tx, `Graduate ${o.name}`)) {
    await loadLaunches();
    await reshow(o);
  }
};

/** Claims a side's fees: the quote ones, and the base ones on base-fee configs. */
async function claimBoth(keys, c, curve, platform) {
  const what = platform ? "Claim platform fees" : "Claim creator rewards";
  const [quote, base] = platform ? [curve.platformFees, curve.platformBaseFees] : [curve.creatorFees, curve.creatorBaseFees];
  let ok = true;
  if (quote > 0n) ok = !!(await send(v3.claimTx(keys, c.quoteMint, wallet.publicKey, platform), what)) && ok;
  if (base > 0n) ok = !!(await send(v3.claimBaseTx(keys, wallet.publicKey, platform), `${what} in tokens`)) && ok;
  return ok;
}

const claim = (platform) => async () => {
  const o = open;
  if (!o) return;
  if (await claimBoth(o.keys, o.config, o.curve, platform)) await reshow(o);
};
$("claim-creator").onclick = claim(false);
$("claim-platform").onclick = claim(true);
$("claim-vest").onclick = async () => {
  const o = open;
  if (!o) return;
  if (await send(v3.vestTx(o.keys, wallet.publicKey), "Claim vested tokens")) await reshow(o);
};
$("claim-lp").onclick = async () => {
  const o = open;
  if (!o) return;
  // Read what is claimable now, rather than trusting a render a refresh may be replacing.
  const me = wallet.publicKey;
  const pk = v3.poolKeys(o.keys.mint);
  const keys = [pk.pool, pk.creatorPosition, pk.platformPosition, v3.positionAddress(pk.pool, me)];
  const [pi, ...ps] = await conn.getMultipleAccountsInfo(keys);
  const p = v3.decodePool(pi?.data, pk.pool);
  const claims = p ? ps.map((a, i) => v3.decodePosition(a?.data, keys[i + 1])).filter((x) => x && x.owner.equals(me) && v3.claimable(p, x) > 0n) : [];
  if (!claims.length) return toast("No liquidity fees to claim yet.");
  for (const pos of claims) {
    await send(v3.poolClaimTx(o.keys.mint, o.config.quoteMint, pos.address, me), "Claim liquidity fees");
  }
  await reshow(o);
};
$("lp-add").onclick = async () => {
  const o = open;
  if (!o) return;
  const c = o.config;
  const q = parseAmount($("lp-quote").value, c.quote.decimals);
  if (!q) return toast("How much quote to add?", null, true);
  // Base in proportion, rounded up, with 1% room; the program takes only what the shares need.
  const base = (q * pool.base * 101n) / (pool.quote * 100n) + 1n;
  const tx = o.lpState
    ? v3.addLiquidityLpTx(o.keys.mint, c.quoteMint, wallet.publicKey, q, base, 1n)
    : v3.addLiquidityTx(o.keys.mint, c.quoteMint, wallet.publicKey, q, base, 1n);
  if (await send(tx, "Add liquidity")) await reshow(o);
};
$("lp-remove").onclick = async () => {
  const o = open;
  if (!o) return;
  const tx = o.lpState
    ? v3.removeLiquidityLpTx(o.keys.mint, o.config.quoteMint, wallet.publicKey, o.myLp, 0n, 0n)
    : v3.removeLiquidityTx(o.keys.mint, o.config.quoteMint, wallet.publicKey, o.myShares, 0n, 0n);
  if (await send(tx, "Remove liquidity")) await reshow(o);
};
$("lp-enable").onclick = async () => {
  const o = open;
  if (!o) return;
  if (await send(v3.enableLpTx(o.keys.mint, wallet.publicKey), "Enable LP tokens")) await reshow(o);
};
$("lp-stake").onclick = async () => {
  const o = open;
  if (!o) return;
  if (await send(v3.stakeTx(o.keys.mint, wallet.publicKey, o.myLp), "Stake LP")) await reshow(o);
};
$("lp-unstake").onclick = async () => {
  const o = open;
  if (!o) return;
  if (await send(v3.unstakeTx(o.keys.mint, wallet.publicKey, o.myShares), "Unstake LP")) await reshow(o);
};

// --------------------------------------------------------------- dashboard

/** Slots as a rough duration (devnet makes about 2.5 slots a second). */
const slotsText = (n) => {
  const sec = Number(n) * 0.4;
  if (sec < 90) return `${Math.round(sec)} s`;
  if (sec < 5400) return `${Math.round(sec / 60)} min`;
  if (sec < 172800) return `${(sec / 3600).toFixed(1)} h`;
  return `${(sec / 86400).toFixed(1)} days`;
};

/** Sums amounts per quote token: "1.2 tUSDC + 0.5 SOL". */
function sumText(items) {
  const by = new Map();
  for (const [c, n] of items) {
    if (n === 0n) continue;
    const k = c.quoteMint.toBase58();
    by.set(k, { c, n: (by.get(k)?.n ?? 0n) + n });
  }
  return by.size ? [...by.values()].map(({ c, n }) => quoteText(c, n)).join(" + ") : "0";
}

let dashLoading = null;
async function loadDashboard() {
  if (!wallet) {
    $("dash-tiles").textContent = "";
    $("dash-list").replaceChildren(Object.assign(document.createElement("p"), { className: "muted", textContent: "Connect a wallet to see the launches you created and the rewards they earn." }));
    return;
  }
  if (dashLoading) return dashLoading;
  dashLoading = (async () => {
    $("dash-list").replaceChildren(Object.assign(document.createElement("p"), { className: "muted", textContent: "Loading…" }));
    await loadLaunches();
    const me = wallet.publicKey;
    const mine = launches.filter((l) => l.curve.creator.equals(me));
    const platform = launches.filter((l) => l.config.feeRecipient.equals(me) && (l.curve.platformFees > 0n || l.curve.platformBaseFees > 0n));
    // Graduated launches: their pools and the creator's locked positions.
    const grads = mine.filter((l) => l.curve.state === 2);
    const pks = grads.map((l) => v3.poolKeys(v3.launchKeys(l.curve.address).mint));
    const infos = pks.length ? await conn.getMultipleAccountsInfo(pks.flatMap((k) => [k.pool, k.creatorPosition])) : [];
    grads.forEach((l, i) => {
      l.pool = v3.decodePool(infos[2 * i]?.data, pks[i].pool);
      l.position = v3.decodePosition(infos[2 * i + 1]?.data, pks[i].creatorPosition);
      l.lpFees = l.pool && l.position ? v3.claimable(l.pool, l.position) : 0n;
    });
    for (const l of mine) l.vestDue = v3.vested(l.config, l.curve, slot);

    const tile = (k, v, sub) => {
      const d = Object.assign(document.createElement("div"), { className: "tile" });
      d.append(Object.assign(document.createElement("span"), { textContent: k }), Object.assign(document.createElement("strong"), { textContent: v }));
      if (sub) d.append(Object.assign(document.createElement("small"), { className: "muted", textContent: sub }));
      return d;
    };
    $("dash-tiles").replaceChildren(
      tile("Launches", String(mine.length), `${mine.filter((l) => l.curve.state === 0).length} trading · ${grads.length} graduated`),
      tile("Unclaimed rewards", sumText(mine.map((l) => [l.config, l.curve.creatorFees])) + (mine.some((l) => l.curve.creatorBaseFees > 0n) ? " + tokens" : ""), "your share of every trading fee"),
      tile("Locked liquidity fees", sumText(grads.map((l) => [l.config, l.lpFees ?? 0n])), "from your locked pool positions"),
      tile("Vesting to claim", (() => {
        const due = mine.filter((l) => l.vestDue > 0n);
        if (!due.length) return "nothing yet";
        return due.length === 1 ? `${charts.compact(Number(due[0].vestDue) / 10 ** Number(due[0].config.tokenDecimals))} ${due[0].symbol}` : `${due.length} launches`;
      })(), "tokens unlocked and not yet claimed"),
    );

    const list = $("dash-list");
    list.textContent = "";
    if (!mine.length && !platform.length) {
      const p = Object.assign(document.createElement("p"), { className: "muted", textContent: "You haven't launched a token yet. " });
      const go = Object.assign(document.createElement("button"), { className: "btn", textContent: "Launch one" });
      go.onclick = () => showView("launch");
      p.append(go);
      list.append(p);
    }
    for (const l of mine) list.append(dashRow(l));
    if (platform.length) {
      list.append(Object.assign(document.createElement("h3"), { className: "dash-sub", textContent: "Platform fees you can claim" }));
      for (const l of platform) list.append(platformRow(l));
    }
  })();
  try { await dashLoading; } catch (e) { $("dash-list").textContent = `Couldn't load: ${e.message}`; } finally { dashLoading = null; }
}
$("dash-refresh").onclick = loadDashboard;

function claimButton(text, run) {
  const b = Object.assign(document.createElement("button"), { className: "btn", textContent: text });
  b.onclick = async (e) => {
    e.stopPropagation();
    b.disabled = true;
    const ok = await run();
    b.disabled = false;
    if (ok) await loadDashboard();
  };
  return b;
}

function dashRow(l) {
  const c = l.config;
  const keys = { ...v3.launchKeys(l.curve.address), config: c.address };
  const row = Object.assign(document.createElement("div"), { className: "dash-row card" });
  row.dataset.curve = l.curve.address.toBase58();
  const head = Object.assign(document.createElement("div"), { className: "dash-head" });
  const h = document.createElement("h3");
  h.textContent = `${l.name} `;
  h.append(Object.assign(document.createElement("span"), { className: "muted", textContent: l.symbol }),
    Object.assign(document.createElement("span"), { className: `badge state-${l.curve.state}`, textContent: v3.STATES[l.curve.state] }));
  const openBtn = Object.assign(document.createElement("button"), { className: "btn ghost", textContent: "Open →" });
  openBtn.onclick = () => showDetail(l.curve.address);
  head.append(h, openBtn);

  const raised = l.curve.state > 0 ? c.threshold : l.curve.reserve;
  const progress = Object.assign(document.createElement("div"), { className: "progress" });
  const bar = document.createElement("i");
  bar.style.width = `${Math.min(100, (Number(raised) / Number(c.threshold)) * 100)}%`;
  progress.append(bar);
  const sub = Object.assign(document.createElement("p"), { className: "muted small", textContent: `Raised ${quoteText(c, raised)} of ${quoteText(c, c.threshold)} · ${pct(c.creatorShareBps)} of every fee is yours` });

  const cells = Object.assign(document.createElement("div"), { className: "dash-cells" });
  const cell = (k, v, button) => {
    const d = Object.assign(document.createElement("div"), { className: "dash-cell" });
    d.append(Object.assign(document.createElement("span"), { textContent: k }), Object.assign(document.createElement("strong"), { textContent: v }));
    if (button) d.append(button);
    return d;
  };
  const rewards = c.baseFees ? `${quoteText(c, l.curve.creatorFees)} + ${tokenText(c, l.curve.creatorBaseFees)} ${l.symbol}` : quoteText(c, l.curve.creatorFees);
  cells.append(cell("Rewards claimable", rewards,
    l.curve.creatorFees > 0n || l.curve.creatorBaseFees > 0n ? claimButton("Claim rewards", () => claimBoth(keys, c, l.curve, false)) : null));
  if (l.curve.state === 2) {
    cells.append(cell("Locked liquidity fees", quoteText(c, l.lpFees ?? 0n),
      l.lpFees > 0n ? claimButton("Claim fees", () => send(v3.poolClaimTx(keys.mint, c.quoteMint, l.position.address, wallet.publicKey), "Claim liquidity fees")) : null));
  }
  if (c.vestAmount > 0n) {
    cells.append(cell("Vesting claimable", `${tokenText(c, l.vestDue)} ${l.symbol}`,
      l.vestDue > 0n ? claimButton("Claim vesting", () => send(v3.vestTx(keys, wallet.publicKey), "Claim vested tokens")) : null));
  }
  row.append(head, sub, progress, cells);
  if (c.vestAmount > 0n) row.append(vestSchedule(l));
  return row;
}

/** The vesting timeline: cliff, linear unlock, claimed and unlocked so far. */
function vestSchedule(l) {
  const c = l.config, curve = l.curve;
  const d = Object.assign(document.createElement("div"), { className: "vest" });
  const total = c.vestCliff + c.vestDuration || 1n;
  const track = Object.assign(document.createElement("div"), { className: "vest-track" });
  const cliff = Object.assign(document.createElement("i"), { className: "vest-cliff" });
  cliff.style.width = `${(Number(c.vestCliff) / Number(total)) * 100}%`;
  track.append(cliff);
  let text;
  if (curve.state !== 2) {
    text = `${tokenText(c, c.vestAmount)} ${l.symbol} vest after graduation: nothing for ${c.vestCliff} slots (≈${slotsText(c.vestCliff)}), then evenly over ${c.vestDuration} slots (≈${slotsText(c.vestDuration)}).`;
  } else {
    const e = slot > curve.graduationSlot ? slot - curve.graduationSlot : 0n;
    const now = Object.assign(document.createElement("i"), { className: "vest-now" });
    now.style.left = `${Math.min(100, (Number(e) / Number(total)) * 100)}%`;
    const unlocked = curve.vestClaimed + l.vestDue;
    const claimed = Object.assign(document.createElement("i"), { className: "vest-claimed" });
    const frac = (n) => (c.vestAmount > 0n ? Number((n * 10_000n) / c.vestAmount) / 100 : 0);
    // Claimed and unlocked, drawn over the unlock part of the track.
    const span = (Number(c.vestDuration) / Number(total)) * 100;
    const left = 100 - span;
    claimed.style.left = `${left}%`;
    claimed.style.width = `${(frac(curve.vestClaimed) / 100) * span}%`;
    const open_ = Object.assign(document.createElement("i"), { className: "vest-open" });
    open_.style.left = `${left + (frac(curve.vestClaimed) / 100) * span}%`;
    open_.style.width = `${(frac(l.vestDue) / 100) * span}%`;
    track.append(claimed, open_, now);
    const cliffEnd = curve.graduationSlot + c.vestCliff, fullEnd = cliffEnd + c.vestDuration;
    text = e < c.vestCliff
      ? `Cliff: unlocking starts at slot ${cliffEnd} (in ≈${slotsText(cliffEnd - slot)}). ${tokenText(c, c.vestAmount)} ${l.symbol} in all.`
      : `${tokenText(c, curve.vestClaimed)} claimed · ${tokenText(c, l.vestDue)} claimable · ${tokenText(c, c.vestAmount - unlocked)} still locked${slot < fullEnd ? `, fully unlocked at slot ${fullEnd} (in ≈${slotsText(fullEnd - slot)})` : ""}.`;
  }
  d.append(Object.assign(document.createElement("span"), { className: "muted small", textContent: "Vesting" }), track,
    Object.assign(document.createElement("p"), { className: "muted small", textContent: text }));
  return d;
}

function platformRow(l) {
  const c = l.config;
  const keys = { ...v3.launchKeys(l.curve.address), config: c.address };
  const row = Object.assign(document.createElement("div"), { className: "line dash-line" });
  const owed = l.curve.platformBaseFees > 0n ? `${quoteText(c, l.curve.platformFees)} + ${tokenText(c, l.curve.platformBaseFees)} ${l.symbol}` : quoteText(c, l.curve.platformFees);
  row.append(Object.assign(document.createElement("span"), { textContent: `${l.name} (${l.symbol}): ${owed}` }),
    claimButton("Claim", () => claimBoth(keys, c, l.curve, true)));
  return row;
}

// ---------------------------------------------------------- holder rewards
//
// On a config with a holders' share: what is staked, the wallet's stake and
// rewards, the unstake lock counting down, an ESTIMATE of the yearly return
// from recent trades, and stake / unstake / claim.

const SLOT_SECONDS = 0.4;
let stake = null; // { o, pos, est } for the open launch

/** When a waiting stake starts earning, or that a claim starts it. */
function activationText(pos) {
  const st = v3.holderActivation(pos, slot);
  if (!st) return "";
  if (st === "due") return `${tokenText(stake.o.config, pos.inactive)} tokens are ready to earn: press "Start earning" (it costs only the network fee). `;
  const left = pos.activateSlot - slot;
  return `${tokenText(stake.o.config, pos.inactive)} tokens start earning in ${left} slot${left === 1n ? "" : "s"}, from trades after that (a new stake earns nothing from trades in its own block). `;
}

function lockText(unlockSlot) {
  const left = unlockSlot - slot;
  if (left <= 0n) return "Unlocked: you can unstake.";
  const secs = Math.ceil(Number(left) * SLOT_SECONDS);
  return `Locked for about ${secs >= 60 ? `${Math.floor(secs / 60)} min ${secs % 60} s` : `${secs} s`} more (${left} slots): a stake locks for ${v3.HOLDER_LOCK_SLOTS} slots, so nobody can stake just around one trade.`;
}

async function showStaking(o) {
  const c = o.config;
  const fake = params.has("layout-test");
  $("stake-box").hidden = !(c.holderShareBps > 0n) && !fake;
  if ($("stake-box").hidden) { stake = null; return; }
  const curve = fake && !(c.holderShareBps > 0n)
    ? { ...o.curve, holderStaked: (1n << 62n) + 12345n, holderAcc: 0n, holderFees: 1n << 61n }
    : o.curve;
  const share = fake && !(c.holderShareBps > 0n) ? 5_000n : c.holderShareBps;
  $("s-terms").textContent = `${pct(share)} of every trading fee goes to holders who stake ${o.symbol || "the token"}, in proportion to their stake, until graduation. A stake earns from about a second after it, once you claim (or stake or unstake) after that. Nothing is taken while less than ${tokenText(c, v3.minStaked(c))} tokens (0.1% of the sale) are staked and earning.`;
  $("s-total").textContent = `${tokenText(c, curve.holderStaked)} tokens`;
  let pos = null;
  if (wallet) {
    const at = v3.holderPosition(o.curve.address, wallet.publicKey);
    pos = v3.decodeHolder((await conn.getAccountInfo(at))?.data, at);
  }
  if (fake && !pos) pos = { staked: (1n << 62n) + 999n, snapshot: 0n, pending: (1n << 62n) + 7n, unlockSlot: slot + 120n, inactive: (1n << 61n) + 5n, activateSlot: slot + 2n };
  const claimable = pos ? v3.holderClaimable(curve, pos) : 0n;
  $("s-mine").textContent = pos ? `${tokenText(c, pos.staked + pos.inactive)} tokens` : wallet ? "none" : "connect a wallet";
  $("s-claimable").textContent = quoteText(c, claimable);
  stake = { o, pos, curve, claimable };
  showStakeState();
  // The estimate: from the trades the page has read, at the current price.
  let est = null;
  if (curve.state === 0) try {
    const trades = o.trades ?? (o.trades = await v3.fetchTrades(conn, o.curve.address, 60, tradeCache));
    const price = curve.state === 2 ? null : v3.priceFloat(c, curve.sold < c.saleAmount ? curve.sold : c.saleAmount - 1n);
    est = price ? v3.holderEstimate({ ...c, holderShareBps: share }, curve, trades, price) : null;
  } catch { /* the estimate is optional */ }
  $("s-estimate").textContent = curve.state !== 0
    ? "Trading on the curve has ended: no new rewards. You can still claim and unstake."
    : est
      ? `Estimate, not a promise: if trading continued as in the last ${est.trades} trades (${Math.max(1, Math.round(est.spanSeconds / 60))} min), stakers would earn about ${(est.rate * 100).toLocaleString(undefined, { maximumFractionDigits: 1 })}% a year at today's price (${quoteText(c, BigInt(Math.round(est.perYear)))} a year shared by all). Volume changes; the curve ends at graduation.`
      : "Estimate: not enough recent trades (or stake) to estimate a return.";
  stake = { o, pos, curve, claimable };
  const mine = wallet && !fake;
  $("s-stake").disabled = !mine || curve.state !== 0;
  showStakeState();
}

/** The lock and activation lines and the buttons that depend on the slot. */
function showStakeState() {
  const { pos, claimable = 0n } = stake;
  const mine = wallet && !params.has("layout-test");
  const held = pos ? pos.staked + pos.inactive : 0n;
  $("s-lock").textContent = held > 0n ? activationText(pos) + lockText(pos.unlockSlot) : "";
  const due = v3.holderActivation(pos, slot) === "due";
  $("s-claim").textContent = claimable === 0n && due ? "Start earning" : "Claim";
  $("s-claim").disabled = !mine || (claimable === 0n && !due);
  $("s-unstake").disabled = !mine || held === 0n || pos.unlockSlot > slot;
}

function stakeAmount(max) {
  const c = stake.o.config;
  const a = parseAmount($("s-amount").value, c.tokenDecimals);
  if (a === null || a === 0n) { toast("Enter an amount of tokens.", null, true); return null; }
  if (max !== undefined && a > max) { toast(`That's more than the ${tokenText(c, max)} tokens you have there.`, null, true); return null; }
  return a;
}

$("s-stake").onclick = async () => {
  if (!stake) return;
  const o = stake.o;
  const held = await v3.fetchBalance(conn, wallet.publicKey, o.keys.mint);
  const a = stakeAmount(held);
  if (a === null) return;
  if (await send(v3.holderStakeTx(o.keys, wallet.publicKey, a), "Stake")) await reshow(o);
};
$("s-unstake").onclick = async () => {
  if (!stake?.pos) return;
  const a = stakeAmount(stake.pos.staked + stake.pos.inactive);
  if (a === null) return;
  if (await send(v3.holderUnstakeTx(stake.o.keys, wallet.publicKey, a), "Unstake")) await reshow(stake.o);
};
$("s-claim").onclick = async () => {
  if (!stake) return;
  const o = stake.o;
  const what = $("s-claim").textContent === "Start earning" ? "Start earning" : "Claim holder rewards";
  if (await send(v3.holderClaimTx(o.keys, o.config.quoteMint, wallet.publicKey), what)) await reshow(o);
};

// -------------------------------------------------------- platform console
//
// For a partner: the configs they own (their terms), each config's launches
// with what they raised, their trade volume and the platform fees owed, the
// allow-list of a config that has one, and a form for a new config with its
// curve and fee schedule drawn as it is filled in. ?partner=<wallet> shows
// another partner's console, read only.

const PARTNER = (() => { try { return params.get("partner") ? new PublicKey(params.get("partner")) : null; } catch { return null; } })();
const partnerKey = () => PARTNER ?? wallet?.publicKey ?? null;
const isMe = (k) => !!wallet && k.equals(wallet.publicKey);
const volumes = new Map(); // curve → quote moved by its trades, as counted
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
let platLoading = null;

async function loadPlatform() {
  if (platLoading) return platLoading;
  platLoading = (async () => {
    const me = partnerKey();
    await loadConfigs();
    fillTemplates();
    if (!me) {
      $("plat-who").textContent = "Connect the wallet that owns your configs, or create your first one below.";
      $("plat-tiles").textContent = "";
      $("plat-configs").textContent = "";
      return;
    }
    $("plat-who").textContent = `Configs owned by ${short(me.toBase58())}${isMe(me) ? " (you)" : " · read only"}`;
    $("plat-configs").replaceChildren(el("p", { className: "muted", textContent: "Loading…" }));
    await loadLaunches();
    const mine = configs.filter((c) => c.partner.equals(me)).sort((a, b) => Number(a.id - b.id));
    const on = (c) => [...(params.has("layout-test") ? layoutTestRows(c) : []), ...launches.filter((l) => l.curve.config.equals(c.address))];
    const all = mine.flatMap((c) => on(c));
    $("plat-tiles").replaceChildren(
      tile("Configs", String(mine.length), `${mine.filter((c) => c.referrerAllowlist).length} with an allow-list`),
      tile("Launches", String(all.length), `${all.filter((l) => l.curve.state === 0).length} trading · ${all.filter((l) => l.curve.state === 2).length} graduated`),
      tile("Raised", sumText(all.map((l) => [l.config, raised(l)])), "on your configs' curves"),
      tile("Platform fees to claim", sumText(all.map((l) => [l.config, l.curve.platformFees])) + (all.some((l) => l.curve.platformBaseFees > 0n) ? " + tokens" : ""), "your share of every trading fee"),
    );
    const list = $("plat-configs");
    list.textContent = "";
    if (!mine.length) list.append(el("p", { className: "muted", textContent: "No configs yet: create one below." }));
    for (const c of mine) list.append(configCard(c, on(c)));
  })();
  try { await platLoading; } catch (e) { $("plat-configs").textContent = `Couldn't load: ${e.message}`; } finally { platLoading = null; }
}
$("plat-refresh").onclick = loadPlatform;

function tile(k, v, sub) {
  const d = el("div", { className: "tile" }, el("span", { textContent: k }), el("strong", { textContent: v }));
  if (sub) d.append(el("small", { className: "muted", textContent: sub }));
  return d;
}

/** Worst-case rows for the layout test (?layout-test): the longest names, the largest amounts. */
const layoutTestRows = (c) => [0, 2].map((state) => ({
  name: ["W".repeat(32), "Ünïcödé naмe wíth wide glyphs ✦✦"][state / 2], symbol: "WWWWWWWWWW", config: c, uri: "",
  curve: { address: c.address, config: c.address, mint: null, state, reserve: (1n << 62n) + 12345n, platformFees: (1n << 62n) + 6789n, platformBaseFees: state ? (1n << 62n) : 0n },
}));

/** What a launch has raised: its reserve, or the whole raise once graduated. */
const raised = (l) => (l.curve.state === 2 ? l.config.threshold : l.curve.reserve);

function configCard(c, ls) {
  const card = el("div", { className: "dash-row card plat-config" });
  card.dataset.config = c.address.toBase58();
  const flags = [c.quote.symbol, ...(c.referrerAllowlist ? ["allow-list"] : []), ...(c.baseFees ? ["fees in both"] : []), ...(c.holderShareBps > 0n ? [`holders ${pct(c.holderShareBps)}`] : [])];
  const link = el("a", { className: "mono muted", href: explorer("address", c.address.toBase58()), target: "_blank", rel: "noopener", textContent: short(c.address.toBase58()) });
  card.append(el("div", { className: "dash-head" },
    el("h3", {}, `Config #${c.id}`, ...flags.map((f) => el("span", { className: "badge", textContent: f }))), link));
  const terms = el("details", { className: "plat-terms" }, el("summary", { textContent: "Terms" }),
    el("div", { className: "terms" }, ...configLines(c).map((t) => el("div", { textContent: t }))));
  card.append(terms);
  if (!isMe(c.feeRecipient)) card.append(el("p", { className: "hint", textContent: `Platform fees go to ${short(c.feeRecipient.toBase58())}: that wallet claims them.` }));

  // Launches.
  const head = el("div", { className: "plat-sub" }, el("h4", { textContent: `Launches (${ls.length})` }));
  const count = el("button", { className: "btn ghost vol-count", textContent: "Count volume" });
  if (ls.length) head.append(count);
  card.append(head);
  const rows = ls.map((l) => launchRow(c, l));
  const table = el("div", { className: "plat-launches" }, ...rows.slice(0, 8));
  if (rows.length > 8) {
    const more = el("button", { className: "btn ghost", textContent: `Show all ${rows.length}` });
    more.onclick = () => { table.replaceChildren(...rows); };
    table.append(more);
  }
  card.append(table);
  count.onclick = async () => {
    count.disabled = true;
    // One launch at a time, each transaction read once (the trade cache): gentle on the RPC.
    for (const [i, l] of ls.entries()) {
      count.textContent = `Counting ${i + 1}/${ls.length}…`;
      try {
        const trades = await v3.fetchTrades(conn, l.curve.address, 100, tradeCache);
        volumes.set(l.curve.address.toBase58(), trades.reduce((a, t) => a + t.quote, 0n));
      } catch (e) {
        toast(`Volume of ${l.name}: ${explain(e)}`, null, true);
        break;
      }
      const cell = card.querySelector(`.plat-launch[data-curve="${l.curve.address.toBase58()}"] .vol`);
      if (cell) cell.textContent = volumeText(c, l);
    }
    count.textContent = "Volume counted";
    const total = ls.reduce((a, l) => a + (volumes.get(l.curve.address.toBase58()) ?? 0n), 0n);
    head.querySelector("h4").textContent = `Launches (${ls.length}) · ${quoteText(c, total)} traded`;
  };

  if (c.referrerAllowlist) card.append(allowList(c));
  return card;
}

const volumeText = (c, l) => {
  const v = volumes.get(l.curve.address.toBase58());
  return v === undefined ? "—" : `${quoteText(c, v)} traded`;
};

function launchRow(c, l) {
  const row = el("div", { className: "plat-launch" });
  row.dataset.curve = l.curve.address.toBase58();
  const name = el("button", { className: "linkish", textContent: `${l.name} (${l.symbol})` });
  name.onclick = () => showDetail(l.curve.address);
  const owed = l.curve.platformBaseFees > 0n ? `${quoteText(c, l.curve.platformFees)} + ${tokenText(c, l.curve.platformBaseFees)} ${l.symbol}` : quoteText(c, l.curve.platformFees);
  row.append(
    el("span", { className: "plat-name" }, name, el("span", { className: `badge state-${l.curve.state}`, textContent: v3.STATES[l.curve.state] })),
    el("span", { className: "muted", textContent: `raised ${quoteText(c, raised(l))}` }),
    el("span", { className: "muted vol", textContent: volumeText(c, l) }),
    el("span", { className: "owed", textContent: `to claim ${owed}` }),
  );
  if (isMe(c.feeRecipient) && (l.curve.platformFees > 0n || l.curve.platformBaseFees > 0n)) {
    const keys = { ...v3.launchKeys(l.curve.address), config: c.address };
    const b = el("button", { className: "btn claim", textContent: "Claim" });
    b.onclick = async () => {
      b.disabled = true;
      if (await claimBoth(keys, c, l.curve, true)) await loadPlatform();
      b.disabled = false;
    };
    row.append(b);
  }
  return row;
}

function allowList(c) {
  const box = el("div", { className: "plat-allow" }, el("div", { className: "plat-sub" }, el("h4", { textContent: "Allowed referrers" })));
  const list = el("div", { className: "plat-entries" }, el("p", { className: "muted", textContent: "Loading…" }));
  box.append(list);
  const mine = isMe(c.partner);
  const show = async () => {
    let entries;
    try { entries = await v3.fetchReferrerEntries(conn, c.address); } catch (e) { list.textContent = `Couldn't load: ${explain(e)}`; return; }
    list.replaceChildren(...(entries.length ? entries.map((e) => {
      const row = el("div", { className: "plat-entry" }, el("span", { className: "mono", textContent: e.owner.toBase58() }));
      row.dataset.owner = e.owner.toBase58();
      if (mine) {
        const b = el("button", { className: "btn ghost", textContent: "Revoke" });
        b.onclick = async () => {
          b.disabled = true;
          if (await send(v3.revokeReferrerTx(c.address, wallet.publicKey, e.owner), "Revoke referrer")) await show();
          b.disabled = false;
        };
        row.append(b);
      }
      return row;
    }) : [el("p", { className: "muted", textContent: "No one yet: trades on this config pay no referral until you allow a referrer." })]));
  };
  if (mine) {
    const input = el("input", { className: "mono", placeholder: "Referrer's wallet address" });
    const add = el("button", { className: "btn", textContent: "Allow" });
    add.onclick = async () => {
      let owner;
      try { owner = new PublicKey(input.value.trim()); } catch { return toast("That isn't a wallet address.", null, true); }
      add.disabled = true;
      if (await send(v3.allowReferrerTx(c.address, wallet.publicKey, owner), "Allow referrer")) { input.value = ""; await show(); }
      add.disabled = false;
    };
    box.append(el("div", { className: "plat-add" }, input, add),
      el("p", { className: "hint", textContent: "Each entry holds a little rent (about 0.0015 SOL), returned when you revoke it. Referral pays to token accounts that the allowed wallet owns." }));
  }
  show();
  return box;
}

// ------------------------------------------------------------- new config

/** The defaults when there's no config to start from: a SOL raise. */
const DEFAULT_TERMS = {
  quoteMint: v3.NATIVE_MINT, quote: { decimals: 9n, symbol: "SOL" },
  tokenDecimals: 6n, totalSupply: 1_100_000_000_000_000n, vestAmount: 0n, vestCliff: 0n, vestDuration: 0n,
  migrationFeeBps: 200n, migrationCreatorBps: 5_000n, lpCreatorBps: 5_000n, poolFeeBps: 30n, metadataPolicy: 1n,
  feeMode: 1n, feeStartBps: 500n, feeEndBps: 100n, feePeriod: 1_500n, feeReductionBps: 0n,
  dynMaxBps: 0n, dynFactor: 0n, dynHalfLife: 0n, creatorShareBps: 3_000n, referralShareBps: 2_000n, holderShareBps: 0n,
  baseFees: false, referrerAllowlist: false,
  // 800M tokens from 0.000000028 SOL each until they raise 80 SOL.
  segments: [v3.segmentFor(800_000_000_000_000n, 0.000000028 * 1e9 / 1e6, 80_000_000_000n)],
};

const F = (id) => $(`cf-${id}`);
let quotes = []; // [{ mint, quote }]
const quoteOf = () => (F("quote").value === "other" ? null : quotes[Number(F("quote").value)]);
let otherQuote = null; // { mint, quote } for a typed mint

function fillTemplates() {
  const sel = F("template");
  const keep = sel.value;
  sel.replaceChildren(el("option", { value: "default", textContent: "Defaults (SOL raise)" }),
    ...configs.map((c, i) => el("option", { value: String(i), textContent: `Config #${c.id} ${short(c.address.toBase58())} · ${c.quote.symbol} · raises ${quoteText(c, c.threshold)}` })));
  const seen = new Map([[v3.NATIVE_MINT.toBase58(), { mint: v3.NATIVE_MINT, quote: { decimals: 9n, symbol: "SOL" } }]]);
  for (const c of configs) if (!seen.has(c.quoteMint.toBase58())) seen.set(c.quoteMint.toBase58(), { mint: c.quoteMint, quote: c.quote });
  quotes = [...seen.values()];
  const q = F("quote").value;
  F("quote").replaceChildren(...quotes.map((x, i) => el("option", { value: String(i), textContent: x.quote.symbol })), el("option", { value: "other", textContent: "Other mint…" }));
  if (q) F("quote").value = q;
  if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
  if (!F("decimals").value) applyTemplate();
}

const whole = (n, d) => (Number(n) / 10 ** Number(d)).toString();
const bpsText = (b) => (Number(b) / 100).toString();

function applyTemplate() {
  const v = F("template").value;
  const t = v === "default" || !configs[Number(v)] ? DEFAULT_TERMS : configs[Number(v)];
  const qi = quotes.findIndex((x) => x.mint.equals(t.quoteMint));
  F("quote").value = qi >= 0 ? String(qi) : "0";
  showOther();
  const qd = t.quote.decimals, td = t.tokenDecimals;
  const segs = t.segments.map((g) => (Array.isArray(g) ? g : [g.end, g.vq, g.vt]));
  const c = previewOf(t, segs);
  F("decimals").value = String(td);
  F("supply").value = whole(t.totalSupply, td);
  F("sale").value = whole(c.saleAmount, td);
  F("start").value = String(Number((Number(segs[0][1]) / Number(segs[0][2]) * 10 ** Number(td - qd)).toPrecision(6)));
  F("raise").value = whole(c.threshold, qd);
  F("segments").value = segs.map((g) => g.join(" ")).join("\n");
  F("schedule").value = String(t.feeMode);
  F("fee-start").value = bpsText(t.feeStartBps);
  F("fee-end").value = bpsText(t.feeEndBps);
  F("period").value = String(t.feePeriod);
  F("reduction").value = bpsText(t.feeReductionBps);
  F("dyn-max").value = bpsText(t.dynMaxBps);
  F("dyn-factor").value = String(t.dynFactor);
  F("dyn-half").value = String(t.dynHalfLife);
  F("creator").value = bpsText(t.creatorShareBps);
  F("referral").value = bpsText(t.referralShareBps);
  F("holder").value = bpsText(t.holderShareBps ?? 0n);
  F("allowlist").checked = !!t.referrerAllowlist;
  F("base-fees").checked = !!t.baseFees;
  F("mig-fee").value = bpsText(t.migrationFeeBps);
  F("mig-creator").value = bpsText(t.migrationCreatorBps);
  F("lp-creator").value = bpsText(t.lpCreatorBps);
  F("pool-fee").value = bpsText(t.poolFeeBps);
  // A config read from the chain says graduateCpmm and burnLp (DEFAULT_TERMS: neither).
  F("graduate").value = t.graduateCpmm ? (t.burnLp ? "cpmm-burn" : "cpmm") : "own";
  F("pool-fee").disabled = !!t.graduateCpmm;
  F("vest").value = whole(t.vestAmount, td);
  F("cliff").value = String(t.vestCliff);
  F("duration").value = String(t.vestDuration);
  F("policy").value = String(t.metadataPolicy);
  updateNewConfig();
}

/** previewConfig's numbers, or zeros when the segments don't check (so the form still fills). */
function previewOf(t, segs) {
  const out = v3.previewConfig({ ...t, segments: segs });
  return out.error ? { saleAmount: segs[segs.length - 1][0], threshold: 0n } : out;
}

function showOther() {
  const other = F("quote").value === "other";
  F("quote-other").hidden = other ? false : true;
  $("cf-quote-other-label").hidden = !other;
}

/** The form as a config's numbers: { p, quoteMint, quote, error }. */
function readNewConfig() {
  const q = F("quote").value === "other" ? otherQuote : quoteOf();
  if (!q) return { error: "Enter the quote mint's address." };
  const int = (id, what) => {
    const t = F(id).value.trim();
    if (!/^\d+$/.test(t)) throw new Error(`${what}: a whole number, please`);
    return BigInt(t);
  };
  const amount = (id, d, what) => {
    const n = parseAmount(F(id).value, d);
    if (n === null) throw new Error(`${what}: that isn't a number (at most ${d} decimals)`);
    return n;
  };
  const bps = (id, what) => amount(id, 2n, what);
  try {
    const decimals = int("decimals", "Token decimals");
    const segments = F("segments").value.trim().split("\n").filter((x) => x.trim()).map((line) => {
      const parts = line.trim().split(/\s+/);
      if (parts.length !== 3 || !parts.every((x) => /^\d+$/.test(x))) throw new Error("Segments: three whole numbers per line (end vq vt)");
      return parts.map(BigInt);
    });
    const recipient = F("recipient").value.trim(), leftover = F("leftover").value.trim();
    const key = (t, what) => { if (!t) return wallet?.publicKey ?? null; try { return new PublicKey(t); } catch { throw new Error(`${what}: that isn't an address`); } };
    const p = {
      tokenDecimals: decimals, totalSupply: amount("supply", decimals, "Total supply"),
      vestAmount: amount("vest", decimals, "Vesting"), vestCliff: int("cliff", "Cliff"), vestDuration: int("duration", "Duration"),
      migrationFeeBps: bps("mig-fee", "Migration fee"), migrationCreatorBps: bps("mig-creator", "Creator's part"),
      lpCreatorBps: bps("lp-creator", "Creator's locked LP"), poolFeeBps: bps("pool-fee", "Pool fee"),
      metadataPolicy: BigInt(F("policy").value),
      feeMode: BigInt(F("schedule").value), feeStartBps: bps("fee-start", "Start fee"), feeEndBps: bps("fee-end", "End fee"),
      feePeriod: int("period", "Period"), feeReductionBps: bps("reduction", "Cut per step"),
      dynMaxBps: bps("dyn-max", "Volatility fee"), dynFactor: int("dyn-factor", "Volatility factor"), dynHalfLife: int("dyn-half", "Half-life"),
      creatorShareBps: bps("creator", "Creator share"), referralShareBps: bps("referral", "Referral share"),
      holderShareBps: bps("holder", "Holders' share"),
      cpmm: F("graduate").value === "own" ? null : { index: 0n, burnLp: F("graduate").value === "cpmm-burn" },
      baseFees: F("base-fees").checked, referrerAllowlist: F("allowlist").checked,
      segments,
    };
    const checked = v3.checkConfig(p);
    return { p, quoteMint: q.mint, quote: q.quote, checked, error: checked.error, feeRecipient: key(recipient, "Platform fees to"), leftoverReceiver: key(leftover, "Leftover tokens to") };
  } catch (e) {
    return { error: e.message };
  }
}

/** Writes one segment from the three simple fields. */
function segmentFromFields() {
  const q = F("quote").value === "other" ? otherQuote : quoteOf();
  const td = /^\d+$/.test(F("decimals").value.trim()) ? BigInt(F("decimals").value.trim()) : null;
  if (!q || td === null) return;
  const sale = parseAmount(F("sale").value, td), raise = parseAmount(F("raise").value, q.quote.decimals);
  const start = Number(F("start").value) * 10 ** Number(q.quote.decimals - td);
  const seg = sale !== null && raise !== null ? v3.segmentFor(sale, start, raise) : null;
  F("segments").value = seg ? seg.join(" ") : "";
  if (!seg) F("segments").dataset.why = "The raise must be more than selling everything at the start price.";
  else delete F("segments").dataset.why;
}

function updateNewConfig() {
  const r = readNewConfig();
  const err = r.error ?? F("segments").dataset.why ?? null;
  $("cfg-error").hidden = !err;
  $("cfg-error").textContent = err ? `✗ ${err}` : "";
  $("cfg-create").disabled = !!err || !wallet;
  $("cfg-create").textContent = wallet ? "Create config" : "Connect a wallet to create";
  if (r.error || !r.quote) return; // (a typed quote mint's details may still be loading)
  const c = { ...r.p, ...r.checked, quote: r.quote, quoteMint: r.quoteMint };
  $("cfg-unit").textContent = `${c.quote.symbol} per token`;
  drawCurve($("cfg-curve"), c, null);
  drawFees($("cfg-fee"), c);
  const start = priceAt(c, 0n), end = priceAt(c, c.saleAmount);
  const g = v3.graduation(c);
  $("cfg-facts").replaceChildren(...[
    ["Starting price", priceText(c, start)],
    ["Final price", priceText(c, end)],
    ["Raises", quoteText(c, c.threshold)],
    ["Into the pool", `${quoteText(c, g.poolQuote)} + ${tokenText(c, g.poolTokens)} tokens`],
    ["Leftover tokens", tokenText(c, g.leftover)],
    ...(c.holderShareBps > 0n ? [["Holders' part of a fee", `${pct(c.holderShareBps)}, to stakers (when at least ${tokenText(c, v3.minStaked(c))} tokens, 0.1% of the sale, are staked and earning)`]] : []),
    ["Platform's part of a fee", `${pct(10_000n - c.creatorShareBps)} of ${c.holderShareBps > 0n ? "the rest" : "it"}` + (c.referralShareBps > 0n ? `, less ${pct(c.referralShareBps)} of that for a referrer` : "")],
  ].map(([k, v]) => el("div", {}, el("span", { textContent: k }), el("strong", { textContent: v }))));
}

/** The scheduled fee (no volatility) over the slots after launch. */
function drawFees(svg, c) {
  const horizon = c.feeMode === 0n ? 100n
    : c.feeMode === 1n ? (c.feePeriod * 5n) / 4n + 1n
    : (() => { let r = c.feeStartBps, k = 0n; while (r > c.feeEndBps && k < 64n) { r = (r * (10_000n - c.feeReductionBps) + 9_999n) / 10_000n; k++; } return c.feePeriod * (k + 1n); })();
  const n = 160;
  const points = [];
  for (let i = 0; i <= n; i++) points.push([i / n, Number(v3.baseRate(c, (horizon * BigInt(i)) / BigInt(n))) / 100]);
  if (points.every((p) => p[1] === 0)) {
    svg.replaceChildren();
    svg.insertAdjacentHTML("beforeend", '<text x="320" y="90" text-anchor="middle" font-size="13" fill="#8b93a1">No trading fee</text>');
    return;
  }
  charts.drawCurve(svg, {
    points, unit: "% fee",
    start: "launch", end: `${horizon} slots${c.dynMaxBps > 0n ? ` · plus up to ${pct(c.dynMaxBps)} when volatile` : ""}`,
    tip: (p) => `slot ${Math.round(p[0] * Number(horizon))} · ${p[1].toFixed(2)}%`,
  });
}

F("template").onchange = applyTemplate;
F("quote").onchange = () => { showOther(); segmentFromFields(); updateNewConfig(); };
F("quote-other").onchange = async () => {
  otherQuote = null;
  try {
    const mint = new PublicKey(F("quote-other").value.trim());
    const a = await conn.getAccountInfo(mint);
    if (!a || !a.owner.equals(v3.TOKEN_PROGRAM_ID) || a.data.length !== 82) throw new Error();
    otherQuote = { mint, quote: await quoteInfo(mint) };
  } catch { toast("That isn't a token mint on devnet.", null, true); }
  segmentFromFields();
  updateNewConfig();
};
for (const id of ["decimals", "sale", "start", "raise"]) F(id).addEventListener("input", () => { segmentFromFields(); updateNewConfig(); });
$("cfg-form").addEventListener("input", (e) => { if (!["cf-decimals", "cf-sale", "cf-start", "cf-raise"].includes(e.target.id)) { if (e.target.id === "cf-segments") delete F("segments").dataset.why; updateNewConfig(); } });
$("cfg-form").addEventListener("change", (e) => { if (e.target.type === "checkbox" || e.target.tagName === "SELECT") updateNewConfig(); });
$("cfg-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!wallet) return toast("Connect a wallet first.", null, true);
  const r = readNewConfig();
  if (r.error) return toast(r.error, null, true);
  $("cfg-create").disabled = true;
  try {
    // The next free id among this wallet's configs.
    const me = wallet.publicKey;
    let id = configs.filter((c) => c.partner.equals(me)).reduce((m, c) => (c.id > m ? c.id : m), 0n) + 1n;
    while (await conn.getAccountInfo(v3.configAddress(me, id))) id++;
    const tx = new Transaction().add(v3.createConfigIx(me, id, r.quoteMint, r.feeRecipient, r.leftoverReceiver, r.p));
    if (await send(tx, `Create config #${id}`)) await loadPlatform();
  } finally {
    updateNewConfig();
  }
};

// ------------------------------------------------------------------- start

await loadConfigs();
await loadLaunches();
if (["launch", "dashboard", "platform"].includes(params.get("view"))) showView(params.get("view"));
const link = params.get("curve");
if (link) await showDetail(new PublicKey(link));
// The last slot the RPC gave, and when: while it refuses (rate limits), the
// slot is estimated from the time since, counting slowly (0.5 s a slot;
// they come about every 0.4 s), so a countdown never ends early.
let slotSeen = { slot: 0n, at: 0 };
setInterval(async () => {
  try {
    slot = BigInt(await conn.getSlot());
    slotSeen = { slot, at: Date.now() };
  } catch {
    if (slotSeen.at) {
      const est = slotSeen.slot + BigInt(Math.floor((Date.now() - slotSeen.at) / 500));
      if (est > slot) slot = est;
    }
  }
  // Each part on its own: one that fails mustn't stop the others.
  const o = open;
  if (o && o.curve.state === 0) try {
    $("d-fee").textContent = pct(v3.rate(o.config, o.curve, slot));
    updateQuote();
  } catch (e) { console.warn("fee and quote:", e); }
  // The activation wait and the unstake lock count down with the slot.
  if (stake?.pos && !$("stake-box").hidden) try { showStakeState(); } catch (e) { console.warn("staking:", e); }
}, 4_000);

// Raydium CPMM sets its own swap fee (its AmmConfig): the config's pool fee is then 0.
document.getElementById("cf-graduate").addEventListener("change", (e) => {
  const fee = document.getElementById("cf-pool-fee");
  const cpmm = e.target.value !== "own";
  fee.disabled = cpmm;
  fee.value = cpmm ? "0" : fee.value === "0" ? "0.3" : fee.value;
  fee.dispatchEvent(new Event("input", { bubbles: true }));
});
