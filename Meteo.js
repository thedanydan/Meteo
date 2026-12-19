// Météo — appli Scriptable
// Prévisions Météo-France (AROME HD 1,5 km puis ARPEGE), complétées par ECMWF, via Open-Meteo.
// Vigilance : API « Bulletin Vigilance » de Météo-France (clé gardée dans le trousseau de l'iPhone).
// Notifications : lancer ce script depuis une automatisation Raccourcis avec le paramètre « alertes ».

const DEFAULT_PLACE = { name: "Boulogne-Billancourt", lat: 48.8397, lon: 2.2399, dept: "92" };
const KEY_NAME = "meteo-mf-vigilance";
const fm = FileManager.local();
const dir = fm.documentsDirectory();
const PLACE_FILE = fm.joinPath(dir, "meteo-lieu.json");
const SETTINGS_FILE = fm.joinPath(dir, "meteo-reglages.json");
const STATE_FILE = fm.joinPath(dir, "meteo-etat.json");

function forecastUrl(lat, lon) {
  const v = "temperature_2m,precipitation,precipitation_probability,weather_code,wind_speed_10m,wind_gusts_10m,wind_direction_10m,is_day,relative_humidity_2m,uv_index,apparent_temperature";
  return "https://api.open-meteo.com/v1/forecast?latitude=" + lat.toFixed(3) + "&longitude=" + lon.toFixed(3) +
    "&hourly=" + v + "&models=meteofrance_seamless,ecmwf_ifs025,best_match&minutely_15=precipitation&past_days=1&forecast_days=7&timezone=auto&wind_speed_unit=kmh";
}

function readJSON(path, fallback) {
  try { if (fm.fileExists(path)) return JSON.parse(fm.readString(path)); } catch (e) {}
  return fallback;
}
function writeJSON(path, o) { try { fm.writeString(path, JSON.stringify(o)); } catch (e) {} }

async function deptOf(lat, lon) {
  try {
    const j = await new Request("https://geo.api.gouv.fr/communes?lat=" + lat.toFixed(4) + "&lon=" + lon.toFixed(4) + "&fields=codeDepartement&format=json").loadJSON();
    return (j && j[0] && j[0].codeDepartement) || null;
  } catch (e) { return null; }
}

async function gpsPlace() {
  try {
    Location.setAccuracyToHundredMeters();
    const l = await Location.current();
    let name = "Ma position";
    try {
      const g = await Location.reverseGeocode(l.latitude, l.longitude, "fr_FR");
      if (g && g[0]) name = g[0].locality || g[0].name || name;
    } catch (e) {}
    return { name, lat: l.latitude, lon: l.longitude, gps: true, dept: await deptOf(l.latitude, l.longitude) };
  } catch (e) { return null; }
}

async function resolvePlace() {
  const s = readJSON(PLACE_FILE, { mode: "gps" });
  if (s.mode === "city" && s.place) {
    if (!s.place.dept) { s.place.dept = await deptOf(s.place.lat, s.place.lon); writeJSON(PLACE_FILE, s); }
    return s.place;
  }
  return (await gpsPlace()) || DEFAULT_PLACE;
}

// ---------- Vigilance ----------
const API_IDS = { vigilance: "Bulletin Vigilance" };
const kname = id => "meteo-mf-" + id;
function getKey(id) { id = id || "vigilance"; return Keychain.contains(kname(id)) ? Keychain.get(kname(id)) : null; }
function keyState() { const o = {}; for (const id in API_IDS) o[id] = !!getKey(id); return o; }

async function askKey(id) {
  const a = new Alert();
  a.title = "Clé « " + API_IDS[id] + " »";
  a.message = "Colle la clé de cette API (portail-api.meteofrance.fr). Elle reste dans le trousseau de cet iPhone.";
  a.addSecureTextField("Clé API", "");
  a.addAction("Enregistrer");
  if (getKey(id)) a.addDestructiveAction("Supprimer la clé");
  a.addCancelAction("Annuler");
  const r = await a.present();
  if (r === 0) { const k = a.textFieldValue(0).trim(); if (k) Keychain.set(kname(id), k); }
  if (r === 1 && getKey(id)) Keychain.remove(kname(id));
}

async function fetchVig() {
  const key = getKey();
  if (!key) return { status: "nokey", data: null };
  try {
    const r = new Request("https://public-api.meteofrance.fr/public/DPVigilance/v1/cartevigilance/encours");
    r.headers = { apikey: key, accept: "application/json" };
    const txt = await r.loadString();
    const code = r.response ? r.response.statusCode : 0;
    if (code === 401 || code === 403) return { status: "badkey", data: null };
    if (code && code !== 200) return { status: "error " + code, data: null };
    const j = JSON.parse(txt);
    const prod = j.product || j;
    const out = { update: prod.update_time || null, J: {}, J1: {} };
    for (const p of prod.periods || []) {
      const e = p.echeance === "J1" ? "J1" : "J";
      const doms = (p.timelaps && p.timelaps.domain_ids) || p.domain_ids || [];
      for (const d of doms) {
        out[e][d.domain_id] = {
          m: +d.max_color_id || 1,
          p: (d.phenomenon_items || []).filter(x => +x.phenomenon_max_color_id > 1).map(x => [+x.phenomenon_id, +x.phenomenon_max_color_id])
        };
      }
    }
    return { status: Object.keys(out.J).length ? "ok" : "empty", data: out };
  } catch (e) { return { status: "error", data: null }; }
}

const PH = { 1: "vent violent", 2: "pluie-inondation", 3: "orages", 4: "crues", 5: "neige-verglas", 6: "canicule", 7: "grand froid", 8: "avalanches", 9: "vagues-submersion" };
const COL = { 2: "jaune", 3: "orange", 4: "rouge" };

// ---------- Notifications (mode « alertes ») ----------
async function notify(title, body) {
  const n = new Notification();
  n.title = title; n.body = body; n.sound = "default";
  await n.schedule();
}

