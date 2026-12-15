import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, resolve, sep } from "node:path";

export interface ScenePath {
  absolute: string;
  canonical: string;
  exists: boolean;
}

export type ScenePathResult =
  | { ok: true; path: ScenePath }
  | { ok: false; error: string };

export interface ScenePathOptions {
  cwd: string;
  homeDir?: string;
}

const HOME_PREFIXES = ["~", "$HOME", "${HOME}"] as const;

export function expandHomePath(value: string, homeDir: string = homedir()): string {
  for (const prefix of HOME_PREFIXES) {
    if (!value.startsWith(prefix)) continue;
    const rest = value.slice(prefix.length);
    if (rest === "") return homeDir;
    if (rest.startsWith("/") || rest.startsWith("\\")) return join(homeDir, rest.slice(1));
  }
  return value;
}

function cleanPathLiteral(rawPath: string, homeDir: string | undefined): string {
  const trimmed = rawPath.trim().replace(/^['"]|['"]$/g, "");
  const unprefixed = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  return expandHomePath(unprefixed, homeDir);
}

function canonicalizePath(absolutePath: string): string {
  if (!absolutePath) return absolutePath;
  const { root } = parse(absolutePath);
  const parts = absolutePath.slice(root.length).split(sep).filter(Boolean);
  for (let i = parts.length; i >= 0; i -= 1) {
    const candidate = root + parts.slice(0, i).join(sep);
    try {
      const real = realpathSync(candidate);
      const tail = parts.slice(i);
      return tail.length === 0 ? real : join(real, ...tail);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return absolutePath;
    }
  }
  return absolutePath;
}

export function resolveScenePath(rawPath: string, options: ScenePathOptions): ScenePathResult {
  if (typeof rawPath !== "string" || rawPath.includes("\0")) {
    return { ok: false, error: "scene path must be a string without NUL bytes" };
  }
  const cleaned = cleanPathLiteral(rawPath, options.homeDir);
  if (cleaned === "") {
    return { ok: false, error: "scene path must not be blank" };
  }
  const absolute = resolve(options.cwd, cleaned);
  const canonical = canonicalizePath(absolute);
  return {
    ok: true,
    path: {
      absolute,
      canonical,
      exists: existsSync(absolute),
    },
  };
}
