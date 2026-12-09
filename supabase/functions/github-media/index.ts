// FSFINDS · github-media
// Uploads photos/videos to your GitHub repo and publishes data/catalog.json.
// Secrets (Supabase → Edge Functions → Secrets):
//   GITHUB_TOKEN   fine-grained token with "Contents: Read and write" on the repo
//   GITHUB_OWNER   e.g. flavianosantana
//   GITHUB_REPO    e.g. fsfinds
//   GITHUB_BRANCH  optional, default "main"
//   MEDIA_BASE_URL optional, e.g. https://fsfinds.com/  (use if the repo is private)
import { createClient } from "npm:@supabase/supabase-js@2";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const ALLOWED = ["jpg", "jpeg", "png", "webp", "gif", "mp4", "webm", "mov"];
const VIDEO = ["mp4", "webm", "mov"];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const pre = await req.clone().json().catch(() => ({}));
    if (pre.action === "qc-live") return json(await qcLive(SUPABASE_URL, pre));
    const userClient = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: "Sign in first." }, 401);
    const isAdmin = user.app_metadata?.role === "admin";

    const OWNER = Deno.env.get("GITHUB_OWNER"), REPO = Deno.env.get("GITHUB_REPO");
    const BRANCH = Deno.env.get("GITHUB_BRANCH") || "main", TOKEN = Deno.env.get("GITHUB_TOKEN");
    if (!OWNER || !REPO || !TOKEN) return json({ error: "GitHub secrets are not set on the server." }, 500);
    const MEDIA_BASE = Deno.env.get("MEDIA_BASE_URL");
    const gh = { Authorization: `Bearer ${TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "fsfinds" };

    const put = async (path: string, b64: string, message: string) => {
      const api = `https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}`;
      let sha: string | undefined;
      const g = await fetch(`${api}?ref=${BRANCH}`, { headers: gh });
      if (g.ok) sha = (await g.json()).sha;
      const r = await fetch(api, { method: "PUT", headers: gh, body: JSON.stringify({ message, content: b64, branch: BRANCH, sha }) });
      const d = await r.json();
      if (r.status === 404) throw new Error(`GitHub can't see ${OWNER}/${REPO} (branch "${BRANCH}"). Check GITHUB_OWNER, GITHUB_REPO, the branch name, and that the token has access to this repo with Contents: Read and write.`);
      if (r.status === 401) throw new Error("GitHub token is invalid or expired. Create a new one and update GITHUB_TOKEN.");
      if (r.status === 403) throw new Error("GitHub token has no write permission. Set Contents: Read and write.");
      if (!r.ok) throw new Error(d.message || "GitHub error");
      const url = MEDIA_BASE
        ? MEDIA_BASE.replace(/\/?$/, "/") + path
        : `https://cdn.jsdelivr.net/gh/${OWNER}/${REPO}@${d.commit.sha}/${path}`;
      return { path, commit: d.commit.sha, url };
    };

    const body = await req.json();

    if (body.action === "upload") {
      const ext = String(body.name || "").split(".").pop()!.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (!ALLOWED.includes(ext)) return json({ error: "File type not allowed." }, 400);
      if (!body.data || body.data.length * 0.75 > 20e6) return json({ error: "Max 20 MB per file." }, 400);
      if (!isAdmin && !body.qc) return json({ error: "Admins only." }, 403);

      const folder = isAdmin && body.folder
        ? String(body.folder).replace(/[^a-z0-9/_-]/gi, "").replace(/\.\./g, "").replace(/^\/+|\/+$/g, "")
        : `media/community/${String(body.qc?.item_id || "misc").replace(/[^a-z0-9]/gi, "")}`;
      const path = `${folder || "media"}/${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
      const out = await put(path, body.data, `${isAdmin ? "admin" : "community"} upload ${path}`);

      if (body.qc) {
        const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
        const { error } = await admin.from("qc_photos").insert({
          platform: String(body.qc.platform).toLowerCase(),
          item_id: String(body.qc.item_id),
          url: out.url,
          kind: VIDEO.includes(ext) ? "video" : "image",
          batch: Number(body.qc.batch) || Date.now(),
          source: isAdmin ? "fsfinds" : "community",
          status: isAdmin ? "approved" : "pending",
          submitted_by: user.id,
        });
        if (error) throw new Error(error.message);
      }
      return json(out);
    }

    if (body.action === "publish") {
      if (!isAdmin) return json({ error: "Admins only." }, 403);
      const text = JSON.stringify(body.catalog ?? {}, null, 1);
      return json(await put("data/catalog.json", encodeBase64(new TextEncoder().encode(text)), "Publish catalog"));
    }

    // ---------- QC import from a public page (admin only) ----------
    if (body.action === "qc-import") {
      if (!isAdmin) return json({ error: "Admins only." }, 403);
      const platform = String(body.platform || "").toLowerCase(), item_id = String(body.item_id || "").replace(/[^a-z0-9]/gi, "").slice(0, 40);
      if (!platform || !item_id) return json({ error: "Missing item." }, 400);
      const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
      let imgs: string[] = (body.images || []).filter((s: string) => /^https?:\/\//.test(s));
      let host = "manual";
      if (body.url) {
        let u: URL; try { u = new URL(String(body.url)); } catch { return json({ error: "Invalid page link." }, 400); }
        host = u.hostname.replace(/^www\./, "");
        const r = await fetch(u.toString(), { headers: { "User-Agent": UA, Accept: "text/html,application/json" } });
        if (!r.ok) return json({ error: r.status === 403 || r.status === 429 ? `${host} blocks automatic access. Use the “Copy QC links” bookmark on their page and paste the links below.` : `${host} returned ${r.status}` }, 400);
        const html = (await r.text()).replace(/\\u002F/gi, "/").replace(/\\\//g, "/");
        const found = new Set<string>();
        for (const m of html.matchAll(/(?:https?:)?\/\/[^\s"'<>()\\]+?\.(?:jpe?g|png|webp)(?:\?[^\s"'<>()\\]*)?/gi)) {
          let s = m[0].startsWith("//") ? "https:" + m[0] : m[0];
          if (/logo|icon|favicon|avatar|sprite|placeholder|banner|flag|emoji|_next\/static/i.test(s)) continue;
          found.add(s.replace(/&amp;/g, "&"));
        }
        imgs = [...imgs, ...found];
      }
      imgs = [...new Set(imgs)].slice(0, Math.min(Number(body.max) || 30, 60));
      if (!imgs.length) return json({ error: "No QC photos found on that page. Try pasting the image links instead." }, 400);
      const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
      const batch = Date.now(); const saved: string[] = [];
      for (const src of imgs) {
        try {
          const r = await fetch(src, { headers: { "User-Agent": UA, Referer: body.url || src } });
          if (!r.ok || !(r.headers.get("content-type") || "").startsWith("image/")) continue;
          const buf = new Uint8Array(await r.arrayBuffer());
          if (buf.length < 15000 || buf.length > 15e6) continue; // skip tiny thumbnails/icons
          const ext = ((r.headers.get("content-type") || "").split("/")[1] || "jpg").replace("jpeg", "jpg").replace(/[^a-z]/g, "");
          const path = `media/qc/${platform}-${item_id}/${batch.toString(36)}-${crypto.randomUUID().slice(0, 6)}.${ext}`;
          const out = await put(path, encodeBase64(buf), `qc import ${item_id}`);
          saved.push(out.url);
          await admin.from("qc_photos").insert({ platform, item_id, url: out.url, kind: "image", batch, source: host, status: "approved", submitted_by: user.id });
        } catch (_) { /* skip */ }
      }
      return json({ saved: saved.length, urls: saved, found: imgs.length, source: host });
    }


    // ---------- Weidian import (admin only) ----------
    if (body.action === "weidian-list" || body.action === "weidian-item") {
      if (!isAdmin) return json({ error: "Admins only." }, 403);
      const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
      const H = { "User-Agent": UA, Referer: "https://weidian.com/", Origin: "https://weidian.com", "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" };
      const thor = async (path: string, param: unknown) => {
        const r = await fetch(`https://thor.weidian.com/${path}?param=${encodeURIComponent(JSON.stringify(param))}`, { headers: H });
        if (!r.ok) throw new Error(`Weidian returned ${r.status}`);
        return await r.json();
      };
      const img = (s: unknown) => { let u = String(s || ""); if (!u) return ""; if (u.startsWith("//")) u = "https:" + u; return u.split("?")[0]; };
      const priceOf = (o: Record<string, unknown>) => {
        for (const k of ["price", "itemPrice", "discountPrice", "salePrice", "minPrice", "itemDiscountPrice", "originPrice"]) {
          const v = o[k]; if (v == null || v === "") continue;
          const s = String(v); const n = parseFloat(s.replace(/[^\d.]/g, "")); if (!n) continue;
          return s.includes(".") ? n : (n >= 2000 ? n / 100 : n);
        }
        return 0;
      };
      const items = new Map<string, { id: string; title: string; image: string; price: number }>();
      const walk = (o: unknown) => {
        if (Array.isArray(o)) { o.forEach(walk); return; }
        if (!o || typeof o !== "object") return;
        const x = o as Record<string, unknown>;
        const id = String(x.itemId ?? x.itemID ?? x.item_id ?? x.vItemId ?? "");
        const title = String(x.itemName ?? x.itemTitle ?? x.item_name ?? x.title ?? x.name ?? "");
        if (/^\d{6,}$/.test(id) && title && !items.has(id)) {
          items.set(id, { id, title: title.trim(), image: img(x.itemImg ?? x.itemMainPic ?? x.img ?? x.imgHead ?? x.image ?? x.pic ?? x.itemImgUrl), price: priceOf(x) });
        }
        Object.values(x).forEach(walk);
      };

      if (body.action === "weidian-list") {
        const raw = String(body.url || "");
        const shopId = (raw.match(/(?:userid|userId|shopId|shop_id)=(\d+)/) || raw.match(/shop(\d{6,})\.v\.weidian/) || raw.match(/^(\d{6,})$/) || [])[1];
        if (!shopId) return json({ error: "Paste a Weidian shop link with userid=…" }, 400);
        const max = Math.min(Number(body.max) || 200, 500);
        let lastErr = "";
        const tries: [string, (off: number) => unknown][] = [
          ["decorate/shopDetail.tab.getItemList/1.0", (off) => ({ shopId, tabId: 0, sortOrder: "desc", offset: off, limit: 20, from: "h5", showItemTag: true })],
          ["decorate/shopDetail.tab.getItemList/1.0", (off) => ({ shopId, tabId: 0, sortOrder: "desc", offset: off, limit: 20 })],
          ["vshop/getShopItemList/1.0", (off) => ({ shopId, page: Math.floor(off / 20) + 1, limit: 20 })],
        ];
        for (const [path, mk] of tries) {
          try {
            for (let off = 0; off < max; off += 20) {
              const before = items.size;
              walk(await thor(path, mk(off)));
              if (items.size === before) break;
            }
          } catch (e) { lastErr = (e as Error).message; }
          if (items.size) break;
        }
        if (!items.size) {
          try {
            const html = await (await fetch(`https://weidian.com/?userid=${shopId}`, { headers: H })).text();
            for (const m of html.matchAll(/itemI[dD]=(\d{6,})/g)) if (!items.has(m[1])) items.set(m[1], { id: m[1], title: "", image: "", price: 0 });
          } catch (_) { /* ignore */ }
        }
        if (!items.size) return json({ error: "Could not read this Weidian shop" + (lastErr ? " (" + lastErr + ")" : "") + ". Paste the item links in Bulk import instead." }, 502);
        return json({ shopId, items: [...items.values()].slice(0, max) });
      }

      // weidian-item: details + photos to GitHub
      const id = String(body.id || "").replace(/\D/g, "");
      if (!id) return json({ error: "Missing item id." }, 400);
      let title = String(body.title || ""), price = Number(body.price) || 0;
      const pics: string[] = [];
      const addPic = (s: unknown) => { const u = img(s); if (/geilicdn|weidian/i.test(u) && /\.(jpe?g|png|webp)$/i.test(u) && !pics.includes(u)) pics.push(u); };
      const grabPics = (o: unknown) => {
        if (Array.isArray(o)) { o.forEach(grabPics); return; }
        if (typeof o === "string") { if (/^(https?:)?\/\/.*geilicdn/.test(o)) addPic(o); return; }
        if (!o || typeof o !== "object") return;
        Object.values(o as Record<string, unknown>).forEach(grabPics);
      };
      if (body.image) addPic(body.image);
      for (const [path, param] of [["detail/getItemSkuInfo/1.0", { itemId: id }], ["detail/getDetailDesc/1.0", { vItemId: id }]] as [string, unknown][]) {
        try {
          const d = await thor(path, param);
          const r = (d && d.result) || {};
          if (!title) title = String(r.itemTitle || r.itemName || "");
          if (!price) { const p = priceOf(r); if (p) price = p; }
          grabPics(r);
        } catch (_) { /* ignore */ }
      }
      const max = Math.min(Number(body.max) || 8, 15);
      const folder = String(body.folder || "media/weidian").replace(/[^a-z0-9/_-]/gi, "");
      const urls: string[] = [];
      for (const src of pics.slice(0, max)) {
        try {
          const r = await fetch(src, { headers: H });
          if (!r.ok) continue;
          const buf = new Uint8Array(await r.arrayBuffer());
          if (buf.length > 15e6) continue;
          const ext = (src.split(".").pop() || "jpg").toLowerCase().replace("jpeg", "jpg");
          const path = `${folder}/${id}/${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}.${ext}`;
          urls.push((await put(path, encodeBase64(buf), `weidian ${id}`)).url);
        } catch (_) { /* skip */ }
      }
      return json({ id, title, price, images: urls, found: pics.length });
    }

    // ---------- Yupoo import (admin only) ----------
    if (body.action === "yupoo-list" || body.action === "yupoo-album" || body.action === "yupoo-cats") {
      if (!isAdmin) return json({ error: "Admins only." }, 403);
      let u: URL;
      try { u = new URL(String(body.url || "")); } catch { return json({ error: "Invalid Yupoo link." }, 400); }
      if (!/\.x\.yupoo\.com$/i.test(u.hostname)) return json({ error: "Use a link like https://store.x.yupoo.com/…" }, 400);
      const origin = `https://${u.hostname}`;
      const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
      const page = async (url: string) => {
        const r = await fetch(url, { headers: { "User-Agent": UA, Referer: origin + "/", "Accept-Language": "en,zh;q=0.8" } });
        if (!r.ok) throw new Error(`Yupoo returned ${r.status}`);
        return await r.text();
      };
      const dec = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
      const abs = (s: string) => s.startsWith("//") ? "https:" + s : s.startsWith("/") ? origin + s : s;

      if (body.action === "yupoo-cats") {
        const cats = new Map<string, { id: string; name: string; url: string }>();
        const grab = (html: string) => {
          for (const m of html.matchAll(/<a[^>]+href="(\/categories\/(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
            const id = m[2]; if (cats.has(id)) continue;
            const t = m[0].match(/title="([^"]*)"/i);
            const name = dec(t ? t[1] : m[3].replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
            if (name) cats.set(id, { id, name, url: origin + "/categories/" + id + "?isSubCate=true" });
          }
        };
        grab(await page(u.toString()));
        if (!cats.size) grab(await page(origin + "/albums"));
        if (!cats.size) grab(await page(origin + "/categories"));
        return json({ categories: [...cats.values()] });
      }

      if (body.action === "yupoo-list") {
        const single = u.pathname.match(/\/albums\/(\d+)/);
        if (single) return json({ albums: [{ id: single[1], url: u.toString(), title: "" }] });
        const seen = new Map<string, { id: string; url: string; title: string }>();
        const pages = Math.min(Number(body.pages) || 10, 20);
        for (let p = 1; p <= pages; p++) {
          const pu = new URL(u.toString()); pu.searchParams.set("page", String(p));
          const html = await page(pu.toString());
          const before = seen.size;
          for (const m of html.matchAll(/<a[^>]+href="(\/albums\/(\d+)[^"]*)"[^>]*>/gi)) {
            const tag = m[0], id = m[2];
            if (seen.has(id)) continue;
            const t = tag.match(/title="([^"]*)"/i);
            seen.set(id, { id, url: origin + dec(m[1]), title: t ? dec(t[1]) : "" });
          }
          if (seen.size === before) break;
        }
        return json({ albums: [...seen.values()] });
      }

      const html = await page(u.toString());
      const tm = html.match(/class="showalbumheader__gallerytitle"[^>]*>([\s\S]*?)</i) || html.match(/<title>([\s\S]*?)<\/title>/i);
      const title = tm ? dec(tm[1]).replace(/\s*[|｜-]\s*[^|｜-]*yupoo.*$/i, "") : "";
      const dm = html.match(/class="showalbumheader__gallerysubtitle[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      const desc = dm ? dec(dm[1].replace(/<br\s*\/?>/gi, "\n").replace(/<a[^>]+href="([^"]+)"[^>]*>/gi, " $1 ").replace(/<[^>]+>/g, "")) : "";
      const links: string[] = [];
      for (const m of html.matchAll(/(?:href="|>|\s)((?:https?:)?\/\/[^"\s<>]*(?:weidian|taobao|tmall|1688|goofish|xianyu|tb\.cn|external\?url=)[^"\s<>]*)/gi)) { const s = dec(m[1]); if (!links.includes(s)) links.push(s.startsWith("//") ? "https:" + s : s); }
      const imgs: string[] = [];
      for (const m of html.matchAll(/data-origin-src="([^"]+)"/gi)) { const s = abs(dec(m[1])); if (!imgs.includes(s)) imgs.push(s); }
      if (!imgs.length) for (const m of html.matchAll(/data-src="(\/\/photo\.yupoo\.com\/[^"]+)"/gi)) { const s = abs(dec(m[1])); if (!imgs.includes(s)) imgs.push(s); }
      const max = Math.min(Number(body.max) || 8, 15);
      const folder = String(body.folder || "media/yupoo").replace(/[^a-z0-9/_-]/gi, "");
      const albumId = (u.pathname.match(/\/albums\/(\d+)/) || [])[1] || "x";
      const urls: string[] = [];
      for (const src of imgs.slice(0, max)) {
        try {
          const r = await fetch(src, { headers: { "User-Agent": UA, Referer: origin + "/" } });
          if (!r.ok) continue;
          const buf = new Uint8Array(await r.arrayBuffer());
          if (buf.length > 15e6) continue;
          const ext = (src.split("?")[0].split(".").pop() || "jpg").toLowerCase().replace(/[^a-z]/g, "") || "jpg";
          const path = `${folder}/${albumId}/${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}.${ext === "jpeg" ? "jpg" : ext}`;
          urls.push((await put(path, encodeBase64(buf), `yupoo ${albumId}`)).url);
        } catch (_) { /* skip image */ }
      }
      return json({ id: albumId, title, desc, links: links.slice(0, 20), images: urls, found: imgs.length });
    }

    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    return json({ error: (e as Error).message || "Server error" }, 500);
  }
});

