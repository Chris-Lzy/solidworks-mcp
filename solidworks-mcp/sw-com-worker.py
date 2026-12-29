import contextlib
import json
import math
import os
import re
import sys
import traceback

import pythoncom
import win32com.client
from win32com.client import VARIANT, dynamic

pythoncom.CoInitialize()
NULL_DISPATCH = VARIANT(pythoncom.VT_DISPATCH, None)
VT_EMPTY_ARG = VARIANT(pythoncom.VT_EMPTY, None)
EMPTY_DOUBLE_ARR = VARIANT(pythoncom.VT_ARRAY | pythoncom.VT_R8, [])

_sw_app = None
_BLOCKED_API_RE = re.compile(
    r"^I?(ExitApp|Quit|QuitDoc|CloseDoc|CloseAllDocuments|CloseAndReopen\d*|ForceReleaseLocks|"
    r"RunMacro\d*|RunAttachedMacro|RunJournal(?:Cmd)?|RunCommand|RunBatchSaveProcess|"
    r"InsertMacroFeature\d*|LoadAddIn|UnloadAddIn|SetAddinCallbackInfo\d*|"
    r"Reload.*|Replace.*|SendMsgToUser\d*|GetOpenFileName\d*|ShowBatchSaveTo3DExperienceDlg|"
    r"PrintDirect|PrintOut\d*|CopyDocument|MoveDocument|OpenDoc(?:\d*|Silent)|LoadFile\d*|"
    r"Save\d*|SaveSilent|SaveAs(?:\d*|Silent)|SavePackAndGo|SaveDeFeaturedFile|"
    r"CreatePrunedModelArchive|SaveSettings|LoadAdminSettingsFile|DocumentVisible|"
    r"EditDelete|DeleteSelection\d*|DeleteConfiguration\d*|DeleteAllRelations|"
    r"DeleteDesignTable|DeleteCustomInfo\d*|"
    r"SetCurrentWorkingDirectory|CommandInProgress|SetUserPreference.*|DisplayControl)$",
    re.IGNORECASE,
)
_VALID_IDENT_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")


def _sanitize_json(obj):
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {str(k): _sanitize_json(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_sanitize_json(v) for v in obj]
    if obj is None or isinstance(obj, (bool, int, str)):
        return obj
    return str(obj)


def _as_dispatch(obj):
    if obj is None:
        return None
    try:
        if hasattr(obj, "QueryInterface"):
            return dynamic.Dispatch(obj.QueryInterface(pythoncom.IID_IDispatch))
    except Exception:
        pass
    try:
        return dynamic.Dispatch(obj)
    except Exception:
        return obj


def _call_or_prop(obj, name, *args):
    attr = getattr(obj, name)
    if isinstance(attr, dynamic.CDispatch) or hasattr(attr, "_oleobj_"):
        return attr
    if callable(attr):
        return attr(*args)
    return attr


import subprocess


def _find_sw_in_rot():
    rot = pythoncom.GetRunningObjectTable()
    ctx = pythoncom.CreateBindCtx(0)
    for entry in rot.EnumRunning():
        try:
            name = entry.GetDisplayName(ctx, None)
            if name and name.casefold().startswith("solidworks_pid_"):
                obj = rot.GetObject(entry)
                sw = _as_dispatch(obj)
                _ = _call_or_prop(sw, "RevisionNumber")
                return sw
        except Exception:
            continue
    return None


def _detect_sldworks_processes():
    try:
        out = subprocess.check_output(
            ["tasklist", "/FI", "IMAGENAME eq SLDWORKS.exe", "/FO", "CSV", "/NH"],
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=3,
        )
        pids = []
        for line in out.splitlines():
            line = line.strip()
            if line.lower().startswith('"sldworks.exe"'):
                parts = [p.strip('"') for p in line.split(",")]
                if len(parts) >= 2:
                    pids.append(parts[1])
        return pids
    except Exception:
        return []


def get_sw_app(launch=False, visible=True):
    global _sw_app
    if _sw_app is not None:
        try:
            _ = _call_or_prop(_sw_app, "RevisionNumber")
            return _sw_app
        except Exception:
            _sw_app = None

    errs = []
    for prog_id in ("SldWorks.Application", "SldWorks.Application.34"):
        try:
            raw = pythoncom.GetActiveObject(prog_id)
            _sw_app = _as_dispatch(raw)
            _ = _call_or_prop(_sw_app, "RevisionNumber")
            return _sw_app
        except Exception as exc:
            errs.append(f"{prog_id}: {exc}")

    try:
        rot_sw = _find_sw_in_rot()
        if rot_sw is not None:
            _sw_app = rot_sw
            return _sw_app
    except Exception as exc:
        errs.append(f"ROT: {exc}")

    if launch:
        try:
            _sw_app = dynamic.Dispatch("SldWorks.Application")
            _sw_app.Visible = bool(visible)
            return _sw_app
        except Exception as exc:
            errs.append(f"Dispatch: {exc}")

    pids = _detect_sldworks_processes()
    if pids:
        hint = (
            f"SLDWORKS.exe is running (PID: {', '.join(pids)}), but COM ROT cannot attach "
            "(MK_E_UNAVAILABLE). This is usually a Windows UAC privilege mismatch: "
            "please right-click test.bat / start.bat and choose 'Run as Administrator' "
            "(or restart SOLIDWORKS as a standard user)."
        )
    else:
        hint = (
            "No SLDWORKS.exe process detected. Please open SOLIDWORKS 2026 first "
            "(or call sw_reconnect with launch=true)."
        )

    raise RuntimeError(f"{hint} Details: {' | '.join(errs)}")


def get_active_doc():
    app = get_sw_app()
    doc = _as_dispatch(_call_or_prop(app, "ActiveDoc"))
    if doc is None:
        raise RuntimeError("No active SOLIDWORKS document.")
    return doc


def doc_type_name(t):
    return {1: "part", 2: "assembly", 3: "drawing"}.get(int(t), "unknown")


def find_feature_by_name(doc, name):
    feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
    while feat is not None:
        if str(feat.Name) == name:
            return feat
        sub = _as_dispatch(_call_or_prop(feat, "GetFirstSubFeature"))
        while sub is not None:
            if str(sub.Name) == name:
                return sub
            sub = _as_dispatch(_call_or_prop(sub, "GetNextSubFeature"))
        feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
    return None


def select_plane_or_entity(doc, plane_name):
    ext = _as_dispatch(doc.Extension)
    doc.ClearSelection2(True)
    if ext.SelectByID2(plane_name, "PLANE", 0.0, 0.0, 0.0, False, 0, NULL_DISPATCH, 0):
        return plane_name

    index_map = {
        "front": 0, "front plane": 0, "xy": 0, "前视基准面": 0,
        "top": 1, "top plane": 1, "xz": 1, "上视基准面": 1,
        "right": 2, "right plane": 2, "yz": 2, "右视基准面": 2,
    }
    target_idx = index_map.get(plane_name.strip().lower(), -1)

    planes = []
    feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
    while feat is not None:
        if str(_call_or_prop(feat, "GetTypeName2")) == "RefPlane":
            fname = str(feat.Name)
            planes.append(fname)
            if fname == plane_name:
                if bool(feat.Select2(False, 0)):
                    return fname
        feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))

    if 0 <= target_idx < len(planes):
        resolved = planes[target_idx]
        if ext.SelectByID2(resolved, "PLANE", 0.0, 0.0, 0.0, False, 0, NULL_DISPATCH, 0):
            return resolved

    if ext.SelectByID2(plane_name, "FACE", 0.0, 0.0, 0.0, False, 0, NULL_DISPATCH, 0):
        return plane_name

    raise RuntimeError(f"Unable to select plane: {plane_name} (available: {', '.join(planes)})")


SW_INPUT_DIM_VAL_ON_CREATE = 10
SW_OVERDEF_PROMPT_STATE = 100


@contextlib.contextmanager
def suppress_dim_dialogs(app):
    prev_input = True
    prev_overdef = True
    try:
        prev_input = bool(app.GetUserPreferenceToggle(SW_INPUT_DIM_VAL_ON_CREATE))
        prev_overdef = bool(app.GetUserPreferenceToggle(SW_OVERDEF_PROMPT_STATE))
        app.SetUserPreferenceToggle(SW_INPUT_DIM_VAL_ON_CREATE, False)
        app.SetUserPreferenceToggle(SW_OVERDEF_PROMPT_STATE, False)
    except Exception:
        pass
    try:
        yield
    finally:
        try:
            app.SetUserPreferenceToggle(SW_INPUT_DIM_VAL_ON_CREATE, prev_input)
            app.SetUserPreferenceToggle(SW_OVERDEF_PROMPT_STATE, prev_overdef)
        except Exception:
            pass


def select_origin_point(doc, append=False):
    feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
    while feat is not None:
        if str(_call_or_prop(feat, "GetTypeName2")) == "OriginProfileFeature":
            sk = _as_dispatch(_call_or_prop(feat, "GetSpecificFeature2"))
            pts = list(_call_or_prop(sk, "GetSketchPoints2") or [])
            if pts:
                return bool(_as_dispatch(pts[0]).Select4(append, NULL_DISPATCH))
        feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
    return False


def find_sketch_point_at(sketch, x, y, tol=1e-6):
    if sketch is None:
        return None
    for raw_pt in (_call_or_prop(sketch, "GetSketchPoints2") or []):
        pt = _as_dispatch(raw_pt)
        try:
            if math.hypot(float(pt.X) - x, float(pt.Y) - y) <= tol:
                return pt
        except Exception:
            continue
    return None


