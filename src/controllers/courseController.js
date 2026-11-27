import { Course } from '../models/Course.js';
import { Stage } from '../models/Stage.js';
import { clearCache } from '../middlewares/cache.js';
import { emitEntityChange } from '../utils/realtime.js';
import { getOrgFilter, resolveTargetOrgId } from '../utils/tenantScope.js';

export const getCourses = async (req, res, next) => {
  try {
    const { department, stageId } = req.query;
    const filter = { ...getOrgFilter(req) };
    if (req.user?.role === 'COORDINATOR') {
      filter.department = req.user.department;
    } else if (department) {
      filter.department = department;
    }
    if (stageId) filter.stage = stageId;

    const courses = await Course.find(filter)
      .populate('stage', 'name stageNumber section')
      .populate('assignedDoctor', 'fullName email')
      .sort({ code: 1 })
      .lean();

    res.status(200).json({ success: true, count: courses.length, data: courses });
  } catch (error) {
    next(error);
  }
};

const pickCourseFields = (body = {}) => {
  const allowed = {};
  for (const key of ['name', 'code', 'department', 'creditHours', 'type', 'stage', 'assignedDoctor']) {
    if (body[key] !== undefined) allowed[key] = body[key];
  }
  return allowed;
};

export const createCourse = async (req, res, next) => {
  try {
    const payload = pickCourseFields(req.body);
    if (req.user?.role === 'COORDINATOR') {
      payload.department = req.user.department;
      if (payload.stage) {
        const targetStage = await Stage.findById(payload.stage).select('department').lean();
        if (!targetStage || targetStage.department !== req.user.department) {
          return res.status(403).json({
            success: false,
            message: 'لا يمكنك ربط مادة بشعبة تابعة لقسم آخر',
          });
        }
      }
    }

    const orgId = resolveTargetOrgId(req);
    if (orgId) payload.organization = orgId;
    const created = await Course.create(payload);
    const course = await Course.findById(created._id)
      .populate('stage', 'name stageNumber section')
      .populate('assignedDoctor', 'fullName email')
      .lean();
    await clearCache('courses');
    emitEntityChange(req, {
      entity: 'courses',
      action: 'created',
      department: course.department,
      data: course,
    });
    res.status(201).json({ success: true, data: course, message: 'تم إضافة المادة الدراسية بنجاح' });
  } catch (error) {
    next(error);
  }
};

export const updateCourse = async (req, res, next) => {
  try {
    const existing = await Course.findById(req.params.id).select('department').lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: 'المادة غير موجودة' });
    }
    if (req.user?.role === 'COORDINATOR' && existing.department !== req.user.department) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لتعديل مادة قسم آخر' });
    }

    const payload = pickCourseFields(req.body);
    if (req.user?.role === 'COORDINATOR') {
      payload.department = req.user.department;
      if (payload.stage) {
        const targetStage = await Stage.findById(payload.stage).select('department').lean();
        if (!targetStage || targetStage.department !== req.user.department) {
          return res.status(403).json({
            success: false,
            message: 'لا يمكنك نقل مادة إلى شعبة تابعة لقسم آخر',
          });
        }
      }
    }

    const course = await Course.findByIdAndUpdate(
      req.params.id,
      { $set: payload },
      {
        returnDocument: 'after',
        runValidators: true,
      }
    )
      .populate('stage', 'name stageNumber section')
      .populate('assignedDoctor', 'fullName email')
      .lean();

    await clearCache('courses');
    emitEntityChange(req, {
      entity: 'courses',
      action: 'updated',
      department: course.department,
      data: course,
    });
    res.status(200).json({ success: true, data: course, message: 'تم تعديل المادة بنجاح' });
  } catch (error) {
    next(error);
  }
};

export const deleteCourse = async (req, res, next) => {
  try {
    const existing = await Course.findById(req.params.id).select('department').lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: 'المادة غير موجودة' });
    }
    if (req.user?.role === 'COORDINATOR' && existing.department !== req.user.department) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لحذف مادة قسم آخر' });
    }

    await Course.findByIdAndDelete(req.params.id);
    await clearCache('courses');
    emitEntityChange(req, {
      entity: 'courses',
      action: 'deleted',
      department: existing.department,
      id: req.params.id,
    });
    res.status(200).json({ success: true, message: 'تم حذف المادة بنجاح' });
  } catch (error) {
    next(error);
  }
};
