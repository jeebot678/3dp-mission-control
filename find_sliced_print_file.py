#!/usr/bin/env python3
"""
Find the sliced + unsliced 3MF pair for a given SKU and resolve plate contents.

Usage:
  python3 find_sliced_print_file.py <productFolderName> <sku> [bedType]

bedType defaults to "supertak". The script reads directly from the
configured products volume mounted at the configured backup volume, so there are no API
calls — everything is a filesystem read. Layout:

  <DRIVE_ROOT>/<productFolderName>/
    <Product>[Sliced][Supertak|Textured][<sku>].gcode.3mf   ← sliced
    3D Files/
      <Product>[Preslice][Supertak|Textured][<sku>].3mf     ← unsliced

  - SLICED file: .gcode.3mf at root of product folder, matching [sku] in name
  - UNSLICED file: .3mf inside 3D Files/ (not .gcode.3mf)
  - Parses the UNSLICED file for plate contents (objects, part codes, counts)
  - Parses the SLICED file for plate metadata (weight, time, filament)
  - Returns merged plate data: each plate has both content + metadata
"""

import os, json, sys, io, re, math, zipfile, warnings
from pathlib import Path

warnings.filterwarnings('ignore', category=FutureWarning)

DRIVE_ROOT = Path(os.environ.get("PRINTGEEK_PRODUCTS_ROOT", str(Path(__file__).parent / "data" / "products")))

PART_CODE_RE = re.compile(r'\[(\d{2}-\d{4}(?:,\d{2}-\d{4})*)\]')
BED_KEYWORDS = ("supertak", "supertack", "textured", "smooth", "cool")


def normalize_bed(raw):
    """Collapse filename bed tags into the two canonical types the UI exposes.
    'supertack'/'cool' → 'supertak'; 'textured'/'smooth' → 'textured'."""
    v = (raw or "").strip().lower()
    if "textur" in v or "smooth" in v:
        return "textured"
    return "supertak"


def fail(msg):
    print(json.dumps({"error": msg}))
    sys.exit(0)


def stage(name):
    # Stage markers are consumed by print-files-api.js (spawn + stderr tail)
    # and forwarded to the client via SSE. Keep the token format stable:
    # `STAGE:<name>` on its own line, terminated, flushed immediately.
    print(f"STAGE:{name}", file=sys.stderr, flush=True)


def load_local(path):
    """Read a file from the configured products volume into a BytesIO buf."""
    data = path.read_bytes()
    return path, io.BytesIO(data)


def has_sku(name, sku):
    for m in re.finditer(r"\[([^\[\]]+)\]", name):
        tokens = [t.strip() for t in m.group(1).split(",")]
        if sku in tokens:
            return True
    return False


def bed_of(name):
    for m in re.finditer(r"\[([^\[\]]+)\]", name):
        tag = m.group(1).strip().lower()
        if tag in BED_KEYWORDS:
            return normalize_bed(tag)
    return "supertak"


def parse_build_item_scales(z):
    """Return { object_id (str) -> raw scale factor } by reading
    `3D/3dmodel.model`'s `<build><item transform="...">` entries.

    Scale is the magnitude of the transform's first column (m11, m21, m31),
    which handles uniform scale regardless of rotation. For the pure-scale
    transforms Bambu Studio writes (no rotation), this collapses to the
    diagonal value — 1.0, 1.3333, 1.6667 for the small/medium/large
    variants in a figurine 3MF.

    Returns an empty dict if 3dmodel.model is absent or has no build items.
    """
    if "3D/3dmodel.model" not in z.namelist():
        return {}
    model = z.read("3D/3dmodel.model").decode("utf-8", errors="replace")
    # Build block may span many lines; grab item tags anywhere in it.
    scales = {}
    for m in re.finditer(r'<item\s+[^>]*objectid="(\d+)"[^>]*transform="([^"]+)"', model):
        oid = m.group(1)
        vals = m.group(2).split()
        if len(vals) < 9:
            continue
        try:
            m11, m21, m31 = float(vals[0]), float(vals[3]), float(vals[6])
        except ValueError:
            continue
        scale = (m11 * m11 + m21 * m21 + m31 * m31) ** 0.5
        scales[oid] = scale
    return scales


