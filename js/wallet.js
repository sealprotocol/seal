// Wallet adapter. Detects the injected Bitcoin wallet provider and normalizes
// the account API. It asks for addresses and, for inscribing, for a PSBT
// signature — never for a private key.
//
// Each provider injects a different global. This file hides that difference
// behind one set of calls:
//   connectWallet(id)  -> { id, name, accounts }         (viewing)
//   getAddresses(id)   -> { payment, ordinals }          (taproot + payment)
//   signPsbt(id, b64)  -> signed PSBT                    (inscribing)
//   signMessage(id, address, message) -> signature       (market)
//
// The commit/reveal construction lives in inscribe.js; this file only talks to
// the wallet. The wallet-specific calls below are best-effort and must be
// tested with real wallets on testnet before mainnet use.

// Normalize signing options into a per-input list. `inputs` lets one PSBT mix
// addresses (e.g. payment + ordinals); `indices` + `address` is the old form.
function signInputsFor(opts = {}) {
  const { address, indices, sighashTypes, inputs } = opts || {};
  if (Array.isArray(inputs) && inputs.length) {
    return inputs.map((entry) => ({
      index: entry.index,
      address: entry.address,
      ...(sighashTypes ? { sighashTypes } : {}),
    }));
  }
  return (indices || []).map((index) => ({
    index,
    address,
    ...(sighashTypes ? { sighashTypes } : {}),
  }));
}

