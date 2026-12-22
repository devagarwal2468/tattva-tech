import express from 'express';
import {
  submitContact,
  getContacts,
  updateContactStatus,
  deleteContact,
} from '../controllers/contact.controller.js';
import { protectAdmin } from '../middleware/auth.js';
import { contactLimiter } from '../middleware/rateLimits.js';

const router = express.Router();

router.route('/')
  .post(contactLimiter, submitContact)
  .get(protectAdmin, getContacts); // enquiries contain personal data: admins only

router.route('/:id')
  .patch(protectAdmin, updateContactStatus)
  .delete(protectAdmin, deleteContact);

export default router;
