import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Fixture } from "./application-fixture.ts";
import { credential } from "./entry-http-common.ts";

export { credential, faultProxy } from "./entry-http-common.ts";

export function controller(f: Fixture, url: string) {
  const token = join(f.root, "mock-operator-token"); writeFileSync(token, credential, { mode: 0o600 });
  return async (mode: string) => {
    const args = ["test/production/bound-controller-client.py", mode, url, token,
      f.config.database, f.config.journalDirectory, f.root];
    try {
      const result = await promisify(execFile)("python3", args);
      return { code: 0, ...JSON.parse(result.stdout) as { state: string; key: string; attempted: number; sends: number; error: string | null;
        children: string[]; child_states: Record<string, string>; rollbacks: number; result: string | null } };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === 9)
        return { code: 9, state: "", key: "", attempted: 0, sends: 0, error: null,
          children: [] as string[], child_states: {} as Record<string, string>, rollbacks: 0, result: null };
      throw error;
    }
  };
}
