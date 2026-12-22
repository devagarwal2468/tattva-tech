import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import { getJwtSecret } from '../config/env.js';

export const TOKEN_TTL = process.env.JWT_EXPIRES_IN || '12h';

export const signToken = (user) =>
  jwt.sign({ id: String(user._id), tv: user.tokenVersion || 0 }, getJwtSecret(), {
    expiresIn: TOKEN_TTL,
    algorithm: 'HS256',
  });

export const protectAdmin = async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;

  if (!token) {
    return res.status(401).json({ success: false, message: 'Not authorized. Please log in.' });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ success: false, message: 'Your session has expired. Please log in again.' });
  }

  try {
    const user = await User.findById(decoded.id).select('-password');
    // tokenVersion changes when the password changes, which logs out every old session.
    if (!user || (user.tokenVersion || 0) !== (decoded.tv || 0)) {
      return res.status(401).json({ success: false, message: 'Your session has expired. Please log in again.' });
    }
    req.user = user;
    return next();
  } catch (error) {
    return next(error);
  }
};
