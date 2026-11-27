import { AcademicSetting } from '../models/AcademicSetting.js';
import { clearCache } from '../middlewares/cache.js';
import { logAudit } from '../services/auditService.js';
import { emitSocketEvent } from '../utils/realtime.js';

export const getSettings = async (req, res, next) => {
  try {
    let settings = await AcademicSetting.findOne({ key: 'GLOBAL_ACADEMIC_SETTINGS' }).lean();
    if (!settings) {
      settings = await AcademicSetting.create({ key: 'GLOBAL_ACADEMIC_SETTINGS' });
    }
    res.status(200).json({ success: true, data: settings });
  } catch (error) {
    next(error);
  }
};

export const updateSettings = async (req, res, next) => {
  try {
    const { universityName, academicYear, defaultSemester, workingDays, timeSlots, periods } =
      req.body;
    const update = {};
    if (universityName !== undefined) update.universityName = universityName;
    if (academicYear !== undefined) update.academicYear = academicYear;
    if (defaultSemester !== undefined) update.defaultSemester = defaultSemester;
    if (Array.isArray(workingDays) && workingDays.length > 0) update.workingDays = workingDays;

    if (Array.isArray(periods) && periods.length > 0) {
      update.periods = periods;
      // مزامنة الفترات النشطة تلقائياً مع قوائم التوقيت لفاحص التعارض ومحرك التوليد
      const activeWindows = periods
        .filter((p) => !p.isPaused && p.startTime && p.endTime)
        .map((p) => `${p.startTime}-${p.endTime}`);
      if (activeWindows.length > 0) {
        update.timeSlots = activeWindows;
      }
    } else if (Array.isArray(timeSlots) && timeSlots.length > 0) {
      update.timeSlots = timeSlots;
    }

    const settings = await AcademicSetting.findOneAndUpdate(
      { key: 'GLOBAL_ACADEMIC_SETTINGS' },
      { $set: update },
      { upsert: true, returnDocument: 'after', runValidators: true }
    ).lean();

    await clearCache('settings');

    emitSocketEvent(req, 'timetable_updated', {
      action: 'SETTINGS_UPDATED',
      settings,
      message: 'تم تحديث هيكل الفترات والأيام الدراسية',
    });

    await logAudit({
      req,
      action: 'SETTINGS_UPDATED',
      entityType: 'System',
      entityId: settings._id,
      description: 'تم تحديث إعدادات الدوام الرسمي وهيكل الفترات الزمنية',
      changes: update,
    });

    res.status(200).json({
      success: true,
      data: settings,
      message: 'تم حفظ ومزامنة إعدادات الجدول والأوقات بنجاح',
    });
  } catch (error) {
    next(error);
  }
};
