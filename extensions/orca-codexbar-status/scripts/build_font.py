#!/usr/bin/env python3
"""Build a tiny WOFF2 icon font containing 6 official brand logos:
U+E001 StepFun, U+E002 Kimi, U+E003 Cursor, U+E004 Manus, U+E005 MiMo, U+E006 Doubao (COLRv0 dual-color).

Normal ASCII/CJK glyphs are intentionally absent so Chromium falls through to Orca's native UI font.
"""
import math
import os
import re
import xml.etree.ElementTree as ET
import pathops
from shapely.geometry import LineString
from shapely.ops import unary_union
from fontTools.colorLib.builder import buildCOLR, buildCPAL
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.svgLib.path import SVGPath

RESOURCES = "/Applications/CodexBar.app/Contents/Resources"
OUT_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "fonts", "CodexBarLogos.woff2")

UPM = 1000
TARGET_HEIGHT = 1220
BASELINE_SHIFT = -190
SIDE_BEARING = 60


class PathOpsPen:
    def __init__(self, scale, tx, ty, flip_y_height):
        self.path = pathops.Path()
        self.scale = scale
        self.tx = tx
        self.ty = ty
        self.flip_y_height = flip_y_height

    def _pt(self, pt):
        x, y = pt
        return (x * self.scale + self.tx, (self.flip_y_height - y) * self.scale + self.ty)

    def moveTo(self, pt):
        self.path.moveTo(*self._pt(pt))

    def lineTo(self, pt):
        self.path.lineTo(*self._pt(pt))

    def curveTo(self, *pts):
        if len(pts) == 3:
            p1, p2, p3 = (self._pt(p) for p in pts)
            self.path.cubicTo(p1[0], p1[1], p2[0], p2[1], p3[0], p3[1])
        elif len(pts) == 2:
            p1, p2 = (self._pt(p) for p in pts)
            self.path.quadTo(p1[0], p1[1], p2[0], p2[1])

    def qCurveTo(self, *pts):
        if len(pts) == 2:
            p1, p2 = (self._pt(p) for p in pts)
            self.path.quadTo(p1[0], p1[1], p2[0], p2[1])

    def closePath(self):
        self.path.close()

    def endPath(self):
        pass


def parse_translate(transform_str):
    if not transform_str:
        return 0.0, 0.0
    m = re.search(r"translate\(\s*([-\d.]+)(?:[\s,]+([-\d.]+))?\s*\)", transform_str)
    if not m:
        return 0.0, 0.0
    return float(m.group(1)), float(m.group(2) or 0.0)


def pathops_to_tt_glyph(raw_path, bounds=None):
    if bounds is None:
        bounds = raw_path.bounds
    minx, miny, maxx, maxy = bounds
    bw = maxx - minx
    bh = maxy - miny
    scale = TARGET_HEIGHT / max(bw, bh)
    scaled_w = bw * scale
    scaled_h = bh * scale

    advance = int(round(TARGET_HEIGHT + SIDE_BEARING * 2))
    offset_x = (advance - scaled_w) / 2.0 - minx * scale
    offset_y = BASELINE_SHIFT + (TARGET_HEIGHT - scaled_h) / 2.0 - miny * scale

    transformed = pathops.Path()

    class ScalePen:
        def moveTo(self, pt):
            transformed.moveTo(pt[0] * scale + offset_x, pt[1] * scale + offset_y)
        def lineTo(self, pt):
            transformed.lineTo(pt[0] * scale + offset_x, pt[1] * scale + offset_y)
        def curveTo(self, p1, p2, p3):
            transformed.cubicTo(
                p1[0] * scale + offset_x, p1[1] * scale + offset_y,
                p2[0] * scale + offset_x, p2[1] * scale + offset_y,
                p3[0] * scale + offset_x, p3[1] * scale + offset_y,
            )
        def qCurveTo(self, *pts):
            if len(pts) == 2:
                transformed.quadTo(
                    pts[0][0] * scale + offset_x, pts[0][1] * scale + offset_y,
                    pts[1][0] * scale + offset_x, pts[1][1] * scale + offset_y,
                )
        def closePath(self):
            transformed.close()

    raw_path.draw(ScalePen())
    transformed.simplify(fix_winding=True)

    tt_pen = TTGlyphPen(None)
    cu2qu = Cu2QuPen(tt_pen, max_err=1.0, reverse_direction=True)
    transformed.draw(cu2qu)
    return tt_pen.glyph(), advance


