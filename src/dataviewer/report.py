"""
PDF report of one flagged student (the "Generate report" button in the flag list on the landing page).

The report is meant for an Exam Committee: a neutral, formal record of the full snapshot history of every
answer of the student that is flagged in an assignment. It shows what Ans recorded (texts, times, edit
distances and the highlighting of the answer view) and draws no conclusions; the teacher explains
separately which edits are suspicious and why.

The student's real name and student number are not stored by this program: they are asked from Ans
(GET /users/<user id>) when a report is made, and only kept in memory until the program is closed.

Needs the "reportlab" package (pip install reportlab).
"""
import html
import io
import logging
import re
import sys
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from threading import Lock

import requests

from src.dataviewer import flags, retrieval, settings, store

logger = logging.getLogger(__name__)

# The highlight colours of the answer view (static/css/app.css, light theme), per colour scheme in the settings:
# three colours for copied phrases (cycled) and one for newly typed characters.
HIGHLIGHT_SCHEMES = {
    "standard": (("#ffd1bb", "#abebc6", "#ccbfff"), "#f7a6a6"),
    "red_green": (("#9ecbf4", "#f4e48e", "#dcdcdc"), "#f0a35e"),
    "blue_yellow": (("#7fd9d4", "#cfc6ff", "#ffb7c5"), "#ff8a6b"),
}

MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


