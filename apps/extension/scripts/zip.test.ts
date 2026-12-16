import { describe, expect, it } from "vitest";
import { readZip } from "./read-zip.ts";
import { createZip } from "./zip.ts";

describe("createZip", () => {
  it("round-trips nested files", () => {
    const zip = createZip([
      { name: "manifest.json", data: Buffer.from('{"a":1}') },
      { name: "popup/index.html", data: Buffer.from("<p>hi</p>".repeat(50)) },
    ]);
    expect(readZip(zip)).toEqual(
      new Map([
        ["manifest.json", '{"a":1}'],
        ["popup/index.html", "<p>hi</p>".repeat(50)],
      ]),
    );
  });

  it("is reproducible", () => {
    const entries = [{ name: "a.txt", data: Buffer.from("same") }];
    expect(createZip(entries).equals(createZip(entries))).toBe(true);
  });
});
