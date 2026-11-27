import { Timetable } from '../models/Timetable.js';
import { User } from '../models/User.js';
import { Course } from '../models/Course.js';
import { Room } from '../models/Room.js';
import { Stage } from '../models/Stage.js';
import { dispatchSolverTask } from '../services/queueService.js';
import { validateSlot, findAlternativeSlots } from '../services/conflictValidator.js';
import { clearCache } from '../middlewares/cache.js';
import { createAndEmitNotification } from './notificationController.js';
import { logAudit } from '../services/auditService.js';
import { sendLectureRescheduledEmail, sendTimetablePublishedEmail } from '../services/emailService.js';
import { getOrgFilter, resolveTargetOrgId, canAccessOrganization } from '../utils/tenantScope.js';
import { evaluateDepartmentReadiness } from '../services/readinessService.js';

const populateTimetableById = (id) =>
  Timetable.findById(id)
    .populate('slots.course', 'name code type creditHours')
    .populate('slots.stage', 'name stageNumber section branch studentCount shift')
    .populate('slots.doctor', 'fullName email')
    .populate('slots.room', 'roomNumber building roomType capacity')
    .lean();

const toTimetableSummary = (tt) => ({
  _id: tt._id,
  department: tt.department,
  branch: tt.branch,
  effectiveFrom: tt.effectiveFrom,
  semester: tt.semester,
  academicYear: tt.academicYear,
  status: tt.status,
  createdAt: tt.createdAt,
  updatedAt: tt.updatedAt,
});

const canAccessDepartment = (req, dept, docOrgId = undefined) => {
  if (!req.user || req.user.role === 'SUPER_ADMIN') return true;
  if (!canAccessOrganization(req, docOrgId)) return false;
  if (req.user.role === 'ADMIN') return true;
  if (req.user.role === 'COORDINATOR') {
    return Boolean(req.user.department && dept === req.user.department);
  }
  return true;
};

// @desc Evaluate department readiness and practical warnings before timetable generation
// @route GET /api/timetables/readiness
// @access Private (COORDINATOR, ADMIN, SUPER_ADMIN)
export const getTimetableReadiness = async (req, res, next) => {
  try {
    const department =
      req.user?.role === 'COORDINATOR'
        ? req.user.department
        : String(req.query.department || '').trim();
    const semester = String(req.query.semester || '').trim();
    const academicYear = String(req.query.academicYear || '').trim();
    const organizationId = resolveTargetOrgId(req);

    const readiness = await evaluateDepartmentReadiness({
      organizationId,
      department,
      semester,
      academicYear,
      viewerRole: req.user?.role || 'COORDINATOR',
    });

    res.status(200).json({ success: true, data: readiness });
  } catch (error) {
    next(error);
  }
};

