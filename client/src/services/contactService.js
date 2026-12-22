import { submitContactEnquiry } from './api';

/**
 * Submit a contact form message to the backend.
 * @param {Object} data { name, email, company, message }
 */
export const sendContactMessage = (data) => submitContactEnquiry(data);
