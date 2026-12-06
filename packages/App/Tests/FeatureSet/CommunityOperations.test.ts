import { describe, expect, test } from "@jest/globals";
import { JSONObject } from "Common/Types/JSON";
import { auditLimit, formatDiagnostic } from "../../API/CommunityOperations";

describe("Community operations diagnostic results", () => {
  test("flattens snapshot values into a table", () => {
    expect(
      formatDiagnostic("test", {
        connected: true,
        queues: [{ name: "ingest", waiting: 7 }],
      }),
    ).toEqual({
      id: "test",
      columns: ["Metric", "Value"],
      rows: [
        ["connected", true],
        ["queues.0.name", "ingest"],
        ["queues.0.waiting", 7],
      ],
      truncated: false,
    });
  });

  test("bounds result size", () => {
    const rows: Array<string> = Array.from({ length: 300 }, (): string => {
      return "x".repeat(2200);
    });
    const result: JSONObject = formatDiagnostic("test", rows);

    expect(result["truncated"]).toBe(true);
    expect(result["rows"]).toHaveLength(250);
    expect(result["rows"]).toContainEqual(["0", "x".repeat(2000)]);
  });
});

describe("Community audit row limits", () => {
  test("accepts the same explicit limit for JSON and CSV", () => {
    expect(auditLimit("750", false)).toBe(750);
    expect(auditLimit("750", true)).toBe(750);
    expect(auditLimit(undefined, false)).toBe(250);
    expect(auditLimit(undefined, true)).toBe(1000);
  });

  test.each(["0", "1001", "3e2", "1.5", ["1", "2"]])(
    "rejects an invalid audit limit %p",
    (value: unknown): void => {
      expect(() => auditLimit(value, false)).toThrow("integer from 1 to 1000");
    },
  );
});
