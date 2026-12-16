import { describe, expect, it, vi } from "vitest";
import { buildTestContext } from "../test/setup/test-context";
import { ERROR_REPORTS_PER_HOUR } from "./client-error-router";
import type { Context } from "./context";
import { metricsRegistry } from "./metrics";
import { appRouter } from "./router";
import { createCallerFactory } from "./trpc";

const caller = createCallerFactory(appRouter)(buildTestContext(undefined));

const report = { kind: "render", area: "records", platform: "web", version: "v1.2.3" } as const;

async function clientErrorMetric() {
  return (await metricsRegistry.getMetricsAsJSON()).find(
    (metric) => metric.name === "lutrel_client_errors_total",
  );
}

const errorReport = {
  errorId: "0a1b2c3d",
  name: "TypeError",
  frames: ["at saveRecord (index-Ab12.js:10:20)"],
  version: "v1.2.3",
  platform: "web",
  os: "macos",
  route: "/record/:id",
} as const;

function senderAt(ip: string) {
  const info = vi.fn();
  const req = { ip, server: { log: { info } }, log: { info: vi.fn(), warn: vi.fn() } };
  const context = { ...buildTestContext(undefined), req: req as unknown as Context["req"] };
  return { info, requestLog: req.log, send: createCallerFactory(appRouter)(context).clientError };
}

describe("clientError.send", () => {
  it("writes the report, and nothing about its sender, to the root log", async () => {
    const { info, requestLog, send } = senderAt("203.0.113.1");
    await send.send({ ...errorReport, frames: [...errorReport.frames] });
    expect(info).toHaveBeenCalledWith({ report: errorReport }, "client.error_report");
    expect(JSON.stringify(requestLog.info.mock.calls)).not.toContain(errorReport.errorId);
  });

  it("refuses any field or text outside the allowlist", async () => {
    const { info, send } = senderAt("203.0.113.2");
    const bad = [
      { ...errorReport, message: "hunter2" },
      { ...errorReport, route: "/record/hunter2" },
      { ...errorReport, frames: ["password is hunter2"] },
    ];
    for (const input of bad) {
      await expect(send.send(input as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(info).not.toHaveBeenCalled();
  });

  it("limits the reports per address", async () => {
    const { send } = senderAt("203.0.113.3");
    const input = { ...errorReport, frames: [] };
    for (let i = 0; i < ERROR_REPORTS_PER_HOUR; i++) await send.send(input);
    await expect(send.send(input)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    await expect(senderAt("203.0.113.4").send.send(input)).resolves.toBeUndefined();
  });
});

describe("clientError.report", () => {
  it("counts a crash without a session, labelled by kind, area, platform and version", async () => {
    await caller.clientError.report(report);
    const metric = await clientErrorMetric();
    expect(metric?.values).toContainEqual(
      expect.objectContaining({
        labels: { kind: "render", area: "records", platform: "web", version: "v1.2.3" },
        value: 1,
      }),
    );
  });

  it("rejects anything outside the enums, including free text and extra fields", async () => {
    const bad = [
      { ...report, kind: "Error: password hunter2" },
      { ...report, area: "/record/123" },
      { ...report, version: "1.2.3-hunter2" },
      { ...report, message: "hunter2" },
    ];
    for (const input of bad) {
      await expect(caller.clientError.report(input as never)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    }
  });

  it("counts versions outside APP_VERSION / CLIENT_VERSIONS as `other`", async () => {
    for (let minor = 0; minor < 40; minor++) {
      await caller.clientError.report({ ...report, version: `v9.${minor}.0` });
    }
    await caller.clientError.report({ ...report, version: "1.2.3" });
    const metric = await clientErrorMetric();
    const versions = new Set(metric?.values.map((value) => value.labels.version));
    expect(versions).toEqual(new Set(["v1.2.3", "other"]));
  });
});
