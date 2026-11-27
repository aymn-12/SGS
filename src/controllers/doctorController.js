import { User } from '../models/User.js';
import { DoctorAvailability } from '../models/DoctorAvailability.js';
import { Timetable } from '../models/Timetable.js';
import { Course } from '../models/Course.js';
import { AcademicSetting } from '../models/AcademicSetting.js';
import { emitSocketEvent } from '../utils/realtime.js';
import { getOrgFilter } from '../utils/tenantScope.js';

const DEFAULT_DAYS = [0, 1, 2, 3, 4];
const DEFAULT_SLOTS = ['08:30-09:30', '09:30-10:30', '10:30-11:30', '11:30-12:30', '12:30-13:30', '13:30-14:30'];

const getAvailabilityPolicyMeta = async (doctorId, semester) => {
  const [settings, courses, hasPublished] = await Promise.all([
    AcademicSetting.findOne({ key: 'GLOBAL_ACADEMIC_SETTINGS' })
      .select('workingDays timeSlots periods')
      .lean(),
    Course.find({ assignedDoctor: doctorId }).select('creditHours').lean(),
    semester
      ? Timetable.exists({ semester, status: 'PUBLISHED', 'slots.doctor': doctorId })
      : null,
  ]);

  const workingDays = settings?.workingDays?.length ? settings.workingDays : DEFAULT_DAYS;
  const activePeriods = (settings?.periods || [])
    .filter((p) => !p.isPaused && p.startTime && p.endTime)
    .map((p) => `${p.startTime}-${p.endTime}`);
  const timeSlots = activePeriods.length
    ? activePeriods
    : settings?.timeSlots?.length
      ? settings.timeSlots
      : DEFAULT_SLOTS;

  const totalSlots = workingDays.length * timeSlots.length;
  const assignedHours = courses.reduce((sum, c) => sum + (Number(c.creditHours) || 0), 0);
  const minRequiredAvailable = Math.min(
    totalSlots,
    Math.max(Math.ceil(totalSlots * 0.5), assignedHours > 0 ? assignedHours + 2 : 0)
  );

  return {
    workingDays,
    timeSlots,
    totalSlots,
    assignedHours,
    minRequiredAvailable,
    isLockedForDoctor: Boolean(hasPublished),
  };
};

// @desc Get all doctors in department
export const getDoctors = async (req, res, next) => {
  try {
    const { department, includeInactive } = req.query;
    const filter = { role: 'DOCTOR', ...getOrgFilter(req) };
    if (includeInactive !== 'true') {
      filter.isActive = true;
    }
    if (req.user?.role === 'COORDINATOR') {
      filter.department = req.user.department;
    } else if (department) {
      filter.department = department;
    }

    const doctors = await User.find(filter).select('-password').sort({ createdAt: -1 }).lean();
    res.status(200).json({ success: true, count: doctors.length, data: doctors });
  } catch (error) {
    next(error);
  }
};