class ReportError(Exception):
    """The report could not be made. `status`/`code`/`field` as in retrieval.RetrievalError."""

    def __init__(self, message: str, status: int = 400, code: str = "invalid", field: str | None = None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.field = field

    def to_json(self) -> dict:
        out = {"error": self.message, "code": self.code}
        if self.field:
            out["field"] = self.field
        return out


# ----------------------------------------------------------------------------------------------
# The student, from Ans
# ----------------------------------------------------------------------------------------------

@dataclass
class Student:
    user_id: int | None
    result_id: int | None
    name: str | None = None
    number: str | None = None
    # why the name and number are missing (shown in the pop-up), or None
    problem: str | None = None


_students_lock = Lock()
_students: dict[int, tuple[str | None, str | None]] = {}   # user id -> (name, number), for this run only


def _text(value) -> str | None:
    if value is None:
        return None
    value = str(value).strip()
    return value or None


def _name_and_number(data: dict) -> tuple[str | None, str | None]:
    """The full name and student number in an Ans user object (some fields have other names in other versions)."""
    if isinstance(data.get("user"), dict):
        data = data["user"]
    parts = [_text(data.get(key)) for key in ("first_name", "middle_name", "prefix", "insertion", "last_name")]
    name = " ".join(p for p in parts if p) or _text(data.get("full_name")) or _text(data.get("name"))
    number = None
    for key in ("student_number", "studentnumber", "student_id", "external_id", "number"):
        number = _text(data.get(key))
        if number:
            break
    return name, number


def fetch_student(api_key: str, user_id: int | None, result_id: int | None) -> Student:
    """
    The student's name and number from Ans. A wrong API key raises ReportError (so the pop-up can ask
    for another one); other problems leave name and number empty and say why in `problem`.
    """
    student = Student(user_id, result_id)
    if user_id is None:
        student.problem = "It is not known which Ans user this is, so the name and student number could not be looked up."
        return student

    with _students_lock:
        known = _students.get(user_id)
    if known is not None:
        student.name, student.number = known
        return student

    base_url, _, _ = retrieval._settings()
    try:
        response = requests.get(f"{base_url}/users/{int(user_id)}",
                                headers={"Authorization": f"Bearer {api_key}"}, timeout=20)
    except requests.RequestException as e:
        student.problem = f"Ans could not be reached ({e.__class__.__name__}), so the name and student number are missing."
        return student

    if response.status_code == 401:
        raise ReportError("Ans did not accept this API key. Check that you copied all of it and that it has not expired.",
                          code="ans", field="api_key")
    if response.status_code == 403:
        student.problem = ("This API key is not allowed to look up students in Ans, so the name and student number "
                           "are missing. A key of a user with more rights in Ans may work.")
        return student
    if response.status_code == 404:
        student.problem = "Ans does not know this student (anymore), so the name and student number are missing."
        return student
    if response.status_code != 200:
        student.problem = (f"Ans answered with an unexpected status ({response.status_code}), "
                           f"so the name and student number are missing.")
        return student

    try:
        data = response.json()
    except ValueError:
        data = None
    if not isinstance(data, dict):
        student.problem = "Ans gave an answer that could not be read, so the name and student number are missing."
        return student

    student.name, student.number = _name_and_number(data)
    if not student.name and not student.number:
        student.problem = "Ans did not give a name or student number for this student."
    elif not student.number:
        student.problem = "Ans did not give a student number for this student."
    elif not student.name:
        student.problem = "Ans did not give a name for this student."
    with _students_lock:
        _students[user_id] = (student.name, student.number)
    return student


# ----------------------------------------------------------------------------------------------
# Collecting the flagged answers
# ----------------------------------------------------------------------------------------------

def flagged_answers(assignment_id: int, user_id: int | None, result_id: int | None) -> list[dict]:
    """
    The full history (store.get_answer, HTML stripped) of every flagged answer of one student, in the order of
    the assignment (questions in Ans order, subquestions a, b, c, ...). Raises ReportError when there are none.
    """
    key = flags.student_key(user_id, result_id)
    if key is None:
        raise ReportError("It is not known which student this is, so no report can be made.")
    mine = [f for f in flags.get_flags(assignment_id) if flags.student_key(f.get("user_id"), f.get("result_id")) == key]
    if not mine:
        raise ReportError("This student has no flagged answers (anymore) in this assignment.", status=404, code="no_flags")

    answers = []
    for flag in mine:
        try:
            answer = store.get_answer(assignment_id, flag["exercise_id"], flag["question_id"], flag["response_id"], "Strip")
        except KeyError:
            logger.warning(f"Flagged answer {assignment_id}/{flag.get('exercise_id')}/{flag.get('question_id')}/"
                           f"{flag.get('response_id')} is not on disk; left out of the report")
            continue
        answer["flagged_at"] = flag.get("flagged_at")
        answers.append(answer)
    if not answers:
        raise ReportError("The flagged answers of this student are no longer on this computer.", status=404, code="no_flags")

    answers.sort(key=lambda a: (a["exercise_id"], store._question_sort_key(a["question_name"]), a["response_id"]))
    return answers


# ----------------------------------------------------------------------------------------------
# Formatting
# ----------------------------------------------------------------------------------------------

def _parse_time(timestamp) -> datetime | None:
    if not timestamp:
        return None
    try:
        moment = datetime.fromisoformat(str(timestamp).replace("Z", "+00:00"))
    except ValueError:
        return None
    return moment.astimezone()   # this computer's time zone, like the answer view


def _format_time(moment: datetime, seconds: bool = True) -> str:
    out = f"{moment.day} {MONTHS[moment.month - 1]} {moment.year}, {moment.hour:02d}:{moment.minute:02d}"
    return out + (f":{moment.second:02d}" if seconds else "")


def _format_gap(seconds: float) -> str:
    """"+ 30s", "+ 4m 10s", "+ 2h 5m", "+ 3d 4h" (as in the answer view)."""
    s = round(seconds)
    sign = "\u2212 " if s < 0 else "+ "
    s = abs(s)
    d, h, m, sec = s // 86400, s // 3600 % 24, s // 60 % 60, s % 60
    if d:
        return f"{sign}{d}d" + (f" {h}h" if h else "")
    if h:
        return f"{sign}{h}h" + (f" {m}m" if m else "")
    if m:
        return f"{sign}{m}m" + (f" {sec}s" if sec else "")
    return f"{sign}{sec}s"


def _utc_offset(moment: datetime) -> str:
    offset = moment.utcoffset()
    if offset is None:
        return ""
    minutes = int(offset.total_seconds() // 60)
    sign = "+" if minutes >= 0 else "\u2212"
    minutes = abs(minutes)
    return f"UTC{sign}{minutes // 60:02d}:{minutes % 60:02d}"


def _academic_year(year) -> str:
    match = re.match(r"^(\d{4})(?:\s*[-/]\s*\d{2,4})?$", str(year or "").strip())
    if not match:
        return str(year or "").strip()
    start = int(match.group(1))
    return f"{start % 100:02d}/{(start + 1) % 100:02d}"


def _course_label(course: dict | None) -> str:
    if not course:
        return ""
    year = _academic_year(course.get("year"))
    parts = [p for p in (course.get("code"), course.get("name")) if p]
    if not parts:
        return f"Course {year}" if year else ""
    name = course.get("name") or ""
    if year and year not in name and str(course.get("year")) not in name:
        parts.append(year)
    return " ".join(parts)


def _esc(text: str) -> str:
    return html.escape(text, quote=False)


def _plain_markup(text: str) -> str:
    """
    Escaped text for a Paragraph that keeps line breaks and runs of spaces. Characters that the answer
    font does not have (Greek or math symbols in some fonts, emoji) are written in a fallback font.
    """
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\t", "    ")
    out = []
    for font, run in _font_runs(text):
        run = _esc(run)
        run = re.sub(r"  +", lambda m: " " + "&nbsp;" * (len(m.group(0)) - 1), run)
        run = re.sub(r"^ ", "&nbsp;", run, flags=re.M)
        run = run.replace("\n", "<br/>")
        out.append(run if font is None else f'<font name="{font}">{run}</font>')
    return "".join(out)


def _font_runs(text: str) -> list[tuple[str | None, str]]:
    """Split text into runs of (font name or None for the answer font, text) by which font has the characters."""
    fonts = _fonts or {}
    main = fonts.get("serif_glyphs")
    fallbacks = fonts.get("fallbacks") or []
    if main is None or not fallbacks:
        return [(None, text)]
    runs: list[tuple[str | None, str]] = []
    for char in text:
        code = ord(char)
        font = None
        if code > 126 and code not in main and char not in "\n\u00a0":
            font = next((name for name, glyphs in fallbacks if code in glyphs), None)
        if runs and runs[-1][0] == font:
            runs[-1] = (font, runs[-1][1] + char)
        else:
            runs.append((font, char))
    return runs


def highlighted_markup(text: str, factorization: list | None, colours: tuple) -> str:
    """
    Paragraph markup of a snapshot text with the highlighting of the answer view (answers.js,
    highlightedFragment): a factor of length k > 0 is a phrase of k characters copied from earlier text,
    a factor of length 0 one new character. Every factor gets the next of the three colours, so each
    colour change marks the start of a new piece.
    """
    if not factorization:
        return _plain_markup(text)
    chars = list(text)   # Python counts characters like the edit distance computation
    pieces = []
    i, colour = 0, 0

    def span(piece: str):
        nonlocal colour
        pieces.append(f'<span backColor="{colours[colour]}">{_plain_markup(piece)}</span>')
        colour = (colour + 1) % 3

    for length in factorization:
        if i >= len(chars):
            break
        length = max(int(length), 1)   # 0 = one new character
        span("".join(chars[i:i + length]))
        i += length
    if i < len(chars):
        span("".join(chars[i:]))   # never hide text: anything left over gets a colour of its own
    return "".join(pieces)


# ----------------------------------------------------------------------------------------------
# Fonts
# ----------------------------------------------------------------------------------------------

def _font_dirs() -> list[Path]:
    dirs = []
    if sys.platform.startswith("win"):
        import os
        dirs.append(Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts")
        local = os.environ.get("LOCALAPPDATA")
        if local:
            dirs.append(Path(local) / "Microsoft" / "Windows" / "Fonts")
    elif sys.platform == "darwin":
        dirs += [Path("/System/Library/Fonts/Supplemental"), Path("/Library/Fonts"), Path.home() / "Library" / "Fonts"]
    dirs += [Path("/usr/share/fonts/truetype/crosextra"), Path("/usr/share/fonts/truetype/dejavu"),
             Path("/usr/share/fonts/truetype/liberation")]
    return dirs


# family -> (regular, bold, italic, bold italic) file names; the first family whose files exist is used.
# Calibri / Cambria (Windows, Office) or their metric clones Carlito / Caladea; otherwise DejaVu.
_SANS = [("Calibri", ("calibri.ttf", "calibrib.ttf", "calibrii.ttf", "calibriz.ttf")),
         ("Carlito", ("Carlito-Regular.ttf", "Carlito-Bold.ttf", "Carlito-Italic.ttf", "Carlito-BoldItalic.ttf")),
         ("Arial", ("arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf")),
         ("DejaVuSans", ("DejaVuSans.ttf", "DejaVuSans-Bold.ttf", "DejaVuSans-Oblique.ttf", "DejaVuSans-BoldOblique.ttf"))]
# the answer texts: Cambria, as in the answer view
_SERIF = [("Cambria", ("cambria.ttc", "cambriab.ttf", "cambriai.ttf", "cambriaz.ttf")),
          ("Caladea", ("Caladea-Regular.ttf", "Caladea-Bold.ttf", "Caladea-Italic.ttf", "Caladea-BoldItalic.ttf")),
          ("DejaVuSerif", ("DejaVuSerif.ttf", "DejaVuSerif-Bold.ttf", "DejaVuSerif-Italic.ttf", "DejaVuSerif-BoldItalic.ttf"))]

_fonts: dict | None = None


def _register(candidates, builtin: tuple[str, str, str, str]) -> tuple[str, str, str, str]:
    from reportlab.lib.fonts import addMapping
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    for family, files in candidates:
        paths = []
        for name in files:
            path = next((d / name for d in _font_dirs() if (d / name).is_file()), None)
            if path is None:
                break
            paths.append(path)
        if len(paths) != 4:
            continue
        names = (family, f"{family}-Bold", f"{family}-Italic", f"{family}-BoldItalic")
        try:
            for name, path in zip(names, paths):
                if name not in pdfmetrics.getRegisteredFontNames():
                    if path.suffix.lower() == ".ttc":
                        pdfmetrics.registerFont(TTFont(name, str(path), subfontIndex=0))
                    else:
                        pdfmetrics.registerFont(TTFont(name, str(path)))
            addMapping(family, 0, 0, names[0])
            addMapping(family, 1, 0, names[1])
            addMapping(family, 0, 1, names[2])
            addMapping(family, 1, 1, names[3])
            return names
        except Exception as e:
            logger.warning(f"Could not use the font {family} for reports: {e}")
    return builtin


# fonts for characters the answer font does not have: (name, file, index in a .ttc file)
_FALLBACKS = [("CambriaMath", "cambria.ttc", 1), ("SegoeUISymbol", "seguisym.ttf", 0),
              ("SegoeUIEmoji", "seguiemj.ttf", 0), ("ArialUnicode", "ARIALUNI.TTF", 0),
              ("DejaVuSans", "DejaVuSans.ttf", 0), ("DejaVuSansMono", "DejaVuSansMono.ttf", 0)]


def _glyphs(font_name: str) -> set[int] | None:
    from reportlab.pdfbase import pdfmetrics
    try:
        face = getattr(pdfmetrics.getFont(font_name), "face", None)
        return set(face.charToGlyph) if face is not None and hasattr(face, "charToGlyph") else None
    except Exception:
        return None


def _register_fallbacks(main: str) -> list[tuple[str, set[int]]]:
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    out = []
    for name, file, index in _FALLBACKS:
        if name == main:
            continue
        path = next((d / file for d in _font_dirs() if (d / file).is_file()), None)
        if path is None:
            continue
        try:
            if name not in pdfmetrics.getRegisteredFontNames():
                pdfmetrics.registerFont(TTFont(name, str(path), subfontIndex=index))
            glyphs = _glyphs(name)
            if glyphs:
                out.append((name, glyphs))
        except Exception as e:
            logger.info(f"Could not use the font {name} for reports: {e}")
    return out


def _get_fonts() -> dict:
    global _fonts
    if _fonts is None:
        sans = _register(_SANS, ("Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Helvetica-BoldOblique"))
        serif = _register(_SERIF, ("Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic"))
        glyphs = _glyphs(serif[0])
        _fonts = {"sans": sans, "serif": serif, "serif_glyphs": glyphs,
                  "fallbacks": _register_fallbacks(serif[0]) if glyphs is not None else []}
    return _fonts


# ----------------------------------------------------------------------------------------------
# The PDF
# ----------------------------------------------------------------------------------------------

def _require_reportlab():
    try:
        import reportlab  # noqa: F401
    except ImportError:
        raise ReportError("Making PDF reports needs the Python package \"reportlab\". Install it with "
                          "\"pip install reportlab\" (in the program's virtual environment) and restart the program.",
                          status=500, code="missing_package")


def build_pdf(assignment_id: int, student: Student, answers: list[dict], pledge: str | None) -> bytes:
    _require_reportlab()
    from reportlab.lib import colors
    from reportlab.lib.enums import TA_RIGHT
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.units import mm
    from reportlab.pdfgen import canvas as pdf_canvas
    from reportlab.platypus import (CondPageBreak, KeepTogether, Paragraph, SimpleDocTemplate, Spacer, Table,
                                    TableStyle)

    fonts = _get_fonts()
    sans, sans_bold, sans_italic, _ = fonts["sans"]
    serif = fonts["serif"][0]

    ink = colors.HexColor("#1d1d1f")
    grey = colors.HexColor("#5f6368")
    rule = colors.HexColor("#c9c9cf")
    soft = colors.HexColor("#f3f3f5")

    colours, _ = HIGHLIGHT_SCHEMES.get(settings.get().get("highlight_colors"), HIGHLIGHT_SCHEMES["standard"])

    base = ParagraphStyle("base", fontName=sans, fontSize=10, leading=13.5, textColor=ink)
    styles = {
        "title": ParagraphStyle("title", base, fontName=sans_bold, fontSize=20, leading=24, spaceAfter=2),
        "h1": ParagraphStyle("h1", base, fontName=sans_bold, fontSize=14, leading=18, spaceBefore=12, spaceAfter=5),
        "h2": ParagraphStyle("h2", base, fontName=sans_bold, fontSize=13, leading=17, spaceAfter=2),
        "body": ParagraphStyle("body", base, spaceAfter=5),
        "small": ParagraphStyle("small", base, fontSize=8.5, leading=11, textColor=grey),
        "label": ParagraphStyle("label", base, textColor=grey),
        "value": ParagraphStyle("value", base, fontName=sans_bold),
        "cell": ParagraphStyle("cell", base, fontSize=9, leading=11.5),
        "cell_head": ParagraphStyle("cell_head", base, fontName=sans_bold, fontSize=9, leading=11.5),
        "number": ParagraphStyle("number", base, fontName=sans_bold, fontSize=20.8, leading=22.5, alignment=TA_RIGHT),
        "number_label": ParagraphStyle("number_label", base, fontSize=7.5, leading=9, textColor=grey,
                                       alignment=TA_RIGHT, spaceBefore=2),
        "meta": ParagraphStyle("meta", base, fontSize=9.5, leading=12.5),
        "answer": ParagraphStyle("answer", base, fontName=serif, fontSize=10.5, leading=15.5),
        "empty": ParagraphStyle("empty", base, fontName=sans_italic, textColor=grey),
        "pledge": ParagraphStyle("pledge", base, fontName=serif, fontSize=10.5, leading=15),
    }

    now = datetime.now().astimezone()
    first = answers[0]
    course = _course_label(first.get("course"))
    assignment = first.get("assignment_name") or str(assignment_id)
    who = student.name or (f"Ans user {student.user_id}" if student.user_id is not None else "Unknown student")
    missing = '<font color="#5f6368"><i>not available</i></font>'

    story = []

    # ---- title and identification
    story.append(Paragraph("Answer history report", styles["title"]))
    story.append(Spacer(1, 8))

    rows = [
        ("Student name", _esc(student.name) if student.name else missing),
        ("Student number", _esc(student.number) if student.number else missing),
        ("Course", _esc(course) if course else missing),
        ("Assignment", _esc(assignment)),
    ]
    info = Table([[Paragraph(k, styles["label"]), Paragraph(v, styles["value"])] for k, v in rows],
                 colWidths=[40 * mm, None], hAlign="LEFT")
    info.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 2.5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 2.5),
        ("LINEABOVE", (0, 0), (-1, 0), 0.8, ink),
        ("LINEBELOW", (0, -1), (-1, -1), 0.8, ink),
    ]))
    story.append(info)

    # ---- about the document
    story.append(Paragraph("About this report", styles["h1"]))
    story.append(Paragraph(
        "While a student works on an open question in Ans, Ans saves their progress about every 30 seconds. Every "
        "saved version is called a <i>snapshot</i>. An automated tool computed how large an edit was needed to create "
        "each snapshot from the text written before it, and used this to sort the answers so that a person could "
        "review them efficiently. This report contains the full history of all answers by "
        + (f"<i>{_esc(student.name)}</i>" if student.name else "this student") + " to this assignment that the "
        "examiner marked as suspicious after inspecting them manually.",
        styles["body"]))
    story.append(Paragraph("How to read the snapshots", styles["h1"]))
    story.append(Paragraph(
        "All snapshots in this report have been stripped of formatting (including line breaks) as added by the "
        "student, showing only the raw text. Snapshots are numbered per answer; for questions with a predefined answer "
        "that should be extended by students, the predefined answer is counted as snapshot 0. Each snapshot is "
        "presented with the timestamp at which Ans saved it (in the time zone of the computer that generated this "
        "report), the amount of time that has passed since the previous snapshot, and the following information.",
        styles["body"]
    ))
    legend_copy = "".join(f'<span backColor="{c}">&nbsp;{w}&nbsp;</span>'
                          for c, w in zip(colours, ("three", "alternating", "colors")))
    for item in (
        "<b>Text highlighting:</b> the text of each snapshot is colored in " + legend_copy + ". Each stretch of text "
        "in one color appears exactly like that at some earlier point: in a previous snapshot by this student "
        "(possibly of another question), or earlier in the same snapshot. Every place where the color changes "
        "therefore marks something that is new to this snapshot specifically; the colors themselves have no meaning.",
        "<b>Edit distance:</b> the number of colored pieces in a snapshot. This measures how large an edit was needed "
        "to create the snapshot from all previous snapshots. A large edit distance in a short time means that a lot of "
        "new text appeared at once."
    ):
        story.append(Paragraph(item, styles["body"], bulletText="\u2022"))

    # ---- honor pledge
    if pledge and pledge.strip():
        story.append(Paragraph("Honor pledge", styles["h1"]))
        story.append(Paragraph("To submit the assignment, all students were asked to agree to the following honor pledge:",
                               styles["body"]))
        box = Table([[Paragraph(_plain_markup(pledge.strip()), styles["pledge"])]], colWidths=["100%"])
        box.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, -1), soft),
            ("BOX", (0, 0), (-1, -1), 0.6, rule),
            ("LEFTPADDING", (0, 0), (-1, -1), 9), ("RIGHTPADDING", (0, 0), (-1, -1), 9),
            ("TOPPADDING", (0, 0), (-1, -1), 7), ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
        ]))
        story.append(box)

    # ---- overview of the flagged answers
    story.append(CondPageBreak(min(45 + 9 * len(answers), 120) * mm))
    story.append(Paragraph("Answers marked as suspicious", styles["h1"]))
    head = ["Question", "Snapshots", "Largest edit distance", "First snapshot", "Last snapshot"]
    table_rows = [[Paragraph(h, styles["cell_head"]) for h in head]]
    for answer in answers:
        times = [t for t in (_parse_time(s.get("timestamp")) for s in answer["snapshots"][1:]) if t]
        largest = (f"{answer['largest_edit']} (snapshot {answer['largest_edit_snapshot']})"
                   if answer.get("computed") and answer.get("largest_edit_snapshot") else
                   ("not computed" if not answer.get("computed") else "0"))
        table_rows.append([Paragraph(_esc(_answer_title(answer)), styles["cell"]),
                           Paragraph(str(answer["n_snapshots"]), styles["cell"]),
                           Paragraph(largest, styles["cell"]),
                           Paragraph(_format_time(min(times)) if times else "\u2013", styles["cell"]),
                           Paragraph(_format_time(max(times)) if times else "\u2013", styles["cell"])])
    overview = Table(table_rows, colWidths=[None, 20 * mm, 36 * mm, 34 * mm, 34 * mm], repeatRows=1, hAlign="LEFT")
    overview.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LINEBELOW", (0, 0), (-1, 0), 0.8, ink),
        ("LINEBELOW", (0, 1), (-1, -1), 0.4, rule),
        ("LEFTPADDING", (0, 0), (-1, -1), 3), ("RIGHTPADDING", (0, 0), (-1, -1), 3),
    ]))
    story.append(overview)

    # ---- the histories
    number_width = 21 * mm
    for answer in answers:
        story.append(CondPageBreak(60 * mm))
        story.append(Spacer(1, 10))
        title = Paragraph(_esc(_answer_title(answer)), styles["h2"])
        sub_parts = [f"{answer['n_snapshots']} " + ("snapshot" if answer["n_snapshots"] == 1 else "snapshots")]
        if answer.get("computed"):
            sub_parts.append(f"largest edit distance {answer['largest_edit']}"
                             + (f" (snapshot {answer['largest_edit_snapshot']})" if answer.get("largest_edit_snapshot") else ""))
        else:
            sub_parts.append("edit distances not computed")
        sub_parts.append(f"Ans response id {answer['response_id']}")
        sub = Paragraph(" \u00b7 ".join(sub_parts), styles["small"])
        heading = Table([[title], [sub]], colWidths=["100%"])
        heading.setStyle(TableStyle([
            ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
            ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, 0), 1),
            ("BOTTOMPADDING", (0, 1), (-1, 1), 6),
            ("LINEBELOW", (0, 1), (-1, 1), 0.8, ink),
        ]))
        story.append(heading)

        previous_time = None
        snapshots = answer["snapshots"]
        if not snapshots[0].get("is_template"):
            snapshots = snapshots[1:]   # no predefined answer: snapshot 0 is just an empty text
        for snapshot in snapshots:
            story.append(_snapshot_block(snapshot, answer, previous_time, styles, colours, number_width, rule))
            moment = _parse_time(snapshot.get("timestamp"))
            if moment is not None:
                previous_time = moment

    # ---- page header and footer
    header_text = f"Answer history report \u00b7 {who}" + (f" ({student.number})" if student.number else "") + \
                  f" \u00b7 {assignment}"
    footer_text = f"Generated with FraudDetection on {_format_time(now, seconds=False)}"

    class NumberedCanvas(pdf_canvas.Canvas):
        """Adds "Page x of y" to every page (the total is only known at the end)."""

        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self._pages = []

        def showPage(self):
            self._pages.append(dict(self.__dict__))
            self._startPage()

        def save(self):
            total = len(self._pages)
            for page in self._pages:
                self.__dict__.update(page)
                self._decorate(total)
                super().showPage()
            super().save()

        def _decorate(self, total: int):
            width, height = A4
            self.saveState()
            self.setFont(sans, 8)
            self.setFillColor(grey)
            if self._pageNumber > 1:
                self.drawString(20 * mm, height - 12 * mm, header_text[:140])
                self.setStrokeColor(rule)
                self.setLineWidth(0.4)
                self.line(20 * mm, height - 13.5 * mm, width - 20 * mm, height - 13.5 * mm)
            self.drawString(20 * mm, 11 * mm, footer_text)
            self.drawRightString(width - 20 * mm, 11 * mm, f"Page {self._pageNumber} of {total}")
            self.restoreState()

    buffer = io.BytesIO()
    doc = SimpleDocTemplate(
        buffer, pagesize=A4, leftMargin=20 * mm, rightMargin=20 * mm, topMargin=20 * mm, bottomMargin=18 * mm,
        title=f"Answer history report - {who} - {assignment}", author="FraudDetection",
        subject="Snapshot history of flagged answers", creator="FraudDetection")
    doc.build(story, canvasmaker=NumberedCanvas)
    return buffer.getvalue()