async function runChecks() {
  const st = readJSON(STATE_FILE, {});
  const place = await resolvePlace();
  const dept = place.dept || (await deptOf(place.lat, place.lon));
  const vig = await fetchVig();
  if (vig.data && dept) {
    const parts = [], sig = [];
    let max = 1;
    for (const [e, lbl] of [["J", "Aujourd'hui"], ["J1", "Demain"]]) {
      const d = vig.data[e][dept];
      if (!d || d.m < 2) continue;
      max = Math.max(max, d.m);
      sig.push(e + d.m + d.p.join(""));
      parts.push(lbl + " : " + d.p.map(x => PH[x[0]] + " (" + COL[x[1]] + ")").join(", "));
    }
    const s = (vig.data.update || "").slice(0, 10) + sig.join("|");
    if (max >= 2 && s !== st.vigSig) await notify("Vigilance " + COL[max] + " dans le " + dept, parts.join("\n"));
    st.vigSig = max >= 2 ? s : "";
  }
  try {
    const u = "https://api.open-meteo.com/v1/forecast?latitude=" + place.lat.toFixed(3) + "&longitude=" + place.lon.toFixed(3) + "&minutely_15=precipitation&models=meteofrance_seamless&forecast_days=1&timezone=auto";
    const j = await new Request(u).loadJSON();
    const off = (j.utc_offset_seconds || 0) * 1000, now = Date.now();
    const m = j.minutely_15, key = Object.keys(m).find(k => k.startsWith("precipitation"));
    let hit = null;
    m.time.forEach((t, i) => {
      if (hit) return;
      const end = Date.parse(t + ":00Z") - off;
      if (end > now && end - 9e5 < now + 36e5 && (m[key][i] || 0) * 4 >= 0.1) hit = { t: end - 9e5, mmh: m[key][i] * 4 };
    });
    if (hit && now - (st.rainAt || 0) > 2 * 36e5) {
      const lv = hit.mmh < 2.5 ? "Pluie faible" : hit.mmh < 7.6 ? "Pluie modérée" : "Pluie forte";
      const when = hit.t <= now ? "en ce moment" : "vers " + new Date(hit.t).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }).replace(":", "h");
      await notify(lv + " " + when, place.name);
      st.rainAt = now;
    }
  } catch (e) {}
  writeJSON(STATE_FILE, st);
}

async function main() {
  const param = String(args.shortcutParameter || args.queryParameters.mode || "").toLowerCase();
  if (config.runsInWidget || param.includes("alerte")) {
    await runChecks();
    if (config.runsInWidget) {
      const w = new ListWidget();
      w.addText("Widget à venir");
      Script.setWidget(w);
    }
    Script.complete();
    return;
  }
  const place = await resolvePlace();
  let data = null;
  try { data = await new Request(forecastUrl(place.lat, place.lon)).loadJSON(); } catch (e) {}
  const vig = await fetchVig();
  const boot = { place, data, at: Date.now(), settings: readJSON(SETTINGS_FILE, null), vig, keys: keyState() };
  const html = HTML.replace("__BOOT__", JSON.stringify(boot).replace(/</g, "\\u003c"));
  const wv = new WebView();
  await wv.loadHTML(html, "https://meteo.local/");
  let busy = false;
  const timer = Timer.schedule(600, true, async () => {
    if (busy) return;
    busy = true;
    try {
      const raw = await wv.evaluateJavaScript("(function(){var q=window.__q||[];window.__q=[];return JSON.stringify(q);})()");
      for (const m of JSON.parse(raw || "[]")) {
        if (m.action === "city") {
          const p = m.place;
          p.dept = await deptOf(p.lat, p.lon);
          writeJSON(PLACE_FILE, { mode: "city", place: p });
          await wv.evaluateJavaScript("setDept(" + JSON.stringify(p.dept) + ")");
        }
        if (m.action === "settings") writeJSON(SETTINGS_FILE, m.settings);
        if (m.action === "gps") {
          writeJSON(PLACE_FILE, { mode: "gps" });
          const p = (await gpsPlace()) || DEFAULT_PLACE;
          await wv.evaluateJavaScript("setPlace(" + JSON.stringify(p) + ")");
        }
        if (m.action === "key" && API_IDS[m.id]) {
          await askKey(m.id);
          await wv.evaluateJavaScript("setKeys(" + JSON.stringify(keyState()) + ")");
          if (m.id === "vigilance") await wv.evaluateJavaScript("setVig(" + JSON.stringify(await fetchVig()) + ")");
        }
      }
    } catch (e) {}
    busy = false;
  });
  await wv.present(true);
  timer.invalidate();
  Script.complete();
}