def svg_filled_to_pathops(svg_file, mode="all_paths", fill_filter=None):
    tree = ET.parse(svg_file)
    root = tree.getroot()
    vb = [float(x) for x in root.attrib["viewBox"].replace(",", " ").split()]
    _, _, _, vh = vb

    part_paths = []
    for elem in root.iter():
        if elem.tag.endswith("path") and "d" in elem.attrib:
            if fill_filter is not None and elem.attrib.get("fill", "").lower() != fill_filter.lower():
                continue
            dx, dy = parse_translate(elem.attrib.get("transform", ""))
            pen = PathOpsPen(1.0, dx, -dy, vh)
            SVGPath.fromstring(f'<svg><path d="{elem.attrib["d"]}"/></svg>').draw(pen)
            pen.path.fillType = pathops.FillType.EVEN_ODD
            pen.path.simplify(fix_winding=True)
            part_paths.append(pen.path)
            if mode == "first_path":
                break

    out = pathops.Path()
    pathops.union(part_paths, out.getPen())
    out.simplify(fix_winding=True)
    return out


def build_mimo_pathops():
    # Official ProviderIcon-mimo.svg: M5 18V11 and M5 5L12 12L19 5V18 with stroke-width 2.2, round caps/joins, viewBox 24x24
    # Flip Y (24 - y) so Y points upward like TrueType
    s1 = LineString([(5, 24 - 18), (5, 24 - 11)]).buffer(1.35, cap_style="round", join_style="round", quad_segs=12)
    s2 = LineString([(5, 24 - 5), (12, 24 - 12), (19, 24 - 5), (19, 24 - 18)]).buffer(
        1.35, cap_style="round", join_style="round", quad_segs=12
    )
    merged = unary_union([s1, s2])
    polys = [merged] if merged.geom_type == "Polygon" else list(merged.geoms)
    p = pathops.Path()
    for poly in polys:
        coords = list(poly.exterior.coords)
        p.moveTo(*coords[0])
        for pt in coords[1:-1]:
            p.lineTo(*pt)
        p.close()
        for interior in poly.interiors:
            icoords = list(interior.coords)
            p.moveTo(*icoords[0])
            for pt in icoords[1:-1]:
                p.lineTo(*pt)
            p.close()
    p.simplify(fix_winding=True)
    return p


