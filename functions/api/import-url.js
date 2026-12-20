// Cloudflare Pages Function: /functions/api/import-url.js
// Route: POST /api/import-url
// Fetches a brand product page server-side (bypassing browser CORS), extracts
// og:* / twitter:* / JSON-LD Product metadata, cleans titles, and optionally
// returns a base64 image data URL for FitLab's client-side background remover.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB safety cap
const FETCH_TIMEOUT_MS = 7000;
const BROWSER_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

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
    const bareHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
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

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&ndash;/gi, '-')
    .replace(/&mdash;/gi, '—')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function cleanTitle(raw) {
  let t = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
  if (!t) return '';
  // Remove leading/inline promo brackets like [Ready Stock], [MY], (New Arrival)
  t = t
    .replace(/\[(ready stock|pre[- ]?order|new|sale|hot|my|malaysia|free shipping|authentic|original)[^\]]*\]/gi, ' ')
    .replace(/\((ready stock|pre[- ]?order|new arrival|sale|free shipping)\)/gi, ' ');
  // Strip trailing store suffixes after |, —, or " - "
  t = t.replace(/\s*(\||—|–)\s*[^|—–]{2,45}$/, '');
  if (/\s-\s/.test(t)) {
    const parts = t.split(/\s-\s/);
    const last = parts[parts.length - 1].trim();
    if (
      parts.length >= 2 &&
      last.length <= 32 &&
      /(uniqlo|zara|h&m|zalora|shopee|lazada|nike|adidas|cos|pull\s*&?\s*bear|cotton on|carhartt|official|store|shop|malaysia|\bmy\b|online)/i.test(last)
    ) {
      parts.pop();
      t = parts.join(' - ');
    }
  }
  return t.replace(/\s+/g, ' ').replace(/^[\s\-–—|:,]+|[\s\-–—|:,]+$/g, '').trim();
}

function extractColorHintFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const key of ['color', 'colour', 'shade', 'variant']) {
      const val = u.searchParams.get(key);
      if (val && /^[a-z0-9 _-]{2,24}$/i.test(val.trim())) {
        return val.replace(/[-_]+/g, ' ').trim();
      }
    }
  } catch {}
  return '';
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
            color: typeof node.color === 'string' ? decodeHtmlEntities(node.color.trim()) : '',
          };
        }
      }
    } catch {}
  }
  return { title: '', description: '', image: '', color: '' };
}

function extractTitle(html) {
  const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return m ? decodeHtmlEntities(m[1].trim()) : null;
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

async function fetchImageDataUrl(imageUrl, referer) {
  if (!imageUrl || !isSafeHttpUrl(imageUrl)) return { imageDataUrl: null, imageBlocked: Boolean(imageUrl) };
  try {
    const imgResp = await fetchWithTimeout(imageUrl, {
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_UA,
        'Referer': referer,
      },
    });
    if (!imgResp.ok || (imgResp.url && !isSafeHttpUrl(imgResp.url))) {
      return { imageDataUrl: null, imageBlocked: true };
    }
    const contentType = (imgResp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    const contentLength = Number(imgResp.headers.get('content-length') || 0);
    if (!contentType.startsWith('image/') || (contentLength && contentLength > MAX_IMAGE_BYTES)) {
      return { imageDataUrl: null, imageBlocked: true };
    }
    const buf = await imgResp.arrayBuffer();
    if (buf.byteLength > MAX_IMAGE_BYTES) {
      return { imageDataUrl: null, imageBlocked: true };
    }
    return {
      imageDataUrl: `data:${contentType};base64,${arrayBufferToBase64(buf)}`,
      imageBlocked: false,
    };
  } catch {
    return { imageDataUrl: null, imageBlocked: true };
  }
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
    const pageResp = await fetchWithTimeout(targetUrl, {
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept': 'text/html,application/xhtml+xml,image/*;q=0.9',
      },
    });

    const finalUrl = pageResp.url || targetUrl;
    if (!isSafeHttpUrl(finalUrl)) {
      return json({ error: 'Redirect target is not a valid public URL.' }, 400);
    }

    if (!pageResp.ok) {
      return json({ error: `Remote site returned HTTP ${pageResp.status}.` }, 502);
    }

    // Handle direct image URLs cleanly without calling pageResp.text()
    const respType = (pageResp.headers.get('content-type') || '').toLowerCase();
    if (respType.startsWith('image/')) {
      let imageDataUrl = null;
      let imageBlocked = false;
      if (includeImageData) {
        const contentLength = Number(pageResp.headers.get('content-length') || 0);
        if (!contentLength || contentLength <= MAX_IMAGE_BYTES) {
          const buf = await pageResp.arrayBuffer();
          if (buf.byteLength <= MAX_IMAGE_BYTES) {
            imageDataUrl = `data:${respType.split(';')[0].trim()};base64,${arrayBufferToBase64(buf)}`;
          } else {
            imageBlocked = true;
          }
        } else {
          imageBlocked = true;
        }
      }
      return json({
        sourceUrl: finalUrl,
        title: '',
        description: '',
        colorHint: '',
        imageUrl: finalUrl,
        imageDataUrl,
        imageBlocked,
      });
    }

    const html = await pageResp.text();
    const ld = extractJsonLdProduct(html);
    const rawTitle =
      extractMeta(html, 'og:title') ||
      extractMeta(html, 'twitter:title') ||
      ld.title ||
      extractTitle(html) ||
      '';
    const title = cleanTitle(rawTitle);
    const colorHint = ld.color || extractColorHintFromUrl(finalUrl) || '';
    const baseDesc =
      extractMeta(html, 'og:description') ||
      extractMeta(html, 'description') ||
      ld.description ||
      '';
    const description = colorHint && !new RegExp(`\\b${colorHint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(`${title} ${baseDesc}`)
      ? `${baseDesc} ${colorHint}`.trim()
      : baseDesc;

    const rawImage =
      extractMeta(html, 'og:image:secure_url') ||
      extractMeta(html, 'og:image') ||
      extractMeta(html, 'twitter:image') ||
      ld.image;
    const imageUrl = resolveUrl(rawImage, finalUrl);

    const { imageDataUrl, imageBlocked } = includeImageData
      ? await fetchImageDataUrl(imageUrl, finalUrl)
      : { imageDataUrl: null, imageBlocked: false };

    return json({
      sourceUrl: finalUrl,
      title,
      description,
      colorHint,
      imageUrl,
      imageDataUrl,
      imageBlocked,
    });
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return json({ error: isAbort ? 'Store took too long to respond (timeout).' : (err?.message || 'Failed to fetch product page.') }, isAbort ? 504 : 502);
  }
}
