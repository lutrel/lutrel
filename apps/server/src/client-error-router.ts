import { clientErrorInputSchema, errorReportSchema } from "@repo/schema";
import { TRPCError } from "@trpc/server";
import { serverEnv } from "./env";
import { loggedProcedure } from "./logger";
import { recordClientError } from "./metrics";
import { router } from "./trpc";
import { createWindowLimit } from "./util/ip-window-limit";

export const ERROR_REPORTS_PER_HOUR = 20;
const allowReport = createWindowLimit(ERROR_REPORTS_PER_HOUR, 60 * 60_000);

export const clientErrorRouter = router({
  /** Public: a crash can happen before the unlock. Counts only; the input holds no free text. */
  report: loggedProcedure.input(clientErrorInputSchema).mutation(({ input }) => {
    recordClientError(input, serverEnv.clientVersions);
  }),

  /** Public and opt-in on the client: an allowlisted error report, written to the log (ADR 0003). */
  send: loggedProcedure.input(errorReportSchema).mutation(({ input, ctx }) => {
    if (!allowReport(ctx.req?.ip ?? "")) throw new TRPCError({ code: "TOO_MANY_REQUESTS" });
    // The root logger, not the request's: no request ID links the report to its sender.
    ctx.req?.server.log.info({ report: input }, "client.error_report");
  }),
});
