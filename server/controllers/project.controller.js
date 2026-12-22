import Project from '../models/Project.js';
import { destroyCloudinaryAsset } from '../utils/fileUpload.js';
import { str, text, bool, stringList, safeHttpUrl, searchRegex } from '../utils/security.js';

const CATEGORIES = ['Web Apps', 'Mobile Apps', 'SaaS Products', 'AI Solutions'];
const PREVIEW_TYPES = ['crm_dark', 'mobile_shop', 'analytics_dark', 'custom_image'];

// Note: no demo projects are inserted any more. The old code auto-published four
// sample case studies with invented client names and metrics when the collection was empty.

// "Uploaded image" style without an image would render an empty card: use the default mockup.
const mockupFor = (previewType, coverImage) => (previewType === 'custom_image' && !coverImage ? 'crm_dark' : previewType);

const projectFields = (body = {}) => {
  const out = {};
  if (body.title !== undefined) out.title = text(body.title, 150, 'Title');
  if (body.clientName !== undefined) out.clientName = text(body.clientName, 120, 'Client name');
  if (body.category !== undefined) out.category = text(body.category, 40, 'Category');
  if (body.description !== undefined) out.description = text(body.description, 5000, 'Description');
  if (body.technologies !== undefined) out.technologies = stringList(body.technologies, /,/);
  if (body.projectUrl !== undefined) out.projectUrl = safeHttpUrl(body.projectUrl);
  if (body.coverImage !== undefined && typeof body.coverImage === 'string') out.coverImage = safeHttpUrl(body.coverImage);
  if (body.previewType !== undefined) out.previewType = text(body.previewType, 30, 'Preview type');
  if (body.impactMetric !== undefined) out.impactMetric = text(body.impactMetric, 80, 'Impact metric');
  const published = bool(body.isPublished);
  if (published !== undefined) out.isPublished = published;
  return out;
};

const problem = (f) => {
  if (f.projectUrl === null) return 'Project URL must start with http:// or https://';
  if (f.coverImage === null) return 'Cover image URL must start with http:// or https://';
  if (f.category !== undefined && !CATEGORIES.includes(f.category)) return `Category must be one of: ${CATEGORIES.join(', ')}.`;
  if (f.previewType !== undefined && f.previewType !== '' && !PREVIEW_TYPES.includes(f.previewType)) return 'Invalid preview type.';
  return null;
};

// @route   GET /api/projects   (public)
export const getPublicProjects = async (req, res, next) => {
  try {
    const category = str(req.query.category, 40);
    const query = { isPublished: true };
    if (category && category !== 'All' && CATEGORIES.includes(category)) query.category = category;
    const projects = await Project.find(query).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, count: projects.length, data: projects });
  } catch (error) {
    next(error);
  }
};

// @route   GET /api/projects/admin/all   (admin)
export const getAllProjectsAdmin = async (req, res, next) => {
  try {
    const category = str(req.query.category, 40);
    const query = {};
    if (category && category !== 'All' && CATEGORIES.includes(category)) query.category = category;
    const regex = searchRegex(req.query.search);
    if (regex) query.$or = [{ title: regex }, { clientName: regex }, { description: regex }];
    const projects = await Project.find(query).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, count: projects.length, data: projects });
  } catch (error) {
    next(error);
  }
};

// @route   POST /api/projects   (admin, optional coverImage file)
export const createProject = async (req, res, next) => {
  try {
    const f = projectFields(req.body);
    if (req.file) f.coverImage = req.file.path;

    if (!f.title || !f.clientName || !f.category || !f.description) {
      if (req.file) await destroyCloudinaryAsset(req.file.path);
      return res.status(400).json({ success: false, message: 'Please provide title, client name, category, and description.' });
    }
    const bad = problem(f);
    if (bad) {
      if (req.file) await destroyCloudinaryAsset(req.file.path);
      return res.status(400).json({ success: false, message: bad });
    }

    const project = await Project.create({
      ...f,
      previewType: mockupFor(f.previewType || (f.coverImage ? 'custom_image' : 'crm_dark'), f.coverImage),
      isPublished: f.isPublished ?? true,
    });
    return res.status(201).json({ success: true, message: 'Project created successfully.', data: project });
  } catch (error) {
    if (req.file) await destroyCloudinaryAsset(req.file.path);
    next(error);
  }
};

// @route   PUT /api/projects/:id   (admin, optional coverImage file)
export const updateProject = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) {
      if (req.file) await destroyCloudinaryAsset(req.file.path);
      return res.status(404).json({ success: false, message: 'Project not found.' });
    }

    const f = projectFields(req.body);
    const bad = problem(f) || (['title', 'clientName', 'description'].some((k) => f[k] === '') ? 'Title, client name and description cannot be empty.' : null);
    if (bad) {
      if (req.file) await destroyCloudinaryAsset(req.file.path);
      return res.status(400).json({ success: false, message: bad });
    }

    const oldImage = project.coverImage;
    if (f.previewType === '') delete f.previewType;
    if (req.file) {
      f.coverImage = req.file.path;
      if (!f.previewType || f.previewType === 'crm_dark') f.previewType = 'custom_image';
    } else if (bool(req.body?.removeCoverImage)) {
      f.coverImage = ''; // admin removed the image in the editor
    }

    Object.assign(project, f);
    project.previewType = mockupFor(project.previewType, project.coverImage);
    const updated = await project.save();
    // The replaced / removed image is deleted from storage only after the record is saved.
    if (oldImage && oldImage !== updated.coverImage) await destroyCloudinaryAsset(oldImage);

    return res.status(200).json({ success: true, message: 'Project updated successfully.', data: updated });
  } catch (error) {
    if (req.file) await destroyCloudinaryAsset(req.file.path);
    next(error);
  }
};

// @route   PATCH /api/projects/:id/publish   (admin)
export const togglePublishProject = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ success: false, message: 'Project not found.' });
    project.isPublished = !project.isPublished;
    await project.save();
    return res.status(200).json({
      success: true,
      message: `Project ${project.isPublished ? 'published' : 'unpublished'} successfully.`,
      data: project,
    });
  } catch (error) {
    next(error);
  }
};

// @route   DELETE /api/projects/:id   (admin)
export const deleteProject = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ success: false, message: 'Project not found.' });
    await destroyCloudinaryAsset(project.coverImage);
    await Project.findByIdAndDelete(project._id);
    return res.status(200).json({ success: true, message: 'Project deleted successfully.' });
  } catch (error) {
    next(error);
  }
};
