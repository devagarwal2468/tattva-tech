// Central place for environment configuration. Fails fast on missing secrets
// instead of silently falling back to a value that is public on GitHub.

const isProduction = () => process.env.NODE_ENV === 'production';

export const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      'JWT_SECRET is missing or shorter than 32 characters. Set it in the server environment ' +
        '(generate one with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))").'
    );
  }
  return secret;
};

export const getMongoUri = () => {
  const uri = process.env.MONGODB_URI;
  if (uri) return uri;
  if (isProduction()) throw new Error('MONGODB_URI is not set.');
  return 'mongodb://127.0.0.1:27017/tattva_tech_db';
};

// Browser origins allowed to call the API. Comma separated in CORS_ORIGINS.
export const getAllowedOrigins = () => {
  const fromEnv = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (fromEnv.length) return fromEnv;
  const defaults = [
    'https://tattvatechsolutions.in',
    'https://www.tattvatechsolutions.in',
    'https://tattva-tech.pages.dev',
    'https://*.tattva-tech.pages.dev', // Cloudflare preview deployments of the same project
  ];
  if (!isProduction()) defaults.push('http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:4173');
  return defaults;
};

// Exact match, or "https://*.example.com" matching exactly one subdomain level of example.com.
export const isAllowedOrigin = (origin, allowed = getAllowedOrigins()) => {
  const o = String(origin || '').replace(/\/+$/, '');
  return allowed.some((rule) => {
    if (!rule.includes('*')) return rule === o;
    const m = rule.match(/^(https?):\/\/\*\.(.+)$/);
    if (!m) return false;
    const [, proto, base] = m;
    const prefix = `${proto}://`;
    if (!o.startsWith(prefix) || !o.endsWith(`.${base}`)) return false;
    const sub = o.slice(prefix.length, o.length - base.length - 1);
    return /^[a-z0-9-]+$/i.test(sub);
  });
};

// Checked once at start-up so a misconfigured deploy shows a clear error in the logs.
export const checkEnv = () => {
  const problems = [];
  try {
    getJwtSecret();
  } catch (e) {
    problems.push(e.message);
  }
  if (isProduction() && !process.env.MONGODB_URI) problems.push('MONGODB_URI is not set.');
  if (isProduction() && !process.env.CLOUDINARY_CLOUD_NAME) {
    problems.push('CLOUDINARY_* variables are not set: image and resume uploads will fail.');
  }
  return problems;
};
