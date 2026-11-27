import { Department } from '../models/Department.js';
import { User } from '../models/User.js';
import { Stage } from '../models/Stage.js';
import { Course } from '../models/Course.js';
import { Timetable } from '../models/Timetable.js';
import { clearCache } from '../middlewares/cache.js';
import { emitEntityChange } from '../utils/realtime.js';
import { logAudit } from '../services/auditService.js';
import { getOrgFilter, resolveTargetOrgId, canAccessOrganization, isSuperAdmin } from '../utils/tenantScope.js';

const buildTenantStatsMap = async (departmentNames, orgFilter = {}) => {
  if (!departmentNames.length) return new Map();

  const [usersAgg, stagesAgg, coursesAgg, timetablesAgg] = await Promise.all([
    User.aggregate([
      { $match: { ...orgFilter, department: { $in: departmentNames }, isActive: true } },
      {
        $group: {
          _id: { department: '$department', role: '$role' },
          count: { $sum: 1 },
        },
      },
    ]),
    Stage.aggregate([
      { $match: { ...orgFilter, department: { $in: departmentNames } } },
      { $group: { _id: '$department', count: { $sum: 1 } } },
    ]),
    Course.aggregate([
      { $match: { ...orgFilter, department: { $in: departmentNames } } },
      { $group: { _id: '$department', count: { $sum: 1 } } },
    ]),
    Timetable.aggregate([
      { $match: { ...orgFilter, department: { $in: departmentNames } } },
      {
        $group: {
          _id: { department: '$department', status: '$status' },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const map = new Map();
  const ensure = (dept) => {
    if (!map.has(dept)) {
      map.set(dept, {
        coordinatorsCount: 0,
        doctorsCount: 0,
        stagesCount: 0,
        coursesCount: 0,
        publishedTimetables: 0,
        draftTimetables: 0,
      });
    }
    return map.get(dept);
  };

  for (const row of usersAgg) {
    const entry = ensure(row._id.department);
    if (row._id.role === 'COORDINATOR') entry.coordinatorsCount = row.count;
    if (row._id.role === 'DOCTOR') entry.doctorsCount = row.count;
  }
  for (const row of stagesAgg) ensure(row._id).stagesCount = row.count;
  for (const row of coursesAgg) ensure(row._id).coursesCount = row.count;
  for (const row of timetablesAgg) {
    const entry = ensure(row._id.department);
    if (row._id.status === 'PUBLISHED') entry.publishedTimetables = row.count;
    if (row._id.status === 'DRAFT') entry.draftTimetables = row.count;
  }

  return map;
};

// @desc Get all departments (with SaaS tenant health stats for Admin)
// @route GET /api/departments
// @access Private
export const getDepartments = async (req, res, next) => {
  try {
    const orgFilter = getOrgFilter(req);

    if (req.user?.role === 'COORDINATOR' && req.user.department) {
      const dept = await Department.findOne({
        name: req.user.department,
        ...orgFilter,
      }).lean();
      return res.status(200).json({
        success: true,
        count: dept ? 1 : 0,
        data: dept
          ? [dept]
          : [{ _id: req.user.department, name: req.user.department, organization: req.user.organization, isActive: true }],
      });
    }

    // اكتشاف ومزامنة أي أقسام مسجلة مسبقاً في الجداول أو الكادر أو الشُعب ضمن نطاق المؤسسة
    const [existingDepts, userDepts, stageDepts, timetableDepts] = await Promise.all([
      Department.find(orgFilter).sort({ name: 1 }).lean(),
      User.distinct('department', { ...orgFilter, department: { $nin: [null, ''] } }),
      Stage.distinct('department', { ...orgFilter, department: { $nin: [null, ''] } }),
      Timetable.distinct('department', { ...orgFilter, department: { $nin: [null, ''] } }),
    ]);

    const existingNames = new Set(existingDepts.map((d) => d.name));
    const discovered = [...new Set([...userDepts, ...stageDepts, ...timetableDepts])]
      .map((d) => String(d).trim())
      .filter((d) => d && !existingNames.has(d));

    const targetOrg = !isSuperAdmin(req.user) ? req.user?.organization : undefined;
    if (discovered.length > 0 && (targetOrg || isSuperAdmin(req.user))) {
      await Department.insertMany(
        discovered.map((name) => ({
          name,
          ...(targetOrg && { organization: targetOrg }),
          isActive: true,
        })),
        { ordered: false }
      ).catch(() => {});
    }

    const departments = discovered.length
      ? await Department.find(orgFilter).sort({ name: 1 }).lean()
      : existingDepts;

    const statsMap = await buildTenantStatsMap(
      departments.map((d) => d.name),
      orgFilter
    );
    const enriched = departments.map((dept) => ({
      ...dept,
      stats: statsMap.get(dept.name) || {
        coordinatorsCount: 0,
        doctorsCount: 0,
        stagesCount: 0,
        coursesCount: 0,
        publishedTimetables: 0,
        draftTimetables: 0,
      },
    }));

    res.status(200).json({
      success: true,
      count: enriched.length,
      data: enriched,
    });
  } catch (error) {
    next(error);
  }
};

// @desc Create new SaaS department tenant
// @route POST /api/departments
// @access Private (ADMIN)
export const createDepartment = async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) {
      return res.status(400).json({ success: false, message: 'يرجى إدخال اسم القسم العلمي' });
    }

    const orgId = resolveTargetOrgId(req);
    const dup = await Department.findOne({
      name,
      ...(orgId ? { organization: orgId } : {}),
    }).lean();
    if (dup) {
      return res.status(400).json({ success: false, message: 'هذا القسم مسجل مسبقاً في هذه المؤسسة' });
    }

    const created = await Department.create({
      name,
      ...(orgId && { organization: orgId }),
      code: String(req.body?.code || '').trim().toUpperCase(),
      branch: String(req.body?.branch || '').trim(),
      description: String(req.body?.description || '').trim(),
      isActive: req.body?.isActive !== undefined ? Boolean(req.body.isActive) : true,
    });

    const statsMap = await buildTenantStatsMap([created.name], orgId ? { organization: orgId } : {});
    const payload = {
      ...created.toObject(),
      stats: statsMap.get(created.name) || {
        coordinatorsCount: 0,
        doctorsCount: 0,
        stagesCount: 0,
        coursesCount: 0,
        publishedTimetables: 0,
        draftTimetables: 0,
      },
    };

    await clearCache('departments');
    emitEntityChange(req, { entity: 'departments', action: 'created', data: payload });

    await logAudit({
      req,
      action: 'DEPARTMENT_CREATED',
      entityType: 'Department',
      entityId: created._id,
      description: `تم إنشاء كيان قسم علمي جديد: ${created.name}`,
      changes: { after: payload },
    });

    res.status(201).json({
      success: true,
      data: payload,
      message: 'تم إنشاء القسم العلمي بنجاح',
    });
  } catch (error) {
    next(error);
  }
};

// @desc Update department tenant (syncs name safely across collections if renamed)
// @route PUT /api/departments/:id
// @access Private (ADMIN)
export const updateDepartment = async (req, res, next) => {
  try {
    const existing = await Department.findById(req.params.id).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: 'القسم غير موجود' });
    }
    if (!canAccessOrganization(req, existing.organization)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لتعديل قسم تابع لمؤسسة أخرى' });
    }

    const nextName =
      req.body?.name !== undefined ? String(req.body.name).trim() : existing.name;
    if (!nextName) {
      return res.status(400).json({ success: false, message: 'اسم القسم لا يمكن أن يكون فارغاً' });
    }

    if (nextName !== existing.name) {
      const conflict = await Department.findOne({
        name: nextName,
        ...(existing.organization && { organization: existing.organization }),
        _id: { $ne: existing._id },
      }).lean();
      if (conflict) {
        return res.status(400).json({ success: false, message: 'يوجد قسم آخر بنفس هذا الاسم' });
      }
    }

    const update = {
      name: nextName,
      ...(req.body?.code !== undefined && { code: String(req.body.code).trim().toUpperCase() }),
      ...(req.body?.branch !== undefined && { branch: String(req.body.branch).trim() }),
      ...(req.body?.description !== undefined && { description: String(req.body.description).trim() }),
      ...(req.body?.isActive !== undefined && { isActive: Boolean(req.body.isActive) }),
    };

    const updated = await Department.findByIdAndUpdate(
      req.params.id,
      { $set: update },
      { returnDocument: 'after', runValidators: true }
    ).lean();

    if (nextName !== existing.name) {
      await Promise.all([
        User.updateMany({ department: existing.name }, { $set: { department: nextName } }),
        Stage.updateMany({ department: existing.name }, { $set: { department: nextName } }),
        Course.updateMany({ department: existing.name }, { $set: { department: nextName } }),
        Timetable.updateMany({ department: existing.name }, { $set: { department: nextName } }),
      ]);
      await Promise.all([
        clearCache('stages'),
        clearCache('courses'),
        clearCache('timetables'),
      ]);
    }

    const statsMap = await buildTenantStatsMap([updated.name]);
    const payload = {
      ...updated,
      stats: statsMap.get(updated.name),
    };

    await clearCache('departments');
    emitEntityChange(req, { entity: 'departments', action: 'updated', data: payload });

    await logAudit({
      req,
      action: 'DEPARTMENT_UPDATED',
      entityType: 'Department',
      entityId: updated._id,
      description: `تم تحديث بيانات القسم العلمي: ${updated.name}`,
      changes: { before: existing, after: updated },
    });

    res.status(200).json({
      success: true,
      data: payload,
      message: 'تم تحديث بيانات القسم بنجاح',
    });
  } catch (error) {
    next(error);
  }
};

