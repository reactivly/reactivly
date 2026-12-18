import { QueryClient } from "@tanstack/react-query";
import { createTRPCClient, createWSClient, wsLink } from "@trpc/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import type { AppRouter } from "../server/router.ts";

export const queryClient = new QueryClient();

const client = createTRPCClient<AppRouter>({
  links: [wsLink({ client: createWSClient({ url: "ws://localhost:2022" }) })],
});

export const trpc = createTRPCOptionsProxy<AppRouter>({ client, queryClient });
