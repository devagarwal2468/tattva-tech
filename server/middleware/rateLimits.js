import { rateLimit } from 'express-rate-limit';

const make = (windowMinutes, max, message) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test' && process.env.RATE_LIMIT_IN_TESTS !== '1',
    message: { success: false, message },
  });

const num = (name, fallback) => Number(process.env[name]) || fallback;

// Note: on serverless hosts each instance keeps its own counter, so these are a
// brake on abuse, not a hard global limit.
export const loginLimiter = make(15, num('RATE_LIMIT_LOGIN_MAX', 10), 'Too many login attempts. Please wait 15 minutes and try again.');
export const contactLimiter = make(60, num('RATE_LIMIT_CONTACT_MAX', 8), 'Too many messages from this network. Please try again in an hour or use WhatsApp.');
export const applicationLimiter = make(60, num('RATE_LIMIT_APPLY_MAX', 6), 'Too many applications from this network. Please try again in an hour.');
export const apiLimiter = make(1, num('RATE_LIMIT_API_MAX', 300), 'Too many requests. Please slow down.');