def main():
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    glyf_map = {}
    metrics = {}
    cmap = {}

    empty_pen = TTGlyphPen(None)
    glyf_map[".notdef"] = empty_pen.glyph()
    metrics[".notdef"] = (500, 0)

    monochrome_specs = [
        (0xE001, "logo_stepfun", "ProviderIcon-stepfun.svg", "first_path"),
        (0xE002, "logo_kimi", "ProviderIcon-kimi.svg", "all_paths"),
        (0xE003, "logo_cursor", "ProviderIcon-cursor.svg", "all_paths"),
        (0xE004, "logo_manus", "ProviderIcon-manus.svg", "all_paths"),
    ]
    for cp, name, fn, mode in monochrome_specs:
        raw = svg_filled_to_pathops(os.path.join(RESOURCES, fn), mode=mode)
        glyph, adv = pathops_to_tt_glyph(raw)
        glyf_map[name] = glyph
        metrics[name] = (adv, SIDE_BEARING)
        cmap[cp] = name
        print(f"Built {name} (U+{cp:04X}): adv={adv}, contours={glyph.numberOfContours}")

    # MiMo (U+E005)
    mimo_raw = build_mimo_pathops()
    mimo_glyph, mimo_adv = pathops_to_tt_glyph(mimo_raw)
    glyf_map["logo_mimo"] = mimo_glyph
    metrics["logo_mimo"] = (mimo_adv, SIDE_BEARING)
    cmap[0xE005] = "logo_mimo"
    print(f"Built logo_mimo (U+E005): adv={mimo_adv}, contours={mimo_glyph.numberOfContours}")

    # Doubao (U+E006): preserve exact SVG z-order (cyan back -> blue -> cyan front)
    db_svg = os.path.join(RESOURCES, "ProviderIcon-doubao.svg")
    db_tree = ET.parse(db_svg)
    db_root = db_tree.getroot()
    db_vh = float(db_root.attrib["viewBox"].replace(",", " ").split()[3])
    db_elems = [e for e in db_root.iter() if e.tag.endswith("path") and "d" in e.attrib]

    def elem_to_po(elems):
        parts = []
        for e in elems:
            pen = PathOpsPen(1.0, 0.0, 0.0, db_vh)
            SVGPath.fromstring(f'<svg><path d="{e.attrib["d"]}"/></svg>').draw(pen)
            pen.path.fillType = pathops.FillType.EVEN_ODD
            pen.path.simplify(fix_winding=True)
            parts.append(pen.path)
        out = pathops.Path()
        pathops.union(parts, out.getPen())
        out.simplify(fix_winding=True)
        return out

    db_all = elem_to_po(db_elems)
    db_bounds = db_all.bounds
    db_cyan_back = elem_to_po([db_elems[0]])
    db_blue = elem_to_po([db_elems[1], db_elems[2]])
    db_cyan_front = elem_to_po([db_elems[3]])

    db_base_g, db_adv = pathops_to_tt_glyph(db_all, bounds=db_bounds)
    db_cb_g, _ = pathops_to_tt_glyph(db_cyan_back, bounds=db_bounds)
    db_bl_g, _ = pathops_to_tt_glyph(db_blue, bounds=db_bounds)
    db_cf_g, _ = pathops_to_tt_glyph(db_cyan_front, bounds=db_bounds)

    glyf_map["logo_doubao"] = db_base_g
    glyf_map["logo_doubao_cb"] = db_cb_g
    glyf_map["logo_doubao_bl"] = db_bl_g
    glyf_map["logo_doubao_cf"] = db_cf_g
    for gn in ("logo_doubao", "logo_doubao_cb", "logo_doubao_bl", "logo_doubao_cf"):
        metrics[gn] = (db_adv, SIDE_BEARING)
    cmap[0xE006] = "logo_doubao"
    print(f"Built logo_doubao (U+E006) COLRv0: adv={db_adv}")

    # Qwen / Alibaba Token Plan (U+E007): official Qwen swirl logo in signature purple (#615CED)
    qwen_raw = svg_filled_to_pathops(os.path.join(RESOURCES, "ProviderIcon-alibaba.svg"), mode="all_paths")
    qwen_g, qwen_adv = pathops_to_tt_glyph(qwen_raw)
    qwen_layer_g, _ = pathops_to_tt_glyph(qwen_raw)
    glyf_map["logo_qwen"] = qwen_g
    glyf_map["logo_qwen_p"] = qwen_layer_g
    metrics["logo_qwen"] = (qwen_adv, SIDE_BEARING)
    metrics["logo_qwen_p"] = (qwen_adv, SIDE_BEARING)
    cmap[0xE007] = "logo_qwen"
    print(f"Built logo_qwen (U+E007) COLRv0 purple: adv={qwen_adv}, contours={qwen_g.numberOfContours}")

    glyph_order = [
        ".notdef",
        "logo_stepfun",
        "logo_kimi",
        "logo_cursor",
        "logo_manus",
        "logo_mimo",
        "logo_doubao",
        "logo_doubao_cb",
        "logo_doubao_bl",
        "logo_doubao_cf",
        "logo_qwen",
        "logo_qwen_p",
    ]

    fb = FontBuilder(UPM, isTTF=True)
    fb.setupGlyphOrder(glyph_order)
    fb.setupCharacterMap(cmap)
    fb.setupGlyf(glyf_map)
    fb.setupHorizontalMetrics(metrics)
    fb.setupHorizontalHeader(ascent=900, descent=-200)
    fb.setupNameTable({"familyName": "CodexBar Logos", "styleName": "Regular"})
    fb.setupOS2(
        sTypoAscender=900,
        sTypoDescender=-200,
        usWinAscent=1100,
        usWinDescent=250,
        sxHeight=550,
        sCapHeight=750,
    )
    fb.setupPost()

    font = fb.font
    palette = [
        (0x00 / 255.0, 0x6E / 255.0, 0xFF / 255.0, 1.0),  # 0: Volcengine Blue
        (0x00 / 255.0, 0xD2 / 255.0, 0xDF / 255.0, 1.0),  # 1: Volcengine Cyan
        (0x61 / 255.0, 0x5C / 255.0, 0xED / 255.0, 1.0),  # 2: Qwen Purple (#615CED)
    ]
    font["CPAL"] = buildCPAL([palette])
    font["COLR"] = buildCOLR({
        "logo_doubao": [
            ("logo_doubao_cb", 1),
            ("logo_doubao_bl", 0),
            ("logo_doubao_cf", 1),
        ],
        "logo_qwen": [
            ("logo_qwen_p", 2),
        ],
    })

    font.flavor = "woff2"
    font.save(OUT_PATH)

    raw = open(OUT_PATH, "rb").read()
    print(f"Saved {OUT_PATH}: {len(raw)} bytes, header={raw[:8].hex()}")


if __name__ == "__main__":
    main()
