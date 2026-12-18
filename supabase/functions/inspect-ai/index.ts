// AutoMatch inspection — "Fill from photo" AI function (Supabase Edge Function: inspect-ai)
// Reads photos of a paper 진단평가지 with Claude and returns the form values.
// It also loads the admin's rules + past corrections so the AI learns from every fix.
// Secret needed (Edge Functions → Secrets): ANTHROPIC_API_KEY
import { createClient } from "npm:@supabase/supabase-js@2";

const MODEL = Deno.env.get("AI_MODEL") || "claude-sonnet-5-5";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

const TOOL = {
  name: "fill_inspection",
  description: "Return every value read from the inspection sheet photos.",
  input_schema: {
    type: "object",
    properties: {
      f: { type: "object", description: "Form fields by id (see the field guide). Leave out anything not on the sheet.", additionalProperties: true },
      p: {
        type: "object",
        description: "Panels by panel id: {t: paint thickness digits as string, h: repair-history codes [X,W,M,P], n: needs-repair codes [A,U,C,S,T]}. Only panels with something written.",
        additionalProperties: {
          type: "object",
          properties: { t: { type: "string" }, h: { type: "array", items: { type: "string" } }, n: { type: "array", items: { type: "string" } } },
        },
      },
      std: { type: "integer", enum: [1, 2], description: "Paint-thickness standard circled on the sheet (1 = 85–135, 2 = 165–235). Default 1." },
      unsure: { type: "array", items: { type: "string" }, description: "Keys you could not read with confidence, e.g. 'f.km', 'p.lq.t', 'p.trunk.h'." },
    },
    required: ["f", "p", "unsure"],
  },
};

const flat = (v: unknown) => (Array.isArray(v) ? v.join("+") : v == null || v === "" ? "(empty)" : String(v));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return json({ error: "ANTHROPIC_API_KEY is not set in Supabase → Edge Functions → Secrets" }, 500);

  // public key: new-style publishable key if present, else the legacy anon key
  let pub = "";
  try { pub = Object.values(JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}"))[0] as string || ""; } catch { /* ignore */ }
  pub = pub || Deno.env.get("SUPABASE_ANON_KEY") || "";
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, pub, {
    global: { headers: { Authorization: req.headers.get("Authorization") || "" } },
  });
  const { data: u } = await sb.auth.getUser();
  if (u?.user?.email !== "admin@automatchkorea.com") return json({ error: "Admin login required" }, 401);

  let body: { images?: { media_type: string; data: string }[]; guide?: string };
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const images = (body.images || []).slice(0, 4);
  if (!images.length) return json({ error: "No photo" }, 400);

  // What the AI has been taught so far
  const { data: rr } = await sb.from("ai_rules").select("rules").eq("id", 1).maybeSingle();
  const { data: runs } = await sb.from("ai_runs").select("diff,note,created_at").not("diff", "is", null)
    .order("created_at", { ascending: false }).limit(30);
  const fixes: string[] = [];
  for (const r of runs || []) {
    for (const d of (r.diff || []) as { k: string; name?: string; ai: unknown; fix: unknown }[]) {
      if (fixes.length < 80) fixes.push(`- ${d.k}${d.name ? ` (${d.name})` : ""}: you read ${flat(d.ai)} → correct was ${flat(d.fix)}`);
    }
    if (r.note && fixes.length < 90) fixes.push(`- Admin note: ${r.note}`);
  }
  const rules = (rr?.rules || "").trim();

  const system = [
    "You read photos of a Korean used-car inspection sheet (진단평가지, usually from 정화오토) filled in by hand, and return the values for AutoMatch Korea's digital inspection form.",
    "Read handwriting carefully. Numbers matter most: plate, mileage, VIN and paint thickness (μm). Copy only what is written or ticked; never guess values that are not on the sheet.",
    "If a box is ticked/circled, return that option id. If a checklist row is not ticked, leave it out (it means OK).",
    "Translate the 비고 remarks into clear English for an overseas buyer in f.rmkEn, and keep the original Korean in f.rmk.",
    "Put every key you are not confident about in `unsure`.",
    "\n=== FIELD GUIDE (ids and allowed values) ===\n" + (body.guide || ""),
    rules ? "\n=== RULES FROM THE ADMIN (always follow) ===\n" + rules : "",
    fixes.length ? "\n=== YOUR PAST MISTAKES, corrected by the admin (do not repeat them) ===\n" + fixes.join("\n") : "",
  ].join("\n");

  const content = [
    ...images.map((im) => ({ type: "image", source: { type: "base64", media_type: im.media_type || "image/jpeg", data: im.data } })),
    { type: "text", text: "Read this inspection sheet. You MUST answer by calling the fill_inspection tool once with everything on it — no other text." },
  ];

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL, max_tokens: 6000, system,
      tools: [TOOL],
      messages: [{ role: "user", content }],
    }),
  });
  const out = await r.json();
  if (!r.ok) return json({ error: out?.error?.message || String(r.status) }, 502);
  const use = (out.content || []).find((c: { type: string }) => c.type === "tool_use");
  let result = use?.input;
  if (!result) { // fallback: JSON written as text
    const txt = (out.content || []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
    try { result = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1)); } catch { /* ignore */ }
  }
  if (!result || typeof result !== "object") return json({ error: "AI returned no result — try a clearer photo" }, 502);
  result.f = result.f || {}; result.p = result.p || {};

  const { data: run, error } = await sb.from("ai_runs").insert({ ai: result, unsure: result.unsure || [] }).select("id").single();
  return json({ run_id: error ? null : run.id, result, usage: out.usage });
});
