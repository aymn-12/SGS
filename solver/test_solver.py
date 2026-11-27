import sys
# Ensure UTF-8 output on Windows console
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')

import random
from bson.objectid import ObjectId
from timetable_solver import AcademicTimetableSolver


def run_test():
    print("=" * 60)
    print("[TEST] Running Unit Test on Google OR-Tools Timetable Solver...")
    print("=" * 60)

    stage1_id, stage2_id = ObjectId(), ObjectId()
    doc1_id, doc2_id = ObjectId(), ObjectId()
    room_hall_id, room_lab_id = ObjectId(), ObjectId()

    data = {
        "stages": [
            {"_id": stage1_id, "name": "المرحلة الأولى", "studentCount": 40},
            {"_id": stage2_id, "name": "المرحلة الثانية", "studentCount": 25},
        ],
        "rooms": [
            {"_id": room_hall_id, "roomNumber": "مدرج 101", "roomType": "LECTURE_HALL", "capacity": 50, "isAvailable": True},
            {"_id": room_lab_id, "roomNumber": "مختبر البرمجيات", "roomType": "LAB", "capacity": 30, "isAvailable": True},
        ],
        "courses": [
            {"_id": ObjectId(), "name": "مقدمة البرمجة (نظري)", "stage": stage1_id, "assignedDoctor": doc1_id, "type": "THEORY", "creditHours": 2},
            {"_id": ObjectId(), "name": "تراكيب البيانات (نظري)", "stage": stage2_id, "assignedDoctor": doc2_id, "type": "THEORY", "creditHours": 2},
            {"_id": ObjectId(), "name": "مختبر البرمجة (عملي)", "stage": stage2_id, "assignedDoctor": doc1_id, "type": "PRACTICAL", "creditHours": 1},
        ],
        # Doctor 1 is unavailable on Sunday (day 0) from 08:30-10:00
        "availabilities": [
            {"doctor": doc1_id, "availability": [{"dayOfWeek": 0, "timeSlot": "08:30-10:00", "isAvailable": False}]}
        ],
    }

    solver = AcademicTimetableSolver(data)
    result = solver.build_and_solve()

    print(f"\n[Status] Result Status: {result['status']}")
    print(f"[Message] {result['message']}")
    print(f"[Slots] Total Scheduled Slots: {len(result['slots'])}\n")

    assert result["status"] == "SUCCESS", "Expected solver to succeed!"
    assert len(result["slots"]) == 5, f"Expected 5 total lecture units (2+2+1), got {len(result['slots'])}"

    day_names = {0: "الأحد", 1: "الإثنين", 2: "الثلاثاء", 3: "الأربعاء", 4: "الخميس"}
    for slot in result["slots"]:
        day_name = day_names.get(slot["day_of_week"], slot["day_of_week"])
        room_name = "مدرج 101" if slot["room_id"] == str(room_hall_id) else "مختبر البرمجيات"
        doc_name = "د. أحمد (1)" if slot["doctor_id"] == str(doc1_id) else "د. سارة (2)"
        print(f"  * {day_name} [{slot['time_slot']}] | {doc_name} | {room_name} | نوع: {slot['course_type']}")
        if slot["course_type"] == "PRACTICAL":
            assert slot["room_id"] == str(room_lab_id), "Practical class must be in LAB!"
        if slot["doctor_id"] == str(doc1_id):
            clash = (slot["day_of_week"] == 0 and slot["time_slot"] == "08:30-10:00")
            assert not clash, "Doctor 1 was booked during unavailable time!"

    assert result["validation"]["ok"], result["validation"]
    print("\n[SUCCESS] All Constraints (Hard & Soft) Verified 100% Successfully!")
    print("=" * 60)


# ----------------------------------------------------------------- extended
def _base():
    s1, d1, hall, lab = ObjectId(), ObjectId(), ObjectId(), ObjectId()
    return {
        "stages": [{"_id": s1, "name": "S1", "studentCount": 40}],
        "rooms": [
            {"_id": hall, "roomNumber": "H1", "roomType": "LECTURE_HALL", "capacity": 50},
            {"_id": lab, "roomNumber": "L1", "roomType": "LAB", "capacity": 45},
        ],
        "courses": [{"_id": ObjectId(), "name": "C1", "stage": s1, "assignedDoctor": d1, "type": "THEORY", "creditHours": 2}],
        "availabilities": [],
    }, s1, d1


