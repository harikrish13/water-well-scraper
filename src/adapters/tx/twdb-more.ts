import { openViewer, queryCountyInPage, resolveLayer } from '../../core/arcgis-viewer.js';
import { mapWellUse, mapWellStatus } from '../../core/util.js';
import { num, parseDate, str, wellFrom } from '../common.js';
import type { NormalizeContext, RawRecord, SourceAdapter } from '../types.js';

/**
 * Texas, API and browser methods (specs/sources/texas.md). Same TWDB data as the bulk downloads
 * (tx-twdb-gwdb / tx-twdb-sdr), obtained a different way; duplicates are linked, not dropped.
 */

const PUBLIC = 'https://services.twdb.texas.gov/arcgis/rest/services/Public';
const GWDB_LAYER = `${PUBLIC}/TWDB_Groundwater_database/FeatureServer/0`;
const SDR_LAYER = `${PUBLIC}/WellReports/FeatureServer/0`;
const VIEWER = 'https://www3.twdb.texas.gov/apps/WaterDataInteractive/GroundwaterDataViewer/?map=gwdb';
const common = {
  version: '1.0.0',
  specPath: 'specs/sources/texas.md',
  states: ['TX'],
  credentials: [],
  dataTypes: ['wells' as const],
  attribution: 'Texas Water Development Board (TWDB)',
};

/** Shared mapping for TWDB ArcGIS well layers (public FeatureServer and the viewer's MapServer use the same field names). */
function twdbWell(source: string, raw: RawRecord, ctx: NormalizeContext) {
  const a = raw.payload as Record<string, any>;
  const lat = num(a.CoordDDLat ?? a.LatitudeDD) ?? num(a._lat);
  const lon = num(a.CoordDDLong ?? a.LongitudeDD) ?? num(a._lon);
  if (a.StateWellNumber) {
    const id = String(a.StateWellNumber);
    return wellFrom(source, raw, ctx.county, id, {
      alt_ids: { state_well_number: id },
      latitude: lat,
      longitude: lon,
      owner_name: ctx.includePersonalNames ? str(a.OwnerName) : null,
      well_use: mapWellUse(a.PrimaryWaterUse),
      well_use_raw: str(a.PrimaryWaterUse),
      well_status: mapWellStatus(a.WellType === 'Withdrawal of Water' ? null : a.WellType),
      well_depth_ft: num(a.WellDepth),
      aquifer_name: str(a.AquiferCodeName),
      land_surface_elevation_ft: num(a.Elevation),
      original_crs: 'EPSG:4326',
    });
  }
  const id = String(a.WellReportTrackingNumber);
  const d = parseDate(a.DateOfWellCompletion);
  return wellFrom(source, raw, ctx.county, id, {
    alt_ids: { sdr_tracking_number: id },
    latitude: lat,
    longitude: lon,
    owner_name: ctx.includePersonalNames ? str(a.WellOwner) : null,
    well_use: mapWellUse(a.ProposedUse),
    well_use_raw: str(a.ProposedUse),
    well_status: str(a.PluggingReportTrackingNumber) ? 'plugged' : 'active',
    well_depth_ft: num(a.BoreholeDepthFt),
    completion_date: d?.date ?? null,
    completion_date_precision: d?.precision ?? null,
    original_crs: 'EPSG:4326',
  });
}

export const txArcgis: SourceAdapter = {
  ...common,
  id: 'tx-twdb-arcgis',
  name: 'TWDB ArcGIS feature services (GWDB wells + driller reports)',
  homepage: `${PUBLIC}`,
  strategy: 'api',
  hosts: ['services.twdb.texas.gov'],
  rateLimit: { requestsPerSecond: 2, maxConcurrent: 2 },
  expectations: { requiredRawFields: { wells: ['ObjectId'] } },

  async healthCheck(ctx) {
    await ctx.arcgis.layerInfo(GWDB_LAYER);
  },

  async *fetch(ctx, county) {
    const name = county.countyName.toUpperCase().replace(/'/g, "''");
    let n = 0;
    const cap = ctx.request.maxRecords ?? Infinity;
    for (const [layer, field, prefix] of [[GWDB_LAYER, 'CountyName', 'gwdb'], [SDR_LAYER, 'County', 'sdr']] as const) {
      ctx.phase(`querying ${prefix.toUpperCase()} wells (ArcGIS API)`);
      n = 0;
      for await (const f of ctx.arcgis.query(layer, { where: `UPPER(${field}) = '${name}'`, rawPrefix: prefix })) {
        yield { kind: 'wells', sourceRecordId: `${prefix}:${f.attributes.StateWellNumber ?? f.attributes.WellReportTrackingNumber}`, payload: { ...f.attributes, _lon: f.geometry?.x, _lat: f.geometry?.y }, rawRef: f.rawRef, sourceUrl: f.sourceUrl, retrievedAt: new Date().toISOString() };
        if (++n >= cap) break;
      }
    }
  },

  normalize: (raw, ctx) => [{ type: 'well', record: twdbWell('tx-twdb-arcgis', raw, ctx) }],
};

export const txViewer: SourceAdapter = {
  ...common,
  id: 'tx-twdb-viewer',
  name: 'TWDB Groundwater Data Viewer (browser)',
  homepage: VIEWER,
  strategy: 'browser',
  hosts: ['www3.twdb.texas.gov', 'services.twdb.texas.gov'],
  rateLimit: { requestsPerSecond: 1, maxConcurrent: 1 },
  expectations: { requiredRawFields: { wells: ['ObjectId'] } },

  async healthCheck(ctx) {
    // www3.twdb.texas.gov serves an incomplete TLS chain that Node rejects but browsers repair, so probe
    // the map services the viewer depends on instead of the page itself.
    await ctx.http.request('https://services.twdb.texas.gov/arcgis/rest/services/Operational?f=json', { timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    const { page, services } = await openViewer(ctx, VIEWER, { want: /TWDB_Groundwater_dbV2\/MapServer|WellReports\/MapServer/i });
    const targets = [
      { re: /TWDB_Groundwater_dbV2\/MapServer/i, name: /groundwater/i, prefix: 'viewer-gwdb' },
      { re: /Operational\/WellReports\/MapServer/i, name: /well reports/i, prefix: 'viewer-sdr' },
    ];
    const cap = ctx.request.maxRecords ?? Infinity;
    for (const t of targets) {
      const svc = services.find((s) => t.re.test(s));
      if (!svc) {
        ctx.log.warn({ event: 'adapter.site_change_suspected', data: { expected: String(t.re) } }, `viewer no longer loads a layer matching ${t.re}`);
        continue;
      }
      const layer = await resolveLayer(page, svc, t.name);
      ctx.phase(`reading ${t.prefix.replace('viewer-', '').toUpperCase()} wells through the viewer`);
      let n = 0;
      for await (const f of queryCountyInPage(ctx, page, layer, county, { rawPrefix: t.prefix })) {
        const id = f.attributes.StateWellNumber ?? f.attributes.WellReportTrackingNumber ?? f.attributes.ObjectId;
        yield { kind: 'wells', sourceRecordId: `${t.prefix}:${id}`, payload: { ...f.attributes, _lon: f.lon, _lat: f.lat }, rawRef: f.rawRef, sourceUrl: VIEWER, retrievedAt: new Date().toISOString() };
        if (++n >= cap) break;
      }
    }
  },

  normalize: (raw, ctx) => [{ type: 'well', record: twdbWell('tx-twdb-viewer', raw, ctx) }],
};
