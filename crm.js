// CRM Axia: puente entre la app y la hoja de Google (Apps Script) + Google Calendar (iCal), Todoist y Metricool.
// Todas las claves viven en variables de entorno del servidor; la app solo habla con /api/crm/* (protegido por el PIN).
const fs = require("fs"), path = require("path");
const E = process.env;
const TZ = "Europe/Madrid";
// El guion (lleva precios) no va en el repositorio público: en Render vive en la variable GUION_B64; en local, en guion.md
const leeGuion = () => { if (E.GUION_B64) return Buffer.from(E.GUION_B64, "base64").toString("utf8"); try { return fs.readFileSync(path.join(__dirname, "guion.md"), "utf8"); } catch (e) { return ""; } };

/* ---------- hoja de Google ---------- */
async function hoja(body){
  if (!E.CRM_URL || !E.CRM_TOKEN) throw new Error("Falta CRM_URL / CRM_TOKEN en el servidor");
  const r = await fetch(E.CRM_URL, { method:"POST", body:JSON.stringify({ token:E.CRM_TOKEN, ...body }), redirect:"follow" });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || "Error del CRM");
  return j;
}
let cache = { t:0, rows:null };
async function leads(force){
  if (!force && cache.rows && Date.now() - cache.t < 60000) return cache.rows;
  const t0 = Date.now(), j = await hoja({ action:"get", sheet:"leads" });
  // si se guardó una ficha mientras se leía la hoja, vale la fila recién guardada
  cache = { t:Date.now(), rows:(j.rows || []).map(r => { const p = parches.get(r.ID); return p && p.t > t0 ? p.row : r; }) };
  return cache.rows;
}
// 23/12: al guardar, la hoja ya devuelve la fila cambiada; se pone en la copia y no hay que releerlo todo (2-4 s)
const parches = new Map();
function parche(row){
  if (!row || !row.ID) return false;
  parches.set(row.ID, { t:Date.now(), row });
  if (!cache.rows || !cache.rows.some(r => r.ID === row.ID)) return false;
  cache.rows = cache.rows.map(r => r.ID === row.ID ? row : r);
  return true;
}
const copia = () => cache.rows;
// Resultados de llamada (igual que scripts/ventas.mjs, más «seguimiento»)
const RES = {
  "no-contesta": { Estado:"VOLVER A LLAMAR", nota:"no contesta" },
  "no-interesa": { Estado:"NO INTERESADO", nota:"no le interesa" },
  "volver":      { Estado:"CON FECHA", nota:"volver a llamar", accion:"Llamar " },
  "reunion":     { Estado:"REUNIÓN", nota:"demo agendada", accion:"Demo " },
  "interesado":  { Estado:"INTERESADO", nota:"interesado" },
  "seguimiento": { Estado:"SEGUIMIENTO", nota:"seguimiento", accion:"Seguimiento " },
  "descartar":   { Estado:"DESCARTADO", nota:"descartado" },
};
// Cada vendedor ve solo su sector: Raffi las inmobiliarias, Rayan las gestorías y asesorías. Pau, todo.
// Manda el campo Tipo; el nombre solo cuenta si la ficha no tiene tipo
const RX_INMO = /inmobil|finques|fincas|real estate|immobil|habitat|llar|home/i, RX_GEST = /gestor|asesor|assessor|tr[aà]mit|consult/i;
const esInmo = l => RX_INMO.test(l.Tipo || l.Negocio || "");
const esGest = l => RX_GEST.test(l.Tipo || l.Negocio || "");
// Desde 28/10/2026 Rayan también llama a clínicas de fisioterapia y salud (nicho nuevo, más fácil)
const RX_SALUD = /fisio|osteo|podo|quiro|cl[ií]nica/i;
const esSalud = l => RX_SALUD.test(l.Tipo || l.Negocio || "");
const SECTOR = { Raffi:esInmo, Rayan: l => esGest(l) || esSalud(l) };
const deQuien = (rows, q) => SECTOR[q] ? rows.filter(SECTOR[q]) : rows;
async function suyo(id, q){
  if (!SECTOR[q]) return;
  const l = (await leads()).find(x => x.ID === id);
  if (!l || !SECTOR[q](l)) throw new Error("Este negocio no está en tu lista");
}
// Avisos grandes al abrir la app (avisos.json): { para, desde, hasta, titulo, texto }
function avisos(q){
  let a = []; try { a = JSON.parse(fs.readFileSync(path.join(__dirname, "avisos.json"), "utf8")); } catch (e) {}
  const hoy = madrid(new Date()).slice(0, 10);
  return { avisos:a.filter(x => (x.para === q || x.para === "todos") && (!x.desde || x.desde <= hoy) && (!x.hasta || hoy <= x.hasta)) };
}
async function resultado(b){
  const r = RES[b.resultado], id = String(b.id || "");
  if (!r || !/^L-\d+$/.test(id)) throw new Error("Datos incorrectos");
  await suyo(id, b.quien);
  const detalle = String(b.detalle || "").slice(0, 300), hora = madrid(new Date()).slice(11, 16), firma = (b.quien && b.quien !== "Pau" ? b.quien + " · " : "") + hora + ": ";
  const set = { Notas:`+${firma}${r.nota}${detalle ? ": " + detalle : ""}`, Estado:r.Estado };
  if (r.accion) set["Próxima acción"] = r.accion + detalle;
  await hoja({ action:"update", sheet:"leads", find:{ ID:id }, set });
  cache.t = 0;
  return { ok:true };
}
async function nota(b){
  const id = String(b.id || ""), t = String(b.texto || "").trim().slice(0, 500);
  if (!/^L-\d+$/.test(id) || !t) throw new Error("Datos incorrectos");
  await suyo(id, b.quien);
  await hoja({ action:"update", sheet:"leads", find:{ ID:id }, set:{ Notas:"+" + (b.quien && b.quien !== "Pau" ? b.quien + " · " : "") + madrid(new Date()).slice(11, 16) + ": " + t } });
  cache.t = 0;
  return { ok:true };
}

