import Insight from '../models/Insight.js';
import { destroyCloudinaryAsset } from '../utils/fileUpload.js';
import { str, text, bool, safeHttpUrl, searchRegex } from '../utils/security.js';

const VISUALS = ['robot', 'laptop', 'code', 'custom_image'];

// Note: no demo articles are inserted into the database any more (the old code
// auto-inserted three articles credited to invented staff names). The public
// Insights section still shows its built-in articles when the database has none.

// "Uploaded image" style without an image would render an empty card: use the default visual.
const visualFor = (previewVisual, coverImage) => (previewVisual === 'custom_image' && !coverImage ? 'robot' : previewVisual);

const insightFields = (body = {}) => {
  const out = {};
  if (body.title !== undefined) out.title = text(body.title, 200, 'Title');
  if (body.tag !== undefined) out.tag = text(body.tag, 60, 'Tag');
  if (body.author !== undefined) out.author = text(body.author, 100, 'Author');
  if (body.readTime !== undefined) out.readTime = text(body.readTime, 30, 'Read time');
  if (body.date !== undefined) out.date = text(body.date, 40, 'Date');
  if (body.summary !== undefined) out.summary = text(body.summary, 1000, 'Summary');
  if (body.content !== undefined) out.content = text(body.content, 50000, 'Content');
  if (body.previewVisual !== undefined) out.previewVisual = text(body.previewVisual, 30, 'Preview visual');
  if (body.clientName !== undefined) out.clientName = text(body.clientName, 120, 'Client name');
  if (body.coverImage !== undefined && typeof body.coverImage === 'string') out.coverImage = safeHttpUrl(body.coverImage);
  const published = bool(body.isPublished);
  if (published !== undefined) out.isPublished = published;
  const featured = bool(body.isFeatured);
  if (featured !== undefined) out.isFeatured = featured;
  return out;
};

const problem = (f) => {
  if (f.coverImage === null) return 'Cover image URL must start with http:// or https://';
  if (f.previewVisual !== undefined && f.previewVisual !== '' && !VISUALS.includes(f.previewVisual)) return 'Invalid preview visual.';
  return null;
};

// @route   GET /api/insights   (public)
export const getPublicInsights = async (req, res, next) => {
  try {
    const tag = str(req.query.tag, 60);
    const query = { isPublished: true };
    if (tag && tag !== 'All') query.tag = tag;
    const insights = await Insight.find(query).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, count: insights.length, data: insights });
  } catch (error) {
    next(error);
  }
};

// @route   GET /api/insights/admin/all   (admin)
export const getAllInsightsAdmin = async (req, res, next) => {
  try {
    const tag = str(req.query.tag, 60);
    const query = {};
    if (tag && tag !== 'All') query.tag = tag;
    const regex = searchRegex(req.query.search);
    if (regex) query.$or = [{ title: regex }, { tag: regex }, { author: regex }, { summary: regex }];
    const insights = await Insight.find(query).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, count: insights.length, data: insights });
  } catch (error) {
    next(error);
  }
};

// @route   POST /api/insights   (admin, optional coverImage file)
export const createInsight = async (req, res, next) => {
  try {
    const f = insightFields(req.body);
    if (req.file) f.coverImage = req.file.path;

    const bad = !f.title || !f.tag || !f.summary || !f.content ? 'Title, category tag, summary, and content are required.' : problem(f);
    if (bad) {
      if (req.file) await destroyCloudinaryAsset(req.file.path);
      return res.status(400).json({ success: false, message: bad });
    }

    const insight = await Insight.create({
      ...f,
      author: f.author || 'Tattva Tech Team',
      readTime: f.readTime || '5 min read',
      date: f.date || new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      previewVisual: visualFor(f.previewVisual || (f.coverImage ? 'custom_image' : 'robot'), f.coverImage),
      isPublished: f.isPublished ?? true,
      isFeatured: f.isFeatured ?? false,
    });
    return res.status(201).json({ success: true, message: 'Case study / Insight published successfully.', data: insight });
  } catch (error) {
    if (req.file) await destroyCloudinaryAsset(req.file.path);
    next(error);
  }
};

// @route   PUT /api/insights/:id   (admin, optional coverImage file)
export const updateInsight = async (req, res, next) => {
  try {
    const insight = await Insight.findById(req.params.id);
    if (!insight) {
      if (req.file) await destroyCloudinaryAsset(req.file.path);
      return res.status(404).json({ success: false, message: 'Insight not found.' });
    }

    const f = insightFields(req.body);
    const bad = problem(f) || (['title', 'tag', 'summary', 'content'].some((k) => f[k] === '') ? 'Title, tag, summary and content cannot be empty.' : null);
    if (bad) {
      if (req.file) await destroyCloudinaryAsset(req.file.path);
      return res.status(400).json({ success: false, message: bad });
    }

    const oldImage = insight.coverImage;
    if (f.previewVisual === '') delete f.previewVisual;
    if (req.file) {
      f.coverImage = req.file.path;
      if ((f.previewVisual || insight.previewVisual) === 'robot') f.previewVisual = 'custom_image';
    } else if (bool(req.body?.removeCoverImage)) {
      f.coverImage = ''; // admin removed the image in the editor
    }

    Object.assign(insight, f);
    insight.previewVisual = visualFor(insight.previewVisual, insight.coverImage);
    const updated = await insight.save();
    // The replaced / removed image is deleted from storage only after the record is saved.
    if (oldImage && oldImage !== updated.coverImage) await destroyCloudinaryAsset(oldImage);

    return res.status(200).json({ success: true, message: 'Insight updated successfully.', data: updated });
  } catch (error) {
    if (req.file) await destroyCloudinaryAsset(req.file.path);
    next(error);
  }
};

// @route   PATCH /api/insights/:id/publish   (admin)
export const togglePublishInsight = async (req, res, next) => {
  try {
    const insight = await Insight.findById(req.params.id);
    if (!insight) return res.status(404).json({ success: false, message: 'Insight not found.' });
    insight.isPublished = !insight.isPublished;
    await insight.save();
    return res.status(200).json({
      success: true,
      message: `Insight is now ${insight.isPublished ? 'Published' : 'Unpublished'}.`,
      data: insight,
    });
  } catch (error) {
    next(error);
  }
};

// @route   DELETE /api/insights/:id   (admin)
export const deleteInsight = async (req, res, next) => {
  try {
    const insight = await Insight.findById(req.params.id);
    if (!insight) return res.status(404).json({ success: false, message: 'Insight not found.' });
    await destroyCloudinaryAsset(insight.coverImage);
    await Insight.findByIdAndDelete(insight._id);
    return res.status(200).json({ success: true, message: 'Insight deleted successfully.' });
  } catch (error) {
    next(error);
  }
};
