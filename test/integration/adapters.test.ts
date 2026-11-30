/**
 * Adapter contract tests (specs/10): sample payloads below are real rows captured from each source
 * during endpoint verification (2026-11-04), trimmed. Every normalized record must pass its schema.
 */
import { describe, expect, it } from 'vitest';
import { coWaterLevels, coWellPermits } from '../../src/adapters/co/dwr.js';
import { ksWizard, ksWwc5 } from '../../src/adapters/ks/kgs.js';
import { ncDwrLevels } from '../../src/adapters/nc/dwr.js';
import { okWells, parseLevelTable } from '../../src/adapters/ok/owrb.js';
import { ADAPTERS } from '../../src/adapters/registry.js';
import { txGwdb, txSdr } from '../../src/adapters/tx/twdb.js';
import type { SourceAdapter } from '../../src/adapters/types.js';
import { usgsWaterData } from '../../src/adapters/us/usgs-waterdata.js';
import { waterQualityPortal } from '../../src/adapters/us/wqp.js';
import { resolveCounty } from '../../src/core/geography.js';
import { WaterLevelSchema, WaterQualitySchema, WellSchema, type NormalizedRecord } from '../../src/model/schemas.js';
import { raw } from '../helpers.js';

function norm(a: SourceAdapter, kind: 'wells' | 'levels' | 'quality', payload: any, state: string, county: string, personal = false): NormalizedRecord[] {
  const out = a.normalize(raw(kind, payload), { county: resolveCounty(state, county), includePersonalNames: personal });
  for (const r of out) {
    const schema = r.type === 'well' ? WellSchema : r.type === 'level' ? WaterLevelSchema : WaterQualitySchema;
    const p = schema.safeParse(r.record);
    expect(p.success, JSON.stringify(p.error?.issues)).toBe(true);
  }
  return out;
}

describe('registry', () => {
  it('has unique IDs and complete metadata', () => {
    const ids = ADAPTERS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const a of ADAPTERS) {
      expect(a.hosts.length).toBeGreaterThan(0);
      expect(a.attribution).toBeTruthy();
      expect(a.specPath).toMatch(/^specs\/sources\//);
    }
  });
});

describe('us-usgs-waterdata', () => {
  it('normalizes a monitoring location and a field measurement', () => {
    const [w] = norm(usgsWaterData, 'wells', { id: 'USGS-300526097471601', monitoring_location_number: '300526097471601', monitoring_location_name: 'YD-58-58-301', site_type: 'Well', altitude: 731.0, vertical_datum: 'NAVD88', original_horizontal_datum: 'NAD27', horizontal_position_method_name: 'Interpolated from map', construction_date: '1943', national_aquifer_code: 'S500EDRTRN', well_constructed_depth: 703.0, hole_constructed_depth: null, _geometry: { type: 'Point', coordinates: [-97.7880595110204, 30.0907695278169] } }, 'TX', 'Travis');
    expect(w.record).toMatchObject({ well_uid: 'us-usgs-waterdata:300526097471601', well_depth_ft: 703, completion_date: '1943', completion_date_precision: 'year', latitude: 30.09077, alt_ids: { usgs_site_no: '300526097471601' } });
    const [l] = norm(usgsWaterData, 'levels', { monitoring_location_id: 'USGS-300526097471601', parameter_code: '72019', value: '165.20', time: '1957-08-28', qualifier: ['Static'], approval_status: 'Approved', observing_procedure: 'GW level, steel tape', measuring_agency: null }, 'TX', 'Travis');
    expect(l.record).toMatchObject({ well_uid: 'us-usgs-waterdata:300526097471601', depth_to_water_ft: 165.2, level_status: 'static', approval_status: 'approved' });
  });
});