const PROVIDERS = [
  {
    id: "unisat",
    name: "UniSat",
    color: "#000000",
    mark: "U",
    logo: "https://next-cdn.unisat.space/_/web-v3688/img/favicon.ico",
    detect: () => typeof window.unisat !== "undefined",
    accounts: async () => {
      const u = window.unisat;
      if (typeof u.requestAccounts === "function") return await u.requestAccounts();
      if (typeof u.getAccounts === "function") return await u.getAccounts();
      throw new Error("UniSat has no account method");
    },
    // UniSat exposes a single active address. It must be Taproot to inscribe.
    // getAccounts does not open a second connect prompt after Connect.
    addresses: async () => {
      const u = window.unisat;
      let accounts = typeof u.getAccounts === "function" ? await u.getAccounts() : null;
      if (!accounts || !accounts.length) {
        accounts = typeof u.requestAccounts === "function" ? await u.requestAccounts() : await u.getAccounts();
      }
      const address = accounts?.[0];
      if (!address) throw new Error("UniSat returned no address");
      const pubkey = typeof u.getPublicKey === "function" ? await u.getPublicKey() : "";
      return singleAddress(address, pubkey);
    },
    signPsbt: async (psbtBase64, opts = {}) => {
      const u = window.unisat;
      if (typeof u.signPsbt !== "function") throw new Error("UniSat cannot sign PSBTs");
      const toSignInputs = signInputsFor(opts);
      return await u.signPsbt(base64ToHex(psbtBase64), { autoFinalized: false, toSignInputs });
    },
    signMessage: async (address, message) => {
      const u = window.unisat;
      if (typeof u.signMessage !== "function") throw new Error("UniSat cannot sign messages");
      return await u.signMessage(message, "bip322-simple");
    },
    disconnect: async () => {
      const u = window.unisat;
      if (u && typeof u.disconnect === "function") await u.disconnect();
    },
  },
  {
    id: "xverse",
    name: "Xverse",
    color: "#7c3aed",
    mark: "X",
    logo: "https://cdn.prod.website-files.com/624b08d53d7ac60ccfc11d8d/64637a04ad4e523a3e07675c_32x32.png",
    detect: () => typeof window.XverseProviders !== "undefined",
    accounts: async () => {
      const provider = window.XverseProviders?.BitcoinProvider;
      if (!provider || typeof provider.request !== "function") throw new Error("Xverse provider not found");
      const out = await xverseRequest(provider, "getAccounts", { purposes: ["ordinals", "payment"] });
      const list = out?.result ?? out ?? [];
      // Xverse returns account objects ({ address, publicKey, purpose, ... }),
      // not plain strings. Keep only the active account's ordinals and payment
      // addresses, so other accounts in the wallet are not treated as owned.
      const entries = (Array.isArray(list) ? list : [])
        .map((entry) => (typeof entry === "string" ? { address: entry } : entry))
        .filter((entry) => entry?.address);
      const ord = entries.find((entry) => entry.purpose === "ordinals") || entries.find((entry) => /^(bc|tb)1p/i.test(entry.address || ""));
      const pay = entries.find((entry) => entry.purpose === "payment") || entries.find((entry) => entry !== ord);
      const active = [ord?.address, pay?.address].filter(Boolean);
      return active.length ? active : entries.map((entry) => entry.address);
    },
    // Xverse returns both an ordinals (taproot) and a payment account.
    addresses: async () => {
      const provider = window.XverseProviders?.BitcoinProvider;
      if (!provider || typeof provider.request !== "function") throw new Error("Xverse provider not found");
      const out = await xverseRequest(provider, "getAccounts", { purposes: ["ordinals", "payment"] });
      const list = out?.result ?? out ?? [];
      const accounts = (Array.isArray(list) ? list : []).map((entry) => (typeof entry === "string" ? { address: entry } : entry));
      const ord = accounts.find((a) => a.purpose === "ordinals") || accounts.find((a) => /^(bc|tb)1p/i.test(a.address || ""));
      const pay = accounts.find((a) => a.purpose === "payment") || accounts.find((a) => a !== ord);
      if (!ord?.address) throw new Error("Xverse returned no Taproot (ordinals) address.");
      return {
        payment: { address: pay?.address || ord.address, pubkey: pay?.publicKey || ord.publicKey || "" },
        ordinals: { address: ord.address, pubkey: ord.publicKey || "" },
      };
    },
    signPsbt: async (psbtBase64, opts = {}) => {
      const provider = window.XverseProviders?.BitcoinProvider;
      if (!provider || typeof provider.request !== "function") throw new Error("Xverse provider not found");
      const signInputs = {};
      for (const entry of signInputsFor(opts)) {
        if (!signInputs[entry.address]) signInputs[entry.address] = [];
        signInputs[entry.address].push(entry.index);
      }
      const out = await xverseRequest(provider, "signPsbt", {
        psbt: psbtBase64,
        signInputs,
        ...(opts.sighashTypes ? { sighashTypes: opts.sighashTypes } : {}),
        broadcast: false,
      });
      const result = out?.result ?? out ?? {};
      const psbt = result?.psbt;
      if (!psbt) throw new Error("Xverse did not return a signed PSBT");
      return psbt;
    },
    signMessage: async (address, message) => {
      const provider = window.XverseProviders?.BitcoinProvider;
      if (!provider || typeof provider.request !== "function") throw new Error("Xverse provider not found");
      const out = await xverseRequest(provider, "signMessage", { address, message, protocol: "BIP322" });
      const result = out?.result ?? out ?? {};
      const signature = result?.signature;
      if (!signature) throw new Error("Xverse did not return a signature");
      return signature;
    },
    disconnect: async () => {
      const provider = window.XverseProviders?.BitcoinProvider;
      if (!provider || typeof provider.request !== "function") return;
      for (const method of ["wallet_disconnect", "disconnect"]) {
        try { await provider.request(method); return; } catch {}
      }
    },
  },
  {
    id: "okx",
    name: "OKX",
    color: "#9AED2C",
    mark: "O",
    logo: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAOdEVYdFNvZnR3YXJlAEZpZ21hnrGWYwAAA6hJREFUeAHtm01rE0EYx/8zu9m0tWnrC9hqkXrxKIraqtS2QREEC+1FD4XSb1AQPHjw5eBR1H4C7UEP9dBgvShVW19oKAj9BkasNFKE2qSm2bdxZpMI3uYRvHTmFxJI2Mmz859nN88/zy5DnVkx0sHDeFJADMm3Q9iRiBUh2NSoN/e48QlTL7OVkR7mRG/lux6YAENBOE52lOUKiQA5f/izMZNvUBPhuDPrD08whgmYRwdiVDljbBKGwiAGuTwxHIO5DHEYjhUAhmMFgOG4lI2FADJuCu0sDVkya43h8vHVL4ERpRaxQLeX0Y7D5GNTVLEZBmAM2pAEaJOTvzu+jPzzIjjXi+JvR3jy5RK8PTQFgnWB/iMzcD29cXEkcGakCzemT2ErCqALSYCMXPnlue+obIaUYVieL2Lg6kHEQjNr5BIuLxZR/RUlT+04L4pJdm5BXwDSsqh0dFKE/KqTSnPNRG7EkWM8+umJO0z7kPkzBoZjBYDhWAFgOFYAGI4VAIZDKoW5NBx+JUrMhmZVm2wbhTFaeUr+B6lroBjCIAYVVTZz0CpVlguGtWtHIfcp/BEj/6YIL62XPKEfoz97ADfHltDSntIas10OcevRaeQ/rsFx9CYUyDi9Fzrh7pb+k6ABSYAGyqzoDsrIlb928R1W5tdB4Wh2Hx68HkQ51jM2as5CUJ0A8RBooOvqFJHcpfQuB1Sa293kkBGascirWMf+CsBwrAAwHCsADMcKAMOxZghEkjKbUGwrc7JdCuu1qvYwVEs1Y8MIsVQ3iQrZDAUbcdLoSOmYIfnNkezYnB3owu3xPJo0S+KKnPyd6T4svV/T7gwF1Rh92S64exmpDUfKgG6vFf2HZ0jdGsX1pydw/9UAyQ6/fFbAvbFPJNvtNTv4sHUF38IydCEJoCaQbnHIAqhVVK5O19gwORuHcxA8V7Kt2rfYdoZoWAFgOFYAGI4VAIZjBYDhkARQJaqq7akEfkTq1zDUGh1UokAkl8tRIJXCG6KK3sudyOfWwF29QKE0KSfPdZJ6CWrb3vOdSDXxpL7XQciF6R3ej5LwQYHmBkXtWsE2liYZm1W/TL5QMpYJcMjLyMaKXiaoOD/lApWC4P+5QeW4SlGAEuE6vGTcP5xppBfCalgCFWosexKE4VgBYDhWAPlcgLGwFS4gFmEo8j/KKQ7XfQjBCjANxgrqJmo+ynIbIuJZo0SQkxeOnDPwt3Oo3UesbqXdsXeTLiSHvMx6tfDqg9/EplSeTpsnKgAAAABJRU5ErkJggg==",
    detect: () => typeof window.okxwallet !== "undefined",
    accounts: async () => {
      const btc = window.okxwallet?.bitcoin;
      if (!btc) throw new Error("OKX bitcoin provider not found");
      let accounts = null;
      if (typeof btc.connect === "function") accounts = okxAccounts(await btc.connect());
      if (!accounts && typeof btc.getAccounts === "function") accounts = okxAccounts(await btc.getAccounts());
      if (!accounts) throw new Error("OKX has no account method");
      return accounts;
    },
    // OKX exposes a single active address. It must be Taproot to inscribe.
    addresses: async () => {
      const btc = window.okxwallet?.bitcoin;
      if (!btc) throw new Error("OKX bitcoin provider not found");
      let accounts = null;
      if (typeof btc.connect === "function") accounts = okxAccounts(await btc.connect());
      if (!accounts && typeof btc.getAccounts === "function") accounts = okxAccounts(await btc.getAccounts());
      const address = accounts?.[0];
      if (!address) throw new Error("OKX returned no address");
      const pubkey = typeof btc.getPublicKey === "function" ? await btc.getPublicKey() : "";
      return singleAddress(address, pubkey);
    },
    signPsbt: async (psbtBase64, opts = {}) => {
      const btc = window.okxwallet?.bitcoin;
      if (!btc || typeof btc.signPsbt !== "function") throw new Error("OKX cannot sign PSBTs");
      const toSignInputs = signInputsFor(opts);
      return await btc.signPsbt(base64ToHex(psbtBase64), { autoFinalized: false, toSignInputs });
    },
    signMessage: async (address, message) => {
      const btc = window.okxwallet?.bitcoin;
      if (!btc || typeof btc.signMessage !== "function") throw new Error("OKX cannot sign messages");
      return await btc.signMessage(message, "bip322-simple");
    },
    disconnect: async () => {
      const btc = window.okxwallet?.bitcoin;
      if (btc && typeof btc.disconnect === "function") {
        await btc.disconnect();
        return;
      }
      if (window.okxwallet && typeof window.okxwallet.disconnect === "function") {
        await window.okxwallet.disconnect();
      }
    },
  },
  {
    id: "tap",
    name: "TAP Wallet",
    color: "#6c4cf1",
    mark: "T",
    logo: "https://raw.githubusercontent.com/Trac-Systems/tap-wallet-extension/main/public/images/logo.png",
    // The official TAP Protocol extension injects window.tapprotocol, a
    // UniSat-compatible provider (same method names and shapes).
    detect: () => typeof window.tapprotocol !== "undefined",
    accounts: async () => {
      const t = window.tapprotocol;
      if (typeof t.requestAccounts === "function") return await t.requestAccounts();
      if (typeof t.getAccounts === "function") return await t.getAccounts();
      throw new Error("TAP Wallet has no account method");
    },
    // TAP Wallet exposes a single active address. It must be Taproot to inscribe.
    // Use getAccounts (SAFE, no approval prompt) so we don't open a second
    // connect dialog right after connectWallet; only fall back to
    // requestAccounts if getAccounts returns nothing.
    addresses: async () => {
      const t = window.tapprotocol;
      let accounts = typeof t.getAccounts === "function" ? await t.getAccounts() : null;
      if (!accounts || !accounts.length) {
        accounts = typeof t.requestAccounts === "function" ? await t.requestAccounts() : await t.getAccounts();
      }
      const address = accounts?.[0];
      if (!address) throw new Error("TAP Wallet returned no address");
      const pubkey = typeof t.getPublicKey === "function" ? await t.getPublicKey() : "";
      return singleAddress(address, pubkey);
    },
    signPsbt: async (psbtBase64, opts = {}) => {
      const t = window.tapprotocol;
      if (typeof t.signPsbt !== "function") throw new Error("TAP Wallet cannot sign PSBTs");
      // TAP's TransactionSigningOptions uses `inputForSigns` (not UniSat's
      // `toSignInputs`); the sign screen enables the button only when this list
      // is non-empty, otherwise the confirm dialog is stuck. The canonical PSBT
      // form is hex; fall back to base64 only for the mobile "Argument must be
      // a Buffer" error (some mobile builds).
      const inputForSigns = signInputsFor(opts);
      const options = { autoFinalized: false, inputForSigns, toSignInputs: inputForSigns };
      try {
        return await t.signPsbt(base64ToHex(psbtBase64), options);
      } catch (error) {
        if (!/buffer/i.test(error?.message || "")) throw error;
        return await t.signPsbt(psbtBase64, options);
      }
    },
    signMessage: async (address, message) => {
      const t = window.tapprotocol;
      if (typeof t.signMessage !== "function") throw new Error("TAP Wallet cannot sign messages");
      return await t.signMessage(message, "bip322-simple");
    },
    disconnect: async () => {
      const t = window.tapprotocol;
      if (t && typeof t.disconnect === "function") await t.disconnect();
    },
  },
];

