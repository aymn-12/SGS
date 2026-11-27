import jwt from 'jsonwebtoken';
import { User } from '../models/User.js';
import { Department } from '../models/Department.js';
import { Organization } from '../models/Organization.js';
import { clearCache } from '../middlewares/cache.js';
import { emitEntityChange } from '../utils/realtime.js';
import { logAudit } from '../services/auditService.js';
import { getOrgFilter, resolveTargetOrgId, isSuperAdmin } from '../utils/tenantScope.js';

const generateToken = (id) => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET is not configured');
  }
  return jwt.sign({ id }, secret, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });
};

// @desc    Register new user
// @route   POST /api/auth/register
// @access  Private/Admin
export const register = async (req, res, next) => {
  try {
    const { fullName, email, password, role, department, phoneNumber } = req.body;
    const isCoordinator = req.user?.role === 'COORDINATOR';
    const requestedRole = isCoordinator ? role || 'DOCTOR' : role || 'DOCTOR';

    if (isCoordinator && requestedRole !== 'DOCTOR') {
      return res.status(403).json({
        success: false,
        message: 'صلاحية مقرّر القسم مقتصرة على إضافة حسابات الأساتذة في قسمه فقط',
      });
    }

    if (!isSuperAdmin(req.user) && (requestedRole === 'ADMIN' || requestedRole === 'SUPER_ADMIN')) {
      return res.status(403).json({
        success: false,
        message: 'صلاحية إنشاء حسابات المدراء مخصصة لمدير المنصة (Super Admin) فقط',
      });
    }

    const userExists = await User.findOne({ email });
    if (userExists) {
      return res.status(400).json({ success: false, message: 'البريد الإلكتروني مسجل مسبقاً' });
    }

    const targetOrg =
      requestedRole === 'SUPER_ADMIN'
        ? undefined
        : isCoordinator
          ? req.user.organization
          : resolveTargetOrgId(req);
    const targetDepartment = isCoordinator ? req.user.department : department;

    const user = await User.create({
      fullName,
      email,
      password,
      role: requestedRole,
      ...(targetOrg && { organization: targetOrg }),
      department: targetDepartment,
      phoneNumber,
    });

    if (user.department) {
      await Department.updateOne(
        { name: user.department, ...(user.organization && { organization: user.organization }) },
        {
          $setOnInsert: {
            name: user.department,
            ...(user.organization && { organization: user.organization }),
            isActive: true,
          },
        },
        { upsert: true }
      ).catch(() => {});
      await clearCache('departments');
    }

    const safeUser = {
      _id: user._id,
      id: user._id,
      fullName: user.fullName,
      email: user.email,
      role: user.role,
      organization: user.organization,
      department: user.department,
      phoneNumber: user.phoneNumber,
      isActive: user.isActive,
      createdAt: user.createdAt,
    };

    emitEntityChange(req, {
      entity: 'users',
      action: 'created',
      department: user.department,
      data: safeUser,
    });
    if (user.role === 'DOCTOR' && user.isActive) {
      emitEntityChange(req, {
        entity: 'doctors',
        action: 'created',
        department: user.department,
        data: safeUser,
      });
    }

    await logAudit({
      req,
      action: 'USER_CREATED',
      entityType: 'User',
      entityId: user._id,
      description: `تم إنشاء حساب ${user.role}: ${user.fullName}${user.department ? ` (${user.department})` : ''}`,
      changes: { after: { fullName: user.fullName, email: user.email, role: user.role, department: user.department } },
    });

    res.status(201).json({
      success: true,
      data: safeUser,
      message: 'تم إنشاء المستخدم بنجاح',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Login user
// @route   POST /api/auth/login
// @access  Public
export const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: 'يرجى إدخال البريد الإلكتروني وكلمة المرور',
      });
    }

    const user = await User.findOne({ email }).select('+password');
    if (!user || !(await user.comparePassword(password))) {
      return res.status(401).json({
        success: false,
        message: 'البريد الإلكتروني أو كلمة المرور غير صحيحة',
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: 'تم تعطيل هذا الحساب، يرجى مراجعة مدير النظام',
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

    const token = generateToken(user._id);

    res.status(200).json({
      success: true,
      token,
      user: {
        id: user._id,
        fullName: user.fullName,
        email: user.email,
        role: user.role,
        organization: user.organization,
        department: user.department,
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get Current User Profile
// @route   GET /api/auth/me
// @access  Private
export const getMe = async (req, res) => {
  res.status(200).json({
    success: true,
    user: req.user,
  });
};

// @desc    Get All Academic & Admin Users
// @route   GET /api/auth/users
// @access  Private/Admin
export const getUsers = async (req, res, next) => {
  try {
    const { role, department } = req.query;
    const filter = { ...getOrgFilter(req) };
    if (role) filter.role = role;
    if (department) filter.department = department;
    if (!isSuperAdmin(req.user)) {
      filter.role = role && role !== 'SUPER_ADMIN' ? role : { $ne: 'SUPER_ADMIN' };
    }

    const users = await User.find(filter).select('-password').sort({ createdAt: -1 }).lean();
    res.status(200).json({ success: true, count: users.length, data: users });
  } catch (error) {
    next(error);
  }
};

// @desc    Update User Account / Role / Active Status
// @route   PUT /api/auth/users/:id
// @access  Private/Admin
export const updateUser = async (req, res, next) => {
  try {
    const { fullName, role, department, phoneNumber, isActive, password, organization } = req.body;
    const targetDoc = await User.findById(req.params.id);
    if (!targetDoc) {
      return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
    }

    const isSelf = req.user && String(req.user._id) === String(targetDoc._id);
    const isCoordinator = req.user?.role === 'COORDINATOR';

    if (isCoordinator) {
      if (isSelf) {
        return res.status(403).json({
          success: false,
          message: 'لا يمكنك تعديل أو تعطيل حسابك الشخصي، هذه الصلاحية لمدير المؤسسة فقط',
        });
      }
      if (targetDoc.role !== 'DOCTOR') {
        return res.status(403).json({
          success: false,
          message: 'صلاحية مقرّر القسم مقتصرة على إدارة أساتذة قسمه فقط',
        });
      }
      if (targetDoc.department !== req.user.department) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية لتعديل أستاذ في قسم آخر',
        });
      }
      if (
        req.user?.organization &&
        targetDoc.organization &&
        String(targetDoc.organization) !== String(req.user.organization)
      ) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية لتعديل حساب تابع لمؤسسة أخرى',
        });
      }
      if (role !== undefined && role !== 'DOCTOR') {
        return res.status(403).json({
          success: false,
          message: 'لا يمكنك تغيير رتبة الأستاذ إلى صلاحية أخرى',
        });
      }
    } else if (!isSuperAdmin(req.user)) {
      if (isSelf || targetDoc.role === 'SUPER_ADMIN' || targetDoc.role === 'ADMIN') {
        return res.status(403).json({
          success: false,
          message: 'صلاحية تحديث أو تعطيل حسابات المدراء مخصصة لمدير المنصة فقط',
        });
      }
      if (
        req.user?.organization &&
        targetDoc.organization &&
        String(targetDoc.organization) !== String(req.user.organization)
      ) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية لتعديل حساب تابع لمؤسسة أخرى',
        });
      }
      if (role === 'ADMIN' || role === 'SUPER_ADMIN') {
        return res.status(403).json({
          success: false,
          message: 'لا يمكنك ترقية حساب إلى مدير نظام أو مدير منصة',
        });
      }
    }

    // حماية منع مدير المنصة من تعطيل أو تغيير صلاحية حسابه الشخصي
    if (isSelf && isActive === false) {
      return res.status(400).json({
        success: false,
        message: 'لا يمكنك تعطيل حسابك الشخصي أثناء تسجيل الدخول',
      });
    }
    if (isSelf && role !== undefined && role !== targetDoc.role) {
      return res.status(400).json({
        success: false,
        message: 'لا يمكنك تغيير صلاحية حسابك الشخصي أثناء تسجيل الدخول',
      });
    }
    if (targetDoc.role === 'SUPER_ADMIN' && targetDoc.isActive) {
      const losingSuper = (role !== undefined && role !== 'SUPER_ADMIN') || isActive === false;
      if (losingSuper) {
        const otherActiveSuper = await User.countDocuments({
          _id: { $ne: targetDoc._id },
          role: 'SUPER_ADMIN',
          isActive: true,
        });
        if (otherActiveSuper === 0) {
          return res.status(400).json({
            success: false,
            message: 'يجب الإبقاء على حساب مدير منصة (Super Admin) واحد نشط على الأقل',
          });
        }
      }
    }

    if (password !== undefined && String(password).trim().length > 0 && String(password).trim().length < 6) {
      return res.status(400).json({
        success: false,
        message: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل',
      });
    }

    const beforeSnapshot = {
      fullName: targetDoc.fullName,
      role: targetDoc.role,
      department: targetDoc.department,
      isActive: targetDoc.isActive,
    };

    if (fullName !== undefined) targetDoc.fullName = fullName;
    if (!isCoordinator && role !== undefined) targetDoc.role = role;
    if (!isCoordinator && department !== undefined) targetDoc.department = department;
    if (phoneNumber !== undefined) targetDoc.phoneNumber = phoneNumber;
    if (isActive !== undefined) targetDoc.isActive = isActive;
    if (isSuperAdmin(req.user) && organization !== undefined) {
      targetDoc.organization = organization || undefined;
    }
    if (password !== undefined && String(password).trim().length >= 6) {
      targetDoc.password = String(password).trim();
    }

    await targetDoc.save();

    if (targetDoc.department) {
      await Department.updateOne(
        {
          name: targetDoc.department,
          ...(targetDoc.organization && { organization: targetDoc.organization }),
        },
        {
          $setOnInsert: {
            name: targetDoc.department,
            ...(targetDoc.organization && { organization: targetDoc.organization }),
            isActive: true,
          },
        },
        { upsert: true }
      ).catch(() => {});
      await clearCache('departments');
    }

    const user = {
      _id: targetDoc._id,
      fullName: targetDoc.fullName,
      email: targetDoc.email,
      role: targetDoc.role,
      organization: targetDoc.organization,
      department: targetDoc.department,
      phoneNumber: targetDoc.phoneNumber,
      isActive: targetDoc.isActive,
      createdAt: targetDoc.createdAt,
      updatedAt: targetDoc.updatedAt,
    };

    emitEntityChange(req, {
      entity: 'users',
      action: 'updated',
      department: user.department,
      data: user,
    });
    emitEntityChange(req, {
      entity: 'doctors',
      action: user.role === 'DOCTOR' && user.isActive ? 'updated' : 'deleted',
      department: user.department,
      ...(user.role === 'DOCTOR' && user.isActive ? { data: user } : { id: user._id }),
    });

    await logAudit({
      req,
      action: 'USER_UPDATED',
      entityType: 'User',
      entityId: user._id,
      description: `تم تحديث حساب ${user.fullName}${password ? ' (مع إعادة تعيين كلمة المرور)' : ''}`,
      changes: { before: beforeSnapshot, after: { fullName: user.fullName, role: user.role, department: user.department, isActive: user.isActive } },
    });

    res.status(200).json({
      success: true,
      data: user,
      message: 'تم تحديث بيانات الحساب بنجاح',
    });
  } catch (error) {
    next(error);
  }
};
