// Cloudflare Pages Function: /functions/api/import-url.js
// Route: POST /api/import-url
// Fetches a brand product page server-side (bypassing browser CORS), extracts
// JSON-LD Product schema, og:title / og:image metadata, and cleans store noise.
// If a site blocks bots or renders purely via JS, falls back gracefully to
// extracting the garment name from the URL slug so FitLab can still auto-tag it.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB safety cap

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-MY,en-US;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
};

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
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '[::1]' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      /^\[(?:fc|fd|fe80)/i.test(host) ||
      host === '169.254.169.254'
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)); } catch { return ''; }
    })
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

function cleanProductTitle(raw) {
  if (!raw) return '';
  let t = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
  // Strip trailing store suffixes like " | UNIQLO MY", " - Nike", " : Zara"
  t = t.replace(/\s*[|•·]\s*[^|•·]{2,40}$/g, '').trim();
  t = t.replace(/\s+[-–—]\s+(?:UNIQLO|ZARA|H&M|Nike|Adidas|Shopee|Lazada|Zalora|COS|Uniqlo MY|Official Store|Online Shop).*$/i, '').trim();
  // Ignore generic anti-bot / empty titles
  if (/^(just a moment|access denied|attention required|robot check|security check|403 forbidden|page not found|verify you are human|shopee|lazada|zara|nike)\.*$/i.test(t)) {
    return '';
  }
  return t;
}

function extractTitleFromUrlSlug(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const segments = u.pathname
      .split('/')
      .map(s => decodeURIComponent(s).trim())
      .filter(Boolean);

    // Common non-product path segments to skip
    const skipSeg = new Set(['en', 'my', 'us', 'uk', 'sg', 'jp', 'p', 't', 'dp', 'product', 'products', 'item', 'items', 'shop', 'store', 'men', 'women', 'unisex', 'en_my', 'en-us', 'en-my', 'ms-my']);

    const candidates = [];
    for (const seg of segments) {
      let s = seg.replace(/\.(html?|php|aspx)$/i, '');
      // Shopee (-i.12345.67890) and Lazada (-i123456789-s987654321) product suffixes
      s = s.replace(/-i\.\d+\.\d+$/i, '').replace(/-i\d+-s\d+$/i, '');
      // COS-style leading "product." and trailing ".1122334455"
      s = s.replace(/^product\./i, '').replace(/\.\d{5,}$/, '');
      // Zara product suffix: -p01234567
      s = s.replace(/-p\d{5,}$/i, '');
      // Trailing pure numeric IDs (e.g. Zalora -1234567) or Nike-style 6-char mixed-case hash (e.g. -WrLlWX)
      s = s.replace(/-\d{5,}$/g, '').replace(/-(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z][A-Za-z0-9]*[A-Z])[A-Za-z0-9]{5,8}$/, '');
      // Pure numeric or SKU-only segments (e.g. productpage.123456789 or CW2288-111)
      if (!s || /^productpage\.\d+$/i.test(s) || /^[\d._-]+$/.test(s) || /^[A-Z]{1,4}\d{3,}-\d+$/i.test(s)) continue;
      if (skipSeg.has(s.toLowerCase())) continue;
      // Skip short random hash segments like "WrLlWX"
      if (!/[-_\s]/.test(s) && s.length < 10) continue;

      const words = s.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
      const wordCount = words.split(' ').filter(Boolean).length;
      if (wordCount >= 2 && /[a-z]{2,}/i.test(words)) {
        candidates.push({ words, score: wordCount * 10 + Math.min(words.length, 40) });
      }
    }

    if (!candidates.length) return '';
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].words
      .split(' ')
      .map(w => (w === 't' || w === 'T' ? 'T' : (w.length <= 2 && /^(of|in|by|on|at|to|or|and)$/i.test(w) ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1))))
      .join(' ')
      .replace(/^\w/, c => c.toUpperCase());
  } catch {
    return '';
  }
}

function extractMeta(html, property) {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`<meta[^>]*?(?:property|name)=["']?${escaped}["']?[^>]*?content=["']([^"']+)["']`, 'is');
  const re2 = new RegExp(`<meta[^>]*?content=["']([^"']+)["'][^>]*?(?:property|name)=["']?${escaped}["']?`, 'is');
  const m = html.match(re1) || html.match(re2);
  return m ? decodeHtmlEntities(m[1].trim()) : null;
}

function extractTitle(html) {
  const m = html.match(/<title[^>]*>([^<]+)<\/title>/is);
  return m ? decodeHtmlEntities(m[1].trim()) : null;
}

