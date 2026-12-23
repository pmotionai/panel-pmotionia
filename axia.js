// CRM Axia (/axia): pipeline, emails en frío (secuencia de 4), fichas con historial y datos de despacho.
// Usa la MISMA hoja de Google que el panel (los comandos /llamadas, crm.mjs y Raffi siguen igual).
// Lo que la hoja no tiene (persona de contacto, email, valor, áreas del despacho…) va en la clave «axia-extras» de la pestaña App.
const fs = require("fs"), path = require("path");
const E = process.env;
const crm = require("./crm");

async function hoja(body, intento = 0){
  if (!E.CRM_URL || !E.CRM_TOKEN) throw new Error("Falta CRM_URL / CRM_TOKEN en el servidor");
  const r = await fetch(E.CRM_URL, { method:"POST", body:JSON.stringify({ token:E.CRM_TOKEN, ...body }), redirect:"follow" });
  const j = await r.json();
  // Si otra petición tiene la hoja bloqueada, espera y reintenta (hasta 2 veces)
  if (!j.ok && /bloqueo|lock/i.test(j.error || "") && intento < 2){ await new Promise(s => setTimeout(s, 1500)); return hoja(body, intento + 1); }
  if (!j.ok) throw new Error(j.error || "Error del CRM");
  return j;
}
const hoyMadrid = () => new Intl.DateTimeFormat("sv-SE", { timeZone:"Europe/Madrid" }).format(new Date());
const hora = () => new Intl.DateTimeFormat("es-ES", { timeZone:"Europe/Madrid", hour:"2-digit", minute:"2-digit" }).format(new Date());

// Guion del nicho (empresas de reformas desde 22/12): variable GUION_AXIA_B64 en Render; en local, el archivo del repo
function guion(){
  if (E.GUION_AXIA_B64) return Buffer.from(E.GUION_AXIA_B64, "base64").toString("utf8");
  for (const p of [path.join(__dirname, "guion-axia.md"), path.join(__dirname, "../../../data/ventas/guion-reformas-corto.md")]){
    try { return fs.readFileSync(p, "utf8"); } catch (e) {}
  }
  return "";
}

let extrasCache = null;
async function extras(force){
  if (extrasCache && !force) return extrasCache;
  const r = await hoja({ action:"kv", clave:"axia-extras" });
  try { extrasCache = r.valor ? JSON.parse(r.valor) : {}; } catch (e) { extrasCache = {}; }
  return extrasCache;
}
const CAMPOS_EXTRA = ["contacto", "cargo", "email", "valor", "areas", "abogados", "programa", "entrada", "fuente", "motivo", "etiquetas", "loom", "visto"];
async function guardarExtra(id, ex){
  if (!ex || typeof ex !== "object") return;
  const all = await extras(true), cur = all[id] || {};
  for (const k of CAMPOS_EXTRA) if (ex[k] !== undefined) cur[k] = String(ex[k]).slice(0, 300);
  all[id] = cur;
  const r = await hoja({ action:"kv", clave:"axia-extras", valor:all });
  if (!r.ok) throw new Error(r.error || "No se pudieron guardar los datos extra");
  extrasCache = all;
}

// Comentario de Pau y email redactado del paso que toca (16/12). Van en su propia clave: {ID:{paso, comentario, texto}}.
// Se borran al apuntar el envío, para que la celda de la hoja (máx. 49.000 caracteres) no se llene.
let correosCache = null;
async function correos(force){
  if (correosCache && !force) return correosCache;
  const r = await hoja({ action:"kv", clave:"axia-correos" });
  try { correosCache = r.valor ? JSON.parse(r.valor) : {}; } catch (e) { correosCache = {}; }
  return correosCache;
}
async function guardarCorreo(id, c, enviado){
  if (!c && !enviado) return;
  const all = await correos(true);
  if (enviado){ if (!all[id]) return; delete all[id]; }
  else {
    const paso = Number(c.paso) || 1, cur = all[id] && all[id].paso === paso ? all[id] : { paso };
    if (c.comentario !== undefined) cur.comentario = String(c.comentario).trim().slice(0, 1000);
    if (c.texto !== undefined) cur.texto = String(c.texto).trim().slice(0, 2000);
    // 16/12: Pau elige qué email es (software + vídeo o redes) y pulsa «Enviar email N» (orden = cuándo lo pidió; null = cancelado)
    if (c.tipo !== undefined) cur.tipo = ["software", "redes"].includes(c.tipo) ? c.tipo : "";
    if (c.orden !== undefined) { if (c.orden) cur.orden = hoyMadrid() + " " + hora(); else delete cur.orden; }
    all[id] = cur;
  }
  const r = await hoja({ action:"kv", clave:"axia-correos", valor:all });
  if (!r.ok) throw new Error(r.error || "No se pudo guardar el comentario");
  correosCache = all;
}

