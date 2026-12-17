import { handleWorkerFetch, handleWorkerScheduled } from "./router.js";
import type { WorkerEnv } from "./types.js";

export { D1Storage } from "./d1-storage.js";
export { handleWorkerFetch, handleWorkerScheduled } from "./router.js";
export { verifyCloudflareAccessJwt } from "./access.js";
export type { WorkerEnv } from "./types.js";

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    return handleWorkerFetch(request, env, ctx);
  },
  async scheduled(
    controller: ScheduledController,
    env: WorkerEnv,
    ctx: ExecutionContext
  ): Promise<void> {
    return handleWorkerScheduled(controller, env, ctx);
  },
} satisfies ExportedHandler<WorkerEnv>;