// @desc Delete empty department tenant
// @route DELETE /api/departments/:id
// @access Private (ADMIN)
export const deleteDepartment = async (req, res, next) => {
  try {
    const existing = await Department.findById(req.params.id).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: 'القسم غير موجود' });
    }
    if (!canAccessOrganization(req, existing.organization)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لحذف قسم تابع لمؤسسة أخرى' });
    }

    const [usersCount, stagesCount, coursesCount, timetablesCount] = await Promise.all([
      User.countDocuments({ department: existing.name }),
      Stage.countDocuments({ department: existing.name }),
      Course.countDocuments({ department: existing.name }),
      Timetable.countDocuments({ department: existing.name }),
    ]);

    const totalLinked = usersCount + stagesCount + coursesCount + timetablesCount;
    if (totalLinked > 0) {
      return res.status(409).json({
        success: false,
        message: `لا يمكن حذف القسم لوجود بيانات مرتبطة به (${usersCount} كادر، ${stagesCount} شُعب، ${coursesCount} مواد، ${timetablesCount} جداول). يمكنك تعطيله بدلاً من الحذف.`,
      });
    }

    await Department.findByIdAndDelete(req.params.id);
    await clearCache('departments');
    emitEntityChange(req, { entity: 'departments', action: 'deleted', id: req.params.id });

    await logAudit({
      req,
      action: 'DEPARTMENT_DELETED',
      entityType: 'Department',
      entityId: req.params.id,
      description: `تم حذف القسم العلمي الفارغ: ${existing.name}`,
      changes: { before: existing },
    });

    res.status(200).json({
      success: true,
      message: 'تم حذف القسم العلمي بنجاح',
    });
  } catch (error) {
    next(error);
  }
};