// @desc Request Automatic Generation via Solver
// @route POST /api/timetables
// @access Private (COORDINATOR, ADMIN, SUPER_ADMIN)
export const generateTimetable = async (req, res, next) => {
  try {
    const { branch = '', effectiveFrom = '', semester, academicYear } = req.body;
    const department =
      req.user?.role === 'COORDINATOR' ? req.user.department : req.body.department;

    if (!department || !semester || !academicYear) {
      return res.status(400).json({
        success: false,
        message: 'يرجى تحديد القسم والفصل والعام الدراسي قبل البدء',
      });
    }

    const orgId = resolveTargetOrgId(req);
    const readiness = await evaluateDepartmentReadiness({
      organizationId: orgId,
      department,
      semester,
      academicYear,
      viewerRole: req.user?.role || 'COORDINATOR',
    });

    if (!readiness.canGenerate) {
      return res.status(400).json({
        success: false,
        message: readiness.blockers[0]?.message || 'توجد خطوات ناقصة يجب إكمالها قبل توليد الجدول',
        data: { readiness },
      });
    }

    // Check if an existing draft exists or create one
    let timetable = await Timetable.findOne({
      department,
      semester,
      academicYear,
      ...(orgId && { organization: orgId }),
    });
    if (!timetable) {
      timetable = await Timetable.create({
        department,
        ...(orgId && { organization: orgId }),
        branch,
        effectiveFrom,
        semester,
        academicYear,
        status: 'DRAFT',
        slots: [],
      });
    } else if (branch || effectiveFrom) {
      if (branch) timetable.branch = branch;
      if (effectiveFrom) timetable.effectiveFrom = effectiveFrom;
      await timetable.save();
    }

    await clearCache('timetables');

    const io = req.app.get('io');
    if (io) {
      io.emit('timetable_created', {
        department,
        timetable: toTimetableSummary(timetable),
      });
    }

    // Dispatch background job to Redis queue (or direct solver fallback if worker/Redis offline)
    const jobResult = await dispatchSolverTask({
      timetableId: timetable._id.toString(),
      department,
      semester,
      academicYear,
      io,
    });

    res.status(202).json({
      success: true,
      message: 'تم إرسال طلب توليد الجدول الآلي بنجاح',
      data: {
        timetableId: timetable._id,
        taskId: jobResult.taskId,
        status: 'PROCESSING',
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc Get Timetables list
// @route GET /api/timetables
// @access Private
export const getTimetables = async (req, res, next) => {
  try {
    const { department, semester } = req.query;
    const filter = { ...getOrgFilter(req) };
    if (req.user?.role === 'COORDINATOR') {
      filter.department = req.user.department;
    } else if (department) {
      filter.department = department;
    }
    if (semester) filter.semester = semester;

    const timetables = await Timetable.find(filter)
      .select('department branch organization effectiveFrom semester academicYear status createdAt updatedAt')
      .sort({ createdAt: -1 })
      .lean();

    res.status(200).json({ success: true, count: timetables.length, data: timetables });
  } catch (error) {
    next(error);
  }
};

// @desc Get single timetable populated
// @route GET /api/timetables/:id
// @access Private
export const getTimetableById = async (req, res, next) => {
  try {
    const timetable = await populateTimetableById(req.params.id);

    if (!timetable) {
      return res.status(404).json({ success: false, message: 'الجدول غير موجود' });
    }
    if (!canAccessDepartment(req, timetable.department, timetable.organization)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية للوصول إلى جدول قسم آخر' });
    }

    res.status(200).json({ success: true, data: timetable });
  } catch (error) {
    next(error);
  }
};

// @desc Real-Time Conflict Validation (For Drag & Drop UI)
// @route POST /api/timetables/validate-slot
// @access Private
export const validateSlotChange = async (req, res, next) => {
  try {
    const {
      timetableId,
      slotId,
      doctorId,
      roomId,
      stageId,
      dayOfWeek,
      timeSlot,
      courseType,
      semester,
    } = req.body;

    if (!timetableId || !doctorId || !roomId || !stageId || dayOfWeek === undefined || !timeSlot) {
      return res.status(400).json({
        success: false,
        message: 'يرجى تزويد كافة بيانات الحصة المطلوبة للفحص (الجدول، الأستاذ، القاعة، المرحلة، اليوم، التوقيت)',
      });
    }

    if (req.user?.role === 'COORDINATOR') {
      const targetTt = await Timetable.findById(timetableId).select('department').lean();
      if (targetTt && !canAccessDepartment(req, targetTt.department)) {
        return res.status(403).json({ success: false, message: 'ليس لديك صلاحية على جدول قسم آخر' });
      }
    }

    const validationResult = await validateSlot({
      timetableId,
      slotId,
      doctorId,
      roomId,
      stageId,
      dayOfWeek,
      timeSlot,
      courseType,
      semester,
    });

    // Proactive Intelligence: If invalid, automatically calculate clash-free alternatives
    let suggestedAlternatives = [];
    if (!validationResult.isValid) {
      suggestedAlternatives = await findAlternativeSlots({
        timetableId,
        slotId,
        doctorId,
        stageId,
        courseType,
        semester,
      });
    }

    res.status(200).json({
      success: true,
      isValid: validationResult.isValid,
      conflicts: validationResult.conflicts,
      suggestedAlternatives,
    });
  } catch (error) {
    next(error);
  }
};

// @desc Add single or multi-hour consecutive lecture slot(s) directly to timetable
// @route POST /api/timetables/:id/slots
// @access Private (COORDINATOR, ADMIN)
export const addSlot = async (req, res, next) => {
  try {
    const { id: timetableId } = req.params;
    const { courseId, stageId, doctorId, roomId, dayOfWeek, timeSlots, timeSlot, type } = req.body;

    const targetTimeSlots = Array.isArray(timeSlots) && timeSlots.length > 0
      ? timeSlots
      : timeSlot
        ? [timeSlot]
        : [];

    if (!courseId || !stageId || !doctorId || !roomId || dayOfWeek === undefined || targetTimeSlots.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'يرجى تحديد المادة، الشعبة/المرحلة، الأستاذ، القاعة، اليوم، والفترة الزمنية',
      });
    }

    const timetable = await Timetable.findById(timetableId);
    if (!timetable) {
      return res.status(404).json({ success: false, message: 'الجدول غير موجود' });
    }
    if (!canAccessDepartment(req, timetable.department)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لتعديل جدول قسم آخر' });
    }

    const courseDoc = await Course.findById(courseId).select('type name').lean();
    if (!courseDoc) {
      return res.status(404).json({ success: false, message: 'المادة الدراسية غير موجودة' });
    }

    const slotType = type || courseDoc.type || 'THEORY';

    // Validate EVERY requested time slot before committing any of them
    for (const slotWindow of targetTimeSlots) {
      const validation = await validateSlot({
        timetableId,
        doctorId,
        roomId,
        stageId,
        dayOfWeek,
        timeSlot: slotWindow,
        courseType: slotType,
        semester: timetable.semester,
      });

      if (!validation.isValid) {
        const suggestedAlternatives = await findAlternativeSlots({
          timetableId,
          doctorId,
          stageId,
          courseType: slotType,
          semester: timetable.semester,
        });

        return res.status(409).json({
          success: false,
          message: `تعارض في التوقيت (${slotWindow}): ${validation.conflicts[0]?.message || 'يوجد تعارض مؤكد'}`,
          conflicts: validation.conflicts,
          suggestedAlternatives,
        });
      }
    }

    const newSlots = targetTimeSlots.map((slotWindow) => ({
      course: courseId,
      stage: stageId,
      doctor: doctorId,
      room: roomId,
      dayOfWeek,
      timeSlot: slotWindow,
      type: slotType,
      status: 'ACTIVE',
    }));

    timetable.slots.push(...newSlots);
    await timetable.save();
    await clearCache('timetables');

    const populated = await populateTimetableById(timetableId);

    const io = req.app.get('io');
    if (io) {
      io.emit('timetable_updated', {
        action: 'TIMETABLE_SYNCED',
        timetableId,
        department: timetable.department,
        timetable: populated,
        message: 'تمت إضافة محاضرة جديدة إلى الجدول',
      });
    }

    await logAudit({
      req,
      action: 'SLOT_ADDED',
      entityType: 'Timetable',
      entityId: timetableId,
      description: `تمت إضافة (${newSlots.length}) ساعة لمادة ${courseDoc.name} في الجدول`,
      changes: { after: newSlots },
    });

    res.status(201).json({
      success: true,
      data: populated,
      message: 'تمت إضافة المحاضرة إلى الجدول بنجاح دون أي تعارض',
    });
  } catch (error) {
    next(error);
  }
};

// @desc Delete a specific slot from timetable
// @route DELETE /api/timetables/:id/slots/:slotId
// @access Private (COORDINATOR, ADMIN)
export const deleteSlot = async (req, res, next) => {
  try {
    const { id: timetableId, slotId } = req.params;
    const timetable = await Timetable.findById(timetableId);
    if (!timetable) {
      return res.status(404).json({ success: false, message: 'الجدول غير موجود' });
    }
    if (!canAccessDepartment(req, timetable.department)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لتعديل جدول قسم آخر' });
    }

    const slot = timetable.slots.id(slotId);
    if (!slot) {
      return res.status(404).json({ success: false, message: 'المحاضرة غير موجودة في الجدول' });
    }

    const deletedSnapshot = {
      dayOfWeek: slot.dayOfWeek,
      timeSlot: slot.timeSlot,
      room: slot.room,
      doctor: slot.doctor,
    };

    slot.deleteOne();
    await timetable.save();
    await clearCache('timetables');

    const io = req.app.get('io');
    if (io) {
      io.emit('timetable_updated', {
        action: 'SLOT_DELETED',
        timetableId,
        slotId: String(slotId),
        department: timetable.department,
        updatedAt: timetable.updatedAt,
        message: 'تم حذف محاضرة من الجدول الدراسي',
      });
    }

    await logAudit({
      req,
      action: 'SLOT_DELETED',
      entityType: 'Timetable',
      entityId: timetableId,
      description: `تم حذف محاضرة من توقيت (${deletedSnapshot.timeSlot})`,
      changes: { before: deletedSnapshot },
    });

    res.status(200).json({
      success: true,
      message: 'تم حذف المحاضرة من الجدول بنجاح',
    });
  } catch (error) {
    next(error);
  }
};

// @desc Update specific slot (Reschedule / Drag & Drop commit)
// @route PUT /api/timetables/:id/slots/:slotId
// @access Private (COORDINATOR, ADMIN)
export const updateSlot = async (req, res, next) => {
  try {
    const { id: timetableId, slotId } = req.params;
    const { roomId, dayOfWeek, timeSlot, status } = req.body;

    const timetable = await Timetable.findById(timetableId);
    if (!timetable) {
      return res.status(404).json({ success: false, message: 'الجدول غير موجود' });
    }
    if (!canAccessDepartment(req, timetable.department)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لتعديل جدول قسم آخر' });
    }

    const slot = timetable.slots.id(slotId);
    if (!slot) {
      return res.status(404).json({ success: false, message: 'المحاضرة غير موجودة في الجدول' });
    }

    // Validate conflicts before committing any room/time change or reactivation
    const targetStatus = status || slot.status;
    const isScheduleModified = roomId !== undefined || dayOfWeek !== undefined || timeSlot !== undefined;
    const isReactivating = slot.status === 'CANCELLED' && targetStatus !== 'CANCELLED';

    if (targetStatus !== 'CANCELLED' && (isScheduleModified || isReactivating)) {
      const targetRoomId = roomId || slot.room;
      const targetDayOfWeek = dayOfWeek !== undefined ? dayOfWeek : slot.dayOfWeek;
      const targetTimeSlot = timeSlot || slot.timeSlot;
      let targetCourseType = slot.type;

      if (!targetCourseType && slot.course) {
        const courseDoc = await Course.findById(slot.course).select('type').lean();
        targetCourseType = courseDoc?.type || 'THEORY';
      }

      const validation = await validateSlot({
        timetableId,
        slotId,
        doctorId: slot.doctor,
        roomId: targetRoomId,
        stageId: slot.stage,
        dayOfWeek: targetDayOfWeek,
        timeSlot: targetTimeSlot,
        courseType: targetCourseType,
        semester: timetable.semester,
      });

      if (!validation.isValid) {
        return res.status(409).json({
          success: false,
          message: 'لا يمكن نقل المحاضرة لوجود تعارضات مؤكدة',
          conflicts: validation.conflicts,
        });
      }
    }

    // Store old values for notification comparison and audit trail
    const oldDayOfWeek = slot.dayOfWeek;
    const oldTimeSlot = slot.timeSlot;
    const oldRoomId = slot.room;

    // Apply updates
    if (roomId) slot.room = roomId;
    if (dayOfWeek !== undefined) slot.dayOfWeek = dayOfWeek;
    if (timeSlot) slot.timeSlot = timeSlot;
    if (status) slot.status = status;

    await timetable.save();
    await clearCache('timetables');

    const populatedTt = await populateTimetableById(timetableId);
    const populatedSlot =
      populatedTt?.slots?.find((s) => String(s._id) === String(slotId)) || slot;

    const dayNames = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس'];
    const dayName = dayNames[slot.dayOfWeek] || '';
    const oldDayName = dayNames[oldDayOfWeek] || '';

    // Broadcast change via Socket.io
    const io = req.app.get('io');
    if (io) {
      io.emit('timetable_updated', {
        action: 'SLOT_UPDATED',
        timetableId,
        slotId: String(slotId),
        department: timetable.department,
        updatedSlot: populatedSlot,
        updatedAt: timetable.updatedAt,
        message: 'تم تحديث موعد المحاضرة في الجدول الدراسي',
      });

      // Dispatch targeted in-app notification to the doctor
      createAndEmitNotification(io, {
        recipientId: slot.doctor,
        title: 'تغيير في موعد أو مكان المحاضرة',
        message: `تم نقل موعد محاضرتك إلى يوم (${dayName}) التوقيت (${slot.timeSlot})`,
        type: 'RESCHEDULE',
        metadata: {
          timetableId,
          roomId: slot.room,
          slotId: slot._id,
          timeSlot: slot.timeSlot,
          dayOfWeek: slot.dayOfWeek,
        },
      });
    }

    // Dispatch Brevo Email asynchronously to the doctor
    (async () => {
      try {
        const [docUser, courseObj, roomObj, oldRoomObj, stageObj] = await Promise.all([
          User.findById(slot.doctor).select('fullName email').lean(),
          Course.findById(slot.course).select('name code type').lean(),
          Room.findById(slot.room).select('roomNumber building').lean(),
          Room.findById(oldRoomId).select('roomNumber').lean(),
          Stage.findById(slot.stage).select('name studentCount shift').lean(),
        ]);

        if (docUser && docUser.email) {
          await sendLectureRescheduledEmail({
            doctorEmail: docUser.email,
            doctorName: docUser.fullName,
            departmentName: timetable.department,
            courseCode: courseObj?.code || 'COURSE',
            courseName: courseObj?.name || 'مادتك الدراسية',
            lectureType: courseObj?.type === 'PRACTICAL' ? 'عملي / مختبر (Practical)' : 'نظري (Theory)',
            stageName: stageObj ? `${stageObj.name} (${stageObj.shift === 'EVENING' ? 'مسائي' : 'صباحي'})` : 'المرحلة الدراسية',
            studentCount: stageObj?.studentCount || 40,
            roomName: roomObj?.roomNumber || 'القاعة المحددة',
            buildingName: roomObj?.building || 'المبنى الرئيسي',
            dayName,
            timeSlot: slot.timeSlot,
            oldDayName,
            oldTimeSlot,
            oldRoomName: oldRoomObj?.roomNumber || '',
            coordinatorName: req.user?.fullName || 'مقررية القسم',
          });
        }
      } catch (err) {
        console.error('[Brevo Reschedule Email Error]:', err.message);
      }
    })();

    // Record in Audit Trail
    await logAudit({
      req,
      action: 'SLOT_RESCHEDULED',
      entityType: 'Timetable',
      entityId: timetableId,
      description: `تم نقل المحاضرة إلى يوم (${dayName}) التوقيت (${slot.timeSlot})`,
      changes: {
        slotId,
        before: { dayOfWeek: oldDayOfWeek, timeSlot: oldTimeSlot, room: oldRoomId },
        after: { dayOfWeek: slot.dayOfWeek, timeSlot: slot.timeSlot, room: slot.room },
      },
    });

    res.status(200).json({
      success: true,
      data: populatedSlot,
      message: 'تم تحديث موعد المحاضرة بنجاح',
    });
  } catch (error) {
    next(error);
  }
};

// @desc Publish Timetable
// @route PUT /api/timetables/:id/publish
// @access Private (COORDINATOR, ADMIN)
export const publishTimetable = async (req, res, next) => {
  try {
    const existingTt = await Timetable.findById(req.params.id).select('department').lean();
    if (!existingTt) {
      return res.status(404).json({ success: false, message: 'الجدول غير موجود' });
    }
    if (!canAccessDepartment(req, existingTt.department)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لاعتماد جدول قسم آخر' });
    }

    const timetable = await Timetable.findByIdAndUpdate(
      req.params.id,
      { status: 'PUBLISHED' },
      { returnDocument: 'after' }
    );

    await clearCache('timetables');

    // Broadcast publish event to all connected users
    const io = req.app.get('io');
    if (io) {
      io.emit('timetable_published', {
        timetableId: timetable._id,
        status: timetable.status,
        updatedAt: timetable.updatedAt,
        department: timetable.department,
        semester: timetable.semester,
        message: `تم اعتماد ونشر الجدول الدراسي الرسمي لقسم ${timetable.department}`,
      });
    }

    // Save in-app notifications for all doctors in this timetable immediately
    const doctorIds = [...new Set(timetable.slots.map((s) => s.doctor.toString()))];
    if (doctorIds.length > 0) {
      await Promise.all(
        doctorIds.map((docId) =>
          createAndEmitNotification(io, {
            recipientId: docId,
            title: 'تم اعتماد ونشر الجدول الأسبوعي',
            message: `تم اعتماد الجدول الرسمي لقسم ${timetable.department} (${timetable.semester}) وأصبحت محاضراتك متاحة في جدولك الأسبوعي.`,
            type: 'SCHEDULE_PUBLISHED',
            metadata: {
              timetableId: timetable._id,
            },
          })
        )
      );
    }

    // Send Email to all doctors in this department via Brevo
    (async () => {
      try {
        const doctors = await User.find({ _id: { $in: doctorIds } }).select('fullName email').lean();
        for (const doc of doctors) {
          if (doc.email) {
            await sendTimetablePublishedEmail({
              doctorEmail: doc.email,
              doctorName: doc.fullName,
              department: timetable.department,
              semester: timetable.semester,
            });
          }
        }
      } catch (err) {
        console.error('[Brevo Publish Email Error]:', err.message);
      }
    })();

    // Record in Audit Trail
    await logAudit({
      req,
      action: 'TIMETABLE_PUBLISHED',
      entityType: 'Timetable',
      entityId: timetable._id,
      description: `تم اعتماد ونشر الجدول الدراسي الرسمي لقسم ${timetable.department}`,
    });

    res.status(200).json({
      success: true,
      data: timetable,
      message: 'تم نشر واعتماد الجدول بنجاح وإشعار الكادر الأكاديمي',
    });
  } catch (error) {
    next(error);
  }
};

// @desc Unpublish Timetable (Revert PUBLISHED -> DRAFT)
// @route PUT /api/timetables/:id/unpublish
// @access Private (COORDINATOR, ADMIN)
export const unpublishTimetable = async (req, res, next) => {
  try {
    const existingTt = await Timetable.findById(req.params.id).select('department status').lean();
    if (!existingTt) {
      return res.status(404).json({ success: false, message: 'الجدول غير موجود' });
    }
    if (!canAccessDepartment(req, existingTt.department)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لإلغاء اعتماد جدول قسم آخر' });
    }

    const timetable = await Timetable.findByIdAndUpdate(
      req.params.id,
      { status: 'DRAFT' },
      { returnDocument: 'after' }
    );

    await clearCache('timetables');

    const io = req.app.get('io');
    if (io) {
      io.emit('timetable_unpublished', {
        timetableId: timetable._id,
        status: timetable.status,
        updatedAt: timetable.updatedAt,
        department: timetable.department,
        semester: timetable.semester,
        message: `تم إرجاع جدول قسم ${timetable.department} إلى حالة المسودة`,
      });
    }

    await logAudit({
      req,
      action: 'TIMETABLE_UNPUBLISHED',
      entityType: 'Timetable',
      entityId: timetable._id,
      description: `تم إلغاء اعتماد الجدول الدراسي لقسم ${timetable.department} وإرجاعه إلى مسودة`,
    });

    res.status(200).json({
      success: true,
      data: timetable,
      message: 'تم إلغاء الاعتماد وإرجاع الجدول إلى حالة المسودة',
    });
  } catch (error) {
    next(error);
  }
};

// @desc Delete Entire Timetable
// @route DELETE /api/timetables/:id
// @access Private (COORDINATOR, ADMIN)
export const deleteTimetable = async (req, res, next) => {
  try {
    const existingTt = await Timetable.findById(req.params.id).select('department semester academicYear').lean();
    if (!existingTt) {
      return res.status(404).json({ success: false, message: 'الجدول غير موجود' });
    }
    if (!canAccessDepartment(req, existingTt.department)) {
      return res.status(403).json({ success: false, message: 'ليس لديك صلاحية لحذف جدول قسم آخر' });
    }

    await Timetable.findByIdAndDelete(req.params.id);
    await clearCache('timetables');

    const io = req.app.get('io');
    if (io) {
      io.emit('timetable_deleted', {
        timetableId: String(req.params.id),
        department: existingTt.department,
        message: `تم حذف جدول قسم ${existingTt.department} (${existingTt.semester})`,
      });
    }

    await logAudit({
      req,
      action: 'TIMETABLE_DELETED',
      entityType: 'Timetable',
      entityId: req.params.id,
      description: `تم حذف جدول قسم ${existingTt.department} (${existingTt.semester} - ${existingTt.academicYear})`,
    });

    res.status(200).json({
      success: true,
      message: 'تم حذف الجدول الدراسي بنجاح',
    });
  } catch (error) {
    next(error);
  }
};
