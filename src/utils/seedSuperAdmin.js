import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import { Organization } from '../models/Organization.js';
import { Department } from '../models/Department.js';
import { User } from '../models/User.js';
import { Room } from '../models/Room.js';
import { Stage } from '../models/Stage.js';
import { Course } from '../models/Course.js';
import { Timetable } from '../models/Timetable.js';

const SUPER_EMAIL = 'superadmin@sgs-saas.iq';
const SUPER_PASSWORD = 'SuperAdmin@2026';

const run = async () => {
  await connectDB();

  // 1. إنشاء المؤسسة الافتراضية وربط السجلات غير المرتبطة بها
  let defaultOrg = await Organization.findOne({ code: 'MTU-ENG' });
  if (!defaultOrg) {
    defaultOrg = await Organization.create({
      name: 'الجامعة التقنية الوسطى — الكلية التقنية الهندسية',
      code: 'MTU-ENG',
      contactEmail: 'admin@mtu.edu.iq',
      maxDepartments: 25,
      isActive: true,
    });
  }

  await Promise.all([
    User.updateMany(
      { role: { $ne: 'SUPER_ADMIN' }, $or: [{ organization: null }, { organization: { $exists: false } }] },
      { $set: { organization: defaultOrg._id } }
    ),
    Department.updateMany(
      { $or: [{ organization: null }, { organization: { $exists: false } }] },
      { $set: { organization: defaultOrg._id } }
    ),
    Room.updateMany(
      { $or: [{ organization: null }, { organization: { $exists: false } }] },
      { $set: { organization: defaultOrg._id } }
    ),
    Stage.updateMany(
      { $or: [{ organization: null }, { organization: { $exists: false } }] },
      { $set: { organization: defaultOrg._id } }
    ),
    Course.updateMany(
      { $or: [{ organization: null }, { organization: { $exists: false } }] },
      { $set: { organization: defaultOrg._id } }
    ),
    Timetable.updateMany(
      { $or: [{ organization: null }, { organization: { $exists: false } }] },
      { $set: { organization: defaultOrg._id } }
    ),
  ]);

  // 2. إنشاء أو تحديث حساب Super Admin
  let superUser = await User.findOne({ email: SUPER_EMAIL });
  if (!superUser) {
    superUser = await User.create({
      fullName: 'مدير المنصة الرئيسي (Super Admin)',
      email: SUPER_EMAIL,
      password: SUPER_PASSWORD,
      role: 'SUPER_ADMIN',
      isActive: true,
    });
  } else {
    superUser.role = 'SUPER_ADMIN';
    superUser.isActive = true;
    superUser.organization = undefined;
    superUser.password = SUPER_PASSWORD;
    await superUser.save();
  }

  // 3. التحقق من وجود حساب Admin للمؤسسة الافتراضية للتجربة والمقارنة
  const orgAdmin = await User.findOne({ role: 'ADMIN', organization: defaultOrg._id })
    .select('email fullName')
    .lean();

  console.log('SEED_SUPER_ADMIN_OK');
  console.log(
    JSON.stringify({
      superAdminEmail: SUPER_EMAIL,
      superAdminPassword: SUPER_PASSWORD,
      defaultOrgName: defaultOrg.name,
      orgAdminEmail: orgAdmin?.email || null,
    })
  );

  await mongoose.connection.close(false);
};

run().catch(async (err) => {
  console.error('SEED_SUPER_ADMIN_ERROR:', err);
  await mongoose.connection.close(false);
  process.exit(1);
});
