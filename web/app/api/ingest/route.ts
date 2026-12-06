import { json, readDeviceJson } from "@/lib/auth";
import { getAdminClient } from "@/lib/supabase/server";
import { validatePayload } from "@/lib/validate";

export async function POST(request: Request) {
  const r = await readDeviceJson(request, "ingest");
  if (!r.ok) return r.res;

  const v = validatePayload(r.body);
  if (!v.ok) return json(400, { ok: false, error: v.error });

  try {
    const { error } = await getAdminClient().from("readings").insert(v.items);
    if (error) {
      console.error("[ingest] insert failed:", error.message);
      return json(500, { ok: false, error: "insert failed" });
    }
  } catch (e) {
    // e.g. SUPABASE_SECRET_KEY not set — log details server-side only
    console.error("[ingest] server misconfigured:", e instanceof Error ? e.message : e);
    return json(500, { ok: false, error: "server misconfigured" });
  }

  return json(200, { ok: true, inserted: v.items.length });
}
