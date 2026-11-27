import sys
import time
import random
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

from bson.objectid import ObjectId
from timetable_solver import AcademicTimetableSolver


def test_decomposition_multi_department():
    """تفكيك المسألة تلقائياً عند وجود أقسام بقاعات منفصلة."""
    stages, rooms, courses = [], [], []
    for dept in ("CS", "MECH", "CIVIL"):
        s = ObjectId()
        d = ObjectId()
        h = ObjectId()
        stages.append({"_id": s, "name": f"{dept}-Stage1", "department": dept, "studentCount": 30})
        rooms.append({"_id": h, "roomNumber": f"{dept}-H1", "roomType": "LECTURE_HALL", "capacity": 40, "allowedDepartments": [dept]})
        courses.append({"_id": ObjectId(), "name": f"{dept}-C1", "department": dept, "stage": s, "assignedDoctor": d, "type": "THEORY", "creditHours": 2})

    r = AcademicTimetableSolver({"stages": stages, "rooms": rooms, "courses": courses, "availabilities": []}).build_and_solve()
    assert r["status"] == "SUCCESS", r
    assert r["validation"]["ok"], r["validation"]
    assert r["stats"].get("components") == 3, f"Expected 3 decomposed components, got {r['stats'].get('components')}"
    print(f"[OK] Phase B: decomposition split 3 departments -> components={r['stats']['components']} in {r['stats']['total_time_sec']}s")


def test_portfolio_seeds():
    s1, s2 = ObjectId(), ObjectId()
    d1, d2 = ObjectId(), ObjectId()
    h1, l1 = ObjectId(), ObjectId()
    data = {
        "stages": [
            {"_id": s1, "name": "S1", "studentCount": 30},
            {"_id": s2, "name": "S2", "studentCount": 30},
        ],
        "rooms": [
            {"_id": h1, "roomNumber": "H1", "roomType": "LECTURE_HALL", "capacity": 40},
            {"_id": l1, "roomNumber": "L1", "roomType": "LAB", "capacity": 40},
        ],
        "courses": [
            {"_id": ObjectId(), "name": "C1", "stage": s1, "assignedDoctor": d1, "type": "THEORY", "creditHours": 2},
            {"_id": ObjectId(), "name": "C2", "stage": s1, "assignedDoctor": d2, "type": "PRACTICAL", "creditHours": 2},
            {"_id": ObjectId(), "name": "C3", "stage": s2, "assignedDoctor": d2, "type": "THEORY", "creditHours": 2},
        ],
        "availabilities": [],
    }
    r = AcademicTimetableSolver(data, portfolio_seeds=[42, 7, 101], time_limit_sec=15).build_and_solve()
    assert r["status"] == "SUCCESS"
    assert r["validation"]["ok"]
    print(f"[OK] Phase B: portfolio multi-seed solved obj={r['stats']['objective']} gap={r['stats'].get('gap_pct')}%")


def test_300_courses_scalability():
    """300 مادة، 30 مرحلة، 60 دكتورًا، 30 قاعة — حل صالح في < 60 ثانية."""
    rnd = random.Random(7)
    slots_6 = ["08:30-09:30", "09:30-10:30", "10:30-11:30", "11:30-12:30", "12:30-13:30", "13:30-14:30"]
    stages = [{"_id": ObjectId(), "name": f"Stage {i+1}", "studentCount": rnd.choice([25, 30, 40, 45])} for i in range(30)]
    docs = [ObjectId() for _ in range(60)]
    rooms = [{"_id": ObjectId(), "roomNumber": f"H{i}", "roomType": "LECTURE_HALL", "capacity": 50} for i in range(20)]
    rooms += [{"_id": ObjectId(), "roomNumber": f"L{i}", "roomType": "LAB", "capacity": 45} for i in range(10)]
    courses, avail = [], []
    for s in stages:
        for k in range(8):
            courses.append({
                "_id": ObjectId(),
                "name": f"{s['name']}-T{k}",
                "stage": s["_id"],
                "assignedDoctor": rnd.choice(docs),
                "type": "THEORY",
                "creditHours": rnd.choice([1, 2, 2]),
            })
        for k in range(2):
            courses.append({
                "_id": ObjectId(),
                "name": f"{s['name']}-L{k}",
                "stage": s["_id"],
                "assignedDoctor": rnd.choice(docs),
                "type": "PRACTICAL",
                "creditHours": 1,
            })
    for d in docs:
        avail.append({
            "doctor": d,
            "availability": [
                {"dayOfWeek": rnd.randrange(5), "timeSlot": rnd.choice(["08:30-09:30", "13:30-14:30"]), "isAvailable": False}
                for _ in range(3)
            ],
        })

    data = {"stages": stages, "rooms": rooms, "courses": courses, "availabilities": avail, "time_slots": slots_6}
    t0 = time.time()
    r = AcademicTimetableSolver(data, time_limit_sec=55).build_and_solve()
    elapsed = round(time.time() - t0, 3)

    assert r["status"] == "SUCCESS", r
    assert r["validation"]["ok"], r["validation"]
    assert elapsed < 60.0, f"300-course solve exceeded 60s: {elapsed}s"
    st = r["stats"]
    print(
        f"[OK] Phase B: 300 courses ({st['total_sessions']} sessions) -> time={elapsed}s "
        f"gap={st.get('gap_pct')}% stage_gaps={st['stage_gaps']} doc_gaps={st['doctor_gaps']}"
    )


if __name__ == "__main__":
    print("=" * 60)
    print("[PHASE B TESTS] Decomposition, LNS + Warm Start, Portfolio, 300 Courses")
    print("=" * 60)
    test_decomposition_multi_department()
    test_portfolio_seeds()
    test_300_courses_scalability()
    print("[ALL PHASE B TESTS PASSED]")