def test_capacity_diagnostic():
    data, s1, _ = _base()
    data["stages"][0]["studentCount"] = 500
    r = AcademicTimetableSolver(data).build_and_solve()
    assert r["status"] == "INVALID_INPUT"
    assert any(e["code"] == "NO_ROOM" for e in r["diagnostics"]["errors"])
    print("[OK] capacity diagnostic")


def test_doctor_overload():
    data, s1, d1 = _base()
    data["availabilities"] = [{"doctor": d1, "availability": [
        {"dayOfWeek": d, "timeSlot": t, "isAvailable": False}
        for d in range(5) for t in ("08:30-10:00", "10:00-11:30", "11:30-13:00", "13:00-14:30")
        if not (d == 4 and t == "13:00-14:30")]}]
    r = AcademicTimetableSolver(data).build_and_solve()
    assert r["status"] != "SUCCESS"
    assert any(e["code"] == "DOCTOR_OVERLOAD" for e in r["diagnostics"]["errors"])
    print("[OK] doctor overload diagnostic")


def test_fixed_slot():
    data, s1, d1 = _base()
    data["courses"][0]["fixedSlots"] = [{"dayOfWeek": 2, "timeSlot": "10:00-11:30"}]
    r = AcademicTimetableSolver(data).build_and_solve()
    assert r["status"] == "SUCCESS"
    assert any(s["day_of_week"] == 2 and s["time_slot"] == "10:00-11:30" for s in r["slots"])
    print("[OK] fixed slot honoured")


def test_no_gaps_and_spread():
    data, s1, d1 = _base()
    r = AcademicTimetableSolver(data).build_and_solve()
    assert r["stats"]["stage_gaps"] == 0 and r["stats"]["doctor_gaps"] == 0
    days = sorted(s["day_of_week"] for s in r["slots"])
    assert days[1] - days[0] >= 2, f"sessions on adjacent days: {days}"
    print("[OK] no gaps, sessions spread:", days)


def test_determinism():
    data, *_ = _base()
    a = AcademicTimetableSolver(data, num_workers=1).build_and_solve()
    b = AcademicTimetableSolver(data, num_workers=1).build_and_solve()
    assert a["stats"]["objective"] == b["stats"]["objective"]
    print("[OK] deterministic objective")


def test_stress(n_stages=8, n_docs=14, seed=7):
    rnd = random.Random(seed)
    stages = [{"_id": ObjectId(), "name": f"Stage {i+1}", "studentCount": rnd.choice([25, 30, 40, 45])} for i in range(n_stages)]
    docs = [ObjectId() for _ in range(n_docs)]
    rooms = [{"_id": ObjectId(), "roomNumber": f"H{i}", "roomType": "LECTURE_HALL", "capacity": 50} for i in range(5)]
    rooms += [{"_id": ObjectId(), "roomNumber": f"L{i}", "roomType": "LAB", "capacity": 45} for i in range(3)]
    courses, avail = [], []
    for s in stages:
        for k in range(4):
            courses.append({"_id": ObjectId(), "name": f"{s['name']}-T{k}", "stage": s["_id"], "assignedDoctor": rnd.choice(docs),
                            "type": "THEORY", "creditHours": rnd.choice([2, 2, 3])})
        courses.append({"_id": ObjectId(), "name": f"{s['name']}-LAB", "stage": s["_id"], "assignedDoctor": rnd.choice(docs),
                        "type": "PRACTICAL", "creditHours": 1})
    for d in docs:
        avail.append({"doctor": d, "availability": [
            {"dayOfWeek": rnd.randrange(5), "timeSlot": rnd.choice(["08:30-10:00", "13:00-14:30"]), "isAvailable": False} for _ in range(3)]})
    data = {"stages": stages, "rooms": rooms, "courses": courses, "availabilities": avail}
    r = AcademicTimetableSolver(data, time_limit_sec=40).build_and_solve()
    assert r["status"] == "SUCCESS", r["message"]
    assert r["validation"]["ok"], r["validation"]
    st = r["stats"]
    print(f"[OK] stress: {len(courses)} courses, {st['total_sessions']} sessions, "
          f"optimal={st['optimal']} stage_gaps={st['stage_gaps']} doctor_gaps={st['doctor_gaps']} "
          f"time={st['total_time_sec']}s")


def run_extended_tests():
    print("\n[EXTENDED TESTS]")
    for fn in (test_capacity_diagnostic, test_doctor_overload, test_fixed_slot,
               test_no_gaps_and_spread, test_determinism, test_stress):
        fn()
    print("[ALL EXTENDED TESTS PASSED]")


if __name__ == "__main__":
    run_test()
    run_extended_tests()
