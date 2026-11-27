import 'dotenv/config';
import mongoose from 'mongoose';
import Redis from 'ioredis';
import { User } from '../models/User.js';
import { Room } from '../models/Room.js';
import { Stage } from '../models/Stage.js';
import { Course } from '../models/Course.js';
import { DoctorAvailability } from '../models/DoctorAvailability.js';
import { Timetable } from '../models/Timetable.js';
import { AcademicSetting } from '../models/AcademicSetting.js';
import { AuditLog } from '../models/AuditLog.js';
import { Notification } from '../models/Notification.js';

const resetDemoData = async () => {
  try {
    const mongoURI = process.env.MONGODB_URI || 'mongodb://localhost:27017/sgs_timetable';
    await mongoose.connect(mongoURI);
    console.log('[DemoReset] Connected to MongoDB...');

    // 1. حذف جميع البيانات السابقة بالكامل
    await Promise.all([
      User.deleteMany(),
      Room.deleteMany(),
      Stage.deleteMany(),
      Course.deleteMany(),
      DoctorAvailability.deleteMany(),
      Timetable.deleteMany(),
      AcademicSetting.deleteMany(),
      AuditLog.deleteMany(),
      Notification.deleteMany(),
    ]);
    console.log('[DemoReset] Cleared all collections.');

    // مسح الكاش من Redis إن كان متصلاً حتى لا تظهر بيانات قديمة
    try {
      const redis = new Redis({
        host: process.env.REDIS_HOST || '127.0.0.1',
        port: Number(process.env.REDIS_PORT || 6379),
        password: process.env.REDIS_PASSWORD || undefined,
        lazyConnect: true,
        connectTimeout: 1500,
      });
      await redis.connect();
      const cacheKeys = await redis.keys('cache:*');
      if (cacheKeys.length > 0) {
        await redis.del(...cacheKeys);
      }
      await redis.quit();
      console.log(`[DemoReset] Cleared ${cacheKeys.length} Redis cache keys.`);
    } catch {
      console.log('[DemoReset] Redis cache clear skipped (not reachable).');
    }

    // 2. إعدادات التقويم والفترات الزمنية (متطابقة مع الجدول الجامعي)
    const defaultPeriods = [
      {
        periodNumber: 1,
        headerTime: '08:30 - 09:30',
        startTime: '08:30',
        endTime: '09:30',
        isPaused: false,
        pauseReason: '',
        subHours: [{ label: 'الحصة الأولى' }],
      },
      {
        periodNumber: 2,
        headerTime: '09:30 - 10:30',
        startTime: '09:30',
        endTime: '10:30',
        isPaused: false,
        pauseReason: '',
        subHours: [{ label: 'الحصة الثانية' }],
      },
      {
        periodNumber: 3,
        headerTime: '10:30 - 11:30',
        startTime: '10:30',
        endTime: '11:30',
        isPaused: false,
        pauseReason: '',
        subHours: [{ label: 'الحصة الثالثة' }],
      },
      {
        periodNumber: 4,
        headerTime: '11:30 - 12:30',
        startTime: '11:30',
        endTime: '12:30',
        isPaused: false,
        pauseReason: '',
        subHours: [{ label: 'الحصة الرابعة' }],
      },
      {
        periodNumber: 5,
        headerTime: '12:30 - 13:30',
        startTime: '12:30',
        endTime: '13:30',
        isPaused: false,
        pauseReason: '',
        subHours: [{ label: 'الحصة الخامسة' }],
      },
      {
        periodNumber: 6,
        headerTime: '13:30 - 14:30',
        startTime: '13:30',
        endTime: '14:30',
        isPaused: false,
        pauseReason: '',
        subHours: [{ label: 'الحصة السادسة' }],
      },
    ];

    await AcademicSetting.create({
      key: 'GLOBAL_ACADEMIC_SETTINGS',
      universityName: 'الجامعة التقنية الوسطى',
      academicYear: '2026-2027',
      defaultSemester: 'Fall-2026',
      workingDays: [0, 1, 2, 3, 4],
      timeSlots: defaultPeriods.map((p) => `${p.startTime}-${p.endTime}`),
      periods: defaultPeriods,
    });

    // 3. حسابات الدخول التجريبية
    const dept = 'قسم تقنيات أنظمة الحاسوب';
    await User.create({
      fullName: 'مدير النظام الأكاديمي',
      email: 'admin@university.edu',
      password: 'admin123456',
      role: 'ADMIN',
      department: 'عمادة الكلية',
    });

    await User.create({
      fullName: 'د. أسامة التميمي (مقرّر القسم)',
      email: 'coord@university.edu',
      password: 'coord123456',
      role: 'COORDINATOR',
      department: dept,
    });

    const doctorDefs = [
      { fullName: 'د. هيفاء الشمري', email: 'doctor1@university.edu' },
      { fullName: 'م.م علي الكرخي', email: 'doctor2@university.edu' },
      { fullName: 'م.م دينا العبيدي', email: 'doctor3@university.edu' },
      { fullName: 'د. أحمد خليل', email: 'doctor4@university.edu' },
      { fullName: 'م.م محمد البصري', email: 'doctor5@university.edu' },
      { fullName: 'م. رؤى الراوي', email: 'doctor6@university.edu' },
    ];

    const doctors = await Promise.all(
      doctorDefs.map((d) =>
        User.create({
          fullName: d.fullName,
          email: d.email,
          password: 'doctor123456',
          role: 'DOCTOR',
          department: dept,
        })
      )
    );

    // 4. القاعات والمختبرات
    await Room.create([
      { roomNumber: 'قاعة 1', building: 'المبنى الرئيسي', roomType: 'LECTURE_HALL', capacity: 50 },
      { roomNumber: 'قاعة 2', building: 'المبنى الرئيسي', roomType: 'LECTURE_HALL', capacity: 50 },
      { roomNumber: 'Lab 1', building: 'مبنى المختبرات', roomType: 'LAB', capacity: 45, features: ['Computers'] },
      { roomNumber: 'Lab 2', building: 'مبنى المختبرات', roomType: 'LAB', capacity: 45, features: ['Computers'] },
      { roomNumber: 'Lab 3', building: 'مبنى المختبرات', roomType: 'LAB', capacity: 45, features: ['Networks'] },
    ]);

    // 5. المراحل والشُعب (مع شعبتين للمرحلة الثانية لتجربة التبديل بين الشُعب)
    const stages = await Stage.create([
      { name: 'المرحلة الأولى', stageNumber: 1, section: 'الشعبة (1)', branch: 'فرع أنظمة الحاسوب', department: dept, studentCount: 40, shift: 'MORNING' },
      { name: 'المرحلة الثانية', stageNumber: 2, section: 'الشعبة (1)', branch: 'فرع أنظمة الحاسوب', department: dept, studentCount: 35, shift: 'MORNING' },
      { name: 'المرحلة الثانية', stageNumber: 2, section: 'الشعبة (2)', branch: 'فرع أنظمة الحاسوب', department: dept, studentCount: 35, shift: 'MORNING' },
      { name: 'المرحلة الثالثة', stageNumber: 3, section: 'الشعبة (1)', branch: 'فرع أنظمة الحاسوب', department: dept, studentCount: 30, shift: 'MORNING' },
    ]);

    // 6. المواد الدراسية التجريبية
    const courses = [
      // المرحلة الأولى
      { name: 'أساسيات البرمجة', code: 'CS101', creditHours: 2, type: 'THEORY', stage: stages[0]._id, assignedDoctor: doctors[1]._id },
      { name: 'مختبر أساسيات البرمجة', code: 'CS101L', creditHours: 2, type: 'PRACTICAL', stage: stages[0]._id, assignedDoctor: doctors[2]._id },
      // المرحلة الثانية - الشعبة (1)
      { name: 'أساسيات الذكاء الاصطناعي', code: 'AI201', creditHours: 2, type: 'THEORY', stage: stages[1]._id, assignedDoctor: doctors[0]._id },
      { name: 'مختبر الذكاء الاصطناعي', code: 'AI201L', creditHours: 2, type: 'PRACTICAL', stage: stages[1]._id, assignedDoctor: doctors[0]._id },
      { name: 'برمجة مرئية متقدمة', code: 'VP202', creditHours: 2, type: 'THEORY', stage: stages[1]._id, assignedDoctor: doctors[1]._id },
      { name: 'قواعد بيانات متقدمة', code: 'DB203', creditHours: 2, type: 'THEORY', stage: stages[1]._id, assignedDoctor: doctors[3]._id },
      // المرحلة الثانية - الشعبة (2)
      { name: 'أساسيات الذكاء الاصطناعي', code: 'AI201-S2', creditHours: 2, type: 'THEORY', stage: stages[2]._id, assignedDoctor: doctors[0]._id },
      { name: 'برمجة كائنية التوجه', code: 'OOP204', creditHours: 2, type: 'PRACTICAL', stage: stages[2]._id, assignedDoctor: doctors[2]._id },
      { name: 'شبكات الحاسوب', code: 'NET205', creditHours: 2, type: 'PRACTICAL', stage: stages[2]._id, assignedDoctor: doctors[4]._id },
      // المرحلة الثالثة
      { name: 'طرائق كتابة البحث', code: 'RES301', creditHours: 1, type: 'THEORY', stage: stages[3]._id, assignedDoctor: doctors[5]._id },
      { name: 'إرشاد أكاديمي', code: 'ACT302', creditHours: 1, type: 'ACTIVITY', stage: stages[3]._id, assignedDoctor: doctors[2]._id },
    ];

    await Course.create(
      courses.map((c) => ({
        ...c,
        department: dept,
      }))
    );

    // 7. مثال اعتذار مسبق لـ doctor1 لتجربة فحص التعارض
    await DoctorAvailability.create({
      doctor: doctors[0]._id,
      semester: 'Fall-2026',
      availability: [
        { dayOfWeek: 4, timeSlot: '13:30-14:30', isAvailable: false },
      ],
    });

    console.log('✅ Demo reset completed successfully:');
    console.log(`   - Users: ${2 + doctors.length} (1 Admin, 1 Coordinator, ${doctors.length} Doctors)`);
    console.log(`   - Rooms: 5 (2 Lecture Halls, 3 Labs)`);
    console.log(`   - Stages/Sections: ${stages.length}`);
    console.log(`   - Courses: ${courses.length}`);
    console.log('   - Timetables: 0 (Ready for fresh auto-generation or manual building)');
    process.exit(0);
  } catch (error) {
    console.error('❌ Demo reset failed:', error);
    process.exit(1);
  }
};

resetDemoData();
