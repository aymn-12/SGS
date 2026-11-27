import sys
import time
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

from bson.objectid import ObjectId
from timetable_solver import AcademicTimetableSolver


def assert_zero_hard_conflicts(slots):
    seen_room = set()
    seen_doctor = set()
    seen_stage = set()
    for s in slots:
        rk = (s["room_id"], s["day_of_week"], s["time_slot"])
        dk = (s["doctor_id"], s["day_of_week"], s["time_slot"])
        sk = (s["stage_id"], s["day_of_week"], s["time_slot"])
        assert rk not in seen_room, f"Room clash detected: {rk}"
        assert dk not in seen_doctor, f"Doctor clash detected: {dk}"
        assert sk not in seen_stage, f"Stage clash detected: {sk}"
        seen_room.add(rk)
        seen_doctor.add(dk)
        seen_stage.add(sk)


def run_optimization_tests():
    print("=" * 70)
    print("[TEST] Timetable Solver Gap-Elimination & Speed Suite")
    print("=" * 70)

    six_periods = [
        "08:30-09:30",
        "09:30-10:30",
        "10:30-11:30",
        "11:30-12:30",
        "12:30-13:30",
        "13:30-14:30",
    ]

    # Scenario 1: Single section with 10 lectures across 5 days -> MUST have 0 student gaps
    st1 = ObjectId()
    d1, d2, d3 = ObjectId(), ObjectId(), ObjectId()
    r1, r2, l1 = ObjectId(), ObjectId(), ObjectId()
    data_compact = {
        "time_slots": six_periods,
        "stages": [{"_id": st1, "name": "المرحلة الثانية", "studentCount": 35}],
        "rooms": [
            {"_id": r1, "roomNumber": "قاعة 1", "roomType": "LECTURE_HALL", "capacity": 50, "isAvailable": True},
            {"_id": l1, "roomNumber": "Lab 1", "roomType": "LAB", "capacity": 45, "isAvailable": True},
        ],
        "courses": [
            {"_id": ObjectId(), "name": "مادة 1", "stage": st1, "assignedDoctor": d1, "type": "THEORY", "creditHours": 2},
            {"_id": ObjectId(), "name": "مادة 2", "stage": st1, "assignedDoctor": d2, "type": "THEORY", "creditHours": 2},
            {"_id": ObjectId(), "name": "مختبر 3", "stage": st1, "assignedDoctor": d3, "type": "PRACTICAL", "creditHours": 2},
            {"_id": ObjectId(), "name": "مادة 4", "stage": st1, "assignedDoctor": d1, "type": "THEORY", "creditHours": 2},
            {"_id": ObjectId(), "name": "مختبر 5", "stage": st1, "assignedDoctor": d2, "type": "PRACTICAL", "creditHours": 2},
        ],
        "availabilities": [],
    }
    res1 = AcademicTimetableSolver(data_compact).build_and_solve()
    assert res1["status"] == "SUCCESS"
    assert len(res1["slots"]) == 10
    assert_zero_hard_conflicts(res1["slots"])
    gaps1 = res1["metrics"]["student_gaps"]
    print(f"[Scenario 1 - 10h Compact] Status={res1['status']} | Gaps={gaps1} | Time={res1['metrics']['solve_seconds']}s")
    assert gaps1 == 0, f"Expected 0 waiting gaps for compact schedule, got {gaps1}"

    # Verify theory courses preferred LECTURE_HALL over LAB
    theory_in_lab = [s for s in res1["slots"] if s["course_type"] == "THEORY" and s["room_id"] == str(l1)]
    assert len(theory_in_lab) == 0, "Expected THEORY courses to use Lecture Hall when available"

    # Scenario 2: Full 4 Stages x 2 Sections = 8 Sections, 32 Courses (64 sessions) -> < 3s & minimal/zero gaps
    stages = [{"_id": ObjectId(), "name": f"Stage {i}", "studentCount": 35} for i in range(8)]
    doctors = [ObjectId() for _ in range(6)]
    rooms = [
        {"_id": r1, "roomNumber": "قاعة 1", "roomType": "LECTURE_HALL", "capacity": 50, "isAvailable": True},
        {"_id": r2, "roomNumber": "قاعة 2", "roomType": "LECTURE_HALL", "capacity": 50, "isAvailable": True},
        {"_id": l1, "roomNumber": "Lab 1", "roomType": "LAB", "capacity": 45, "isAvailable": True},
        {"_id": ObjectId(), "roomNumber": "Lab 2", "roomType": "LAB", "capacity": 45, "isAvailable": True},
        {"_id": ObjectId(), "roomNumber": "Lab 3", "roomType": "LAB", "capacity": 45, "isAvailable": True},
    ]
    courses = []
    for s_idx, st in enumerate(stages):
        for c_idx in range(4):
            courses.append({
                "_id": ObjectId(),
                "name": f"Course {s_idx}_{c_idx}",
                "stage": st["_id"],
                "assignedDoctor": doctors[(s_idx * 2 + c_idx) % len(doctors)],
                "type": "PRACTICAL" if c_idx % 2 == 1 else "THEORY",
                "creditHours": 2,
            })

    t0 = time.perf_counter()
    res2 = AcademicTimetableSolver({
        "time_slots": six_periods,
        "stages": stages,
        "rooms": rooms,
        "courses": courses,
        "availabilities": [],
    }).build_and_solve()
    elapsed = round(time.perf_counter() - t0, 3)

    assert res2["status"] == "SUCCESS"
    assert len(res2["slots"]) == 64
    assert_zero_hard_conflicts(res2["slots"])
    gaps2 = res2["metrics"]["student_gaps"]
    print(f"[Scenario 2 - 8 Sections / 64 Slots] Status={res2['status']} | Gaps={gaps2} | Time={elapsed}s ({res2['metrics']['solver_status']})")
    assert gaps2 <= 2, f"Expected <=2 waiting gaps across all 8 sections, got {gaps2}"
    assert elapsed < 5.0, f"Expected fast solve < 5s, took {elapsed}s"

    print("\nALL_OPTIMIZATION_TESTS_PASSED")


if __name__ == "__main__":
    run_optimization_tests()
