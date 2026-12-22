import nodemailer from 'nodemailer';
import { escapeHtml, safeHttpUrl } from './security.js';

// Emails are optional: without SMTP settings the server logs a short notice and
// everything is still stored in MongoDB and visible in the admin panel.
let transporter;
const getTransporter = () => {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) return null;
  if (!transporter) {
    const port = Number(process.env.SMTP_PORT) || 587;
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 10000,
    });
  }
  return transporter;
};

const FROM_NAME = 'Tattva Tech';
const from = (label) => `"${FROM_NAME} ${label}" <${process.env.SMTP_FROM || process.env.SMTP_USER}>`;

// Strip CR/LF so user text can never add extra email headers via the subject line.
const oneLine = (v, max = 120) => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, max);
const multiline = (v) => escapeHtml(v).replace(/\n/g, '<br>');

const send = async ({ to, subject, html, replyTo, label }) => {
  const t = getTransporter();
  if (!to) return;
  if (!t) {
    if (process.env.NODE_ENV !== 'test') console.log(`[Email] SMTP not configured; skipped "${subject}"`);
    return;
  }
  try {
    await t.sendMail({ from: from(label), to, subject, html, ...(replyTo ? { replyTo } : {}) });
  } catch (error) {
    console.warn(`[Email] failed to send "${subject}": ${error.message}`);
  }
};

const row = (label, value) =>
  `<tr><td style="padding:8px;border-bottom:1px solid #f1f5f9;font-weight:bold;width:140px;">${label}</td><td style="padding:8px;border-bottom:1px solid #f1f5f9;">${value}</td></tr>`;

/** New enquiry -> company head */
export const sendEnquiryNotificationToCompanyHead = async ({ name, email, company, message, submissionDate }) => {
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;border:1px solid #e2e8f0;border-radius:8px;">
      <h2 style="color:#2563eb;margin-bottom:10px;">New enquiry from the website</h2>
      <table style="width:100%;border-collapse:collapse;margin:20px 0;">
        ${row('Name:', escapeHtml(name))}
        ${row('Email:', `<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>`)}
        ${row('Company:', escapeHtml(company || 'N/A'))}
        ${row('Date:', escapeHtml(new Date(submissionDate || Date.now()).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })))}
      </table>
      <div style="background:#f8fafc;border-left:4px solid #2563eb;padding:12px 16px;margin:20px 0;">
        <p style="margin:0;color:#334155;font-size:14px;line-height:1.5;">${multiline(message)}</p>
      </div>
      <p style="color:#64748b;font-size:12px;">Manage this enquiry in the admin panel.</p>
    </div>`;
  await send({
    to: process.env.COMPANY_HEAD_EMAIL,
    subject: `[New Enquiry] ${oneLine(name, 80)}`,
    html,
    replyTo: email,
    label: 'Website',
  });
};

/** New application -> HR */
export const sendApplicationNotificationToHR = async ({ applicantName, email, phone, jobTitle, resumeUrl, portfolioUrl, coverLetter }) => {
  const portfolio = safeHttpUrl(portfolioUrl);
  const resume = safeHttpUrl(resumeUrl);
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;border:1px solid #e2e8f0;border-radius:8px;">
      <h2 style="color:#2563eb;">New job application</h2>
      <p style="color:#475569;">Position: <strong>${escapeHtml(jobTitle)}</strong></p>
      <table style="width:100%;border-collapse:collapse;margin:15px 0;">
        ${row('Applicant:', escapeHtml(applicantName))}
        ${row('Email:', `<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>`)}
        ${row('Phone:', escapeHtml(phone || 'N/A'))}
        ${row('Portfolio:', portfolio ? `<a href="${escapeHtml(portfolio)}">${escapeHtml(portfolio)}</a>` : 'N/A')}
        ${row('Resume:', resume ? `<a href="${escapeHtml(resume)}">Download resume</a> (or use the admin panel)` : 'See admin panel')}
      </table>
      ${coverLetter ? `<div style="background:#f8fafc;border-left:4px solid #0284c7;padding:12px;margin:15px 0;"><p style="margin:0;color:#334155;font-size:13px;">${multiline(coverLetter)}</p></div>` : ''}
    </div>`;
  await send({
    to: process.env.HR_EMAIL || process.env.COMPANY_HEAD_EMAIL,
    subject: `[New Application] ${oneLine(jobTitle, 80)} - ${oneLine(applicantName, 60)}`,
    html,
    replyTo: email,
    label: 'Careers',
  });
};

/** Confirmation -> candidate */
export const sendApplicationConfirmationToCandidate = async ({ applicantName, email, jobTitle }) => {
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;border:1px solid #e2e8f0;border-radius:8px;">
      <h2 style="color:#2563eb;">Thank you for applying, ${escapeHtml(applicantName)}!</h2>
      <p style="color:#334155;font-size:14px;line-height:1.6;">We have received your application for the <strong>${escapeHtml(jobTitle)}</strong> position at Tattva Tech.</p>
      <p style="color:#334155;font-size:14px;line-height:1.6;">Our team will review your profile and contact you if there is a match.</p>
      <hr style="border:0;border-top:1px solid #e2e8f0;margin:20px 0;" />
      <p style="color:#64748b;font-size:12px;">Tattva Tech • Ideas into Impact</p>
    </div>`;
  await send({ to: email, subject: `Application received: ${oneLine(jobTitle, 80)} at Tattva Tech`, html, label: 'Careers' });
};