describe('us-wqp', () => {
  it('normalizes a station and a WQX3 result', () => {
    const [w] = norm(waterQualityPortal, 'wells', { MonitoringLocationIdentifier: 'USGS-300526097471601', MonitoringLocationName: 'YD-58-58-301', MonitoringLocationTypeName: 'Well', LatitudeMeasure: '30.0907', LongitudeMeasure: '-97.788', 'WellDepthMeasure/MeasureValue': '703', 'WellDepthMeasure/MeasureUnitCode': 'ft', OrganizationIdentifier: 'USGS-TX', ProviderName: 'NWIS' }, 'TX', 'Travis');
    expect(w.record.alt_ids).toMatchObject({ usgs_site_no: '300526097471601' });
    const [q] = norm(waterQualityPortal, 'quality', { Location_Identifier: 'USGS-300526097471601', Activity_ActivityIdentifier: 'nwistx.01.123', Activity_StartDate: '2016-05-03', Activity_StartTime: '10:30:00', Result_Characteristic: 'Nitrate', Result_SampleFraction: 'Dissolved', Result_Measure: '1.23', Result_MeasureUnit: 'mg/L', USGSpcode: '00618', Result_ResultDetectionCondition: '' }, 'TX', 'Travis');
    expect(q.record).toMatchObject({ characteristic: 'Nitrate', result_value: 1.23, fraction: 'dissolved', characteristic_code: '00618', date_precision: 'datetime' });
    const [nd] = norm(waterQualityPortal, 'quality', { Location_Identifier: 'X', Activity_ActivityIdentifier: 'a', Activity_StartDate: '2016-05-03', Result_Characteristic: 'Arsenic', Result_Measure: '', Result_ResultDetectionCondition: 'Not Detected', DetectionLimit_MeasureA: '0.5', DetectionLimit_MeasureUnitA: 'ug/L' }, 'TX', 'Travis');
    expect(nd.record).toMatchObject({ result_value: null, detection_condition: 'not_detected', detection_limit: 0.5 });
  });
});

describe('tx-twdb-gwdb / tx-twdb-sdr', () => {
  it('normalizes WellMain, levels and quality rows', () => {
    const [w] = norm(txGwdb, 'wells', { StateWellNumber: '0140301', County: 'Dallam', AquiferCode: '121OGDP', AquiferCodeDescription: 'Ogallala Formation, Dakota Group', Aquifer: 'Ogallala/Rita Blanca', LatitudeDD: '36.4933333', LongitudeDD: '-103.0391667', CoordinateSource: 'Global Positioning System - GPS', Owner: 'Poole Chemical Company', Driller: 'Dalhart Butane a Equipment Co', WellDepth: '470', LandSurfaceElevation: '4702', DrillingMonth: '12', DrillingDay: '23', DrillingYear: '1974', DrillingEndDate: '1974-12-23', WellType: 'Withdrawal of Water', WellUse: 'Irrigation', USGSSiteNumber: '', _casing: { diameter: 16, screenTop: 125, screenBottom: 470 } }, 'TX', 'Dallam');
    expect(w.record).toMatchObject({ source_well_id: '0140301', well_use: 'irrigation', well_depth_ft: 470, casing_diameter_in: 16, screen_top_ft: 125, completion_date: '1974-12-23', owner_name: null });
    const [l] = norm(txGwdb, 'levels', { StateWellNumber: '0140901', Status: 'Publishable', MeasurementMonth: '4', MeasurementDay: '16', MeasurementYear: '1958', MeasurementDate: '1958-04-16', DepthFromLSD: '73', WaterElevation: '4596', MeasuringAgency: 'Other', MethodOfMeasurement: 'Unknown', Remarks: ' Accurately reflects water level conditions' }, 'TX', 'Dallam');
    expect(l.record).toMatchObject({ depth_to_water_ft: 73, water_level_elevation_ft: 4596, level_status: 'static' });
    const [q] = norm(txGwdb, 'quality', { StateWellNumber: '0148904', SampleDate: '1992-09-18', SampleNumber: '1', ParameterCode: '00415', ParameterDescription: 'ALKALINITY, PHENOLPHTHALEIN (MG/L)', ParameterUnitOfMeasure: 'mg/L', ParameterFlag: '<', ParameterValue: '0', AnalyzedLab: 'Texas Department of Health' }, 'TX', 'Dallam');
    expect(q.record).toMatchObject({ result_value: null, detection_condition: 'not_detected', lab_name: 'Texas Department of Health' });
  });
  it('normalizes an SDR report with joined borehole/casing/test data', () => {
    const [w] = norm(txSdr, 'wells', { WellReportTrackingNumber: '736332', County: 'Sterling', OwnerName: 'Lisa Spanjer', Elevation: '2419', CoordDDLat: '31.87184', CoordDDLong: '-100.96201', LocationVerifiedByDriller: 'Yes', ProposedUse: 'Stock', DrillingStartDate: '2026-11-02', DrillingEndDate: '2026-11-02', CompanyName: 'Wink Drilling LLC', LicenseNumber: '62120', PluggedWithin48Hrs: 'No', _extra: { depth: 120, holeDia: 8.75, casingDia: 5, screenTop: 80, screenBottom: 120, level: 67, levelDate: '2026-11-02', yield: 17 } }, 'TX', 'Sterling');
    expect(w.record).toMatchObject({ well_use: 'stock', well_depth_ft: 120, static_water_level_ft: 67, yield_gpm: 17, driller_license: '62120', owner_name: null });
  });
});

