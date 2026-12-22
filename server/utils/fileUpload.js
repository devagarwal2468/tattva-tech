import { v2 as cloudinary } from 'cloudinary';
import multer from 'multer';
import crypto from 'crypto';

// Reads env lazily so that server.js has already loaded .env.
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true,
});

export { cloudinary };

// Test-only shortcuts (fake upload storage) never switch on in a deployed function.
export const IS_TEST = process.env.NODE_ENV === 'test' && !process.env.VERCEL;

// Vercel functions reject request bodies above 4.5 MB, so the default stays below that.
// On a host without that limit (Render, VPS) raise it with MAX_UPLOAD_MB.
export const MAX_UPLOAD_BYTES = Math.min(Number(process.env.MAX_UPLOAD_MB) || 4, 15) * 1024 * 1024;

// ─── Helper: extract Cloudinary public_id from a secure URL ─────────────────
// images: https://res.cloudinary.com/<cloud>/image/upload/v123/folder/abc.jpg -> folder/abc
// raw:    https://res.cloudinary.com/<cloud>/raw/upload/v123/folder/doc.pdf  -> folder/doc.pdf
export const extractPublicId = (url) => {
  try {
    const { hostname, pathname } = new URL(url);
    if (hostname !== 'res.cloudinary.com') return null;
    const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const uploadIdx = parts.indexOf('upload');
    if (uploadIdx === -1) return null;
    const isRaw = parts[uploadIdx - 1] === 'raw';
    let start = uploadIdx + 1;
    if (parts[start] && /^v\d+$/.test(parts[start])) start += 1;
    const pathWithExt = parts.slice(start).join('/');
    if (!pathWithExt) return null;
    return isRaw ? pathWithExt : pathWithExt.replace(/\.[^/.]+$/, '');
  } catch {
    return null;
  }
};

export const isCloudinaryUrl = (url) => {
  try {
    return new URL(url).hostname === 'res.cloudinary.com';
  } catch {
    return false;
  }
};

export const destroyCloudinaryAsset = async (url, resourceType = 'image') => {
  if (!url || !isCloudinaryUrl(url)) return;
  if (IS_TEST) {
    testUploads.delete(url); // test storage: nothing was sent to Cloudinary
    return;
  }
  const publicId = extractPublicId(url);
  if (!publicId) return;
  try {
    await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
  } catch (err) {
    console.warn('[Cloudinary] destroy failed:', err.message);
  }
};

// Minimal multer storage engine that streams the upload straight to Cloudinary
// (replaces multer-storage-cloudinary, which only works with the vulnerable Cloudinary SDK v1).
class CloudinaryStorage {
  constructor(paramsFn) {
    this.paramsFn = paramsFn;
  }

  _handleFile(req, file, cb) {
    let options;
    try {
      options = this.paramsFn(req, file);
    } catch (err) {
      return cb(err);
    }
    let done = false;
    const finish = (err, info) => {
      if (done) return;
      done = true;
      cb(err, info);
    };
    const upload = cloudinary.uploader.upload_stream(options, (err, result) => {
      if (err) {
        // Cloudinary 4xx = the file itself was rejected (bad/corrupt image) -> tell the admin.
        const status = err.http_code >= 400 && err.http_code < 500 ? 400 : 502;
        return finish(Object.assign(new Error(`Upload failed: ${err.message}`), { status }));
      }
      finish(null, { path: result.secure_url, filename: result.public_id, size: result.bytes });
    });
    file.stream.on('error', (err) => {
      upload.destroy?.(err);
      finish(err);
    });
    file.stream.pipe(upload);
  }

  _removeFile(req, file, cb) {
    destroyCloudinaryAsset(file.path, file.fieldname === 'resume' ? 'raw' : 'image').then(() => cb(null), cb);
  }
}

const imageStorage = (folder) =>
  new CloudinaryStorage(() => ({
    folder: `tattvaa-tech/${folder}`,
    resource_type: 'image',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
    transformation: [{ quality: 'auto', fetch_format: 'auto' }],
  }));

