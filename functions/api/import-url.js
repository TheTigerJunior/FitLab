// Cloudflare Pages Function: /functions/api/import-url.js
// Route: POST /api/import-url
// Fetches a brand product page server-side (bypassing browser CORS), extracts
// og:title / og:image metadata, and optionally returns a base64 data URL so
// FitLab's client-side AI background remover can process it.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB safety cap

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

function isSafeHttpUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    // Block obvious internal/private addresses
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host === '169.254.169.254'
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function extractMeta(html, property) {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, 'i');
  const m = html.match(re1) || html.match(re2);
  return m ? decodeHtmlEntities(m[1].trim()) : null;
}

function extractTitle(html) {
  const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return m ? decodeHtmlEntities(m[1].trim()) : null;
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function resolveUrl(candidate, baseUrl) {
  if (!candidate) return null;
  try {
    return new URL(candidate, baseUrl).toString();
  } catch {
    return null;
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestPost({ request }) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body.' }, 400);
  }

  const targetUrl = String(body?.url || '').trim();
  const includeImageData = body?.includeImageData !== false;

  if (!isSafeHttpUrl(targetUrl)) {
    return json({ error: 'Please provide a valid public http(s) URL.' }, 400);
  }

  try {
    const pageResp = await fetch(targetUrl, {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; FitLabBot/1.0)',
        'Accept': 'text/html,application/xhtml+xml',
      },
    });

    if (!pageResp.ok) {
      return json({ error: `Remote site returned HTTP ${pageResp.status}.` }, 502);
    }

    const html = await pageResp.text();
    const title =
      extractMeta(html, 'og:title') ||
      extractMeta(html, 'twitter:title') ||
      extractTitle(html) ||
      '';
    const description =
      extractMeta(html, 'og:description') ||
      extractMeta(html, 'description') ||
      '';
    const rawImage =
      extractMeta(html, 'og:image:secure_url') ||
      extractMeta(html, 'og:image') ||
      extractMeta(html, 'twitter:image');

    const imageUrl = resolveUrl(rawImage, pageResp.url || targetUrl);

    let imageDataUrl = null;
    if (includeImageData && imageUrl && isSafeHttpUrl(imageUrl)) {
      const imgResp = await fetch(imageUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; FitLabBot/1.0)',
          'Referer': targetUrl,
        },
      });
      if (imgResp.ok) {
        const contentType = imgResp.headers.get('content-type') || 'image/jpeg';
        const contentLength = Number(imgResp.headers.get('content-length') || 0);
        if (contentType.startsWith('image/') && (!contentLength || contentLength <= MAX_IMAGE_BYTES)) {
          const buf = await imgResp.arrayBuffer();
          if (buf.byteLength <= MAX_IMAGE_BYTES) {
            imageDataUrl = `data:${contentType.split(';')[0]};base64,${arrayBufferToBase64(buf)}`;
          }
        }
      }
    }

    return json({
      sourceUrl: pageResp.url || targetUrl,
      title,
      description,
      imageUrl,
      imageDataUrl,
    });
  } catch (err) {
    return json({ error: err?.message || 'Failed to fetch product page.' }, 502);
  }
}