function findProductNode(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findProductNode(item);
      if (found) return found;
    }
    return null;
  }
  const type = node['@type'];
  if (type === 'Product' || (Array.isArray(type) && type.includes('Product'))) {
    return node;
  }
  if (node['@graph']) return findProductNode(node['@graph']);
  return null;
}

function extractJsonLdProduct(html) {
  const matches = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of matches) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const prod = findProductNode(parsed);
      if (!prod) continue;
      let img = null;
      if (typeof prod.image === 'string') img = prod.image;
      else if (Array.isArray(prod.image) && prod.image.length) {
        img = typeof prod.image[0] === 'string' ? prod.image[0] : prod.image[0]?.url || null;
      } else if (prod.image?.url) {
        img = prod.image.url;
      }
      const brand = typeof prod.brand === 'string' ? prod.brand : prod.brand?.name || '';
      const rawName = prod.name || '';
      const fullName = brand && rawName && !rawName.toLowerCase().includes(brand.toLowerCase())
        ? `${brand} ${rawName}`
        : rawName;
      return {
        title: cleanProductTitle(fullName),
        description: decodeHtmlEntities(prod.description || '').slice(0, 280),
        image: img,
        color: typeof prod.color === 'string' ? decodeHtmlEntities(prod.color).trim() : '',
      };
    } catch {
      // Skip malformed JSON-LD blocks
    }
  }
  return null;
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

function isLikelyBlockedHtml(html) {
  if (!html || html.length < 400) return true;
  return /cf-browser-verification|challenge-platform|just a moment\.\.\.|verify you are human|px-captcha|datadome/i.test(html.slice(0, 6000));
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

  const slugTitle = extractTitleFromUrlSlug(targetUrl);

  try {
    const pageResp = await fetch(targetUrl, {
      redirect: 'follow',
      headers: BROWSER_HEADERS,
    });

    if (!pageResp.ok) {
      if (slugTitle) {
        return json({
          sourceUrl: targetUrl,
          title: slugTitle,
          description: '',
          imageUrl: null,
          imageDataUrl: null,
          blocked: true,
          warning: `Site blocked auto-fetch (HTTP ${pageResp.status}) — filled name from URL. Paste a photo if needed.`,
        });
      }
      return json({ error: `Remote site returned HTTP ${pageResp.status}. Try pasting a photo directly.` }, 502);
    }

    const html = await pageResp.text();
    const ldProduct = extractJsonLdProduct(html);
    const metaTitle = cleanProductTitle(
      extractMeta(html, 'og:title') ||
      extractMeta(html, 'twitter:title') ||
      extractTitle(html) ||
      ''
    );

    const title = (ldProduct?.title || metaTitle || slugTitle || '').trim();
    const description =
      ldProduct?.description ||
      decodeHtmlEntities(extractMeta(html, 'og:description') || extractMeta(html, 'description') || '');

    const rawImage =
      ldProduct?.image ||
      extractMeta(html, 'og:image:secure_url') ||
      extractMeta(html, 'og:image') ||
      extractMeta(html, 'twitter:image');

    const imageUrl = resolveUrl(rawImage, pageResp.url || targetUrl);

    if (!imageUrl && isLikelyBlockedHtml(html)) {
      if (title) {
        return json({
          sourceUrl: pageResp.url || targetUrl,
          title,
          description: '',
          imageUrl: null,
          imageDataUrl: null,
          blocked: true,
          warning: 'Site uses bot protection or JS-only rendering — filled name from URL. Paste a photo if needed.',
        });
      }
      return json({ error: 'Site uses bot protection or JS-only rendering. Try pasting a photo directly.' }, 502);
    }

    let imageDataUrl = null;
    if (includeImageData && imageUrl && isSafeHttpUrl(imageUrl)) {
      try {
        const imgResp = await fetch(imageUrl, {
          headers: {
            'User-Agent': BROWSER_HEADERS['User-Agent'],
            'Referer': pageResp.url || targetUrl,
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
      } catch {
        // Keep imageUrl even if downloading image bytes fails
      }
    }

    return json({
      sourceUrl: pageResp.url || targetUrl,
      title,
      description,
      color: ldProduct?.color || '',
      imageUrl,
      imageDataUrl,
      blocked: false,
    });
  } catch (err) {
    if (slugTitle) {
      return json({
        sourceUrl: targetUrl,
        title: slugTitle,
        description: '',
        imageUrl: null,
        imageDataUrl: null,
        blocked: true,
        warning: 'Could not reach site — filled name from URL. Paste a photo if needed.',
      });
    }
    return json({ error: err?.message || 'Failed to fetch product page.' }, 502);
  }
}