def parse_unsliced_plates(buf):
    """Parse an unsliced 3MF for per-plate content: objects, part codes, counts."""
    buf.seek(0)
    plates_content = []
    try:
        z = zipfile.ZipFile(buf)
    except Exception:
        return plates_content

    if "Metadata/model_settings.config" not in z.namelist():
        return plates_content

    cfg = z.read("Metadata/model_settings.config").decode("utf-8", errors="replace")
    build_scales = parse_build_item_scales(z)

    # Build object_id → list of part codes from normal_part sub-parts (or self).
    # Each entry in `parts` represents ONE physical sub-part — an object that
    # contains 24 copies of the same STL produces 24 entries, which is what
    # gives the per-plate count downstream. If an STL has a multi-code bracket,
    # we keep ALL candidate codes; color disambiguation happens later (Node
    # side, with DB/BOM access).
    #
    # Filter out modifier-shaped sub-parts: Bambu Studio sometimes creates
    # modifier overlays with subtype="normal_part" that inherit the parent
    # STL's name (e.g. a 12-facet "Generic-Cube" added as a modifier ends up
    # named "Foo[01-0018].stl"). Subtype alone can't tell them apart, but
    # face_count can — any real printable STL has dozens+ of facets while
    # primitive modifiers stay in the low double digits.
    obj_to_parts = {}
    for m in re.finditer(r'<object id="(\d+)">(.*?)</object>', cfg, re.DOTALL):
        oid = m.group(1)
        body = m.group(2)
        obj_name_m = re.search(r'<metadata key="name" value="([^"]*)"', body)
        obj_name = obj_name_m.group(1) if obj_name_m else ''

        parts = []
        for pb_m in re.finditer(
                r'<part id="\d+"\s+subtype="normal_part">(.*?)</part>',
                body, re.DOTALL):
            pb = pb_m.group(1)
            name_m = re.search(r'<metadata key="name" value="([^"]*)"', pb)
            if not name_m:
                continue
            sn = name_m.group(1)
            pm = PART_CODE_RE.search(sn)
            if not pm:
                continue
            fc_m = re.search(r'<mesh_stat\s+face_count="(\d+)"', pb)
            fc = int(fc_m.group(1)) if fc_m else 0
            # 50 catches Generic-Cube (12) and similar primitive modifiers;
            # the smallest legitimate printable shapes still have hundreds.
            if fc and fc < 50:
                continue
            codes = pm.group(1).split(',')
            parts.append({'codes': codes, 'stl': sn})

        if not parts:
            pm = PART_CODE_RE.search(obj_name)
            if pm:
                codes = pm.group(1).split(',')
                parts.append({'codes': codes, 'stl': obj_name})
        obj_to_parts[oid] = parts

    # Parse plates → instances → aggregate parts. Group by (sorted codes tuple
    # + stl name) so a multi-code STL is counted ONCE per instance, not once
    # per code. Color disambiguation runs later in the Node layer.
    for pb in re.findall(r'<plate>(.*?)</plate>', cfg, re.DOTALL):
        pid_m = re.search(r'key="plater_id"\s+value="(\d+)"', pb)
        if not pid_m:
            continue
        plate_num = int(pid_m.group(1))
        instances = re.findall(r'<metadata key="object_id" value="(\d+)"\s*/>', pb)

        # Key: tuple of sorted codes. Value: {codes, count, stl}
        group_counts = {}
        for oid in instances:
            for p in obj_to_parts.get(oid, []):
                key = tuple(sorted(p['codes']))
                if key not in group_counts:
                    group_counts[key] = {'codes': list(key), 'count': 0, 'stl': p['stl']}
                group_counts[key]['count'] += 1

        parts_list = sorted(group_counts.values(), key=lambda e: (tuple(e['codes']), e['stl']))

        # Per-plate raw scale — taken from the first instance's build-item
        # transform. In practice every plate has one instance, and all
        # instances on the same plate share a scale; if that changes we'd
        # want the max magnitude but the single-instance case is fine for
        # now.
        plate_scale = None
        for oid in instances:
            if oid in build_scales:
                plate_scale = build_scales[oid]
                break

        plates_content.append({
            'number': plate_num,
            'parts': parts_list,
            'scale': plate_scale,
        })

    return plates_content


_GCODE_E_RE = re.compile(r'\sE(-?[\d.]+)')
_GCODE_G_RE = re.compile(r'^G[0-3]\b')
_GCODE_T_RE = re.compile(r'^T(\d+)\s*$')