def _answer_title(answer: dict) -> str:
    """"Exercise 2 • Question b", as in the answer view."""
    exercise = answer.get("exercise_name") or str(answer["exercise_id"])
    question = answer.get("question_name") or str(answer["question_id"])
    return f"{exercise} \u2022 Question {question}"


def _snapshot_block(snapshot: dict, answer: dict, previous_time, styles, colours, number_width, rule):
    from reportlab.platypus import Paragraph, Table, TableStyle

    number = snapshot["number"]
    moment = _parse_time(snapshot.get("timestamp"))

    meta = []
    if moment is not None:
        meta.append(f"<b>{_format_time(moment)}</b>")
    elif number == 0:
        meta.append("<b>Predefined answer</b>")
    else:
        meta.append("<b>Unknown time</b>")
    if number == 0:
        if moment is not None:
            meta.append("predefined answer, as first saved by Ans")
    else:
        if moment is not None and previous_time is not None:
            meta.append(f'<font color="#1d1d1f">{_format_gap((moment - previous_time).total_seconds())}</font> '
                        f'since the previous snapshot')
        elif number == 1:
            meta.append("first snapshot")
        ed = snapshot.get("edit_distance")
        if ed is None:
            meta.append("edit distance not computed")
        else:
            meta.append(f"edit distance <b>{ed}</b>")

    text = snapshot.get("text") or ""
    if text.strip():
        body = Paragraph(highlighted_markup(text, snapshot.get("factorization"), colours), styles["answer"])
    else:
        body = Paragraph("(empty)", styles["empty"])

    # below the number: which snapshot has the largest edit, and which one is the last
    number_cell = [Paragraph(str(number), styles["number"])]
    if number > 0 and answer.get("computed") and answer.get("largest_edit") \
            and number == answer.get("largest_edit_snapshot"):
        number_cell.append(Paragraph("Largest edit in this answer", styles["number_label"]))
    if number > 0 and number == answer.get("n_snapshots"):
        number_cell.append(Paragraph("Final submission", styles["number_label"]))

    block = Table([[number_cell, Paragraph(" \u00b7 ".join(meta), styles["meta"])],
                   ["", body]],
                  colWidths=[number_width, None], splitInRow=1, splitByRow=1)
    block.setStyle(TableStyle([
        ("SPAN", (0, 0), (0, 1)),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (0, -1), 0), ("RIGHTPADDING", (0, 0), (0, -1), 9),
        ("LEFTPADDING", (1, 0), (1, -1), 9), ("RIGHTPADDING", (1, 0), (1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 7), ("BOTTOMPADDING", (0, 0), (-1, 0), 2),
        ("TOPPADDING", (1, 1), (1, 1), 2), ("BOTTOMPADDING", (0, 1), (-1, 1), 8),
        ("LINEBEFORE", (1, 0), (1, -1), 0.6, rule),
        ("LINEBELOW", (0, -1), (-1, -1), 0.4, rule),
    ]))
    return block


