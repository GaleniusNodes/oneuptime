import PromQLEngine from "../../../Utils/PromQL/PromQLEngine";
import {
  PromQLResultType,
  PromQLSeries,
} from "../../../Utils/PromQL/PromQLEngineTypes";
import { promQLQuantile } from "../../../Utils/PromQL/PromQLMath";
import { describe, expect, test } from "@jest/globals";

describe("quantiles of PromQL selector windows", () => {
  test("agrees with stable NaN-first sorting, including ties on signed zero", () => {
    for (const values of [
      [4, 2, 1, 2, 3],
      [NaN, 3, 1, NaN, 2],
      [Infinity, 2, -Infinity, 1],
      [0, -0, -0, 0],
      [0, -0, 0, -0],
      [Infinity],
      [],
    ]) {
      const typed: Float64Array = Float64Array.from(values);
      for (const phi of [-1, 0, 0.1, 0.25, 0.5, 0.9, 1, 2, NaN]) {
        expect(promQLQuantile(phi, typed)).toBe(promQLQuantile(phi, values));
      }
      expect(Array.from(typed)).toEqual(values);
    }
  });

  test("overlapping quantile and deviation windows leave source samples in time order", async () => {
    const values: Float64Array = Float64Array.of(9, 1, 7, 3, 5);
    const engine: PromQLEngine = new PromQLEngine({
      select: async (): Promise<Array<PromQLSeries>> => {
        return [
          {
            labels: { __name__: "g" },
            timestampsMs: [0, 1000, 2000, 3000, 4000],
            values,
          },
        ];
      },
    });

    for (const [query, expected] of [
      ["quantile_over_time(0.5, g[3s])", [7, 3, 5]],
      ["mad_over_time(g[3s])", [2, 2, 2]],
    ] as Array<[string, Array<number>]>) {
      expect(await engine.rangeQuery(query, 2000, 4000, 1000)).toEqual({
        resultType: PromQLResultType.Matrix,
        series: [
          {
            labels: {},
            points: expected.map((value: number, index: number) => {
              return { timestampMs: (index + 2) * 1000, value };
            }),
          },
        ],
      });
      expect(Array.from(values)).toEqual([9, 1, 7, 3, 5]);
    }
  });
});