// OKX's connect() may return the accounts directly (array, string, or
// { address, publicKey }); fall back to getAccounts() when it returns nothing.
function okxAccounts(result) {
  if (!result) return null;
  if (result && typeof result === "object" && !Array.isArray(result) && Array.isArray(result.accounts)) {
    result = result.accounts;
  }
  if (Array.isArray(result)) {
    const list = result.map((entry) => (typeof entry === "string" ? entry : entry?.address)).filter(Boolean);
    return list.length ? list : null;
  }
  if (typeof result === "string") return [result];
  if (typeof result === "object" && result.address) return [result.address];
  return null;
}

// Wallets with a single active address can inscribe from a Taproot (bc1p) or
// Native Segwit (bc1q) address. Use it for both the destination and the source.
function singleAddress(address, pubkey) {
  if (!/^(bc|tb)1[qp]/i.test(address)) {
    throw new Error("Switch your wallet to a Taproot (bc1p) or Native Segwit (bc1q) address and reconnect.");
  }
  return { payment: { address, pubkey }, ordinals: { address, pubkey } };
}

function base64ToHex(b64) {
  const bin = atob(b64);
  let hex = "";
  for (let i = 0; i < bin.length; i += 1) hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
  return hex;
}

// On mobile, the wallet whose in-app browser we are in is the one that
// injected the provider. OKX also injects a UniSat-compatible provider, so
// both globals can be present; prefer the host wallet instead of showing a
// picker.
function hostWallet() {
  if (!isMobileDevice()) return "";
  const ua = navigator.userAgent || "";
  if (/OKX|OKApp|okxwallet/i.test(ua)) return "okx";
  if (/UniSat/i.test(ua)) return "unisat";
  if (/Xverse/i.test(ua)) return "xverse";
  if (/TAP/i.test(ua)) return "tap";
  if (typeof window.okxwallet !== "undefined") return "okx";
  if (typeof window.XverseProviders !== "undefined") return "xverse";
  if (typeof window.unisat !== "undefined") return "unisat";
  if (typeof window.tapprotocol !== "undefined") return "tap";
  return "";
}

