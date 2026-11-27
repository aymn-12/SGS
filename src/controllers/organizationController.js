import { Organization } from '../models/Organization.js';
import { Department } from '../models/Department.js';
import { User } from '../models/User.js';
import { Room } from '../models/Room.js';
import { Timetable } from '../models/Timetable.js';
import { clearCache } from '../middlewares/cache.js';
import { emitEntityChange } from '../utils/realtime.js';
import { logAudit } from '../services/auditService.js';

const buildOrgStatsMap = async (orgIds) => {
  if (!orgIds.length) return new Map();

  const [deptsAgg, usersAgg, roomsAgg, timetablesAgg] = await Promise.all([
    Department.aggregate([
      { $match: { organization: { $in: orgIds } } },
      { $group: { _id: '$organization', count: { $sum: 1 } } },
    ]),
    User.aggregate([
      { $match: { organization: { $in: orgIds }, isActive: true } },
      {
        $group: {
          _id: { org: '$organization', role: '$role' },
          count: { $sum: 1 },
        },
      },
    ]),
    Room.aggregate([
      { $match: { organization: { $in: orgIds } } },
      { $group: { _id: '$organization', count: { $sum: 1 } } },
    ]),
    Timetable.aggregate([
      { $match: { organization: { $in: orgIds } } },
      { $group: { _id: '$organization', count: { $sum: 1 } } },
    ]),
  ]);

  const map = new Map();
  const ensure = (id) => {
    const key = String(id);
    if (!map.has(key)) {
      map.set(key, {
        departmentsCount: 0,
        adminsCount: 0,
        usersCount: 0,
        roomsCount: 0,
        timetablesCount: 0,
      });
    }
    return map.get(key);
  };

  for (const r of deptsAgg) ensure(r._id).departmentsCount = r.count;
  for (const r of roomsAgg) ensure(r._id).roomsCount = r.count;
  for (const r of timetablesAgg) ensure(r._id).timetablesCount = r.count;
  for (const r of usersAgg) {
    const entry = ensure(r._id.org);
    entry.usersCount += r.count;
    if (r._id.role === 'ADMIN') entry.adminsCount += r.count;
  }

  return map;
};

// @desc Get all organizations (SUPER_ADMIN sees all; ADMIN sees their own)
// @route GET /api/organizations
// @access Private (SUPER_ADMIN, ADMIN)
export const getOrganizations = async (req, res, next) => {
  try {
    const filter =
      req.user?.role === 'SUPER_ADMIN'
        ? {}
        : req.user?.organization
          ? { _id: req.user.organization }
          : { _id: null };

    const orgs = await Organization.find(filter).sort({ createdAt: -1 }).lean();
    const statsMap = await buildOrgStatsMap(orgs.map((o) => o._id));

    const data = orgs.map((org) => ({
      ...org,
      stats: statsMap.get(String(org._id)) || {
        departmentsCount: 0,
        adminsCount: 0,
        usersCount: 0,
        roomsCount: 0,
        timetablesCount: 0,
      },
    }));

    res.status(200).json({ success: true, count: data.length, data });
  } catch (error) {
    next(error);
  }
};

// @desc Create Organization (+ optional initial College Admin onboarding)
// @route POST /api/organizations
// @access Private (SUPER_ADMIN)
export const createOrganization = async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) {
      return res.status(400).json({ success: false, message: 'يرجى إدخال اسم المؤسسة أو الكلية' });
    }

    const exists = await Organization.findOne({ name }).lean();
    if (exists) {
      return res.status(400).json({ success: false, message: 'هذه المؤسسة مسجلة مسبقاً' });
    }

    const { adminName, adminEmail, adminPassword } = req.body || {};
    if (adminEmail) {
      const existingAdmin = await User.findOne({
        email: String(adminEmail).trim().toLowerCase(),
      }).lean();
      if (existingAdmin) {
        return res.status(400).json({
          success: false,
          message: 'البريد الإلكتروني الخاص بمدير المؤسسة مسجل مسبقاً',
        });
      }
      if (!adminPassword || String(adminPassword).length < 6) {
        return res.status(400).json({
          success: false,
          message: 'كلمة مرور مدير المؤسسة يجب أن تكون 6 أحرف على الأقل',
        });
      }
    }

    const org = await Organization.create({
      name,
      code: String(req.body?.code || '').trim().toUpperCase(),
      contactEmail: String(req.body?.contactEmail || '').trim().toLowerCase(),
      maxDepartments: Math.max(1, parseInt(req.body?.maxDepartments, 10) || 20),
      notes: String(req.body?.notes || '').trim(),
      isActive: req.body?.isActive !== undefined ? Boolean(req.body.isActive) : true,
    });

    if (adminEmail && adminPassword) {
      const adminUser = await User.create({
        fullName: String(adminName || `مدير ${name}`).trim(),
        email: String(adminEmail).trim().toLowerCase(),
        password: String(adminPassword),
        role: 'ADMIN',
        organization: org._id,
      });
      emitEntityChange(req, {
        entity: 'users',
        action: 'created',
        data: {
          _id: adminUser._id,
          id: adminUser._id,
          fullName: adminUser.fullName,
          email: adminUser.email,
          role: adminUser.role,
          organization: adminUser.organization,
          isActive: adminUser.isActive,
          createdAt: adminUser.createdAt,
        },
      });
    }

    const statsMap = await buildOrgStatsMap([org._id]);
    const payload = {
      ...org.toObject(),
      stats: statsMap.get(String(org._id)),
    };

    await clearCache('organizations');
    emitEntityChange(req, { entity: 'organizations', action: 'created', data: payload });

    await logAudit({
      req,
      action: 'ORGANIZATION_CREATED',
      entityType: 'Organization',
      entityId: org._id,
      description: `تم إنشاء مؤسسة جديدة في المنصة: ${org.name}`,
      changes: { after: payload },
    });

    res.status(201).json({
      success: true,
      data: payload,
      message: 'تم إنشاء المؤسسة بنجاح',
    });
  } catch (error) {
    next(error);
  }
};

