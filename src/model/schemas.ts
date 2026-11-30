import { z } from 'zod';

/** Bump on any normalized-schema change (specs/09). */
export const SCHEMA_VERSION = '1.1';

/** How a record was obtained (specs/06: every source is attempted with every method it offers). */
export const ACQUISITION_METHODS = ['api', 'download', 'html', 'browser'] as const;
export type AcquisitionMethod = (typeof ACQUISITION_METHODS)[number];

export const DATA_TYPES = ['wells', 'levels', 'quality'] as const;
export type DataType = (typeof DATA_TYPES)[number];

export const WELL_USES = [
  'domestic', 'irrigation', 'public_supply', 'industrial', 'stock', 'monitoring', 'observation',
  'commercial', 'geothermal', 'injection', 'test', 'other', 'unknown',
] as const;
export const WELL_STATUSES = ['active', 'inactive', 'plugged', 'abandoned', 'destroyed', 'proposed', 'unknown'] as const;
export const LEVEL_STATUSES = ['static', 'pumping', 'recently_pumped', 'flowing', 'dry', 'obstructed', 'estimated', 'other'] as const;
export const DATE_PRECISIONS = ['year', 'month', 'day', 'datetime'] as const;

const num = z.number().finite().nullable();
const str = z.string().nullable();
const isoDateOrDatetime = z
  .string()
  // Year-only and year-month dates are valid (many historic records); precision is a separate field.
  .regex(/^\d{4}(-\d{2}(-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?)?)?$/, 'expected ISO date or datetime');

const provenance = {
  source: z.string().min(1),
  acquisition_method: z.enum(ACQUISITION_METHODS),
  source_record_id: z.string().min(1),
  source_url: str,
  retrieved_at: z.string().min(1),
  raw_ref: z.string(),
};

export const WellSchema = z.object({
  well_uid: z.string().min(1),
  source_well_id: z.string().min(1),
  alt_ids: z.record(z.string(), z.string()),
  state_abbr: z.string().length(2),
  county_fips: z.string().length(3),
  county_name: z.string(),
  latitude: z.number().min(-90).max(90).nullable(),
  longitude: z.number().min(-180).max(180).nullable(),
  location_method: str,
  location_accuracy_ft: num,
  original_crs: str,
  location_outside_county: z.boolean(),
  well_name: str,
  owner_name: str,
  well_use: z.enum(WELL_USES),
  well_use_raw: str,
  well_status: z.enum(WELL_STATUSES),
  well_depth_ft: num,
  hole_depth_ft: num,
  casing_diameter_in: num,
  screen_top_ft: num,
  screen_bottom_ft: num,
  aquifer_name: str,
  aquifer_code: str,
  land_surface_elevation_ft: num,
  elevation_datum: str,
  completion_date: isoDateOrDatetime.nullable(),
  completion_date_precision: z.enum(DATE_PRECISIONS).nullable(),
  driller_name: str,
  driller_license: str,
  static_water_level_ft: num,
  static_water_level_date: isoDateOrDatetime.nullable(),
  yield_gpm: num,
  permit_number: str,
  possible_duplicate_of: z.array(z.string()),
  ...provenance,
});

export const WaterLevelSchema = z
  .object({
    well_uid: z.string().min(1),
    measured_at: isoDateOrDatetime,
    date_precision: z.enum(DATE_PRECISIONS),
    depth_to_water_ft: num,
    water_level_elevation_ft: num,
    elevation_datum: str,
    measurement_method: str,
    level_status: z.enum(LEVEL_STATUSES),
    level_status_raw: str,
    measuring_agency: str,
    approval_status: str,
    ...provenance,
  })
  .refine(
    (l) => l.depth_to_water_ft !== null || l.water_level_elevation_ft !== null || ['dry', 'obstructed', 'flowing'].includes(l.level_status),
    { message: 'level needs depth_to_water_ft, water_level_elevation_ft, or a dry/obstructed/flowing status' },
  )
  .refine((l) => l.measured_at.slice(0, 10) <= new Date().toISOString().slice(0, 10), { message: 'measured_at: in future' });

export const WaterQualitySchema = z.object({
  well_uid: z.string().min(1),
  sample_id: z.string().min(1),
  sampled_at: isoDateOrDatetime,
  date_precision: z.enum(DATE_PRECISIONS),
  sample_depth_ft: num,
  characteristic: z.string().min(1),
  characteristic_code: str,
  cas_number: str,
  fraction: str,
  result_value: num,
  result_text: z.string(),
  unit: str,
  detection_condition: str,
  detection_limit: num,
  detection_limit_unit: str,
  result_qualifier: str,
  analytical_method: str,
  lab_name: str,
  ...provenance,
});

export type Well = z.infer<typeof WellSchema>;
export type WaterLevel = z.infer<typeof WaterLevelSchema>;
export type WaterQualityResult = z.infer<typeof WaterQualitySchema>;

/** CSV column order = schema field order. */
export const WELL_FIELDS = Object.keys(WellSchema.shape) as (keyof Well)[];
export const LEVEL_FIELDS = [
  'well_uid', 'measured_at', 'date_precision', 'depth_to_water_ft', 'water_level_elevation_ft', 'elevation_datum',
  'measurement_method', 'level_status', 'level_status_raw', 'measuring_agency', 'approval_status',
  'source', 'acquisition_method', 'source_record_id', 'source_url', 'retrieved_at', 'raw_ref',
] as (keyof WaterLevel)[];
export const QUALITY_FIELDS = Object.keys(WaterQualitySchema.shape) as (keyof WaterQualityResult)[];

export type NormalizedRecord =
  | { type: 'well'; record: Well }
  | { type: 'level'; record: WaterLevel }
  | { type: 'quality'; record: WaterQualityResult };
