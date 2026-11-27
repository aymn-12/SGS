import { Stage } from '../models/Stage.js';
import { clearCache } from '../middlewares/cache.js';
import { emitEntityChange } from '../utils/realtime.js';
import { getOrgFilter, resolveTargetOrgId, canAccessOrganization } from '../utils/tenantScope.js';

export const getStages = async (req, res, next) => {
  try {
    const { department } = req.query;
    const filter = { ...getOrgFilter(req) };
    if (req.user?.role === 'COORDINATOR') {
      filter.department = req.user.department;
    } else if (department) {
      filter.department = department;
    }
    const stages = await Stage.find(filter).sort({ stageNumber: 1, section: 1 }).lean();
    res.status(200).json({ success: true, count: stages.length, data: stages });
  } catch (error) {
    next(error);
  }
};

const pickStageFields = (body = {}) => {
  const allowed = {};
  for (const key of ['name', 'stageNumber', 'section', 'branch', 'department', 'studentCount', 'shift']) {
    if (body[key] !== undefined) allowed[key] = body[key];
  }
  return allowed;
};

export const createStage = async (req, res, next) => {
  try {
    const payload = pickStageFields(req.body);
    if (req.user?.role === 'COORDINATOR') {
      payload.department = req.user.department;
    }
    const orgId = resolveTargetOrgId(req);
    if (orgId) payload.organization = orgId;
    const stage = await Stage.create(payload);
    await clearCache('stages');
    emitEntityChange(req, {
      entity: 'stages',
      action: 'created',
      department: stage.department,
      data: stage,
    });
    res.status(201).json({ success: true, data: stage, message: 'تم إضافة المرحلة بنجاح' });
  } catch (error) {
    next(error);
  }
};

export const updateStage = async (req, res, next) => {
  try {
    const existing = await Stage.findById(req.params.id).select('department').lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: 'المرحلة غير موجودة' });
    }
    if (req.user?.role === 'COORDINATOR' && existing.department !== req.user.department) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لتعديل شُعب قسم آخر' });
    }

    const payload = pickStageFields(req.body);
    if (req.user?.role === 'COORDINATOR') {
      payload.department = req.user.department;
    }

    const stage = await Stage.findByIdAndUpdate(
      req.params.id,
      { $set: payload },
      {
        returnDocument: 'after',
        runValidators: true,
      }
    ).lean();

    await clearCache('stages');
    emitEntityChange(req, {
      entity: 'stages',
      action: 'updated',
      department: stage.department,
      data: stage,
    });
    res.status(200).json({ success: true, data: stage, message: 'تم تحديث المرحلة بنجاح' });
  } catch (error) {
    next(error);
  }
};

export const deleteStage = async (req, res, next) => {
  try {
    const existing = await Stage.findById(req.params.id).select('department').lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: 'المرحلة غير موجودة' });
    }
    if (req.user?.role === 'COORDINATOR' && existing.department !== req.user.department) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لحذف شُعب قسم آخر' });
    }

    await Stage.findByIdAndDelete(req.params.id);
    await clearCache('stages');
    emitEntityChange(req, {
      entity: 'stages',
      action: 'deleted',
      department: existing.department,
      id: req.params.id,
    });
    res.status(200).json({ success: true, message: 'تم حذف المرحلة بنجاح' });
  } catch (error) {
    next(error);
  }
};
