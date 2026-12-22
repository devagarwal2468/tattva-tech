import Job from '../models/Job.js';
import { str, text, stringList, searchRegex } from '../utils/security.js';

const JOB_STATUSES = ['Published', 'Closed', 'Draft'];
const EMPLOYMENT_TYPES = ['Full-Time', 'Part-Time', 'Contract', 'Internship'];

// Note: no demo jobs are inserted any more. The old code auto-published four
// sample openings (with salaries) whenever the collection was empty.

const parseDeadline = (value) => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const d = new Date(value);
  if (typeof value !== 'string' || Number.isNaN(d.getTime())) {
    throw Object.assign(new Error('Deadline is not a valid date.'), { status: 400 });
  }
  return d;
};

// Builds a clean update object from the request: only known fields, right types.
const jobFields = (body = {}) => {
  const out = {};
  if (body.title !== undefined) out.title = text(body.title, 150, 'Title');
  if (body.department !== undefined) out.department = text(body.department, 80, 'Department') || 'Engineering';
  if (body.employmentType !== undefined) out.employmentType = text(body.employmentType, 40, 'Employment type');
  if (body.location !== undefined) out.location = text(body.location, 120, 'Location');
  if (body.salary !== undefined) out.salary = text(body.salary, 120, 'Salary');
  if (body.description !== undefined) out.description = text(body.description, 10000, 'Description');
  if (body.requirements !== undefined) out.requirements = stringList(body.requirements, /\n/);
  if (body.responsibilities !== undefined) out.responsibilities = stringList(body.responsibilities, /\n/);
  const deadline = parseDeadline(body.deadline);
  if (deadline !== undefined) out.deadline = deadline;
  if (body.status !== undefined) out.status = text(body.status, 20, 'Status');
  return out;
};

const invalidEnum = (fields) => {
  if (fields.status !== undefined && !JOB_STATUSES.includes(fields.status)) return 'Invalid status. Must be Published, Closed, or Draft.';
  if (fields.employmentType !== undefined && !EMPLOYMENT_TYPES.includes(fields.employmentType)) {
    return `Invalid employment type. Must be one of: ${EMPLOYMENT_TYPES.join(', ')}.`;
  }
  return null;
};

// @route   GET /api/jobs   (public: only published jobs)
// Vacancies whose deadline has passed are still listed (the careers page shows them as closed);
// applying to them is refused in application.controller.js.
export const getPublicJobs = async (req, res, next) => {
  try {
    const jobs = await Job.find({ status: 'Published' }).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, count: jobs.length, data: jobs });
  } catch (error) {
    next(error);
  }
};

// @route   GET /api/jobs/admin/all   (admin)
export const getAllJobsAdmin = async (req, res, next) => {
  try {
    const status = str(req.query.status, 20);
    const query = {};
    if (status && status !== 'All' && JOB_STATUSES.includes(status)) query.status = status;
    const regex = searchRegex(req.query.search);
    if (regex) query.$or = [{ title: regex }, { department: regex }, { location: regex }];

    const jobs = await Job.find(query).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, count: jobs.length, data: jobs });
  } catch (error) {
    next(error);
  }
};

// @route   POST /api/jobs   (admin)
export const createJob = async (req, res, next) => {
  try {
    const fields = jobFields(req.body);
    if (!fields.title || !fields.description || !fields.location) {
      return res.status(400).json({ success: false, message: 'Please provide title, description, and location.' });
    }
    const bad = invalidEnum(fields);
    if (bad) return res.status(400).json({ success: false, message: bad });

    const job = await Job.create({
      department: 'Engineering',
      employmentType: 'Full-Time',
      salary: 'Competitive',
      status: 'Published',
      ...fields,
    });
    return res.status(201).json({ success: true, message: 'Job vacancy created successfully.', data: job });
  } catch (error) {
    next(error);
  }
};

// @route   PUT /api/jobs/:id   (admin)
export const updateJob = async (req, res, next) => {
  try {
    const fields = jobFields(req.body);
    for (const key of ['title', 'description', 'location']) {
      if (fields[key] === '') return res.status(400).json({ success: false, message: `${key[0].toUpperCase() + key.slice(1)} cannot be empty.` });
    }
    const bad = invalidEnum(fields);
    if (bad) return res.status(400).json({ success: false, message: bad });

    const job = await Job.findByIdAndUpdate(req.params.id, fields, { returnDocument: 'after', runValidators: true });
    if (!job) return res.status(404).json({ success: false, message: 'Job not found.' });
    return res.status(200).json({ success: true, message: 'Job updated successfully.', data: job });
  } catch (error) {
    next(error);
  }
};

// @route   PATCH /api/jobs/:id/status   (admin)
export const updateJobStatus = async (req, res, next) => {
  try {
    const status = req.body?.status;
    if (!JOB_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status. Must be Published, Closed, or Draft.' });
    }
    const job = await Job.findByIdAndUpdate(req.params.id, { status }, { returnDocument: 'after' });
    if (!job) return res.status(404).json({ success: false, message: 'Job not found.' });
    return res.status(200).json({ success: true, message: `Job status updated to ${status}.`, data: job });
  } catch (error) {
    next(error);
  }
};

// @route   DELETE /api/jobs/:id   (admin)
export const deleteJob = async (req, res, next) => {
  try {
    const deleted = await Job.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ success: false, message: 'Job not found.' });
    return res.status(200).json({ success: true, message: 'Job deleted successfully.' });
  } catch (error) {
    next(error);
  }
};
