// Serverless Function: AI Follow-Up Suggestions (Hybrid Engine)
// Uses live AI suggestions when available, with automatic fallback to contextual prompts.

function setSecurityHeaders(res) {
  if (typeof res?.setHeader === 'function') {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cache-Control', 'no-store');
  }
}

function cleanJsonText(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  return rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
}

function sanitizeError(msg, secret) {
  const text = String(msg || 'An error occurred');
  if (secret && secret.length > 4) {
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text.replace(new RegExp(escaped, 'g'), '[REDACTED_API_KEY]');
  }
  return text;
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

  const {
    question = 'Technical coding problem',
    candidateAnswer = '',
    jobRole = 'Software Engineer'
  } = parseBody(req.body);

  // 1. If key is configured, query Google Gemini
  if (apiKey) {
    try {
      const prompt = `You are an expert technical interviewer. The candidate is applying for ${jobRole || 'Software Engineer'}.

Original Question: "${question}"
Candidate's Answer: "${candidateAnswer}"

Based on their answer, suggest 3 sharp follow-up questions to probe deeper. Return JSON array of strings.`;

      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json' }
          }),
          signal: AbortSignal.timeout(20000)
        }
      );

      const geminiData = await geminiRes.json().catch(() => ({}));
      if (geminiRes.ok) {
        const text = geminiData.candidates?.[0]?.content?.parts?.[0]?.text;
        const cleaned = cleanJsonText(text);
        if (cleaned) {
          const suggestions = JSON.parse(cleaned);
          if (Array.isArray(suggestions)) {
            return res.status(200).json({ success: true, source: 'gemini', suggestions });
          }
        }
      }
    } catch (gemErr) {
      console.warn('Gemini follow-up request failed in serverless handler, using fallback:', sanitizeError(gemErr?.message, apiKey));
    }
  }

  // 2. Smart Follow-up Synthesis Generator
  const role = String(jobRole).toLowerCase();
  const baseSuggestions = [
    `Can you walk through your edge-case handling if the input scale increases to 10^7 elements?`,
    `What is the theoretical Big-O time and space complexity of your current implementation, and could we trade memory to make it faster?`,
    `How would you test this function in a CI/CD pipeline, and what mock fixtures or boundary inputs would you check?`
  ];

  if (role.includes('frontend') || role.includes('react')) {
    baseSuggestions[1] = `How would you prevent unnecessary component re-renders or memoize this computation in React?`;
  } else if (role.includes('backend') || role.includes('system')) {
    baseSuggestions[1] = `How would you architect concurrency control or database transactions if multiple users execute this simultaneously?`;
  }

  return res.status(200).json({
    success: true,
    source: 'smart_synthesis_engine',
    suggestions: baseSuggestions
  });
}
