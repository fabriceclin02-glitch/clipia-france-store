// ============================================================================
// generer-apres — Supabase Edge Function (Deno)
// Boutique Clipia-Stick — espace « Mes projets », bouton « Générer l'après ».
//
// Rôle : recevoir la photo d'une pièce envoyée par un client CONNECTÉ et les
// visuels des produits qu'il a choisis (mur / sol / plan de travail), appeler
// le service d'édition d'image Cloudflare Workers AI (FLUX.2 [klein] 4B),
// et renvoyer l'image « après » en base64.
//
// La clé Cloudflare n'existe QUE côté serveur, dans les secrets Supabase :
//   CLOUDFLARE_ACCOUNT_ID  — identifiant du compte Cloudflare
//   CLOUDFLARE_API_TOKEN   — jeton API Cloudflare avec la permission Workers AI
// Elle n'apparaît jamais dans le code public du site (page statique GitHub).
//
// Quota gratuit (vérifié le 2026-12-29 sur la page officielle Cloudflare) :
// 10 000 Neurons/jour, remis à zéro à 00:00 UTC. Un rendu 1024×1024 avec la
// photo + jusqu'à 3 visuels produits coûte ≈ 110–130 Neurons, soit environ
// 75 à 90 rendus gratuits par jour. Sur le plan Workers Free, une fois le
// quota épuisé les appels échouent (erreur 3036) — aucune facturation
// possible, aucun dépassement surprise.
//
// Contrat d'appel (POST, JSON) — voir CAHIER-DES-CHARGES-BOUTON.md :
//   {
//     "photo":      { "data": "<base64 sans préfixe>", "type": "image/jpeg" },
//     "references": [
//       { "surface": "mur",  "nom": "Panneau mural …", "data": "<base64>", "type": "image/jpeg" },
//       { "surface": "sol",  "nom": "Dalle vinyle …",  "data": "<base64>", "type": "image/jpeg" },
//       { "surface": "plan", "nom": "Film marbre …",   "data": "<base64>", "type": "image/jpeg" }
//     ],
//     "largeur": 1024, "hauteur": 1024        // optionnel, valeurs limitées
//   }
// Réponse succès (200) :
//   { "image": "<base64>", "type": "image/png", "largeur": 1024, "hauteur": 1024 }
// Erreurs : { "erreur": "<message en français>" } avec le bon code HTTP
//   400 requête invalide · 401 non connecté · 413 image trop lourde
//   429 quota quotidien atteint · 502 service d'image indisponible
//
// Contraintes du modèle (doc officielle Cloudflare) :
//   - entrées multipart obligatoires, champs input_image_0 … input_image_3 ;
//   - chaque image d'entrée doit faire MOINS de 512×512 px (le navigateur
//     redimensionne avant l'envoi ; on revérifie ici la taille des données) ;
//   - 4 images d'entrée maximum : la photo + 3 visuels produits au plus.
// ============================================================================

import { createClient } from "jsr:@supabase/supabase-js@2";

const ORIGINE_BOUTIQUE = "https://clipia-stick.clipiax10-ultra.com";
const MODELE = "@cf/black-forest-labs/flux-2-klein-4b";

// Garde-fous taille : une image < 512×512 en JPEG pèse rarement plus de
// 400 Ko. On refuse tout envoi manifestement trop lourd (photo non
// redimensionnée) plutôt que de le laisser échouer chez Cloudflare.
const MAX_BASE64_PAR_IMAGE = 900_000; // ≈ 675 Ko binaires
const MAX_BASE64_TOTAL = 2_800_000;

