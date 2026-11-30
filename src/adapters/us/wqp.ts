import { csvRows, fileStream } from '../../core/files.js';
import { inDateRange } from '../../core/util.js';
import { bufferStream, num, parseDate, parseResult, qualityFrom, str, usDate, wellFrom } from '../common.js';
import type { SourceAdapter } from '../types.js';

const HOST = 'https://www.waterqualitydata.us';
const ID = 'us-wqp';

export const waterQualityPortal: SourceAdapter = {
  id: ID,
  name: 'Water Quality Portal (USGS + EPA + states)',
  version: '1.0.0',
  homepage: 'https://www.waterqualitydata.us/',
  specPath: 'specs/sources/usgs-national.md',
  states: '*',
  dataTypes: ['wells', 'quality'],
  strategy: 'api',
  hosts: ['www.waterqualitydata.us'],
  credentials: [],
  rateLimit: { requestsPerSecond: 1, maxConcurrent: 1 },
  attribution: 'Water Quality Portal (National Water Quality Monitoring Council: USGS, EPA, USDA ARS)',
  expectations: {
    requiredRawFields: { wells: ['MonitoringLocationIdentifier'], quality: ['Location_Identifier', 'Activity_StartDate'] },
  },

  async healthCheck(ctx) {
    await ctx.http.request(`${HOST}/Codes/sitetype?mimeType=json`, { timeoutMs: 45_000 });
  },

  async *fetch(ctx, county) {
    const area = `statecode=US:${county.stateFips}&countycode=US:${county.stateFips}:${county.countyFips}&siteType=Well`;
    // Station list (wells). Small; kept in the raw store.
    ctx.phase('fetching well sampling sites');
    const stUrl = `${HOST}/data/Station/search?${area}&mimeType=csv&sorted=no&zip=no`;
    const st = await ctx.http.request(stUrl, { timeoutMs: 300_000 });
    const stRaw = ctx.raw.saveText('stations.csv', st.text(), { url: stUrl, status: st.status, fetchedAt: st.fetchedAt });
    for await (const { row, line } of csvRows(bufferStream(st.body))) {
      yield { kind: 'wells', sourceRecordId: row.MonitoringLocationIdentifier, payload: row, rawRef: `${stRaw}#L${line}`, sourceUrl: stUrl, retrievedAt: st.fetchedAt };
    }
    if (!ctx.request.dataTypes.includes('quality')) return;

    ctx.phase('downloading water-quality results (can be large)');
    const dates = [ctx.request.since && `startDateLo=${usDate(ctx.request.since, '-')}`, ctx.request.until && `startDateHi=${usDate(ctx.request.until, '-')}`].filter(Boolean).join('&');
    const resUrl = `${HOST}/wqx3/Result/search?${area}&mimeType=csv&dataProfile=basicPhysChem${dates ? '&' + dates : ''}`;
    // WQP streams slowly with long pauses while it queries (minutes for big counties).
    const dl = await ctx.http.download(resUrl, { name: `wqp-results-${county.geoid}.csv`, idleTimeoutMs: 600_000 });
    const rawRef = ctx.raw.linkDownload(resUrl, dl.path, dl.fetchedAt, dl.bytes);
    ctx.phase('parsing water-quality results');
    let n = 0;
    for await (const { row, line } of csvRows(fileStream(dl.path))) {
      if (!inDateRange(row.Activity_StartDate ?? '', ctx.request.since, ctx.request.until)) continue;
      if (ctx.request.maxRecords && n++ >= ctx.request.maxRecords) break;
      yield { kind: 'quality', sourceRecordId: [row.Activity_ActivityIdentifier, row.Result_Characteristic, row.Result_SampleFraction, row.Result_MeasureUnit, row.Result_MeasureIdentifier].join('|'), payload: row, rawRef: `${rawRef}#L${line}`, sourceUrl: resUrl, retrievedAt: dl.fetchedAt };
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload as Record<string, string>;
    if (raw.kind === 'wells') {
      const id = r.MonitoringLocationIdentifier;
      const alt: Record<string, string> = { wqp_id: id };
      if (/^USGS-\d+$/.test(id)) alt.usgs_site_no = id.slice(5);
      const depthUnit = (r['WellDepthMeasure/MeasureUnitCode'] ?? '').toLowerCase();
      const toFt = (v: number | null, unit: string) => (v === null ? null : /^m(eters?)?$/.test(unit) ? Math.round(v * 3.28084 * 100) / 100 : v);
      const cd = parseDate(r.ConstructionDateText);
      return [{
        type: 'well',
        record: wellFrom(ID, raw, ctx.county, id, {
          alt_ids: alt,
          well_name: str(r.MonitoringLocationName),
          latitude: num(r.LatitudeMeasure),
          longitude: num(r.LongitudeMeasure),
          location_method: str(r.HorizontalCollectionMethodName),
          original_crs: str(r.HorizontalCoordinateReferenceSystemDatumName),
          well_use_raw: str(r.MonitoringLocationTypeName),
          well_depth_ft: toFt(num(r['WellDepthMeasure/MeasureValue']), depthUnit),
          hole_depth_ft: toFt(num(r['WellHoleDepthMeasure/MeasureValue']), (r['WellHoleDepthMeasure/MeasureUnitCode'] ?? '').toLowerCase()),
          aquifer_name: str(r.AquiferName),
          land_surface_elevation_ft: toFt(num(r['VerticalMeasure/MeasureValue']), (r['VerticalMeasure/MeasureUnitCode'] ?? '').toLowerCase()),
          elevation_datum: str(r.VerticalCoordinateReferenceSystemDatumName),
          completion_date: cd?.date ?? null,
          completion_date_precision: cd?.precision ?? null,
          source_url: `https://www.waterqualitydata.us/provider/${encodeURIComponent(r.ProviderName ?? 'NWIS')}/${encodeURIComponent(r.OrganizationIdentifier ?? '')}/${encodeURIComponent(id)}/`,
        }),
      }];
    }
    const d = parseDate(r.Activity_StartTime ? `${r.Activity_StartDate} ${r.Activity_StartTime}` : r.Activity_StartDate) ?? parseDate(r.Activity_StartDate);
    if (!d || !r.Result_Characteristic) return [];
    const res = parseResult(r.Result_Measure, null);
    const cond = str(r.Result_ResultDetectionCondition);
    const depthUnit = (r.Activity_DepthHeightMeasureUnit ?? '').toLowerCase();
    const depth = num(r.Activity_DepthHeightMeasure);
    return [{
      type: 'quality',
      record: qualityFrom(ID, raw, r.Location_Identifier, {
        sample_id: r.Activity_ActivityIdentifier || raw.sourceRecordId,
        sampled_at: d.date,
        date_precision: d.precision,
        sample_depth_ft: depth === null ? null : /^m/.test(depthUnit) ? Math.round(depth * 328.084) / 100 : depth,
        characteristic: r.Result_Characteristic,
        characteristic_code: str(r.USGSpcode),
        cas_number: str(r.Result_CASNumber),
        fraction: str(r.Result_SampleFraction)?.toLowerCase() ?? null,
        result_value: res.value,
        result_text: r.Result_Measure ?? '',
        unit: str(r.Result_MeasureUnit),
        detection_condition: cond ? cond.toLowerCase().replace(/\s+/g, '_') : res.detection,
        detection_limit: num(r.DetectionLimit_MeasureA),
        detection_limit_unit: str(r.DetectionLimit_MeasureUnitA),
        result_qualifier: str(r.Result_MeasureQualifierCode),
        analytical_method: str(r.ResultAnalyticalMethod_Name) ?? str(r.ResultAnalyticalMethod_Identifier),
        lab_name: null,
      }),
    }];
  },
};