// Columnas de la hoja que el CRM Axia puede tocar
const CAMPOS_HOJA = ["Negocio", "Tipo", "Zona", "Teléfono", "Dirección", "Web actual", "Ofrecer", "Origen", "Estado", "Próxima acción", "Prioridad", "Horario", "Notas"];
const ESTADOS = ["NUEVO", "POR LLAMAR", "VOLVER A LLAMAR", "CON FECHA", "REUNIÓN", "VISITAR", "SEGUIMIENTO", "DEMO ENVIADA", "INTERESADO", "APARCADO", "NO INTERESADO", "DESCARTADO", "CLIENTE"];
const firma = q => (q && q !== "Pau" ? q + " · " : "") + hora() + ": ";
function limpiaSet(set, quien){
  const out = {};
  for (const [k, v] of Object.entries(set || {})){
    if (!CAMPOS_HOJA.includes(k)) continue;
    if (k === "Estado" && !ESTADOS.includes(v)) throw new Error("Estado no válido: " + v);
    if (k === "Notas") { const t = String(v).trim().slice(0, 600); if (t) out.Notas = "+" + firma(quien) + t; continue; }
    out[k] = typeof v === "string" ? v.slice(0, 500) : v;
  }
  return out;
}
const esId = id => /^L-\d+$/.test(String(id || ""));
async function suyo(id, q){
  if (q === "Pau") return;
  const l = (await crm.leads()).find(x => x.ID === id);
  if (!l || !crm.deQuien([l], q).length) throw new Error("Este negocio no está en tu lista");
}

// Emails ya enviados a cada despacho, con su texto (16/12): una clave por despacho, «axia-mail-<ID>» = {N:{fecha, texto}}
async function enviados(id, q){
  if (q !== "Pau" || !esId(id)) return { enviados:{} };
  const r = await hoja({ action:"kv", clave:"axia-mail-" + id });
  try { return { enviados:r.valor ? JSON.parse(r.valor) : {} }; } catch (e) { return { enviados:{} }; }
}

// tras guardar (17/12): solo se vuelve a leer la hoja de leads; extras y correos ya están al día en la caché porque los acabamos de escribir,
// y las visitas no cambian al guardar. Antes cada guardado hacía 4 lecturas más a la hoja de Google (lentas) y el botón tardaba varios segundos.
async function datos(q, fresh, trasGuardar){
  const [rows, ex, vis, cor] = await Promise.all([trasGuardar && !fresh && crm.copia() || crm.leads(fresh), extras(fresh && !trasGuardar), q === "Pau" ? visitas(fresh && !trasGuardar).catch(() => ({})) : {}, q === "Pau" ? correos(!trasGuardar).catch(() => ({})) : {}]);
  // gmail: la cuenta de Google de Axia (variable AXIA_GMAIL en Render), para abrir los enlaces de Gmail en esa cuenta; solo para Pau
  return { rows:crm.deQuien(rows, q), extras:ex, visitas:vis, correos:cor, hoy:hoyMadrid(), quien:q, gmail:q === "Pau" ? (E.AXIA_GMAIL || "") : "" };
}
// Cada cambio lleva un identificador (op): si el navegador lo reintenta, no se apunta dos veces
const ops = new Map();
function guardarUnaVez(b, q){
  const op = String(b.op || "").slice(0, 40); if (!op) return guardar(b, q);
  const k = q + ":" + op;
  if (ops.has(k)) return ops.get(k).then(() => datos(q, false, true));
  const p = guardar(b, q); ops.set(k, p); p.catch(() => ops.delete(k));
  if (ops.size > 500) ops.delete(ops.keys().next().value);
  return p;
}
async function guardar(b, q){
  const id = String(b.id || ""); if (!esId(id)) throw new Error("Falta el ID");
  await suyo(id, q);
  const set = limpiaSet(b.set, q);
  let releer = false;
  // Primero lo que se puede repetir sin problema; la nota del historial va después, para que un reintento no la duplique
  if (b.extra) await guardarExtra(id, b.extra);
  if (set.Estado === "CLIENTE"){
    releer = true;
    delete set.Estado;
    if (Object.keys(set).length) await hoja({ action:"update", sheet:"leads", find:{ ID:id }, set });
    await hoja({ action:"to_client", find:{ ID:id }, row:{} });
  } else if (Object.keys(set).length){
    const r = await hoja({ action:"update", sheet:"leads", find:{ ID:id }, set });
    releer = !crm.parche(r.row);
  }
  const enviado = /email \d enviado/i.test(set.Notas || "");
  try { await guardarCorreo(id, b.correo, enviado); } catch (e) { if (!enviado) throw e; console.error("correo:", e.message); }
  // 19/12: si no ha cambiado nada de la hoja de leads (p. ej. «Enviar email N» o un comentario), no se vuelve a leer: era otra llamada lenta a Google
  return datos(q, releer, true);
}
async function nuevo(b, q){
  if (q !== "Pau") throw new Error("Solo Pau crea fichas");
  const row = limpiaSet(b.row, q);
  if (!row.Negocio) throw new Error("Falta el nombre de la empresa");
  if (row.Notas) row.Notas = row.Notas.slice(1);
  row.Estado = row.Estado || "POR LLAMAR";
  row.Origen = row.Origen || "CRM Axia " + hoyMadrid();
  const r = await hoja({ action:"append", sheet:"leads", row });
  if (b.extra) await guardarExtra(r.id, b.extra);
  const d = await datos(q, true); d.id = r.id; return d;
}
async function borrar(b, q){
  if (q !== "Pau") throw new Error("Solo Pau borra fichas");
  const id = String(b.id || ""); if (!esId(id)) throw new Error("Falta el ID");
  await hoja({ action:"delete", sheet:"leads", find:{ ID:id } });
  const all = await extras(true); if (all[id]){ delete all[id]; await hoja({ action:"kv", clave:"axia-extras", valor:all }); extrasCache = all; }
  return datos(q, true);
}

