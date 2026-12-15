import { redactAuthenticatedUrls } from "./cli.ts";

export const PERMISSION_SERVICES_KEY = Symbol.for("@gotgenes/pi-permission-system:session-services");
export const EXPORT_POLICY_SURFACES = ["write", "path_write", "external_directory_write"] as const;

export type ExportPolicySurface = (typeof EXPORT_POLICY_SURFACES)[number];
export type PermissionState = "allow" | "ask" | "deny";

export interface PermissionCheckResultLike {
  state: string;
  matchedPattern?: string;
  [key: string]: unknown;
}

export interface PermissionServiceLike {
  checkPermission(surface: string, value?: string, agentName?: string): PermissionCheckResultLike;
}

export type PermissionResolver = (sessionId: string) => PermissionServiceLike | undefined;

export interface PolicyCheck {
  surface: ExportPolicySurface;
  state: PermissionState;
  matchedPattern?: string;
}

export interface ExportPolicyError {
  kind: "permission-unavailable" | "permission-denied" | "permission-ask-unavailable";
  message: string;
}

export interface ExportAuthorization {
  allowed: boolean;
  checks: PolicyCheck[];
  error?: ExportPolicyError;
}

export interface AuthorizeExportOptions {
  outputPath: string;
  sessionId?: string;
  resolveService: PermissionResolver;
  hasUI?: boolean;
  confirm?: (title: string, message: string) => Promise<boolean> | boolean;
}

function isPermissionService(value: unknown): value is PermissionServiceLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "checkPermission" in value &&
    typeof (value as { checkPermission?: unknown }).checkPermission === "function"
  );
}

export function resolvePermissionServiceFromGlobal(sessionId: string): PermissionServiceLike | undefined {
  if (typeof sessionId !== "string" || sessionId === "") return undefined;
  try {
    const services: unknown = Reflect.get(globalThis, PERMISSION_SERVICES_KEY);
    if (!(services instanceof Map)) return undefined;
    const candidate: unknown = services.get(sessionId);
    return isPermissionService(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function sanitize(text: string): string {
  return redactAuthenticatedUrls(text).trim();
}

function describeCheck(check: Pick<PolicyCheck, "surface" | "matchedPattern">): string {
  return check.matchedPattern === undefined
    ? check.surface
    : `${check.surface} (pattern ${JSON.stringify(check.matchedPattern)})`;
}

function describeChecks(checks: readonly PolicyCheck[]): string {
  return checks.map(describeCheck).join(", ");
}

function refused(kind: ExportPolicyError["kind"], message: string, checks: PolicyCheck[]): ExportAuthorization {
  return { allowed: false, checks, error: { kind, message: sanitize(message) } };
}

export async function authorizeExportDestination(options: AuthorizeExportOptions): Promise<ExportAuthorization> {
  const outputPath = options.outputPath;
  const safeOutputPath = sanitize(outputPath);
  if (typeof options.sessionId !== "string" || options.sessionId === "") {
    return refused(
      "permission-unavailable",
      `cannot authorize explicit export to ${safeOutputPath}: no session id is available for permission policy checks`,
      [],
    );
  }

  let service: PermissionServiceLike | undefined;
  try {
    service = options.resolveService(options.sessionId);
  } catch {
    service = undefined;
  }
  if (service === undefined) {
    return refused(
      "permission-unavailable",
      `cannot authorize explicit export to ${safeOutputPath}: permission policy service is unavailable`,
      [],
    );
  }

  const checks: PolicyCheck[] = [];
  for (const surface of EXPORT_POLICY_SURFACES) {
    let result: PermissionCheckResultLike;
    try {
      result = service.checkPermission(surface, outputPath);
    } catch {
      return refused(
        "permission-unavailable",
        `cannot authorize explicit export to ${safeOutputPath}: permission check for ${surface} failed`,
        checks,
      );
    }
    if (
      result === null ||
      typeof result !== "object" ||
      (result.state !== "allow" && result.state !== "ask" && result.state !== "deny")
    ) {
      return refused(
        "permission-unavailable",
        `cannot authorize explicit export to ${safeOutputPath}: permission check for ${surface} returned an invalid result`,
        checks,
      );
    }
    checks.push({
      surface,
      state: result.state,
      ...(typeof result.matchedPattern === "string" ? { matchedPattern: result.matchedPattern } : {}),
    });
  }

  const denied = checks.filter((check) => check.state === "deny");
  if (denied.length > 0) {
    return refused(
      "permission-denied",
      `explicit export to ${safeOutputPath} is denied by permission policy: ${describeChecks(denied)}`,
      checks,
    );
  }

  const asking = checks.filter((check) => check.state === "ask");
  if (asking.length > 0) {
    if (options.hasUI !== true || typeof options.confirm !== "function") {
      return refused(
        "permission-ask-unavailable",
        `explicit export to ${safeOutputPath} requires user confirmation for ${describeChecks(asking)}, but no interactive UI is available`,
        checks,
      );
    }
    let approved = false;
    try {
      approved =
        (await options.confirm(
          "Allow Excaly export?",
          `Allow explicit Excaly export to ${safeOutputPath}? Permission policy asks for confirmation: ${describeChecks(asking)}.`,
        )) === true;
    } catch {
      return refused(
        "permission-ask-unavailable",
        `explicit export to ${safeOutputPath} requires user confirmation for ${describeChecks(asking)}, but the confirmation dialog failed`,
        checks,
      );
    }
    if (!approved) {
      return refused(
        "permission-denied",
        `explicit export to ${safeOutputPath} was not confirmed by the user`,
        checks,
      );
    }
  }

  return { allowed: true, checks };
}
