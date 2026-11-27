import sys
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')

import json
import time
from database import Database
from timetable_solver import AcademicTimetableSolver


def run_single(timetable_id: str, department: str, semester: str):
    start_time = time.time()
    db = Database()
    data = db.get_department_data(department, semester)

    solver = AcademicTimetableSolver(data)
    result = solver.build_and_solve()
    elapsed = round(time.time() - start_time, 2)

    if result["status"] == "SUCCESS" and result["slots"]:
        db.save_generated_slots(timetable_id, result["slots"])

    payload = {
        "timetableId": timetable_id,
        "status": result["status"],
        "message": result["message"],
        "slotsCount": len(result.get("slots", [])),
        "elapsedSeconds": elapsed,
    }
    print(json.dumps(payload, ensure_ascii=False))


if __name__ == "__main__":
    if len(sys.argv) < 4:
        print(json.dumps({"status": "ERROR", "message": "بيانات التشغيل غير مكتملة", "slotsCount": 0}, ensure_ascii=False))
        sys.exit(1)

    run_single(sys.argv[1], sys.argv[2], sys.argv[3])