# ----------------------------------------------------------------------------------------------
# Entry point
# ----------------------------------------------------------------------------------------------

def _filename_part(text: str) -> str:
    text = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', " ", text)
    return re.sub(r"\s+", " ", text).strip()[:80]


def generate(assignment_id: int, user_id: int | None, result_id: int | None, pledge: str | None,
             api_key: str) -> tuple[bytes, str, Student]:
    """
    Make the report. Returns (PDF bytes, file name, student); student.problem says why the name or number
    is missing, if they are. Raises ReportError when the report cannot be made.
    """
    _require_reportlab()
    answers = flagged_answers(assignment_id, user_id, result_id)
    student = fetch_student(api_key, user_id, result_id)
    if student.result_id is None:
        student.result_id = next((a.get("result_id") for a in answers if a.get("result_id") is not None), None)
    pdf = build_pdf(assignment_id, student, answers, pledge)

    who = student.number or (str(user_id) if user_id is not None else f"result {result_id}")
    name = f" {student.name}" if student.name else ""
    assignment = answers[0].get("assignment_name") or str(assignment_id)
    filename = _filename_part(f"Report {who}{name} - {assignment}") + ".pdf"
    logger.info(f"Made a report of the flagged answers of student {user_id if user_id is not None else result_id} "
                f"in assignment {assignment_id} ({len(answers)} answers)")
    return pdf, filename, student
