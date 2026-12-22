import mongoose from 'mongoose';
import Application from '../models/Application.js';
import Job, { isPastDeadline } from '../models/Job.js';
import {
  sendApplicationNotificationToHR,
  sendApplicationConfirmationToCandidate,
} from '../utils/emailService.js';
import { cloudinary, extractPublicId, isCloudinaryUrl, destroyCloudinaryAsset, readTestUpload, IS_TEST } from '../utils/fileUpload.js';
import { str, text, isValidEmail, isValidPhone, safeHttpUrl, searchRegex } from '../utils/security.js';

export const APPLICATION_STATUSES = ['New', 'Reviewing', 'Shortlisted', 'Interview Scheduled', 'Rejected', 'Hired'];

// @desc    Submit a job application with resume upload
// @route   POST /api/applications
// @access  Public (rate limited)
export const submitApplication = async (req, res, next) => {
  // If anything below rejects the application, remove the already-uploaded resume.
  const reject = async (status, message) => {
    if (req.file?.path) await destroyCloudinaryAsset(req.file.path, 'raw');
    return res.status(status).json({ success: false, message });
  };

  try {
    const body = req.body || {};
    const applicantName = text(body.applicantName, 100, 'Name');
    const email = text(body.email, 254, 'email').toLowerCase();
    const phone = text(body.phone, 20, 'phone');
    const coverLetter = text(body.coverLetter, 3000, 'Cover letter');
    const portfolioUrl = safeHttpUrl(body.portfolioUrl);
    const jobIdRaw = text(body.jobId, 40, 'jobId');

    if (!applicantName || !email || !phone) {
      return reject(400, 'Please provide your full name, email and phone number.');
    }
    if (!isValidEmail(email)) return reject(400, 'Please provide a valid email address.');
    if (!isValidPhone(phone)) return reject(400, 'Please provide a valid phone number.');
    if (portfolioUrl === null) return reject(400, 'Portfolio / LinkedIn link must start with http:// or https://');
    if (!req.file) return reject(400, 'Please upload your resume / CV document (PDF, DOC, DOCX).');

    // The job title comes from the database, not from the form, and the job must be open.
    if (!mongoose.isValidObjectId(jobIdRaw)) return reject(400, 'Please choose a job opening to apply for.');
    const job = await Job.findById(jobIdRaw);
    if (!job || job.status !== 'Published' || isPastDeadline(job)) {
      return reject(400, 'This position is no longer accepting applications.');
    }

    const application = await Application.create({
      jobId: job._id,
      jobTitle: job.title,
      applicantName,
      email,
      phone,
      resumeUrl: req.file.path,
      portfolioUrl: portfolioUrl || '',
      coverLetter,
      status: 'New',
    });

    // Best-effort emails, awaited so they finish before a serverless function is frozen.
    await Promise.allSettled([
      sendApplicationNotificationToHR({
        applicantName,
        email,
        phone,
        jobTitle: job.title,
        resumeUrl: application.resumeUrl,
        portfolioUrl: application.portfolioUrl,
        coverLetter,
      }),
      sendApplicationConfirmationToCandidate({ applicantName, email, jobTitle: job.title }),
    ]);

    return res.status(201).json({
      success: true,
      message:
        process.env.SMTP_USER && process.env.SMTP_PASS
          ? 'Your application has been submitted successfully! We have sent you a confirmation email.'
          : 'Your application has been submitted successfully! Our team will contact you if there is a match.',
      data: { id: application._id, jobTitle: application.jobTitle, createdAt: application.createdAt },
    });
  } catch (error) {
    if (req.file?.path) await destroyCloudinaryAsset(req.file.path, 'raw');
    next(error);
  }
};

// @desc    Get all candidate applications for Admin (with search & filter)
// @route   GET /api/applications/admin/all
// @access  Private (Admin)
export const getApplicationsAdmin = async (req, res, next) => {
  try {
    const status = str(req.query.status, 40);
    const jobId = str(req.query.jobId, 40);
    const query = {};
    if (status && status !== 'All' && APPLICATION_STATUSES.includes(status)) query.status = status;
    if (jobId && mongoose.isValidObjectId(jobId)) query.jobId = jobId;
    const regex = searchRegex(req.query.search);
    if (regex) query.$or = [{ applicantName: regex }, { email: regex }, { jobTitle: regex }, { phone: regex }];

    const applications = await Application.find(query).sort({ createdAt: -1 }).limit(1000);
    return res.status(200).json({ success: true, count: applications.length, data: applications });
  } catch (error) {
    next(error);
  }
};