export function availableWallets() {
  const list = PROVIDERS.filter((provider) => {
    // TAP Wallet's mobile sign screen is not usable for this flow; show it
    // only on desktop (mobile tests use UniSat).
    if (provider.id === "tap" && isMobileDevice()) return false;
    try {
      return provider.detect();
    } catch {
      return false;
    }
  });
  const host = hostWallet();
  if (host) {
    const match = list.find((provider) => provider.id === host);
    if (match) return [match];
  }
  return list;
}

// All four wallets, regardless of whether a provider is injected. Used for the
// mobile fallback, where no extension exists and the user must open the page
// inside the wallet's own in-app browser.
export function allWallets() {
  return PROVIDERS;
}

// True on touch devices. Browser extensions do not run on mobile, so the
// injected providers are never present there; the connect flow must instead
// guide the user into the wallet's in-app browser.
export function isMobileDevice() {
  const ua = typeof navigator !== "undefined" ? (navigator.userAgent || "") : "";
  const mobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  let coarse = false;
  try {
    coarse = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
  } catch {
    coarse = false;
  }
  return mobileUa && coarse;
}

export async function connectWallet(id) {
  const provider = PROVIDERS.find((entry) => entry.id === id);
  if (!provider) throw new Error("Unknown wallet");
  // Do not disconnect before accounts(): that opens a second wallet prompt.
  let accounts = await provider.accounts();
  let list = (Array.isArray(accounts) ? accounts : []).map((entry) => String(entry)).filter(Boolean);
  // A locked wallet can answer with an empty list for a moment after unlock.
  // One short retry keeps a single Connect click enough.
  if (!list.length) {
    await new Promise((resolve) => setTimeout(resolve, 350));
    accounts = await provider.accounts();
    list = (Array.isArray(accounts) ? accounts : []).map((entry) => String(entry)).filter(Boolean);
  }
  if (!list.length) throw new Error(`${provider.name} returned no account.`);
  for (const address of list) assertMainnetAddress(address);
  // Ownership is per active address, not per wallet: keep only the active
  // account's addresses. Xverse returns the ordinals and payment addresses of
  // the active account (both kept); the other wallets return the active address
  // first, so any extra accounts the wallet exposes are dropped.
  const active = provider.id === "xverse" ? list : list.slice(0, 1);
  return { id: provider.id, name: provider.name, accounts: active };
}

