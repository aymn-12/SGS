import sys
import random
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

from bson.objectid import ObjectId
from timetable_solver import AcademicTimetableSolver, SolverConfig


def test_configurable_weights_and_lexicographic_40_courses():
    """40 مادة: أهداف Lexicographic + أوزان من config، وفجوة <= 2% خلال <= 20 ثانية."""
    rnd = random.Random(7)
    stages = [{"_id": ObjectId(), "name": f"Stage {i+1}", "studentCount": rnd.choice([25, 30, 40, 45])} for i in range(8)]
    docs = [ObjectId() for _ in range(14)]
    rooms = [{"_id": ObjectId(), "roomNumber": f"H{i}", "roomType": "LECTURE_HALL", "capacity": 50} for i in range(5)]
    rooms += [{"_id": ObjectId(), "roomNumber": f"L{i}", "roomType": "LAB", "capacity": 45} for i in range(3)]
    courses, avail = [], []
    for s in stages:
        for k in range(4):
            courses.append({
                "_id": ObjectId(),
                "name": f"{s['name']}-T{k}",
                "stage": s["_id"],
                "assignedDoctor": rnd.choice(docs),
                "type": "THEORY",
                "creditHours": rnd.choice([2, 2, 3]),
            })
        courses.append({
            "_id": ObjectId(),
            "name": f"{s['name']}-LAB",
            "stage": s["_id"],
            "assignedDoctor": rnd.choice(docs),
            "type": "PRACTICAL",
            "creditHours": 1,
        })
    for d in docs:
        avail.append({
            "doctor": d,
            "availability": [
                {"dayOfWeek": rnd.randrange(5), "timeSlot": rnd.choice(["08:30-10:00", "13:00-14:30"]), "isAvailable": False}
                for _ in range(3)
            ],
        })

    cfg = SolverConfig.from_dict({
        "time_limit_sec": 20.0,
        "lexicographic": True,
        "rel_gap_limit": 0.02,
        "w_stage_gap": 12,
        "w_doctor_gap": 6,
        "w_fairness": 5,
    })
    r = AcademicTimetableSolver({"stages": stages, "rooms": rooms, "courses": courses, "availabilities": avail}, config=cfg).build_and_solve()
    assert r["status"] == "SUCCESS", r
    assert r["validation"]["ok"], r["validation"]
    st = r["stats"]
    assert st["total_time_sec"] <= 20.0, f"Exceeded 20s: {st['total_time_sec']}s"
    assert st["gap_pct"] <= 2.0, f"Expected gap <= 2%, got {st['gap_pct']}%"
    assert "fairness_report" in r and "fairness_score" in r["fairness_report"]
    print(f"[OK] Phase C: 40 courses lexicographic -> time={st['total_time_sec']}s gap={st['gap_pct']}% stage_gaps={st['stage_gaps']} doc_gaps={st['doctor_gaps']}")


def test_doctor_load_and_bad_slot_fairness():
    """فرق الحمل بين الدكاترة غير المقيدين <= مادة واحدة، وتوزيع عادل للفترات السيئة."""
    stages = [{"_id": ObjectId(), "name": f"Stage {i+1}", "studentCount": 30} for i in range(3)]
    docs = [ObjectId() for _ in range(4)]
    rooms = [{"_id": ObjectId(), "roomNumber": f"H{i}", "roomType": "LECTURE_HALL", "capacity": 40} for i in range(3)]
    # 9 مواد موزعة على مجموعة الدكاترة الأربعة (الحد الأدنى للفرق = 3 - 2 = 1 مادة)
    courses = [
        {
            "_id": ObjectId(),
            "name": f"Course-{idx}",
            "stage": stages[idx % 3]["_id"],
            "eligibleDoctors": docs,
            "type": "THEORY",
            "creditHours": 2,
        }
        for idx in range(9)
    ]

    r = AcademicTimetableSolver({"stages": stages, "rooms": rooms, "courses": courses, "availabilities": []}, time_limit_sec=15).build_and_solve()
    assert r["status"] == "SUCCESS", r
    assert r["validation"]["ok"], r["validation"]
    fr = r["fairness_report"]
    assert fr["unconstrained_course_diff"] <= 1, f"Expected course diff <= 1, got {fr}"
    assert fr["bad_slots_diff"] <= 2, f"Expected balanced bad slots, got {fr}"
    print(f"[OK] Phase D: fairness report -> course_diff={fr['unconstrained_course_diff']} bad_diff={fr['bad_slots_diff']} score={fr['fairness_score']}")


if __name__ == "__main__":
    print("=" * 60)
    print("[PHASE C & D TESTS] Lexicographic Multi-Objective & Fairness")
    print("=" * 60)
    test_configurable_weights_and_lexicographic_40_courses()
    test_doctor_load_and_bad_slot_fairness()
    print("[ALL PHASE C & D TESTS PASSED]")
