import 'dotenv/config';
import { sendLectureRescheduledEmail } from '../services/emailService.js';

const targetEmail = process.argv[2] || 'venomalin9@gmail.com';

const runBrevoLiveTest = async () => {
  console.log('===========================================================================');
  console.log(`📧 إرسال إشعار واقعي حي عبر خدمة Brevo إلى: ${targetEmail}`);
  console.log('===========================================================================');

  const result = await sendLectureRescheduledEmail({
    doctorEmail: targetEmail,
    doctorName: 'د. أحمد خليل العبيدي',
    departmentName: 'قسم علوم الحاسوب',
    courseCode: 'CS401',
    courseName: 'الذكاء الاصطناعي وتطبيقاته',
    lectureType: 'نظري (Theory)',
    stageName: 'المرحلة الرابعة (الدراسة الصباحية)',
    studentCount: 40,
    roomName: 'مدرج الخوارزمي (Hall A)',
    buildingName: 'المبنى الرئيسي - الطابق الثاني',
    dayName: 'الثلاثاء',
    timeSlot: '10:15 - 11:45 صباحاً',
    oldDayName: 'الأحد',
    oldTimeSlot: '08:30 - 10:00 صباحاً',
    oldRoomName: 'قاعة 201 (مبنى الحاسبات)',
    coordinatorName: 'د. أسامة التميمي (مقرّر قسم علوم الحاسوب)',
  });

  console.log('\n📊 نتيجة الإرسال من Brevo API:');
  console.log(JSON.stringify(result, null, 2));
};

runBrevoLiveTest();