// Tell the wallet to drop the site connection, so switching accounts in the
// wallet UI takes effect on the next connect.
export async function disconnectWallet(id) {
  const provider = PROVIDERS.find((entry) => entry.id === id);
  if (!provider || typeof provider.disconnect !== "function") return;
  try {
    await provider.disconnect();
  } catch {
    // Best effort: the local connection is cleared regardless.
  }
}

// Both addresses needed to inscribe: the payment source and the Taproot
// destination for the seal. Throws if the wallet has no Taproot address.
export async function getAddresses(id) {
  const provider = PROVIDERS.find((entry) => entry.id === id);
  if (!provider) throw new Error("Unknown wallet");
  if (typeof provider.addresses !== "function") throw new Error(`${provider.name} cannot provide addresses`);
  const addrs = await provider.addresses();
  assertMainnetAddress(addrs?.payment?.address);
  assertMainnetAddress(addrs?.ordinals?.address);
  return addrs;
}

// Xverse wraps failures as `{ status: "error" }` instead of rejecting. Treat
// that as a failure so an empty account list is never stored.
async function xverseRequest(provider, method, params) {
  const out = await provider.request(method, params);
  if (out && out.status === "error") {
    const message = out.error?.message || out.error || "Xverse request failed";
    throw new Error(typeof message === "string" ? message : "Xverse request failed");
  }
  return out;
}

