import {
  parseOpenMetricsSampleLine,
  parseOpenMetricsText,
} from "../../../Utils/XcpNg/OpenMetricsText";
import { describe, expect, it } from "@jest/globals";

describe("OpenMetrics label values", () => {
  it("keeps plain text intact and decodes escapes only once", () => {
    const plain: string = "東京 😀 # ,=}".repeat(512);
    const line: string = String.raw`xcp_test{empty="",plain="${plain}",quoted="a\"b",path="C:\\",unknown="\q",lines="x\ny\\n"} 1.5 42 # {trace="ignored"}`;

    expect(parseOpenMetricsSampleLine(line)).toEqual({
      name: "xcp_test",
      labels: [
        ["empty", ""],
        ["plain", plain],
        ["quoted", 'a"b'],
        ["path", "C:\\"],
        ["unknown", "\\q"],
        ["lines", "x\ny\\n"],
      ],
      value: 1.5,
      timestampSeconds: 42,
    });
  });

  it("rejects incomplete escapes and escaped closing quotes without losing the next sample", () => {
    const incomplete: string = 'xcp_test{name="unfinished\\';
    const escaped: string = String.raw`xcp_test{name="escaped\"} 3`;
    const valid: string = String.raw`xcp_test{name="valid\\\"quote"} 4`;
    const parsed: ReturnType<typeof parseOpenMetricsText> =
      parseOpenMetricsText([incomplete, escaped, valid, "# EOF"].join("\r\n"));
    expect(parsed.invalidLineCount).toBe(2);
    expect(parsed.firstInvalidLine).toBe(incomplete);
    expect(parsed.samples).toHaveLength(1);
    expect(parsed.samples[0]?.labels).toEqual([["name", 'valid\\"quote']]);
    expect(parsed.hasEof).toBe(true);
  });
});
