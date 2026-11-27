# -*- coding: utf-8 -*-
"""
AcademicTimetableSolver v3 (Phase A Foundation) — Google OR-Tools CP-SAT.

القيود الإلزامية (Hard Constraints):
  H1  كل مادة تأخذ مجموع ساعاتها بالضبط (كحصص منفردة أو كتل متتالية)
  H2  قاعة واحدة لمحاضرة واحدة في كل خانة زمنية
  H3  لا تعارض في جدول المرحلة/الشعبة (بما يشمل المواد المشتركة بين عدة مراحل)
  H4  لا تعارض في جدول الأستاذ، مع احترام أقصى عدد أيام أسبوعية وأقصى جلسات متتالية
  H5  توجيه القاعات حسب نوع المادة (نظري/نشاط للقاعات، عملي للمختبرات)
  H6  سعة القاعة ≥ عدد طلبة الشعبة (أو مجموع الشُعب للمواد المشتركة)
  H7  احترام أوقات التوقف (الأستاذ، القاعة/الصيانة، الشعبة، الصلاة/الاستراحة، الأيام القصيرة)
  H8  الحد الأقصى اليومي للجلسات (المادة / الشعبة / الأستاذ)
  H9  احترام المواعيد الثابتة والمقفلة (fixedSlots / lockedSlots)
  H10 احترام تخصيص القاعات للأقسام (allowedDepartments / reservedDepartments)
"""
from __future__ import annotations

import math
import time
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Set, Tuple

from ortools.sat.python import cp_model

DEFAULT_TIME_SLOTS = ["08:30-10:00", "10:00-11:30", "11:30-13:00", "13:00-14:30"]
DAY_NAMES_AR = {
    0: "الأحد",
    1: "الإثنين",
    2: "الثلاثاء",
    3: "الأربعاء",
    4: "الخميس",
    5: "الجمعة",
    6: "السبت",
}
THEORY_ROOM_TYPES = {"LECTURE_HALL", "CLASSROOM"}
PRACTICAL_ROOM_TYPES = {"LAB"}
PRACTICAL_ALIASES = {"PRACTICAL", "LAB", "LABORATORY"}


@dataclass
class SolverConfig:
    days: List[int] = field(default_factory=lambda: [0, 1, 2, 3, 4])
    time_slots: List[str] = field(default_factory=lambda: list(DEFAULT_TIME_SLOTS))
    time_limit_sec: float = 30.0
    num_workers: int = 8
    random_seed: int = 42
    max_doctor_per_day: Optional[int] = 3
    max_stage_per_day: Optional[int] = None
    # أوزان الأهداف المرنة (قابلة للتهيئة من config أو API)
    w_stage_gap: int = 10
    w_doctor_gap: int = 5
    w_early: int = 1
    w_balance: int = 4
    w_adjacent_days: int = 3
    w_room_waste: int = 1
    w_preferred: int = 2
    w_fairness: int = 4
    w_disruption: int = 25
    allow_relaxation: bool = True
    rel_gap_limit: float = 0.05
    lexicographic: bool = True
    lex_tolerance: int = 0
    bad_slot_indices: Optional[Tuple[int, ...]] = None
    enable_symmetry_breaking: bool = True
    enable_implied_constraints: bool = True
    enable_decomposition: bool = True
    enable_two_stage: bool = True
    enable_lns: bool = True
    lns_iterations: int = 8
    lns_destroy_ratio: float = 0.25
    portfolio_seeds: Optional[List[int]] = None
    week_index: Optional[int] = None

    @classmethod
    def from_dict(cls, cfg_dict: Optional[Dict[str, Any]]) -> "SolverConfig":
        if not cfg_dict:
            return cls()
        valid = {f.name for f in cls.__dataclass_fields__.values()}
        filtered = {k: v for k, v in cfg_dict.items() if k in valid}
        return cls(**filtered)


class _EarlyQualityStopCallback(cp_model.CpSolverSolutionCallback):
    """إيقاف البحث مبكراً بعد مهلة تحسين كافية عند الوصول لصفر فجوات في النماذج الكبيرة."""

    def __init__(self, gap_vars: List[Any], min_refine_sec: float = 3.0, fallback_sec: float = 4.0):
        super().__init__()
        self._gap_vars = gap_vars
        self._min_refine_sec = min_refine_sec
        self._fallback_sec = fallback_sec
        self._started = time.perf_counter()

    def on_solution_callback(self):
        elapsed = time.perf_counter() - self._started
        if elapsed < self._min_refine_sec:
            return
        gaps = sum(self.Value(v) for v in self._gap_vars)
        if gaps == 0 or (gaps <= 1 and elapsed >= self._fallback_sec):
            self.StopSearch()