describe('co-dwr', () => {
  it('normalizes a permit and a water-level measurement', () => {
    const [w] = norm(coWellPermits, 'wells', { receipt: '0000014 ', permit: '1986002-AB', permitCurrentStatusDescr: 'Well Abandoned', contactName: 'BOHN, EDDIE', contactType: 'Owner', county: 'WELD', latitude: 40.314053, longitude: -104.166714, locationAccuracy: 'Spotted from quarters', dateWellPlugged: '1986-05-17T00:00:00', associatedAquifers: 'ALL UNNAMED AQUIFERS', associatedUses: 'Irrigation', depthTotal: null, moreInformation: 'https://dwr.state.co.us/Tools/WellPermits/0000014 ', drillerLic: '43', driller: 'TOLSON, JAMES P' }, 'CO', 'Weld', true);
    expect(w.record).toMatchObject({ source_well_id: '0000014', well_status: 'plugged', well_use: 'irrigation', owner_name: 'BOHN, EDDIE', alt_ids: { co_receipt: '0000014', co_permit: '1986002-AB' } });
    const [l] = norm(coWaterLevels, 'levels', { wellId: 112, measurementDate: '1975-06-30T00:00:00-06:00', depthToWater: 86.7, depthWaterBelowLandSurface: 86.7, elevationOfWater: 4853.3, dataSource: 'DWR', published: 'Yes' }, 'CO', 'Weld');
    expect(l.record).toMatchObject({ well_uid: 'co-dwr-waterlevels:112', measured_at: '1975-06-30', depth_to_water_ft: 86.7, approval_status: 'approved' });
  });
});

describe('ks-kgs', () => {
  it('normalizes WWC5 and WIZARD rows', () => {
    const [w] = norm(ksWwc5, 'wells', { WELL_ID: '3', COUNTY: 'Allen', LONGITUDE: '-95.2975975', LATITUDE: '38.0098162', LONG_LAT_TYPE: 'From PLSS', OWNER: 'Garrison, Guy', WELL_USE: 'Domestic', COMPLE_DATE: '10-Jul-1978', STATUS: 'CONSTRUCTED', WELL_DEPTH: '137', ELEV: '', STATIC_DEPTH: '43', EST_YIELD: '', DRILLER: 'Eureka Well Service', WELL_KID: '1040081052', URL: 'https://chasm.kgs.ku.edu/ords/wwc5.wwc5d2.well_details?well_id=3', NAD83_LONGITUDE: '-95.2978544', NAD83_LATITUDE: '38.0098482', CONTRACTORS_LICENSE_NUMBER: '296' }, 'KS', 'Allen');
    expect(w.record).toMatchObject({ well_use: 'domestic', well_status: 'active', completion_date: '1978-07-10', longitude: -95.297854, location_method: 'section_township_range', alt_ids: { kgs_well_kid: '1040081052' } });
    const [s] = norm(ksWizard, 'wells', { USGS_ID: '374905101032801', LATITUDE: '37.825503', LONGITUDE: '-101.067747', LAT_LONG_SOURCE: 'GPS (within 50 feet)', LOCAL_WELL_NUMBER: '26S 34W 05ADC 01', LAND_SURFACE_ALTITUDE: '2960', USE_OF_SITE_PRIMARY: 'W', USE_OF_WATER_PRIMARY: 'I', DEPTH_OF_WELL: '', ALTITUDE_DATUM: 'NGVD29', LAT_LONG_DATUM: 'NAD83', WELL_KID: ' 1040132095' }, 'KS', 'Finney');
    expect(s.record).toMatchObject({ well_use: 'irrigation', alt_ids: { usgs_site_no: '374905101032801', kgs_well_kid: '1040132095' } });
    const [l] = norm(ksWizard, 'levels', { USGS_ID: '374842100511401', SEQUENCE_NUMBER: '3', MEASUREMENT_DATE_AND_TIME: '01/30/1962', DEPTH_TO_WATER: '58.46', STATUS: '', METHOD: 'S' }, 'KS', 'Finney');
    expect(l.record).toMatchObject({ measured_at: '1962-01-30', depth_to_water_ft: 58.46, measurement_method: 'steel_tape' });
  });
});

