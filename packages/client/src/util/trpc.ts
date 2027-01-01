import type { AppRouter } from "@repo/types";
import { createTRPCContext } from "@trpc/tanstack-react-query";

const context = createTRPCContext<AppRouter>();

// Not destructured: TypeScript 7.1 then has to name tRPC's unexported result type (TS4023).
export const TRPCProvider = context.TRPCProvider;
export const useTRPC = context.useTRPC;
export const useTRPCClient = context.useTRPCClient;
