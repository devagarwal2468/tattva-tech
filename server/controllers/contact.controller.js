import Contact from '../models/Contact.js';
import { sendEnquiryNotificationToCompanyHead } from '../utils/emailService.js';
import { str, text, isValidEmail, searchRegex } from '../utils/security.js';

export const CONTACT_STATUSES = ['New', 'Contacted', 'In Discussion', 'Converted', 'Closed'];

// @desc    Submit a new contact enquiry (public form)
// @route   POST /api/contact
// @access  Public (rate limited)
export const submitContact = async (req, res, next) => {
  try {
    const body = req.body || {};

    // Honeypot: real visitors never fill this hidden field; bots usually do.
    if (str(body.website)) {
      return res.status(201).json({ success: true, message: 'Thank you! Your message has been received.' });
    }

    const name = text(body.name, 100, 'Name');
    const email = text(body.email, 254, 'email').toLowerCase();
    const company = text(body.company, 120, 'Company');
    const message = text(body.message, 2000, 'Message');

    if (!name || !email || !message) {
      return res.status(400).json({ success: false, message: 'Please provide all required fields: name, email, and message.' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ success: false, message: 'Please provide a valid email address.' });
    }

    const saved = await Contact.create({ name, email, company, message, status: 'New' });

    // Email is best-effort: the enquiry is already safely stored. Awaited so it
    // finishes before a serverless function is frozen.
    await sendEnquiryNotificationToCompanyHead({
      name: saved.name,
      email: saved.email,
      company: saved.company,
      message: saved.message,
      submissionDate: saved.createdAt,
    });

    return res.status(201).json({
      success: true,
      message: 'Thank you! Your message has been received. Our team will get back to you shortly.',
      data: { id: saved._id, createdAt: saved.createdAt },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get all enquiries with search and filter
// @route   GET /api/contact
// @access  Private (Admin)
export const getContacts = async (req, res, next) => {
  try {
    const status = str(req.query.status, 40);
    const query = {};
    if (status && status !== 'All' && CONTACT_STATUSES.includes(status)) query.status = status;
    const regex = searchRegex(req.query.search);
    if (regex) query.$or = [{ name: regex }, { email: regex }, { company: regex }, { message: regex }];

    const contacts = await Contact.find(query).sort({ createdAt: -1 }).limit(1000);
    return res.status(200).json({ success: true, count: contacts.length, data: contacts });
  } catch (error) {
    next(error);
  }
};

// @desc    Update enquiry status and notes
// @route   PATCH /api/contact/:id
// @access  Private (Admin)
export const updateContactStatus = async (req, res, next) => {
  try {
    const { status, notes } = req.body || {};
    if (status !== undefined && !CONTACT_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: `Invalid status. Allowed values: ${CONTACT_STATUSES.join(', ')}` });
    }

    const update = {};
    if (status !== undefined) update.status = status;
    if (notes !== undefined) update.notes = text(notes, 5000, 'Notes');

    const contact = await Contact.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after', runValidators: true });
    if (!contact) return res.status(404).json({ success: false, message: 'Enquiry not found.' });
    return res.status(200).json({ success: true, message: 'Status updated successfully.', data: contact });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete single enquiry
// @route   DELETE /api/contact/:id
// @access  Private (Admin)
export const deleteContact = async (req, res, next) => {
  try {
    const deleted = await Contact.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ success: false, message: 'Enquiry not found.' });
    return res.status(200).json({ success: true, message: 'Enquiry deleted successfully.' });
  } catch (error) {
    next(error);
  }
};
