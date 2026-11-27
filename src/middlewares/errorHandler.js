export const errorHandler = (err, req, res, next) => {
  let error = { ...err };
  error.message = err.message;

  console.error('[Error Handler]', err);

  // Mongoose bad ObjectId
  if (err.name === 'CastError') {
    const message = 'المعرّف المطلوب غير صالح';
    return res.status(400).json({ success: false, message });
  }

  // Mongoose duplicate key
  if (err.code === 11000) {
    const message = 'البيانات المدخلة مكررة وموجودة مسبقاً في النظام';
    return res.status(400).json({ success: false, message });
  }

  // Mongoose validation error
  if (err.name === 'ValidationError') {
    const message = Object.values(err.errors).map((val) => val.message).join('، ');
    return res.status(400).json({ success: false, message });
  }

  const statusCode = error.statusCode || 500;
  const isProd = process.env.NODE_ENV === 'production';

  res.status(statusCode).json({
    success: false,
    message: statusCode >= 500 && isProd ? 'خطأ داخلي في الخادم' : error.message || 'خطأ داخلي في الخادم',
  });
};