// ---------- Live QC from partner API (Doppel) ----------
// Secrets: DOPPEL_API_URL  e.g. https://api.doppel.fit/v1/qc?platform={platform}&id={id}
//          DOPPEL_API_KEY  your key
//          DOPPEL_API_HEADER optional header name for the key (default: Authorization: Bearer <key>)
//          DOPPEL_CACHE_HOURS optional, default 12
// ---------- Live QC: Qualit.ly official API (+ Doppel if configured) ----------
// Secret: QUALITLY_API_KEY  (get one at https://qualit.ly/developer)
async function qcLive(SUPABASE_URL: string, body: any) {
  const platform = String(body.platform || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12);
  const id = String(body.id || "").replace(/[^a-z0-9]/gi, "").slice(0, 40);
  if (!platform || !id) return { photos: [] };
  const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const hours = Number(Deno.env.get("QC_CACHE_HOURS") || 12);
  const ck = "live:" + platform;
  const { data: cached } = await admin.from("qc_cache").select("data,fetched_at").eq("platform", ck).eq("item_id", id).maybeSingle();
  if (cached && Date.now() - Date.parse(cached.fetched_at) < hours * 36e5) return { ...cached.data, cached: true };
  const out: any = { photos: [], sources: [] as any[] };
  const q = await qualitly(platform, id).catch(() => null);
  if (q && q.photos.length) { out.photos.push(...q.photos); out.sources.push(q.meta); if (!out.title) out.title = q.title; }
  if (Deno.env.get("DOPPEL_API_URL")) {
    const d: any = await doppelLive(SUPABASE_URL, { platform, id }).catch(() => null);
    if (d && d.photos && d.photos.length) { out.photos.push(...d.photos.map((p: any) => ({ ...p, set: "d" + p.set, source: "Doppel" }))); out.sources.push({ name: "Doppel", count: d.photos.length }); if (!out.title) out.title = d.title; }
  }
  await admin.from("qc_cache").upsert({ platform: ck, item_id: id, data: out, fetched_at: new Date().toISOString() });
  return out;
}

