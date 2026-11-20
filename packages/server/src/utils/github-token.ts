// ABOUTME: Reads and writes the GitHub personal access token in settings.
// ABOUTME: Encrypts newly saved tokens at rest while staying backward-compatible with legacy plaintext values.

import { decrypt, encrypt, error, isEncryptedValue, settingsModel } from "@keithk/deploy-core";

const GITHUB_TOKEN_KEY = "github_token";

/**
 * Retrieve the GitHub token, transparently decrypting values encrypted at rest.
 * Falls back to legacy plaintext values so existing installations keep working until rotated.
 */
export function getGitHubToken(): string | null {
  const stored = settingsModel.get(GITHUB_TOKEN_KEY);
  if (!stored) {
    return null;
  }
  if (isEncryptedValue(stored)) {
    try {
      return decrypt(stored);
    } catch (err) {
      error(`Failed to decrypt stored github_token: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
  return stored;
}

/**
 * Persist a GitHub token encrypted at rest, or delete it when null/empty.
 */
export function setGitHubToken(token: string | null): void {
  if (!token) {
    settingsModel.delete(GITHUB_TOKEN_KEY);
    return;
  }
  settingsModel.set(GITHUB_TOKEN_KEY, encrypt(token));
}
