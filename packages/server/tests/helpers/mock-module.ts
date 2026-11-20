// ABOUTME: Scoped mock.module helper that preserves unmocked exports and restores originals after each test file.
// ABOUTME: Prevents Bun's process-global mock.module() from leaking overrides across test files.

import { afterAll, mock } from "bun:test";

type ModuleSnapshot = Record<string, unknown>;

const GLOBAL_CACHE_KEY = "__deployTestOriginalModules__";
const originalModules: Map<string, ModuleSnapshot> =
  ((globalThis as Record<string, unknown>)[GLOBAL_CACHE_KEY] as Map<string, ModuleSnapshot>) ??
  (() => {
    const map = new Map<string, ModuleSnapshot>();
    (globalThis as Record<string, unknown>)[GLOBAL_CACHE_KEY] = map;
    return map;
  })();

/**
 * Mock a module for the duration of the current test file.
 * - Captures the pristine module exports once before any override.
 * - Spreads pristine exports beneath the provided overrides so unmocked exports stay intact.
 * - Restores the pristine module in `afterAll` so other test files see the real module.
 */
export async function mockModuleScoped(
  specifier: string,
  overridesFactory: () => Record<string, unknown>,
  fromDir?: string
): Promise<void> {
  const target =
    specifier.startsWith(".") && fromDir
      ? Bun.resolveSync(specifier, fromDir)
      : specifier;

  let original = originalModules.get(target);
  if (!original) {
    const mod = await import(target);
    original = { ...mod };
    originalModules.set(target, original);
  }

  const overrides = overridesFactory();
  mock.module(target, () => ({ ...original, ...overrides }));

  afterAll(() => {
    mock.module(target, () => ({ ...original }));
  });
}