// Mainnet is the default. Testnet addresses are refused unless the page was
// opened on localhost with an explicit test network (?net=signet|testnet3|testnet4).
function siteAllowsTestnet() {
  try {
    const host = location.hostname;
    const testable = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
    if (!testable) return false;
    const net = new URLSearchParams(location.search).get("net");
    return net === "signet" || net === "testnet4" || net === "testnet3";
  } catch {
    return false;
  }
}

function assertMainnetAddress(address) {
  if (siteAllowsTestnet()) return;
  const value = String(address || "");
  if (/^(tb1|bcrt1)/i.test(value) || /^[mn2]/.test(value)) {
    throw new Error("This site is on mainnet. Switch the wallet to a mainnet address and reconnect.");
  }
}

let walletWatchStop = null;

// UniSat, OKX, TAP and Xverse emit accountsChanged / networkChanged. The page
// drops the saved session so a switched account is not treated as still connected.
export function watchWallet(id, onChange) {
  if (typeof walletWatchStop === "function") {
    try { walletWatchStop(); } catch {}
    walletWatchStop = null;
  }
  const provider = dirtyProvider(id);
  if (!provider || typeof onChange !== "function") return () => {};
  const onAccounts = (payload) => { try { onChange("accountsChanged", payload); } catch {} };
  const onNetwork = (payload) => { try { onChange("networkChanged", payload); } catch {} };
  const subscriptions = [];
  const listen = (target) => {
    if (!target || typeof target.on !== "function") return;
    try { target.on("accountsChanged", onAccounts); subscriptions.push(() => target.removeListener?.("accountsChanged", onAccounts)); } catch {}
    try { target.on("networkChanged", onNetwork); subscriptions.push(() => target.removeListener?.("networkChanged", onNetwork)); } catch {}
  };
  listen(provider);
  if (id === "xverse") listen(window.XverseProviders);
  walletWatchStop = () => {
    for (const stop of subscriptions) {
      try { stop(); } catch {}
    }
  };
  return walletWatchStop;
}

// Outpoints that hold an inscription, so the inscribe flow never spends them.
// Works for any wallet: UniSat/TAP/OKX expose getInscriptions directly;
// Xverse/Leather may expose it via request(). The server-side index
// (fetchInscribedOutpoints) is an additional layer in the inscribe flow.
function addDirtyItem(dirty, item) {
  const utxo = item?.utxo;
  if (utxo?.txid && Number.isInteger(utxo.vout)) {
    dirty.add(`${utxo.txid}:${utxo.vout}`);
    return;
  }
  // UniSat returns `output: "<txid>:<vout>"` (and `location: "<txid>:<vout>:<offset>"`).
  const out = typeof item?.output === "string" ? item.output : "";
  const parts = out.split(":");
  if (parts.length === 2 && /^[0-9a-f]{64}$/i.test(parts[0]) && /^\d+$/.test(parts[1])) {
    dirty.add(`${parts[0]}:${parts[1]}`);
    return;
  }
  const loc = typeof item?.location === "string" ? item.location : "";
  const lp = loc.split(":");
  if (lp.length >= 2 && /^[0-9a-f]{64}$/i.test(lp[0]) && /^\d+$/.test(lp[1])) {
    dirty.add(`${lp[0]}:${lp[1]}`);
  }
}