class AcademicTimetableSolver:
    def __init__(
        self,
        data: Dict[str, Any],
        config: Optional[SolverConfig] = None,
        previous_solution: Optional[List[Dict[str, Any]]] = None,
        changes: Optional[Dict[str, Any]] = None,
        **overrides,
    ):
        self.data = data
        self.cfg = config or SolverConfig()
        if config is None:
            if "days" not in overrides and data.get("days"):
                self.cfg.days = [int(d) for d in data["days"]]
            if "time_slots" not in overrides and data.get("time_slots"):
                self.cfg.time_slots = [str(s).strip() for s in data["time_slots"]]
        for k, v in overrides.items():
            if not hasattr(self.cfg, k):
                raise TypeError(f"Unknown solver option: {k}")
            setattr(self.cfg, k, v)

        self.previous_solution = previous_solution or data.get("previous_solution") or []
        self.changes = changes or data.get("changes") or {}

        # دعم توقيت أسبوعي مختلف (weekProfiles) عند تحديد week_index أو في data
        week_idx = self.cfg.week_index if self.cfg.week_index is not None else data.get("weekIndex")
        week_profiles = data.get("weekProfiles") or {}
        if week_idx is not None and str(week_idx) in week_profiles:
            prof = week_profiles[str(week_idx)]
            if prof.get("days"):
                self.cfg.days = [int(d) for d in prof["days"]]
            if prof.get("time_slots"):
                self.cfg.time_slots = [str(s).strip() for s in prof["time_slots"]]

        self.D = len(self.cfg.days)
        self.T = len(self.cfg.time_slots)
        self._slot_idx: Dict[str, int] = {s.strip(): i for i, s in enumerate(self.cfg.time_slots)}
        self._day_idx: Dict[int, int] = {d: i for i, d in enumerate(self.cfg.days)}
        self.errors: List[Dict[str, Any]] = []
        self.warnings: List[Dict[str, Any]] = []
        self._normalize()

    # ------------------------------------------------------------------ input
    @staticmethod
    def _s(v) -> Optional[str]:
        return None if v is None else str(v)

    def _parse_slot(self, item) -> Optional[Tuple[int, int]]:
        if isinstance(item, (list, tuple)) and len(item) == 2:
            d_raw, t_raw = item
        elif isinstance(item, dict):
            d_raw = item.get("dayOfWeek")
            t_raw = item.get("timeSlot")
            if t_raw is None and item.get("slotIndex") is not None:
                try:
                    d = int(d_raw)
                    t = int(item.get("slotIndex"))
                    if d in self._day_idx and 0 <= t < self.T:
                        return self._day_idx[d], t
                except (TypeError, ValueError):
                    return None
        else:
            return None

        try:
            d = int(d_raw)
        except (TypeError, ValueError):
            return None

        if isinstance(t_raw, int) and 0 <= t_raw < self.T:
            t = t_raw
        else:
            t = self._slot_idx.get(str(t_raw or "").strip())
        if d not in self._day_idx or t is None:
            return None
        return self._day_idx[d], t

    def _normalize(self):
        data = self.data

        # 1. قيود التقويم العامة: وقت الصلاة/الاستراحة والأيام القصيرة
        self.global_blocked: Set[Tuple[int, int]] = set()
        for it in data.get("prayerSlots", []) + data.get("breakSlots", []):
            if isinstance(it, str):
                t = self._slot_idx.get(it.strip())
                if t is not None:
                    for di in range(self.D):
                        self.global_blocked.add((di, t))
            elif isinstance(it, dict) and it.get("dayOfWeek") is None and it.get("timeSlot"):
                t = self._slot_idx.get(str(it["timeSlot"]).strip())
                if t is not None:
                    for di in range(self.D):
                        self.global_blocked.add((di, t))
            else:
                p = self._parse_slot(it)
                if p:
                    self.global_blocked.add(p)

        short_days = data.get("shortDays") or {}
        for d_key, max_slots in short_days.items():
            try:
                d_val = int(d_key)
                limit = int(max_slots)
            except (TypeError, ValueError):
                continue
            if d_val in self._day_idx:
                di = self._day_idx[d_val]
                for t in range(max(0, limit), self.T):
                    self.global_blocked.add((di, t))

        # 2. المراحل والشُعب
        self.stages: Dict[str, Dict[str, Any]] = {}
        self.stage_blocked: Set[Tuple[str, int, int]] = set()
        for s in data.get("stages", []):
            sid = self._s(s["_id"])
            self.stages[sid] = {
                "id": sid,
                "name": s.get("name", sid),
                "section": s.get("section", ""),
                "department": str(s.get("department") or "").strip(),
                "count": int(s.get("studentCount") or 0),
                "parentStage": self._s(s.get("parentStage")),
            }
            for it in s.get("blockedSlots", []):
                p = self._parse_slot(it)
                if p:
                    self.stage_blocked.add((sid, *p))
            for d_key, max_slots in (s.get("shortDays") or {}).items():
                try:
                    d_val, limit = int(d_key), int(max_slots)
                except (TypeError, ValueError):
                    continue
                if d_val in self._day_idx:
                    di = self._day_idx[d_val]
                    for t in range(max(0, limit), self.T):
                        self.stage_blocked.add((sid, di, t))

        # 3. القاعات وقيود الصيانة وتخصيص الأقسام
        self.rooms: List[Dict[str, Any]] = []
        self.room_idx_by_id: Dict[str, int] = {}
        self.room_unavail: Set[Tuple[int, int, int]] = set()
        for r in data.get("rooms", []):
            if not r.get("isAvailable", True):
                continue
            rid = self._s(r["_id"])
            ri = len(self.rooms)
            allowed_depts = {
                str(d).strip()
                for d in (r.get("allowedDepartments") or r.get("reservedDepartments") or [])
                if str(d).strip()
            }
            self.rooms.append({
                "id": rid,
                "name": r.get("roomNumber", rid),
                "type": str(r.get("roomType", "LECTURE_HALL")).upper(),
                "cap": int(r.get("capacity") or 0),
                "allowed_depts": allowed_depts,
            })
            self.room_idx_by_id[rid] = ri
            for it in (r.get("unavailableSlots") or []) + (r.get("maintenanceSlots") or []):
                p = self._parse_slot(it)
                if p:
                    self.room_unavail.add((ri, *p))

        # 4. تفرغ الدكاترة وقيودهم (الحد الأسبوعي للأيام / الجلسات المتتالية)
        self.doc_unavail: Set[Tuple[str, int, int]] = set()
        self.doc_preferred: Set[Tuple[str, int, int]] = set()
        self.doc_rules: Dict[str, Dict[str, Optional[int]]] = defaultdict(
            lambda: {"max_days": None, "max_consecutive": None, "max_per_day": None}
        )

        for d in data.get("doctors", []):
            doc = self._s(d.get("_id") or d.get("id"))
            if not doc:
                continue
            if d.get("maxDaysPerWeek") is not None:
                self.doc_rules[doc]["max_days"] = int(d["maxDaysPerWeek"])
            if d.get("maxConsecutiveSessions") is not None:
                self.doc_rules[doc]["max_consecutive"] = int(d["maxConsecutiveSessions"])
            if d.get("maxPerDay") is not None:
                self.doc_rules[doc]["max_per_day"] = int(d["maxPerDay"])

        for a in data.get("availabilities", []):
            doc = self._s(a.get("doctor"))
            if not doc:
                continue
            if a.get("maxDaysPerWeek") is not None:
                self.doc_rules[doc]["max_days"] = int(a["maxDaysPerWeek"])
            if a.get("maxConsecutiveSessions") is not None:
                self.doc_rules[doc]["max_consecutive"] = int(a["maxConsecutiveSessions"])
            if a.get("maxPerDay") is not None:
                self.doc_rules[doc]["max_per_day"] = int(a["maxPerDay"])
            for it in a.get("availability", []):
                p = self._parse_slot(it)
                if not p:
                    self.warnings.append({"code": "BAD_AVAILABILITY_SLOT", "doctor": doc, "item": str(it)})
                    continue
                if not it.get("isAvailable", True):
                    self.doc_unavail.add((doc, *p))
                elif it.get("isPreferred"):
                    self.doc_preferred.add((doc, *p))

        # 5. المواد الدراسية (مع دعم الكتل المتتالية، المواد المشتركة، والدكاترة المرشحين)
        self.courses: List[Dict[str, Any]] = []
        self.course_idx_by_id: Dict[str, int] = {}
        for c in data.get("courses", []):
            hours = int(c.get("creditHours") or 0)
            if hours <= 0:
                self.warnings.append({"code": "ZERO_HOURS", "course": c.get("name")})
                continue
            raw_type = str(c.get("type", "THEORY")).upper()
            ctype = "PRACTICAL" if raw_type in PRACTICAL_ALIASES else "THEORY"
            output_type = raw_type if raw_type in ("THEORY", "PRACTICAL", "ACTIVITY") else ctype

            primary_stage = self._s(c.get("stage"))
            shared_raw = c.get("sharedStages") or c.get("stages") or []
            stage_list: List[str] = []
            if primary_stage:
                stage_list.append(primary_stage)
            for sid in shared_raw:
                s_str = self._s(sid)
                if s_str and s_str not in stage_list:
                    stage_list.append(s_str)

            dept = str(c.get("department") or "").strip()
            if not dept and primary_stage and primary_stage in self.stages:
                dept = self.stages[primary_stage]["department"]

            fixed = [p for p in (self._parse_slot(i) for i in (c.get("fixedSlots") or [])) if p]
            locked = [p for p in (self._parse_slot(i) for i in (c.get("lockedSlots") or [])) if p]
            for lp in locked:
                if lp not in fixed:
                    fixed.append(lp)

            # حساب تقسيم الكتل المتتالية للعملي أو المواد ذات الكتل
            consec_len = int(c.get("consecutiveBlock") or c.get("blockSize") or 0)
            if consec_len <= 1 and c.get("isConsecutive") and hours >= 2:
                consec_len = min(hours, 3)

            blocks: List[int] = []
            if consec_len >= 2:
                rem = hours
                while rem >= consec_len:
                    blocks.append(consec_len)
                    rem -= consec_len
                while rem > 0:
                    blocks.append(1)
                    rem -= 1
            else:
                blocks = [1] * hours

            eligible_docs = [self._s(d) for d in (c.get("eligibleDoctors") or []) if self._s(d)]
            assigned_doc = self._s(c.get("assignedDoctor"))
            if assigned_doc and eligible_docs and assigned_doc not in eligible_docs:
                eligible_docs.insert(0, assigned_doc)

            ci = len(self.courses)
            cid = self._s(c["_id"])
            self.course_idx_by_id[cid] = ci
            self.courses.append({
                "id": cid,
                "name": c.get("name", ""),
                "department": dept,
                "stage": primary_stage,
                "stages": stage_list,
                "doctor": assigned_doc,
                "eligible_doctors": eligible_docs,
                "type": ctype,
                "output_type": output_type,
                "hours": hours,
                "blocks": blocks,
                "fixed": fixed,
                "locked": set(locked),
                "needed_capacity": c.get("neededCapacity"),
                "rooms": [],
            })

    # ------------------------------------------------------------- validation
    def _err(self, code: str, msg: str, suggestion: str = "", **kw):
        entry = {"code": code, "message": msg, **kw}
        if suggestion:
            entry["suggestion"] = suggestion
        self.errors.append(entry)

    def _course_needed_capacity(self, c: Dict[str, Any]) -> int:
        if c.get("needed_capacity") is not None:
            return int(c["needed_capacity"])
        return sum(self.stages[sid]["count"] for sid in c["stages"] if sid in self.stages)

    def _prevalidate(self) -> bool:
        self.errors.clear()
        total_cells = self.D * self.T
        available_global_cells = total_cells - len(self.global_blocked)
        doc_hours: Dict[str, int] = defaultdict(int)
        stage_hours: Dict[str, int] = defaultdict(int)
        cat_hours: Dict[str, int] = {"THEORY": 0, "PRACTICAL": 0}

        for c in self.courses:
            missing_stages = [sid for sid in c["stages"] if sid not in self.stages]
            if not c["stages"] or missing_stages:
                self._err(
                    "STAGE_NOT_FOUND",
                    f"المرحلة غير موجودة للمادة: {c['name']}",
                    suggestion="تأكد من ربط المادة بمرحلة وشعبة صحيحة.",
                    course=c["name"],
                )
                continue

            needed_cap = self._course_needed_capacity(c)
            allowed = PRACTICAL_ROOM_TYPES if c["type"] == "PRACTICAL" else THEORY_ROOM_TYPES
            dept = c["department"]
            c["rooms"] = [
                ri
                for ri, r in enumerate(self.rooms)
                if r["type"] in allowed
                and r["cap"] >= needed_cap
                and (not r["allowed_depts"] or not dept or dept in r["allowed_depts"])
            ]
            if not c["rooms"]:
                self._err(
                    "NO_ROOM",
                    f"لا توجد قاعة مناسبة ({'/'.join(sorted(allowed))}، سعة ≥ {needed_cap}) للمادة: {c['name']}",
                    suggestion="أضف قاعة/مختبر بسعة كافية ومصرّح لهذا القسم، أو قسّم الشعبة.",
                    course=c["name"],
                    needed_capacity=needed_cap,
                    room_types=sorted(allowed),
                )

            if c["doctor"] is None and not c["eligible_doctors"]:
                self.warnings.append({"code": "NO_DOCTOR", "course": c["name"]})
            elif c["doctor"] is not None:
                doc_hours[c["doctor"]] += c["hours"]

            for sid in c["stages"]:
                stage_hours[sid] += c["hours"]
            cat_hours[c["type"]] += c["hours"]

            if c["hours"] > available_global_cells:
                self._err(
                    "HOURS_EXCEED_WEEK",
                    f"ساعات المادة ({c['hours']}) أكبر من خانات الأسبوع المتاحة ({available_global_cells}): {c['name']}",
                    suggestion="قلّل ساعات المادة أو افتح فترات إضافية في الدوام.",
                    course=c["name"],
                )

            # التحقق من إمكانية وجود كتلة متتالية بدون المرور باستراحة/صلاة
            max_block = max(c["blocks"]) if c["blocks"] else 1
            if max_block >= 2:
                has_valid_block_window = False
                for di in range(self.D):
                    for t in range(self.T - max_block + 1):
                        if any((di, t + off) in self.global_blocked for off in range(max_block)):
                            continue
                        if any((sid, di, t + off) in self.stage_blocked for sid in c["stages"] for off in range(max_block)):
                            continue
                        if c["doctor"] and any((c["doctor"], di, t + off) in self.doc_unavail for off in range(max_block)):
                            continue
                        has_valid_block_window = True
                        break
                    if has_valid_block_window:
                        break
                if not has_valid_block_window:
                    self._err(
                        "CONSECUTIVE_BLOCK_IMPOSSIBLE",
                        f"لا توجد {max_block} فترات متتالية متاحة للمادة العملية: {c['name']}",
                        suggestion="وسّع أوقات تفرغ الأستاذ أو أزل فترات التوقف التي تقطع الكتلة المتتالية.",
                        course=c["name"],
                    )

            for (di, t) in c["fixed"]:
                if (di, t) in self.global_blocked:
                    self._err(
                        "FIXED_IN_BREAK",
                        f"موعد ثابت يقع في وقت استراحة أو خارج الدوام للمادة: {c['name']}",
                        suggestion="انقل الموعد الثابت إلى فترة تدريس فعالة.",
                        course=c["name"],
                    )
                if c["doctor"] and (c["doctor"], di, t) in self.doc_unavail:
                    self._err(
                        "FIXED_VS_UNAVAILABLE",
                        f"موعد ثابت يتعارض مع عدم توفر الدكتور: {c['name']}",
                        suggestion="عدّل تفرغ الأستاذ أو غيّر الموعد الثابت.",
                        course=c["name"],
                    )
                if any((sid, di, t) in self.stage_blocked for sid in c["stages"]):
                    self._err(
                        "FIXED_VS_STAGE_BLOCKED",
                        f"موعد ثابت يتعارض مع حظر وقت للشعبة في مادة: {c['name']}",
                        course=c["name"],
                    )

        # التحقق من طاقة الدكاترة + حد الأيام الأسبوعية
        for doc, h in doc_hours.items():
            blocked_slots = set(self.global_blocked)
            blocked_slots.update((di, t) for (d, di, t) in self.doc_unavail if d == doc)
            free = total_cells - len(blocked_slots)
            if h > free:
                self._err(
                    "DOCTOR_OVERLOAD",
                    f"الدكتور {doc} لديه {h} محاضرة والمتاح {free} خانة فقط",
                    suggestion="زد أوقات تفرغ الدكتور أو وزّع بعض مواده على دكتور آخر.",
                    doctor=doc,
                    hours=h,
                    free=free,
                )
            max_days = self.doc_rules[doc]["max_days"]
            if max_days is not None:
                day_cap = self.doc_rules[doc]["max_per_day"] or self.cfg.max_doctor_per_day or self.T
                max_consec = self.doc_rules[doc]["max_consecutive"] or self.T
                effective_daily = min(day_cap, self.T)
                if h > max_days * effective_daily:
                    self._err(
                        "DOCTOR_MAX_DAYS_EXCEEDED",
                        f"الدكتور {doc} مكلّف بـ {h} ساعات والحد الأقصى ({max_days} أيام × {effective_daily} حصص) لا يكفي",
                        suggestion="ارفع حد أيام حضور الدكتور أو خفّف نصابه.",
                        doctor=doc,
                    )
                if max_consec <= 0:
                    self._err("INVALID_DOCTOR_RULE", f"الحد الأقصى للجلسات المتتالية غير صالح للدكتور {doc}")

        for sid, h in stage_hours.items():
            if sid not in self.stages:
                continue
            blocked_slots = set(self.global_blocked)
            blocked_slots.update((di, t) for (s, di, t) in self.stage_blocked if s == sid)
            free = total_cells - len(blocked_slots)
            if h > free:
                self._err(
                    "STAGE_OVERLOAD",
                    f"{self.stages[sid]['name']}: {h} محاضرة والمتاح {free}",
                    suggestion="خفّف ساعات الشعبة أو افتح فترات إضافية.",
                    stage=sid,
                    hours=h,
                    free=free,
                )

        for cat, types in (("THEORY", THEORY_ROOM_TYPES), ("PRACTICAL", PRACTICAL_ROOM_TYPES)):
            matching_rooms = [ri for ri, r in enumerate(self.rooms) if r["type"] in types]
            total_cat_slots = 0
            for ri in matching_rooms:
                blocked = set(self.global_blocked)
                blocked.update((di, t) for (r_idx, di, t) in self.room_unavail if r_idx == ri)
                total_cat_slots += total_cells - len(blocked)
            if cat_hours[cat] > total_cat_slots:
                self._err(
                    "ROOM_CAPACITY_EXCEEDED",
                    f"ساعات {cat} ({cat_hours[cat]}) أكبر من سعة القاعات ({total_cat_slots})",
                    suggestion="أضف قاعات/مختبرات إضافية أو فعّل القاعات المعطلة.",
                    category=cat,
                )

        return not self.errors

    # ------------------------------------------------------------------ model
    def _occupancy(self, model: cp_model.CpModel, dt_map: Dict, ents: List[str]):
        occ: Dict[Tuple[str, int, int], Any] = {}
        for e in ents:
            for di in range(self.D):
                for t in range(self.T):
                    xs = dt_map.get((e, di, t))
                    if xs:
                        b = model.NewBoolVar(f"occ_{e}_{di}_{t}")
                        model.Add(sum(xs) == b)  # يضمن <= 1 في نفس الوقت
                        occ[(e, di, t)] = b
        return occ

    def _gap_terms(self, model: cp_model.CpModel, occ: Dict, ents: List[str], weight: int):
        if weight <= 0 or self.T < 3:
            return []
        terms = []
        T = self.T
        for e in ents:
            for di in range(self.D):
                row = [occ.get((e, di, t)) for t in range(T)]
                if sum(r is not None for r in row) < 2:
                    continue
                before, after = [None] * T, [None] * T
                for t in range(T):
                    prev, cur = (before[t - 1] if t else None), row[t]
                    if prev is None or cur is None:
                        before[t] = prev if cur is None else cur
                    else:
                        b = model.NewBoolVar("")
                        model.AddMaxEquality(b, [prev, cur])
                        before[t] = b
                for t in range(T - 1, -1, -1):
                    nxt, cur = (after[t + 1] if t < T - 1 else None), row[t]
                    if nxt is None or cur is None:
                        after[t] = nxt if cur is None else cur
                    else:
                        b = model.NewBoolVar("")
                        model.AddMaxEquality(b, [nxt, cur])
                        after[t] = b
                for t in range(1, T - 1):
                    if before[t] is None or after[t] is None or (di, t) in self.global_blocked:
                        continue
                    g = model.NewBoolVar("")
                    if row[t] is None:
                        model.Add(g >= before[t] + after[t] - 1)
                    else:
                        model.Add(g >= before[t] + after[t] - row[t] - 1)
                    terms.append((weight, g))
        return terms

    def _greedy_warm_start(self, course_indices: List[int]) -> Dict[Tuple[int, int], Tuple[int, int, int, Optional[str]]]:
        """بناء تلميح ابتدائي جشع سريع O(N*D*T) متوافق مع القيود لتسريع Stage 1 وLNS."""
        hints: Dict[Tuple[int, int], Tuple[int, int, int, Optional[str]]] = {}
        used_room: Set[Tuple[int, int, int]] = set()
        used_stage: Set[Tuple[str, int, int]] = set()
        used_doc: Set[Tuple[str, int, int]] = set()
        doc_days: Dict[str, Set[int]] = defaultdict(set)
        doc_day_count: Dict[Tuple[str, int], int] = defaultdict(int)
        course_days: Dict[int, Set[int]] = defaultdict(set)

        # ترتيب المواد الأكثر تقييداً أولاً (المواعيد الثابتة، الكتل الكبيرة، أقل قاعات، أكثر ساعات)
        ordered = sorted(
            course_indices,
            key=lambda ci: (
                0 if self.courses[ci]["fixed"] else 1,
                -max(self.courses[ci]["blocks"]),
                len(self.courses[ci]["rooms"]),
                -self.courses[ci]["hours"],
            ),
        )

        for ci in ordered:
            c = self.courses[ci]
            doc_candidates = c["eligible_doctors"] if c["eligible_doctors"] else [c["doctor"]]
            chosen_doc_for_course: Optional[str] = None
            blocks = c["blocks"]
            needed_cap = self._course_needed_capacity(c)
            rooms_sorted = sorted(c["rooms"], key=lambda ri: (self.rooms[ri]["cap"] - needed_cap, ri))

            for bi, blen in enumerate(blocks):
                placed = False
                # أولوية للمواعيد الثابتة إن وُجدت
                fixed_targets = [ft for ft in c["fixed"]] if bi < len(c["fixed"]) else []
                day_order = [ft[0] for ft in fixed_targets] + [
                    di for di in range(self.D) if di not in course_days[ci]
                ] + [di for di in range(self.D) if di in course_days[ci]]

                docs_to_try = [chosen_doc_for_course] if chosen_doc_for_course else doc_candidates
                for di in day_order:
                    if placed:
                        break
                    slot_order = (
                        [ft[1] for ft in fixed_targets if ft[0] == di] + list(range(self.T - blen + 1))
                    )
                    seen_t: Set[int] = set()
                    for st in slot_order:
                        if st in seen_t or st < 0 or st + blen > self.T:
                            continue
                        seen_t.add(st)
                        span = range(st, st + blen)
                        if any((di, tt) in self.global_blocked for tt in span):
                            continue
                        if any((sid, di, tt) in self.stage_blocked for sid in c["stages"] for tt in span):
                            continue
                        if any((sid, di, tt) in used_stage for sid in c["stages"] for tt in span):
                            continue

                        for doc_id in docs_to_try:
                            if doc_id:
                                if any((doc_id, di, tt) in self.doc_unavail for tt in span):
                                    continue
                                if any((doc_id, di, tt) in used_doc for tt in span):
                                    continue
                                max_days = self.doc_rules[doc_id]["max_days"]
                                if max_days is not None and di not in doc_days[doc_id] and len(doc_days[doc_id]) >= max_days:
                                    continue
                                max_day_cap = self.doc_rules[doc_id]["max_per_day"] or self.cfg.max_doctor_per_day
                                if max_day_cap is not None and doc_day_count[(doc_id, di)] + blen > max_day_cap:
                                    continue

                            for ri in rooms_sorted:
                                if any((ri, di, tt) in self.room_unavail for tt in span):
                                    continue
                                if any((ri, di, tt) in used_room for tt in span):
                                    continue

                                hints[(ci, bi)] = (di, st, ri, doc_id)
                                for tt in span:
                                    used_room.add((ri, di, tt))
                                    for sid in c["stages"]:
                                        used_stage.add((sid, di, tt))
                                    if doc_id:
                                        used_doc.add((doc_id, di, tt))
                                if doc_id:
                                    doc_days[doc_id].add(di)
                                    doc_day_count[(doc_id, di)] += blen
                                    chosen_doc_for_course = doc_id
                                course_days[ci].add(di)
                                placed = True
                                break
                            if placed:
                                break
                        if placed:
                            break
        return hints

    def _decompose_components(self) -> List[List[int]]:
        """تفكيك المسألة لمكوّنات مستقلة (حسب القسم/الشُعب/الدكاترة/القاعات المشتركة)."""
        n = len(self.courses)
        if n <= 1 or not self.cfg.enable_decomposition:
            return [list(range(n))]

        parent = list(range(n))

        def find(a: int) -> int:
            while parent[a] != a:
                parent[a] = parent[parent[a]]
                a = parent[a]
            return a

        def union(a: int, b: int):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra

        by_stage: Dict[str, List[int]] = defaultdict(list)
        by_doc: Dict[str, List[int]] = defaultdict(list)
        by_room: Dict[int, List[int]] = defaultdict(list)

        for ci, c in enumerate(self.courses):
            for sid in c["stages"]:
                by_stage[sid].append(ci)
            docs = c["eligible_doctors"] if c["eligible_doctors"] else ([c["doctor"]] if c["doctor"] else [])
            for d in docs:
                by_doc[d].append(ci)
            for ri in c["rooms"]:
                by_room[ri].append(ci)

        for grp in (by_stage, by_doc, by_room):
            for cis in grp.values():
                first = cis[0]
                for other in cis[1:]:
                    union(first, other)

        comps: Dict[int, List[int]] = defaultdict(list)
        for ci in range(n):
            comps[find(ci)].append(ci)
        return list(comps.values())

    def _solve_subproblem(
        self,
        course_indices: List[int],
        level: int,
        time_limit: float,
        seed_override: Optional[int] = None,
        hints: Optional[Dict[Tuple[int, int], Tuple[int, int, int, Optional[str]]]] = None,
        pinned_blocks: Optional[Dict[Tuple[int, int], Tuple[int, int, int, Optional[str]]]] = None,
        fast_feasible_only: bool = False,
    ):
        cfg, D, T = self.cfg, self.D, self.T
        model = cp_model.CpModel()
        sub_courses = [self.courses[ci] for ci in course_indices]
        sub_stage_ids = sorted({sid for c in sub_courses for sid in c["stages"]})
        sub_doc_ids = sorted({
            d
            for c in sub_courses
            for d in (c["eligible_doctors"] if c["eligible_doctors"] else ([c["doctor"]] if c["doctor"] else []))
            if d
        })
        sub_room_ids = sorted({ri for c in sub_courses for ri in c["rooms"]})

        x: Dict[Tuple[int, int, int, int, int, Optional[str]], Any] = {}
        block_vars: Dict[Tuple[int, int], List[Any]] = defaultdict(list)
        block_time_exprs: Dict[Tuple[int, int], List[Any]] = defaultdict(list)
        room_dt: Dict[Tuple[int, int, int], List[Any]] = defaultdict(list)
        room_type_dt: Dict[Tuple[str, int, int], List[Any]] = defaultdict(list)
        stage_dt: Dict[Tuple[str, int, int], List[Any]] = defaultdict(list)
        doc_dt: Dict[Tuple[str, int, int], List[Any]] = defaultdict(list)
        cd_vars: Dict[Tuple[int, int], List[Tuple[int, Any]]] = defaultdict(list)
        room_total_vars: Dict[int, List[Any]] = defaultdict(list)
        doc_course_vars: Dict[str, List[Any]] = defaultdict(list)
        tier1_terms: List[Tuple[int, Any]] = []
        tier2_terms: List[Tuple[int, Any]] = []
        tier3_terms: List[Tuple[int, Any]] = []

        # تصفية المتغيرات مسبقاً (مع تثبيت الأجزاء المقفلة في LNS)
        for ci in course_indices:
            c = self.courses[ci]
            needed_cap = self._course_needed_capacity(c)
            doc_candidates = c["eligible_doctors"] if c["eligible_doctors"] else [c["doctor"]]
            blocks = c["blocks"]

            for bi, blen in enumerate(blocks):
                pin = pinned_blocks.get((ci, bi)) if pinned_blocks else None
                hint = hints.get((ci, bi)) if hints else None

                if pin is not None:
                    p_di, p_st, p_ri, p_doc = pin
                    d_range = [p_di]
                    t_range = [p_st]
                    doc_list = [p_doc]
                    room_list = [p_ri]
                else:
                    d_range = range(D)
                    t_range = range(T - blen + 1)
                    doc_list = doc_candidates
                    room_list = c["rooms"]

                for di in d_range:
                    for start_t in t_range:
                        span = range(start_t, start_t + blen)
                        if pin is None:
                            if any((di, tt) in self.global_blocked for tt in span):
                                continue
                            if any((sid, di, tt) in self.stage_blocked for sid in c["stages"] for tt in span):
                                continue

                        for doc_id in doc_list:
                            if pin is None and doc_id and any((doc_id, di, tt) in self.doc_unavail for tt in span):
                                continue

                            for ri in room_list:
                                if pin is None and any((ri, di, tt) in self.room_unavail for tt in span):
                                    continue

                                v = model.NewBoolVar(f"x_{ci}_{bi}_{di}_{start_t}_{ri}")
                                x[(ci, bi, di, start_t, ri, doc_id)] = v
                                if hint == (di, start_t, ri, doc_id):
                                    model.AddHint(v, 1)

                                block_vars[(ci, bi)].append(v)
                                block_time_exprs[(ci, bi)].append((di * T + start_t) * v)
                                cd_vars[(ci, di)].append((blen, v))
                                room_total_vars[ri].append(v)

                                waste_cost = cfg.w_room_waste * max(0, self.rooms[ri]["cap"] - needed_cap) // 5
                                w_total = 0
                                for tt in span:
                                    room_dt[(ri, di, tt)].append(v)
                                    room_type_dt[(c["type"], di, tt)].append(v)
                                    for sid in c["stages"]:
                                        stage_dt[(sid, di, tt)].append(v)
                                    if doc_id:
                                        doc_dt[(doc_id, di, tt)].append(v)
                                    slot_w = cfg.w_early * tt + waste_cost
                                    if doc_id and (doc_id, di, tt) in self.doc_preferred:
                                        slot_w -= cfg.w_preferred
                                    w_total += slot_w

                                if w_total and not fast_feasible_only:
                                    tier3_terms.append((w_total, v))

        # H1 + H8(course) + H9(fixed) + Symmetry breaking on identical blocks
        for ci in course_indices:
            c = self.courses[ci]
            blocks = c["blocks"]
            for bi in range(len(blocks)):
                vs = block_vars.get((ci, bi), [])
                if not vs:
                    return None, {"code": "NO_VARIABLES", "message": f"لا توجد خانات ممكنة للمادة: {c['name']}"}
                model.Add(sum(vs) == 1)

            if cfg.enable_symmetry_breaking and len(blocks) > 1 and not c["fixed"] and not pinned_blocks:
                for bi in range(len(blocks) - 1):
                    if blocks[bi] == blocks[bi + 1]:
                        model.Add(sum(block_time_exprs[(ci, bi)]) < sum(block_time_exprs[(ci, bi + 1)]))

            if c["eligible_doctors"] and len(c["eligible_doctors"]) > 1:
                doc_choice_vars = {doc_id: model.NewBoolVar(f"cdoc_{ci}_{doc_id}") for doc_id in c["eligible_doctors"]}
                model.Add(sum(doc_choice_vars.values()) == 1)
                for doc_id, db in doc_choice_vars.items():
                    doc_course_vars[doc_id].append(db)
                for (c_idx, bi, di, st, ri, doc_id), v in x.items():
                    if c_idx == ci and doc_id in doc_choice_vars:
                        model.Add(v <= doc_choice_vars[doc_id])
            elif c["doctor"]:
                # مادة مثبتة لدكتور واحد -> تُحسب في التقرير
                pass

            cap = max(max(blocks), 1 if level == 0 else 2, math.ceil(c["hours"] / D))
            for di in range(D):
                day_items = cd_vars.get((ci, di))
                if day_items:
                    model.Add(sum(bl * v for bl, v in day_items) <= cap)

            for (di, t) in c["fixed"]:
                vs = [
                    v
                    for (c_idx, bi, d_idx, st_t, ri, doc_id), v in x.items()
                    if c_idx == ci and d_idx == di and st_t <= t < st_t + blocks[bi]
                ]
                if not vs:
                    return None, {"code": "FIXED_UNREACHABLE", "message": f"موعد ثابت غير ممكن للمادة: {c['name']}"}
                model.Add(sum(vs) == 1)

        # H2 rooms
        for vs in room_dt.values():
            model.AddAtMostOne(vs)

        # A: كسر التناظر بين القاعات المتطابقة (عند عدم استخدام LNS أو حل سابق)
        if cfg.enable_symmetry_breaking and not self.previous_solution and not pinned_blocks and not fast_feasible_only:
            room_sigs: Dict[Tuple, List[int]] = defaultdict(list)
            for ri in sub_room_ids:
                r = self.rooms[ri]
                unavail_sig = tuple(sorted((di, tt) for (r_idx, di, tt) in self.room_unavail if r_idx == ri))
                sig = (r["type"], r["cap"], tuple(sorted(r["allowed_depts"])), unavail_sig)
                room_sigs[sig].append(ri)
            for r_group in room_sigs.values():
                if len(r_group) > 1:
                    for k in range(len(r_group) - 1):
                        r_a, r_b = r_group[k], r_group[k + 1]
                        if room_total_vars[r_a] and room_total_vars[r_b]:
                            model.Add(sum(room_total_vars[r_a]) >= sum(room_total_vars[r_b]))

        # A: قيود ضمنية
        if cfg.enable_implied_constraints:
            for di in range(D):
                for tt in range(T):
                    if (di, tt) in self.global_blocked:
                        continue
                    free_labs = sum(
                        1
                        for ri in sub_room_ids
                        if self.rooms[ri]["type"] in PRACTICAL_ROOM_TYPES and (ri, di, tt) not in self.room_unavail
                    )
                    free_theory = sum(
                        1
                        for ri in sub_room_ids
                        if self.rooms[ri]["type"] in THEORY_ROOM_TYPES and (ri, di, tt) not in self.room_unavail
                    )
                    p_vs = room_type_dt.get(("PRACTICAL", di, tt))
                    if p_vs and len(p_vs) > free_labs:
                        model.Add(sum(p_vs) <= free_labs)
                    t_vs = room_type_dt.get(("THEORY", di, tt))
                    if t_vs and len(t_vs) > free_theory:
                        model.Add(sum(t_vs) <= free_theory)

        # H3/H4 + occupancy
        s_occ = self._occupancy(model, stage_dt, sub_stage_ids)
        d_occ = self._occupancy(model, doc_dt, sub_doc_ids)

        # H4 حد الأيام والجلسات المتتالية للدكاترة
        for doc in sub_doc_ids:
            rules = self.doc_rules[doc]
            max_days = rules["max_days"]
            if max_days is not None and max_days < D:
                day_active_vars = []
                for di in range(D):
                    row = [d_occ[(doc, di, t)] for t in range(T) if (doc, di, t) in d_occ]
                    if row:
                        da = model.NewBoolVar(f"doc_day_{doc}_{di}")
                        model.AddMaxEquality(da, row)
                        day_active_vars.append(da)
                if len(day_active_vars) > max_days:
                    model.Add(sum(day_active_vars) <= max_days)

            max_consec = rules["max_consecutive"]
            if max_consec is not None and 0 < max_consec < T:
                win = max_consec + 1
                for di in range(D):
                    for start_t in range(T - win + 1):
                        window_vars = [
                            d_occ[(doc, di, t)]
                            for t in range(start_t, start_t + win)
                            if (doc, di, t) in d_occ
                        ]
                        if len(window_vars) > max_consec:
                            model.Add(sum(window_vars) <= max_consec)

        # H8 daily caps + S4 balance
        s_hours: Dict[str, int] = defaultdict(int)
        d_hours: Dict[str, int] = defaultdict(int)
        for ci in course_indices:
            c = self.courses[ci]
            for sid in c["stages"]:
                s_hours[sid] += c["hours"]
            if c["doctor"]:
                d_hours[c["doctor"]] += c["hours"]

        def caps(occ, ents, base_cap, weight, total_hours, per_ent_cap=None):
            for e in ents:
                ent_base = per_ent_cap(e) if per_ent_cap else base_cap
                cap = None if level > 0 else ent_base
                min_cap = min(T, math.ceil(total_hours.get(e, 0) / D)) if D > 0 else 0
                if cap is not None:
                    cap = max(cap, min_cap)
                if fast_feasible_only or not weight:
                    if cap is not None:
                        for di in range(D):
                            row = [occ[(e, di, t)] for t in range(T) if (e, di, t) in occ]
                            if row and cap < len(row):
                                model.Add(sum(row) <= cap)
                    continue
                load_max = model.NewIntVar(min_cap, T, "")
                for di in range(D):
                    row = [occ[(e, di, t)] for t in range(T) if (e, di, t) in occ]
                    if not row:
                        continue
                    if cap is not None and cap < len(row):
                        model.Add(sum(row) <= cap)
                    model.Add(load_max >= sum(row))
                if weight:
                    tier2_terms.append((weight, load_max))

        caps(s_occ, sub_stage_ids, cfg.max_stage_per_day, cfg.w_balance, s_hours)
        caps(
            d_occ,
            sub_doc_ids,
            cfg.max_doctor_per_day,
            cfg.w_balance,
            d_hours,
            per_ent_cap=lambda d: self.doc_rules[d]["max_per_day"] or cfg.max_doctor_per_day,
        )

        stage_gap_terms: List[Tuple[int, Any]] = []
        if not fast_feasible_only:
            stage_gap_terms = self._gap_terms(model, s_occ, sub_stage_ids, cfg.w_stage_gap)
            tier1_terms += stage_gap_terms
            tier1_terms += self._gap_terms(model, d_occ, sub_doc_ids, cfg.w_doctor_gap)
            tier2_terms += self._add_fairness_terms(model, d_occ, sub_doc_ids, doc_course_vars, course_indices)

            for ci in course_indices:
                c = self.courses[ci]
                if len(c["blocks"]) < 2 or len(c["blocks"]) > D or D < 2:
                    continue
                du = []
                for di in range(D):
                    day_vs = [v for _, v in cd_vars.get((ci, di), [])]
                    b = model.NewBoolVar("")
                    if day_vs:
                        model.AddMaxEquality(b, day_vs)
                    else:
                        model.Add(b == 0)
                    du.append(b)
                for di in range(D - 1):
                    a = model.NewBoolVar("")
                    model.Add(a >= du[di] + du[di + 1] - 1)
                    tier3_terms.append((cfg.w_adjacent_days, a))

        solver = cp_model.CpSolver()
        solver.parameters.num_workers = cfg.num_workers
        solver.parameters.random_seed = seed_override if seed_override is not None else cfg.random_seed
        solver.parameters.relative_gap_limit = 0.25 if fast_feasible_only else cfg.rel_gap_limit
        if fast_feasible_only:
            solver.parameters.stop_after_first_solution = True

        stage_gap_vars = [g for _, g in stage_gap_terms]
        allow_cb = (
            not fast_feasible_only
            and not pinned_blocks
            and len(x) > 200
            and len(course_indices) < 100
            and cfg.rel_gap_limit >= 0.04
        )
        if fast_feasible_only:
            solver.parameters.max_time_in_seconds = max(0.5, time_limit)
            status = solver.Solve(model)
            obj_val, bound_val = 0.0, 0.0
            active_keys = [k for k, v in x.items() if solver.BooleanValue(v)] if status in (cp_model.OPTIMAL, cp_model.FEASIBLE) else []
        else:
            status, obj_val, bound_val, active_keys = self._run_lexicographic_or_weighted(
                model, solver, x, tier1_terms, tier2_terms, tier3_terms, time_limit, stage_gap_vars, allow_cb
            )

        if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            return None, {"code": solver.StatusName(status), "message": "لا يوجد حل مع القيود الحالية"}

        assignment: Dict[Tuple[int, int], Tuple[int, int, int, Optional[str]]] = {}
        slots = []
        for (ci, bi, di, start_t, ri, doc_id) in active_keys:
            assignment[(ci, bi)] = (di, start_t, ri, doc_id)
            blen = self.courses[ci]["blocks"][bi]
            for off in range(blen):
                slots.append(self._slot_dict(ci, di, start_t + off, ri, doc_id, block_id=f"{ci}_{bi}", block_size=blen))
        slots.sort(key=lambda s: (s["day_of_week"], s["slot_index"], s["stage_name"]))
        return {
            "slots": slots,
            "assignment": assignment,
            "optimal": status == cp_model.OPTIMAL,
            "solver_status": solver.StatusName(status),
            "objective": obj_val,
            "best_bound": bound_val,
            "wall_time_sec": round(solver.WallTime(), 3),
            "variables": len(x),
        }, None

    def _bad_slot_indices(self) -> Tuple[int, ...]:
        if self.cfg.bad_slot_indices is not None:
            return tuple(t for t in self.cfg.bad_slot_indices if 0 <= t < self.T)
        if self.T >= 3:
            return (0, self.T - 1)
        if self.T >= 1:
            return (self.T - 1,)
        return ()

    def _is_doctor_constrained(self, doc_id: str) -> bool:
        total_cells = max(1, self.D * self.T)
        unavail_cnt = sum(1 for (d, _, _) in self.doc_unavail if d == doc_id)
        rules = self.doc_rules[doc_id]
        if rules["max_days"] is not None or rules["max_consecutive"] is not None or rules["max_per_day"] is not None:
            return True
        return unavail_cnt > max(3, int(0.25 * total_cells))

    def _add_fairness_terms(
        self,
        model: cp_model.CpModel,
        d_occ: Dict[Tuple[str, int, int], Any],
        sub_doc_ids: List[str],
        doc_course_vars: Dict[str, List[Any]],
        course_indices: List[int],
    ) -> List[Tuple[int, Any]]:
        """Phase D: توزيع الفترات السيئة (الأولى/الأخيرة) وتقليص فرق الحمل بين الدكاترة غير المقيدين."""
        if self.cfg.w_fairness <= 0 or not sub_doc_ids:
            return []
        terms: List[Tuple[int, Any]] = []
        bad_slots = self._bad_slot_indices()

        # 1. توزيع الفترات السيئة بالتساوي على الدكاترة المشاركين
        if bad_slots and len(sub_doc_ids) >= 2:
            doc_bad_vars = []
            max_possible_bad = self.D * len(bad_slots)
            for doc in sub_doc_ids:
                vs = [d_occ[(doc, di, t)] for di in range(self.D) for t in bad_slots if (doc, di, t) in d_occ]
                if vs:
                    cnt = model.NewIntVar(0, max_possible_bad, "")
                    model.Add(cnt == sum(vs))
                    doc_bad_vars.append(cnt)
            if len(doc_bad_vars) >= 2:
                max_b = model.NewIntVar(0, max_possible_bad, "max_bad_slots")
                model.AddMaxEquality(max_b, doc_bad_vars)
                terms.append((self.cfg.w_fairness * 2, max_b))

        # 2. تقليص فرق الحمل (عدد المواد) بين الدكاترة غير المقيدين عندما تكون هناك خيارات إسناد مرنة
        unconstrained_docs = [d for d in sub_doc_ids if not self._is_doctor_constrained(d)]
        has_flexible_courses = any(len(self.courses[ci]["eligible_doctors"]) > 1 for ci in course_indices)
        if has_flexible_courses and len(unconstrained_docs) >= 2:
            doc_load_vars = []
            max_c = len(course_indices)
            for doc in unconstrained_docs:
                c_vs = doc_course_vars.get(doc, [])
                cnt = model.NewIntVar(0, max_c, "")
                model.Add(cnt == sum(c_vs)) if c_vs else model.Add(cnt == 0)
                doc_load_vars.append(cnt)
            max_l = model.NewIntVar(0, max_c, "max_doc_courses")
            min_l = model.NewIntVar(0, max_c, "min_doc_courses")
            model.AddMaxEquality(max_l, doc_load_vars)
            model.AddMinEquality(min_l, doc_load_vars)
            spread_l = model.NewIntVar(0, max_c, "load_spread")
            model.Add(spread_l == max_l - min_l)
            terms.append((self.cfg.w_fairness * 4, spread_l))

        return terms

    def _run_lexicographic_or_weighted(
        self,
        model: cp_model.CpModel,
        solver: cp_model.CpSolver,
        vars_dict: Dict[Any, Any],
        tier1_terms: List[Tuple[int, Any]],
        tier2_terms: List[Tuple[int, Any]],
        tier3_terms: List[Tuple[int, Any]],
        time_limit: float,
        gap_vars: List[Any],
        allow_callback: bool,
    ):
        """Phase C: تنفيذ متعدد الأهداف Lexicographic (1: الفجوات، 2: العدالة/التوازن، 3: التفضيلات) مع حفظ التلميحات."""
        t0 = time.time()
        all_terms = tier1_terms + tier2_terms + tier3_terms
        if not all_terms:
            solver.parameters.max_time_in_seconds = max(0.5, time_limit)
            status = solver.Solve(model)
            active_keys = [k for k, v in vars_dict.items() if solver.BooleanValue(v)] if status in (cp_model.OPTIMAL, cp_model.FEASIBLE) else []
            return status, 0.0, 0.0, active_keys

        if not self.cfg.lexicographic:
            model.Minimize(sum(w * v for w, v in all_terms))
            solver.parameters.max_time_in_seconds = max(0.5, time_limit)
            cb = _EarlyQualityStopCallback(gap_vars) if allow_callback and gap_vars else None
            status = solver.Solve(model, cb) if cb else solver.Solve(model)
            if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
                return status, 0.0, 0.0, []
            active_keys = [k for k, v in vars_dict.items() if solver.BooleanValue(v)]
            return status, solver.ObjectiveValue(), solver.BestObjectiveBound(), active_keys

        tiers = [
            ("T1", tier1_terms, 0.20),
            ("T2", tier2_terms, 0.20),
            ("T3", tier3_terms, 0.60),
        ]
        non_empty = [(name, terms, ratio) for name, terms, ratio in tiers if terms]
        last_status = cp_model.OPTIMAL
        last_obj = 0.0
        last_bound = 0.0
        best_keys: List[Any] = []

        for idx, (name, terms, ratio) in enumerate(non_empty):
            rem = max(0.5, time_limit - (time.time() - t0))
            is_last = idx == len(non_empty) - 1
            budget = rem if is_last else max(0.8, min(rem * 0.4, time_limit * ratio))

            expr = sum(w * v for w, v in terms)
            model.Minimize(expr)
            solver.parameters.max_time_in_seconds = budget
            solver.parameters.relative_gap_limit = self.cfg.rel_gap_limit if is_last else 0.0
            cb = (
                _EarlyQualityStopCallback(gap_vars, min_refine_sec=1.0, fallback_sec=1.5)
                if ((is_last or name == "T1") and allow_callback and gap_vars and self.cfg.rel_gap_limit >= 0.04)
                else None
            )
            status = solver.Solve(model, cb) if cb else solver.Solve(model)
            if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
                return (last_status if idx > 0 else status), last_obj, last_bound, best_keys

            last_status = status
            last_obj = solver.ObjectiveValue()
            last_bound = solver.BestObjectiveBound()
            best_keys = [k for k, v in vars_dict.items() if solver.BooleanValue(v)]

            if not is_last:
                tol = self.cfg.lex_tolerance
                model.Add(expr <= int(math.ceil(last_obj)) + tol)
                model.ClearHints()
                for k in best_keys:
                    model.AddHint(vars_dict[k], 1)

        return last_status, last_obj, last_bound, best_keys

    def _assign_rooms_for_day(
        self,
        di: int,
        day_blocks: List[Tuple[int, int, int, Optional[str]]],
    ) -> Optional[Dict[Tuple[int, int], int]]:
        """تعيين القاعات لليوم الواحد بالضبط (بما يشمل الكتل المتتالية والصيانة وتخصيص الأقسام)."""
        if not day_blocks:
            return {}

        # فرز الكتل الأكثر تقييداً أولاً: الكتل الأطول، ثم القاعات الأقل، ثم السعة الأكبر
        ordered = sorted(
            day_blocks,
            key=lambda item: (
                -self.courses[item[0]]["blocks"][item[1]],
                len(self.courses[item[0]]["rooms"]),
                -self._course_needed_capacity(self.courses[item[0]]),
            ),
        )
        used: Set[Tuple[int, int]] = set()
        result: Dict[Tuple[int, int], int] = {}

        def backtrack(idx: int) -> bool:
            if idx == len(ordered):
                return True
            ci, bi, st, _ = ordered[idx]
            c = self.courses[ci]
            blen = c["blocks"][bi]
            needed_cap = self._course_needed_capacity(c)
            span = range(st, st + blen)
            candidates = sorted(
                c["rooms"],
                key=lambda ri: (self.rooms[ri]["cap"] - needed_cap, ri),
            )
            for ri in candidates:
                if any((ri, di, tt) in self.room_unavail or (ri, tt) in used for tt in span):
                    continue
                for tt in span:
                    used.add((ri, tt))
                result[(ci, bi)] = ri
                if backtrack(idx + 1):
                    return True
                for tt in span:
                    used.remove((ri, tt))
            return False

        if backtrack(0):
            return result
        return None

    def _solve_factored_large(
        self,
        course_indices: List[int],
        level: int,
        time_limit: float,
        seed_override: Optional[int] = None,
        hints: Optional[Dict[Tuple[int, int], Tuple[int, int, int, Optional[str]]]] = None,
    ):
        """نموذج مفكّك الأبعاد للمسائل الكبيرة (300+ مادة): يحل التوقيت أولاً بمتغيرات أقل بـ 18x ثم يطابق القاعات يومياً بدقة."""
        cfg, D, T = self.cfg, self.D, self.T
        t0 = time.time()
        model = cp_model.CpModel()
        sub_courses = [self.courses[ci] for ci in course_indices]
        sub_stage_ids = sorted({sid for c in sub_courses for sid in c["stages"]})
        sub_doc_ids = sorted({
            d
            for c in sub_courses
            for d in (c["eligible_doctors"] if c["eligible_doctors"] else ([c["doctor"]] if c["doctor"] else []))
            if d
        })
        sub_room_ids = sorted({ri for c in sub_courses for ri in c["rooms"]})

        y: Dict[Tuple[int, int, int, int, Optional[str]], Any] = {}
        block_vars: Dict[Tuple[int, int], List[Any]] = defaultdict(list)
        block_time_exprs: Dict[Tuple[int, int], List[Any]] = defaultdict(list)
        stage_dt: Dict[Tuple[str, int, int], List[Any]] = defaultdict(list)
        doc_dt: Dict[Tuple[str, int, int], List[Any]] = defaultdict(list)
        cat_dt: Dict[Tuple[str, int, int], List[Tuple[int, str, Any]]] = defaultdict(list)
        cd_vars: Dict[Tuple[int, int], List[Tuple[int, Any]]] = defaultdict(list)
        doc_course_vars: Dict[str, List[Any]] = defaultdict(list)
        tier1_terms: List[Tuple[int, Any]] = []
        tier2_terms: List[Tuple[int, Any]] = []
        tier3_terms: List[Tuple[int, Any]] = []

        for ci in course_indices:
            c = self.courses[ci]
            needed_cap = self._course_needed_capacity(c)
            doc_candidates = c["eligible_doctors"] if c["eligible_doctors"] else [c["doctor"]]
            blocks = c["blocks"]

            for bi, blen in enumerate(blocks):
                hint = hints.get((ci, bi)) if hints else None
                for di in range(D):
                    for st in range(T - blen + 1):
                        span = range(st, st + blen)
                        if any((di, tt) in self.global_blocked for tt in span):
                            continue
                        if any((sid, di, tt) in self.stage_blocked for sid in c["stages"] for tt in span):
                            continue
                        # تحقق سريع من توفر قاعة واحدة على الأقل طوال الكتلة
                        if not any(all((ri, di, tt) not in self.room_unavail for tt in span) for ri in c["rooms"]):
                            continue

                        for doc_id in doc_candidates:
                            if doc_id and any((doc_id, di, tt) in self.doc_unavail for tt in span):
                                continue

                            v = model.NewBoolVar(f"y_{ci}_{bi}_{di}_{st}")
                            y[(ci, bi, di, st, doc_id)] = v
                            if hint and hint[0] == di and hint[1] == st and hint[3] == doc_id:
                                model.AddHint(v, 1)

                            block_vars[(ci, bi)].append(v)
                            block_time_exprs[(ci, bi)].append((di * T + st) * v)
                            cd_vars[(ci, di)].append((blen, v))

                            w_total = 0
                            for tt in span:
                                cat_dt[(c["type"], di, tt)].append((needed_cap, c["department"], v))
                                for sid in c["stages"]:
                                    stage_dt[(sid, di, tt)].append(v)
                                if doc_id:
                                    doc_dt[(doc_id, di, tt)].append(v)
                                slot_w = cfg.w_early * tt
                                if doc_id and (doc_id, di, tt) in self.doc_preferred:
                                    slot_w -= cfg.w_preferred
                                w_total += slot_w
                            if w_total:
                                tier3_terms.append((w_total, v))

        for ci in course_indices:
            c = self.courses[ci]
            blocks = c["blocks"]
            for bi in range(len(blocks)):
                vs = block_vars.get((ci, bi), [])
                if not vs:
                    return None, {"code": "NO_VARIABLES", "message": f"لا توجد خانات ممكنة للمادة: {c['name']}"}
                model.Add(sum(vs) == 1)

            if cfg.enable_symmetry_breaking and len(blocks) > 1 and not c["fixed"]:
                for bi in range(len(blocks) - 1):
                    if blocks[bi] == blocks[bi + 1]:
                        model.Add(sum(block_time_exprs[(ci, bi)]) < sum(block_time_exprs[(ci, bi + 1)]))

            if c["eligible_doctors"] and len(c["eligible_doctors"]) > 1:
                doc_choice_vars = {doc_id: model.NewBoolVar(f"cdoc_{ci}_{doc_id}") for doc_id in c["eligible_doctors"]}
                model.Add(sum(doc_choice_vars.values()) == 1)
                for doc_id, db in doc_choice_vars.items():
                    doc_course_vars[doc_id].append(db)
                for (c_idx, bi, di, st, doc_id), v in y.items():
                    if c_idx == ci and doc_id in doc_choice_vars:
                        model.Add(v <= doc_choice_vars[doc_id])

            cap = max(max(blocks), 1 if level == 0 else 2, math.ceil(c["hours"] / D))
            for di in range(D):
                day_items = cd_vars.get((ci, di))
                if day_items:
                    model.Add(sum(bl * v for bl, v in day_items) <= cap)

            for (di, t) in c["fixed"]:
                vs = [
                    v
                    for (c_idx, bi, d_idx, st_t, doc_id), v in y.items()
                    if c_idx == ci and d_idx == di and st_t <= t < st_t + blocks[bi]
                ]
                if not vs:
                    return None, {"code": "FIXED_UNREACHABLE", "message": f"موعد ثابت غير ممكن للمادة: {c['name']}"}
                model.Add(sum(vs) == 1)

        # قيود القاعات التراكمية الدقيقة (Cumulative Capacity + Department Scope) عند كل (di, tt)
        for (cat, di, tt), items in cat_dt.items():
            allowed_types = PRACTICAL_ROOM_TYPES if cat == "PRACTICAL" else THEORY_ROOM_TYPES
            avail_rooms = [
                self.rooms[ri]
                for ri in sub_room_ids
                if self.rooms[ri]["type"] in allowed_types and (ri, di, tt) not in self.room_unavail
            ]
            if len(items) > len(avail_rooms):
                model.Add(sum(v for _, _, v in items) <= len(avail_rooms))

            # شرط Hall للسعات: لكل سعة مطلوبة، مجموع المواد >= cap لا يتجاوز القاعات المتاحة >= cap
            cap_thresholds = sorted({nc for nc, _, _ in items}, reverse=True)
            for thr in cap_thresholds:
                capped_vs = [v for nc, _, v in items if nc >= thr]
                fit_rooms = sum(1 for r in avail_rooms if r["cap"] >= thr)
                if len(capped_vs) > fit_rooms:
                    model.Add(sum(capped_vs) <= fit_rooms)

            # شرط الأقسام: لكل قسم مقيّد، لا يتجاوز عدد القاعات المسموحة له
            depts_present = {d for _, d, _ in items if d}
            for dept in depts_present:
                dept_vs = [v for _, d, v in items if d == dept]
                dept_rooms = sum(1 for r in avail_rooms if not r["allowed_depts"] or dept in r["allowed_depts"])
                if len(dept_vs) > dept_rooms:
                    model.Add(sum(dept_vs) <= dept_rooms)

        s_occ = self._occupancy(model, stage_dt, sub_stage_ids)
        d_occ = self._occupancy(model, doc_dt, sub_doc_ids)

        for doc in sub_doc_ids:
            rules = self.doc_rules[doc]
            max_days = rules["max_days"]
            if max_days is not None and max_days < D:
                day_active_vars = []
                for di in range(D):
                    row = [d_occ[(doc, di, t)] for t in range(T) if (doc, di, t) in d_occ]
                    if row:
                        da = model.NewBoolVar(f"doc_day_{doc}_{di}")
                        model.AddMaxEquality(da, row)
                        day_active_vars.append(da)
                if len(day_active_vars) > max_days:
                    model.Add(sum(day_active_vars) <= max_days)

            max_consec = rules["max_consecutive"]
            if max_consec is not None and 0 < max_consec < T:
                win = max_consec + 1
                for di in range(D):
                    for start_t in range(T - win + 1):
                        window_vars = [
                            d_occ[(doc, di, t)]
                            for t in range(start_t, start_t + win)
                            if (doc, di, t) in d_occ
                        ]
                        if len(window_vars) > max_consec:
                            model.Add(sum(window_vars) <= max_consec)

        s_hours: Dict[str, int] = defaultdict(int)
        d_hours: Dict[str, int] = defaultdict(int)
        for ci in course_indices:
            c = self.courses[ci]
            for sid in c["stages"]:
                s_hours[sid] += c["hours"]
            if c["doctor"]:
                d_hours[c["doctor"]] += c["hours"]

        min_cap = 0
        for ents, occ, base_cap, total_hours, per_cap in (
            (sub_stage_ids, s_occ, cfg.max_stage_per_day, s_hours, None),
            (sub_doc_ids, d_occ, cfg.max_doctor_per_day, d_hours, lambda d: self.doc_rules[d]["max_per_day"] or cfg.max_doctor_per_day),
        ):
            for e in ents:
                ent_base = per_cap(e) if per_cap else base_cap
                cap = None if level > 0 else ent_base
                min_cap = min(T, math.ceil(total_hours.get(e, 0) / D)) if D > 0 else 0
                if cap is not None:
                    cap = max(cap, min_cap)
                load_max = model.NewIntVar(min_cap, T, "")
                for di in range(D):
                    row = [occ[(e, di, t)] for t in range(T) if (e, di, t) in occ]
                    if not row:
                        continue
                    if cap is not None and cap < len(row):
                        model.Add(sum(row) <= cap)
                    model.Add(load_max >= sum(row))
                if cfg.w_balance:
                    tier2_terms.append((cfg.w_balance, load_max))

        stage_gap_terms = self._gap_terms(model, s_occ, sub_stage_ids, cfg.w_stage_gap)
        tier1_terms += stage_gap_terms
        tier1_terms += self._gap_terms(model, d_occ, sub_doc_ids, cfg.w_doctor_gap)
        tier2_terms += self._add_fairness_terms(model, d_occ, sub_doc_ids, doc_course_vars, course_indices)

        for ci in course_indices:
            c = self.courses[ci]
            if len(c["blocks"]) < 2 or len(c["blocks"]) > D or D < 2:
                continue
            du = []
            for di in range(D):
                day_vs = [v for _, v in cd_vars.get((ci, di), [])]
                b = model.NewBoolVar("")
                if day_vs:
                    model.AddMaxEquality(b, day_vs)
                else:
                    model.Add(b == 0)
                du.append(b)
            for di in range(D - 1):
                a = model.NewBoolVar("")
                model.Add(a >= du[di] + du[di + 1] - 1)
                tier3_terms.append((cfg.w_adjacent_days, a))

        solver = cp_model.CpSolver()
        solver.parameters.num_workers = cfg.num_workers
        solver.parameters.random_seed = seed_override if seed_override is not None else cfg.random_seed
        solver.parameters.relative_gap_limit = cfg.rel_gap_limit
        stage_gap_vars = [g for _, g in stage_gap_terms]
        status, obj_val, bound_val, active_keys = self._run_lexicographic_or_weighted(
            model, solver, y, tier1_terms, tier2_terms, tier3_terms, time_limit, stage_gap_vars, False
        )

        if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            return None, {"code": solver.StatusName(status), "message": "لا يوجد حل مع القيود الحالية"}

        by_day: Dict[int, List[Tuple[int, int, int, Optional[str]]]] = defaultdict(list)
        for (ci, bi, di, st, doc_id) in active_keys:
            by_day[di].append((ci, bi, st, doc_id))

        assignment: Dict[Tuple[int, int], Tuple[int, int, int, Optional[str]]] = {}
        slots = []
        for di, d_blocks in by_day.items():
            room_map = self._assign_rooms_for_day(di, d_blocks)
            if room_map is None:
                return None, {"code": "ROOM_MATCH_FAILED", "message": "تعذر مطابقة القاعات لليوم المجدول"}
            for ci, bi, st, doc_id in d_blocks:
                ri = room_map[(ci, bi)]
                assignment[(ci, bi)] = (di, st, ri, doc_id)
                blen = self.courses[ci]["blocks"][bi]
                for off in range(blen):
                    slots.append(self._slot_dict(ci, di, st + off, ri, doc_id, block_id=f"{ci}_{bi}", block_size=blen))

        slots.sort(key=lambda s: (s["day_of_week"], s["slot_index"], s["stage_name"]))
        return {
            "slots": slots,
            "assignment": assignment,
            "optimal": status == cp_model.OPTIMAL,
            "solver_status": solver.StatusName(status),
            "objective": obj_val,
            "best_bound": bound_val,
            "wall_time_sec": round(time.time() - t0, 3),
            "variables": len(y),
        }, None

    def _solve_component_with_lns(
        self,
        course_indices: List[int],
        level: int,
        time_limit: float,
        seed_override: Optional[int] = None,
    ):
        """مرحلة 1 (حل سريع بتلميح جشع) + مرحلة 2 (تحسين بالـ Warm Start وLNS)."""
        t0 = time.time()
        greedy_hints = self._greedy_warm_start(course_indices)
        is_large = len(course_indices) >= 60

        # للمسائل الكبيرة (300+ مادة): استخدم النموذج المفكك الأبعاد (أصغر بـ 18x) مع مطابقة القاعات يومياً
        if is_large and not self.previous_solution:
            f_res, f_err = self._solve_factored_large(
                course_indices,
                level,
                min(time_limit * 0.7, 35.0),
                seed_override=seed_override,
                hints=greedy_hints,
            )
            if f_res:
                best_res = f_res
                # تحسين LNS إضافي على النموذج الكامل إذا بقي وقت وكانت الفجوة كبيرة
                rem = time_limit - (time.time() - t0)
                if (
                    self.cfg.enable_lns
                    and not best_res["optimal"]
                    and rem > 5.0
                ):
                    sub_stages = sorted({sid for ci in course_indices for sid in self.courses[ci]["stages"]})
                    chunk_size = max(1, int(math.ceil(len(sub_stages) * 0.15)))
                    for it in range(min(4, self.cfg.lns_iterations)):
                        rem_lns = time_limit - (time.time() - t0)
                        if rem_lns <= 2.5:
                            break
                        start_idx = (it * chunk_size) % len(sub_stages)
                        free_stages = set(sub_stages[start_idx : start_idx + chunk_size])
                        pinned = {
                            (ci, bi): val
                            for (ci, bi), val in best_res["assignment"].items()
                            if not any(sid in free_stages for sid in self.courses[ci]["stages"])
                        }
                        lns_res, _ = self._solve_subproblem(
                            course_indices,
                            level,
                            min(3.0, rem_lns),
                            seed_override=seed_override,
                            hints=best_res["assignment"],
                            pinned_blocks=pinned,
                            fast_feasible_only=False,
                        )
                        if lns_res and lns_res["objective"] < best_res["objective"]:
                            lns_res["best_bound"] = best_res["best_bound"]
                            lns_res["optimal"] = False
                            best_res = lns_res
                return best_res, None
            # إن تعذر التطابق الدقيق، انتقل للمسار الكامل أدناه

        # المسار الكامل بتلميح + LNS
        best_res = None
        need_stage1 = self.cfg.enable_two_stage and (is_large or (self.cfg.lexicographic and len(course_indices) >= 30))
        if need_stage1:
            s1_budget = min(15.0, time_limit * 0.45)
            s1_res, s1_err = self._solve_subproblem(
                course_indices,
                level,
                s1_budget,
                seed_override=seed_override,
                hints=greedy_hints,
                fast_feasible_only=True,
            )
            if s1_res:
                best_res = s1_res
                warm_hints = s1_res["assignment"]
            elif s1_err and s1_err.get("code") == "INFEASIBLE":
                return None, s1_err
            else:
                warm_hints = greedy_hints
        else:
            warm_hints = greedy_hints

        rem_time = max(1.0, time_limit - (time.time() - t0))
        s2_budget = rem_time * 0.55 if (self.cfg.enable_lns and is_large and rem_time > 8.0) else rem_time
        s2_res, s2_err = self._solve_subproblem(
            course_indices,
            level,
            s2_budget,
            seed_override=seed_override,
            hints=warm_hints,
            fast_feasible_only=False,
        )
        if s2_res:
            best_res = s2_res
        elif best_res is None:
            return None, s2_err

        if (
            self.cfg.enable_lns
            and not best_res["optimal"]
            and len(course_indices) >= 40
            and (time.time() - t0) < time_limit - 2.0
        ):
            sub_stages = sorted({sid for ci in course_indices for sid in self.courses[ci]["stages"]})
            if len(sub_stages) > 2:
                chunk_size = max(1, int(math.ceil(len(sub_stages) * self.cfg.lns_destroy_ratio)))
                global_bound = best_res["best_bound"]
                for it in range(self.cfg.lns_iterations):
                    rem = time_limit - (time.time() - t0)
                    if rem <= 1.5:
                        break
                    start_idx = (it * chunk_size) % len(sub_stages)
                    free_stages = set(sub_stages[start_idx : start_idx + chunk_size])
                    if len(free_stages) < chunk_size:
                        free_stages.update(sub_stages[: chunk_size - len(free_stages)])

                    pinned = {
                        (ci, bi): val
                        for (ci, bi), val in best_res["assignment"].items()
                        if not any(sid in free_stages for sid in self.courses[ci]["stages"])
                    }
                    lns_res, _ = self._solve_subproblem(
                        course_indices,
                        level,
                        min(3.5, rem),
                        seed_override=seed_override,
                        hints=best_res["assignment"],
                        pinned_blocks=pinned,
                        fast_feasible_only=False,
                    )
                    if lns_res and lns_res["objective"] < best_res["objective"]:
                        lns_res["best_bound"] = global_bound
                        lns_res["optimal"] = False
                        best_res = lns_res

        return best_res, None

    def _solve_level(self, level: int, time_limit: float):
        """حل المستوى عبر التفكيك لمكوّنات + اختيار أفضل seed عند تفعيل Portfolio."""
        t0 = time.time()
        components = self._decompose_components()
        seeds = self.cfg.portfolio_seeds if self.cfg.portfolio_seeds else [self.cfg.random_seed]

        all_slots: List[Dict[str, Any]] = []
        total_obj = 0.0
        total_bound = 0.0
        total_vars = 0
        all_optimal = True
        total_wall = 0.0

        for idx, comp in enumerate(components):
            rem_comp_time = max(1.0, time_limit - (time.time() - t0))
            share = rem_comp_time * (len(comp) / max(1, sum(len(c) for c in components[idx:])))
            best_comp_res = None
            last_err = None

            seed_budget = max(1.0, share / len(seeds))
            for seed in seeds:
                res, err = self._solve_component_with_lns(comp, level, seed_budget, seed_override=seed)
                if res:
                    if best_comp_res is None or res["objective"] < best_comp_res["objective"]:
                        best_comp_res = res
                else:
                    last_err = err

            if best_comp_res is None:
                return None, last_err

            all_slots.extend(best_comp_res["slots"])
            total_obj += best_comp_res["objective"]
            total_bound += best_comp_res["best_bound"]
            total_vars += best_comp_res["variables"]
            total_wall += best_comp_res["wall_time_sec"]
            all_optimal = all_optimal and best_comp_res["optimal"]

        all_slots.sort(key=lambda s: (s["day_of_week"], s["slot_index"], s["stage_name"]))
        return {
            "slots": all_slots,
            "optimal": all_optimal,
            "solver_status": "OPTIMAL" if all_optimal else "FEASIBLE",
            "objective": round(total_obj, 3),
            "best_bound": round(total_bound, 3),
            "wall_time_sec": round(total_wall, 3),
            "variables": total_vars,
            "components": len(components),
        }, None

    def _slot_dict(
        self,
        ci: int,
        di: int,
        t: int,
        ri: int,
        doc_id: Optional[str],
        block_id: Optional[str] = None,
        block_size: int = 1,
    ) -> Dict[str, Any]:
        c, r = self.courses[ci], self.rooms[ri]
        day = self.cfg.days[di]
        primary_stage = c["stage"]
        return {
            "course_id": c["id"],
            "course_name": c["name"],
            "course_type": c["output_type"],
            "stage_id": primary_stage,
            "stage_ids": list(c["stages"]),
            "stage_name": self.stages[primary_stage]["name"],
            "doctor_id": doc_id,
            "room_id": r["id"],
            "room_name": r["name"],
            "day_of_week": day,
            "day_name": DAY_NAMES_AR.get(day, str(day)),
            "time_slot": self.cfg.time_slots[t],
            "slot_index": t,
            "block_id": block_id,
            "block_size": block_size,
        }

    # -------------------------------------------------------------- public API
    def build_and_solve(self) -> Dict[str, Any]:
        t0 = time.time()
        if not self.courses:
            return self._result("SUCCESS", "لا توجد مواد للجدولة", [], {})
        if not self._prevalidate():
            first_msg = self.errors[0]["message"] if self.errors else "بيانات غير قابلة للحل — راجع diagnostics"
            return self._result("INVALID_INPUT", first_msg, [], {})

        levels = [0, 1] if self.cfg.allow_relaxation else [0]
        last_err, relaxed = None, False
        for lv in levels:
            remaining = self.cfg.time_limit_sec - (time.time() - t0)
            budget = remaining if (lv > 0 or len(levels) == 1) else remaining * 0.85
            res, err = self._solve_level(lv, budget)
            if res:
                relaxed = lv > 0
                break
            last_err = err
        else:
            return self._result("INFEASIBLE", last_err["message"], [], {"solver_status": last_err["code"]})

        check = self.validate_solution(res["slots"])
        if not check["ok"]:
            return self._result("ERROR", "فشل التحقق المستقل من الحل", res["slots"], res, check)

        msg = "تم إنشاء الجدول (حل أمثل)" if res["optimal"] else "تم إنشاء الجدول (أفضل حل خلال الوقت المحدد)"
        if relaxed:
            msg += " — تم تخفيف قيود الحد اليومي"
        res["relaxed"] = relaxed
        res["total_time_sec"] = round(time.time() - t0, 3)
        return self._result("SUCCESS", msg, res["slots"], res, check)

    def _result(self, status, message, slots, stats, check=None):
        out = {
            "status": status,
            "message": message,
            "slots": slots,
            "diagnostics": {"errors": list(self.errors), "warnings": list(self.warnings)},
            "stats": {k: v for k, v in stats.items() if k != "slots"},
            "validation": check or {"ok": status == "SUCCESS", "violations": []},
        }
        obj = out["stats"].get("objective")
        bnd = out["stats"].get("best_bound")
        if obj is not None and bnd is not None:
            gap_pct = 0.0 if out["stats"].get("optimal") else round(100.0 * abs(obj - bnd) / max(1.0, abs(obj)), 2)
            out["stats"]["gap_pct"] = gap_pct
        if slots:
            quality = self._quality(slots)
            fairness = self._build_fairness_report(slots)
            out["stats"].update(quality)
            out["fairness_report"] = fairness
            out["views"] = self._views(slots)
            out["metrics"] = {
                "solve_seconds": out["stats"].get("total_time_sec", 0),
                "student_gaps": quality["stage_gaps"],
                "doctor_gaps": quality["doctor_gaps"],
                "gap_pct": out["stats"].get("gap_pct"),
                "fairness_score": fairness["fairness_score"],
                "total_slots": len(slots),
                "solver_status": out["stats"].get("solver_status", "FEASIBLE"),
            }
        else:
            out["metrics"] = {
                "solve_seconds": out["stats"].get("total_time_sec", 0),
                "student_gaps": 0,
                "doctor_gaps": 0,
                "gap_pct": None,
                "total_slots": 0,
                "solver_status": out["stats"].get("solver_status", status),
            }
        return out

    # ---------------------------------------------------------------- analysis
    def _quality(self, slots: List[Dict[str, Any]]) -> Dict[str, Any]:
        stage_grp: Dict[Tuple[str, int], Set[int]] = defaultdict(set)
        doc_grp: Dict[Tuple[str, int], Set[int]] = defaultdict(set)
        used: Dict[str, int] = defaultdict(int)
        for s in slots:
            for sid in s.get("stage_ids") or [s["stage_id"]]:
                stage_grp[(sid, s["day_of_week"])].add(s["slot_index"])
            if s["doctor_id"]:
                doc_grp[(s["doctor_id"], s["day_of_week"])].add(s["slot_index"])
            used[s["room_id"]] += 1

        def count_gaps(grp):
            return sum((max(v) - min(v) + 1) - len(v) for v in grp.values() if len(v) > 1)

        cells = max(1, self.D * self.T)
        return {
            "total_sessions": len(slots),
            "stage_gaps": count_gaps(stage_grp),
            "doctor_gaps": count_gaps(doc_grp),
            "room_utilization_pct": {r["name"]: round(100 * used[r["id"]] / cells, 1) for r in self.rooms},
        }

    def _build_fairness_report(self, slots: List[Dict[str, Any]]) -> Dict[str, Any]:
        """Phase D: تقرير عدالة مفصّل لكل دكتور + فروقات الحمل والفترات السيئة."""
        bad_slots = set(self._bad_slot_indices())
        first_idx = 0
        last_idx = max(0, self.T - 1)

        doc_courses: Dict[str, Set[str]] = defaultdict(set)
        doc_hours: Dict[str, int] = defaultdict(int)
        doc_bad: Dict[str, int] = defaultdict(int)
        doc_first: Dict[str, int] = defaultdict(int)
        doc_last: Dict[str, int] = defaultdict(int)
        doc_day_loads: Dict[str, Dict[int, int]] = defaultdict(lambda: defaultdict(int))

        for s in slots:
            doc = s.get("doctor_id")
            if not doc:
                continue
            doc_courses[doc].add(s["course_id"])
            doc_hours[doc] += 1
            t = s["slot_index"]
            if t in bad_slots:
                doc_bad[doc] += 1
            if t == first_idx:
                doc_first[doc] += 1
            if t == last_idx:
                doc_last[doc] += 1
            doc_day_loads[doc][s["day_of_week"]] += 1

        all_docs = sorted(doc_hours.keys())
        per_doctor: Dict[str, Dict[str, Any]] = {}
        unconstrained_course_counts = []
        unconstrained_hours = []
        bad_counts = []
        peak_daily_loads = []

        for doc in all_docs:
            constrained = self._is_doctor_constrained(doc)
            c_cnt = len(doc_courses[doc])
            h_cnt = doc_hours[doc]
            b_cnt = doc_bad[doc]
            peak = max(doc_day_loads[doc].values()) if doc_day_loads[doc] else 0
            per_doctor[doc] = {
                "courses_count": c_cnt,
                "total_hours": h_cnt,
                "bad_slots_count": b_cnt,
                "first_slots_count": doc_first[doc],
                "last_slots_count": doc_last[doc],
                "active_days": len(doc_day_loads[doc]),
                "max_daily_load": peak,
                "constrained": constrained,
            }
            bad_counts.append(b_cnt)
            peak_daily_loads.append(peak)
            if not constrained:
                unconstrained_course_counts.append(c_cnt)
                unconstrained_hours.append(h_cnt)

        course_diff = (
            max(unconstrained_course_counts) - min(unconstrained_course_counts)
            if len(unconstrained_course_counts) >= 2
            else 0
        )
        hours_diff = (
            max(unconstrained_hours) - min(unconstrained_hours)
            if len(unconstrained_hours) >= 2
            else 0
        )
        bad_diff = max(bad_counts) - min(bad_counts) if len(bad_counts) >= 2 else 0
        daily_diff = max(peak_daily_loads) - min(peak_daily_loads) if len(peak_daily_loads) >= 2 else 0
        penalty = course_diff * 10 + bad_diff * 5 + daily_diff * 5
        fairness_score = max(0, min(100, 100 - penalty))

        return {
            "per_doctor": per_doctor,
            "unconstrained_course_diff": course_diff,
            "unconstrained_hours_diff": hours_diff,
            "bad_slots_diff": bad_diff,
            "max_daily_load_diff": daily_diff,
            "fairness_score": fairness_score,
        }

    @staticmethod
    def _views(slots: List[Dict[str, Any]]) -> Dict[str, Dict[str, List[Dict[str, Any]]]]:
        v = {"by_stage": defaultdict(list), "by_doctor": defaultdict(list), "by_room": defaultdict(list)}
        for s in slots:
            for sid in s.get("stage_ids") or [s["stage_id"]]:
                v["by_stage"][sid].append(s)
            if s["doctor_id"]:
                v["by_doctor"][s["doctor_id"]].append(s)
            v["by_room"][s["room_id"]].append(s)
        return {k: dict(val) for k, val in v.items()}

    def validate_solution(self, slots: List[Dict[str, Any]]) -> Dict[str, Any]:
        """تحقق مستقل O(N) من جميع القيود الإلزامية بعد الحل."""
        viol: List[str] = []
        seen_room: Set[Tuple[str, int, int]] = set()
        seen_stage: Set[Tuple[str, int, int]] = set()
        seen_doc: Set[Tuple[str, int, int]] = set()
        count: Dict[str, int] = defaultdict(int)
        course_blocks: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        doc_days: Dict[str, Set[int]] = defaultdict(set)
        doc_day_slots: Dict[Tuple[str, int], Set[int]] = defaultdict(set)
        rooms_by_id = {r["id"]: r for r in self.rooms}
        courses_by_idx = self.courses

        for s in slots:
            d, t = s["day_of_week"], s["slot_index"]
            di = self._day_idx.get(d)
            if di is None or not (0 <= t < self.T):
                viol.append(f"invalid slot time: {d}/{t}")
                continue
            if (di, t) in self.global_blocked:
                viol.append(f"scheduled in global break/short day: {d}/{t}")

            rid = s["room_id"]
            if (rid, d, t) in seen_room:
                viol.append(f"room clash: {rid} @ {d}/{t}")
            seen_room.add((rid, d, t))

            ci = self.course_idx_by_id.get(s["course_id"])
            if ci is None:
                viol.append(f"unknown course: {s['course_id']}")
                continue
            c = courses_by_idx[ci]

            for sid in c["stages"]:
                if (sid, d, t) in seen_stage:
                    viol.append(f"stage clash: {sid} @ {d}/{t}")
                seen_stage.add((sid, d, t))
                if (sid, di, t) in self.stage_blocked:
                    viol.append(f"stage blocked: {sid} @ {d}/{t}")

            doc = s.get("doctor_id")
            if doc:
                if (doc, d, t) in seen_doc:
                    viol.append(f"doctor clash: {doc} @ {d}/{t}")
                seen_doc.add((doc, d, t))
                if (doc, di, t) in self.doc_unavail:
                    viol.append(f"doctor unavailable: {doc} @ {d}/{t}")
                doc_days[doc].add(di)
                doc_day_slots[(doc, di)].add(t)

            r = rooms_by_id.get(rid)
            if not r:
                viol.append(f"unknown room: {rid}")
                continue
            allowed = PRACTICAL_ROOM_TYPES if c["type"] == "PRACTICAL" else THEORY_ROOM_TYPES
            if r["type"] not in allowed:
                viol.append(f"room type mismatch: {c['name']} in {r['name']}")
            needed_cap = self._course_needed_capacity(c)
            if r["cap"] < needed_cap:
                viol.append(f"capacity: {c['name']} in {r['name']}")
            if r["allowed_depts"] and c["department"] and c["department"] not in r["allowed_depts"]:
                viol.append(f"room department restriction: {c['name']} in {r['name']}")
            ri = self.room_idx_by_id[rid]
            if (ri, di, t) in self.room_unavail:
                viol.append(f"room unavailable: {r['name']} @ {d}/{t}")

            count[c["id"]] += 1
            course_blocks[c["id"]].append(s)

        # التحقق من قيود الدكاترة (حد الأيام الأسبوعية وحد الجلسات المتتالية)
        for doc, days_set in doc_days.items():
            rules = self.doc_rules[doc]
            if rules["max_days"] is not None and len(days_set) > rules["max_days"]:
                viol.append(f"doctor max days exceeded: {doc} ({len(days_set)}>{rules['max_days']})")
            max_c = rules["max_consecutive"]
            if max_c is not None and max_c > 0:
                for di in days_set:
                    ts = sorted(doc_day_slots[(doc, di)])
                    run = 1
                    for idx in range(1, len(ts)):
                        run = run + 1 if ts[idx] == ts[idx - 1] + 1 else 1
                        if run > max_c:
                            viol.append(f"doctor max consecutive exceeded: {doc} @ day {di} ({run}>{max_c})")
                            break

        # التحقق من الساعات، المواعيد الثابتة، وتماسك الكتل العملية المتتالية
        for c in self.courses:
            if count[c["id"]] != c["hours"]:
                viol.append(f"hours mismatch: {c['name']} {count[c['id']]}/{c['hours']}")
            c_slots = course_blocks[c["id"]]
            for (di, t) in c["fixed"]:
                if not any(self._day_idx.get(s["day_of_week"]) == di and s["slot_index"] == t for s in c_slots):
                    viol.append(f"fixed slot missed: {c['name']}")

            if any(b >= 2 for b in c["blocks"]):
                by_block: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
                for s in c_slots:
                    by_block[s.get("block_id") or ""].append(s)
                for b_id, b_slots in by_block.items():
                    if len(b_slots) > 1:
                        days_used = {s["day_of_week"] for s in b_slots}
                        rooms_used = {s["room_id"] for s in b_slots}
                        docs_used = {s["doctor_id"] for s in b_slots}
                        ts = sorted(s["slot_index"] for s in b_slots)
                        is_contiguous = all(ts[i] == ts[i - 1] + 1 for i in range(1, len(ts)))
                        if len(days_used) != 1 or len(rooms_used) != 1 or len(docs_used) != 1 or not is_contiguous:
                            viol.append(f"consecutive block broken: {c['name']} ({b_id})")

        return {"ok": not viol, "violations": viol}
