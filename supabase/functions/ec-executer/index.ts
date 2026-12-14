// Exécute une action validée dans l'espace client bnIA. Appelée par la page bnia.fr/espace juste après « Valider ».
// Client de démo : l'envoi est simulé. Vrai client : l'envoi réel arrive avec la connexion de ses outils (Gmail, Instagram, agenda).
import { createClient } from "jsr:@supabase/supabase-js@2";

const ORIGINES = ["https://bnia.fr", "https://www.bnia.fr"];
const cors = (o: string | null) => ({
  "Access-Control-Allow-Origin": o && ORIGINES.includes(o) ? o : ORIGINES[0],
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
});
const json = (b: unknown, s: number, h: Record<string, string>) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...h, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  const h = cors(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response("ok", { headers: h });
  if (req.method !== "POST") return json({ erreur: "methode" }, 405, h);
  const auth = req.headers.get("Authorization") || "";
  // Lecture avec les droits du client connecté : la RLS garantit qu'il ne touche qu'à ses propres actions
  const moi = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  let body: { action?: string } = {};
  try { body = await req.json(); } catch { /* vide */ }
  if (!body.action) return json({ erreur: "action_manquante" }, 400, h);

  const { data: a } = await moi.from("ec_actions").select("*").eq("id", body.action).maybeSingle();
  if (!a) return json({ erreur: "introuvable" }, 404, h);
  if (a.statut !== "validee") return json({ erreur: "pas_validee", action: a }, 409, h);
  const { data: c } = await admin.from("ec_clients").select("demo").eq("id", a.client_id).single();

  let maj: Record<string, unknown>;
  if (c?.demo) {
    maj = { statut: "faite", note: "Démo : envoi simulé, rien n'est parti." };
  } else {
    // shortcut: pas encore d'envoi réel ; l'action reste « validée » jusqu'au branchement des outils du client (étape 3)
    maj = { note: "Validée. L'envoi réel sera fait dès que vos outils seront connectés." };
  }
  const { data: fin, error } = await admin.from("ec_actions").update(maj).eq("id", a.id).eq("statut", "validee").select().single();
  if (error) return json({ erreur: error.message }, 500, h);
  if (fin.statut === "faite" && a.ref?.devis) {
    const { data: d } = await admin.from("ec_devis").select("nb_relances").eq("id", a.ref.devis).single();
    await admin.from("ec_devis").update({ relance_le: new Date().toISOString(), nb_relances: (d?.nb_relances || 0) + 1 }).eq("id", a.ref.devis);
  }
  return json({ action: fin }, 200, h);
});
