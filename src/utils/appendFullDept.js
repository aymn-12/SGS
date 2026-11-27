import 'dotenv/config';
import mongoose from 'mongoose';
import Redis from 'ioredis';
import { User } from '../models/User.js';
import { Stage } from '../models/Stage.js';
import { Course } from '../models/Course.js';
import { Timetable } from '../models/Timetable.js';

const appendFullDepartment = async () => {
  try {
    const mongoURI = process.env.MONGODB_URI || 'mongodb://localhost:27017/sgs_timetable';
    await mongoose.connect(mongoURI);

    // 1. حذف الجداول الحالية فقط
    const delRes = await Timetable.deleteMany({});
    console.log(`[AppendDept] Deleted ${delRes.deletedCount} existing timetables.`);

    // 2. جلب الأساتذة الموجودين
    const doctors = await User.find({ role: 'DOCTOR' }).sort({ email: 1 }).lean();
    if (doctors.length < 4) {
      throw new Error('لا يوجد عدد كافٍ من الأساتذة في قاعدة البيانات');
    }

    const deptName = 'قسم هندسة تقنيات الحاسوب';
    const branchName = 'فرع الشبكات والأنظمة الذكية';

    // تنظيف أي بقايا سابقة لنفس القسم فقط لمنع التكرار عند إعادة التشغيل
    const oldStages = await Stage.find({ department: deptName }).select('_id').lean();
    if (oldStages.length > 0) {
      await Course.deleteMany({ stage: { $in: oldStages.map((s) => s._id) } });
      await Stage.deleteMany({ department: deptName });
    }

    // 3. إنشاء 4 مراحل × شعبتين = 8 شُعب
    const stageNames = [
      { num: 1, label: 'المرحلة الأولى' },
      { num: 2, label: 'المرحلة الثانية' },
      { num: 3, label: 'المرحلة الثالثة' },
      { num: 4, label: 'المرحلة الرابعة' },
    ];

    const stageDocs = [];
    for (const st of stageNames) {
      for (const sec of ['الشعبة (1)', 'الشعبة (2)']) {
        stageDocs.push({
          name: st.label,
          stageNumber: st.num,
          section: sec,
          branch: branchName,
          department: deptName,
          studentCount: 35,
          shift: 'MORNING',
        });
      }
    }

    const createdStages = await Stage.create(stageDocs);
    console.log(`[AppendDept] Created ${createdStages.length} stage sections for '${deptName}'.`);

    // 4. إنشاء 4 مواد لكل شعبة (مادتين نظري + مادتين عملي = 8 ساعات/أسبوع لكل شعبة)
    const stageCourseTemplates = {
      1: [
        { name: 'أساسيات الحاسوب', code: 'CE101', type: 'THEORY', creditHours: 2 },
        { name: 'مختبر أساسيات الحاسوب', code: 'CE101L', type: 'PRACTICAL', creditHours: 2 },
        { name: 'الرياضيات الهندسية', code: 'MATH110', type: 'THEORY', creditHours: 2 },
        { name: 'مختبر البرمجة الأولية', code: 'CE102L', type: 'PRACTICAL', creditHours: 2 },
      ],
      2: [
        { name: 'هياكل البيانات', code: 'CE201', type: 'THEORY', creditHours: 2 },
        { name: 'مختبر هياكل البيانات', code: 'CE201L', type: 'PRACTICAL', creditHours: 2 },
        { name: 'المنطق الرقمي', code: 'CE202', type: 'THEORY', creditHours: 2 },
        { name: 'مختبر المنطق الرقمي', code: 'CE202L', type: 'PRACTICAL', creditHours: 2 },
      ],
      3: [
        { name: 'معمارية المعالجات', code: 'CE301', type: 'THEORY', creditHours: 2 },
        { name: 'مختبر الشبكات المتقدمة', code: 'CE301L', type: 'PRACTICAL', creditHours: 2 },
        { name: 'نظم التشغيل', code: 'CE302', type: 'THEORY', creditHours: 2 },
        { name: 'مختبر نظم التشغيل', code: 'CE302L', type: 'PRACTICAL', creditHours: 2 },
      ],
      4: [
        { name: 'أمن المعلومات', code: 'CE401', type: 'THEORY', creditHours: 2 },
        { name: 'مختبر الأمن السيبراني', code: 'CE401L', type: 'PRACTICAL', creditHours: 2 },
        { name: 'الأنظمة الموزعة', code: 'CE402', type: 'THEORY', creditHours: 2 },
        { name: 'تطبيقات الذكاء الهندسي', code: 'CE402L', type: 'PRACTICAL', creditHours: 2 },
      ],
    };

    const courseDocs = [];
    createdStages.forEach((stage, sIdx) => {
      const templates = stageCourseTemplates[stage.stageNumber];
      const secSuffix = stage.section.includes('2') ? 'B' : 'A';
      templates.forEach((tpl, cIdx) => {
        const doc = doctors[(sIdx * 2 + cIdx) % doctors.length];
        courseDocs.push({
          name: tpl.name,
          code: `${tpl.code}-${secSuffix}`,
          department: deptName,
          creditHours: tpl.creditHours,
          type: tpl.type,
          stage: stage._id,
          assignedDoctor: doc._id,
        });
      });
    });

    await Course.create(courseDocs);
    console.log(`[AppendDept] Created ${courseDocs.length} courses across all 8 sections.`);

    // 5. مسح كاش Redis ليظهر القسم الجديد فوراً في الواجهة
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
      if (cacheKeys.length > 0) await redis.del(...cacheKeys);
      await redis.quit();
      console.log(`[AppendDept] Cleared ${cacheKeys.length} Redis cache keys.`);
    } catch {
      console.log('[AppendDept] Redis cache clear skipped.');
    }

    process.exit(0);
  } catch (error) {
    console.error('[AppendDept] Error:', error.message);
    process.exit(1);
  }
};

appendFullDepartment();
