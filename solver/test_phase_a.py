import sys
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

from bson.objectid import ObjectId
from timetable_solver import AcademicTimetableSolver


def test_consecutive_lab_blocks_and_prayer_break():
    s1, d1 = ObjectId(), ObjectId()
    h1, l1 = ObjectId(), ObjectId()
    slots_5 = ["08:30-09:30", "09:30-10:30", "10:30-11:30", "11:30-12:00", "12:00-13:00"]
    data = {
        "time_slots": slots_5,
        "prayerSlots": ["11:30-12:00"],  # استراحة وصلاة تمنع الجدولة وتمنع امتداد الكتلة فوقها
        "stages": [{"_id": s1, "name": "المرحلة الأولى - شعبة 1", "studentCount": 30}],
        "rooms": [
            {"_id": h1, "roomNumber": "H1", "roomType": "LECTURE_HALL", "capacity": 40},
            {"_id": l1, "roomNumber": "L1", "roomType": "LAB", "capacity": 35},
        ],
        "courses": [
            {"_id": ObjectId(), "name": "مختبر شبكات", "stage": s1, "assignedDoctor": d1, "type": "PRACTICAL", "creditHours": 3, "consecutiveBlock": 3},
        ],
        "availabilities": [],
    }
    r = AcademicTimetableSolver(data).build_and_solve()
    assert r["status"] == "SUCCESS", r
    assert r["validation"]["ok"], r["validation"]
    days = {s["day_of_week"] for s in r["slots"]}
    indices = sorted(s["slot_index"] for s in r["slots"])
    assert len(days) == 1 and indices == [0, 1, 2], f"Expected contiguous block 0..2 before prayer break, got {indices}"
    print("[OK] Phase A: consecutive 3-slot LAB block avoids prayer/break slot")


def test_doctor_max_days_and_max_consecutive():
    s1, s2, d1 = ObjectId(), ObjectId(), ObjectId()
    h1, h2 = ObjectId(), ObjectId()
    data = {
        "stages": [
            {"_id": s1, "name": "S1", "studentCount": 30},
            {"_id": s2, "name": "S2", "studentCount": 30},
        ],
        "rooms": [
            {"_id": h1, "roomNumber": "H1", "roomType": "LECTURE_HALL", "capacity": 40},
            {"_id": h2, "roomNumber": "H2", "roomType": "LECTURE_HALL", "capacity": 40},
        ],
        "doctors": [{"_id": d1, "maxDaysPerWeek": 2, "maxConsecutiveSessions": 2}],
        "courses": [
            {"_id": ObjectId(), "name": "C1", "stage": s1, "assignedDoctor": d1, "type": "THEORY", "creditHours": 2},
            {"_id": ObjectId(), "name": "C2", "stage": s2, "assignedDoctor": d1, "type": "THEORY", "creditHours": 2},
        ],
        "availabilities": [],
    }
    r = AcademicTimetableSolver(data, max_doctor_per_day=3).build_and_solve()
    assert r["status"] == "SUCCESS", r
    assert r["validation"]["ok"], r["validation"]
    doc_days = {s["day_of_week"] for s in r["slots"]}
    assert len(doc_days) <= 2, f"Expected <=2 days for doctor, got {doc_days}"
    print("[OK] Phase A: doctor maxDaysPerWeek & maxConsecutiveSessions enforced")


def test_shared_course_across_stages_and_room_dept_restriction():
    s1, s2, d1 = ObjectId(), ObjectId(), ObjectId()
    r_small_cs, r_big_shared, r_other_dept = ObjectId(), ObjectId(), ObjectId()
    data = {
        "stages": [
            {"_id": s1, "name": "المرحلة 2 - شعبة أ", "department": "CS", "studentCount": 25},
            {"_id": s2, "name": "المرحلة 2 - شعبة ب", "department": "CS", "studentCount": 25},
        ],
        "rooms": [
            {"_id": r_small_cs, "roomNumber": "CS-Small", "roomType": "LECTURE_HALL", "capacity": 30, "allowedDepartments": ["CS"]},
            {"_id": r_other_dept, "roomNumber": "MECH-Hall", "roomType": "LECTURE_HALL", "capacity": 80, "allowedDepartments": ["MECH"]},
            {"_id": r_big_shared, "roomNumber": "Shared-Main", "roomType": "LECTURE_HALL", "capacity": 60},
        ],
        "courses": [
            {
                "_id": ObjectId(),
                "name": "مادة اختيارية مشتركة",
                "department": "CS",
                "stage": s1,
                "sharedStages": [s1, s2],  # مجموع الطلبة 50 -> يجب اختيار Shared-Main (60) ومنع MECH-Hall و CS-Small
                "assignedDoctor": d1,
                "type": "THEORY",
                "creditHours": 2,
            }
        ],
        "availabilities": [],
    }
    r = AcademicTimetableSolver(data).build_and_solve()
    assert r["status"] == "SUCCESS", r
    assert r["validation"]["ok"], r["validation"]
    assert all(s["room_id"] == str(r_big_shared) for s in r["slots"]), r["slots"]
    assert all(set(s["stage_ids"]) == {str(s1), str(s2)} for s in r["slots"])
    print("[OK] Phase A: shared course across stages + room department isolation")


def test_short_days_week_profile_maintenance_and_locked_slots():
    s1, d1 = ObjectId(), ObjectId()
    h1 = ObjectId()
    data = {
        "weekIndex": 2,
        "weekProfiles": {
            "2": {"days": [0, 1, 2], "time_slots": ["09:00-10:30", "10:30-12:00", "12:00-13:30"]}
        },
        "shortDays": {"2": 1},  # الثلاثاء خانة واحدة فقط (index 0)
        "stages": [{"_id": s1, "name": "S1", "studentCount": 30}],
        "rooms": [
            {
                "_id": h1,
                "roomNumber": "H1",
                "roomType": "LECTURE_HALL",
                "capacity": 40,
                "maintenanceSlots": [{"dayOfWeek": 0, "timeSlot": "09:00-10:30"}],
            }
        ],
        "courses": [
            {
                "_id": ObjectId(),
                "name": "Course Locked",
                "stage": s1,
                "assignedDoctor": d1,
                "type": "THEORY",
                "creditHours": 2,
                "lockedSlots": [{"dayOfWeek": 1, "timeSlot": "10:30-12:00"}],
            }
        ],
        "availabilities": [],
    }
    r = AcademicTimetableSolver(data).build_and_solve()
    assert r["status"] == "SUCCESS", r
    assert r["validation"]["ok"], r["validation"]
    assert any(s["day_of_week"] == 1 and s["time_slot"] == "10:30-12:00" for s in r["slots"])
    assert not any(s["day_of_week"] == 0 and s["time_slot"] == "09:00-10:30" for s in r["slots"])
    assert not any(s["day_of_week"] == 2 and s["slot_index"] >= 1 for s in r["slots"])
    print("[OK] Phase A: shortDays + weekProfiles + room maintenance + lockedSlots")


if __name__ == "__main__":
    print("=" * 60)
    print("[PHASE A TESTS] Running Modeling & Tough Constraints Suite")
    print("=" * 60)
    test_consecutive_lab_blocks_and_prayer_break()
    test_doctor_max_days_and_max_consecutive()
    test_shared_course_across_stages_and_room_dept_restriction()
    test_short_days_week_profile_maintenance_and_locked_slots()
    print("[ALL PHASE A TESTS PASSED]")
