/**
 * Real Docker sandbox integration tests.
 *
 * Run only in the dedicated Linux CI job with MOD_AGENT_DOCKER_INTEGRATION=1.
 * Unit tests keep using deterministic Docker probes; this file verifies the actual
 * daemon, container flags, workspace mount, and network isolation boundary.
 */

import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"

import { selectSandbox } from "../src/sandbox/index.js"
import { PathGuard } from "../src/policy/pathguard.js"
import { createTempWorkspace, settingsWith } from "./helpers.js"

const enabled = process.env.MOD_AGENT_DOCKER_INTEGRATION === "1"

// Keep the integration scenario's inline shell probes readable as authored.
// prettier-ignore
describe.skipIf(!enabled)("sandbox/docker real runtime integration", () => {
  it("isolates filesystem, disables network, and drops Linux capabilities", async () => {
    const workspace = await createTempWorkspace()
    const hostMarker = path.join(
      os.tmpdir(),
      `mod-agent-host-marker-${process.pid}-${Date.now()}`,
    )

    try {
      await fs.writeFile(hostMarker, "host-only-secret", "utf8")
      await fs.writeFile(workspace.abs("workspace-marker.txt"), "workspace-visible", "utf8")

      const selection = await selectSandbox({
        settings: settingsWith({
          sandbox: {
            enabled: true,
            requireIsolation: true,
            image: "node:22-alpine",
          },
        }),
        workspaceRoot: workspace.root,
        assertCwd: (cwd) => new PathGuard({ workspaceRoot: workspace.root }).assertCwd(cwd),
      })

      expect(selection.backend.id).toBe("docker")
      expect(selection.backend.capabilities).toEqual({
        networkIsolation: true,
        filesystemIsolation: true,
      })

      const execute = (script: string) =>
        selection.backend.exec({
          executable: "node",
          args: ["-e", script],
          cwd: workspace.root,
          timeoutMs: 15_000,
          networkProfile: "none",
          reason: "real Docker sandbox integration test",
        })

      const workspaceOwner = await fs.stat(workspace.root)
      const identity = await execute(
        'process.stdout.write(`${process.getuid()}:${process.getgid()}:${process.env.HOME}`)',
      )
      expect(identity.exitCode).toBe(0)
      expect(identity.stdout).toBe(`${workspaceOwner.uid}:${workspaceOwner.gid}:/tmp`)

      const tempWrite = await execute(
        'const fs=require("node:fs");fs.writeFileSync("/tmp/mod-agent-probe","ok");process.stdout.write(fs.readFileSync("/tmp/mod-agent-probe","utf8"))',
      )
      expect(tempWrite.exitCode).toBe(0)
      expect(tempWrite.stdout).toBe("ok")

      const rootWrite = await execute(
        'const lines=require("node:fs").readFileSync("/proc/mounts","utf8").trim().split("\\n");const root=lines.find(line=>line.split(" ")[1]==="/");const tmp=lines.find(line=>line.split(" ")[1]==="/tmp");if(!root||!root.split(" ")[3].split(",").includes("ro")||!tmp||tmp.split(" ")[2]!=="tmpfs")process.exit(1);process.stdout.write("read-only")',
      )
      expect(rootWrite.exitCode).toBe(0)
      expect(rootWrite.stdout).toBe("read-only")

      const workspaceRead = await execute(
        'process.stdout.write(require("node:fs").readFileSync("workspace-marker.txt", "utf8"))',
      )
      expect(
        workspaceRead.exitCode,
        `stdout=${workspaceRead.stdout} stderr=${workspaceRead.stderr}`,
      ).toBe(0)
      expect(workspaceRead.stdout).toBe("workspace-visible")

      const hostPathCheck = [
        'process.stdout.write(String(require("node:fs").existsSync(',
        JSON.stringify(hostMarker),
        ')))',
      ].join("")
      const hostRead = await execute(hostPathCheck)
      expect(hostRead.exitCode).toBe(0)
      expect(hostRead.stdout).toBe("false")

      const networkProbeScript = [
        'const socket = require("node:net").connect(443, "1.1.1.1")',
        'socket.on("connect", () => process.exit(0)).on("error", () => process.exit(42))',
        "setTimeout(() => process.exit(43), 3000)",
      ].join("; ")
      const networkProbe = await execute(networkProbeScript)
      expect(networkProbe.exitCode).toBe(42)

      const hardeningScript = [
        'const s=require("node:fs").readFileSync("/proc/self/status","utf8")',
        'const cap=s.match(/^CapEff:\\s*(\\S+)/m)?.[1]',
        'const nnp=s.match(/^NoNewPrivs:\\s*(\\d+)/m)?.[1]',
        "process.stdout.write(JSON.stringify({cap,nnp}))",
      ].join("; ")
      const hardening = await execute(hardeningScript)
      expect(hardening.exitCode).toBe(0)
      expect(JSON.parse(hardening.stdout)).toMatchObject({
        cap: "0000000000000000",
        nnp: "1",
      })
    } finally {
      await fs.rm(hostMarker, { force: true })
      await workspace.cleanup()
    }
  })
})
