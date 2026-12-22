import Product from '../models/Product.js';
import { destroyCloudinaryAsset } from '../utils/fileUpload.js';
import { str, text, bool, stringList, safeHttpUrl, searchRegex } from '../utils/security.js';

const PREVIEW_TYPES = ['mail', 'crm', 'agent', 'analytics', 'custom_image'];

// Note: no demo products are inserted into the database any more (the old code
// auto-inserted four products with invented user counts). The public Products
// section still shows its built-in list when the database has none.

const parseMetrics = (value) => {
  let m = value;
  if (typeof m === 'string') {
    try {
      m = JSON.parse(m);
    } catch {
      return undefined;
    }
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return undefined;
  return {
    activeUsers: str(m.activeUsers, 30),
    deliveryRate: str(m.deliveryRate, 30),
    engagement: str(m.engagement, 30),
  };
};

// "Uploaded image" style without an image would render an empty card: use the default mockup.
const mockupFor = (previewType, coverImage) => (previewType === 'custom_image' && !coverImage ? 'mail' : previewType);

const productFields = (body = {}) => {
  const out = {};
  if (body.name !== undefined) out.name = text(body.name, 100, 'Name');
  if (body.tagline !== undefined) out.tagline = text(body.tagline, 200, 'Tagline');
  if (body.category !== undefined) out.category = text(body.category, 60, 'Category');
  if (body.description !== undefined) out.description = text(body.description, 5000, 'Description');
  if (body.badge !== undefined) out.badge = text(body.badge, 40, 'Badge');
  if (body.icon !== undefined) out.icon = text(body.icon, 40, 'Icon');
  if (body.previewType !== undefined) out.previewType = text(body.previewType, 30, 'Preview type');
  if (body.productUrl !== undefined) out.productUrl = safeHttpUrl(body.productUrl);
  if (body.coverImage !== undefined && typeof body.coverImage === 'string') out.coverImage = safeHttpUrl(body.coverImage);
  if (body.features !== undefined) out.features = stringList(body.features, /,/);
  if (body.metrics !== undefined) {
    const m = parseMetrics(body.metrics);
    if (m) out.metrics = m;
  }
  const featured = bool(body.isFeatured);
  if (featured !== undefined) out.isFeatured = featured;
  const published = bool(body.isPublished);
  if (published !== undefined) out.isPublished = published;
  if (body.order !== undefined) out.order = Math.max(-1000, Math.min(1000, parseInt(body.order, 10) || 0));
  return out;
};

const problem = (f) => {
  if (f.productUrl === null) return 'Product URL must start with http:// or https://';
  if (f.coverImage === null) return 'Cover image URL must start with http:// or https://';
  if (f.previewType !== undefined && f.previewType !== '' && !PREVIEW_TYPES.includes(f.previewType)) return 'Invalid preview type.';
  return null;
};

// @route   GET /api/products   (public)
export const getPublicProducts = async (req, res, next) => {
  try {
    const category = str(req.query.category, 60);
    const query = { isPublished: true };
    if (category && category !== 'All' && category !== 'All Products') query.category = category;
    const products = await Product.find(query).sort({ order: 1, createdAt: -1 });
    return res.status(200).json({ success: true, count: products.length, data: products });
  } catch (error) {
    next(error);
  }
};

// @route   GET /api/products/admin/all   (admin)
export const getAllProductsAdmin = async (req, res, next) => {
  try {
    const category = str(req.query.category, 60);
    const query = {};
    if (category && category !== 'All' && category !== 'All Products') query.category = category;
    const regex = searchRegex(req.query.search);
    if (regex) query.$or = [{ name: regex }, { tagline: regex }, { category: regex }, { badge: regex }];
    const products = await Product.find(query).sort({ order: 1, createdAt: -1 });
    return res.status(200).json({ success: true, count: products.length, data: products });
  } catch (error) {
    next(error);
  }
};

// @route   POST /api/products   (admin, optional coverImage file)
export const createProduct = async (req, res, next) => {
  try {
    const f = productFields(req.body);
    if (req.file) f.coverImage = req.file.path;

    const bad = !f.name || !f.tagline || !f.category ? 'Product name, tagline, and category are required.' : problem(f);
    if (bad) {
      if (req.file) await destroyCloudinaryAsset(req.file.path);
      return res.status(400).json({ success: false, message: bad });
    }

    const product = await Product.create({
      badge: 'Flagship',
      icon: 'Send',
      ...f,
      previewType: mockupFor(f.previewType || (f.coverImage ? 'custom_image' : 'mail'), f.coverImage),
      isPublished: f.isPublished ?? true,
    });
    return res.status(201).json({ success: true, message: 'Product created successfully.', data: product });
  } catch (error) {
    if (req.file) await destroyCloudinaryAsset(req.file.path);
    next(error);
  }
};

// @route   PUT /api/products/:id   (admin, optional coverImage file)
export const updateProduct = async (req, res, next) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      if (req.file) await destroyCloudinaryAsset(req.file.path);
      return res.status(404).json({ success: false, message: 'Product not found.' });
    }

    const f = productFields(req.body);
    const bad = problem(f) || (['name', 'tagline', 'category'].some((k) => f[k] === '') ? 'Name, tagline and category cannot be empty.' : null);
    if (bad) {
      if (req.file) await destroyCloudinaryAsset(req.file.path);
      return res.status(400).json({ success: false, message: bad });
    }

    const oldImage = product.coverImage;
    if (f.previewType === '') delete f.previewType;
    if (req.file) {
      f.coverImage = req.file.path;
      if ((f.previewType || product.previewType) === 'mail') f.previewType = 'custom_image';
    } else if (bool(req.body?.removeCoverImage)) {
      f.coverImage = ''; // admin removed the image in the editor
    }

    Object.assign(product, f);
    product.previewType = mockupFor(product.previewType, product.coverImage);
    const updated = await product.save();
    // The replaced / removed image is deleted from storage only after the record is saved.
    if (oldImage && oldImage !== updated.coverImage) await destroyCloudinaryAsset(oldImage);

    return res.status(200).json({ success: true, message: 'Product updated successfully.', data: updated });
  } catch (error) {
    if (req.file) await destroyCloudinaryAsset(req.file.path);
    next(error);
  }
};

// @route   PATCH /api/products/:id/publish   (admin)
export const togglePublishProduct = async (req, res, next) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: 'Product not found.' });
    product.isPublished = !product.isPublished;
    await product.save();
    return res.status(200).json({
      success: true,
      message: `Product is now ${product.isPublished ? 'Published' : 'Unpublished'}.`,
      data: product,
    });
  } catch (error) {
    next(error);
  }
};

// @route   DELETE /api/products/:id   (admin)
export const deleteProduct = async (req, res, next) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ success: false, message: 'Product not found.' });
    await destroyCloudinaryAsset(product.coverImage);
    await Product.findByIdAndDelete(product._id);
    return res.status(200).json({ success: true, message: 'Product deleted successfully.' });
  } catch (error) {
    next(error);
  }
};
