// Edge Function de recordatorios push para "DayMe"
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function cfg(key: string) {
  const { data } = await db.from("midia_config").select("value").eq("key", key).maybeSingle();
  return data?.value as string | undefined;
}

// Las claves VAPID se generan una sola vez y se guardan en la base de datos
async function vapid() {
  let pub = await cfg("vapid_public"), priv = await cfg("vapid_private");
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    await db.from("midia_config").upsert([
      { key: "vapid_public", value: k.publicKey },
      { key: "vapid_private", value: k.privateKey },
    ], { onConflict: "key", ignoreDuplicates: true });
    pub = await cfg("vapid_public"); priv = await cfg("vapid_private");
  }
  webpush.setVapidDetails("mailto:midia@example.com", pub!, priv!);
  return pub!;
}

const MSGS = [
  "¿Cómo vas con esto hoy?", "Un pequeño paso cuenta 💪", "No rompas la racha 🔥",
  "Recuerda tu hábito de hoy", "Tú puedes con esto ✨", "Hoy también suma",
];

function localParts(tz: string, d = new Date()) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour) % 24 };
}

async function send(sub: any, payload: object) {
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload),
      { TTL: 3600, urgency: "normal" },
    );
    return true;
  } catch (e: any) {
    if (e?.statusCode === 404 || e?.statusCode === 410) {
      await db.from("midia_subs").delete().eq("device_id", sub.device_id); // suscripción caducada
    }
    console.error("push error", e?.statusCode, e?.body);
    return false;
  }
}

async function runCron() {
  await vapid();
  const { data: rows } = await db.from("midia_reminders").select("*, midia_subs(*)");
  const now = new Date();
  let sent = 0;
  for (const r of rows ?? []) {
    const sub = r.midia_subs; if (!sub) continue;
    const { date, hour } = localParts(sub.tz, now);
    if (hour < r.start_hour || hour >= r.end_hour) continue;
    if (r.done_date === date) continue;
    if (r.last_sent && now.getTime() - new Date(r.last_sent).getTime() < r.every_hours * 3600_000 - 10 * 60_000) continue;
    const ok = await send(sub, {
      title: `${r.emoji} ${r.name}`.trim(),
      body: MSGS[Math.floor(Math.random() * MSGS.length)],
      tag: "habit-" + r.habit_id,
      url: "./?tab=habitos",
    });
    if (ok) { sent++; await db.from("midia_reminders").update({ last_sent: now.toISOString() }).eq("device_id", r.device_id).eq("habit_id", r.habit_id); }
  }
  // Eventos del calendario
  const { data: evs } = await db.from("midia_events").select("*, midia_subs(*)")
    .eq("sent", false).lte("remind_at", now.toISOString()).gte("remind_at", new Date(now.getTime() - 3600_000).toISOString());
  for (const ev of evs ?? []) {
    if (!ev.midia_subs) continue;
    const ok = await send(ev.midia_subs, { title: "📅 " + ev.title, body: ev.body, tag: "ev-" + ev.event_id, url: "./?tab=calendario" });
    await db.from("midia_events").update({ sent: true }).eq("device_id", ev.device_id).eq("event_id", ev.event_id);
    if (ok) sent++;
  }
  return { checked: (rows?.length ?? 0) + (evs?.length ?? 0), sent };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: any = {};
  try { body = await req.json(); } catch { /* vacío */ }
  const action = body.action;

  try {
    if (action === "cron") {
      if (req.headers.get("x-cron-secret") !== (await cfg("cron_secret"))) return json({ error: "forbidden" }, 403);
      return json(await runCron());
    }

    if (action === "vapid") return json({ publicKey: await vapid() });

    // Copia en la nube con código de sincronización (se guarda solo el hash del código)
    if (action === "save" || action === "load") {
      const code = String(body.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (code.length < 12) return json({ error: "código inválido" }, 400);
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("dayme:" + code));
      const hash = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
      if (action === "load") {
        const { data } = await db.from("midia_state").select("data, updated_at").eq("code_hash", hash).maybeSingle();
        return json({ data: data?.data ?? null });
      }
      const str = JSON.stringify(body.data ?? null);
      if (!body.data || str.length > 1_000_000) return json({ error: "datos inválidos" }, 400);
      const { error } = await db.from("midia_state").upsert({ code_hash: hash, data: body.data, updated_at: new Date().toISOString() });
      if (error) throw error;
      return json({ ok: true });
    }

    const device = String(body.device_id || "");
    if (!UUID.test(device)) return json({ error: "device_id inválido" }, 400);

    if (action === "subscribe") {
      const s = body.subscription;
      if (!s?.endpoint || !s?.keys?.p256dh || !s?.keys?.auth) return json({ error: "suscripción inválida" }, 400);
      const { error } = await db.from("midia_subs").upsert({
        device_id: device, endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth,
        tz: String(body.tz || "Europe/Oslo").slice(0, 64), updated_at: new Date().toISOString(),
      });
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === "reminder") {
      const r = body.reminder;
      const { error } = await db.from("midia_reminders").upsert({
        device_id: device, habit_id: String(r.habit_id).slice(0, 64), name: String(r.name).slice(0, 80),
        emoji: String(r.emoji || "").slice(0, 16), every_hours: +r.every_hours, start_hour: +r.start_hour, end_hour: +r.end_hour,
        done_date: r.done_date || null,
      });
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === "delete") {
      await db.from("midia_reminders").delete().eq("device_id", device).eq("habit_id", String(body.habit_id));
      return json({ ok: true });
    }

    if (action === "done") {
      await db.from("midia_reminders").update({ done_date: body.date || null })
        .eq("device_id", device).eq("habit_id", String(body.habit_id));
      return json({ ok: true });
    }

    if (action === "event") {
      const ev = body.event;
      const at = new Date(ev.remind_at);
      if (isNaN(at.getTime())) return json({ error: "fecha inválida" }, 400);
      const { error } = await db.from("midia_events").upsert({
        device_id: device, event_id: String(ev.event_id).slice(0, 64), title: String(ev.title).slice(0, 120),
        body: String(ev.body || "").slice(0, 200), remind_at: at.toISOString(), sent: false,
      });
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === "event_delete") {
      await db.from("midia_events").delete().eq("device_id", device).eq("event_id", String(body.event_id));
      return json({ ok: true });
    }

    if (action === "test") {
      await vapid();
      const { data: sub } = await db.from("midia_subs").select("*").eq("device_id", device).maybeSingle();
      if (!sub) return json({ error: "sin suscripción" }, 404);
      const ok = await send(sub, { title: "🔔 DayMe", body: "¡Las notificaciones funcionan!", tag: "test", url: "./" });
      return json({ ok });
    }

    return json({ error: "acción desconocida" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
