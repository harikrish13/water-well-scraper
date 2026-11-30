import { delimitedRows, openZipEntry } from '../../core/files.js';
import type { CountyRef } from '../../core/geography.js';
import { dateFromParts, inDateRange, mapLevelStatus, mapWellStatus, mapWellUse } from '../../core/util.js';
import { levelFrom, num, parseDate, parseResult, qualityFrom, sameCounty, str, wellFrom } from '../common.js';
import type { AdapterContext, RawRecord, SourceAdapter } from '../types.js';

const PAGE = 'https://www.twdb.texas.gov/groundwater/data/data-well-reports.asp';
const FALLBACK = {
  gwdb: 'https://www.twdb.texas.gov/groundwater/data/GWDBDownload.zip',
  sdr: 'https://www.twdb.texas.gov/groundwater/data/SDRDownload.zip',
};
const common = {
  version: '1.0.0',
  homepage: PAGE,
  specPath: 'specs/sources/texas.md',
  states: ['TX'],
  strategy: 'download' as const,
  hosts: ['www.twdb.texas.gov'],
  credentials: [],
  attribution: 'Texas Water Development Board (TWDB)',
};

/** Find the bulk-download link on the TWDB data page instead of hardcoding it (specs/sources/texas.md). */
async function findDownload(ctx: AdapterContext, file: 'GWDBDownload.zip' | 'SDRDownload.zip', fallback: string): Promise<string> {
  try {
    const html = await ctx.http.text(PAGE);
    const m = html.match(new RegExp(`href=["']([^"']*/${file.replace('.', '\\.')})["']`, 'i'));
    if (m) return new URL(m[1], PAGE).toString();
    ctx.log.warn({ event: 'adapter.site_change_suspected', data: { file } }, `${file} link not found on ${PAGE}; trying the known URL`);
  } catch (e) {
    ctx.log.warn({ event: 'adapter.warning', data: { error: (e as Error).message } }, `could not read ${PAGE}; trying the known URL`);
  }
  return fallback;
}

/** County column filter with a memo so 1 GB files are not normalized line by line. */
function countyFilter(county: CountyRef, column = 'County') {
  const memo = new Map<string, boolean>();
  return (cols: string[], idx: Record<string, number>) => {
    const v = cols[idx[column]] ?? '';
    let hit = memo.get(v);
    if (hit === undefined) memo.set(v, (hit = sameCounty(v, county)));
    return hit;
  };
}

async function* zipRows(path: string, entry: string, filter: ReturnType<typeof countyFilter> | ((cols: string[], idx: Record<string, number>) => boolean)) {
  const z = await openZipEntry(path, entry);
  if (!z) throw new Error(`${entry} not found in ${path} — the TWDB download layout may have changed`);
  try {
    yield* delimitedRows(z.stream, { delimiter: '|', encoding: 'latin1', filter });
  } finally {
    z.close();
  }
}

// ───────────────────────────── GWDB ─────────────────────────────

