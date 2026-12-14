// Moteur des agents bnIA : chaque agent prépare des actions « à valider » dans l'espace client (bnia.fr/espace).
// Appelé par pg_cron (en-tête x-cron-secret, vérifié dans le Vault) ou par l'admin bnIA connecté.
// Secrets : ANTHROPIC_API_KEY (déjà utilisé par Tampon) ; SMTP_PASS (mot de passe de contact@bnia.fr) pour prévenir le client, facultatif.
import { createClient } from "jsr:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";

const ADMIN = "benjaminjouy44@gmail.com";
const ORIGINES = ["https://bnia.fr", "https://www.bnia.fr"];
const cors = (o: string | null) => ({
  "Access-Control-Allow-Origin": o && ORIGINES.includes(o) ? o : ORIGINES[0],
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
});
const json = (b: unknown, s: number, h: Record<string, string>) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...h, "Content-Type": "application/json" } });
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

type Agent = { id: string; client_id: string; nom: string; consignes: string; modele: string; regle: string; rythme: string; ec_clients: { nom: string; demo: boolean } };
type Devis = { id: string; numero: string; pour_nom: string; pour_mail: string; objet: string; montant: number | null; envoye_le: string; nb_relances: number };

async function claude(system: string, user: string, outil: Record<string, unknown>) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": Deno.env.get("ANTHROPIC_API_KEY")!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: Deno.env.get("EC_MODELE") || "claude-haiku-5-5", max_tokens: 700, system,
      tools: [outil], tool_choice: { type: "tool", name: outil.name }, messages: [{ role: "user", content: user }],
    }),
  });
  const d = await r.json().catch(() => null);
  const a = d?.content?.find?.((c: { type: string }) => c.type === "tool_use")?.input;
  if (!r.ok || !a) throw new Error("IA : " + String(d?.error?.message || r.status).slice(0, 200));
  return a;
}

// --- Max : relance les devis envoyés il y a 7 jours ou plus, sans réponse ---
const OUTIL_RELANCE = {
  name: "relance", description: "Le mail de relance que Max propose ; le client le relit et le valide avant envoi.",
  input_schema: { type: "object", properties: { objet: { type: "string" }, texte: { type: "string", description: "Corps du mail, 80 mots maximum, avec formule de politesse et signature." } }, required: ["objet", "texte"] },
};
async function max(agent: Agent) {
  const nomClient = agent.ec_clients.nom;
  const limite = new Date(Date.now() - 7 * 864e5);
  const { data: devis, error } = await admin.from("ec_devis").select("*").eq("client_id", agent.client_id).eq("statut", "envoye")
    .lte("envoye_le", limite.toISOString().slice(0, 10)).lt("nb_relances", 2).order("envoye_le").limit(10);
  if (error) throw error;
  const { data: ouvertes } = await admin.from("ec_actions").select("ref").eq("client_id", agent.client_id).in("statut", ["en_attente", "validee"]);
  const dejaPris = new Set((ouvertes || []).map((a: { ref: { devis?: string } }) => a.ref?.devis));
  let crees = 0, aValider = 0;
  for (const d of (devis || []) as (Devis & { relance_le: string | null })[]) {
    if (dejaPris.has(d.id) || (d.relance_le && new Date(d.relance_le) > limite) || crees >= 5) continue;
    const jours = Math.round((Date.now() - new Date(d.envoye_le).getTime()) / 864e5);
    const r = await claude(
      `Tu es Max, l'agent qui relance les devis de l'entreprise « ${nomClient} ». Tu écris un mail de relance court, poli et naturel, en français, au nom de l'entreprise, sans faute d'orthographe. N'invente aucun chiffre, date ou remise absents des données. Consignes de l'entreprise : ${agent.consignes || "aucune"}`,
      `Devis ${d.numero} envoyé il y a ${jours} jours à ${d.pour_nom} : « ${d.objet} »${d.montant ? `, ${d.montant} €` : ""}. ` +
        (d.nb_relances ? `C'est la ${d.nb_relances + 1}e relance : reste bref.` : "C'est la première relance."),
      OUTIL_RELANCE);
    // Règle « automatique » : pas de validation ; client de démo = envoi simulé, sinon part dès que ses outils sont connectés
    const auto = agent.regle === "auto", demo = agent.ec_clients.demo;
    const { error: e } = await admin.from("ec_actions").insert({
      client_id: agent.client_id, agent_id: agent.id, type: "mail", titre: `Relance du devis ${d.numero} (${d.pour_nom})`,
      apercu: { a: d.pour_mail, objet: String(r.objet).slice(0, 200), texte: String(r.texte).slice(0, 3000) }, ref: { devis: d.id }, minutes: 10,
      ...(auto ? { statut: demo ? "faite" : "validee", decide_le: new Date().toISOString(),
        note: demo ? "Automatique (démo) : envoi simulé, rien n'est parti." : "Automatique : part dès que vos outils seront connectés." } : {}),
    });
    if (e) throw e;
    if (auto && demo) await admin.from("ec_devis").update({ relance_le: new Date().toISOString(), nb_relances: d.nb_relances + 1 }).eq("id", d.id);
    else if (!auto) aValider++;
    crees++;
  }
  return { crees, aValider };
}
const MODELES: Record<string, (a: Agent) => Promise<{ crees: number; aValider: number }>> = { max };