def draw_sketch_entities(app, doc, entities):
    sm = _as_dispatch(doc.SketchManager)
    created = []
    try:
        sm.AddToDB = False
    except Exception:
        pass
    for e in entities:
        etype = str(e.get("type", ""))
        construction = bool(e.get("construction", False))
        auto_dim = bool(e.get("auto_dimension", True))
        segs = []
        dims_added = 0
        if etype == "center_rectangle":
            cx = float(e.get("cx", 0)) / 1000.0
            cy = float(e.get("cy", 0)) / 1000.0
            w = float(e.get("width", 50)) / 1000.0
            h = float(e.get("height", 50)) / 1000.0
            res = sm.CreateCenterRectangle(cx, cy, 0.0, cx + w / 2.0, cy + h / 2.0, 0.0)
            segs = list(res) if isinstance(res, (list, tuple)) else ([res] if res else [])
            if not construction and auto_dim:
                horiz_edge = None
                vert_edge = None
                diag_line = None
                for raw_s in segs:
                    s = _as_dispatch(raw_s)
                    try:
                        if bool(s.ConstructionGeometry):
                            if diag_line is None:
                                diag_line = s
                            continue
                        p1 = _as_dispatch(_call_or_prop(s, "GetStartPoint2"))
                        p2 = _as_dispatch(_call_or_prop(s, "GetEndPoint2"))
                        if abs(float(p1.Y) - float(p2.Y)) < 1e-9 and horiz_edge is None:
                            horiz_edge = s
                        elif abs(float(p1.X) - float(p2.X)) < 1e-9 and vert_edge is None:
                            vert_edge = s
                    except Exception:
                        continue
                sk = _as_dispatch(sm.ActiveSketch)
                if abs(cx) < 1e-9 and abs(cy) < 1e-9:
                    doc.ClearSelection2(True)
                    center_pt = find_sketch_point_at(sk, cx, cy)
                    if center_pt is not None:
                        center_pt.Select4(False, NULL_DISPATCH)
                        if select_origin_point(doc, append=True):
                            doc.SketchAddConstraints("sgCOINCIDENT")
                    elif diag_line is not None:
                        diag_line.Select4(False, NULL_DISPATCH)
                        if select_origin_point(doc, append=True):
                            doc.SketchAddConstraints("sgATMIDDLE")
                with suppress_dim_dialogs(app):
                    if horiz_edge is not None:
                        doc.ClearSelection2(True)
                        horiz_edge.Select4(False, NULL_DISPATCH)
                        if doc.AddDimension2(cx, cy + h / 2.0 + 0.015, 0.0) is not None:
                            dims_added += 1
                    if vert_edge is not None:
                        doc.ClearSelection2(True)
                        vert_edge.Select4(False, NULL_DISPATCH)
                        if doc.AddDimension2(cx + w / 2.0 + 0.015, cy, 0.0) is not None:
                            dims_added += 1
                doc.ClearSelection2(True)
        elif etype == "corner_rectangle":
            x1 = float(e.get("x1", 0)) / 1000.0
            y1 = float(e.get("y1", 0)) / 1000.0
            x2 = float(e.get("x2", 50)) / 1000.0
            y2 = float(e.get("y2", 50)) / 1000.0
            res = sm.CreateCornerRectangle(x1, y1, 0.0, x2, y2, 0.0)
            segs = list(res) if isinstance(res, (list, tuple)) else ([res] if res else [])
            if not construction and auto_dim:
                horiz_edge = None
                vert_edge = None
                for raw_s in segs:
                    s = _as_dispatch(raw_s)
                    try:
                        p1 = _as_dispatch(_call_or_prop(s, "GetStartPoint2"))
                        p2 = _as_dispatch(_call_or_prop(s, "GetEndPoint2"))
                        if abs(float(p1.Y) - float(p2.Y)) < 1e-9 and horiz_edge is None:
                            horiz_edge = s
                        elif abs(float(p1.X) - float(p2.X)) < 1e-9 and vert_edge is None:
                            vert_edge = s
                    except Exception:
                        continue
                sk = _as_dispatch(sm.ActiveSketch)
                if abs(x1) < 1e-9 and abs(y1) < 1e-9:
                    doc.ClearSelection2(True)
                    pt = find_sketch_point_at(sk, 0.0, 0.0)
                    if pt is not None:
                        pt.Select4(False, NULL_DISPATCH)
                        if select_origin_point(doc, append=True):
                            doc.SketchAddConstraints("sgCOINCIDENT")
                with suppress_dim_dialogs(app):
                    if horiz_edge is not None:
                        doc.ClearSelection2(True)
                        horiz_edge.Select4(False, NULL_DISPATCH)
                        if doc.AddDimension2((x1 + x2) / 2.0, max(y1, y2) + 0.015, 0.0) is not None:
                            dims_added += 1
                    if vert_edge is not None:
                        doc.ClearSelection2(True)
                        vert_edge.Select4(False, NULL_DISPATCH)
                        if doc.AddDimension2(max(x1, x2) + 0.015, (y1 + y2) / 2.0, 0.0) is not None:
                            dims_added += 1
                doc.ClearSelection2(True)
        elif etype == "circle":
            cx = float(e.get("cx", 0)) / 1000.0
            cy = float(e.get("cy", 0)) / 1000.0
            rad = (float(e["diameter"]) / 2.0) / 1000.0 if "diameter" in e and e["diameter"] is not None else float(e.get("radius", 10)) / 1000.0
            seg = sm.CreateCircleByRadius(cx, cy, 0.0, rad)
            segs = [seg] if seg else []
            if seg is not None and not construction and auto_dim:
                c_seg = _as_dispatch(seg)
                if abs(cx) < 1e-9 and abs(cy) < 1e-9:
                    doc.ClearSelection2(True)
                    try:
                        _as_dispatch(_call_or_prop(c_seg, "GetCenterPoint2")).Select4(False, NULL_DISPATCH)
                        if select_origin_point(doc, append=True):
                            doc.SketchAddConstraints("sgCOINCIDENT")
                    except Exception:
                        pass
                with suppress_dim_dialogs(app):
                    doc.ClearSelection2(True)
                    c_seg.Select4(False, NULL_DISPATCH)
                    if doc.AddDimension2(cx + rad * 1.3, cy + rad * 1.3, 0.0) is not None:
                        dims_added += 1
                doc.ClearSelection2(True)
        elif etype == "line":
            x1 = float(e.get("x1", 0)) / 1000.0
            y1 = float(e.get("y1", 0)) / 1000.0
            x2 = float(e.get("x2", 50)) / 1000.0
            y2 = float(e.get("y2", 0)) / 1000.0
            seg = sm.CreateCenterLine(x1, y1, 0.0, x2, y2, 0.0) if construction else sm.CreateLine(x1, y1, 0.0, x2, y2, 0.0)
            segs = [seg] if seg else []
        elif etype == "arc":
            cx = float(e.get("cx", 0)) / 1000.0
            cy = float(e.get("cy", 0)) / 1000.0
            rad = float(e.get("radius", 10)) / 1000.0
            sx = float(e["sx"]) / 1000.0 if e.get("sx") is not None else (cx + rad)
            sy = float(e["sy"]) / 1000.0 if e.get("sy") is not None else cy
            ex = float(e["ex"]) / 1000.0 if e.get("ex") is not None else cx
            ey = float(e["ey"]) / 1000.0 if e.get("ey") is not None else (cy + rad)
            direction = int(e.get("direction", 1))
            if direction not in (1, -1):
                direction = 1
            seg = sm.CreateArc(cx, cy, 0.0, sx, sy, 0.0, ex, ey, 0.0, direction)
            segs = [seg] if seg else []
        elif etype == "polygon":
            cx = float(e.get("cx", 0)) / 1000.0
            cy = float(e.get("cy", 0)) / 1000.0
            rad = float(e.get("radius", 20)) / 1000.0
            sides = int(e.get("sides", 6))
            res = sm.CreatePolygon(cx, cy, 0.0, cx + rad, cy, 0.0, sides, True)
            segs = list(res) if isinstance(res, (list, tuple)) else ([res] if res else [])
        else:
            raise RuntimeError(f"Unsupported sketch entity type: {etype}")

        if construction and etype != "line":
            for s in segs:
                try:
                    _as_dispatch(s).ConstructionGeometry = True
                except Exception:
                    pass
        created.append({"type": etype, "segments": len(segs), "dimensions_added": dims_added})
    return created


