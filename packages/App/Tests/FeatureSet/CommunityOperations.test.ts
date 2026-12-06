import { describe, expect, test } from "@jest/globals";
import { JSONObject } from "Common/Types/JSON";
import { formatDiagnostic } from "../../API/CommunityOperations";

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