// Resumes: random, unguessable public_id (no applicant name in the URL).
const resumeStorage = new CloudinaryStorage((req, file) => {
  const ext = (file.originalname.match(/\.(pdf|docx?)$/i) || ['.pdf'])[0].toLowerCase();
  return {
    folder: 'tattvaa-tech/resumes',
    resource_type: 'raw',
    public_id: `resume-${Date.now()}-${crypto.randomBytes(16).toString('hex')}${ext}`,
  };
});

const uploadError = (message) => Object.assign(new Error(message), { isUploadValidation: true });

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const RESUME_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

const imageFileFilter = (req, file, cb) => {
  if (/\.(jpe?g|png|webp|gif)$/i.test(file.originalname) && IMAGE_TYPES.includes(file.mimetype)) return cb(null, true);
  cb(uploadError('Only image files (JPG, PNG, WEBP, GIF) are allowed.'));
};

const resumeFileFilter = (req, file, cb) => {
  // Some browsers send DOC/DOCX as application/octet-stream; the extension check still applies.
  const typeOk = RESUME_TYPES.includes(file.mimetype) || file.mimetype === 'application/octet-stream';
  if (/\.(pdf|docx?)$/i.test(file.originalname) && typeOk) return cb(null, true);
  cb(uploadError('Only PDF, DOC or DOCX files are allowed for resumes.'));
};

// Automated tests run without a Cloudinary account: files are read into memory and
// given a fake Cloudinary URL. Never active outside NODE_ENV=test.
// The bytes are kept (test runs only) so that downloads and deletions can be checked too.
const testUploads = new Map();
export const readTestUpload = (url) => (IS_TEST ? testUploads.get(url) || null : null);
export const testUploadCount = () => testUploads.size;

const testStorage = {
  _handleFile(req, file, cb) {
    const chunks = [];
    file.stream.on('data', (c) => chunks.push(c));
    file.stream.on('error', cb);
    file.stream.on('end', () => {
      const kind = file.fieldname === 'resume' ? 'raw' : 'image';
      const buffer = Buffer.concat(chunks);
      const url = `https://res.cloudinary.com/test-cloud/${kind}/upload/v1/tattvaa-tech/test/${crypto.randomBytes(6).toString('hex')}-${file.originalname}`;
      testUploads.set(url, buffer);
      cb(null, { size: buffer.length, path: url });
    });
  },
  _removeFile(req, file, cb) {
    testUploads.delete(file.path);
    cb(null);
  },
};
const storageFor = (real) => (IS_TEST ? testStorage : real);

// fieldSize must fit a long article sent as multipart (Insights editor): 256 KB.
const limits = { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 30, fieldSize: 256 * 1024 };

// Uploads need Cloudinary; fail with a clear message instead of a crash if it is not configured.
const requireCloudinary = (req, res, next) => {
  req.uploadLimitBytes = MAX_UPLOAD_BYTES;
  const isMultipart = (req.headers['content-type'] || '').startsWith('multipart/form-data');
  if (isMultipart && !process.env.CLOUDINARY_CLOUD_NAME && !IS_TEST) {
    return res.status(503).json({ success: false, message: 'File uploads are not configured on the server yet.' });
  }
  next();
};

const withGuard = (instance) => ({
  single: (field) => [requireCloudinary, instance.single(field)],
});

export const uploadProjectImage = withGuard(multer({ storage: storageFor(imageStorage('projects')), limits, fileFilter: imageFileFilter }));
export const uploadProductImage = withGuard(multer({ storage: storageFor(imageStorage('products')), limits, fileFilter: imageFileFilter }));
export const uploadInsightImage = withGuard(multer({ storage: storageFor(imageStorage('insights')), limits, fileFilter: imageFileFilter }));
export const uploadResume = withGuard(multer({ storage: storageFor(resumeStorage), limits, fileFilter: resumeFileFilter }));