def dispatch_tool(tool, args):
    global _sw_app
    args = args or {}

    if tool == "sw_status":
        try:
            app = get_sw_app()
        except Exception as exc:
            return {"solidworks_running": False, "connected": False, "backend": "python-win32com", "python_path": sys.executable, "error": str(exc)}
        doc = _as_dispatch(_call_or_prop(app, "ActiveDoc"))
        doc_info = None
        if doc is not None:
            cfg_name = ""
            try:
                cfg_name = str(_as_dispatch(_as_dispatch(doc.ConfigurationManager).ActiveConfiguration).Name)
            except Exception:
                pass
            doc_info = {
                "title": str(_call_or_prop(doc, "GetTitle")),
                "path": str(_call_or_prop(doc, "GetPathName")),
                "type": doc_type_name(_call_or_prop(doc, "GetType")),
                "dirty": bool(_call_or_prop(doc, "GetSaveFlag")),
                "read_only": bool(_call_or_prop(doc, "IsOpenedReadOnly")),
                "active_configuration": cfg_name,
            }
        return {
            "solidworks_running": True,
            "connected": True,
            "backend": "python-win32com",
            "python_path": sys.executable,
            "revision": str(_call_or_prop(app, "RevisionNumber")),
            "has_active_document": doc is not None,
            "active_document": doc_info,
            "open_document_count": int(_call_or_prop(app, "GetDocumentCount")),
        }

    if tool == "sw_reconnect":
        _sw_app = None
        app = get_sw_app(launch=bool(args.get("launch", False)), visible=bool(args.get("visible", True)))
        return {
            "connected": True,
            "backend": "python-win32com",
            "revision": str(_call_or_prop(app, "RevisionNumber")),
            "open_document_count": int(_call_or_prop(app, "GetDocumentCount")),
        }

    if tool == "sw_version_info":
        app = get_sw_app()
        return {
            "revision": str(_call_or_prop(app, "RevisionNumber")),
            "executable_path": str(_call_or_prop(app, "GetExecutablePath")),
            "default_part_template": str(app.GetUserPreferenceStringValue(8)),
            "default_assembly_template": str(app.GetUserPreferenceStringValue(9)),
            "default_drawing_template": str(app.GetUserPreferenceStringValue(10)),
            "visible": bool(app.Visible),
        }

    if tool == "sw_document_new":
        app = get_sw_app()
        doc_type = str(args.get("doc_type", "part"))
        tpl = str(args.get("template_path", "") or "")
        if not tpl:
            pref_map = {"part": 8, "assembly": 9, "drawing": 10}
            if doc_type not in pref_map:
                raise RuntimeError(f"Invalid doc_type: {doc_type}")
            tpl = str(app.GetUserPreferenceStringValue(pref_map[doc_type]))
        if not tpl or not os.path.exists(tpl):
            raise RuntimeError(f"Template not found for {doc_type}: {tpl}")
        doc = _as_dispatch(app.NewDocument(tpl, 0, 0.0, 0.0))
        if doc is None:
            open_cnt = len(_call_or_prop(app, "GetDocuments") or [])
            raise RuntimeError(f"Failed to create {doc_type} using template: {tpl} (open_docs={open_cnt}; close unused windows if MDI limit reached)")
        return {
            "created": True,
            "title": str(_call_or_prop(doc, "GetTitle")),
            "type": doc_type_name(_call_or_prop(doc, "GetType")),
            "template": tpl,
        }

    if tool == "sw_document_open":
        app = get_sw_app()
        file_path = str(args.get("file_path", ""))
        if not os.path.exists(file_path):
            raise RuntimeError(f"File not found: {file_path}")
        ext = os.path.splitext(file_path)[1].lower()
        sw_type = {".sldprt": 1, ".sldasm": 2, ".slddrw": 3}.get(ext, 1)
        opts = (1 if args.get("silent", True) else 0) | (2 if args.get("read_only", False) else 0)
        cfg = str(args.get("configuration", "") or "")
        visible = bool(args.get("visible", True))
        errs = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        warns = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        if not visible:
            app.DocumentVisible(False, sw_type)
        try:
            doc = _as_dispatch(app.OpenDoc6(file_path, sw_type, opts, cfg, errs, warns))
        finally:
            if not visible:
                app.DocumentVisible(True, sw_type)
        if doc is None:
            err_code = int(errs.value)
            err_hints = []
            if err_code & 65536:
                err_hints.append("swFileWithSameTitleAlreadyOpen")
            if err_code & 2:
                err_hints.append("swFileNotFoundError")
            if err_code & 8192:
                err_hints.append("swFutureVersion")
            if err_code == 0:
                open_cnt = len(_call_or_prop(app, "GetDocuments") or [])
                err_hints.append(f"possible_MDI_window_limit_or_invalid_arg(open_docs={open_cnt})")
            hint_str = f" [{', '.join(err_hints)}]" if err_hints else ""
            raise RuntimeError(f"OpenDoc6 failed (errors={err_code}, warnings={int(warns.value)}){hint_str}")
        return {
            "opened": True,
            "title": str(_call_or_prop(doc, "GetTitle")),
            "path": str(_call_or_prop(doc, "GetPathName")),
            "type": doc_type_name(_call_or_prop(doc, "GetType")),
            "errors": int(errs.value),
            "warnings": int(warns.value),
        }

    if tool == "sw_document_save":
        doc = get_active_doc()
        opts = 1 if args.get("silent", True) else 0
        errs = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        warns = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        ok = bool(doc.Save3(opts, errs, warns))
        return {"saved": ok, "path": str(_call_or_prop(doc, "GetPathName")), "errors": int(errs.value), "warnings": int(warns.value)}

    if tool == "sw_document_save_as":
        doc = get_active_doc()
        target = str(args.get("file_path", "")).strip()
        if not target:
            raise RuntimeError("file_path is required for sw_document_save_as")
        opts = 1 | (2 if args.get("copy", False) else 0)
        errs = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        warns = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        doc.ClearSelection2(True)
        ok = bool(_as_dispatch(doc.Extension).SaveAs3(target, 0, opts, NULL_DISPATCH, NULL_DISPATCH, errs, warns))
        return {"saved": ok, "target": target, "errors": int(errs.value), "warnings": int(warns.value)}

    if tool == "sw_document_close":
        app = get_sw_app()
        title = str(args.get("title", "") or "").strip()
        if not title:
            title = str(_call_or_prop(get_active_doc(), "GetTitle"))
        open_titles = []
        for raw_d in (_call_or_prop(app, "GetDocuments") or []):
            d_obj = _as_dispatch(raw_d)
            open_titles.append(str(_call_or_prop(d_obj, "GetTitle") or ""))
        matched = None
        for t_cur in open_titles:
            if t_cur == title:
                matched = t_cur
                break
        if matched is None and "." not in title:
            req_stem = os.path.splitext(title)[0]
            for t_cur in open_titles:
                if os.path.splitext(t_cur)[0] == req_stem:
                    matched = t_cur
                    break
        if matched is None:
            return {"closed": False, "title": title, "note": "Document not currently open"}
        app.CloseDoc(matched)
        return {"closed": True, "title": matched}

    if tool == "sw_document_list":
        app = get_sw_app()
        docs = _call_or_prop(app, "GetDocuments") or []
        out = []
        for raw in docs:
            d = _as_dispatch(raw)
            out.append({
                "title": str(_call_or_prop(d, "GetTitle")),
                "path": str(_call_or_prop(d, "GetPathName")),
                "type": doc_type_name(_call_or_prop(d, "GetType")),
                "dirty": bool(_call_or_prop(d, "GetSaveFlag")),
                "read_only": bool(_call_or_prop(d, "IsOpenedReadOnly")),
            })
        return {"count": len(out), "documents": out}

    if tool == "sw_configuration_list":
        doc = get_active_doc()
        names = list(_call_or_prop(doc, "GetConfigurationNames") or [])
        active = ""
        try:
            active = str(_as_dispatch(_as_dispatch(doc.ConfigurationManager).ActiveConfiguration).Name)
        except Exception:
            pass
        return {"active": active, "configurations": names}

    if tool == "sw_configuration_activate":
        doc = get_active_doc()
        name = str(args.get("name", "")).strip()
        if not name:
            raise RuntimeError("Configuration name is required")
        names = list(_call_or_prop(doc, "GetConfigurationNames") or [])
        if args.get("create_if_missing", False) and name not in names:
            _as_dispatch(doc.ConfigurationManager).AddConfiguration2(name, "", "", 0, "", "", False)
        ok = bool(doc.ShowConfiguration2(name))
        return {"activated": ok, "name": name}

    if tool == "sw_model_tree":
        doc = get_active_doc()
        include_sup = bool(args.get("include_suppressed", True))
        max_depth = max(1, int(args.get("max_depth", 3)))
        truncated = False

        def _collect_subs(parent_feat, depth):
            nonlocal truncated
            subs = []
            sf = _as_dispatch(_call_or_prop(parent_feat, "GetFirstSubFeature"))
            if sf is None:
                return subs
            if depth >= max_depth:
                truncated = True
                return subs
            while sf is not None:
                node = {"name": str(sf.Name), "type": str(_call_or_prop(sf, "GetTypeName2"))}
                nested = _collect_subs(sf, depth + 1)
                if nested:
                    node["sub_features"] = nested
                subs.append(node)
                sf = _as_dispatch(_call_or_prop(sf, "GetNextSubFeature"))
            return subs

        items = []
        feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while feat is not None:
            sup = False
            try:
                sup = bool(_call_or_prop(feat, "IsSuppressed"))
            except Exception:
                pass
            if include_sup or not sup:
                err_code = 0
                try:
                    is_w = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_BOOL, False)
                    err_code = int(feat.GetErrorCode2(is_w))
                except Exception:
                    pass
                subs = _collect_subs(feat, 1)
                items.append({
                    "name": str(feat.Name),
                    "type": str(_call_or_prop(feat, "GetTypeName2")),
                    "suppressed": sup,
                    "error_code": err_code,
                    "sub_features": subs,
                })
            feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
        return {"count": len(items), "max_depth": max_depth, "truncated": truncated, "features": items}

    if tool == "sw_model_dimensions":
        doc = get_active_doc()
        flt = str(args.get("feature_filter", "") or "").lower()
        dims = []
        feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while feat is not None:
            fname = str(feat.Name)
            if not flt or flt in fname.lower():
                dd = _as_dispatch(_call_or_prop(feat, "GetFirstDisplayDimension"))
                while dd is not None:
                    d = _as_dispatch(dd.GetDimension2(0))
                    if d is not None:
                        dims.append({
                            "full_name": str(d.FullName),
                            "name": str(d.Name),
                            "feature": fname,
                            "value_si": float(d.GetSystemValue2("")),
                            "value_display": float(d.Value),
                        })
                    dd = _as_dispatch(feat.GetNextDisplayDimension(dd))
            feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
        return {"count": len(dims), "dimensions": dims}

    if tool == "sw_model_rebuild_status":
        doc = get_active_doc()
        issues = []
        feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while feat is not None:
            is_w = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_BOOL, False)
            code = 0
            try:
                code = int(feat.GetErrorCode2(is_w))
            except Exception:
                pass
            if code != 0:
                issues.append({
                    "feature": str(feat.Name),
                    "type": str(_call_or_prop(feat, "GetTypeName2")),
                    "error_code": code,
                    "is_warning": bool(is_w.value),
                })
            feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
        return {"healthy": len(issues) == 0, "issue_count": len(issues), "issues": issues}

    if tool == "sw_model_rebuild":
        doc = get_active_doc()
        force = bool(args.get("force", False))
        ok = bool(doc.ForceRebuild3(False)) if force else bool(_call_or_prop(doc, "EditRebuild3"))
        return {"rebuilt": ok, "force": force}

    if tool == "sw_model_find":
        doc = get_active_doc()
        q = str(args.get("query", "")).lower()
        matches = []
        feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while feat is not None:
            fname = str(feat.Name)
            ftype = str(_call_or_prop(feat, "GetTypeName2"))
            if q in fname.lower() or q in ftype.lower():
                matches.append({"name": fname, "type": ftype})
            feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
        return {"count": len(matches), "matches": matches}

    if tool == "sw_model_mass":
        doc = get_active_doc()
        mp = _as_dispatch(_call_or_prop(_as_dispatch(doc.Extension), "CreateMassProperty2"))
        if mp is None:
            raise RuntimeError("CreateMassProperty2 returned null")
        com = list(mp.CenterOfMass or [])
        return {
            "mass_kg": round(float(mp.Mass), 6),
            "volume_mm3": round(float(mp.Volume) * 1e9, 4),
            "surface_area_mm2": round(float(mp.SurfaceArea) * 1e6, 4),
            "density_kg_m3": round(float(mp.Density), 4),
            "center_of_mass_mm": [round(float(c) * 1000.0, 4) for c in com[:3]] if len(com) >= 3 else [],
        }

    if tool == "sw_model_bounding_box":
        doc = get_active_doc()
        dt = int(_call_or_prop(doc, "GetType"))
        box = doc.GetPartBox(True) if dt == 1 else (doc.GetBox(0) if dt == 2 else None)
        if not box or len(box) < 6:
            raise RuntimeError("Bounding box unavailable")
        b = [float(v) for v in box]
        return {
            "size_mm": {
                "x": round((b[3] - b[0]) * 1000.0, 4),
                "y": round((b[4] - b[1]) * 1000.0, 4),
                "z": round((b[5] - b[2]) * 1000.0, 4),
            },
            "min_mm": [round(b[0] * 1000.0, 4), round(b[1] * 1000.0, 4), round(b[2] * 1000.0, 4)],
            "max_mm": [round(b[3] * 1000.0, 4), round(b[4] * 1000.0, 4), round(b[5] * 1000.0, 4)],
        }

    if tool == "sw_model_measure":
        doc = get_active_doc()
        ext = _as_dispatch(doc.Extension)
        if args.get("entity1") and args.get("type1"):
            doc.ClearSelection2(True)
            ok1 = bool(ext.SelectByID2(str(args["entity1"]), str(args["type1"]), 0.0, 0.0, 0.0, False, 0, NULL_DISPATCH, 0))
            if not ok1:
                raise RuntimeError(f"Failed to select entity1: {args['entity1']} ({args['type1']})")
            if args.get("entity2") and args.get("type2"):
                ok2 = bool(ext.SelectByID2(str(args["entity2"]), str(args["type2"]), 0.0, 0.0, 0.0, True, 0, NULL_DISPATCH, 0))
                if not ok2:
                    raise RuntimeError(f"Failed to select entity2: {args['entity2']} ({args['type2']})")
        elif args.get("entity2") or args.get("type2"):
            raise RuntimeError("entity1 and type1 are required when entity2/type2 is specified")
        m = _as_dispatch(_call_or_prop(ext, "CreateMeasure"))
        ok = bool(m.Calculate(NULL_DISPATCH))

        def _scale_opt(raw_val, factor):
            v = float(raw_val)
            return None if v < 0.0 else round(v * factor, 4)

        return {
            "calculated": ok,
            "distance_mm": _scale_opt(m.Distance, 1000.0),
            "angle_deg": _scale_opt(m.Angle, 180.0 / math.pi),
            "length_mm": _scale_opt(m.Length, 1000.0),
            "area_mm2": _scale_opt(m.Area, 1e6),
            "radius_mm": _scale_opt(m.Radius, 1000.0),
            "diameter_mm": _scale_opt(m.Diameter, 1000.0),
        }

    if tool == "sw_model_materials":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 1:
            raise RuntimeError("Material applies to part documents")
        cfg = str(args.get("configuration", "") or "")
        mat = str(args.get("material_name", "") or "")
        db = str(args.get("database", "solidworks materials.sldmat") or "solidworks materials.sldmat")
        if mat:
            doc.SetMaterialPropertyName2(cfg, db, mat)
        out_db = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_BSTR, "")
        cur_mat = doc.GetMaterialPropertyName2(cfg, out_db)
        return {"configuration": cfg, "material": str(cur_mat), "database": str(out_db.value)}

    if tool == "sw_body_color":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 1:
            raise RuntimeError("sw_body_color applies to part documents")

        def _norm_rgb(rgb_val):
            if not isinstance(rgb_val, (list, tuple)) or len(rgb_val) != 3:
                raise RuntimeError("rgb must be a 3-element array [r, g, b]")
            vals = [float(v) for v in rgb_val]
            if max(vals) > 1.0:
                vals = [v / 255.0 for v in vals]
            return [max(0.0, min(1.0, v)) for v in vals]

        def _build_mat_array(spec):
            if "rgb" not in spec or spec["rgb"] is None:
                raise RuntimeError("Each sw_body_color item must provide 'rgb' or set clear=true")
            r, g, b = _norm_rgb(spec["rgb"])
            return [
                r,
                g,
                b,
                float(spec.get("ambient", 0.5)),
                float(spec.get("diffuse", 0.85)),
                float(spec.get("specular", 0.45)),
                float(spec.get("shininess", 0.4)),
                float(spec.get("transparency", 0.0)),
                float(spec.get("emission", 0.0)),
            ]

        raw_bodies = doc.GetBodies2(0, True) or []
        bodies = [_as_dispatch(b) for b in raw_bodies]
        body_infos = []
        for b in bodies:
            bname = str(_call_or_prop(b, "Name"))
            cur_mp = None
            try:
                mp = _call_or_prop(b, "MaterialPropertyValues2")
                if mp is not None:
                    cur_mp = [round(float(x), 4) for x in mp]
            except Exception:
                cur_mp = None
            body_infos.append({"body": b, "name": bname, "material_values": cur_mp})

        items = args.get("items")
        if items is None:
            if args.get("rgb") is not None or args.get("clear"):
                items = [args]
            elif any(args.get(k) is not None for k in ("ambient", "diffuse", "specular", "shininess", "transparency", "emission")):
                raise RuntimeError("Optical properties require 'rgb' (or set clear=true) in sw_body_color")
            else:
                return {
                    "count": len(body_infos),
                    "bodies": [{"name": bi["name"], "material_values": bi["material_values"]} for bi in body_infos],
                }
        elif not isinstance(items, list):
            raise RuntimeError("sw_body_color 'items' must be an array of objects")

        updated = []
        unmatched = []
        for spec in items:
            if not isinstance(spec, dict):
                raise RuntimeError("Each entry in sw_body_color 'items' must be an object")
            target = str(spec.get("body_name", "") or "")
            use_prefix = bool(spec.get("match_prefix", False))
            if target.endswith("*"):
                target = target[:-1]
                use_prefix = True

            matched = []
            for bi in body_infos:
                bn = bi["name"]
                if not target:
                    matched.append(bi)
                elif use_prefix and bn.startswith(target):
                    matched.append(bi)
                elif bn == target:
                    matched.append(bi)

            if not matched:
                unmatched.append(target)
                continue

            if spec.get("clear"):
                for bi in matched:
                    cleared = bool(bi["body"].RemoveMaterialProperty(1, VT_EMPTY_ARG))
                    updated.append({"body_name": bi["name"], "cleared": cleared})
            else:
                arr = _build_mat_array(spec)
                mat_var = VARIANT(pythoncom.VT_ARRAY | pythoncom.VT_R8, arr)
                for bi in matched:
                    bi["body"].MaterialPropertyValues2 = mat_var
                    updated.append({"body_name": bi["name"], "rgb": [round(arr[0], 4), round(arr[1], 4), round(arr[2], 4)]})

        try:
            doc.GraphicsRedraw2()
        except Exception:
            pass

        return {
            "total_bodies": len(body_infos),
            "updated_count": len(updated),
            "updated": updated,
            "unmatched": unmatched,
        }

    if tool == "sw_property_list":
        doc = get_active_doc()
        cfg = str(args.get("configuration", "") or "")
        mgr = _as_dispatch(_as_dispatch(doc.Extension).CustomPropertyManager(cfg))
        names = list(_call_or_prop(mgr, "GetNames") or [])
        props = []
        for n in names:
            val = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_BSTR, "")
            res = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_BSTR, "")
            was_res = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_BOOL, False)
            mgr.Get5(str(n), False, val, res, was_res)
            props.append({"name": str(n), "expression": str(val.value), "resolved": str(res.value)})
        return {"configuration": cfg, "count": len(props), "properties": props}

    if tool == "sw_property_set":
        doc = get_active_doc()
        cfg = str(args.get("configuration", "") or "")
        name = str(args.get("name", ""))
        value = str(args.get("value", ""))
        mgr = _as_dispatch(_as_dispatch(doc.Extension).CustomPropertyManager(cfg))
        rc = int(mgr.Add3(name, 30, value, 2))
        return {"ok": rc == 0, "result_code": rc, "name": name, "value": value, "configuration": cfg}

    if tool == "sw_equation_list":
        doc = get_active_doc()
        eq_mgr = _as_dispatch(_call_or_prop(doc, "GetEquationMgr"))
        cnt = int(_call_or_prop(eq_mgr, "GetCount"))
        out = []
        for i in range(cnt):
            out.append({
                "index": i,
                "equation": str(eq_mgr.Equation(i)),
                "value": float(eq_mgr.Value(i)),
                "global_variable": bool(eq_mgr.GlobalVariable(i)),
                "disabled": bool(eq_mgr.Disabled(i)),
            })
        return {"count": cnt, "equations": out}

    if tool == "sw_equation_set":
        doc = get_active_doc()
        eq_mgr = _as_dispatch(_call_or_prop(doc, "GetEquationMgr"))
        eq = str(args.get("equation", ""))
        idx = int(args.get("index", -1))
        if idx >= 0:
            res = int(eq_mgr.SetEquationAndConfigurationOption(idx, eq, 1, VT_EMPTY_ARG))
        else:
            res = int(eq_mgr.Add2(-1, eq, True))
        _call_or_prop(eq_mgr, "EvaluateAll")
        return {"ok": res >= 0, "index": res, "equation": eq}

    if tool == "sw_equation_delete":
        doc = get_active_doc()
        eq_mgr = _as_dispatch(_call_or_prop(doc, "GetEquationMgr"))
        idx = int(args.get("index", -1))
        res = int(eq_mgr.Delete(idx))
        _call_or_prop(eq_mgr, "EvaluateAll")
        return {"deleted": res >= 0, "index": idx}

    if tool == "sw_sketch_read":
        doc = get_active_doc()
        sk_name = str(args.get("sketch_name", "") or "")
        if sk_name:
            feat = find_feature_by_name(doc, sk_name)
            if feat is None:
                raise RuntimeError(f"Sketch not found: {sk_name}")
            sk = _as_dispatch(_call_or_prop(feat, "GetSpecificFeature2"))
        else:
            sk = _as_dispatch(_as_dispatch(doc.SketchManager).ActiveSketch)
        if sk is None:
            raise RuntimeError("No active or specified sketch found.")
        code = int(_call_or_prop(sk, "GetConstrainedStatus"))
        solve = {3: "fully_defined", 2: "under_defined", 4: "over_defined", 5: "no_solution"}.get(code, f"status_{code}")
        segs = list(_call_or_prop(sk, "GetSketchSegments") or [])
        pts = list(_call_or_prop(sk, "GetSketchPoints2") or [])
        return {"sketch_name": sk_name, "solve": solve, "constrained_status_code": code, "segment_count": len(segs), "point_count": len(pts)}

    if tool == "sw_sketch_create":
        app = get_sw_app()
        doc = get_active_doc()
        sm = _as_dispatch(doc.SketchManager)
        if _as_dispatch(sm.ActiveSketch) is not None:
            raise RuntimeError("A sketch is already active; call sw_sketch_close before creating a new sketch.")
        plane = str(args.get("plane", "Top Plane"))
        entities = list(args.get("entities") or [])
        close_sk = bool(args.get("close_sketch", True))
        resolved_plane = select_plane_or_entity(doc, plane)
        sm.InsertSketch(True)
        created = draw_sketch_entities(app, doc, entities)
        active_sk = _as_dispatch(sm.ActiveSketch)
        code = int(_call_or_prop(active_sk, "GetConstrainedStatus")) if active_sk is not None else -1
        solve = {3: "fully_defined", 2: "under_defined", 4: "over_defined", 5: "no_solution"}.get(code, f"status_{code}")
        if close_sk:
            sm.InsertSketch(True)
        return {"plane": resolved_plane, "created_entities": created, "closed": close_sk, "solve": solve, "constrained_status_code": code}

    if tool == "sw_sketch_modify":
        app = get_sw_app()
        doc = get_active_doc()
        sk_name = str(args.get("sketch_name", ""))
        entities = list(args.get("entities") or [])
        close_sk = bool(args.get("close_sketch", True))
        feat = find_feature_by_name(doc, sk_name)
        if feat is None:
            raise RuntimeError(f"Sketch not found: {sk_name}")
        feat.Select2(False, 0)
        _call_or_prop(doc, "EditSketch")
        created = draw_sketch_entities(app, doc, entities)
        if close_sk:
            _as_dispatch(doc.SketchManager).InsertSketch(True)
        return {"sketch_name": sk_name, "added_entities": created, "closed": close_sk}

    if tool == "sw_sketch_close":
        doc = get_active_doc()
        sm = _as_dispatch(doc.SketchManager)
        if _as_dispatch(sm.ActiveSketch) is None:
            return {"closed": False, "note": "No active sketch to close"}
        sm.InsertSketch(True)
        _call_or_prop(doc, "EditRebuild3")
        return {"closed": True}

    if tool == "sw_dimension_set":
        doc = get_active_doc()
        dname = str(args.get("dimension_name", ""))
        val = float(args.get("value", 0))
        rebuild = bool(args.get("rebuild", True))
        dim = _as_dispatch(doc.Parameter(dname))
        if dim is None:
            raise RuntimeError(f"Dimension not found: {dname}")
        if args.get("is_angle") is not None:
            is_angle = bool(args["is_angle"])
        else:
            try:
                is_angle = int(_call_or_prop(dim, "GetType")) == 1
            except Exception:
                is_angle = False
        dim.SystemValue = val * math.pi / 180.0 if is_angle else val / 1000.0
        if rebuild:
            _call_or_prop(doc, "EditRebuild3")
        return {"dimension_name": dname, "value": val, "unit": "deg" if is_angle else "mm", "rebuilt": rebuild}

    if tool == "sw_feature_extrude":
        doc = get_active_doc()
        sk_name = str(args.get("sketch_name", "") or "")
        depth_m = float(args.get("depth", 10)) / 1000.0
        mid_plane = bool(args.get("mid_plane", False))
        reverse = bool(args.get("reverse", False))
        merge = bool(args.get("merge", True))
        draft_rad = float(args.get("draft_deg", 0)) * math.pi / 180.0
        if sk_name:
            doc.ClearSelection2(True)
            _as_dispatch(doc.Extension).SelectByID2(sk_name, "SKETCH", 0.0, 0.0, 0.0, False, 0, NULL_DISPATCH, 0)
        else:
            try:
                sel_cnt = int(_as_dispatch(doc.SelectionManager).GetSelectedObjectCount2(-1))
            except Exception:
                sel_cnt = 0
            if sel_cnt == 0:
                last_sk = None
                f = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
                while f is not None:
                    if str(_call_or_prop(f, "GetTypeName2")) == "ProfileFeature":
                        last_sk = f
                    f = _as_dispatch(_call_or_prop(f, "GetNextFeature"))
                if last_sk is not None:
                    last_sk.Select2(False, 0)
        end_cond = 6 if mid_plane else 0
        feat = _as_dispatch(_as_dispatch(doc.FeatureManager).FeatureExtrusion3(
            True, False, reverse, end_cond, 0, depth_m, 0.0,
            draft_rad != 0.0, False, False, False, draft_rad, 0.0,
            False, False, False, False, merge, True, True, 0, 0.0, False
        ))
        if feat is None:
            raise RuntimeError("FeatureExtrusion3 returned null. Ensure a valid closed sketch is selected.")
        return {"created": True, "feature": str(feat.Name), "depth_mm": depth_m * 1000.0}

    if tool == "sw_feature_extrude_cut":
        doc = get_active_doc()
        sk_name = str(args.get("sketch_name", "") or "")
        depth_m = float(args.get("depth", 10)) / 1000.0
        through_all = bool(args.get("through_all", False))
        both_dir = bool(args.get("both_directions", False))
        flip_side = bool(args.get("flip_side_to_cut", False))
        if sk_name:
            doc.ClearSelection2(True)
            _as_dispatch(doc.Extension).SelectByID2(sk_name, "SKETCH", 0.0, 0.0, 0.0, False, 0, NULL_DISPATCH, 0)
        end_cond = 1 if through_all else 0
        feat = _as_dispatch(_as_dispatch(doc.FeatureManager).FeatureCut4(
            not both_dir, flip_side, False, end_cond, end_cond, depth_m, depth_m,
            False, False, False, False, 0.0, 0.0, False, False, False, False,
            False, True, True, True, True, False, 0, 0.0, False, False
        ))
        if feat is None:
            raise RuntimeError("FeatureCut4 returned null.")
        return {"created": True, "feature": str(feat.Name), "through_all": through_all}

    if tool == "sw_feature_revolve":
        doc = get_active_doc()
        sk_name = str(args.get("sketch_name", "") or "")
        ang_rad = float(args.get("angle_deg", 360)) * math.pi / 180.0
        is_cut = bool(args.get("is_cut", False))
        merge = bool(args.get("merge", True))
        if sk_name:
            doc.ClearSelection2(True)
            _as_dispatch(doc.Extension).SelectByID2(sk_name, "SKETCH", 0.0, 0.0, 0.0, False, 0, NULL_DISPATCH, 0)
        feat = _as_dispatch(_as_dispatch(doc.FeatureManager).FeatureRevolve2(
            True, True, False, is_cut, False, False, 0, 0, ang_rad, 0.0,
            False, False, 0.0, 0.0, 0, 0.0, 0.0, merge, True, True
        ))
        if feat is None:
            raise RuntimeError("FeatureRevolve2 returned null.")
        return {"created": True, "feature": str(feat.Name)}

    if tool == "sw_feature_fillet":
        doc = get_active_doc()
        r_m = float(args.get("radius", 2)) / 1000.0
        propagate = bool(args.get("propagate_tangent", True))
        opts = 195 if propagate else 194
        feat = _as_dispatch(_as_dispatch(doc.FeatureManager).FeatureFillet3(
            opts, r_m, 0.0, 0.0, 0, 0, 0,
            EMPTY_DOUBLE_ARR, EMPTY_DOUBLE_ARR, EMPTY_DOUBLE_ARR,
            EMPTY_DOUBLE_ARR, EMPTY_DOUBLE_ARR, EMPTY_DOUBLE_ARR, EMPTY_DOUBLE_ARR
        ))
        if feat is None:
            raise RuntimeError("FeatureFillet3 returned null. Select edges or faces first.")
        return {"created": True, "feature": str(feat.Name), "radius_mm": r_m * 1000.0, "propagate_tangent": propagate}

    if tool == "sw_feature_chamfer":
        doc = get_active_doc()
        w_m = float(args.get("width", 1)) / 1000.0
        ang_rad = float(args.get("angle_deg", 45)) * math.pi / 180.0
        feat = _as_dispatch(_as_dispatch(doc.FeatureManager).InsertFeatureChamfer(4, 1, w_m, ang_rad, 0.0, 0.0, 0.0, 0.0))
        if feat is None:
            raise RuntimeError("InsertFeatureChamfer returned null. Select edges or faces first.")
        return {"created": True, "feature": str(feat.Name), "width_mm": w_m * 1000.0}

    if tool == "sw_feature_shell":
        doc = get_active_doc()
        t_m = float(args.get("thickness", 2)) / 1000.0
        outward = bool(args.get("outward", False))
        doc.InsertFeatureShell(t_m, outward)
        return {"created": True, "thickness_mm": t_m * 1000.0, "outward": outward}

    if tool == "sw_feature_hole":
        doc = get_active_doc()
        d_m = float(args.get("diameter", 6)) / 1000.0
        dep_m = float(args.get("depth", 10)) / 1000.0
        end_cond = 1 if args.get("through_all", False) else 0
        feat = _as_dispatch(_as_dispatch(doc.FeatureManager).SimpleHole2(
            d_m, True, False, False, end_cond, 0, dep_m, 0.0,
            False, False, False, False, 0.0, 0.0, False, False, False, False,
            True, True, True, True, False
        ))
        if feat is None:
            raise RuntimeError("SimpleHole2 returned null. Select a planar face first.")
        return {"created": True, "feature": str(feat.Name), "diameter_mm": d_m * 1000.0}

    if tool == "sw_feature_hole_gb":
        doc = get_active_doc()
        hole_type = str(args.get("hole_type", "tap")).strip().lower()
        size = str(args.get("size", "M6")).strip()
        dep_m = float(args.get("depth", 15)) / 1000.0
        std_name = str(args.get("standard", "GB")).strip().upper()
        # Verified against SolidWorks 2026 SolidWorks.Interop.swconst.dll
        std_map = {"GB": 13, "ISO": 8, "ANSI_METRIC": 1}
        type_map = {"counterbore": 0, "countersink": 1, "hole": 2, "tap": 4}
        fastener_map = {
            "GB": {"tap": 359, "counterbore": 361, "countersink": 362, "hole": 355},
            "ISO": {"tap": 147, "counterbore": 139, "countersink": 140, "hole": 143},
            "ANSI_METRIC": {"tap": 43, "counterbore": 33, "countersink": 35, "hole": 39},
        }
        if std_name not in std_map:
            raise RuntimeError(f"Unsupported standard: {std_name} (expected GB / ISO / ANSI_METRIC)")
        if hole_type not in type_map:
            raise RuntimeError(f"Unsupported hole_type: {hole_type} (expected tap / counterbore / countersink / hole)")
        sw_std = std_map[std_name]
        sw_type = type_map[hole_type]
        fastener = fastener_map[std_name][hole_type]
        end_cond = VARIANT(pythoncom.VT_I2, 1 if args.get("through_all", False) else 0)
        feat = _as_dispatch(_as_dispatch(doc.FeatureManager).HoleWizard5(
            sw_type, sw_std, fastener, size, end_cond,
            0.0, dep_m, -1.0,
            -1.0, -1.0, -1.0, -1.0, -1.0, -1.0,
            -1.0, -1.0, -1.0, -1.0, -1.0, -1.0,
            "", False, False, True, False, True, False
        ))
        if feat is None:
            raise RuntimeError(f"HoleWizard5 failed for {std_name} {size} ({hole_type}). Select a planar face first.")
        return {"created": True, "feature": str(feat.Name), "standard": std_name, "size": size, "hole_type": hole_type}

    if tool == "sw_feature_suppress":
        doc = get_active_doc()
        fname = str(args.get("feature_name", ""))
        sup = bool(args.get("suppress", True))
        feat = find_feature_by_name(doc, fname)
        if feat is None:
            raise RuntimeError(f"Feature not found: {fname}")
        ok = bool(feat.SetSuppression2(0 if sup else 1, 2, VT_EMPTY_ARG))
        return {"ok": ok, "feature": fname, "suppressed": sup}

    if tool == "sw_feature_delete":
        doc = get_active_doc()
        fname = str(args.get("feature_name", ""))
        feat = find_feature_by_name(doc, fname)
        if feat is None:
            raise RuntimeError(f"Feature not found: {fname}")
        doc.ClearSelection2(True)
        sel_ok = bool(feat.Select2(False, 0))
        if not sel_ok:
            doc.ClearSelection2(True)
            return {"deleted": False, "feature": fname, "reason": "Select2 failed; aborted to protect tree selection"}
        # Verified swDeleteSelectionOptions_e: swDelete_Children=1, swDelete_Absorbed=2
        opts = (2 if args.get("delete_absorbed", False) else 0) | (1 if args.get("delete_children", False) else 0)
        ok = bool(_as_dispatch(doc.Extension).DeleteSelection2(opts))
        doc.ClearSelection2(True)
        return {"deleted": ok, "feature": fname}

    if tool == "sw_sheetmetal_read":
        doc = get_active_doc()
        sm_info = None
        flat_sup = None
        feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while feat is not None:
            tn = str(_call_or_prop(feat, "GetTypeName2"))
            if tn == "SheetMetal":
                d = _as_dispatch(_call_or_prop(feat, "GetDefinition"))
                sm_info = {
                    "feature": str(feat.Name),
                    "thickness_mm": round(float(d.Thickness) * 1000.0, 4),
                    "bend_radius_mm": round(float(d.BendRadius) * 1000.0, 4),
                    "k_factor": round(float(d.KFactor), 4),
                }
            elif tn == "FlatPattern":
                flat_sup = bool(_call_or_prop(feat, "IsSuppressed"))
            feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
        if sm_info is None:
            raise RuntimeError("Current document is not a sheet metal part.")
        sm_info["is_flattened"] = (flat_sup is False)
        return sm_info

    if tool == "sw_sheetmetal_flatten":
        doc = get_active_doc()
        flatten = bool(args.get("flatten", True))
        feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while feat is not None:
            if str(_call_or_prop(feat, "GetTypeName2")) == "FlatPattern":
                ok = bool(feat.SetSuppression2(1 if flatten else 0, 2, VT_EMPTY_ARG))
                _call_or_prop(doc, "EditRebuild3")
                return {"ok": ok, "flattened": flatten, "feature": str(feat.Name)}
            feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
        raise RuntimeError("No FlatPattern feature found.")

    if tool == "sw_sheetmetal_convert":
        doc = get_active_doc()
        t_m = float(args.get("thickness", 2)) / 1000.0
        r_m = float(args.get("bend_radius", 2)) / 1000.0
        kf = float(args.get("k_factor", 0.44))
        ok_conv = bool(_as_dispatch(doc.FeatureManager).InsertConvertToSheetMetal2(
            t_m, False, False, r_m, 0.0, 1, 0.5, 1, 0.0, False
        ))
        if not ok_conv:
            raise RuntimeError("InsertConvertToSheetMetal2 returned False. Select fixed face and bend edges first.")
        sm_feat_name = None
        sm_f = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while sm_f is not None:
            if str(_call_or_prop(sm_f, "GetTypeName2")) == "SheetMetal":
                sm_feat_name = str(sm_f.Name)
                d = _as_dispatch(_call_or_prop(sm_f, "GetDefinition"))
                if d is not None:
                    accessed = False
                    try:
                        accessed = bool(d.AccessSelections(doc, NULL_DISPATCH))
                        d.KFactor = kf
                        ok_mod = bool(sm_f.ModifyDefinition(d, doc, NULL_DISPATCH))
                        if not ok_mod and accessed:
                            d.ReleaseSelectionAccess()
                    except Exception:
                        if accessed:
                            try:
                                d.ReleaseSelectionAccess()
                            except Exception:
                                pass
                break
            sm_f = _as_dispatch(_call_or_prop(sm_f, "GetNextFeature"))
        return {"converted": True, "feature": sm_feat_name, "thickness_mm": t_m * 1000.0, "k_factor": kf}

    if tool == "sw_sheetmetal_set_parameters":
        doc = get_active_doc()
        feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while feat is not None:
            if str(_call_or_prop(feat, "GetTypeName2")) == "SheetMetal":
                d = _as_dispatch(_call_or_prop(feat, "GetDefinition"))
                accessed = bool(d.AccessSelections(doc, NULL_DISPATCH))
                try:
                    if args.get("thickness") is not None:
                        d.Thickness = float(args["thickness"]) / 1000.0
                    if args.get("bend_radius") is not None:
                        d.BendRadius = float(args["bend_radius"]) / 1000.0
                    if args.get("k_factor") is not None:
                        d.KFactor = float(args["k_factor"])
                    ok = bool(feat.ModifyDefinition(d, doc, NULL_DISPATCH))
                    if not ok and accessed:
                        d.ReleaseSelectionAccess()
                    return {"updated": ok, "feature": str(feat.Name)}
                except Exception:
                    if accessed:
                        try:
                            d.ReleaseSelectionAccess()
                        except Exception:
                            pass
                    raise
            feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
        raise RuntimeError("No SheetMetal feature found.")

    if tool == "sw_export_flat_pattern":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 1:
            raise RuntimeError("Flat pattern export requires a sheet metal part.")
        out_path = str(args.get("output_path", "")).strip()
        if not out_path:
            raise RuntimeError("output_path is required for sw_export_flat_pattern")
        model_path = str(_call_or_prop(doc, "GetPathName"))
        if not model_path:
            raise RuntimeError("Please save the part before exporting flat pattern DXF.")
        doc.ClearSelection2(True)
        opts = 1 | (4 if args.get("include_bend_lines", True) else 0) | (8 if args.get("include_sketches", False) else 0)
        align = VARIANT(pythoncom.VT_ARRAY | pythoncom.VT_R8, [0.0] * 12)
        ok = bool(doc.ExportToDWG2(out_path, model_path, 1, True, align, False, False, opts, VT_EMPTY_ARG))
        return {"exported": ok, "output_path": out_path}

    if tool == "sw_assembly_components":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 2:
            raise RuntimeError("Active document is not an assembly.")
        comps = doc.GetComponents(bool(args.get("top_level_only", False))) or []
        status_labels = {
            0: "unknown",
            1: "unknown",
            2: "under_constrained",
            3: "fully_constrained",
            4: "over_constrained",
            5: "no_solution",
            6: "invalid_solution",
            7: "autosolve_off",
        }
        out = []
        for raw in comps:
            c = _as_dispatch(raw)
            cs = -1
            try:
                cs = int(_call_or_prop(c, "GetConstrainedStatus"))
            except Exception:
                cs = -1
            out.append({
                "name": str(c.Name2),
                "path": str(_call_or_prop(c, "GetPathName")),
                "configuration": str(c.ReferencedConfiguration),
                "suppressed": bool(_call_or_prop(c, "IsSuppressed")),
                "fixed": bool(_call_or_prop(c, "IsFixed")),
                "constrained_status": cs,
                "constrained_label": status_labels.get(cs, "unknown"),
            })
        return {"count": len(out), "components": out}

    if tool == "sw_assembly_insert":
        app = get_sw_app()
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 2:
            raise RuntimeError("Active document is not an assembly.")
        fp = os.path.normpath(str(args.get("file_path", "")))
        if not os.path.exists(fp):
            raise RuntimeError(f"Component file not found: {fp}")
        ext = os.path.splitext(fp)[1].lower()
        sw_type = {".sldprt": 1, ".sldasm": 2}.get(ext, 1)
        cfg = str(args.get("configuration", "") or "")
        asm_title = str(_call_or_prop(doc, "GetTitle"))
        norm_target = os.path.normcase(fp)
        already_open = False
        for raw_d in (_call_or_prop(app, "GetDocuments") or []):
            d_obj = _as_dispatch(raw_d)
            p_open = str(_call_or_prop(d_obj, "GetPathName") or "")
            if p_open and os.path.normcase(os.path.normpath(p_open)) == norm_target:
                already_open = True
                break
        temp_opened_title = None
        if not already_open:
            errs = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
            warns = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
            app.DocumentVisible(False, sw_type)
            try:
                comp_doc = _as_dispatch(app.OpenDoc6(fp, sw_type, 1, cfg, errs, warns))
            finally:
                app.DocumentVisible(True, sw_type)
            if comp_doc is None:
                raise RuntimeError(f"Failed to preload component before AddComponent5: {fp} (errors={int(errs.value)})")
            temp_opened_title = str(_call_or_prop(comp_doc, "GetTitle"))
            act_err = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
            app.ActivateDoc3(asm_title, False, 1, act_err)
        try:
            comp = _as_dispatch(doc.AddComponent5(
                fp, 0, cfg, bool(cfg), cfg,
                float(args.get("x", 0)) / 1000.0,
                float(args.get("y", 0)) / 1000.0,
                float(args.get("z", 0)) / 1000.0,
            ))
        finally:
            if temp_opened_title:
                try:
                    app.CloseDoc(temp_opened_title)
                except Exception:
                    pass
        if comp is None:
            raise RuntimeError(f"AddComponent5 failed for {fp}")
        return {"inserted": True, "component": str(comp.Name2), "path": fp, "configuration": cfg}

    if tool == "sw_component_transform":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 2:
            raise RuntimeError("Active document is not an assembly.")
        cname = str(args.get("component_name", ""))
        comp = _as_dispatch(doc.GetComponentByName(cname))
        if comp is None:
            raise RuntimeError(f"Component not found: {cname}")
        xf = _as_dispatch(comp.Transform2)
        if xf is None:
            raise RuntimeError(f"Component '{cname}' has no Transform2 (may be suppressed or lightweight)")
        arr = list(xf.ArrayData)
        changed = False
        rot_axes = args.get("rotation_axes")
        if rot_axes is not None:
            if not isinstance(rot_axes, list) or len(rot_axes) != 9:
                raise RuntimeError("rotation_axes must be a 9-element numeric array")
            for idx in range(9):
                arr[idx] = float(rot_axes[idx])
            arr[12] = 1.0
            changed = True
        if args.get("x") is not None:
            arr[9] = float(args["x"]) / 1000.0
            changed = True
        elif float(args.get("dx", 0)):
            arr[9] += float(args.get("dx", 0)) / 1000.0
            changed = True
        if args.get("y") is not None:
            arr[10] = float(args["y"]) / 1000.0
            changed = True
        elif float(args.get("dy", 0)):
            arr[10] += float(args.get("dy", 0)) / 1000.0
            changed = True
        if args.get("z") is not None:
            arr[11] = float(args["z"]) / 1000.0
            changed = True
        elif float(args.get("dz", 0)):
            arr[11] += float(args.get("dz", 0)) / 1000.0
            changed = True
        if changed:
            arr = [float(v) for v in arr]
            app = get_sw_app()

            def _matches(cur_arr):
                if not cur_arr or len(cur_arr) < 12:
                    return False
                return (
                    abs(float(cur_arr[9]) - arr[9]) < 1e-5
                    and abs(float(cur_arr[10]) - arr[10]) < 1e-5
                    and abs(float(cur_arr[11]) - arr[11]) < 1e-5
                    and all(abs(float(cur_arr[i]) - arr[i]) < 1e-3 for i in range(9))
                )

            # Step 1: Construct a verified IMathTransform containing `arr`
            new_xf = None
            build_errs = []

            def _build_via_arraydata(val):
                t = _as_dispatch(comp.Transform2)
                t.ArrayData = val
                return t

            def _get_math_util():
                try:
                    return _as_dispatch(app.GetMathUtility())
                except Exception:
                    return _as_dispatch(_call_or_prop(app, "GetMathUtility"))

            def _build_via_setdata(use_variant):
                mu = _get_math_util()
                def _vec(vals):
                    arg = VARIANT(pythoncom.VT_ARRAY | pythoncom.VT_R8, vals) if use_variant else tuple(vals)
                    return _as_dispatch(mu.CreateVector(arg))
                t = _as_dispatch(comp.Transform2)
                t.SetData(_vec(arr[0:3]), _vec(arr[3:6]), _vec(arr[6:9]), _vec(arr[9:12]), 1.0)
                return t

            builders = [
                ("xf.ArrayData(VT_R8)", lambda: _build_via_arraydata(VARIANT(pythoncom.VT_ARRAY | pythoncom.VT_R8, arr))),
                ("xf.ArrayData(tuple)", lambda: _build_via_arraydata(tuple(arr))),
                ("xf.ArrayData(VT_VARIANT)", lambda: _build_via_arraydata(VARIANT(pythoncom.VT_ARRAY | pythoncom.VT_VARIANT, arr))),
                ("xf.ArrayData(list)", lambda: _build_via_arraydata(arr)),
                ("CreateTransform(VT_R8)", lambda: _as_dispatch(_get_math_util().CreateTransform(VARIANT(pythoncom.VT_ARRAY | pythoncom.VT_R8, arr)))),
                ("CreateTransform(tuple)", lambda: _as_dispatch(_get_math_util().CreateTransform(tuple(arr)))),
                ("SetData(VT_R8)", lambda: _build_via_setdata(True)),
            ]
            for bname, bfn in builders:
                try:
                    cand = bfn()
                    if cand is not None and _matches(list(cand.ArrayData)):
                        new_xf = cand
                        break
                    build_errs.append(f"{bname}=mismatch({[round(float(x),4) for x in list(cand.ArrayData)[:12]] if cand is not None else None})")
                except Exception as exc:
                    build_errs.append(f"{bname}=err({exc})")

            if new_xf is None:
                raise RuntimeError(f"Failed to construct MathTransform for '{cname}': {'; '.join(build_errs)}")

            # Step 2: Apply new_xf to component using COM-safe setters with read-back check
            applied = False
            set_errs = []

            def _set_putref():
                dispid = comp._oleobj_.GetIDsOfNames("Transform2")
                comp._oleobj_.Invoke(dispid, 0, pythoncom.DISPATCH_PROPERTYPUTREF, 0, new_xf._oleobj_)

            setters = [
                ("SetTransformAndSolve2", lambda: comp.SetTransformAndSolve2(new_xf)),
                ("Transform2(PutRef)", _set_putref),
                ("Transform2(assign)", lambda: setattr(comp, "Transform2", new_xf)),
                ("SetTransformAndSolve", lambda: comp.SetTransformAndSolve(new_xf)),
            ]
            for sname, sfn in setters:
                try:
                    sfn()
                    cur = list(_as_dispatch(comp.Transform2).ArrayData)
                    if _matches(cur):
                        applied = True
                        break
                    set_errs.append(f"{sname}=unchanged({[round(float(x),4) for x in cur[:12]]})")
                except Exception as exc:
                    set_errs.append(f"{sname}=err({exc})")

            if not applied:
                raise RuntimeError(f"Failed to apply Transform2 to '{cname}': {'; '.join(set_errs)}")
            _call_or_prop(doc, "EditRebuild3")
        actual_arr = list(_as_dispatch(comp.Transform2).ArrayData)
        box = None
        try:
            b_raw = comp.GetBox(False, False)
            if b_raw and len(b_raw) == 6:
                box = [round(float(v) * 1000.0, 2) for v in b_raw]
        except Exception:
            box = None
        return {
            "component": cname,
            "position_mm": [round(float(actual_arr[9]) * 1000.0, 4), round(float(actual_arr[10]) * 1000.0, 4), round(float(actual_arr[11]) * 1000.0, 4)],
            "rotation_axes": [round(float(actual_arr[i]), 6) for i in range(9)],
            "box_mm": box,
        }

    if tool == "sw_mate_list":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 2:
            raise RuntimeError("Active document is not an assembly.")
        mates = []
        feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while feat is not None:
            if str(_call_or_prop(feat, "GetTypeName2")) == "MateGroup":
                mf = _as_dispatch(_call_or_prop(feat, "GetFirstSubFeature"))
                while mf is not None:
                    err_code = 0
                    is_warn = False
                    try:
                        is_warn_var = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_BOOL, False)
                        err_code = int(mf.GetErrorCode2(is_warn_var))
                        is_warn = bool(is_warn_var.value)
                    except Exception:
                        pass
                    mates.append({
                        "name": str(mf.Name),
                        "type": str(_call_or_prop(mf, "GetTypeName2")),
                        "suppressed": bool(_call_or_prop(mf, "IsSuppressed")),
                        "error_code": err_code,
                        "is_warning": is_warn,
                    })
                    mf = _as_dispatch(_call_or_prop(mf, "GetNextSubFeature"))
            feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
        return {"count": len(mates), "mates": mates}

    if tool == "sw_mate_add":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 2:
            raise RuntimeError("Active document is not an assembly.")
        mt = str(args.get("mate_type", "coincident")).strip().lower()
        type_map = {
            "coincident": 0,
            "concentric": 1,
            "perpendicular": 2,
            "parallel": 3,
            "tangent": 4,
            "distance": 5,
            "limit_distance": 5,
            "angle": 6,
            "limit_angle": 6,
            "width": 11,
        }
        if mt not in type_map:
            raise RuntimeError(f"Unsupported mate_type: {mt}")
        type_code = type_map[mt]
        align_code = int(args.get("align", 2))
        flip = bool(args.get("flip", False))
        lock_rot = bool(args.get("lock_rotation", False))
        rebuild = bool(args.get("rebuild", True))

        # Optional inline selection of entity1 / entity2 (supports Chinese/English standard plane auto-fallback)
        e1 = args.get("entity1")
        e2 = args.get("entity2")
        if bool(e1) != bool(e2):
            raise RuntimeError("Both entity1 and entity2 must be provided together (or omit both to use current selection)")
        if mt == "width" and (e1 or e2):
            raise RuntimeError("width mate requires 3-4 pre-selected faces (width faces mark=16, tab faces mark=1) via sw_select_by_id before calling sw_mate_add without entity1/entity2")
        if e1 and e2:
            ext = _as_dispatch(doc.Extension)
            doc.ClearSelection2(True)
            plane_alias_groups = {
                "前视基准面": ["Front Plane", "Front"],
                "Front Plane": ["前视基准面", "Front"],
                "Front": ["前视基准面", "Front Plane"],
                "上视基准面": ["Top Plane", "Top"],
                "Top Plane": ["上视基准面", "Top"],
                "Top": ["上视基准面", "Top Plane"],
                "右视基准面": ["Right Plane", "Right"],
                "Right Plane": ["右视基准面", "Right"],
                "Right": ["右视基准面", "Right Plane"],
            }
            def _find_comp_entity(ent_spec, prefer_part_doc=False):
                comp_name = str(ent_spec.get("component", "")).strip()
                ftype_req = str(ent_spec.get("face_type", "")).strip().lower()
                tx_mm = float(ent_spec.get("x", 0))
                ty_mm = float(ent_spec.get("y", 0))
                tz_mm = float(ent_spec.get("z", 0))
                req_vec = ent_spec.get("normal") or ent_spec.get("axis")
                comp = _as_dispatch(doc.GetComponentByName(comp_name))
                if comp is None:
                    raise RuntimeError(f"Component not found for face pick: {comp_name}")
                c_xf = _as_dispatch(comp.Transform2)
                if c_xf is None:
                    raise RuntimeError(f"Component '{comp_name}' has no Transform2 (may be suppressed)")
                arr = [float(v) for v in list(c_xf.ArrayData)]

                def _xf_pt_mm(lx, ly, lz):
                    return (
                        (lx * arr[0] + ly * arr[3] + lz * arr[6] + arr[9]) * 1000.0,
                        (lx * arr[1] + ly * arr[4] + lz * arr[7] + arr[10]) * 1000.0,
                        (lx * arr[2] + ly * arr[5] + lz * arr[8] + arr[11]) * 1000.0,
                    )

                def _xf_vec(dx, dy, dz):
                    vx = dx * arr[0] + dy * arr[3] + dz * arr[6]
                    vy = dx * arr[1] + dy * arr[4] + dz * arr[7]
                    vz = dx * arr[2] + dy * arr[5] + dz * arr[8]
                    vn = math.sqrt(vx * vx + vy * vy + vz * vz) or 1.0
                    return (vx / vn, vy / vn, vz / vn)

                # Default to comp.GetBodies2(0) so multi-configuration parts (e.g. config "300") match exact active assembly geometry.
                use_part_bodies = False
                bodies = []
                if not prefer_part_doc:
                    try:
                        bodies = comp.GetBodies2(0) or []
                    except Exception:
                        bodies = []
                if not bodies:
                    try:
                        pdoc = _as_dispatch(_call_or_prop(comp, "GetModelDoc2"))
                        if pdoc is not None and int(_call_or_prop(pdoc, "GetType")) == 1:
                            pb = pdoc.GetBodies2(0, True) or []
                            if pb:
                                bodies = pb
                                use_part_bodies = True
                    except Exception:
                        bodies = []
                if not bodies:
                    bodies = comp.GetBodies2(0) or []

                best_face = None
                best_score = 1e12
                for raw_b in bodies:
                    body = _as_dispatch(raw_b)
                    for raw_f in (_call_or_prop(body, "GetFaces") or []):
                        face = _as_dispatch(raw_f)
                        surf = _as_dispatch(_call_or_prop(face, "GetSurface"))
                        is_cyl = bool(_call_or_prop(surf, "IsCylinder"))
                        is_pln = bool(_call_or_prop(surf, "IsPlane"))
                        if ftype_req == "cylinder" and not is_cyl:
                            continue
                        if ftype_req == "plane" and not is_pln:
                            continue
                        if is_pln:
                            pp = list(surf.PlaneParams)
                            nx, ny, nz = _xf_vec(float(pp[0]), float(pp[1]), float(pp[2]))
                            if req_vec is not None and len(req_vec) == 3:
                                if abs(nx * req_vec[0] + ny * req_vec[1] + nz * req_vec[2]) < 0.90:
                                    continue
                            ox, oy, oz = _xf_pt_mm(float(pp[3]), float(pp[4]), float(pp[5]))
                            pdist = abs((tx_mm - ox) * nx + (ty_mm - oy) * ny + (tz_mm - oz) * nz)
                            if pdist > 2.5:
                                continue
                            tb = 0.0
                            try:
                                fb = _call_or_prop(face, "GetBox")
                                if fb and len(fb) == 6:
                                    bx, by, bz = _xf_pt_mm(0.5*(float(fb[0])+float(fb[3])), 0.5*(float(fb[1])+float(fb[4])), 0.5*(float(fb[2])+float(fb[5])))
                                    tb = math.sqrt((bx - tx_mm)**2 + (by - ty_mm)**2 + (bz - tz_mm)**2) * 0.001
                            except Exception:
                                pass
                            sc = pdist * 10.0 + tb
                            if sc < best_score:
                                best_score = sc
                                best_face = face
                        elif is_cyl:
                            cp = list(surf.CylinderParams)
                            ax, ay, az = _xf_vec(float(cp[3]), float(cp[4]), float(cp[5]))
                            if req_vec is not None and len(req_vec) == 3:
                                if abs(ax * req_vec[0] + ay * req_vec[1] + az * req_vec[2]) < 0.90:
                                    continue
                            ox, oy, oz = _xf_pt_mm(float(cp[0]), float(cp[1]), float(cp[2]))
                            r_mm = float(cp[6]) * 1000.0
                            dx, dy, dz = tx_mm - ox, ty_mm - oy, tz_mm - oz
                            proj = dx * ax + dy * ay + dz * az
                            rx, ry, rz = dx - proj * ax, dy - proj * ay, dz - proj * az
                            rad_dist = math.sqrt(rx*rx + ry*ry + rz*rz)
                            surf_err = abs(rad_dist - r_mm)
                            if surf_err > 2.5:
                                continue
                            sc = surf_err * 10.0 + abs(proj) * 0.001
                            if sc < best_score:
                                best_score = sc
                                best_face = face
                if best_face is None:
                    raise RuntimeError(f"No matching {ftype_req} face near ({tx_mm:.2f},{ty_mm:.2f},{tz_mm:.2f}) on {comp_name}")
                if use_part_bodies:
                    corr = comp.GetCorrespondingEntity(best_face)
                    if corr is None:
                        raise RuntimeError(f"GetCorrespondingEntity returned null for face on {comp_name}")
                    return _as_dispatch(corr)
                return best_face

            def _is_comp_face(ent_spec):
                return isinstance(ent_spec, dict) and bool(str(ent_spec.get("component", "")).strip()) and str(ent_spec.get("type", "FACE")).upper() == "FACE"

            def _build_create_mate(e_a, e_b):
                mdata = _as_dispatch(doc.CreateMateData(type_code))
                # SolidWorks 2024-2026 Python win32com requires VT_ARRAY | VT_DISPATCH (not VT_VARIANT)
                mdata.EntitiesToMate = VARIANT(pythoncom.VT_ARRAY | pythoncom.VT_DISPATCH, (e_a, e_b))
                try:
                    mdata.MateAlignment = align_code
                except Exception:
                    pass
                if mt == "concentric":
                    mdata.LockRotation = lock_rot
                elif mt == "distance":
                    mdata.Distance = dist_m
                    try:
                        mdata.FlipDimension = flip
                    except Exception:
                        pass
                elif mt == "limit_distance":
                    mdata.IsAdvancedMate = True
                    mdata.Distance = dist_m
                    mdata.MinimumDistance = min_dist_m
                    mdata.MaximumDistance = max_dist_m
                    try:
                        mdata.FlipDimension = flip
                    except Exception:
                        pass
                elif mt == "angle":
                    mdata.Angle = ang_rad
                    try:
                        mdata.FlipDimension = flip
                    except Exception:
                        pass
                elif mt == "limit_angle":
                    mdata.IsAdvancedMate = True
                    mdata.Angle = ang_rad
                    mdata.MinimumAngle = min_ang_rad
                    mdata.MaximumAngle = max_ang_rad
                    try:
                        mdata.FlipDimension = flip
                    except Exception:
                        pass
                return doc.CreateMate(mdata)

            dist_m = float(args.get("distance", 0)) / 1000.0
            max_dist_m = float(args.get("max_distance", args.get("distance", 0))) / 1000.0
            min_dist_m = float(args.get("min_distance", args.get("distance", 0))) / 1000.0
            if mt == "limit_distance":
                if max_dist_m < min_dist_m:
                    min_dist_m, max_dist_m = max_dist_m, min_dist_m
                if dist_m < min_dist_m or dist_m > max_dist_m:
                    dist_m = 0.5 * (min_dist_m + max_dist_m)
            ang_rad = float(args.get("angle_deg", 0)) * math.pi / 180.0
            max_ang_rad = float(args.get("max_angle_deg", args.get("angle_deg", 0))) * math.pi / 180.0
            min_ang_rad = float(args.get("min_angle_deg", args.get("angle_deg", 0))) * math.pi / 180.0
            if mt == "limit_angle":
                if max_ang_rad < min_ang_rad:
                    min_ang_rad, max_ang_rad = max_ang_rad, min_ang_rad
                if ang_rad < min_ang_rad or ang_rad > max_ang_rad:
                    ang_rad = 0.5 * (min_ang_rad + max_ang_rad)

            if _is_comp_face(e1) and _is_comp_face(e2):
                ent1 = _find_comp_entity(e1, prefer_part_doc=False)
                ent2 = _find_comp_entity(e2, prefer_part_doc=False)
                mate = None
                method_used = "CreateMate(VT_DISPATCH)"
                err_st = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
                diag_errs = []
                sel_diag = {}
                # Method 1: Modern SW 2024-2026 CreateMate with VT_ARRAY | VT_DISPATCH
                try:
                    mate = _build_create_mate(ent1, ent2)
                except Exception as exc:
                    diag_errs.append(f"CreateMate={exc}")
                    mate = None
                # Method 2: Fallback to IEntity.Select4 + AddMate5 (and retry with GetCorrespondingEntity if needed)
                if mate is None:
                    sel_mgr = _as_dispatch(doc.SelectionManager)
                    sel_data = NULL_DISPATCH
                    mark_val = 16 if mt == "width" else 1
                    try:
                        sd_raw = _call_or_prop(sel_mgr, "CreateSelectData")
                        if sd_raw is not None:
                            sd_obj = _as_dispatch(sd_raw)
                            sd_obj.Mark = mark_val
                            sel_data = sd_obj
                    except Exception:
                        sel_data = NULL_DISPATCH
                    doc.ClearSelection2(True)
                    ok1 = bool(ent1.Select4(False, sel_data))
                    ok2 = bool(ent2.Select4(True, sel_data))
                    sel_all = int(sel_mgr.GetSelectedObjectCount2(-1))
                    if sel_all < 2:
                        try:
                            ent1_p = _find_comp_entity(e1, prefer_part_doc=True)
                            ent2_p = _find_comp_entity(e2, prefer_part_doc=True)
                            doc.ClearSelection2(True)
                            ok1 = bool(ent1_p.Select4(False, sel_data))
                            ok2 = bool(ent2_p.Select4(True, sel_data))
                            sel_all = int(sel_mgr.GetSelectedObjectCount2(-1))
                        except Exception as exc:
                            diag_errs.append(f"PartDocFallback={exc}")
                    try:
                        sel_mgr.SetSelectedObjectMark(1, mark_val, 0)
                        sel_mgr.SetSelectedObjectMark(2, mark_val, 0)
                    except Exception:
                        pass
                    sel_m1 = int(sel_mgr.GetSelectedObjectCount2(mark_val))
                    sel_diag = {"ok1": ok1, "ok2": ok2, "sel_all": sel_all, "sel_m1": sel_m1}
                    mate = doc.AddMate5(
                        type_code, align_code, flip,
                        dist_m, max_dist_m, min_dist_m,
                        0.0, 0.0,
                        ang_rad, max_ang_rad, min_ang_rad,
                        False, lock_rot, 0, err_st
                    )
                    method_used = "IEntity.Select4+AddMate5"
                    if mate is None and sel_all >= 2:
                        try:
                            so1 = sel_mgr.GetSelectedObject6(1, -1)
                            so2 = sel_mgr.GetSelectedObject6(2, -1)
                            mate = _build_create_mate(so1, so2)
                            method_used = "IEntity.Select4+CreateMate(VT_DISPATCH)"
                        except Exception as exc:
                            diag_errs.append(f"SelCreateMate={exc}")
                doc.ClearSelection2(True)
                if rebuild:
                    _call_or_prop(doc, "EditRebuild3")
                final_err = 1 if (mate is not None and int(err_st.value) == 0) else int(err_st.value)
                return {
                    "created": mate is not None,
                    "mate_name": str(_as_dispatch(mate).Name) if mate is not None else None,
                    "mate_type": mt,
                    "error_status": final_err,
                    "method": method_used,
                    "sel_diag": sel_diag,
                    "diag_errs": diag_errs,
                }

            def _sel_ent(ent_spec, append_flag):
                if _is_comp_face(ent_spec):
                    ent_obj = _find_comp_entity(ent_spec, prefer_part_doc=False)
                    sel_mgr = _as_dispatch(doc.SelectionManager)
                    sel_data = NULL_DISPATCH
                    try:
                        sd_raw = _call_or_prop(sel_mgr, "CreateSelectData")
                        if sd_raw is not None:
                            sd_obj = _as_dispatch(sd_raw)
                            sd_obj.Mark = int(ent_spec.get("mark", 1))
                            sel_data = sd_obj
                    except Exception:
                        sel_data = NULL_DISPATCH
                    if not bool(ent_obj.Select4(append_flag, sel_data)):
                        ent_obj = _find_comp_entity(ent_spec, prefer_part_doc=True)
                        if not bool(ent_obj.Select4(append_flag, sel_data)):
                            raise RuntimeError(f"Failed to select component face on {ent_spec.get('component')}")
                    return
                if isinstance(ent_spec, dict):
                    ename = str(ent_spec.get("name", ""))
                    etype = str(ent_spec.get("type", "PLANE"))
                    ex = float(ent_spec.get("x", 0)) / 1000.0
                    ey = float(ent_spec.get("y", 0)) / 1000.0
                    ez = float(ent_spec.get("z", 0)) / 1000.0
                    emark = int(ent_spec.get("mark", 1))
                else:
                    ename = str(ent_spec)
                    etype = "PLANE"
                    ex = ey = ez = 0.0
                    emark = 1
                ok = bool(ext.SelectByID2(ename, etype, ex, ey, ez, append_flag, emark, NULL_DISPATCH, 0))
                if not ok and etype == "PLANE":
                    head = ename.split("@", 1)[0]
                    tail = ename[len(head):] if "@" in ename else ""
                    for alt_head in plane_alias_groups.get(head, []):
                        ok = bool(ext.SelectByID2(alt_head + tail, etype, ex, ey, ez, append_flag, emark, NULL_DISPATCH, 0))
                        if ok:
                            break
                if not ok:
                    raise RuntimeError(f"Failed to select mate entity: '{ename}' ({etype})")
            _sel_ent(e1, False)
            _sel_ent(e2, True)

        dist_m = float(args.get("distance", 0)) / 1000.0
        max_dist_m = float(args.get("max_distance", args.get("distance", 0))) / 1000.0
        min_dist_m = float(args.get("min_distance", args.get("distance", 0))) / 1000.0
        if mt == "limit_distance":
            if max_dist_m < min_dist_m:
                min_dist_m, max_dist_m = max_dist_m, min_dist_m
            if dist_m < min_dist_m or dist_m > max_dist_m:
                dist_m = 0.5 * (min_dist_m + max_dist_m)
        ang_rad = float(args.get("angle_deg", 0)) * math.pi / 180.0
        max_ang_rad = float(args.get("max_angle_deg", args.get("angle_deg", 0))) * math.pi / 180.0
        min_ang_rad = float(args.get("min_angle_deg", args.get("angle_deg", 0))) * math.pi / 180.0
        if mt == "limit_angle":
            if max_ang_rad < min_ang_rad:
                min_ang_rad, max_ang_rad = max_ang_rad, min_ang_rad
            if ang_rad < min_ang_rad or ang_rad > max_ang_rad:
                ang_rad = 0.5 * (min_ang_rad + max_ang_rad)
        err_st = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        mate = doc.AddMate5(
            type_code, align_code, flip,
            dist_m, max_dist_m, min_dist_m,
            0.0, 0.0,
            ang_rad, max_ang_rad, min_ang_rad,
            False, lock_rot, 0, err_st
        )
        doc.ClearSelection2(True)
        if rebuild:
            _call_or_prop(doc, "EditRebuild3")
        return {
            "created": mate is not None,
            "mate_name": str(_as_dispatch(mate).Name) if mate is not None else None,
            "mate_type": mt,
            "error_status": int(err_st.value),
        }

    if tool == "sw_component_faces":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 2:
            raise RuntimeError("Active document is not an assembly.")
        cname = str(args.get("component_name", ""))
        comp = _as_dispatch(doc.GetComponentByName(cname))
        if comp is None:
            raise RuntimeError(f"Component not found: {cname}")
        ftype = str(args.get("face_type", "all")).strip().lower()
        if ftype not in ("all", "cylinder", "plane"):
            raise RuntimeError(f"Invalid face_type: {ftype} (expected all / cylinder / plane)")
        min_area = float(args.get("min_area_mm2", 0.5))
        max_faces = int(args.get("max_faces", 60))
        xf = _as_dispatch(comp.Transform2)
        if xf is None:
            raise RuntimeError(f"Component '{cname}' has no Transform2 (may be suppressed or lightweight)")
        arr = [float(v) for v in list(xf.ArrayData)]

        def _xform_pt_mm(lx, ly, lz):
            wx = lx * arr[0] + ly * arr[3] + lz * arr[6] + arr[9]
            wy = lx * arr[1] + ly * arr[4] + lz * arr[7] + arr[10]
            wz = lx * arr[2] + ly * arr[5] + lz * arr[8] + arr[11]
            return [round(wx * 1000.0, 4), round(wy * 1000.0, 4), round(wz * 1000.0, 4)]

        def _xform_vec(dx, dy, dz):
            vx = dx * arr[0] + dy * arr[3] + dz * arr[6]
            vy = dx * arr[1] + dy * arr[4] + dz * arr[7]
            vz = dx * arr[2] + dy * arr[5] + dz * arr[8]
            nrm = math.sqrt(vx * vx + vy * vy + vz * vz) or 1.0
            return [round(vx / nrm, 5), round(vy / nrm, 5), round(vz / nrm, 5)]

        bodies = comp.GetBodies2(0) or []
        cyls = []
        planes = []
        for raw_b in bodies:
            body = _as_dispatch(raw_b)
            faces = _call_or_prop(body, "GetFaces") or []
            for raw_f in faces:
                face = _as_dispatch(raw_f)
                area_mm2 = float(_call_or_prop(face, "GetArea")) * 1e6
                if area_mm2 < min_area:
                    continue
                surf = _as_dispatch(_call_or_prop(face, "GetSurface"))
                is_cyl = bool(_call_or_prop(surf, "IsCylinder"))
                is_pln = bool(_call_or_prop(surf, "IsPlane"))
                if not is_cyl and not is_pln:
                    continue
                if is_cyl and ftype not in ("all", "cylinder"):
                    continue
                if is_pln and ftype not in ("all", "plane"):
                    continue
                pick_local = None
                try:
                    uv = _call_or_prop(face, "GetUVBounds")
                    if uv and len(uv) >= 4:
                        ev = surf.Evaluate(0.5 * (float(uv[0]) + float(uv[1])), 0.5 * (float(uv[2]) + float(uv[3])), 0, 0)
                        if ev and len(ev) >= 3:
                            cp_pt = face.GetClosestPointOn(float(ev[0]), float(ev[1]), float(ev[2]))
                            if cp_pt and len(cp_pt) >= 3:
                                pick_local = (float(cp_pt[0]), float(cp_pt[1]), float(cp_pt[2]))
                            else:
                                pick_local = (float(ev[0]), float(ev[1]), float(ev[2]))
                except Exception:
                    pick_local = None
                if pick_local is None:
                    try:
                        fb = _call_or_prop(face, "GetBox")
                        if fb and len(fb) == 6:
                            cx = 0.5 * (float(fb[0]) + float(fb[3]))
                            cy = 0.5 * (float(fb[1]) + float(fb[4]))
                            cz = 0.5 * (float(fb[2]) + float(fb[5]))
                            cp_pt = face.GetClosestPointOn(cx, cy, cz)
                            pick_local = (float(cp_pt[0]), float(cp_pt[1]), float(cp_pt[2])) if (cp_pt and len(cp_pt) >= 3) else (cx, cy, cz)
                    except Exception:
                        pick_local = (0.0, 0.0, 0.0)
                pick_mm = _xform_pt_mm(*pick_local)
                if is_cyl:
                    cp = list(surf.CylinderParams)
                    r_mm = round(float(cp[6]) * 1000.0, 4)
                    cyls.append({
                        "type": "cylinder",
                        "diameter_mm": round(r_mm * 2.0, 4),
                        "radius_mm": r_mm,
                        "axis": _xform_vec(float(cp[3]), float(cp[4]), float(cp[5])),
                        "origin_mm": _xform_pt_mm(float(cp[0]), float(cp[1]), float(cp[2])),
                        "pick_mm": pick_mm,
                        "area_mm2": round(area_mm2, 2),
                    })
                elif is_pln:
                    pp = list(surf.PlaneParams)
                    planes.append({
                        "type": "plane",
                        "normal": _xform_vec(float(pp[0]), float(pp[1]), float(pp[2])),
                        "point_mm": _xform_pt_mm(float(pp[3]), float(pp[4]), float(pp[5])),
                        "pick_mm": pick_mm,
                        "area_mm2": round(area_mm2, 2),
                    })
        cyls.sort(key=lambda x: x["area_mm2"], reverse=True)
        planes.sort(key=lambda x: x["area_mm2"], reverse=True)
        return {
            "component": cname,
            "cylinder_count": len(cyls),
            "plane_count": len(planes),
            "cylinders": cyls[:max_faces],
            "planes": planes[:max_faces],
        }

    if tool == "sw_mate_drive":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 2:
            raise RuntimeError("Active document is not an assembly.")
        mname = str(args.get("mate_name", ""))
        target_val = float(args.get("value", 0.0))
        rebuild = bool(args.get("rebuild", True))
        mate_feat = None
        feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while feat is not None:
            if str(_call_or_prop(feat, "GetTypeName2")) == "MateGroup":
                mf = _as_dispatch(_call_or_prop(feat, "GetFirstSubFeature"))
                while mf is not None:
                    if str(mf.Name) == mname:
                        mate_feat = mf
                        break
                    mf = _as_dispatch(_call_or_prop(mf, "GetNextSubFeature"))
                if mate_feat is not None:
                    break
            feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
        if mate_feat is None:
            raise RuntimeError(f"Mate not found: {mname}")
        mtype = str(_call_or_prop(mate_feat, "GetTypeName2"))
        is_angle = bool(args["is_angle"]) if args.get("is_angle") is not None else ("Angle" in mtype)
        val_si = (target_val * math.pi / 180.0) if is_angle else (target_val / 1000.0)
        method_used = None
        readback_val = None
        errs = []
        # Method 1: FirstDisplayDimension -> Dimension2.SetSystemValue3 (preserves LimitDistance/LimitAngle bounds!)
        try:
            dd = _as_dispatch(_call_or_prop(mate_feat, "GetFirstDisplayDimension"))
            if dd is not None:
                dim = _as_dispatch(dd.GetDimension2(0))
                rc = dim.SetSystemValue3(val_si, 1, VT_EMPTY_ARG)
                if rc is not None and int(rc) == 0:
                    method_used = "SetSystemValue3"
                else:
                    errs.append(f"SetSystemValue3=rc({rc})")
        except Exception as exc:
            errs.append(f"SetSystemValue3={exc}")
        # Method 2: Direct SystemValue assignment
        if method_used is None:
            try:
                dd = _as_dispatch(_call_or_prop(mate_feat, "GetFirstDisplayDimension"))
                if dd is not None:
                    dim = _as_dispatch(dd.GetDimension2(0))
                    dim.SystemValue = val_si
                    method_used = "SystemValue"
            except Exception as exc:
                errs.append(f"SystemValue={exc}")
        # Method 3: MateFeatureData fallback (preserve IsAdvancedMate + min/max bounds for LimitDistance/LimitAngle)
        if method_used is None:
            try:
                mdata = _as_dispatch(_call_or_prop(mate_feat, "GetDefinition"))
                if mdata is not None:
                    is_limit = "Limit" in mtype
                    if is_limit:
                        try:
                            mdata.IsAdvancedMate = True
                        except Exception:
                            pass
                    if is_angle:
                        if is_limit:
                            try:
                                cur_min = float(mdata.MinimumAngle)
                                cur_max = float(mdata.MaximumAngle)
                                mdata.MinimumAngle = cur_min
                                mdata.MaximumAngle = cur_max
                            except Exception:
                                pass
                        mdata.Angle = val_si
                    else:
                        if is_limit:
                            try:
                                cur_min = float(mdata.MinimumDistance)
                                cur_max = float(mdata.MaximumDistance)
                                mdata.MinimumDistance = cur_min
                                mdata.MaximumDistance = cur_max
                            except Exception:
                                pass
                        mdata.Distance = val_si
                    ok_mod = bool(mate_feat.ModifyDefinition(mdata, doc, NULL_DISPATCH))
                    if ok_mod:
                        method_used = "ModifyDefinition"
            except Exception as exc:
                errs.append(f"ModifyDefinition={exc}")
        if method_used is None:
            raise RuntimeError(f"Failed to drive mate '{mname}' ({mtype}): {'; '.join(errs)}")
        if rebuild:
            _call_or_prop(doc, "ForceRebuild3", False)
        try:
            dd2 = _as_dispatch(_call_or_prop(mate_feat, "GetFirstDisplayDimension"))
            if dd2 is not None:
                raw_v = float(_as_dispatch(dd2.GetDimension2(0)).SystemValue)
                readback_val = round((raw_v * 180.0 / math.pi) if is_angle else (raw_v * 1000.0), 4)
        except Exception:
            readback_val = None
        verify_comp = str(args.get("verify_component", "")).strip()
        comp_state = None
        if verify_comp:
            c = _as_dispatch(doc.GetComponentByName(verify_comp))
            if c is not None and _as_dispatch(c.Transform2) is not None:
                carr = list(_as_dispatch(c.Transform2).ArrayData)
                cbox = None
                try:
                    br = c.GetBox(False, False)
                    if br and len(br) == 6:
                        cbox = [round(float(v) * 1000.0, 2) for v in br]
                except Exception:
                    cbox = None
                comp_state = {
                    "component": verify_comp,
                    "position_mm": [round(float(carr[9]) * 1000.0, 4), round(float(carr[10]) * 1000.0, 4), round(float(carr[11]) * 1000.0, 4)],
                    "box_mm": cbox,
                }
        return {
            "mate_name": mname,
            "mate_type": mtype,
            "method": method_used,
            "requested_value": target_val,
            "readback_value": readback_val,
            "unit": "deg" if is_angle else "mm",
            "verify_component": comp_state,
        }

    if tool == "sw_assembly_interference":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 2:
            raise RuntimeError("Active document is not an assembly.")
        mgr = _as_dispatch(doc.InterferenceDetectionManager)
        try:
            mgr.TreatCoincidenceAsInterference = bool(args.get("treat_coincidence_as_interference", False))
            mgr.TreatSubAssembliesAsComponents = False
            items = _call_or_prop(mgr, "GetInterferences") or []
            out = []
            for raw in items:
                it = _as_dispatch(raw)
                comps = [str(_as_dispatch(c).Name2) for c in (it.Components or [])]
                out.append({"volume_mm3": round(float(it.Volume) * 1e9, 4), "components": comps})
            return {"interference_count": len(out), "interferences": out}
        finally:
            try:
                _call_or_prop(mgr, "Done")
            except Exception:
                pass

    if tool == "sw_drawing_read":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 3:
            raise RuntimeError("Active document is not a drawing.")
        sheets = list(_call_or_prop(doc, "GetSheetNames") or [])
        cur = _as_dispatch(_call_or_prop(doc, "GetCurrentSheet"))
        views = []
        v = _as_dispatch(_call_or_prop(doc, "GetFirstView"))
        while v is not None:
            views.append({"name": str(v.Name), "type": int(v.Type), "scale": list(v.ScaleRatio or []), "referenced_model": str(_call_or_prop(v, "GetReferencedModelName"))})
            v = _as_dispatch(_call_or_prop(v, "GetNextView"))
        return {"active_sheet": str(_call_or_prop(cur, "GetName")), "sheets": sheets, "view_count": len(views), "views": views}

    if tool == "sw_drawing_properties":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 3:
            raise RuntimeError("Active document is not a drawing.")
        sh = _as_dispatch(_call_or_prop(doc, "GetCurrentSheet"))
        props = list(_call_or_prop(sh, "GetProperties2") or [])
        return {
            "sheet_name": str(_call_or_prop(sh, "GetName")),
            "paper_size": props[0] if len(props) > 0 else None,
            "scale_numerator": props[2] if len(props) > 2 else None,
            "scale_denominator": props[3] if len(props) > 3 else None,
            "first_angle": bool(props[4]) if len(props) > 4 else None,
            "width_mm": round(float(props[5]) * 1000.0, 2) if len(props) > 5 else None,
            "height_mm": round(float(props[6]) * 1000.0, 2) if len(props) > 6 else None,
        }

    if tool == "sw_sheet_list":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 3:
            raise RuntimeError("Active document is not a drawing.")
        return {"active": str(_call_or_prop(_as_dispatch(_call_or_prop(doc, "GetCurrentSheet")), "GetName")), "sheets": list(_call_or_prop(doc, "GetSheetNames") or [])}

    if tool == "sw_view_list":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 3:
            raise RuntimeError("Active document is not a drawing.")
        views = []
        v = _as_dispatch(_call_or_prop(doc, "GetFirstView"))
        while v is not None:
            pos = list(v.Position or [])
            views.append({
                "name": str(v.Name),
                "scale": list(v.ScaleRatio or []),
                "position_mm": [round(float(p) * 1000.0, 2) for p in pos[:2]] if len(pos) >= 2 else [],
                "referenced_model": str(_call_or_prop(v, "GetReferencedModelName")),
            })
            v = _as_dispatch(_call_or_prop(v, "GetNextView"))
        return {"count": len(views), "views": views}

    if tool == "sw_table_bom":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 3:
            raise RuntimeError("Active document is not a drawing.")
        tables = []
        feat = _as_dispatch(_call_or_prop(doc, "FirstFeature"))
        while feat is not None:
            if str(_call_or_prop(feat, "GetTypeName2")) == "BomFeat":
                bom = _as_dispatch(_call_or_prop(feat, "GetSpecificFeature2"))
                for raw_ta in (_call_or_prop(bom, "GetTableAnnotations") or []):
                    ta = _as_dispatch(raw_ta)
                    rows = [[str(ta.Text(r, c)) for c in range(int(ta.ColumnCount))] for r in range(int(ta.RowCount))]
                    tables.append({"feature": str(feat.Name), "rows": rows})
            feat = _as_dispatch(_call_or_prop(feat, "GetNextFeature"))
        return {"count": len(tables), "tables": tables}

    if tool == "sw_export_part":
        doc = get_active_doc()
        out_path = str(args.get("output_path", "")).strip()
        if not out_path:
            raise RuntimeError("output_path is required for sw_export_part")
        errs = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        warns = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        doc.ClearSelection2(True)
        ok = bool(_as_dispatch(doc.Extension).SaveAs3(out_path, 0, 3, NULL_DISPATCH, NULL_DISPATCH, errs, warns))
        return {"exported": ok, "output_path": out_path, "errors": int(errs.value), "warnings": int(warns.value)}

    if tool == "sw_export_drawing":
        doc = get_active_doc()
        if int(_call_or_prop(doc, "GetType")) != 3:
            raise RuntimeError("Active document is not a drawing.")
        out_path = str(args.get("output_path", "")).strip()
        if not out_path:
            raise RuntimeError("output_path is required for sw_export_drawing")
        errs = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        warns = VARIANT(pythoncom.VT_BYREF | pythoncom.VT_I4, 0)
        doc.ClearSelection2(True)
        ok = bool(_as_dispatch(doc.Extension).SaveAs3(out_path, 0, 3, NULL_DISPATCH, NULL_DISPATCH, errs, warns))
        return {"exported": ok, "output_path": out_path, "errors": int(errs.value), "warnings": int(warns.value)}

    if tool == "sw_select_by_id":
        doc = get_active_doc()
        ok = bool(_as_dispatch(doc.Extension).SelectByID2(
            str(args.get("name", "")),
            str(args.get("type", "")),
            float(args.get("x", 0)) / 1000.0,
            float(args.get("y", 0)) / 1000.0,
            float(args.get("z", 0)) / 1000.0,
            bool(args.get("append", False)),
            int(args.get("mark", 0)),
            NULL_DISPATCH,
            0,
        ))
        return {"selected": ok, "name": str(args.get("name", "")), "type": str(args.get("type", ""))}

    if tool == "sw_api_call":
        member = str(args.get("member", "")).strip()
        if not _VALID_IDENT_RE.match(member):
            raise RuntimeError(f"Invalid COM member identifier: {member}")
        if _BLOCKED_API_RE.match(member):
            raise RuntimeError(f"Blocked dangerous or blocking COM member: {member}")
        target_name = str(args.get("target", "doc"))
        is_prop = bool(args.get("is_property", False))
        rebuild = bool(args.get("rebuild", False))
        raw_call_args = args.get("args")
        if raw_call_args is None:
            call_args = []
        elif isinstance(raw_call_args, list):
            call_args = list(raw_call_args)
        else:
            raise RuntimeError("sw_api_call 'args' must be an array")

        app = get_sw_app()
        if target_name == "app":
            target_obj = app
        elif target_name == "doc":
            target_obj = get_active_doc()
        elif target_name == "feature_mgr":
            target_obj = _as_dispatch(get_active_doc().FeatureManager)
        elif target_name == "sketch_mgr":
            target_obj = _as_dispatch(get_active_doc().SketchManager)
        elif target_name == "extension":
            target_obj = _as_dispatch(get_active_doc().Extension)
        elif target_name == "equation_mgr":
            target_obj = _as_dispatch(_call_or_prop(get_active_doc(), "GetEquationMgr"))
        else:
            raise RuntimeError(f"Unknown target: {target_name}")

        # Dispatch directly through OLE IDispatch to prevent accessing Python CDispatch internals
        ole = getattr(target_obj, "_oleobj_", None)
        if ole is None:
            raise RuntimeError(f"Target '{target_name}' does not expose COM IDispatch")
        dispid = ole.GetIDsOfNames(member)
        flags = pythoncom.DISPATCH_PROPERTYGET if is_prop else (pythoncom.DISPATCH_METHOD | pythoncom.DISPATCH_PROPERTYGET)
        res = ole.Invoke(dispid, 0, flags, 1, *call_args)
        if rebuild:
            try:
                _call_or_prop(get_active_doc(), "EditRebuild3")
            except Exception:
                pass
        return {"target": target_name, "member": member, "result": None if res is None else str(res)}

    raise RuntimeError(f"Unknown SolidWorks MCP tool: {tool}")


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            if not isinstance(req, dict):
                raise RuntimeError("Worker request must be a JSON object")
            req_id = req.get("id")
            tool_args = req.get("args")
            if tool_args is None:
                tool_args = {}
            elif not isinstance(tool_args, dict):
                raise RuntimeError("Tool args must be a JSON object")
            data = dispatch_tool(str(req.get("tool", "")), tool_args)
            resp = {"id": req_id, "ok": True, "data": _sanitize_json(data)}
        except Exception as exc:
            resp = {"id": req_id, "ok": False, "error": str(exc)}
        try:
            out_line = json.dumps(resp, ensure_ascii=False, allow_nan=False)
        except Exception as ser_exc:
            out_line = json.dumps({"id": req_id, "ok": False, "error": f"Response serialization failed: {ser_exc}"}, ensure_ascii=False, allow_nan=False)
        sys.stdout.write(out_line + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    try:
        main()
    finally:
        pythoncom.CoUninitialize()