const CORS = {
  "Access-Control-Allow-Origin": ORIGINE_BOUTIQUE,
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

function json(corps: unknown, statut = 200): Response {
  return new Response(JSON.stringify(corps), {
    status: statut,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function base64VersOctets(b64: string): Uint8Array {
  const brut = atob(b64);
  const octets = new Uint8Array(brut.length);
  for (let i = 0; i < brut.length; i++) octets[i] = brut.charCodeAt(i);
  return octets;
}

// Le service renvoie l'image en base64 sans dire son format : on le devine
// d'après les premiers octets (JPEG = FF D8 FF, PNG = 89 50 4E 47).
function devinerType(octets: Uint8Array): string {
  if (octets.length >= 3 && octets[0] === 0xff && octets[1] === 0xd8 &&
      octets[2] === 0xff) return "image/jpeg";
  if (octets.length >= 4 && octets[0] === 0x89 && octets[1] === 0x50 &&
      octets[2] === 0x4e && octets[3] === 0x47) return "image/png";
  if (octets.length >= 12 && octets[8] === 0x57 && octets[9] === 0x45 &&
      octets[10] === 0x42 && octets[11] === 0x50) return "image/webp";
  return "image/png";
}

const LIBELLES_SURFACE: Record<string, string> = {
  mur: "the walls",
  sol: "the floor",
  plan: "the worktop and the cabinet / furniture fronts",
};

// Le prompt est construit en anglais : FLUX suit nettement mieux les
// consignes d'édition en anglais. Les noms de produits (français) sont
// cités tels quels, ils servent d'étiquette pour chaque image de référence.
function construirePrompt(
  references: { surface: string; nom: string }[],
): string {
  const lignes = references.map((ref, i) =>
    `- Replace the covering of ${LIBELLES_SURFACE[ref.surface] ?? "the surface"} ` +
    `with the exact material shown in image ${i + 1} ("${ref.nom}").`
  );
  return [
    "Photorealistic interior renovation edit.",
    "Image 0 is a photograph of a real room. Apply the following changes,",
    "using the reference images for the exact material appearance:",
    ...lignes,
    "Keep everything else exactly the same: furniture, objects, lighting,",
    "shadows, camera angle and perspective. Do not add or remove any object.",
    "The result must look like a real photograph of the same room, taken",
    "right after the renovation work is finished.",
  ].join("\n");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") {
    return json({ erreur: "Méthode non autorisée." }, 405);
  }

  // --- 1. Le client doit être connecté -------------------------------------
  // Le quota gratuit est partagé par toute la boutique : on le protège en
  // réservant la génération aux comptes clients connectés. Le jeton de
  // session Supabase de l'utilisateur arrive dans l'en-tête Authorization.
  const authHeader = req.headers.get("Authorization") ?? "";
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError || !userData?.user) {
    return json(
      { erreur: "Connectez-vous à votre compte client pour générer un rendu." },
      401,
    );
  }

  // --- 2. Lire et valider la demande ---------------------------------------
  let corps: {
    photo?: { data?: string; type?: string };
    references?: { surface?: string; nom?: string; data?: string; type?: string }[];
    largeur?: number;
    hauteur?: number;
  };
  try {
    corps = await req.json();
  } catch {
    return json({ erreur: "Demande illisible." }, 400);
  }

  const photo = corps.photo;
  if (!photo?.data || typeof photo.data !== "string") {
    return json({ erreur: "La photo de la pièce est manquante." }, 400);
  }
  const references = (corps.references ?? []).filter(
    (r) => r && typeof r.data === "string" && r.data.length > 0 &&
      ["mur", "sol", "plan"].includes(r.surface ?? ""),
  );
  if (references.length === 0) {
    return json(
      { erreur: "Choisissez au moins un matériau (mur, sol ou plan de travail)." },
      400,
    );
  }
  if (references.length > 3) {
    return json({ erreur: "Trois matériaux maximum par rendu." }, 400);
  }

  let total = photo.data.length;
  for (const r of references) total += r.data!.length;
  if (photo.data.length > MAX_BASE64_PAR_IMAGE ||
      references.some((r) => r.data!.length > MAX_BASE64_PAR_IMAGE)) {
    return json(
      {
        erreur:
          "Une image est trop lourde : elle doit être réduite sous 512×512 pixels avant l'envoi.",
      },
      413,
    );
  }
  if (total > MAX_BASE64_TOTAL) {
    return json({ erreur: "Envoi trop volumineux." }, 413);
  }

  const taillesAutorisees = [768, 1024];
  const largeur = taillesAutorisees.includes(corps.largeur ?? 0)
    ? corps.largeur!
    : 1024;
  const hauteur = taillesAutorisees.includes(corps.hauteur ?? 0)
    ? corps.hauteur!
    : 1024;

  // --- 3. Secrets du service d'image ---------------------------------------
  const accountId = Deno.env.get("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = Deno.env.get("CLOUDFLARE_API_TOKEN");
  if (!accountId || !apiToken) {
    console.error("generer-apres : secrets Cloudflare absents.");
    return json(
      { erreur: "Le service de rendu n'est pas encore configuré côté boutique." },
      502,
    );
  }

  // --- 4. Appel Cloudflare Workers AI (multipart obligatoire) ------------
  const form = new FormData();
  form.append("prompt", construirePrompt(references as { surface: string; nom: string }[]));
  form.append(
    "input_image_0",
    new Blob([base64VersOctets(photo.data)], { type: photo.type || "image/jpeg" }),
    "piece.jpg",
  );
  references.forEach((ref, i) => {
    form.append(
      `input_image_${i + 1}`,
      new Blob([base64VersOctets(ref.data!)], { type: ref.type || "image/jpeg" }),
      `produit-${ref.surface}.jpg`,
    );
  });
  form.append("width", String(largeur));
  form.append("height", String(hauteur));

  let reponseCF: Response;
  try {
    reponseCF = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODELE}`,
      {
        method: "POST",
        headers: { "Authorization": `Bearer ${apiToken}` },
        body: form,
      },
    );
  } catch (e) {
    console.error("generer-apres : Cloudflare injoignable", e);
    return json(
      { erreur: "Le service de rendu est injoignable, réessayez dans un moment." },
      502,
    );
  }

  const retour = await reponseCF.json().catch(() => null) as
    | { success?: boolean; result?: { image?: string }; errors?: { code?: number; message?: string }[] }
    | null;

  if (!reponseCF.ok || !retour?.success || !retour?.result?.image) {
    const codeErreur = retour?.errors?.[0]?.code;
    console.error(
      "generer-apres : échec Cloudflare",
      reponseCF.status,
      JSON.stringify(retour?.errors ?? []),
    );
    // 3036 = allocation quotidienne gratuite épuisée (remise à zéro 00:00 UTC).
    if (reponseCF.status === 429 || codeErreur === 3036) {
      return json(
        {
          erreur:
            "Le nombre de rendus gratuits du jour est atteint. Réessayez demain : votre projet et vos matériaux restent enregistrés.",
        },
        429,
      );
    }
    return json(
      { erreur: "Le rendu n'a pas pu être produit, réessayez dans un moment." },
      502,
    );
  }

  // --- 5. Renvoyer l'image « après » ---------------------------------------
  const imageB64 = retour.result.image;
  const type = devinerType(base64VersOctets(imageB64.slice(0, 64)));
  return json({ image: imageB64, type, largeur, hauteur });
});