def parse_plate_gcode_model_split(z, plate_idx, diameters, densities):
    """
    Parse Metadata/plate_<idx>.gcode for per-filament model vs waste extrusion.

    Multi-color prints have a wipe tower / flush at toolchanges. The slicer
    reports total per-filament `used_g` as a single bucket — model + supports
    on the printed objects, plus wipe tower, plus flush, plus skirt/brim, all
    summed. To split, we walk the gcode and classify extrusion lines as
    "in object" vs "outside any object" using two marker formats Bambu emits:
      - `; start printing object, unique label id: N`  /  `; stop printing object`
      - `; OBJECT_ID: N`  (no explicit stop; persists until the next OBJECT_ID
                           or until label_object_enabled toggles)

    Per-line E values are signed (relative mode = M83). Sum gives mm of
    filament; convert to grams via cross-section × density. Returns:
        { fil_idx_1based: model_g } — only filaments actually used.

    Sum across filaments → total in-object model grams. The remainder
    (slicer's reported total minus this) is waste.
    """
    name = f'Metadata/plate_{plate_idx}.gcode'
    if name not in z.namelist():
        return {}
    try:
        gcode = z.read(name).decode('utf-8', 'replace')
    except Exception:
        return {}

    active_fil = None     # 1-indexed; T0 → fil 1, T1 → fil 2, ...
    in_obj = False
    E_obj = {}            # fil → mm summed inside an object

    for line in gcode.split('\n'):
        s = line.strip()
        if not s:
            continue
        # Toolchange. Bambu T255 = unload, T1000 = nozzle prime line — both
        # leave the previously-loaded filament still loaded, so don't update
        # active_fil for those.
        m = _GCODE_T_RE.match(s)
        if m:
            n = int(m.group(1))
            if n < 250:
                active_fil = n + 1
            continue
        if s.startswith('; start printing object') or s.startswith('; OBJECT_ID:'):
            in_obj = True
            continue
        if s.startswith('; stop printing object'):
            in_obj = False
            continue
        if _GCODE_G_RE.match(s) and in_obj and active_fil is not None:
            em = _GCODE_E_RE.search(s)
            if em:
                try:
                    E_obj[active_fil] = E_obj.get(active_fil, 0) + float(em.group(1))
                except ValueError:
                    pass

    out = {}
    for fil, E in E_obj.items():
        if 1 <= fil <= len(diameters) and 1 <= fil <= len(densities):
            try:
                d = float(diameters[fil - 1])
                rho = float(densities[fil - 1])
            except (ValueError, TypeError):
                continue
            out[fil] = E * math.pi * (d / 2) ** 2 * rho / 1000
    return out


