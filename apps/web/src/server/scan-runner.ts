import { createServerFn } from "@tanstack/react-start";
import { buildScanRunnerStatus, type ScanRunnerStatusView } from "./scan-runner.server";

export type { ScanRunnerStatusView } from "./scan-runner.server";

/** Whether the scan runner is reachable, for the Settings page. 404 with appsec off, and then nothing reaches the runner. */
export const getScanRunnerStatus = createServerFn({ method: "GET" }).handler(async (): Promise<ScanRunnerStatusView> => buildScanRunnerStatus());
