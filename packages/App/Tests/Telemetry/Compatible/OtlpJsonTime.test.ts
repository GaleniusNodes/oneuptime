import { describe, expect, test } from "@jest/globals";
import OtlpJson from "../../../FeatureSet/Telemetry/Utils/Compatible/OtlpJson";

describe("compatible ingest timestamps", () => {
  test.each<[number | string, string | null]>([
    [0, "0"],
    [-0, "0"],
    [1700000000, "1700000000000000000"],
    [Number.MAX_SAFE_INTEGER, "9007199254740991000000000"],
    ["000", "0"],
    ["000.0000000009", "0"],
    [" 00001.02 ", "1020000000"],
    ["0.000000001", "1"],
    ["1700000000.123456789987", "1700000000123456789"],
    ["9007199254740993.999999999", "9007199254740993999999999"],
    [1e-7, "100"],
    [1e-11, "0"],
    [1e21, null],
    ["1e-7", null],
    [".1", null],
    ["1.", null],
    ["-0", null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    [-1, null],
  ])(
    "converts %p seconds to %p nanoseconds",
    (value: number | string, expected: string | null) => {
      expect(OtlpJson.secondsToUnixNano(value)).toBe(expected);
    },
  );

  test.each<[number, string]>([
    [-0, "0"],
    [1, "1000000"],
    [1700000000123, "1700000000123000000"],
    [1700000000123.5, "1700000000123500000"],
    [0.0000007, "1"],
    [1.9999999, "1999999"],
    [Number.MAX_SAFE_INTEGER, "9007199254740991000000"],
    [1e21, "1000000000000000000000000000"],
    [-1, "0"],
    [Number.NaN, "0"],
    [Number.POSITIVE_INFINITY, "0"],
  ])(
    "converts %p milliseconds to %p nanoseconds",
    (value: number, expected: string) => {
      expect(OtlpJson.millisecondsToUnixNano(value)).toBe(expected);
    },
  );
});