/* ---------- Google Calendar por su dirección secreta iCal ---------- */
const dosD = n => String(n).padStart(2, "0");
const madrid = d => { // Date → "AAAA-MM-DDTHH:MM" en hora de Madrid
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone:TZ, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hour12:false }).formatToParts(d).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour === "24" ? "00" : p.hour}:${p.minute}`;
};
function fechaICS(v, params){
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/);
  if (!m) return null;
  if (!m[4]) return { iso:`${m[1]}-${m[2]}-${m[3]}`, dia:true };
  if (m[7]) return { iso:madrid(new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]))), dia:false };
  return { iso:`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`, dia:false }; // con TZID (Europe/Madrid) o sin zona: hora local
}
function parseICS(txt, desde, hasta){
  const out = [];
  txt.replace(/\r?\n[ \t]/g, "").split("BEGIN:VEVENT").slice(1).forEach(b => {
    const get = k => { const m = b.match(new RegExp("^" + k + "((?:;[^:\\r\\n]*)?):(.*)$", "m")); return m ? { p:m[1], v:m[2].trim() } : null; };
    const s = get("DTSTART"); if (!s) return;
    const ini = fechaICS(s.v, s.p); if (!ini) return;
    const dia = ini.iso.slice(0, 10);
    if (dia < desde || dia > hasta) return;
    const fin = get("DTEND"), sum = get("SUMMARY"), loc = get("LOCATION");
    const un = t => (t || "").replace(/\\n/g, " ").replace(/\\([,;\\])/g, "$1");
    out.push({ titulo:un(sum && sum.v) || "(sin título)", inicio:ini.iso, fin:fin ? (fechaICS(fin.v, fin.p) || {}).iso : null, todoElDia:ini.dia, lugar:un(loc && loc.v) });
  });
  return out.sort((a, b) => a.inicio.localeCompare(b.inicio));
}
let calCache = { t:0, ev:null };
// Agenda y correo a través del Apps Script del CRM (cuenta de Google de Pau): sin claves extra
let resCache = { t:0, d:null };
async function resumenGoogle(){
  if (!resCache.d || Date.now() - resCache.t > 5 * 60000){ resCache = { t:Date.now(), d:await hoja({ action:"resumen" }) }; }
  return resCache.d;
}
async function correo(){
  try { const r = await resumenGoogle(); return { conectado:true, correos:r.correos || [] }; } catch (e) { return { conectado:false, correos:[], error:String(e.message || e) }; }
}
async function redes(){
  const r = await hoja({ action:"kv", clave:"redes" });
  return { datos:r.valor ? JSON.parse(r.valor) : null, actualizado:r.actualizado || null };
}
async function agenda(){
  if (!E.ICS_URL){ try { const r = await resumenGoogle(); return { conectado:true, eventos:r.eventos || [] }; } catch (e) { return { conectado:false, eventos:[] }; } }
  if (!calCache.ev || Date.now() - calCache.t > 5 * 60000){
    const txt = await (await fetch(E.ICS_URL)).text();
    const hoy = madrid(new Date()).slice(0, 10);
    const d = new Date(); d.setDate(d.getDate() + 14);
    calCache = { t:Date.now(), ev:parseICS(txt, hoy, madrid(d).slice(0, 10)) };
  }
  return { conectado:true, eventos:calCache.ev };
}

/* ---------- Todoist ---------- */
async function todoist(b){
  if (!E.TODOIST_TOKEN) throw new Error("Todoist no está conectado (falta TODOIST_TOKEN)");
  const content = String(b.content || "").slice(0, 300); if (!content) throw new Error("Tarea vacía");
  const r = await fetch("https://api.todoist.com/api/v1/tasks", { method:"POST", headers:{ "Content-Type":"application/json", Authorization:"Bearer " + E.TODOIST_TOKEN },
    body:JSON.stringify({ content, due_string:String(b.due || "hoy"), due_lang:"es", priority:b.prioridad === 1 ? 4 : 1 }) });
  if (!r.ok) throw new Error("Todoist: " + r.status);
  const j = await r.json();
  return { ok:true, url:j.url || "https://app.todoist.com/app/task/" + j.id };
}

async function tareasTodoist(){
  if (!E.TODOIST_TOKEN) return { conectado:false, tareas:[] };
  const r = await fetch("https://api.todoist.com/api/v1/tasks/filter?query=" + encodeURIComponent("today | overdue | 7 days"), { headers:{ Authorization:"Bearer " + E.TODOIST_TOKEN } });
  if (!r.ok) throw new Error("Todoist: " + r.status);
  const j = await r.json();
  return { conectado:true, tareas:(j.results || j).map(x => ({ id:x.id, texto:x.content, fecha:x.due ? (x.due.datetime || x.due.date) : "", prioridad:x.priority, url:x.url || "https://app.todoist.com/app/task/" + x.id })).sort((a, b) => String(a.fecha || "9").localeCompare(String(b.fecha || "9"))) };
}
async function cerrarTodoist(b){
  if (!E.TODOIST_TOKEN) throw new Error("Todoist no está conectado");
  const id = String(b.id || "").replace(/[^\w]/g, ""); if (!id) throw new Error("Falta la tarea");
  const r = await fetch("https://api.todoist.com/api/v1/tasks/" + id + "/close", { method:"POST", headers:{ Authorization:"Bearer " + E.TODOIST_TOKEN } });
  if (!r.ok) throw new Error("Todoist: " + r.status);
  return { ok:true };
}

/* ---------- Metricool: publicaciones programadas ---------- */
async function metricool(){
  if (!E.METRICOOL_TOKEN || !E.METRICOOL_USER || !E.METRICOOL_BLOG) return { conectado:false, posts:[] };
  const ini = madrid(new Date()).slice(0, 10), d = new Date(); d.setDate(d.getDate() + 14);
  const q = new URLSearchParams({ blogId:E.METRICOOL_BLOG, userId:E.METRICOOL_USER, start:ini + "T00:00:00", end:madrid(d).slice(0, 10) + "T23:59:59", timezone:TZ });
  const r = await fetch("https://app.metricool.com/api/v2/scheduler/posts?" + q, { headers:{ "X-Mc-Auth":E.METRICOOL_TOKEN } });
  if (!r.ok) throw new Error("Metricool: " + r.status);
  const j = await r.json();
  const posts = (j.data || j || []).map(p => ({ texto:String(p.text || "").slice(0, 140), fecha:(p.publicationDate && (p.publicationDate.dateTime || p.publicationDate)) || "", redes:(p.providers || []).map(x => x.network || x).join(", ") }));
  return { conectado:true, posts };
}

/* ---------- Mensajes tras la llamada: WhatsApp y email ---------- */
// El agente redacta con lo que Pau escribe («qué piden»); Pau lo revisa y lo envía. Con ANTHROPIC_API_KEY redacta Claude; sin ella, una plantilla.
const FIRMA = q => q + " · Axia\nWhatsApp Business: 684 48 35 49\naxia.company";
async function redactar(b){
  const canal = b.canal === "email" ? "email" : "whatsapp", tema = String(b.tema || "").trim().slice(0, 600);
  if (!tema) throw new Error("Escribe qué hay que enviar");
  const l = /^L-\d+$/.test(String(b.id || "")) ? (await leads()).find(x => x.ID === b.id) : null;
  if (l) await suyo(l.ID, b.quien);
  const negocio = l ? l.Negocio : "", quien = ["Pau", "Rayan", "Raffi"].includes(b.firma) ? b.firma : (b.quien || "Pau");
  let asunto = "", texto = "";
  if (E.ANTHROPIC_API_KEY){
    try {
      const A = require("@anthropic-ai/sdk"), c = new (A.default || A)();
      const r = await c.messages.create({ model:E.CEREBRO_MODELO_EQUIPO || "claude-haiku-5-5", max_tokens:700,
        system:`Redactas mensajes de seguimiento de Axia justo después de una llamada a un negocio. Español de España, cercano y profesional, de tú si es WhatsApp y de usted solo si el tema lo pide. Corto: WhatsApp 2-4 frases; email 4-8 frases. Habla de lo que gana el negocio (tiempo, clientes, citas), nunca de «agentes» ni jerga de IA. No des precios salvo que el tema los traiga escritos. No inventes datos. No pongas firma (se añade sola). Nunca escribas «soy X de Axia» ni «de Axia» al presentarte: preséntate solo con el nombre. El asunto del email no lleva la marca Axia. ${canal === "email" ? 'Devuelve JSON: {"asunto":"...","texto":"..."}' : 'Devuelve JSON: {"texto":"..."}'} y nada más.`,
        messages:[{ role:"user", content:`Negocio: ${negocio || "(sin ficha)"}${l && l.Tipo ? " (" + l.Tipo + ", " + (l.Zona || "") + ")" : ""}\nLlamó: ${quien} de Axia\nQué hay que enviar: ${tema}` }] });
      const j = JSON.parse((r.content.find(x => x.type === "text") || {}).text.replace(/^[^{]*/, "").replace(/[^}]*$/, ""));
      asunto = j.asunto || ""; texto = j.texto || "";
    } catch (e) { texto = ""; }
  }
  if (!texto){
    texto = canal === "email"
      ? `Hola${negocio ? ", equipo de " + negocio : ""}:\n\nGracias por atenderme por teléfono hace un momento. Como te comenté, te envío lo que me pediste: ${tema}.\n\nSi te va bien, lo vemos en 15 minutos cuando te encaje.\n\nUn saludo,`
      : `Hola${negocio ? ", " + negocio : ""} 👋 Soy ${quien}. Gracias por atenderme. Te paso lo que hablamos: ${tema}.`;
    asunto = tema.charAt(0).toUpperCase() + tema.slice(1, 70);
  }
  if (canal === "email"){ texto = texto.replace(/\s+$/, "") + "\n\n" + FIRMA(quien); return { asunto:String(asunto || "Lo que hablamos").replace(/^\s*Axia\s*[·:|-]\s*/i, ""), texto, ia:!!E.ANTHROPIC_API_KEY }; }
  return { texto, ia:!!E.ANTHROPIC_API_KEY };
}
async function email(b){
  const to = String(b.to || "").trim();
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(to)) throw new Error("El correo no es válido");
  if (b.id) await suyo(String(b.id), b.quien);
  await hoja({ action:"email", to, nombre:["Pau", "Rayan", "Raffi"].includes(b.firma) ? b.firma : (b.quien || "Pau"), asunto:String(b.asunto || "").slice(0, 200), texto:String(b.texto || "").slice(0, 8000) });
  if (/^L-\d+$/.test(String(b.id || ""))) await nota({ id:b.id, quien:b.quien, texto:`email enviado a ${to}: ${String(b.asunto || "").slice(0, 120)}` });
  return { ok:true };
}

const conexiones = () => ({ hoja:!!(E.CRM_URL && E.CRM_TOKEN), calendar:!!E.ICS_URL || !!resCache.d, correo:!!resCache.d, todoist:!!E.TODOIST_TOKEN, metricool:!!(E.METRICOOL_TOKEN && E.METRICOOL_USER && E.METRICOOL_BLOG), guion:!!leeGuion() });

/* ---------- rutas ---------- */
async function handle(req, res, P, send, readBody){
  const ok = p => p.then(d => send(res, 200, d)).catch(e => send(res, 502, { error:String(e.message || e) }));
  if (req.method === "GET"){
    if (P === "/api/crm/leads") return ok(leads(new URL(req.url, "http://x").searchParams.has("fresh")).then(rows => ({ rows:deQuien(rows, req.quien), hoy:madrid(new Date()).slice(0, 10) })));
    if (P === "/api/crm/agenda") return ok(agenda());
    if (P === "/api/crm/metricool") return ok(metricool());
    if (P === "/api/crm/tareas") return ok(tareasTodoist());
    if (P === "/api/crm/correo") return ok(correo());
    if (P === "/api/crm/redes") return ok(redes());
    if (P === "/api/crm/conexiones") return send(res, 200, conexiones());
    if (P === "/api/crm/avisos") return send(res, 200, avisos(req.quien));
    if (P === "/api/crm/guion-base") return send(res, 200, { texto:leeGuion() });
    return send(res, 404, { error:"no" });
  }
  return readBody(req, b => {
    if (!b) return send(res, 400, { error:"json" });
    if (b) b.quien = req.quien;
    if (P === "/api/crm/resultado") return ok(resultado(b));
    if (P === "/api/crm/nota") return ok(nota(b));
    if (P === "/api/crm/redactar") return ok(redactar(b));
    if (P === "/api/crm/email") return ok(email(b));
    if (P === "/api/crm/todoist") return ok(todoist(b));
    if (P === "/api/crm/todoist-cerrar") return ok(cerrarTodoist(b));
    send(res, 404, { error:"no" });
  });
}
module.exports = { handle, leads, parche, copia, deQuien, esInmo, esGest, agenda, correo, redes, metricool, tareasTodoist, todoist, nota, resultado, leeGuion, conexiones, email };