// @desc Set / Update doctor weekly availability
export const setAvailability = async (req, res, next) => {
  try {
    const doctorId = req.user.role === 'DOCTOR' ? req.user._id : req.body.doctorId;
    const { semester, availability } = req.body;

    if (!semester || !Array.isArray(availability)) {
      return res.status(400).json({
        success: false,
        message: 'يرجى تزويد الفصل الدراسي ومصفوفة التفرغ',
      });
    }

    if (req.user.role === 'COORDINATOR') {
      const targetDoc = await User.findById(doctorId).select('department role').lean();
      if (!targetDoc || targetDoc.department !== req.user.department) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية لتعديل تفرغ أستاذ في قسم آخر',
        });
      }
    }

    const policy = await getAvailabilityPolicyMeta(doctorId, semester);

    if (req.user.role === 'DOCTOR' && policy.isLockedForDoctor) {
      return res.status(403).json({
        success: false,
        message: 'لا يمكن تعديل أوقات التفرغ بعد اعتماد ونشر الجدول الرسمي، يرجى مراجعة مقرّر القسم',
      });
    }

    const isSlotUnavailable = (day, slot) => {
      const match = availability.find((item) => item.dayOfWeek === day && item.timeSlot === slot);
      return match ? match.isAvailable === false : false;
    };

    let unavailableCount = 0;
    for (const day of policy.workingDays) {
      for (const slot of policy.timeSlots) {
        if (isSlotUnavailable(day, slot)) {
          unavailableCount += 1;
        }
      }
    }

    const availableCount = policy.totalSlots - unavailableCount;
    if (availableCount < policy.minRequiredAvailable) {
      return res.status(400).json({
        success: false,
        message: `يجب إبقاء ${policy.minRequiredAvailable} فترة متاحة على الأقل (المتاح حالياً ${availableCount} من أصل ${policy.totalSlots}${policy.assignedHours > 0 ? ` لتغطية نصابك البالغ ${policy.assignedHours} ساعة` : ''})`,
      });
    }

    const docAvail = await DoctorAvailability.findOneAndUpdate(
      { doctor: doctorId, semester },
      { availability },
      { returnDocument: 'after', upsert: true }
    ).lean();

    const meta = {
      totalSlots: policy.totalSlots,
      assignedHours: policy.assignedHours,
      minRequiredAvailable: policy.minRequiredAvailable,
      isLockedForDoctor: policy.isLockedForDoctor,
    };

    emitSocketEvent(req, 'availability_updated', {
      doctorId: String(doctorId),
      semester,
      availability: docAvail?.availability || [],
      meta,
    });

    res.status(200).json({
      success: true,
      data: docAvail,
      meta,
      message: 'تم حفظ تفضيلات التفرغ بنجاح',
    });
  } catch (error) {
    next(error);
  }
};

// @desc Get doctor availability
export const getAvailability = async (req, res, next) => {
  try {
    const doctorId = req.user.role === 'DOCTOR' ? req.user._id : req.params.doctorId || req.user._id;
    const { semester } = req.query;

    if (req.user.role === 'COORDINATOR') {
      const targetDoc = await User.findById(doctorId).select('department').lean();
      if (!targetDoc || targetDoc.department !== req.user.department) {
        return res.status(403).json({
          success: false,
          message: 'ليس لديك صلاحية لعرض تفرغ أستاذ في قسم آخر',
        });
      }
    }

    const [docAvail, policy] = await Promise.all([
      DoctorAvailability.findOne({
        doctor: doctorId,
        ...(semester && { semester }),
      }).lean(),
      getAvailabilityPolicyMeta(doctorId, semester),
    ]);

    res.status(200).json({
      success: true,
      data: docAvail ? docAvail.availability : [],
      meta: {
        totalSlots: policy.totalSlots,
        assignedHours: policy.assignedHours,
        minRequiredAvailable: policy.minRequiredAvailable,
        isLockedForDoctor: policy.isLockedForDoctor,
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc Get Doctor Personal Timetable
export const getMySchedule = async (req, res, next) => {
  try {
    const doctorId = req.user._id;
    const { semester } = req.query;

    const filter = { status: 'PUBLISHED' };
    if (semester) filter.semester = semester;

    const timetables = await Timetable.find(filter)
      .populate('slots.course', 'name code type creditHours')
      .populate('slots.room', 'roomNumber building roomType capacity')
      .populate('slots.stage', 'name stageNumber section branch shift')
      .lean();

    // Filter only slots that belong to this doctor
    const mySlots = [];
    for (const tt of timetables) {
      for (const slot of tt.slots) {
        if (slot.doctor.toString() === doctorId.toString()) {
          mySlots.push({
            timetableId: tt._id,
            department: tt.department,
            branch: tt.branch,
            academicYear: tt.academicYear,
            effectiveFrom: tt.effectiveFrom,
            semester: tt.semester,
            ...slot,
          });
        }
      }
    }

    res.status(200).json({
      success: true,
      count: mySlots.length,
      data: mySlots,
    });
  } catch (error) {
    next(error);
  }
};