export const txGwdb: SourceAdapter = {
  ...common,
  id: 'tx-twdb-gwdb',
  name: 'TWDB Groundwater Database (GWDB)',
  dataTypes: ['wells', 'levels', 'quality'],
  expectations: {
    requiredRawFields: { wells: ['StateWellNumber', 'LatitudeDD', 'LongitudeDD'], levels: ['StateWellNumber', 'MeasurementYear'], quality: ['StateWellNumber', 'ParameterDescription'] },
  },

  async healthCheck(ctx) {
    await ctx.http.request(PAGE, { timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    const url = await findDownload(ctx, 'GWDBDownload.zip', FALLBACK.gwdb);
    ctx.phase('downloading the statewide GWDB archive (≈80 MB; cached and shared across runs)');
    const dl = await ctx.http.download(url);
    const ref = ctx.raw.linkDownload(url, dl.path, dl.fetchedAt, dl.bytes);
    const filter = countyFilter(county);
    const meta = { sourceUrl: url, retrievedAt: dl.fetchedAt };

    // Casing/screen summary per well (small file) to enrich WellMain.
    ctx.phase('reading well casing records');
    const casing = new Map<string, { diameter: number | null; screenTop: number | null; screenBottom: number | null }>();
    for await (const { row } of zipRows(dl.path, 'GWDBDownload/WellCasing.txt', filter)) {
      const c = casing.get(row.StateWellNumber) ?? { diameter: null, screenTop: null, screenBottom: null };
      const top = num(row.TopDepth), bottom = num(row.BottomDepth), dia = num(row.Diameter);
      if (/screen|perf|slot/i.test(row.CasingType)) {
        if (top !== null) c.screenTop = c.screenTop === null ? top : Math.min(c.screenTop, top);
        if (bottom !== null) c.screenBottom = c.screenBottom === null ? bottom : Math.max(c.screenBottom, bottom);
      } else if (dia !== null && (c.diameter === null || top === 0)) c.diameter = dia;
      casing.set(row.StateWellNumber, c);
    }

    const cap = ctx.request.maxRecords ?? Infinity;
    let n = 0;
    ctx.phase('reading wells (WellMain)');
    for await (const { row, line } of zipRows(dl.path, 'GWDBDownload/WellMain.txt', filter)) {
      if (n++ >= cap) break;
      yield { kind: 'wells', sourceRecordId: row.StateWellNumber, payload: { ...row, _casing: casing.get(row.StateWellNumber) ?? null }, rawRef: `${ref}!WellMain.txt#L${line}`, ...meta };
    }
    const range = (date: string | null) => !date || inDateRange(date, ctx.request.since, ctx.request.until);
    if (ctx.request.dataTypes.includes('levels')) {
      n = 0;
      levels: for (const f of ['WaterLevelsMajor', 'WaterLevelsMinor', 'WaterLevelsCombination', 'WaterLevelsOtherUnassigned']) {
        ctx.phase(`reading ${f}`);
        for await (const { row, line } of zipRows(dl.path, `GWDBDownload/${f}.txt`, filter)) {
          const d = row.MeasurementDate || row.MeasurementYear;
          if (!range(d)) continue;
          if (n++ >= cap) break levels;
          yield { kind: 'levels', sourceRecordId: `${row.StateWellNumber}@${d}#${row.MeasurementNumber || line}`, payload: row, rawRef: `${ref}!${f}.txt#L${line}`, ...meta };
        }
      }
    }
    if (ctx.request.dataTypes.includes('quality')) {
      n = 0;
      quality: for (const f of ['WaterQualityMajor', 'WaterQualityMinor', 'WaterQualityCombination', 'WaterQualityOtherUnassigned']) {
        ctx.phase(`reading ${f} (large file)`);
        for await (const { row, line } of zipRows(dl.path, `GWDBDownload/${f}.txt`, filter)) {
          if (!range(row.SampleDate || row.SampleYear)) continue;
          if (n++ >= cap) break quality;
          yield { kind: 'quality', sourceRecordId: `${row.StateWellNumber}|${row.SampleDate}|${row.SampleNumber}|${row.ParameterCode}`, payload: row, rawRef: `${ref}!${f}.txt#L${line}`, ...meta };
        }
      }
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload as Record<string, any>;
    const swn = r.StateWellNumber;
    // TWDB has no stable per-well deep link; point at the GWDB viewer (search by State Well Number there).
    const wellUrl = 'https://www3.twdb.texas.gov/apps/WaterDataInteractive/GroundwaterDataViewer/?map=gwdb';
    if (raw.kind === 'wells') {
      const date = parseDate(r.DrillingEndDate) ?? dateFromParts(r.DrillingYear, r.DrillingMonth, r.DrillingDay);
      const c = r._casing as { diameter: number | null; screenTop: number | null; screenBottom: number | null } | null;
      const alt: Record<string, string> = { state_well_number: swn };
      if (str(r.USGSSiteNumber)) alt.usgs_site_no = r.USGSSiteNumber;
      if (str(r.WellReportTrackingNumber)) alt.sdr_tracking_number = r.WellReportTrackingNumber;
      if (str(r.TCEQSourceId)) alt.tceq_source_id = r.TCEQSourceId;
      if (str(r.GCDWellNumber)) alt.gcd_well_number = r.GCDWellNumber;
      return [{
        type: 'well',
        record: wellFrom('tx-twdb-gwdb', raw, ctx.county, swn, {
          alt_ids: alt,
          latitude: num(r.LatitudeDD),
          longitude: num(r.LongitudeDD),
          location_method: str(r.CoordinateSource),
          original_crs: 'EPSG:4269',
          owner_name: ctx.includePersonalNames ? str(r.Owner) : null,
          well_use: mapWellUse(r.WellUse),
          well_use_raw: str(r.WellUse),
          well_status: str(r.PluggingReportTrackingNumber) ? 'plugged' : mapWellStatus(r.WellType === 'Withdrawal of Water' ? null : r.WellType),
          well_depth_ft: num(r.WellDepth),
          casing_diameter_in: c?.diameter ?? null,
          screen_top_ft: c?.screenTop ?? null,
          screen_bottom_ft: c?.screenBottom ?? null,
          aquifer_name: str(r.Aquifer) ?? str(r.AquiferCodeDescription),
          aquifer_code: str(r.AquiferCode),
          land_surface_elevation_ft: num(r.LandSurfaceElevation),
          completion_date: date?.date ?? null,
          completion_date_precision: date?.precision ?? null,
          driller_name: str(r.Driller),
          source_url: wellUrl,
        }),
      }];
    }
    if (raw.kind === 'levels') {
      const d = parseDate(r.MeasurementDate) ?? dateFromParts(r.MeasurementYear, r.MeasurementMonth, r.MeasurementDay);
      if (!d) return [];
      const remark = [r.Remarks, r.Comments].map((s: string) => s?.trim()).filter(Boolean).join('; ') || null;
      return [{
        type: 'level',
        record: levelFrom('tx-twdb-gwdb', raw, swn, {
          measured_at: d.date,
          date_precision: d.precision,
          depth_to_water_ft: num(r.DepthFromLSD, { sentinels: [] }),
          water_level_elevation_ft: num(r.WaterElevation, { sentinels: [] }),
          elevation_datum: null,
          measurement_method: str(r.MethodOfMeasurement),
          level_status: mapLevelStatus(remark),
          level_status_raw: remark,
          measuring_agency: str(r.MeasuringAgency),
          approval_status: str(r.Status)?.toLowerCase() ?? null,
          source_url: wellUrl,
        }),
      }];
    }
    const d = parseDate(r.SampleDate) ?? dateFromParts(r.SampleYear, r.SampleMonth, r.SampleDay);
    if (!d || !str(r.ParameterDescription)) return [];
    const res = parseResult(r.ParameterValue, r.ParameterFlag);
    return [{
      type: 'quality',
      record: qualityFrom('tx-twdb-gwdb', raw, swn, {
        sample_id: `${swn}-${r.SampleDate || r.SampleYear}-${r.SampleNumber}`,
        sampled_at: d.date,
        date_precision: d.precision,
        sample_depth_ft: num(r.SampleTopInterval),
        characteristic: r.ParameterDescription,
        characteristic_code: str(r.ParameterCode),
        cas_number: null,
        fraction: /dissolved/i.test(r.ParameterDescription) ? 'dissolved' : /total/i.test(r.ParameterDescription) ? 'total' : null,
        result_value: res.value,
        result_text: res.text,
        unit: str(r.ParameterUnitOfMeasure),
        detection_condition: res.detection,
        detection_limit: res.detection === 'not_detected' ? num(r.ParameterValue) : null,
        detection_limit_unit: res.detection === 'not_detected' ? str(r.ParameterUnitOfMeasure) : null,
        result_qualifier: str(r.ParameterFlag),
        analytical_method: null,
        lab_name: str(r.AnalyzedLab),
        source_url: wellUrl,
      }),
    }];
  },
};

// ───────────────────────────── SDR ─────────────────────────────

interface SdrExtra {
  depth: number | null;
  holeDia: number | null;
  casingDia: number | null;
  screenTop: number | null;
  screenBottom: number | null;
  level: number | null;
  levelDate: string | null;
  yield: number | null;
}

export const txSdr: SourceAdapter = {
  ...common,
  id: 'tx-twdb-sdr',
  name: 'TWDB Submitted Driller’s Reports (SDR)',
  dataTypes: ['wells'],
  expectations: {
    requiredRawFields: { wells: ['WellReportTrackingNumber', 'County'] },
  },

  async healthCheck(ctx) {
    await ctx.http.request(PAGE, { timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    const url = await findDownload(ctx, 'SDRDownload.zip', FALLBACK.sdr);
    ctx.phase('downloading the statewide SDR archive (≈150 MB; cached and shared across runs)');
    const dl = await ctx.http.download(url);
    const ref = ctx.raw.linkDownload(url, dl.path, dl.fetchedAt, dl.bytes);

    ctx.phase('reading driller reports (WellData)');
    const reports = new Map<string, { row: Record<string, string>; line: number }>();
    for await (const r of zipRows(dl.path, 'SDRDownload/WellData.txt', countyFilter(county))) {
      reports.set(r.row.WellReportTrackingNumber, r);
      if (ctx.request.maxRecords && reports.size >= ctx.request.maxRecords) break;
    }
    const extra = new Map<string, SdrExtra>();
    const get = (id: string) => {
      let e = extra.get(id);
      if (!e) extra.set(id, (e = { depth: null, holeDia: null, casingDia: null, screenTop: null, screenBottom: null, level: null, levelDate: null, yield: null }));
      return e;
    };
    const inSet = (cols: string[], idx: Record<string, number>) => reports.has(cols[idx.WellReportTrackingNumber]);

    ctx.phase('reading boreholes, casing, levels and tests');
    for await (const { row } of zipRows(dl.path, 'SDRDownload/WellBoreHole.txt', inSet)) {
      const e = get(row.WellReportTrackingNumber);
      const bottom = num(row.BottomDepth);
      if (bottom !== null && (e.depth === null || bottom > e.depth)) e.depth = bottom;
      if (num(row.TopDepth) === 0 || e.holeDia === null) e.holeDia = num(row.Diameter) ?? e.holeDia;
    }
    for await (const { row } of zipRows(dl.path, 'SDRDownload/WellCasing.txt', inSet)) {
      const e = get(row.WellReportTrackingNumber);
      const top = num(row.TopDepth), bottom = num(row.BottomDepth);
      if (/screen|perf|slot/i.test(row.CasingType)) {
        if (top !== null) e.screenTop = e.screenTop === null ? top : Math.min(e.screenTop, top);
        if (bottom !== null) e.screenBottom = e.screenBottom === null ? bottom : Math.max(e.screenBottom, bottom);
      } else if (e.casingDia === null) e.casingDia = num(row.Diameter);
    }
    for await (const { row } of zipRows(dl.path, 'SDRDownload/WellLevels.txt', inSet)) {
      const e = get(row.WellReportTrackingNumber);
      if (e.level === null) { e.level = num(row.Measurement, { sentinels: [] }); e.levelDate = parseDate(row.MeasurementDate)?.date ?? null; }
    }
    for await (const { row } of zipRows(dl.path, 'SDRDownload/WellTest.txt', inSet)) {
      const e = get(row.WellReportTrackingNumber);
      if (e.yield === null) e.yield = num(row.Yield);
    }
    for (const [id, { row, line }] of reports) {
      yield { kind: 'wells', sourceRecordId: id, payload: { ...row, _extra: extra.get(id) ?? null }, rawRef: `${ref}!WellData.txt#L${line}`, sourceUrl: url, retrievedAt: dl.fetchedAt } satisfies RawRecord;
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload as Record<string, any>;
    const e = r._extra as SdrExtra | null;
    const id = r.WellReportTrackingNumber;
    const done = parseDate(r.DrillingEndDate) ?? parseDate(r.DrillingStartDate);
    return [{
      type: 'well',
      record: wellFrom('tx-twdb-sdr', raw, ctx.county, id, {
        alt_ids: { sdr_tracking_number: id, ...(str(r.OwnerWellNumber) ? { owner_well_number: r.OwnerWellNumber } : {}) },
        latitude: num(r.CoordDDLat),
        longitude: num(r.CoordDDLong),
        location_method: r.LocationVerifiedByDriller === 'Yes' ? 'driller_verified' : str(r.GridNumber) ? 'grid' : null,
        original_crs: str(r.HorizontalDatumType),
        owner_name: ctx.includePersonalNames ? str(r.OwnerName) : null,
        well_use: mapWellUse(r.ProposedUse === 'Other' ? r.ProposedUseOtherDesc : r.ProposedUse),
        well_use_raw: str(r.ProposedUse),
        well_status: r.PluggedWithin48Hrs === 'Yes' || str(r.PluggingReportTrackingNumber) ? 'plugged' : 'active',
        well_depth_ft: e?.depth ?? null,
        casing_diameter_in: e?.casingDia ?? e?.holeDia ?? null,
        screen_top_ft: e?.screenTop ?? null,
        screen_bottom_ft: e?.screenBottom ?? null,
        land_surface_elevation_ft: num(r.Elevation),
        completion_date: done?.date ?? null,
        completion_date_precision: done?.precision ?? null,
        driller_name: str(r.CompanyName),
        driller_license: str(r.LicenseNumber),
        static_water_level_ft: e?.level ?? null,
        static_water_level_date: e?.levelDate ?? null,
        yield_gpm: e?.yield ?? null,
        // No stable per-report deep link; the SDR viewer searches by tracking number.
        source_url: 'https://www3.twdb.texas.gov/apps/WaterDataInteractive/GroundwaterDataViewer/?map=sdr',
      }),
    }];
  },
};