// ---------- Page ----------
const HTML = String.raw`<!DOCTYPE html>
<html lang="fr"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<title>Météo</title>
<style>
:root{--bg:linear-gradient(180deg,#66779a 0%,#4a5875 40%,#2a3345 75%,#1f2633 100%);--ink:#fff;--soft:rgba(255,255,255,.62);--card:rgba(255,255,255,.13);--edge:rgba(255,255,255,.16);--night:rgba(10,16,28,.42);--water:rgba(125,185,235,.55);--cloud:#cfd6e2;--line:#dfe5ee;--l0:rgba(255,255,255,.16);--cut:#3a4558;--warm:#ffb08a;--cool:#9fd0ff;--glass:rgba(70,84,110,.72);--panel:#2b3446;--chip:rgba(255,255,255,.12);--acc:#8fd3ff}
body[data-t=sombre]{--bg:linear-gradient(180deg,#1b1e25 0%,#0d0f14 60%,#05060a 100%);--card:rgba(255,255,255,.08);--edge:rgba(255,255,255,.1);--night:rgba(0,0,0,.55);--glass:rgba(40,44,54,.78);--panel:#16191f;--cut:#22262e;--water:rgba(110,165,220,.45)}
body[data-t=ocean]{--bg:linear-gradient(180deg,#2f63c4 0%,#24499a 45%,#1a3270 80%,#132657 100%);--card:rgba(255,255,255,.14);--night:rgba(8,18,50,.45);--glass:rgba(40,70,150,.75);--panel:#1d3576;--cut:#24448f}
body[data-t=crepuscule]{--bg:linear-gradient(180deg,#7a5f8f 0%,#5a4775 40%,#382c52 75%,#271f3b 100%);--night:rgba(20,10,35,.45);--glass:rgba(90,70,120,.75);--panel:#3a2e55;--cut:#4a3b66;--water:rgba(150,180,240,.5)}
body[data-t=foret]{--bg:linear-gradient(180deg,#4f7564 0%,#3a5c4d 40%,#253d33 75%,#1a2b24 100%);--night:rgba(8,20,14,.45);--glass:rgba(55,85,72,.78);--panel:#24392f;--cut:#33503f}
body[data-t=ciel]{--bg:linear-gradient(180deg,#5aa0e6 0%,#3f84d0 45%,#2f68b2 80%,#25579a 100%);--card:rgba(255,255,255,.18);--edge:rgba(255,255,255,.24);--night:rgba(10,30,70,.4);--glass:rgba(45,100,175,.75);--panel:#2a5ea3;--cut:#3b78c4;--water:rgba(200,230,255,.5)}
body[data-t=clair]{--bg:linear-gradient(180deg,#f1f4f9 0%,#e5ebf3 60%,#d9e1ec 100%);--ink:#17202c;--soft:#5a6474;--card:rgba(255,255,255,.8);--edge:rgba(20,30,50,.09);--night:#cdd5e2;--water:rgba(60,130,210,.3);--cloud:#9aa7ba;--line:#3d4a5e;--l0:rgba(20,30,50,.08);--cut:#e5ebf3;--warm:#c2410c;--cool:#1d5fb8;--glass:rgba(255,255,255,.82);--panel:#f6f8fb;--chip:rgba(20,30,50,.07);--acc:#2a7de1}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html{background:#1f2633}
body{margin:0;min-height:100vh;background:var(--bg);background-attachment:fixed;color:var(--ink);font-family:-apple-system,system-ui,sans-serif;padding:calc(env(safe-area-inset-top) + 18px) 0 calc(env(safe-area-inset-bottom) + 84px)}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
.cl{fill:var(--cloud)}.ln{stroke:var(--line)}
section{margin:0 0 24px}
.hd{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:0 22px;margin-bottom:6px;min-height:30px}
h2{margin:0;font-size:23px;font-weight:700;letter-spacing:-.2px}
.mm{background:var(--chip);border-radius:16px;padding:4px 11px;font-size:15px;font-weight:600;white-space:nowrap;margin-left:auto}
.row{display:flex;gap:8px;overflow-x:auto;scroll-snap-type:x proximity;scroll-padding-inline:22px;padding:0 22px 4px;scrollbar-width:none}
.row::-webkit-scrollbar{display:none}
.col{flex:none;width:calc((100vw - 84px) / 6);text-align:center;scroll-snap-align:start}
.h{font-size:14px;color:var(--soft);font-weight:500;height:20px;line-height:20px}
.h b{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--ink);vertical-align:middle}
.c{position:relative;border-radius:14px;background:var(--card);border:1px solid var(--edge);overflow:hidden;margin-top:3px}
.c.n{background:var(--night)}
.past .c,.past .q{opacity:.45}
.f{position:absolute;left:0;right:0;bottom:0;background:var(--water);clip-path:polygon(0 12px,100% 0,100% 100%,0 100%)}
.face{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:space-evenly;padding:6px 0}
.t{font-size:18px;font-weight:700;line-height:22px}
.ic{width:34px;height:27px}
.ar{width:18px;height:18px}
.s{font-size:13px;font-weight:600;color:var(--soft);line-height:16px}
.u{font-size:12px;color:var(--soft);font-weight:500}
.fl{font-size:12px;white-space:nowrap}
.up{color:var(--warm)}.dn{color:var(--cool)}
.b{display:none}
section.alt .a{display:none}
section.alt .b{display:flex}
.rh{margin:14px 22px 0;padding:14px 14px 12px;border-radius:18px;background:var(--card);border:1px solid var(--edge)}
.rh h3{margin:0;font-size:15px;font-weight:700}
.rh p{margin:2px 0 12px;font-size:14px;color:var(--soft)}
.ends{display:flex;justify-content:space-between;font-size:14px;font-weight:700;margin-bottom:6px}
.pb{display:flex;gap:3px;height:34px}
.q{min-width:0;display:flex;align-items:center;justify-content:center;border-radius:6px}
.q:first-child{border-radius:17px 6px 6px 17px}.q:last-child{border-radius:6px 17px 17px 6px}
.ticks{position:relative;height:30px;margin-top:2px}
.ticks span{position:absolute;top:0;transform:translateX(-50%);font-size:12px;color:var(--soft);padding-top:9px}
.ticks span::before{content:"";position:absolute;left:50%;top:0;width:1px;height:7px;background:var(--soft)}
.l0{background:var(--l0)}.l1{background:#bdeff8}.l2{background:#5b9cf0}.l3{background:#1d3aa8}
.lg{display:flex;flex-wrap:wrap;gap:4px 14px;padding-top:4px;font-size:12px;color:var(--soft)}
.lg span{display:inline-flex;align-items:center;gap:5px}
.lg i{width:14px;height:10px;border-radius:3px;display:inline-block}
.vg{margin:0 22px 18px;border-radius:16px;padding:11px 14px;display:flex;gap:11px;align-items:flex-start;font-size:15px;line-height:1.35}
.vg b{display:block;font-size:16px}
.vg .dot{flex:none;width:12px;height:12px;border-radius:50%;margin-top:4px}
.vg.ok{background:var(--chip);color:var(--soft);padding:7px 12px;font-size:13px;align-items:center;display:inline-flex;margin-left:22px}
.vg.ok .dot{width:9px;height:9px;margin:0;background:#4cc38a}
.v2{background:#f5d33b;color:#3a2f00}.v3{background:#f28c28;color:#2b1600}.v4{background:#d93a2b;color:#fff}
.v2 .dot,.v3 .dot,.v4 .dot{background:currentColor}
.msg{padding:120px 30px;text-align:center;color:var(--soft);font-size:17px}
.pill{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom) + 12px);display:flex;align-items:center;background:var(--glass);-webkit-backdrop-filter:blur(18px);backdrop-filter:blur(18px);border:1px solid var(--edge);border-radius:24px;height:44px;max-width:86vw}
.pill button{background:none;border:0;color:var(--ink);font:inherit;height:44px}
#city{font-size:16px;font-weight:600;padding:0 12px 0 18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:66vw}
.sep{width:1px;height:22px;background:var(--edge)}
#gear{width:46px;display:flex;align-items:center;justify-content:center}
#gear svg{fill:var(--ink)}
</style>
<style>
.sheet{position:fixed;inset:0;background:rgba(5,8,14,.5);display:none;align-items:flex-end;z-index:5}
.sheet.on{display:flex}
.panel{width:100%;background:var(--panel);color:var(--ink);border-radius:24px 24px 0 0;padding:10px 0 calc(env(safe-area-inset-bottom) + 24px);max-height:90vh;overflow:auto;-webkit-overflow-scrolling:touch}
.grip{width:44px;height:5px;border-radius:3px;background:var(--soft);opacity:.5;margin:0 auto 12px}
.sec{padding:0 18px;margin-top:22px}
.sec:first-of-type{margin-top:6px}
.cap{font-size:13px;font-weight:600;color:var(--soft);margin:0 6px 8px;letter-spacing:.3px}
input[type=search]{width:100%;font-size:16px;padding:12px 14px;border-radius:12px;border:1px solid var(--edge);background:var(--chip);color:var(--ink);outline:none}
input[type=search]:focus{border-color:var(--acc)}
.grp{background:var(--chip);border-radius:16px;overflow:hidden}
.it{display:flex;align-items:center;gap:12px;width:100%;text-align:left;background:none;border:0;color:var(--ink);font-size:17px;padding:12px 14px;min-height:50px;border-top:1px solid var(--edge)}
.grp>.it:first-child,.grp>li:first-child .it{border-top:0}
.it small{color:var(--soft);font-size:14px;display:block}
.res .it{background:var(--chip);border-radius:12px;margin-top:8px;border:0}
.ck{flex:none;width:26px;height:26px;border-radius:50%;border:2px solid var(--soft);display:flex;align-items:center;justify-content:center}
.on>.ck,.it.on .ck{background:var(--acc);border-color:var(--acc)}
.ck svg{display:none}.it.on .ck svg{display:block}
.nm{flex:1}
.hdl{flex:none;width:44px;height:36px;display:flex;align-items:center;justify-content:center;touch-action:none;color:var(--soft)}
ul{list-style:none;margin:0;padding:0}
li.drag{background:var(--edge);position:relative;z-index:2}
select{font:inherit;font-size:16px;color:var(--soft);background:none;border:0;-webkit-appearance:none;appearance:none;padding:6px 18px 6px 4px;background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%);background-position:calc(100% - 9px) 55%,calc(100% - 4px) 55%;background-size:5px 5px;background-repeat:no-repeat}
.th{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.sw{background:none;border:0;color:var(--ink);font-size:12px;padding:0;text-align:center}
.sw i{display:block;height:56px;border-radius:14px;border:2px solid transparent;margin-bottom:5px}
.sw.on i{border-color:var(--acc);box-shadow:0 0 0 2px var(--panel) inset}
.pv{overflow:hidden;padding:0 4px}
.pv .row{padding:0;overflow:hidden;gap:6px}
.pv .col{width:calc((100vw - 96px) / 6)}
.pv .hd{padding:0 2px}
.pvbg{border-radius:18px;padding:12px 10px 10px;background:var(--bg)}
.rng{display:flex;align-items:center;gap:8px;margin-top:10px;color:var(--soft);font-size:15px}
.rng span{flex:1;text-align:center;border-top:1.5px solid var(--soft);padding-top:6px;opacity:.9}
.rng button{width:40px;height:40px;border-radius:50%;border:1px solid var(--edge);background:var(--chip);color:var(--ink);font-size:20px}
.info{color:var(--soft);font-size:13px;margin:10px 6px 0;line-height:1.45}
</style></head><body>
<main id="app"><div class="msg">Chargement des prévisions…</div></main>
<div class="pill"><button id="city" aria-label="Changer de lieu">…</button><div class="sep"></div><button id="gear" aria-label="Réglages"><svg width="21" height="21" viewBox="0 0 24 24" aria-hidden="true"><path d="M19.4 13a7.6 7.6 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.4 7.4 0 0 0-1.7-1L15 3.3h-4l-.4 2.6a7.4 7.4 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.6 7.6 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1a7.4 7.4 0 0 0 1.7 1l.4 2.6h4l.4-2.6a7.4 7.4 0 0 0 1.7-1l2.5 1 2-3.5zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z" transform="translate(-1 0)"/></svg></button></div>
<div class="sheet" id="sheet"><div class="panel" id="panel">
<div class="grip"></div>
<div class="sec"><p class="cap">LIEU</p>
<input id="q" type="search" placeholder="Rechercher une ville" autocomplete="off" enterkeyhint="search">
<div class="res" id="res"></div>
<div class="grp" style="margin-top:10px"><button class="it" id="gps">Ma position actuelle</button><button class="it" id="refresh">Actualiser les prévisions</button></div></div>
<div class="sec"><p class="cap">THÈME</p><div class="th" id="themes"></div></div>
<div class="sec"><p class="cap">APERÇU</p><div class="pvbg"><div class="pv" id="pv"></div>
<div class="rng"><button id="hm" aria-label="Commencer une heure plus tôt">−</button><span id="rl">Plage horaire par défaut</span><button id="hp" aria-label="Commencer une heure plus tard">+</button></div></div></div>
<div class="sec"><p class="cap">AFFICHAGE</p><ul class="grp" id="rows"></ul></div>
<div class="sec"><p class="cap">API MÉTÉO-FRANCE</p><div class="grp" id="apis"></div>
<p class="info">Sur portail-api.meteofrance.fr : abonne-toi à l'API, puis Mes API › Générer token › API Key, durée 0. Touche la ligne pour coller, changer ou supprimer la clé.</p></div>
<div class="sec"><p class="cap">NOTIFICATIONS</p>
<p class="info" style="margin-top:0">Vigilance et pluie dans l'heure : dans Raccourcis, crée une automatisation à l'heure voulue avec l'action Scriptable « Exécuter le script », script Météo, paramètre « alertes ».</p></div>
<div class="sec"><div class="grp" id="opts"></div>
<p class="info" id="info"></p></div>
</div></div>
<script>
const BOOT = __BOOT__;
{
let place = BOOT.place, data = BOOT.data, at = BOOT.at, vig = BOOT.vig || { status: "nokey", data: null };
const PHN = { 1: "Vent violent", 2: "Pluie-inondation", 3: "Orages", 4: "Crues", 5: "Neige-verglas", 6: "Canicule", 7: "Grand froid", 8: "Avalanches", 9: "Vagues-submersion" };
const VCOL = { 2: "jaune", 3: "orange", 4: "rouge" };
function vigBanner() {
  const d = place.dept;
  if (!vig.data || !d || !vig.data.J[d]) return "";
  const rows = [], all = [];
  for (const [e, lbl] of [["J", "Aujourd'hui"], ["J1", "Demain"]]) {
    const x = vig.data[e][d];
    if (!x || x.m < 2) continue;
    all.push(x.m);
    rows.push(lbl + " : " + x.p.map(p => PHN[p[0]] + " (" + VCOL[p[1]] + ")").join(", "));
  }
  if (!all.length) return '<div class="vg ok"><span class="dot"></span>Pas de vigilance dans le ' + esc(d) + '</div>';
  const m = Math.max(...all);
  return '<div class="vg v' + m + '" role="alert"><span class="dot"></span><span><b>Vigilance ' + VCOL[m] + ' · ' + esc(d) + '</b>' + rows.map(esc).join("<br>") + '</span></div>';
}
function vigStatus() {
  const s = vig.status;
  return s === "ok" ? "Active" + (place.dept ? " · département " + place.dept : "") : s === "nokey" ? "Aucune clé : touche pour l'ajouter" : s === "badkey" ? "Clé refusée : touche pour la changer" : "Vigilance indisponible pour le moment";
}
let keys = BOOT.keys || {};
const APIS = [
  ["vigilance", "Bulletin Vigilance", "Bandeau de vigilance et notifications", true]
];
function apiStatus(a) {
  if (a[0] === "vigilance") return vigStatus();
  return keys[a[0]] ? "Clé enregistrée" : "Aucune clé";
}
window.setKeys = k => { keys = k; renderSettings(); };
window.setVig = v => { vig = v; render(); renderSettings(); };
window.setDept = d => { place.dept = d; render(); renderSettings(); };
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const send = m => { (window.__q = window.__q || []).push(m); };
const VARS = ["temperature_2m","precipitation","precipitation_probability","weather_code","wind_speed_10m","wind_gusts_10m","wind_direction_10m","is_day","relative_humidity_2m","uv_index","apparent_temperature"];
const ORDER = ["meteofrance_seamless","ecmwf_ifs025","best_match",""];
const ROWS = { temp: ["Température", 22], feel: ["Température ressentie", 16], icon: ["Icône", 27], wind: ["Vent", 18], hum: ["Humidité", 16], uv: ["UV", 16], delta: ["Écart avec la veille", 16] };
const THEMES = [["ardoise","Ardoise","linear-gradient(#66779a,#2a3345)"],["sombre","Sombre","linear-gradient(#1b1e25,#05060a)"],["ocean","Océan","linear-gradient(#2f63c4,#132657)"],["ciel","Ciel","linear-gradient(#5aa0e6,#25579a)"],["crepuscule","Crépuscule","linear-gradient(#7a5f8f,#271f3b)"],["foret","Forêt","linear-gradient(#4f7564,#1a2b24)"],["clair","Clair","linear-gradient(#f1f4f9,#d9e1ec)"]];
const DEF = { theme: "ardoise", start: 8, rows: [["temp",1],["feel",1],["icon",1],["wind",1],["hum",0],["uv",0],["delta",0]], day: [1,"long"], minmax: [1,"arrows"], verso: [1,"auto"] };
let S = Object.assign({}, DEF, BOOT.settings || {});
if (!BOOT.settings) { try { const l = JSON.parse(localStorage.getItem("meteo-reglages")); if (l) S = Object.assign({}, DEF, l); } catch (e) {} }
if (!S.rows.some(r => r[0] === "feel")) S.rows.splice(Math.max(0, S.rows.findIndex(r => r[0] === "temp")) + 1, 0, ["feel", 1]);
for (const k of Object.keys(ROWS)) if (!S.rows.some(r => r[0] === k)) S.rows.push([k, 0]);
const saveS = () => { send({ action: "settings", settings: S }); try { localStorage.setItem("meteo-reglages", JSON.stringify(S)); } catch (e) {} };

function url(lat, lon) {
  return "https://api.open-meteo.com/v1/forecast?latitude=" + lat.toFixed(3) + "&longitude=" + lon.toFixed(3) +
    "&hourly=" + VARS.join(",") + "&models=meteofrance_seamless,ecmwf_ifs025,best_match&minutely_15=precipitation&past_days=1&forecast_days=7&timezone=auto&wind_speed_unit=kmh";
}
function pick(h, v, i) {
  for (const m of ORDER) { const a = h[m ? v + "_" + m : v]; if (a && a[i] != null) return a[i]; }
  return null;
}
function hours(d) {
  const h = d.hourly;
  return h.time.map((t, i) => { const o = { t }; for (const v of VARS) o[v] = pick(h, v, i); return o; }).filter(o => o.temperature_2m != null);
}

const P = "M7 18h10.5a4 4 0 0 0 .4-8 5.5 5.5 0 0 0-10.6 1.2A3.4 3.4 0 0 0 7 18z";
const cloud = dy => '<path class="cl" d="' + P + '" transform="translate(0 ' + (dy || 0) + ')"/>';
const sun = (x, y, r) => { let s = '<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="#f6c343"/>'; for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4, c = Math.cos(a), si = Math.sin(a); s += '<line x1="' + (x + c * (r + 1.8)) + '" y1="' + (y + si * (r + 1.8)) + '" x2="' + (x + c * (r + 3.6)) + '" y2="' + (y + si * (r + 3.6)) + '" stroke="#f6c343" stroke-width="1.4" stroke-linecap="round"/>'; } return s; };
const moon = (x, y) => '<path class="cl" d="M' + (x + 2) + ' ' + (y - 4) + 'a4.5 4.5 0 1 0 3.8 6.6A3.6 3.6 0 0 1 ' + (x + 2) + ' ' + (y - 4) + 'z"/>';
const drops = n => (n > 3 ? [7, 10.5, 14, 17.5] : [8.5, 12, 15.5]).map(x => '<line x1="' + x + '" y1="19.5" x2="' + (x - 1) + '" y2="22" stroke="#5fb0f0" stroke-width="1.6" stroke-linecap="round"/>').join("");
const flakes = () => [8.5, 12, 15.5].map(x => '<circle cx="' + x + '" cy="21" r="1.2" fill="#9fc4e8"/>').join("");
function icon(code, day) {
  let s;
  if (code === 0) s = day ? sun(12, 12, 4.5) : moon(11, 12);
  else if (code === 1 || code === 2) s = (day ? sun(16, 8, 3.2) : moon(16, 8)) + cloud(2);
  else if (code === 3) s = cloud(1);
  else if (code === 45 || code === 48) s = cloud(-2) + '<path class="ln" d="M5 19h14M7 22h10" stroke-width="1.5" stroke-linecap="round"/>';
  else if (code >= 51 && code <= 57) s = cloud(-1) + drops(3);
  else if (code >= 61 && code <= 67) s = cloud(-1) + drops(code >= 63 ? 4 : 3);
  else if (code >= 71 && code <= 77 || code === 85 || code === 86) s = cloud(-1) + flakes();
  else if (code >= 80 && code <= 82) s = (day ? sun(17, 6, 2.8) : moon(17, 6)) + cloud(-1) + drops(code >= 81 ? 4 : 3);
  else if (code >= 95) s = cloud(-1) + '<path d="M12.5 18.5l-2 3h2.5l-1.5 3" stroke="#f6c343" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>';
  else s = cloud(1);
  return '<svg class="ic" viewBox="2 2 20 22" aria-hidden="true">' + s + '</svg>';
}
const arrow = dir => '<svg class="ar" viewBox="0 0 24 24" aria-hidden="true" style="transform:rotate(' + ((dir || 0) + 180) + 'deg)"><path class="ln" d="M12 20V5M6 11l6-6 6 6" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const dropIc = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c3 4.2 6 7.6 6 11a6 6 0 0 1-12 0c0-3.4 3-6.8 6-11z" fill="#6cb8f5"/></svg>';
const windIc = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke-width="1.5" stroke-linecap="round"><path class="ln" d="M3 9h11a2.5 2.5 0 1 0-2.5-2.5M3 13h15a2.5 2.5 0 1 1-2.5 2.5M3 17h8"/></svg>';
const sunIc = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">' + sun(12, 12, 4.5) + '</svg>';
const humIc = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c3 4.2 6 7.6 6 11a6 6 0 0 1-12 0c0-3.4 3-6.8 6-11z" fill="none" stroke="#6cb8f5" stroke-width="1.6"/></svg>';
const noRain = '<svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c3 4.2 6 7.6 6 11a6 6 0 0 1-12 0c0-3.4 3-6.8 6-11z" fill="var(--soft)" style="fill:var(--soft)"/><line x1="5" y1="20" x2="19" y2="4" style="stroke:var(--cut)" stroke-width="2.6"/></svg>';
const fr1 = n => (Math.round(n * 10) / 10).toLocaleString("fr-FR");
const lvl = mmh => mmh < 0.1 ? 0 : mmh < 2.5 ? 1 : mmh < 7.6 ? 2 : 3;
const LBL = ["Pas de pluie", "Pluie faible", "Pluie modérée", "Pluie forte"];

function dayName(ds, idx) {
  if (idx === 0) return "Aujourd'hui";
  if (idx === 1) return "Demain";
  const o = S.day[1] === "short" ? { weekday: "short", day: "numeric" } : S.day[1] === "full" ? { weekday: "long", day: "numeric", month: "long" } : { weekday: "long", day: "numeric" };
  const s = new Date(ds + "T12:00:00Z").toLocaleDateString("fr-FR", Object.assign(o, { timeZone: "UTC" }));
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function cardHeight() {
  const on = S.rows.filter(r => r[1]).map(r => ROWS[r[0]][1]);
  const h = on.reduce((a, b) => a + b, 0) + 6 * (on.length + 1) + 12;
  return Math.max(S.verso[0] ? 86 : 44, h);
}

let ctx = null;
function prepare() {
  if (!data || !data.hourly) return null;
  const off = (data.utc_offset_seconds || 0) * 1000;
  const nowIso = new Date(Date.now() + off).toISOString();
  const list = hours(data);
  const tmap = {};
  list.forEach(o => tmap[o.t] = o.temperature_2m);
  const qmap = {};
  const m15 = data.minutely_15;
  if (m15 && m15.time) m15.time.forEach((t, i) => { const v = pick(m15, "precipitation", i); if (v != null) qmap[t] = v; });
  const today = nowIso.slice(0, 10), days = [];
  for (const o of list) {
    const d = o.t.slice(0, 10);
    if (d < today) continue;
    let g = days[days.length - 1];
    if (!g || g.d !== d) days.push(g = { d, h: [] });
    g.h.push(o);
  }
  return { nowIso, nowKey: nowIso.slice(0, 13), endIso: new Date(Date.now() + off + 6 * 3600e3).toISOString().slice(0, 16), tmap, qmap, days };
}

function rainHour() {
  const n = ctx.nowIso, mins = +n.slice(14, 16) - (+n.slice(14, 16) % 5);
  const t0 = Date.parse(n.slice(0, 13) + ":" + String(mins).padStart(2, "0") + ":00Z");
  const key = ms => new Date(ms).toISOString().slice(0, 16);
  const lab = ms => { const s = key(ms); return +s.slice(11, 13) + "h" + s.slice(14, 16); };
  const Q = 9e5, M = 6e4;
  const steps = [5, 5, 5, 5, 5, 5, 10, 10, 10];
  const blocks = [];
  let off = 0;
  for (const st of steps) {
    const mid = t0 + (off + st / 2) * M;
    const v = ctx.qmap[key(Math.floor(mid / Q) * Q + Q)];
    if (v == null) return "";
    blocks.push([lvl(v * 4), st, off]);
    off += st;
  }
  const first = blocks.find(b => b[0] > 0);
  const sum = !first ? "Pas de pluie prévue dans l'heure" : (first[2] === 0 ? LBL[first[0]] + " en ce moment" : LBL[first[0]] + " vers " + lab(t0 + first[2] * M));
  const ticks = [10, 20, 30, 40, 50].map(m => '<span style="left:' + (m / 60 * 100).toFixed(1) + '%">' + lab(t0 + m * M) + '</span>').join("");
  return '<div class="rh"><h3>Pluie dans l\'heure</h3><p>' + sum + '</p><div class="ends"><span>' + lab(t0) + '</span><span>' + lab(t0 + 36e5) + '</span></div>' +
    '<div class="pb" role="img" aria-label="' + sum + '">' + blocks.map(b => '<span class="q l' + b[0] + '" style="flex:' + b[1] + '">' + (b[0] === 0 ? noRain : '') + '</span>').join("") + '</div>' +
    '<div class="ticks">' + ticks + '</div>' +
    '<div class="lg"><span>' + noRain + 'Pas de pluie</span><span><i class="l1"></i>Faible</span><span><i class="l2"></i>Modérée</span><span><i class="l3"></i>Forte</span></div></div>';
}

function cell(k, o) {
  if (k === "temp") return '<span class="t">' + Math.round(o.temperature_2m) + '°</span>';
  if (k === "feel") return '<span class="s fl">' + (o.apparent_temperature != null ? 'ress. ' + Math.round(o.apparent_temperature) + '°' : '–') + '</span>';
  if (k === "icon") return icon(o.weather_code, o.is_day !== 0);
  if (k === "wind") return arrow(o.wind_direction_10m);
  if (k === "hum") return '<span class="s">' + (o.relative_humidity_2m != null ? Math.round(o.relative_humidity_2m) + ' %' : '–') + '</span>';
  if (k === "uv") return '<span class="s">UV ' + (o.uv_index != null ? Math.round(o.uv_index) : '–') + '</span>';
  if (k === "delta") {
    const prev = new Date(Date.parse(o.t + ":00Z") - 864e5).toISOString().slice(0, 16), y = ctx.tmap[prev];
    if (y == null) return '<span class="s">–</span>';
    const d = Math.round(o.temperature_2m - y);
    return '<span class="s ' + (d > 0 ? 'up' : d < 0 ? 'dn' : '') + '">' + (d > 0 ? '+' : d < 0 ? '−' : '±') + Math.abs(d) + '°</span>';
  }
  return "";
}
function verso(o) {
  let m = S.verso[1];
  const pr = o.precipitation || 0;
  if (m === "auto") m = pr >= 0.1 ? "rain" : "gust";
  if (m === "rain") return '<span class="t">' + fr1(pr) + '</span>' + dropIc + '<span class="u">mm</span>';
  if (m === "hum") return '<span class="t">' + Math.round(o.relative_humidity_2m || 0) + '</span>' + humIc + '<span class="u">%</span>';
  if (m === "uv") return '<span class="t">' + Math.round(o.uv_index || 0) + '</span>' + sunIc + '<span class="u">UV</span>';
  return '<span class="t">' + Math.round(o.wind_gusts_10m != null ? o.wind_gusts_10m : o.wind_speed_10m || 0) + '</span>' + windIc + '<span class="u">km/h</span>';
}
function col(o, withBar) {
  const hr = +o.t.slice(11, 13), now = o.t.slice(0, 13) === ctx.nowKey, past = o.t.slice(0, 13) < ctx.nowKey;
  const pp = o.precipitation_probability, pr = o.precipitation || 0;
  const fill = pp != null ? pp : (pr > 0 ? Math.min(100, 30 + pr * 30) : 0);
  const a = S.rows.filter(r => r[1]).map(r => cell(r[0], o)).join("");
  return '<div class="col' + (past && withBar ? ' past' : '') + '"' + (now ? ' data-now' : '') + ' data-h="' + hr + '"><div class="h">' + (now && withBar ? '<b></b>' : hr + ' h') + '</div>' +
    '<div class="c' + (o.is_day === 0 ? ' n' : '') + '" style="height:' + cardHeight() + 'px">' +
    (fill > 0 ? '<div class="f" style="height:' + (8 + fill * 0.32).toFixed(0) + '%"></div>' : '') +
    '<div class="face a">' + a + '</div><div class="face b">' + verso(o) + '</div></div></div>';
}
function header(g, idx) {
  const ts = g.h.map(o => o.temperature_2m), lo = Math.round(Math.min(...ts)), hi = Math.round(Math.max(...ts));
  const mm = S.minmax[0] ? '<span class="mm">' + (S.minmax[1] === "range" ? lo + '° – ' + hi + '°' : '↓' + lo + '°&nbsp;&nbsp;↑' + hi + '°') + '</span>' : '';
  if (!S.day[0] && !mm) return '';
  return '<div class="hd">' + (S.day[0] ? '<h2>' + esc(dayName(g.d, idx)) + '</h2>' : '') + mm + '</div>';
}

function render() {
  document.body.dataset.t = S.theme;
  $("city").textContent = place.name;
  $("info").textContent = "Prévisions Météo-France (AROME HD 1,5 km puis ARPEGE), complétées par ECMWF au-delà de 4 jours. Mises à jour à " + new Date(at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }) + ".";
  ctx = prepare();
  if (!ctx) { $("app").innerHTML = '<div class="msg">Prévisions indisponibles. Vérifie la connexion puis touche Actualiser dans les réglages.</div>'; renderPreview(); return; }
  $("app").innerHTML = vigBanner() + ctx.days.map((g, idx) => '<section>' + header(g, idx) + '<div class="row">' + g.h.map(o => col(o, true)).join("") + '</div>' + (idx === 0 ? rainHour() : '') + '</section>').join("");
  document.querySelectorAll("#app .row").forEach((r, i) => {
    const target = r.querySelector(i === 0 ? "[data-now]" : '[data-h="' + S.start + '"]') || r.firstElementChild;
    if (target) r.scrollLeft = target.offsetLeft - r.firstElementChild.offsetLeft;
  });
  renderPreview();
}
function renderPreview() {
  const end = Math.min(23, S.start + 5);
  $("rl").textContent = "Plage par défaut : " + S.start + " h – " + end + " h";
  if (!ctx || !ctx.days[1]) { $("pv").innerHTML = ""; return; }
  const g = ctx.days[1], hs = g.h.filter(o => { const h = +o.t.slice(11, 13); return h >= Math.min(S.start, 18) && h <= Math.min(S.start, 18) + 5; });
  $("pv").innerHTML = '<section style="margin:0">' + header(g, 2) + '<div class="row">' + hs.map(o => col(o, false)).join("") + '</div></section>';
}

document.addEventListener("click", e => {
  const c = e.target.closest("#app .c");
  if (c && S.verso[0]) c.closest("section").classList.toggle("alt");
});

async function load() {
  $("app").innerHTML = '<div class="msg">Chargement des prévisions…</div>';
  try { const r = await fetch(url(place.lat, place.lon)); if (!r.ok) throw 0; data = await r.json(); at = Date.now(); } catch (e) { data = null; }
  render();
}
window.setPlace = p => { place = p; closeSheet(); load(); };

const check = '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" stroke="#10304a" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const grip = '<svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true"><path d="M2 2h18M2 7h18M2 12h18" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
function renderSettings() {
  $("apis").innerHTML = APIS.map(a => {
    const on = a[0] === "vigilance" ? vig.status === "ok" : !!keys[a[0]];
    return '<button class="it' + (on ? ' on' : '') + '" data-api="' + a[0] + '"><span class="ck">' + check + '</span><span class="nm">' + a[1] + '<small>' + a[2] + '</small><small>' + esc(apiStatus(a)) + '</small></span></button>';
  }).join("");
  $("themes").innerHTML = THEMES.map(t => '<button class="sw' + (S.theme === t[0] ? ' on' : '') + '" data-th="' + t[0] + '" aria-pressed="' + (S.theme === t[0]) + '"><i style="background:' + t[2] + '"></i>' + t[1] + '</button>').join("");
  $("rows").innerHTML = S.rows.map(r => '<li data-k="' + r[0] + '"><div class="it' + (r[1] ? ' on' : '') + '"><button class="ck" data-tg="' + r[0] + '" aria-label="' + ROWS[r[0]][0] + (r[1] ? ', affiché' : ', masqué') + '" style="background:' + (r[1] ? 'var(--acc)' : 'none') + '">' + check + '</button><span class="nm">' + ROWS[r[0]][0] + '</span><span class="hdl" aria-label="Déplacer ' + ROWS[r[0]][0] + '">' + grip + '</span></div></li>').join("");
  const sel = (id, v, opts) => '<select id="' + id + '">' + opts.map(o => '<option value="' + o[0] + '"' + (o[0] === v ? ' selected' : '') + '>' + o[1] + '</option>').join("") + '</select>';
  const line = (key, label, s) => '<div class="it' + (S[key][0] ? ' on' : '') + '"><button class="ck" data-op="' + key + '" aria-label="' + label + '" style="background:' + (S[key][0] ? 'var(--acc)' : 'none') + '">' + check + '</button><span class="nm">' + s + '</span></div>';
  $("opts").innerHTML =
    line("day", "Nom du jour", sel("sday", S.day[1], [["long", "Lundi 21"], ["short", "Lun. 21"], ["full", "Lundi 21 décembre"]])) +
    line("minmax", "Mini et maxi", 'Mini et maxi ' + sel("smm", S.minmax[1], [["arrows", "↓ ↑"], ["range", "– "]])) +
    line("verso", "Verso", 'Verso ' + sel("sverso", S.verso[1], [["auto", "Auto"], ["rain", "Pluie"], ["gust", "Rafales"], ["hum", "Humidité"], ["uv", "UV"]]));
}
function changed() { saveS(); render(); renderSettings(); }

$("themes").onclick = e => { const b = e.target.closest("[data-th]"); if (b) { S.theme = b.dataset.th; changed(); } };
$("rows").addEventListener("click", e => {
  const b = e.target.closest("[data-tg]");
  if (!b) return;
  const r = S.rows.find(x => x[0] === b.dataset.tg);
  if (r[1] && S.rows.filter(x => x[1]).length === 1) return;
  r[1] = r[1] ? 0 : 1; changed();
});
$("opts").addEventListener("click", e => { const b = e.target.closest("[data-op]"); if (b) { S[b.dataset.op][0] = S[b.dataset.op][0] ? 0 : 1; changed(); } });
$("opts").addEventListener("change", e => {
  const k = { sday: "day", smm: "minmax", sverso: "verso" }[e.target.id];
  if (k) { S[k][1] = e.target.value; changed(); }
});
$("hm").onclick = () => { if (S.start > 0) { S.start--; changed(); } };
$("hp").onclick = () => { if (S.start < 18) { S.start++; changed(); } };

let drag = null;
$("rows").addEventListener("pointerdown", e => {
  const h = e.target.closest(".hdl");
  if (!h) return;
  e.preventDefault();
  drag = h.closest("li"); drag.classList.add("drag");
  h.setPointerCapture(e.pointerId);
});
$("rows").addEventListener("pointermove", e => {
  if (!drag) return;
  const ul = $("rows"), y = e.clientY;
  const prev = drag.previousElementSibling, next = drag.nextElementSibling;
  if (prev && y < prev.getBoundingClientRect().top + prev.offsetHeight / 2) ul.insertBefore(drag, prev);
  else if (next && y > next.getBoundingClientRect().top + next.offsetHeight / 2) ul.insertBefore(next, drag);
});
const endDrag = () => {
  if (!drag) return;
  drag.classList.remove("drag"); drag = null;
  const order = [...$("rows").children].map(li => li.dataset.k);
  S.rows.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  changed();
};
$("rows").addEventListener("pointerup", endDrag);
$("rows").addEventListener("pointercancel", endDrag);

const sheet = $("sheet");
const openSheet = () => { renderSettings(); renderPreview(); sheet.classList.add("on"); $("panel").scrollTop = 0; $("res").innerHTML = ""; $("q").value = ""; };
const closeSheet = () => sheet.classList.remove("on");
$("city").onclick = () => { openSheet(); setTimeout(() => $("q").focus(), 60); };
$("gear").onclick = openSheet;
sheet.onclick = e => { if (e.target === sheet) closeSheet(); };
$("refresh").onclick = () => { closeSheet(); load(); };
$("apis").addEventListener("click", e => {
  const b = e.target.closest("[data-api]");
  if (b) send({ action: "key", id: b.dataset.api });
});
$("gps").onclick = () => { send({ action: "gps" }); closeSheet(); $("app").innerHTML = '<div class="msg">Localisation…</div>'; };

let qt, found = [];
$("q").addEventListener("input", () => {
  clearTimeout(qt);
  const q = $("q").value.trim();
  if (q.length < 2) { $("res").innerHTML = ""; return; }
  qt = setTimeout(async () => {
    try {
      const r = await fetch("https://geocoding-api.open-meteo.com/v1/search?count=6&language=fr&format=json&name=" + encodeURIComponent(q));
      found = (await r.json()).results || [];
      $("res").innerHTML = found.length ? found.map((p, i) => '<button class="it" data-i="' + i + '"><span>' + esc(p.name) + '<small>' + esc([p.admin2 || p.admin1, p.country].filter(Boolean).join(", ")) + '</small></span></button>').join("") : '<p class="info">Aucune ville trouvée.</p>';
    } catch (e) { $("res").innerHTML = '<p class="info">Recherche impossible pour le moment.</p>'; }
  }, 300);
});
$("res").addEventListener("click", e => {
  const b = e.target.closest("[data-i]");
  if (!b) return;
  const p = found[+b.dataset.i], np = { name: p.name, lat: p.latitude, lon: p.longitude };
  send({ action: "city", place: np });
  setPlace(np);
});

render();
if (!data) load();
}
</script>
</body></html>`;

await main();