async function qualitly(platform: string, id: string) {
  const key = Deno.env.get("QUALITLY_API_KEY");
  if (!key || !["weidian", "taobao", "1688"].includes(platform)) return null;
  const base = "https://backend.qualit.ly/api/v1", h = { Authorization: `Bearer ${key}`, Accept: "application/json" };
  const r = await fetch(`${base}/products/${platform}/${encodeURIComponent(id)}`, { headers: h });
  if (!r.ok) return null;
  const p = (await r.json()).data || {};
  let imgs: string[] = p.qc_preview || [];
  if ((p.qc_count || 0) > imgs.length && p.id) {
    const r2 = await fetch(`${base}/qc/${p.id}/images`, { headers: h }); // Pro+ plans return the full list
    if (r2.ok) { const d = (await r2.json()).data || {}; if (Array.isArray(d.images) && d.images.length) imgs = d.images; }
  }
  return {
    title: p.name || "",
    photos: imgs.map((url: string, i: number) => ({ url, set: "q" + Math.floor(i / 8), source: "Qualit.ly" })),
    meta: { name: "Qualit.ly", count: p.qc_count || imgs.length, shown: imgs.length },
  };
}

async function doppelLive(SUPABASE_URL: string, body: any) {
  const tpl = Deno.env.get("DOPPEL_API_URL");
  if (!tpl) return { photos: [], error: "not-configured" };
  const platform = String(body.platform || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12);
  const id = String(body.id || "").replace(/[^a-z0-9]/gi, "").slice(0, 40);
  if (!platform || !id) return { photos: [] };
  const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const hours = Number(Deno.env.get("DOPPEL_CACHE_HOURS") || 12);
  const { data: cached } = await admin.from("qc_cache").select("data,fetched_at").eq("platform", platform).eq("item_id", id).maybeSingle();
  if (cached && Date.now() - Date.parse(cached.fetched_at) < hours * 36e5) return { ...cached.data, cached: true };

  const key = Deno.env.get("DOPPEL_API_KEY"), hdr = Deno.env.get("DOPPEL_API_HEADER");
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "fsfinds" };
  if (key) { if (hdr) headers[hdr] = key; else headers.Authorization = `Bearer ${key}`; }
  const url = tpl.replace("{platform}", encodeURIComponent(platform)).replace("{id}", encodeURIComponent(id));
  let raw: any;
  try {
    const r = await fetch(url, { headers });
    if (!r.ok) return { photos: [], error: `provider ${r.status}` };
    raw = await r.json();
  } catch (e) { return { photos: [], error: (e as Error).message }; }

  // Collect image URLs; each element of the outermost array of objects becomes a QC set.
  const IMG = /^https?:\/\/\S+\.(?:jpe?g|png|webp|gif)(?:\?\S*)?$|^https?:\/\/\S+\/(?:image|img|photo|qc)\S*$/i;
  const photos: { url: string; set: number; date?: string }[] = []; const seen = new Set<string>();
  let title = "";
  const walk = (n: any, set: number, date?: string, depthSet = false) => {
    if (typeof n === "string") { if (IMG.test(n) && !seen.has(n) && !/logo|avatar|icon/i.test(n)) { seen.add(n); photos.push({ url: n, set, date }); } return; }
    if (Array.isArray(n)) { const objs = n.length > 1 && n.every((x) => x && typeof x === "object" && !Array.isArray(x)); n.forEach((x, i) => walk(x, objs && !depthSet ? i : set, date, depthSet || objs)); return; }
    if (n && typeof n === "object") {
      if (!title && typeof n.title === "string") title = n.title;
      const d = n.created_at || n.createdAt || n.date || n.qc_date || date;
      for (const v of Object.values(n)) walk(v, set, typeof d === "string" ? d.slice(0, 10) : date, depthSet);
    }
  };
  walk(raw, 0);
  const data = { photos: photos.slice(0, 200), title, source: "doppel.fit" };
  await admin.from("qc_cache").upsert({ platform, item_id: id, data, fetched_at: new Date().toISOString() });
  return data;
}
