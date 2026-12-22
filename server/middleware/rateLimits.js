import { rateLimit } from 'express-rate-limit';

const make = (windowMinutes, max, message, extra = {}) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test' && process.env.RATE_LIMIT_IN_TESTS !== '1',
    message: { success: false, message },
    ...extra,
  });

const num = (name, fallback) => Number(process.env[name]) || fallback;

// Note: on serverless hosts each instance keeps its own counter, so these are a
// brake on abuse, not a hard global limit.
// Only failed logins count (a correct password never locks the owner out).
export const loginLimiter = make(15, num('RATE_LIMIT_LOGIN_MAX', 10), 'Too many login attempts. Please wait 15 minutes and try again.', { skipSuccessfulRequests: true });
// Only accepted submissions count, so a visitor fixing typos is never blocked. Limits are per IP and
// mobile networks share IPs (carrier NAT), so they stay generous.
export const contactLimiter = make(60, num('RATE_LIMIT_CONTACT_MAX', 20), 'Too many messages from this network. Please try again in an hour or use WhatsApp.', { skipFailedRequests: true });
export const applicationLimiter = make(60, num('RATE_LIMIT_APPLY_MAX', 10), 'Too many applications from this network. Please try again in an hour.', { skipFailedRequests: true });
export const apiLimiter = make(1, num('RATE_LIMIT_API_MAX', 300), 'Too many requests. Please slow down.');
