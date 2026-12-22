import multer from 'multer';

export const notFound = (req, res, next) => {
  res.status(404);
  next(new Error(`Route not found - ${req.method} ${req.originalUrl.split('?')[0]}`));
};

// Turns every error into a clean JSON answer with the right status code.
// Internal details (stack, driver messages) are only shown in local development.
// eslint-disable-next-line no-unused-vars
export const errorHandler = (err, req, res, next) => {
  let status = Number(err.status || err.statusCode) || (res.statusCode && res.statusCode !== 200 ? res.statusCode : 500);
  if (status < 400 || status > 599) status = 500;
  let message = err.message || 'Internal Server Error';

  if (err instanceof multer.MulterError) {
    status = 400;
    const mb = Math.round((req.uploadLimitBytes || 4 * 1024 * 1024) / (1024 * 1024));
    message =
      {
        LIMIT_FILE_SIZE: `File is too large. Maximum size is ${mb} MB.`,
        LIMIT_FIELD_VALUE: 'One of the text fields is too long.',
        LIMIT_FIELD_COUNT: 'Too many form fields.',
        LIMIT_FILE_COUNT: 'Please attach only one file.',
        LIMIT_UNEXPECTED_FILE: 'Unexpected file field. Please attach a single valid file.',
      }[err.code] || 'Upload rejected. Please attach a single valid file.';
  } else if (err.isUploadValidation) {
    status = 400;
  } else if (err.name === 'ValidationError' && err.errors) {
    status = 400;
    message = Object.values(err.errors)
      .map((e) => e.message)
      .join(', ');
  } else if (err.name === 'CastError') {
    status = 400;
    message = `Invalid value for ${err.path}.`;
  } else if (err.code === 11000) {
    status = 409;
    message = 'A record with these details already exists.';
  } else if (err.type === 'entity.too.large') {
    status = 413;
    message = 'Request is too large.';
  } else if (err.type === 'entity.parse.failed') {
    status = 400;
    message = 'Request body is not valid JSON.';
  } else if (err.message === 'Not allowed by CORS') {
    status = 403;
  }

  if (status >= 500) {
    console.error(`[Error] ${req.method} ${req.originalUrl}:`, err);
    if (process.env.NODE_ENV !== 'development') message = 'Something went wrong on our side. Please try again later.';
  }

  res.status(status).json({
    success: false,
    message,
    ...(process.env.NODE_ENV === 'development' && status >= 500 ? { stack: err.stack } : {}),
  });
};
