// Lot C1 — vérification isolée du contrôle Scan Depth dans Edge headless.
// Le build Vite est servi par interception CDP. Aucune socket vers Yahoo, IBKR ou le port de production.
//
// Usage : node lotc1-browser-check.mjs <dossier du build> <dossier des captures> [<msedge.exe>]
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const outDir = path.resolve(process.argv[2] || "");
const captureDir = path.resolve(process.argv[3] || "");
const edgePath = process.argv[4] || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const localCssPath = process.argv[5] ? path.resolve(process.argv[5]) : "";
if (!fs.existsSync(path.join(outDir, "index.html"))) throw new Error(`build Vite introuvable : ${outDir}`);
fs.mkdirSync(captureDir, { recursive: true });
const ORIGIN = "http://127.0.0.1:3001";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const calls = { yahoo: 0, ibkr: 0, research: 0, blocked: [] };

function apiResponse(method, pathname, body) {
  if (method === "POST" && pathname === "/universe/build") {
    const limit = Number(body?.limit) || 0;
    const watchlist = Array.from({ length: Math.min(limit, 40) }, (_, index) => `C1${String(index + 1).padStart(2, "0")}`);
    return [200, { ok: true, watchlist, stats: { limitApplied: limit, universeAfterCategoryCount: 924 } }];
  }
  if (method === "POST" && pathname === "/universe/research") {
    calls.research += 1;
    const limit = Number(body?.limit) || 0;
    return [200, { ok: true, pool: Array.from({ length: Math.min(limit, 40) }, (_, index) => `R${index + 1}`), stats: { universeSourceCount: 924, limitApplied: limit, keptCount: Math.min(limit, 40) } }];
  }
  if (pathname === "/ibkr/scan-config") return [200, { ibkrScanBatchSize: 50 }];
  if (method === "POST" && pathname === "/scan_shortlist") {
    calls.yahoo += 1;
    return [200, { ok: true, expiration: body?.expiration, scanned: 0, kept: 0, returned: 0, shortlist: [], rejected: [], errors: [] }];
  }
  if (method === "POST" && pathname === "/ibkr/shadow/scan") {
    calls.ibkr += 1;
    return [200, { ok: true, shortlist: [], rejected: [], errors: [] }];
  }
  return [200, { ok: true }];
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };
function staticFile(pathname) {
  if (pathname === "/__lotc1.css" && localCssPath && fs.existsSync(localCssPath)) {
    return { bytes: fs.readFileSync(localCssPath), type: "text/css" };
  }
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.replace(/^\/+/, ""));
  const file = path.join(outDir, rel);
  if (!file.startsWith(outDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  let bytes = fs.readFileSync(file);
  if (rel === "index.html") {
    const cdn = '<script src="https://cdn.tailwindcss.com"></script>';
    const html = bytes.toString("utf8");
    const replacement = localCssPath ? '<link rel="stylesheet" href="/__lotc1.css">' : "";
    if (!html.includes(cdn)) throw new Error("balise CDN Tailwind introuvable");
    bytes = Buffer.from(html.replace(cdn, replacement));
  }
  return { bytes, type: MIME[path.extname(file)] || "application/octet-stream" };
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wheel-c1-edge-"));
const edge = spawn(edgePath, [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
  "--no-default-browser-check", "--disable-background-networking", "--disable-extensions",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--proxy-server=http://127.0.0.1:9", "about:blank",
], { stdio: "ignore" });

async function devtoolsEndpoint() {
  const file = path.join(profile, "DevToolsActivePort");
  for (let index = 0; index < 200; index += 1) {
    if (fs.existsSync(file)) {
      const [port, wsPath] = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
      if (port && wsPath) return `ws://127.0.0.1:${port}${wsPath}`;
    }
    await sleep(100);
  }
  throw new Error("DevToolsActivePort introuvable");
}

function cdpClient(url) {
  const ws = new WebSocket(url);
  let nextId = 0;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id != null && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else if (message.method) {
      for (const listener of listeners) listener(message);
    }
  });
  return {
    opened: new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    }),
    send(method, params = {}, sessionId) {
      const id = ++nextId;
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    on(listener) { listeners.push(listener); },
    close() { ws.close(); },
  };
}