def parse_sliced_metadata(buf):
    """Parse a sliced 3MF for per-plate metadata: weight, time, filament."""
    buf.seek(0)
    plates_meta = {}
    try:
        z = zipfile.ZipFile(buf)
    except Exception:
        return plates_meta

    build_scales = parse_build_item_scales(z)

    # Pull filament physical params once — needed to convert per-plate gcode
    # extrusion (mm) to grams. Indexed 1-based to match plate filament ids.
    diameters = []
    densities = []
    if "Metadata/project_settings.config" in z.namelist():
        try:
            ps = json.loads(z.read("Metadata/project_settings.config").decode("utf-8", errors="replace"))
            diameters = ps.get('filament_diameter', []) or []
            densities = ps.get('filament_density', []) or []
        except (ValueError, KeyError):
            pass

    # plate numbers from model_settings
    if "Metadata/model_settings.config" in z.namelist():
        cfg = z.read("Metadata/model_settings.config").decode("utf-8", errors="replace")
        for pb in re.findall(r'<plate>(.*?)</plate>', cfg, re.DOTALL):
            pid_m = re.search(r'key="plater_id"\s+value="(\d+)"', pb)
            if not pid_m:
                continue
            pid = int(pid_m.group(1))
            plates_meta[pid] = {}
            instances = re.findall(r'<metadata key="object_id" value="(\d+)"\s*/>', pb)
            for oid in instances:
                if oid in build_scales:
                    plates_meta[pid]['scale'] = build_scales[oid]
                    break

    # slice_info for weight/time/filament
    if "Metadata/slice_info.config" in z.namelist():
        si = z.read("Metadata/slice_info.config").decode("utf-8", errors="replace")
        for pb in re.findall(r'<plate>(.*?)</plate>', si, re.DOTALL):
            idx_m = re.search(r'key="index"\s+value="(\d+)"', pb)
            if not idx_m:
                continue
            idx = int(idx_m.group(1))
            if idx not in plates_meta:
                plates_meta[idx] = {}
            wt = re.search(r'key="weight"\s+value="([\d.]+)"', pb)
            tm = re.search(r'key="prediction"\s+value="(\d+)"', pb)
            if wt:
                plates_meta[idx]['weight_g'] = float(wt.group(1))
            if tm:
                plates_meta[idx]['time_min'] = round(int(tm.group(1)) / 60)
            # Filament info — parse each <filament .../> tag and read attrs
            # regardless of order. Only keep filaments with a color (we use
            # color for multi-code STL disambiguation downstream).
            #
            # Also skip filaments with zero extrusion. Slicer project files
            # often carry "phantom" filaments — defined in the project's
            # filament list but not assigned to any object on this plate.
            # Those show used_m=0 / used_g=0 in slice_info but would
            # otherwise force the print modal to demand an extra AMS slot
            # the user can't satisfy. Wipe/flush/skirt material on actually-
            # used filaments still registers as used_g > 0, so this only
            # drops genuinely unused entries.
            filaments = []
            for fm in re.finditer(r'<filament\s+([^/>]+)/>', pb):
                attrs = dict(re.findall(r'(\w+)\s*=\s*"([^"]*)"', fm.group(1)))
                if 'color' not in attrs:
                    continue
                try:
                    used_m = float(attrs.get('used_m', 0) or 0)
                    used_g = float(attrs.get('used_g', 0) or 0)
                    if used_m <= 0 and used_g <= 0:
                        continue
                    filaments.append({
                        'id': int(attrs.get('id', 0)) if attrs.get('id','').isdigit() else 0,
                        'type': attrs.get('type', ''),
                        'color': attrs['color'],
                        'used_m': used_m,
                        'used_g': used_g,
                    })
                except (ValueError, TypeError):
                    pass
            if filaments:
                plates_meta[idx]['filaments'] = filaments

    # Now walk each plate's gcode for the model/waste split. The slicer's
    # per-filament `used_g` lumps wipe tower + flush + skirt in with object
    # extrusion; this gives the breakdown. plate.weight_g is total (already
    # set above); plate.model_g is filament that went into printed objects.
    # The cost engine treats (weight_g − model_g) as printer waste.
    #
    # Parsed model_g may run ~1–3% high vs the slicer total because we sum
    # signed E (counting retraction-then-deretraction twice in some cases).
    # For per-product hover labels that's well within tolerance.
    if diameters and densities:
        for idx, meta in plates_meta.items():
            try:
                model_per_fil = parse_plate_gcode_model_split(z, idx, diameters, densities)
            except Exception:
                model_per_fil = {}
            if model_per_fil:
                model_g_total = sum(model_per_fil.values())
                weight_g = meta.get('weight_g', 0) or 0
                # Clamp: parsing noise can put model slightly above total;
                # snap to 100% rather than producing negative waste.
                if weight_g > 0:
                    meta['model_g'] = min(model_g_total, weight_g)
                else:
                    meta['model_g'] = model_g_total

    return plates_meta


