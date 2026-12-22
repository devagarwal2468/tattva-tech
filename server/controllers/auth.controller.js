import bcrypt from 'bcryptjs';
import User from '../models/User.js';
import { signToken } from '../middleware/auth.js';
import { str } from '../utils/security.js';

// A real bcrypt hash used to keep the response time the same whether or not the email exists.
const DUMMY_HASH = '$2b$12$YqZ.RhmGEeskV6RNxK8QVuih.sBmMyZHBzAb4BlX.y3FrPN57ViRy';

const publicUser = (user) => ({ id: user._id, name: user.name, email: user.email, role: user.role });

// There is deliberately no public "register" endpoint. Admin accounts are created
// from the server with:  npm run create-admin  (see DEPLOY.md).

// @desc    Login admin
// @route   POST /api/auth/login
// @access  Public (rate limited)
export const loginAdmin = async (req, res, next) => {
  try {
    const email = str(req.body?.email, 254).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Please provide email and password.' });
    }

    const user = await User.findOne({ email });
    if (!user) {
      await bcrypt.compare(password, DUMMY_HASH);
      return res.status(401).json({ success: false, message: 'Invalid email or password.' });
    }

    const isMatch = await user.matchPassword(password);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid email or password.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Login successful.',
      token: signToken(user),
      user: publicUser(user),
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get current logged in admin
// @route   GET /api/auth/me
// @access  Private
export const getMe = async (req, res) => {
  return res.status(200).json({ success: true, user: publicUser(req.user) });
};

// @desc    Change the current admin password (logs out all other sessions)
// @route   POST /api/auth/change-password
// @access  Private
export const changeAdminPassword = async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body || {};

    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword || !newPassword) {
      return res.status(400).json({ success: false, message: 'Please provide your current password and a new password.' });
    }
    if (newPassword.length < 10 || newPassword.length > 200) {
      return res.status(400).json({ success: false, message: 'New password must be at least 10 characters.' });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, message: 'Your new password must be different from your current password.' });
    }

    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Admin account not found.' });
    }
    if (!(await user.matchPassword(currentPassword))) {
      // 400 (not 401): a wrong current password must not look like an expired session.
      return res.status(400).json({ success: false, message: 'Current password is incorrect.' });
    }

    user.password = newPassword;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'Password changed successfully.',
      token: signToken(user), // fresh token for this browser; older sessions are now invalid
      user: publicUser(user),
    });
  } catch (error) {
    next(error);
  }
};