function dirtyProvider(id) {
  if (id === "unisat") return window.unisat;
  if (id === "tap") return window.tapprotocol;
  if (id === "okx") return window.okxwallet?.bitcoin;
  if (id === "xverse") return window.XverseProviders?.BitcoinProvider;
  if (id === "leather") return window.LeatherProvider;
  return null;
}

async function readInscriptions(provider, cursor, size, id) {
  if (id === "xverse" && typeof provider.request === "function") {
    const out = await xverseRequest(provider, "ord_getInscriptions", { offset: cursor, limit: size });
    return out?.result ?? out;
  }
  if (typeof provider.getInscriptions === "function") {
    return await provider.getInscriptions(cursor, size);
  }
  if (typeof provider.request === "function") {
    try {
      const out = await provider.request("getInscriptions", { cursor, size });
      if (out && out.status === "error") return null;
      return out?.result ?? out;
    } catch {
      return null;
    }
  }
  return null;
}

export async function getDirtyOutpoints(id, { strict = false } = {}) {
  const dirty = new Set();
  const provider = dirtyProvider(id);
  if (!provider) {
    if (strict) throw new Error("This wallet does not expose its inscriptions.");
    return dirty;
  }
  if (typeof provider.getInscriptions !== "function" && typeof provider.request !== "function") {
    if (strict) throw new Error("This wallet does not expose its inscriptions.");
    return dirty;
  }
  let cursor = 0;
  for (let guard = 0; guard < 100; guard += 1) {
    const page = await readInscriptions(provider, cursor, 100, id);
    if (page == null) {
      if (strict) throw new Error("Could not read the wallet's inscriptions.");
      break;
    }
    const list = Array.isArray(page?.list)
      ? page.list
      : Array.isArray(page?.inscriptions)
        ? page.inscriptions
        : Array.isArray(page) ? page : [];
    for (const item of list) addDirtyItem(dirty, item);
    if (list.length < 100) break;
    cursor += list.length;
  }
  return dirty;
}

// Ask the wallet to sign a PSBT (base64) without broadcasting. Returns the
// signed PSBT as a string (base64 or hex; inscribe.js accepts either).
export async function signPsbt(id, psbtBase64, opts = {}) {
  const provider = PROVIDERS.find((entry) => entry.id === id);
  if (!provider) throw new Error("Unknown wallet");
  if (typeof provider.signPsbt !== "function") throw new Error(`${provider.name} cannot sign PSBTs`);
  return provider.signPsbt(psbtBase64, opts);
}

// Sign a plain message (BIP-322) with the connected wallet, to prove the seller
// controls the address. Returns the signature string.
export async function signMessage(id, address, message) {
  const provider = PROVIDERS.find((entry) => entry.id === id);
  if (!provider) throw new Error("Unknown wallet");
  if (typeof provider.signMessage !== "function") throw new Error(`${provider.name} cannot sign messages`);
  return provider.signMessage(address, message);
}

// The connection is kept in sessionStorage so it survives a page navigation
// (e.g., opening the market page and coming back). It holds only public data —
// the wallet id, its name, and the addresses — never a key. Signing still asks
// the wallet every time. sessionStorage is per tab and is dropped when the tab
// closes.
const STORAGE_KEY = "seal.wallet";

export function saveConnection(connection) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(connection));
  } catch {
    // Storage may be unavailable (private mode); the connection just won't persist.
  }
}

export function loadConnection() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.accounts)) return null;
    if (parsed.id === "tap" && isMobileDevice()) {
      clearConnection();
      return null;
    }
    return { id: parsed.id, name: String(parsed.name || ""), accounts: parsed.accounts.map(String) };
  } catch {
    return null;
  }
}

export function clearConnection() {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}
