// Cloudflare Pages Function: /functions/api/tag.js
// Route: POST /api/tag
// Calls Gemini using a server-side GEMINI_API_KEY secret set in Cloudflare Pages:
// Settings -> Variables and Secrets -> Add GEMINI_API_KEY (encrypted)

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestPost({ request, env }) {
  if (!env.GEMINI_API_KEY) {
    return json({ error: 'Server missing GEMINI_API_KEY secret.' }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body.' }, 400);
  }

  const dataUrl = String(body?.imageDataUrl || '');
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
  if (!match) {
    return json({ error: 'Expected base64 imageDataUrl (png, jpeg, or webp).' }, 400);
  }

  const [, mimeType, base64] = match;
  if (base64.length > 2_000_000) {
    return json({ error: 'Image is too large. Compress to <= 360px before sending.' }, 413);
  }

  const prompt = `Analyze this clothing/footwear/accessory/belt/bag/eyewear/fragrance item and return ONLY a JSON object with these exact keys:
{
  "name": "concise item name (2-5 words)",
  "category": "one of: top, outerwear, bottom, footwear, accessory, belt, bag, eyewear, fragrance",
  "color": "closest one of: black, washedblack, charcoal, lightgrey, white, offwhite, stone, khaki, tan, brown, chocolate, navy, rawindigo, indigo, lightblue, sage, olive, forest, burgundy, silver",
  "fit": "one of: regular, relaxed, oversized, straight, wide, baggy, slim, chunky, structured",
  "weight": "one of: light, mid, heavy",
  "climate": "one of: hot, all, cool",
  "detail": "one of: solid, textured, patterned, distressed",
  "collar": "one of: none, crew, wide, polo, button",
  "vibes": ["1 to 3 of: basics, heritage, street, gorpcore, smart"],
  "notes": "short 5-10 word fabric/style note"
}`;

  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inlineData: { mimeType, data: base64 } },
              ],
            },
          ],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      }
    );

    const payload = await resp.json();
    if (!resp.ok) {
      return json({ error: payload?.error?.message || `Gemini HTTP ${resp.status}` }, 502);
    }

    const text = payload?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    return json(JSON.parse(text));
  } catch (err) {
    return json({ error: err?.message || 'Failed to tag image.' }, 502);
  }
}