async function prevenir(clientId: string, nomClient: string, n: number) {
  const pass = Deno.env.get("SMTP_PASS");
  if (!pass) return "smtp_non_configure";
  const { data: m } = await admin.from("ec_membres").select("user_id").eq("client_id", clientId);
  const mails: string[] = [];
  for (const x of m || []) { const { data } = await admin.auth.admin.getUserById(x.user_id); if (data?.user?.email) mails.push(data.user.email); }
  if (!mails.length) return "aucun_membre";
  const t = nodemailer.createTransport({ host: "ssl0.ovh.net", port: 465, secure: true, auth: { user: "contact@bnia.fr", pass } });
  await t.sendMail({
    from: "bnIA <contact@bnia.fr>", to: mails,
    subject: n > 1 ? `${n} actions vous attendent` : "1 action vous attend",
    text: `Bonjour,\n\nVos agents ont préparé ${n > 1 ? `${n} actions` : "une action"} pour ${nomClient}. Rien ne part sans votre accord.\n\nPour les relire et les valider : https://bnia.fr/espace/\n\nbnIA`,
  });
  return "envoye";
}

Deno.serve(async (req) => {
  const h = cors(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response("ok", { headers: h });
  if (req.method !== "POST") return json({ erreur: "methode" }, 405, h);
  // Autorisé : la tâche planifiée (secret du Vault) ou l'admin bnIA connecté
  const sec = req.headers.get("x-cron-secret");
  let ok = false;
  if (sec) { const { data } = await admin.rpc("ec_verif_cron", { p_secret: sec }); ok = data === true; }
  else {
    const { data: u } = await admin.auth.getUser((req.headers.get("Authorization") || "").replace("Bearer ", ""));
    ok = u?.user?.email === ADMIN;
  }
  if (!ok) return json({ erreur: "non_autorise" }, 401, h);
  if (!Deno.env.get("ANTHROPIC_API_KEY")) return json({ erreur: "ia_non_configuree" }, 503, h);

  let body: { client_id?: string } = {};
  try { body = await req.json(); } catch { /* vide */ }
  let q = admin.from("ec_agents").select("id,client_id,nom,consignes,modele,regle,rythme,ec_clients(nom,demo)").eq("actif", true).not("modele", "is", null);
  if (body.client_id) q = q.eq("client_id", body.client_id);
  const { data: agents, error } = await q;
  if (error) return json({ erreur: error.message }, 500, h);

  const bilan: Record<string, unknown>[] = [];
  const parClient = new Map<string, { nom: string; n: number }>();
  // Rythme choisi par le client (les lancements manuels de l'admin l'ignorent) ; la tâche tourne de 8 h à 19 h
  const heure = Number(new Intl.DateTimeFormat("fr-FR", { hour: "numeric", hourCycle: "h23", timeZone: "Europe/Paris" }).format(new Date()));
  for (const a of (agents || []) as unknown as Agent[]) {
    const f = MODELES[a.modele];
    if (!f) continue;
    if (!body.client_id && ((a.rythme === "matin" && heure !== 8) || (a.rythme === "soir" && heure !== 18))) continue;
    try {
      const { crees, aValider } = await f(a);
      bilan.push({ agent: a.nom, client: a.ec_clients.nom, crees, aValider });
      const c = parClient.get(a.client_id) || { nom: a.ec_clients.nom, n: 0 };
      c.n += aValider; parClient.set(a.client_id, c);
    } catch (e) { bilan.push({ agent: a.nom, client: a.ec_clients.nom, erreur: String((e as Error).message || e).slice(0, 200) }); }
  }
  const notifs: Record<string, string> = {};
  for (const [id, c] of parClient) if (c.n) {
    try { notifs[c.nom] = await prevenir(id, c.nom, c.n); } catch (e) { notifs[c.nom] = "erreur : " + String((e as Error).message).slice(0, 120); }
  }
  return json({ bilan, notifs }, 200, h);
});
