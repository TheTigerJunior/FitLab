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
    const bareHost = host.replace(/^\[|\]$/g, '');
    if (
      bareHost === 'localhost' ||
      bareHost === '0.0.0.0' ||
      bareHost === '::1' ||
      bareHost.endsWith('.local') ||
      bareHost.startsWith('127.') ||
      bareHost.startsWith('10.') ||
      bareHost.startsWith('192.168.') ||
      bareHost.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(bareHost) ||
      /^(fc|fd|fe80:)/i.test(bareHost)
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

function extractJsonLdProduct(html) {
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.['@graph']) ? parsed['@graph'] : [parsed];
      for (const node of list) {
        const t = node?.['@type'];
        if (t === 'Product' || (Array.isArray(t) && t.includes('Product'))) {
          const img = Array.isArray(node.image) ? node.image[0] : (node.image?.url || node.image);
          return {
            title: typeof node.name === 'string' ? decodeHtmlEntities(node.name.trim()) : '',
            description: typeof node.description === 'string' ? decodeHtmlEntities(node.description.trim()) : '',
            image: typeof img === 'string' ? img.trim() : '',
          };
        }
      }
    } catch {}
  }
  return { title: '', description: '', image: '' };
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
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html,application/xhtml+xml',
      },
    });

    if (!pageResp.ok) {
      return json({ error: `Remote site returned HTTP ${pageResp.status}.` }, 502);
    }

    const html = await pageResp.text();
    const ld = extractJsonLdProduct(html);
    const title =
      extractMeta(html, 'og:title') ||
      extractMeta(html, 'twitter:title') ||
      ld.title ||
      extractTitle(html) ||
      '';
    const description =
      extractMeta(html, 'og:description') ||
      extractMeta(html, 'description') ||
      ld.description ||
      '';
    const rawImage =
      extractMeta(html, 'og:image:secure_url') ||
      extractMeta(html, 'og:image') ||
      extractMeta(html, 'twitter:image') ||
      ld.image;

    const imageUrl = resolveUrl(rawImage, pageResp.url || targetUrl);

    let imageDataUrl = null;
    if (includeImageData && imageUrl && isSafeHttpUrl(imageUrl)) {
      try {
        const imgResp = await fetch(imageUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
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
      } catch {}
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