// @desc    Update candidate application status & admin notes
// @route   PATCH /api/applications/:id/status
// @access  Private (Admin)
export const updateApplicationStatus = async (req, res, next) => {
  try {
    const { status, adminNotes } = req.body || {};
    if (status !== undefined && !APPLICATION_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: `Invalid status. Must be one of: ${APPLICATION_STATUSES.join(', ')}` });
    }

    const update = {};
    if (status !== undefined) update.status = status;
    if (adminNotes !== undefined) update.adminNotes = text(adminNotes, 5000, 'Notes');

    const application = await Application.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after', runValidators: true });
    if (!application) return res.status(404).json({ success: false, message: 'Application not found.' });

    return res.status(200).json({
      success: true,
      message: status ? `Application updated to ${status}.` : 'Application updated.',
      data: application,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete application (and its resume file)
// @route   DELETE /api/applications/:id
// @access  Private (Admin)
export const deleteApplication = async (req, res, next) => {
  try {
    const application = await Application.findById(req.params.id);
    if (!application) return res.status(404).json({ success: false, message: 'Application not found.' });

    await destroyCloudinaryAsset(application.resumeUrl, 'raw');
    await Application.findByIdAndDelete(application._id);

    return res.status(200).json({ success: true, message: 'Application record deleted successfully.' });
  } catch (error) {
    next(error);
  }
};

// Reads the resume bytes from storage. Returns null when storage cannot be reached or has no
// such file (the caller answers 502) — a network failure must not become a vague 500.
const fetchResumeBytes = async (resumeUrl) => {
  // Automated tests have no Cloudinary account: uploads are kept in memory (see fileUpload.js).
  if (IS_TEST) return readTestUpload(resumeUrl);

  const tryFetch = async (url) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
      return response.ok ? Buffer.from(await response.arrayBuffer()) : null;
    } catch {
      return null;
    }
  };

  let signedUrl = null;
  try {
    const publicId = extractPublicId(resumeUrl);
    if (publicId) signedUrl = cloudinary.utils.private_download_url(publicId, '', { resource_type: 'raw', type: 'upload' });
  } catch {
    signedUrl = null; // e.g. Cloudinary keys missing: fall back to the stored URL
  }
  return (signedUrl && (await tryFetch(signedUrl))) || (await tryFetch(resumeUrl));
};

// @desc    Download applicant resume file (admin only, streamed through the API)
// @route   GET /api/applications/:id/resume
// @access  Private (Admin)
export const downloadResume = async (req, res, next) => {
  try {
    const application = await Application.findById(req.params.id);
    if (!application) return res.status(404).json({ success: false, message: 'Application not found.' });

    // Only files we uploaded to Cloudinary are fetched — never an arbitrary URL (no SSRF).
    if (!application.resumeUrl || !isCloudinaryUrl(application.resumeUrl)) {
      return res.status(404).json({ success: false, message: 'No downloadable resume on file for this applicant.' });
    }

    const fileBuffer = await fetchResumeBytes(application.resumeUrl);
    if (!fileBuffer) {
      return res.status(502).json({ success: false, message: 'Could not retrieve the resume from cloud storage. Please try again.' });
    }

    const ext = (new URL(application.resumeUrl).pathname.match(/\.(pdf|docx?)$/i) || ['.pdf'])[0].toLowerCase();
    const safeName = `${application.applicantName.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'applicant'}_resume${ext}`;
    const contentType =
      ext === '.pdf'
        ? 'application/pdf'
        : ext === '.doc'
          ? 'application/msword'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

    res.setHeader('Content-Type', contentType);
    res.attachment(safeName);
    res.setHeader('Cache-Control', 'no-store');
    return res.send(fileBuffer);
  } catch (error) {
    next(error);
  }
};
