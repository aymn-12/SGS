import { AcademicSetting } from '../models/AcademicSetting.js';
import { Room } from '../models/Room.js';
import { Stage } from '../models/Stage.js';
import { Course } from '../models/Course.js';
import { User } from '../models/User.js';
import { DoctorAvailability } from '../models/DoctorAvailability.js';
import { Timetable } from '../models/Timetable.js';

const DEFAULT_WORKING_DAYS = [0, 1, 2, 3, 4];
const DEFAULT_TIME_SLOTS = ['08:30-10:10', '10:20-12:00', '12:10-13:50'];

const formatStageLabel = (stage) => {
  if (!stage) return 'الشعبة';
  return stage.section ? `${stage.name} (${stage.section})` : stage.name;
};

/**
 * تقييم جاهزية بيانات القسم لتوليد الجدول الأسبوعي، وإرجاع موانع وتحذيرات
 * موجهة للمستخدم بلغة عملية واضحة وخطوات متسلسلة من التهيئة حتى البناء.
 */
export const evaluateDepartmentReadiness = async ({
  organizationId = null,
  department = '',
  semester = '',
  academicYear = '',
  viewerRole = 'COORDINATOR',
}) => {
  const orgScope = organizationId ? { organization: organizationId } : {};
  const isCoordinator = viewerRole === 'COORDINATOR';

  const settings = await AcademicSetting.findOne({ key: 'GLOBAL_ACADEMIC_SETTINGS' })
    .select('workingDays timeSlots periods defaultSemester academicYear')
    .lean();

  const resolvedSemester = semester || settings?.defaultSemester || 'Fall-2026';
  const resolvedAcademicYear = academicYear || settings?.academicYear || '2026-2027';

  const workingDays = Array.isArray(settings?.workingDays) && settings.workingDays.length > 0
    ? settings.workingDays
    : DEFAULT_WORKING_DAYS;

  const activePeriods = (settings?.periods || [])
    .filter((p) => !p.isPaused && p.startTime && p.endTime)
    .map((p) => `${p.startTime}-${p.endTime}`);

  const activeTimeSlots = activePeriods.length > 0
    ? activePeriods
    : Array.isArray(settings?.timeSlots) && settings.timeSlots.length > 0
      ? settings.timeSlots
      : DEFAULT_TIME_SLOTS;

  const weeklyCapacity = workingDays.length * activeTimeSlots.length;

  const [rooms, stages, doctors, existingTimetable] = await Promise.all([
    Room.find({ ...orgScope, isAvailable: true }).select('roomNumber capacity roomType').lean(),
    department
      ? Stage.find({ ...orgScope, department }).select('name section studentCount shift').lean()
      : Promise.resolve([]),
    department
      ? User.find({ ...orgScope, role: 'DOCTOR', department })
          .select('fullName isActive')
          .lean()
      : Promise.resolve([]),
    department
      ? Timetable.findOne({
          ...orgScope,
          department,
          semester: resolvedSemester,
          academicYear: resolvedAcademicYear,
        })
          .select('status slots')
          .lean()
      : Promise.resolve(null),
  ]);

  const stageIds = stages.map((s) => s._id);
  const courses = stageIds.length > 0
    ? await Course.find({ stage: { $in: stageIds } })
        .select('name type creditHours stage assignedDoctor')
        .lean()
    : [];

  const doctorIds = doctors.map((d) => d._id);
  const availabilities = doctorIds.length > 0
    ? await DoctorAvailability.find({
        doctor: { $in: doctorIds },
        semester: resolvedSemester,
      })
        .select('doctor availability')
        .lean()
    : [];

  const blockers = [];
  const warnings = [];

  const pushBlocker = (stepId, message, actionLabel = '', actionHref = null) => {
    blockers.push({ stepId, severity: 'blocker', message, actionLabel, actionHref });
  };

  const pushWarning = (stepId, message, actionLabel = '', actionHref = null) => {
    warnings.push({ stepId, severity: 'warning', message, actionLabel, actionHref });
  };

  // خرائط مساعدة سريعة
  const stageMap = new Map(stages.map((s) => [String(s._id), s]));
  const doctorMap = new Map(doctors.map((d) => [String(d._id), d]));
  const availMap = new Map(availabilities.map((a) => [String(a.doctor), a.availability || []]));
  const activeDoctors = doctors.filter((d) => d.isActive !== false);

  const labs = rooms.filter((r) => r.roomType === 'LAB');
  const maxAnyRoomCapacity = rooms.reduce((max, r) => Math.max(max, r.capacity || 0), 0);
  const maxLabCapacity = labs.reduce((max, r) => Math.max(max, r.capacity || 0), 0);

  // -------------------------------------------------------------------------
  // الخطوة 1: جاهزية القاعات والدوام (مسؤولية مدير المؤسسة)
  // -------------------------------------------------------------------------
  let infraStatus = 'completed';
  let infraSubtitle = `تتوفر ${rooms.length} قاعة ومختبر متاح وفق جدول الدوام المعتمد`;

  if (workingDays.length === 0 || activeTimeSlots.length === 0) {
    infraStatus = 'blocked';
    infraSubtitle = 'أوقات وأيام الدوام الرسمي غير مكتملة بعد';
    pushBlocker(
      'infrastructure',
      'أيام العمل أو الفترات الدراسية غير مهيّأة بعد؛ يُرجى التنسيق مع مدير المؤسسة لإكمالها قبل بناء الجدول.',
      isCoordinator ? '' : 'مراجعة إعدادات الدوام',
      isCoordinator ? null : '/admin/settings'
    );
  } else if (rooms.length === 0) {
    infraStatus = 'blocked';
    infraSubtitle = 'لا توجد قاعات أو مختبرات مفعّلة في المؤسسة';
    pushBlocker(
      'infrastructure',
      'لا تتوفر قاعات دراسية متاحة حالياً في المؤسسة؛ يُرجى التواصل مع مدير المؤسسة لإضافة القاعات وتفعيلها.',
      isCoordinator ? '' : 'إضافة القاعات والمختبرات',
      isCoordinator ? null : '/admin/rooms'
    );
  } else if (labs.length === 0) {
    const hasPracticalCourses = courses.some((c) => c.type === 'PRACTICAL');
    if (!hasPracticalCourses) {
      infraStatus = 'warning';
      infraSubtitle = `تتوفر ${rooms.length} قاعة نظرية ولا توجد مختبرات مفعّلة بعد`;
      pushWarning(
        'infrastructure',
        'لا توجد مختبرات مفعّلة حالياً في المؤسسة؛ لن يسبّب ذلك مشكلة ما لم تُضف مواد عملية للقسم.',
        isCoordinator ? '' : 'إدارة القاعات',
        isCoordinator ? null : '/admin/rooms'
      );
    }
  }

  // -------------------------------------------------------------------------
  // الخطوة 2: المراحل والشُعب الدراسية
  // -------------------------------------------------------------------------
  let stagesStatus = 'completed';
  let stagesSubtitle = `تم تسجيل ${stages.length} مرحلة وشعبة دراسية`;

  if (!department) {
    stagesStatus = 'blocked';
    stagesSubtitle = 'لم يُحدّد القسم العلمي بعد';
    pushBlocker(
      'stages',
      'يرجى تحديد القسم العلمي أولاً للتحقق من الشُعب والمواد الخاصة به.',
      'إدارة الشُعب',
      '/coordinator/stages'
    );
  } else if (stages.length === 0) {
    stagesStatus = 'blocked';
    stagesSubtitle = 'لم تُضف أي مرحلة أو شعبة للقسم بعد';
    pushBlocker(
      'stages',
      'ابدأ بإضافة المراحل والشُعب الدراسية لقسمك مع تحديد أعداد الطلبة في كل شعبة.',
      'إضافة الشُعب الآن',
      '/coordinator/stages'
    );
  } else {
    const stageHoursMap = new Map();
    for (const c of courses) {
      const sId = String(c.stage);
      stageHoursMap.set(sId, (stageHoursMap.get(sId) || 0) + (Number(c.creditHours) || 0));
    }

    for (const st of stages) {
      const label = formatStageLabel(st);
      const count = Number(st.studentCount) || 0;
      const stageHours = stageHoursMap.get(String(st._id)) || 0;

      if (rooms.length > 0 && count > maxAnyRoomCapacity) {
        if (stageStatusAllowsWarningOnly(stageHours)) {
          if (stagesStatus === 'completed') stagesStatus = 'warning';
          pushWarning(
            'stages',
            `عدد طلبة ${label} (${count} طالب) يفوق سعة أكبر قاعة متاحة حالياً (${maxAnyRoomCapacity} طالب)؛ يُنصح بمراجعة العدد أو تقسيم الشعبة قبل إضافة المواد.`,
            'مراجعة الشُعب',
            '/coordinator/stages'
          );
        }
      }

      if (weeklyCapacity > 0 && stageHours > weeklyCapacity) {
        stagesStatus = 'blocked';
        stagesSubtitle = `ساعات ${label} تتجاوز أوقات الدوام المتاحة`;
        pushBlocker(
          'stages',
          `مجموع الساعات المقررة لـ ${label} (${stageHours} ساعات أسبوعياً) يفوق فترات الدوام المتاحة في الأسبوع (${weeklyCapacity} فترة)؛ يُرجى تخفيف الساعات أو تقسيمها.`,
          'مراجعة المواد والشُعب',
          '/coordinator/courses'
        );
      } else if (weeklyCapacity > 0 && stageHours >= Math.ceil(weeklyCapacity * 0.85)) {
        if (stagesStatus === 'completed') stagesStatus = 'warning';
        pushWarning(
          'stages',
          `جدول ${label} مزدحم جداً (${stageHours} من أصل ${weeklyCapacity} فترة أسبوعياً)، ما قد يقلّص خيارات توزيع المحاضرات.`
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // الخطوة 3: أساتذة القسم وتفرغهم
  // -------------------------------------------------------------------------
  let doctorsStatus = 'completed';
  let doctorsSubtitle = `${activeDoctors.length} أستاذ نشط في القسم`;

  const doctorHoursMap = new Map();
  for (const c of courses) {
    if (c.assignedDoctor) {
      const dId = String(c.assignedDoctor);
      doctorHoursMap.set(dId, (doctorHoursMap.get(dId) || 0) + (Number(c.creditHours) || 0));
    }
  }

  if (department && activeDoctors.length === 0) {
    doctorsStatus = 'blocked';
    doctorsSubtitle = 'لا يوجد أساتذة نشطون في القسم حالياً';
    pushBlocker(
      'doctors',
      'لا يوجد أساتذة نشطون في قسمك بعد؛ أضف الكادر التدريسي أو فعّل حساباتهم لتتمكن من إسناد المواد إليهم.',
      'إدارة أساتذة القسم',
      '/coordinator/doctors'
    );
  } else {
    let missingAvailCount = 0;

    for (const [dId, assignedHours] of doctorHoursMap.entries()) {
      const doc = doctorMap.get(dId);
      if (!doc) continue;

      if (doc.isActive === false) {
        doctorsStatus = 'blocked';
        doctorsSubtitle = `يوجد أستاذ معطّل مرتبط بمواد دراسية`;
        pushBlocker(
          'doctors',
          `حساب «${doc.fullName}» معطّل حالياً رغم ارتباطه بمواد في القسم؛ فعّل حسابه أو اسند مواده إلى أستاذ نشط.`,
          'مراجعة الأساتذة',
          '/coordinator/doctors'
        );
        continue;
      }

      const docAvail = availMap.get(dId);
      if (!docAvail) {
        missingAvailCount += 1;
        continue;
      }

      let unavailableCount = 0;
      for (const day of workingDays) {
        for (const slot of activeTimeSlots) {
          const entry = docAvail.find((item) => item.dayOfWeek === day && item.timeSlot === slot);
          if (entry && entry.isAvailable === false) {
            unavailableCount += 1;
          }
        }
      }

      const availableSlotsCount = Math.max(0, weeklyCapacity - unavailableCount);
      if (assignedHours > availableSlotsCount) {
        doctorsStatus = 'blocked';
        doctorsSubtitle = `أوقات التفرغ لدى بعض الأساتذة لا تكفي لنصابهم`;
        pushBlocker(
          'doctors',
          `الأوقات المتاحة لـ «${doc.fullName}» (${availableSlotsCount} فترة) أقل من مجموع ساعات المواد المسندة إليه (${assignedHours} ساعات)؛ افتح فترات إضافية له أو وزّع بعض مواده.`,
          'تعديل أوقات التفرغ',
          '/coordinator/doctors'
        );
      }
    }

    if (missingAvailCount > 0 && doctorsStatus !== 'blocked') {
      doctorsStatus = 'warning';
      doctorsSubtitle = `${activeDoctors.length} أستاذ نشط (${missingAvailCount} بانتظار مراجعة التفرغ)`;
      pushWarning(
        'doctors',
        missingAvailCount === 1
          ? 'يوجد أستاذ مسندة له مواد ولم تُسجّل أوقات اعتذاره بعد؛ سيُعامل كمتاح في جميع فترات الأسبوع مؤقتاً.'
          : `يوجد ${missingAvailCount} من الأساتذة لم تُسجّل أوقات اعتذارهم لهذا الفصل بعد؛ سيعتبرهم النظام متاحين في جميع الفترات مؤقتاً.`,
        'مراجعة التفرغ',
        '/coordinator/doctors'
      );
    }
  }

  // -------------------------------------------------------------------------
  // الخطوة 4: المواد الدراسية وملاءمة القاعات/المختبرات لها
  // -------------------------------------------------------------------------
  let coursesStatus = 'completed';
  let coursesSubtitle = `تم تجهيز ${courses.length} مادة دراسية وإسنادها بالكامل`;

  if (department && courses.length === 0) {
    coursesStatus = 'blocked';
    coursesSubtitle = 'لم تُضف مواد دراسية للقسم بعد';
    pushBlocker(
      'courses',
      'أضف المواد الدراسية لكل مرحلة وشعبة وحدد أستاذها وساعاتها الأسبوعية قبل بناء الجدول.',
      'إضافة المواد الآن',
      '/coordinator/courses'
    );
  } else if (courses.length > 0) {
    const unassignedCourses = courses.filter((c) => !c.assignedDoctor);
    if (unassignedCourses.length > 0) {
      coursesStatus = 'blocked';
      coursesSubtitle = `${unassignedCourses.length} مادة بانتظار تحديد الأستاذ`;
      const sampleNames = unassignedCourses
        .slice(0, 2)
        .map((c) => `«${c.name}»`)
        .join(' و ');
      const message =
        unassignedCourses.length === 1
          ? `لم يُحدد أستاذ لمادة ${sampleNames} بعد؛ اختر الأستاذ المكلّف بتدريسها ليتمكن النظام من جدولتها.`
          : `توجد ${unassignedCourses.length} مواد لم يُحدد لها أستاذ بعد (منها: ${sampleNames})؛ يرجى إكمال توزيع الأساتذة على جميع المواد.`;

      pushBlocker('courses', message, 'إسناد الأساتذة الآن', '/coordinator/courses');
    }

    if (rooms.length > 0) {
      const seenCapacityAlerts = new Set();
      for (const c of courses) {
        const st = stageMap.get(String(c.stage));
        if (!st) continue;
        const count = Number(st.studentCount) || 0;
        const stageLabel = formatStageLabel(st);

        if (c.type === 'PRACTICAL') {
          if (labs.length === 0) {
            const key = 'NO_LAB';
            if (!seenCapacityAlerts.has(key)) {
              seenCapacityAlerts.add(key);
              coursesStatus = 'blocked';
              coursesSubtitle = 'توجد مواد عملية بدون مختبر متاح';
              pushBlocker(
                'infrastructure',
                `المادة العملية «${c.name}» تحتاج إلى مختبر متاح، ولا تتوفر مختبرات مفعّلة حالياً في المؤسسة؛ يُرجى مراجعة مدير المؤسسة.`,
                isCoordinator ? '' : 'إضافة مختبر',
                isCoordinator ? null : '/admin/rooms'
              );
            }
          } else if (count > maxLabCapacity) {
            const key = `LAB_CAP_${st._id}`;
            if (!seenCapacityAlerts.has(key)) {
              seenCapacityAlerts.add(key);
              coursesStatus = 'blocked';
              coursesSubtitle = 'سعة المختبرات لا تكفي لعدد طلبة بعض المواد العملية';
              pushBlocker(
                'stages',
                `عدد طلبة ${stageLabel} (${count} طالب) يتجاوز سعة أكبر مختبر متاح حالياً (${maxLabCapacity} طالب) لتدريس «${c.name}»؛ يُمكن تقسيم الشعبة أو طلب مختبر بسعة أكبر.`,
                'مراجعة الشُعب',
                '/coordinator/stages'
              );
            }
          }
        } else if (count > maxAnyRoomCapacity) {
          const key = `ROOM_CAP_${st._id}`;
          if (!seenCapacityAlerts.has(key)) {
            seenCapacityAlerts.add(key);
            coursesStatus = 'blocked';
            coursesSubtitle = 'سعة القاعات لا تكفي لعدد طلبة بعض الشُعب';
            pushBlocker(
              'stages',
              `عدد طلبة ${stageLabel} (${count} طالب) يفوق سعة أكبر قاعة متاحة حالياً (${maxAnyRoomCapacity} طالب)؛ يُرجى تقسيم الشعبة أو مراجعة سعة القاعات.`,
              'مراجعة الشُعب',
              '/coordinator/stages'
            );
          }
        }
      }
    }
  }

  // تنبيه غير مانع عند وجود جدول سابق لنفس الفصل والعام
  if (existingTimetable && Array.isArray(existingTimetable.slots) && existingTimetable.slots.length > 0) {
    if (existingTimetable.status === 'PUBLISHED') {
      pushWarning(
        'timetable',
        'يوجد جدول معتمد ومنشور حالياً لهذا الفصل؛ إعادة البناء ستستبدل توزيعه الحالي بمسودة جديدة لحين اعتمادها.'
      );
    } else {
      pushWarning(
        'timetable',
        'توجد مسودة جدول سابقة لهذا الفصل؛ عند بدء التوليد سيُحدّث النظام توزيع المحاضرات فيها.'
      );
    }
  }

  const steps = [
    {
      id: 'infrastructure',
      stepNumber: 1,
      title: 'تهيئة القاعات والدوام',
      subtitle: infraSubtitle,
      status: infraStatus,
      href: isCoordinator ? null : '/admin/rooms',
    },
    {
      id: 'stages',
      stepNumber: 2,
      title: 'المراحل والشُعب الدراسية',
      subtitle: stagesSubtitle,
      status: stagesStatus,
      href: '/coordinator/stages',
    },
    {
      id: 'doctors',
      stepNumber: 3,
      title: 'الأساتذة وأوقات التفرغ',
      subtitle: doctorsSubtitle,
      status: doctorsStatus,
      href: '/coordinator/doctors',
    },
    {
      id: 'courses',
      stepNumber: 4,
      title: 'المواد وتوزيع الأساتذة',
      subtitle: coursesSubtitle,
      status: coursesStatus,
      href: '/coordinator/courses',
    },
  ];

  const completedStepsCount = steps.filter((s) => s.status !== 'blocked').length;

  return {
    department,
    semester: resolvedSemester,
    academicYear: resolvedAcademicYear,
    canGenerate: blockers.length === 0,
    completedStepsCount,
    totalStepsCount: steps.length,
    summary: {
      roomsCount: rooms.length,
      labsCount: labs.length,
      maxRoomCapacity: maxAnyRoomCapacity,
      maxLabCapacity,
      stagesCount: stages.length,
      activeDoctorsCount: activeDoctors.length,
      coursesCount: courses.length,
      assignedCoursesCount: courses.filter((c) => Boolean(c.assignedDoctor)).length,
      weeklyCapacity,
    },
    steps,
    blockers,
    warnings,
  };
};

function stageStatusAllowsWarningOnly(stageHours) {
  return stageHours === 0;
}