describe('ok-owrb', () => {
  it('normalizes a well record (ArcGIS attributes)', () => {
    const [w] = norm(okWells, 'wells', { objectid: 1, latitude: 36.68, longitude: -101.48, well_id: '12345', county: 'Texas', use_class: 'Irrigation', total_dpth: 420, first_wtr: 180, approx_yld: 600, const_date: Date.UTC(1978, 5, 1), aquifer_code: 'OGLL', url: 'https://example/12345' }, 'OK', 'Texas');
    expect(w.record).toMatchObject({ well_use: 'irrigation', well_depth_ft: 420, yield_gpm: 600, completion_date: '1978-06-01' });
  });
  it('recognizes level tables in CSV and HTML', () => {
    expect(parseLevelTable('Date,Depth to Water (ft),Notes\n01/15/2020,123.4,\n')).toHaveLength(1);
    expect(parseLevelTable('<table><tr><th>Measurement Date</th><th>Water Level (ft below LSD)</th></tr><tr><td>2019-01-10</td><td>98.1</td></tr></table>')[0]).toMatchObject({ date: '2019-01-10', depth: '98.1' });
  });
});

describe('nc-dwr-gwlevels', () => {
  it('normalizes a network well and dry/flowing sentinels', () => {
    const [w] = norm(ncDwrLevels, 'wells', { quad: 'F  43X1', usgsid: '', lat: '36.174625', lon: '-78.977615', locacc: 'G', name: 'Caldwell', county: 'Orange', aquifer: 'Br', datecons: '1969-01-01', depth: '83', diameter: '6.25', yield: '0', altlndsurf: '554.752', top_scn: '33', bot_scn: '83', existing: 'y', _inactive: 'n' }, 'NC', 'Orange');
    expect(w.record).toMatchObject({ source_well_id: 'F43X1', well_status: 'active', well_depth_ft: 83, yield_gpm: null });
    const [dry] = norm(ncDwrLevels, 'levels', { date: '2002-09-01', 'feet below land surface': '999.99', elevation: '0', _id: 'F43X1' }, 'NC', 'Orange');
    expect(dry.record).toMatchObject({ level_status: 'dry', depth_to_water_ft: null });
    const [flow] = norm(ncDwrLevels, 'levels', { date: '2002-09-01', 'feet below land surface': '-222.22', elevation: '0', _id: 'F43X1' }, 'NC', 'Orange');
    expect(flow.record.level_status ?? (flow.record as any).level_status).toBe('flowing');
    const [ok] = norm(ncDwrLevels, 'levels', { date: '1969-01-01', 'feet below land surface': '20.79', elevation: '533.96', _id: 'F43X1' }, 'NC', 'Orange');
    expect(ok.record).toMatchObject({ depth_to_water_ft: 20.79, water_level_elevation_ft: 533.96 });
  });
});
