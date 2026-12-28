// Serverless Function: Secure AI Proxy
// Executes AI requests server-side without exposing credentials or infrastructure details.

function setSecurityHeaders(res) {
  if (typeof res?.setHeader === 'function') {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cache-Control', 'no-store');
  }
}

function getGeminiApiKey() {
  const apiKey = (
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    ''
  ).trim();
  if (
    !apiKey ||
    apiKey.includes('<') ||
    apiKey === 'your-api-key-here' ||
    apiKey === 'your_api_key_here' ||
    apiKey === 'your_gemini_api_key_here'
  ) {
    return null;
  }
  return apiKey;
}

function sanitizeError(msg, secret) {
  const text = String(msg || 'An error occurred');
  if (secret && secret.length > 4) {
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text.replace(new RegExp(escaped, 'g'), '[REDACTED_API_KEY]');
  }
  return text;
}

function parseBody(body) {
  if (!body) return {};
  if (typeof body === 'string') {
    try { return JSON.parse(body); } catch { return {}; }
  }
  return typeof body === 'object' ? body : {};
}

export default async function handler(req, res) {
  setSecurityHeaders(res);

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  const apiKey = getGeminiApiKey();

  if (!apiKey) {
    return res.status(503).json({
      success: false,
      error: 'AI assistant service is currently unavailable.'
    });
  }

  try {
    const {
      model = 'gemini-2.5-flash',
      contents,
      prompt,
      generationConfig,
      systemInstruction
    } = parseBody(req.body);

    let payloadContents = contents;
    if (!payloadContents && typeof prompt === 'string' && prompt.trim()) {
      payloadContents = [{ parts: [{ text: prompt }] }];
    }

    if (!payloadContents || !Array.isArray(payloadContents) || payloadContents.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Please provide a valid prompt to continue.'
      });
    }

    const safeModel = String(model).replace(/[^a-zA-Z0-9._-]/g, '') || 'gemini-2.5-flash';
    const requestPayload = { contents: payloadContents };

    if (generationConfig && typeof generationConfig === 'object') {
      requestPayload.generationConfig = generationConfig;
    }
    if (systemInstruction) {
      requestPayload.systemInstruction = typeof systemInstruction === 'string'
        ? { parts: [{ text: systemInstruction }] }
        : systemInstruction;
    }

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${safeModel}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(20000)
      }
    );

    const geminiData = await geminiRes.json().catch(() => ({}));
    if (!geminiRes.ok) {
      console.warn('[AI-PROXY] Upstream error:', sanitizeError(geminiData.error?.message || 'Request failed', apiKey));
      return res.status(502).json({
        success: false,
        error: 'Unable to complete the request right now. Please try again.'
      });
    }

    const text = geminiData.candidates?.[0]?.content?.parts?.[0]?.text || '';
    return res.status(200).json({
      success: true,
      text
    });
  } catch (err) {
    console.warn('[AI-PROXY] Error:', sanitizeError(err?.message, apiKey));
    return res.status(500).json({ success: false, error: 'Unable to complete the request right now. Please try again.' });
  }
}