// Reels para subir a mano (13/12): Claude deja cada reel en Google Drive (carpeta con vídeo, portada y descripción)
// y apunta la ficha en la clave kv «axia-reels» (data/crm/reels-crm.mjs). Aquí Pau los ve y marca en qué red los ha subido.
const REDES = ["ig", "tt", "fb", "li"];
async function reels(){
  const r = await hoja({ action:"kv", clave:"axia-reels" });
  try { const v = r.valor ? JSON.parse(r.valor) : []; return Array.isArray(v) ? v : []; } catch (e) { return []; }
}
async function marcarReel(b, q){
  if (q !== "Pau") throw new Error("Solo Pau");
  const lista = await reels(), r = lista.find(x => String(x.n) === String(b.n));
  if (!r) throw new Error("No encuentro ese reel");
  if (!REDES.includes(b.red)) throw new Error("Red no válida");
  r.subido = r.subido || {};
  if (b.valor) r.subido[b.red] = hoyMadrid(); else delete r.subido[b.red];
  const w = await hoja({ action:"kv", clave:"axia-reels", valor:lista });
  if (!w.ok) throw new Error(w.error || "No se ha guardado");
  return { reels:lista };
}

// Visitas a las páginas de vídeo (axia.company/v/<código>/): cada página avisa con una imagen invisible a los 3 s de estar abierta.
// Se guarda en la clave kv «axia-visitas» = { código: { n, primera, ultima, ts:[últimas 20] } }. Sin cookies ni datos personales (ni IP).
const BOT = /bot|crawl|spider|preview|scan|headless|curl|wget|python|node-fetch|facebookexternalhit|slurp|monitor|virus|safelinks|proofpoint|mimecast|barracuda/i;
let visCache = null, visCola = Promise.resolve();
async function visitas(force){
  if (visCache && !force) return visCache;
  const r = await hoja({ action:"kv", clave:"axia-visitas" });
  try { visCache = r.valor ? JSON.parse(r.valor) : {}; } catch (e) { visCache = {}; }
  return visCache;
}
function visita(req, res){
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  res.writeHead(200, { "Content-Type":"image/gif", "Cache-Control":"no-store", "Access-Control-Allow-Origin":"*" }); res.end(gif);
  const c = String(new URL(req.url, "http://x").searchParams.get("c") || "");
  if (!/^[0-9a-f]{8}$/.test(c) || BOT.test(req.headers["user-agent"] || "")) return;
  visCola = visCola.then(async () => {
    const all = await visitas(true), v = all[c] || { n:0, primera:"", ultima:"", ts:[] }, ahora = new Date().toISOString();
    if (v.ts.length && Date.now() - Date.parse(v.ts[v.ts.length - 1]) < 60000) return; // recargas seguidas = misma visita
    v.n++; v.primera = v.primera || ahora; v.ultima = ahora; v.ts = [...v.ts, ahora].slice(-20); all[c] = v;
    await hoja({ action:"kv", clave:"axia-visitas", valor:all }); visCache = all;
  }).catch(e => console.error("visita:", e.message));
}

async function handle(req, res, P, send, readBody){
  const q = req.quien;
  const ok = p => p.then(d => send(res, 200, d)).catch(e => send(res, 502, { error:String(e.message || e) }));
  if (req.method === "GET"){
    if (P === "/api/axia/datos") return ok(datos(q, new URL(req.url, "http://x").searchParams.has("fresh")));
    if (P === "/api/axia/enviados") return ok(enviados(new URL(req.url, "http://x").searchParams.get("id"), q));
    if (P === "/api/axia/guion") return send(res, 200, { texto:guion() });
    if (P === "/api/axia/reels") return ok(q === "Pau" ? reels().then(r => ({ reels:r })) : Promise.resolve({ reels:[] }));
    if (P === "/api/axia/agenda") return ok(q === "Pau" ? crm.agenda() : Promise.resolve({ conectado:false, eventos:[] }));
    return send(res, 404, { error:"no" });
  }
  return readBody(req, b => {
    if (!b) return send(res, 400, { error:"json" });
    if (P === "/api/axia/guardar") return ok(guardarUnaVez(b, q));
    if (P === "/api/axia/nuevo") return ok(nuevo(b, q));
    if (P === "/api/axia/borrar") return ok(borrar(b, q));
    if (P === "/api/axia/reel-marcar") return ok(marcarReel(b, q));
    if (P === "/api/axia/email") return ok(crm.email ? crm.email({ ...b, quien:q }) : Promise.reject(new Error("sin email")));
    send(res, 404, { error:"no" });
  });
}
module.exports = { handle, visita };