def main():
    if len(sys.argv) < 3:
        fail("Usage: find_sliced_print_file.py <folder> <sku> [bedType]")

    folder_name = sys.argv[1]
    sku = sys.argv[2]
    preferred_bed = normalize_bed(sys.argv[3] if len(sys.argv) > 3 else "supertak")

    stage("drive_lookup")
    product_dir = DRIVE_ROOT / folder_name
    if not product_dir.is_dir():
        fail(f"Folder '{folder_name}' not found under {DRIVE_ROOT}")

    # ---------- Find SLICED file (root of product folder) ----------
    # Plain .3mf at product root are stray preslices; only .gcode.3mf is a
    # real sliced export the printer can accept.
    # Skip macOS AppleDouble sidecars (`._<name>`): zero-content metadata
    # stubs that would otherwise out-sort the real file and pin cost lookups
    # to an empty 4 KB blob.
    root_sliced = [p for p in product_dir.iterdir()
                   if p.is_file()
                   and p.name.lower().endswith(".gcode.3mf")
                   and not p.name.startswith("._")]
    sliced_matches = [p for p in root_sliced if has_sku(p.name, sku)]
    # All bed variants available for this SKU — lets the UI show a
    # SuperTack/Textured toggle when both exist.
    available_beds = sorted({bed_of(p.name) for p in sliced_matches})
    sliced = None
    sliced_bed = preferred_bed
    if sliced_matches:
        sliced_matches.sort(key=lambda p: (bed_of(p.name) != preferred_bed, p.name))
        sliced = sliced_matches[0]
        sliced_bed = bed_of(sliced.name)
    # If no sliced file matches the SKU, we still want to surface plate data
    # from the preslice so the UI can function. The caller will need to handle
    # the actual print-send path (which requires a real sliced file).

    # ---------- Find UNSLICED file (inside 3D Files/ subfolder) ----------
    unsliced_path = None
    three_d_dir = product_dir / "3D Files"
    if three_d_dir.is_dir():
        unsliced_candidates = [p for p in three_d_dir.iterdir()
                               if p.is_file()
                               and p.name.lower().endswith(".3mf")
                               and not p.name.lower().endswith(".gcode.3mf")
                               and not p.name.startswith("._")]
        # Prefer one matching the SKU, then the bed type, then the largest
        def score_unsliced(p):
            sku_match = 1 if has_sku(p.name, sku) else 0
            bed_match = 1 if bed_of(p.name) == sliced_bed else 0
            try:
                size = p.stat().st_size
            except OSError:
                size = 0
            return (-sku_match, -bed_match, -size)
        unsliced_candidates.sort(key=score_unsliced)
        if unsliced_candidates:
            unsliced_path = unsliced_candidates[0]

    # ---------- Load both (or just preslice if no sliced exists) ----------
    sliced_path = None
    sliced_buf = None
    if sliced:
        stage("load_sliced")
        sliced_path, sliced_buf = load_local(sliced)
        sliced_buf.seek(0)

    unsliced_content = []
    unsliced_name = None
    if unsliced_path:
        stage("load_unsliced")
        _, unsliced_buf = load_local(unsliced_path)
        stage("parse_unsliced")
        unsliced_content = parse_unsliced_plates(unsliced_buf)
        unsliced_name = unsliced_path.name

    # If no sliced file matched and no unsliced was found either, fail
    if sliced is None and unsliced_path is None:
        fail(f"No sliced .gcode.3mf or preslice .3mf in '{folder_name}' references SKU {sku}")

    # ---------- Parse sliced metadata (if we have a sliced file) ----------
    stage("parse_sliced")
    sliced_meta = parse_sliced_metadata(sliced_buf) if sliced_buf else {}

    # ---------- Merge: plate content (from unsliced) + metadata (from sliced) ----------
    # Use plate numbers from both. Plates present in unsliced are authoritative for content.
    all_plate_nums = sorted(set(
        [p['number'] for p in unsliced_content] +
        list(sliced_meta.keys())
    ))

    merged_plates = []
    unsliced_by_num = {p['number']: p for p in unsliced_content}
    for num in all_plate_nums:
        plate = {'number': num}
        # Content from unsliced
        if num in unsliced_by_num:
            plate['parts'] = unsliced_by_num[num]['parts']
        else:
            plate['parts'] = []
        # Metadata from sliced
        meta = sliced_meta.get(num, {})
        plate['weight_g'] = meta.get('weight_g', 0)
        plate['time_min'] = meta.get('time_min', 0)
        plate['filaments'] = meta.get('filaments', [])
        # Filament that ended up in printed objects (vs. wipe tower / flush /
        # skirt). Set when the per-plate gcode parsed cleanly; missing on
        # plates we couldn't parse (preslice-only, unusual gcode shape).
        if 'model_g' in meta:
            plate['model_g'] = meta['model_g']
        # Raw per-plate scale — preferred from unsliced (authoritative
        # source of build-item transforms), falling back to sliced.
        us_scale = unsliced_by_num.get(num, {}).get('scale')
        plate['scale'] = us_scale if us_scale is not None else meta.get('scale')
        merged_plates.append(plate)

    stage("merge")
    # Emit data whether or not we have a sliced file. When there's only a
    # preslice, downstream code can still show plate contents; actual
    # print-send will need a real sliced file to reference.
    try:
        sliced_size = sliced.stat().st_size if sliced else 0
    except OSError:
        sliced_size = 0
    print(json.dumps({
        "fileName": sliced.name if sliced else unsliced_name,
        "fileSize": sliced_size,
        "localPath": str(sliced_path) if sliced_path else None,
        "bedType": sliced_bed,
        "availableBedTypes": available_beds,
        "unslicedFile": unsliced_name,
        "hasSlicedFile": sliced is not None,
        "plates": merged_plates,
        "candidates": [{"name": m.name, "bed": bed_of(m.name)} for m in sliced_matches],
    }))


if __name__ == "__main__":
    main()