// @desc Update / Suspend / Activate Organization
// @route PUT /api/organizations/:id
// @access Private (SUPER_ADMIN)
export const updateOrganization = async (req, res, next) => {
  try {
    const before = await Organization.findById(req.params.id).lean();
    if (!before) {
      return res.status(404).json({ success: false, message: 'المؤسسة غير موجودة' });
    }

    const update = {};
    if (req.body?.name !== undefined) update.name = String(req.body.name).trim();
    if (req.body?.code !== undefined) update.code = String(req.body.code).trim().toUpperCase();
    if (req.body?.contactEmail !== undefined) {
      update.contactEmail = String(req.body.contactEmail).trim().toLowerCase();
    }
    if (req.body?.maxDepartments !== undefined) {
      update.maxDepartments = Math.max(1, parseInt(req.body.maxDepartments, 10) || 20);
    }
    if (req.body?.notes !== undefined) update.notes = String(req.body.notes).trim();
    if (req.body?.isActive !== undefined) update.isActive = Boolean(req.body.isActive);

    const updated = await Organization.findByIdAndUpdate(
      req.params.id,
      { $set: update },
      { returnDocument: 'after', runValidators: true }
    ).lean();

    const statsMap = await buildOrgStatsMap([updated._id]);
    const payload = { ...updated, stats: statsMap.get(String(updated._id)) };

    await clearCache('organizations');
    emitEntityChange(req, { entity: 'organizations', action: 'updated', data: payload });

    await logAudit({
      req,
      action: 'ORGANIZATION_UPDATED',
      entityType: 'Organization',
      entityId: updated._id,
      description: `تم تحديث بيانات/حالة المؤسسة: ${updated.name}`,
      changes: { before, after: payload },
    });

    res.status(200).json({
      success: true,
      data: payload,
      message: 'تم تحديث بيانات المؤسسة بنجاح',
    });
  } catch (error) {
    next(error);
  }
};

// @desc Delete Empty Organization
// @route DELETE /api/organizations/:id
// @access Private (SUPER_ADMIN)
export const deleteOrganization = async (req, res, next) => {
  try {
    const existing = await Organization.findById(req.params.id).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: 'المؤسسة غير موجودة' });
    }

    const [usersCount, deptsCount, roomsCount, ttCount] = await Promise.all([
      User.countDocuments({ organization: existing._id }),
      Department.countDocuments({ organization: existing._id }),
      Room.countDocuments({ organization: existing._id }),
      Timetable.countDocuments({ organization: existing._id }),
    ]);

    if (usersCount + deptsCount + roomsCount + ttCount > 0) {
      return res.status(409).json({
        success: false,
        message: 'لا يمكن حذف مؤسسة تحتوي على أقسام أو حسابات أو قاعات. قم بتجميدها بدلاً من ذلك.',
      });
    }

    await Organization.findByIdAndDelete(req.params.id);
    await clearCache('organizations');
    emitEntityChange(req, { entity: 'organizations', action: 'deleted', id: req.params.id });

    await logAudit({
      req,
      action: 'ORGANIZATION_DELETED',
      entityType: 'Organization',
      entityId: req.params.id,
      description: `تم حذف المؤسسة الفارغة: ${existing.name}`,
      changes: { before: existing },
    });

    res.status(200).json({ success: true, message: 'تم حذف المؤسسة بنجاح' });
  } catch (error) {
    next(error);
  }
};