const results = [];
const consoleErrors = [];
let cdp;
try {
  cdp = cdpClient(await devtoolsEndpoint());
  await cdp.opened;
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);
  cdp.on(async (message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === "Runtime.exceptionThrown") consoleErrors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || "exception");
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      consoleErrors.push(message.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" ").slice(0, 300));
    }
    if (message.method !== "Fetch.requestPaused") return;
    const { requestId, request } = message.params;
    try {
      const url = new URL(request.url);
      if (url.origin !== ORIGIN) {
        calls.blocked.push(request.url);
        await send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        return;
      }
      const file = request.method === "GET" ? staticFile(url.pathname) : null;
      let status = 200;
      let bytes;
      let type;
      if (file) {
        bytes = file.bytes;
        type = file.type;
      } else {
        let body = null;
        const raw = request.postData ?? (request.postDataEntries || []).map((entry) => Buffer.from(entry.bytes || "", "base64").toString("utf8")).join("");
        if (raw) body = JSON.parse(raw);
        const [code, json] = apiResponse(request.method, url.pathname, body);
        status = code;
        bytes = Buffer.from(JSON.stringify(json));
        type = "application/json";
      }
      await send("Fetch.fulfillRequest", {
        requestId,
        responseCode: status,
        responseHeaders: [{ name: "Content-Type", value: type }, { name: "Cache-Control", value: "no-store" }],
        body: bytes.toString("base64"),
      });
    } catch (error) {
      consoleErrors.push(`interception: ${error.message}`);
      await send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => {});
    }
  });
  await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  await send("Runtime.enable");
  await send("Page.enable");
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const waitFor = async (expression, label) => {
    const start = Date.now();
    while (Date.now() - start < 45000) {
      const value = await evaluate(expression).catch((error) => {
        consoleErrors.push(String(error.message || error).slice(0, 300));
        return null;
      });
      if (value) return value;
      await sleep(150);
    }
    const snapshot = await evaluate(`document.body?.innerText?.slice(0, 800) || document.documentElement?.outerHTML?.slice(0, 800) || "vide"`).catch((error) => error.message);
    throw new Error(`timeout : ${label}\n${snapshot}`);
  };
  const shot = async (name) => {
    const image = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(captureDir, name), Buffer.from(image.data, "base64"));
  };
  const check = (name, value) => results.push({ name, ok: Boolean(value) });

  await send("Page.navigate", { url: `${ORIGIN}/` });
  await waitFor(`document.querySelector("#root")?.innerText?.includes("Opportunités")`, "dashboard");
  await waitFor(`!!document.querySelector('[data-testid="scan-depth-input"]')`, "Scan Depth");
  await shot("01-chargement-scan-depth.png");
  const fresh = await evaluate(`(() => {
    const labels = [...document.querySelectorAll("label")].map((label) => label.innerText.replace(/\\s+/g, " ").trim());
    const input = document.querySelector('[data-testid="scan-depth-input"]');
    return {
      labels,
      value: input?.value ?? null,
      migration: document.querySelector('[data-testid="scan-depth-migration"]')?.innerText ?? null,
      plan: document.querySelector('[data-testid="scan-depth-plan"]')?.innerText ?? null,
      separator: document.querySelector('[data-testid="scan-depth-plan"]')?.previousElementSibling?.textContent ?? null,
      ibkrOn: document.body.innerText.includes("ON"),
      rebuild: [...document.querySelectorAll("button")].some((button) => button.textContent.includes("Rebuild watchlist")),
      refresh: [...document.querySelectorAll("button")].some((button) => button.textContent.includes("Refresh shortlist")),
      depth: localStorage.getItem("wheel.ibkrAuditDepth"),
    };
  })()`);
  check("Scan Depth affiché à 50", fresh.value === "50");
  check("pas de contrôle Depth isolé", !fresh.labels.some((label) => label === "Depth" || label.startsWith("Depth ")));
  check("pas de Strict max", !fresh.labels.some((label) => label.includes("Strict max")));
  check("pas de Yahoo isolé", !fresh.labels.some((label) => label === "Yahoo" || label.startsWith("Yahoo ")));
  check("pas de Research limit", !fresh.labels.some((label) => label.includes("Research limit")));
  check("Pool, Rebuild, Refresh et IBKR ON présents", fresh.labels.some((label) => label.startsWith("Pool")) && fresh.rebuild && fresh.refresh && fresh.ibkrOn);
  check("nouvelle installation sans avis de migration", fresh.migration == null);
  check("plan par défaut 50 / 150 / 200 / 55", /IBKR 50/.test(fresh.plan || "") && /Strict 150/.test(fresh.plan || "") && /Research 200/.test(fresh.plan || "") && /Yahoo 55/.test(fresh.plan || ""));
  check("séparateur avant IBKR", fresh.separator === "·");

  const typeValue = async (value) => evaluate(`(() => {
    const input = document.querySelector('[data-testid="scan-depth-input"]');
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return input.value;
  })()`);
  const blur = async () => evaluate(`(() => {
    const input = document.querySelector('[data-testid="scan-depth-input"]');
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    input.blur();
    return input.value;
  })()`);
  await typeValue("120");
  await waitFor(`document.querySelector('[data-testid="scan-depth-input"]').value === "120"`, "valeur 120");
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`document.querySelector('[data-testid="scan-depth-input"]')?.value === "120"`, "rechargement 120");
  const reloadedFresh = await evaluate(`({
    value: document.querySelector('[data-testid="scan-depth-input"]').value,
    migration: document.querySelector('[data-testid="scan-depth-migration"]')?.innerText ?? null,
    plan: document.querySelector('[data-testid="scan-depth-plan"]')?.innerText ?? null,
    yahoo: ${calls.yahoo},
    ibkr: ${calls.ibkr},
  })`);
  check("installation neuve rechargée à 120", reloadedFresh.value === "120" && reloadedFresh.migration == null);
  check("le plan effectif après rechargement est 120", /IBKR 120/.test(reloadedFresh.plan || ""));
  check("aucun scan pendant le rechargement de la saisie", reloadedFresh.yahoo === 0 && reloadedFresh.ibkr === 0);
  await typeValue("80");
  await waitFor(`document.querySelector('[data-testid="scan-depth-input"]').value === "80"`, "valeur 80");
  await shot("02-saisie-80.png");
  const after80 = await evaluate(`({ value: document.querySelector('[data-testid="scan-depth-input"]').value, stored: localStorage.getItem("wheel.ibkrAuditDepth"), plan: document.querySelector('[data-testid="scan-depth-plan"]').innerText, yahoo: ${calls.yahoo} })`);
  check("80 accepté", after80.value === "80" && after80.stored === "80");
  check("le plan suit 80", /IBKR 80/.test(after80.plan) && /Strict 240/.test(after80.plan) && /Research 320/.test(after80.plan));
  const yahooBeforeInvalid = calls.yahoo;
  await typeValue("");
  const whileEmpty = await evaluate(`document.querySelector('[data-testid="scan-depth-input"]').value`);
  const storedWhileEmpty = await evaluate(`localStorage.getItem("wheel.ibkrAuditDepth")`);
  check("champ vide affiché sans devenir zéro", whileEmpty === "" && storedWhileEmpty === "80");
  await blur();
  const afterBlur = await evaluate(`({ value: document.querySelector('[data-testid="scan-depth-input"]').value, stored: localStorage.getItem("wheel.ibkrAuditDepth") })`);
  check("champ vide au blur revient à 80", afterBlur.value === "80" && afterBlur.stored === "80");
  await typeValue("401");
  await blur();
  await waitFor(`document.querySelector('[data-testid="scan-depth-input"]').value === "80"`, "rejet 401");
  await typeValue("12.5");
  await blur();
  await waitFor(`document.querySelector('[data-testid="scan-depth-input"]').value === "80"`, "rejet décimale");
  await typeValue("0");
  await blur();
  await waitFor(`document.querySelector('[data-testid="scan-depth-input"]').value === "80"`, "rejet zéro");
  const afterInvalid = await evaluate(`({ value: document.querySelector('[data-testid="scan-depth-input"]').value, stored: localStorage.getItem("wheel.ibkrAuditDepth") })`);
  check("401, décimale et zéro refusés", afterInvalid.value === "80" && afterInvalid.stored === "80");
  check("aucune requête Yahoo pendant la saisie", calls.yahoo === yahooBeforeInvalid);
  await shot("03-valeur-conservee.png");

  await evaluate(`(() => {
    const select = [...document.querySelectorAll("label")].find((label) => label.innerText.trim().startsWith("Pool"))?.querySelector("select");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
    setter.call(select, "research_expanded");
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return select.value;
  })()`);
  await waitFor(`[...document.querySelectorAll("button")].some((button) => button.innerText.includes("Recharger pool research"))`, "rechargement research");
  await evaluate(`(() => {
    const select = [...document.querySelectorAll("label")].find((label) => label.innerText.trim().startsWith("Pool"))?.querySelector("select");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
    setter.call(select, "fallback_65");
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  check("Fallback conserve le contrôle Scan Depth", await evaluate(`!!document.querySelector('[data-testid="scan-depth-input"]')`));

  await evaluate(`(() => { [...document.querySelectorAll("button")].find((button) => button.innerText.includes("Diagnostics"))?.click(); return true; })()`);
  await waitFor(`document.body.innerText.includes("Diagnostics IBKR avancés")`, "section IBKR");
  await evaluate(`(() => {
    const summary = [...document.querySelectorAll("summary")].find((node) => node.innerText.includes("Diagnostics IBKR avancés"));
    if (summary?.parentElement) summary.parentElement.open = true;
    return true;
  })()`);
  await waitFor(`document.body.innerText.includes("Max titres") && document.body.innerText.includes("Scanner watchlist avec IBKR")`, "panneau manuel");
  await shot("04-panneau-manuel.png");
  check("panneau manuel indépendant visible", true);
  check("aucun scan IBKR déclenché", calls.ibkr === 0);

  await evaluate(`localStorage.setItem("wheel.ibkrAuditDepth", "400"); localStorage.setItem("wheel.strictWatchlistLimit", "150"); localStorage.setItem("wheel.researchExpandedLimit", "200"); localStorage.setItem("wheel.topYahooReturned", "55"); localStorage.removeItem("wheel.scanDepthLegacyPrefs.v1"); true`);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!document.querySelector('[data-testid="scan-depth-migration"]')`, "avis de migration");
  const migrated = await evaluate(`({
    value: document.querySelector('[data-testid="scan-depth-input"]').value,
    notice: document.querySelector('[data-testid="scan-depth-migration"]').innerText,
    strict: localStorage.getItem("wheel.strictWatchlistLimit"),
    research: localStorage.getItem("wheel.researchExpandedLimit"),
    yahoo: localStorage.getItem("wheel.topYahooReturned"),
  })`);
  await shot("05-migration-400.png");
  check("Depth 400 conservée", migrated.value === "400");
  check("l'avis nomme l'ancienne configuration", /400/.test(migrated.notice) && /150/.test(migrated.notice) && /200/.test(migrated.notice) && /55/.test(migrated.notice));
  check("anciennes clés conservées", migrated.strict === "150" && migrated.research === "200" && migrated.yahoo === "55");
  check("l'avis parle d'une profondeur historique", /historique/i.test(migrated.notice) && /effectif actuel/.test(migrated.notice));
  await evaluate(`document.querySelector('[data-testid="scan-depth-migration-dismiss"]')?.click()`);
  await waitFor(`!document.querySelector('[data-testid="scan-depth-migration"]')`, "fermeture de l'avis");
  const closed = await evaluate(`({
    notice: document.querySelector('[data-testid="scan-depth-migration"]')?.innerText ?? null,
    strict: localStorage.getItem("wheel.strictWatchlistLimit"),
    research: localStorage.getItem("wheel.researchExpandedLimit"),
    yahoo: localStorage.getItem("wheel.topYahooReturned"),
    depth: localStorage.getItem("wheel.ibkrAuditDepth"),
    snapshot: localStorage.getItem("wheel.scanDepthLegacyPrefs.v1"),
  })`);
  check("fermeture sans modifier les préférences", closed.notice == null && closed.strict === "150" && closed.research === "200" && closed.yahoo === "55" && closed.depth === "400" && closed.snapshot != null);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`document.querySelector('[data-testid="scan-depth-input"]')?.value === "400"`, "rechargement après fermeture");
  const afterDismiss = await evaluate(`({
    value: document.querySelector('[data-testid="scan-depth-input"]').value,
    migration: document.querySelector('[data-testid="scan-depth-migration"]')?.innerText ?? null,
  })`);
  check("l'avis reste fermé après rechargement", afterDismiss.value === "400" && afterDismiss.migration == null);
  const reactErrors = consoleErrors.filter((line) => /React|Minified React|is not defined|Cannot read/i.test(String(line)));
  check("pas d'erreur React", reactErrors.length === 0);
  fs.writeFileSync(path.join(captureDir, "resultats.json"), JSON.stringify({ results, fresh, migrated, consoleErrors, calls }, null, 2));
  const failed = results.filter((item) => !item.ok);
  if (failed.length || reactErrors.length) {
    console.error(JSON.stringify({ failed, reactErrors }, null, 2));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ ok: results.length, captures: captureDir }));
  }
} catch (error) {
  console.error(error?.stack || error);
  process.exitCode = 1;
} finally {
  try { cdp?.close(); } catch { /* connexion déjà fermée */ }
  try { edge.kill(); } catch { /* processus déjà arrêté */ }
  await sleep(400);
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* profil Edge encore verrouillé */ }
}
