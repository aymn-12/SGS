import jwt from 'jsonwebtoken';
import { User } from '../models/User.js';
import { Organization } from '../models/Organization.js';

export const protect = async (req, res, next) => {
  let token;

  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'غير مصرح: يرجى تسجيل الدخول أولاً',
    });
  }

  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) {
      throw new Error('JWT_SECRET is not configured');
    }
    const decoded = jwt.verify(token, secret);
    const user = await User.findById(decoded.id).select('-password').lean();

    if (!user || !user.isActive) {
      return res.status(401).json({
        success: false,
        message: 'الحساب غير موجود أو تم تعطيله',
      });
    }

    if (user.role !== 'SUPER_ADMIN' && user.organization) {
      const org = await Organization.findById(user.organization).select('isActive').lean();
      if (org && !org.isActive) {
        return res.status(403).json({
          success: false,
          message: 'تم إيقاف نشاط هذه المؤسسة مؤقتاً، يرجى مراجعة إدارة المنصة',
        });
      }
    }

    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'رمز المصادقة غير صالح أو منتهي الصلاحية',
    });
  }
};

export const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'ليس لديك الصلاحية الكافية للوصول إلى هذا الإجراء',
      });
    }
    next();
  };
};
