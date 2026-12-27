import { Statement } from "../../../../Server/Utils/AnalyticsDatabase/Statement";
import { CloudCostAllocationClass } from "../../../../Server/Utils/CloudCost/CloudCostAllocation";
import {
  CloudCostAllocationSqlContext,
  emptyCloudCostQueryFacts,
} from "../../../../Server/Utils/CloudCost/CloudCostAllocationQuery";
import { describe, expect, test } from "@jest/globals";

function context(hashes: Array<string>): CloudCostAllocationSqlContext {
  return {
    databaseName: "oneuptime",
    tableName: "CloudCostV1",
    where: new Statement(),
    groups: [],
    facts: {
      ...emptyCloudCostQueryFacts(),
      resourceHashes: hashes,
      resourceClasses: hashes.map((_hash: string, index: number): number => {
        return index + 1;
      }),
    },
  };
}

describe("partitioning cost allocation facts", () => {
  test("a read exactly at the limit retains the original context without a filter", () => {
    const ctx: CloudCostAllocationSqlContext = context(["A0", "B0"]);
    expect(CloudCostAllocationClass.partition(ctx, 2)).toEqual([{ ctx }]);
  });

  test.each([2, 4, 8, 16])(
    "keeps hashes paired with their classes and in input order across %i parts",
    (count: number) => {
      const digits: string = "0123456789ABCDEF";
      const hashes: Array<string> = [...digits].reverse().concat([...digits]);
      const ctx: CloudCostAllocationSqlContext = context(hashes);
      const parts: ReturnType<typeof CloudCostAllocationClass.partition> =
        CloudCostAllocationClass.partition(ctx, hashes.length / count);
      expect(parts).toHaveLength(count);
      for (const [index, part] of parts.entries()) {
        const own: Array<string> = [...digits].filter(
          (_digit: string, i: number): boolean => {
            return i % count === index;
          },
        );
        const indexes: Array<number> = Array.from(hashes.keys()).filter(
          (i: number): boolean => {
            return own.includes(hashes[i]!);
          },
        );
        expect(part.ctx.facts.resourceHashes).toEqual(
          indexes.map((i: number) => {
            return hashes[i];
          }),
        );
        expect(part.ctx.facts.resourceClasses).toEqual(
          indexes.map((i: number) => {
            return i + 1;
          }),
        );
        expect(part.partition?.query_params["p0"]).toEqual(own);
        expect(part.ctx.where).toBe(ctx.where);
      }
      expect(ctx.facts.resourceHashes).toHaveLength(32);
      expect(ctx.facts.resourceClasses).toHaveLength(32);
    },
  );

  test("a skewed read still covers empty parts and stops at sixteen", () => {
    const ctx: CloudCostAllocationSqlContext = context(
      Array<string>(40).fill("F000"),
    );
    const parts: ReturnType<typeof CloudCostAllocationClass.partition> =
      CloudCostAllocationClass.partition(ctx, 1);
    expect(parts).toHaveLength(16);
    expect(parts[0]!.ctx.facts.resourceHashes).toEqual([]);
    expect(parts[15]!.ctx.facts.resourceClasses).toEqual(
      ctx.facts.resourceClasses,
    );
  });
});
