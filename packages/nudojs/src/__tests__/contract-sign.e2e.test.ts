/**
 * `nudo contract --sign` (P2.6): signs a manifest-declared contract file with an
 * Ed25519 key and prints the manifest signature declaration without mutating
 * package.json.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePackageContractKeyPair } from "@nudojs/service";
import { runCliTsx, writeSrcTsconfig } from "./helpers/run-cli.ts";

const SIGNED = `import { fn, number } from "@nudojs/core";
export const add = fn({ a: number() }, number());
`;

describe("contract signing CLI", () => {
  it("prints a valid Ed25519 signature declaration and rejects invalid combinations", () => {
    const dir = mkdtempSync(join(tmpdir(), "nudo-contract-sign-"));
    writeSrcTsconfig(dir);
    const keys = generatePackageContractKeyPair();
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "sign-cli",
        version: "1.0.0",
        type: "module",
        nudo: {
          contracts: { ".": "./index.nudo.js" },
          contractApiHashes: {
            ".": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
          },
        },
      }),
      "utf-8",
    );
    writeFileSync(join(dir, "index.nudo.js"), SIGNED, "utf-8");
    writeFileSync(join(dir, "release.pem"), keys.privateKey, "utf-8");
    try {
      const signed = runCliTsx(
        [
          "contract",
          "--sign",
          "index.nudo.js",
          "--key-id",
          "acme-2026",
          "--key",
          "release.pem",
          "--json",
        ],
        { cwd: dir },
      );
      expect(signed.status, signed.stderr).toBe(0);
      const doc = JSON.parse(signed.stdout);
      expect(doc.subpath).toBe(".");
      expect(doc.keyId).toBe("acme-2026");
      expect(doc.signature.algorithm).toBe("ed25519");
      expect(doc.signature.keyId).toBe("acme-2026");
      expect(doc.signature.signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
      expect(doc.payloadHash).toMatch(/^sha256:[0-9a-f]{64}$/);

      const missingKey = runCliTsx(
        ["contract", "--sign", "index.nudo.js", "--key-id", "acme-2026", "--json"],
        { cwd: dir },
      );
      expect(missingKey.status).toBe(1);
      expect(JSON.parse(missingKey.stdout).errors[0].code).toBe("nudo:contract-signature");

      const trustedConflict = runCliTsx(
        [
          "contract",
          "--sign",
          "index.nudo.js",
          "--key-id",
          "acme-2026",
          "--key",
          "release.pem",
          "--trusted",
        ],
        { cwd: dir },
      );
      expect(trustedConflict.status).toBe(1);
      expect(trustedConflict.stderr).toContain("--trusted");

      const strayKey = runCliTsx(["contract", "--key-id", "acme-2026", "."], { cwd: dir });
      expect(strayKey.status).toBe(1);
      expect(strayKey.stderr).toContain("--key-id requires --sign");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
