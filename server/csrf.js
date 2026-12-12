/**
 * Same-origin guard for state-changing admin requests (CSRF hardening).
 * Browsers send Origin on POST/PUT/PATCH/DELETE; a mismatched host is rejected.
 */
export function sameOriginGuard(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next();

  try {
    const originHost = new URL(origin).host;
    const forwarded = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const requestHost = forwarded || req.headers.host;
    if (originHost !== requestHost) {
      return res.status(403).json({ error: 'Cross-origin request blocked.' });
    }
  } catch {
    return res.status(403).json({ error: 'Cross-origin request blocked.' });
  }
  return next();
}
