import express from 'express';
import { loginAdmin, getMe, changeAdminPassword } from '../controllers/auth.controller.js';
import { protectAdmin } from '../middleware/auth.js';
import { loginLimiter } from '../middleware/rateLimits.js';

const router = express.Router();

// No public /register route: create admins with `npm run create-admin`.
router.post('/login', loginLimiter, loginAdmin);
router.get('/me', protectAdmin, getMe);
router.post('/change-password', protectAdmin, loginLimiter, changeAdminPassword); // wrong current passwords count

export default router;
