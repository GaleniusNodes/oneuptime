import { JSONArray, JSONObject } from "Common/Types/JSON";

/*
 * WHAT A COMPATIBLE ENDPOINT'S REQUEST BECOMES: up to four OTLP export
 * requests in OTLP's JSON encoding, one per signal, and what they are
 * counted at. Read where the request is translated (CompatibleTranslation,
 * in a translation thread) and where it is queued (CompatibleIngestService),
 * so this module imports nothing a thread cannot load.
 */

export interface CompatibleOtlpBatch {
  // An ExportLogsServiceRequest: { resourceLogs: [...] }.
  logs?: JSONObject | null | undefined;
  // An ExportMetricsServiceRequest: { resourceMetrics: [...] }.
  metrics?: JSONObject | null | undefined;
  // An ExportTraceServiceRequest: { resourceSpans: [...] }.
  traces?: JSONObject | null | undefined;
  // An ExportProfilesServiceRequest: { resourceProfiles: [...] }.
  profiles?: JSONObject | null | undefined;
}

// Each signal's own bytes of a request, decompressed.
export interface CompatibleSignalBytes {
  logs?: number | undefined;
  metrics?: number | undefined;
  traces?: number | undefined;
  profiles?: number | undefined;
}

/*
 * The size of a request's body decompressed, to be shared out over the
 * signals it is queued as - or each signal's own.
 */
export type CompatibleIngestBytes = number | CompatibleSignalBytes;

export type CompatibleSignal = keyof CompatibleSignalBytes;

export type CompatibleResourceKey =
  | "resourceLogs"
  | "resourceMetrics"
  | "resourceSpans"
  | "resourceProfiles";

// The signals, in the order a request's jobs are queued.
export const COMPATIBLE_SIGNALS: ReadonlyArray<CompatibleSignal> = [
  "logs",
  "metrics",
  "traces",
  "profiles",
];

export const COMPATIBLE_RESOURCE_KEYS: Record<
  CompatibleSignal,
  CompatibleResourceKey
> = {
  logs: "resourceLogs",
  metrics: "resourceMetrics",
  traces: "resourceSpans",
  profiles: "resourceProfiles",
};

const RECORD_LISTS: Record<CompatibleResourceKey, [string, string]> = {
  resourceLogs: ["scopeLogs", "logRecords"],
  resourceMetrics: ["scopeMetrics", "metrics"],
  resourceSpans: ["scopeSpans", "spans"],
  resourceProfiles: ["scopeProfiles", "profiles"],
};

const EMPTY_LIST: ReadonlyArray<unknown> = [];

export default class CompatibleOtlpBatches {
  // Whether an export request holds anything: a non-empty resource list.
  public static hasContent(
    payload: JSONObject | null | undefined,
    resourceKey: CompatibleResourceKey,
  ): payload is JSONObject {
    if (!payload) {
      return false;
    }

    const resources: unknown = payload[resourceKey];

    return Array.isArray(resources) && (resources as JSONArray).length > 0;
  }

  /*
   * How many records an export request holds: log records, metric
   * datapoints, spans or profiles. Only array lengths are read.
   */
  public static recordCount(
    payload: JSONObject,
    resourceKey: CompatibleResourceKey,
  ): number {
    const [scopeKey, recordKey] = RECORD_LISTS[resourceKey];
    let count: number = 0;

    /*
     * Walk the original arrays. Filtering each level into a temporary copy
     * costs an extra array per resource and per metric scope.
     */
    for (const resource of CompatibleOtlpBatches.list(payload, resourceKey)) {
      for (const scope of CompatibleOtlpBatches.list(resource, scopeKey)) {
        const records: ReadonlyArray<unknown> = CompatibleOtlpBatches.list(
          scope,
          recordKey,
        );
        if (resourceKey !== "resourceMetrics") {
          count += records.length;
          continue;
        }

        for (const metric of records) {
          if (!metric || typeof metric !== "object") {
            continue;
          }
          // Count all present shapes, even on a metric with more than one.
          const item: JSONObject = metric as JSONObject;
          count +=
            CompatibleOtlpBatches.pointCount(item["gauge"]) +
            CompatibleOtlpBatches.pointCount(item["sum"]) +
            CompatibleOtlpBatches.pointCount(item["histogram"]) +
            CompatibleOtlpBatches.pointCount(item["exponentialHistogram"]) +
            CompatibleOtlpBatches.pointCount(item["summary"]);
        }
      }
    }

    return count;
  }

  private static pointCount(shape: unknown): number {
    if (!shape || typeof shape !== "object") {
      return 0;
    }
    const points: unknown = (shape as JSONObject)["dataPoints"];
    return Array.isArray(points) ? points.length : 0;
  }

  private static list(parent: unknown, key: string): ReadonlyArray<unknown> {
    if (!parent || typeof parent !== "object") {
      return EMPTY_LIST;
    }
    const value: unknown = (parent as JSONObject)[key];
    return Array.isArray(value) ? value : EMPTY_LIST;
  }
}
