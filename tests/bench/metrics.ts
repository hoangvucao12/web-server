import { monitorEventLoopDelay } from "node:perf_hooks";

export const now = () => performance.timeOrigin + performance.now();
export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function sampler(withLoop: boolean) {
  const loop = withLoop ? monitorEventLoopDelay({ resolution: 10 }) : undefined;
  loop?.enable();
  let previous = now();
  let cpu = process.cpuUsage();
  return {
    sample() {
      const end = now();
      const usage = process.cpuUsage();
      const elapsedMs = end - previous;
      const cpuPct = (usage.user - cpu.user + usage.system - cpu.system) / (elapsedMs * 10);
      const resources: Record<string, number> = {};
      for (const name of process.getActiveResourcesInfo()) resources[name] = (resources[name] ?? 0) + 1;
      const row = {
        end, elapsedMs, cpuPct, rssMiB: process.memoryUsage.rss() / 2 ** 20, resources,
        loopP95Ms: loop?.count ? loop.percentile(95) / 1e6 : null,
        loopP99Ms: loop?.count ? loop.percentile(99) / 1e6 : null,
      };
      cpu = usage;
      previous = end;
      loop?.reset();
      return row;
    },
    close() { loop?.disable(); },
  };
}
