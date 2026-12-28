// Serverless Function: AI Availability Status
// Returns only clean non-secret availability status without exposing keys, models, or hosting details.

function setSecurityHeaders(res) {
  if (typeof res?.setHeader === 'function') {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cache-Control', 'no-store');
  }
}

export default function handler(req, res) {
  setSecurityHeaders(res);

  if (req.method && req.method !== 'GET') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  const apiKey = (
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    ''
  ).trim();

  const aiEnabled = Boolean(
    apiKey &&
    !apiKey.includes('<') &&
    apiKey !== 'your-api-key-here' &&
    apiKey !== 'your_api_key_here' &&
    apiKey !== 'your_gemini_api_key_here'
  );

  return res.status(200).json({
    aiEnabled,
    mode: aiEnabled ? 'live' : 'standard'
  });
}
