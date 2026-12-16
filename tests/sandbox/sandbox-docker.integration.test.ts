/**
 * Real Docker sandbox integration tests.
 *
 * Run only in the dedicated Linux CI job with MOD_AGENT_DOCKER_INTEGRATION=1.
 * Unit tests keep using deterministic Docker probes; this file verifies the actual
 * daemon, container flags, workspace mount, and network isolation boundary.
 */

import { promises as fs } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { SANDBOX_CONTAINER_PREFIX, selectSandbox } from '../../src/sandbox/index'
import { PathGuard } from '../../src/policy/pathguard'
import { createTempWorkspace, settingsWith } from '../helpers'

const enabled = process.env.MOD_AGENT_DOCKER_INTEGRATION === '1'
const execFileAsync = promisify(execFile)

/** 按前缀列出本进程起的沙箱容器 id。 */
async function sandboxContainers(): Promise<string[]> {
  const { stdout } = await execFileAsync('docker', [
    'ps',
    '-q',
    '--filter',
    `name=${SANDBOX_CONTAINER_PREFIX}`,
  ])
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return predicate()
}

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
            // 显式设上限：默认值也能断言，但固定值让「容器里真的生效了没有」可复现
            cpus: 0.5,
            memory: "512m",
            pidsLimit: 128,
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

      // 自述五项必须与 exec 拼的 argv 同源，否则 doctor 会展示一个假配置
      const workspaceOwner = await fs.stat(workspace.root)
      const facts = await selection.backend.describeIsolation?.()
      expect(facts).toMatchObject({
        backend: "docker",
        image: "node:22-alpine",
        network: "none",
        limits: { cpus: 0.5, memory: "512m", pids: 128 },
      })
      // 挂载源按守护进程映射（Windows + WSL 是 /mnt/c/…），目标固定为 /workspace
      expect(facts?.mount).toMatch(/:\/workspace:rw$/u)
      /**
       * 容器用户必须与「真正决定 argv 的那份属主」一致：win32 拿不到 uid，
       * 宿主以 root 跑时属主就是 0（`--user 0:0` 等于没降权）。两种都不是 uid 映射，
       * 事实里必须照实报成 root，否则 doctor 的降权警告会漏报。
       */
      expect(facts?.containerUser).toEqual(
        process.platform === "win32"
          ? { kind: "root", reason: "no-uid-mapping" }
          : workspaceOwner.uid === 0
            ? { kind: "root", reason: "workspace-owned-by-root" }
            : { kind: "uid", uid: workspaceOwner.uid, gid: workspaceOwner.gid },
      )

      const execute = (script: string) =>
        selection.backend.exec({
          executable: "node",
          args: ["-e", script],
          cwd: workspace.root,
          timeoutMs: 15_000,
          networkProfile: "none",
          reason: "real Docker sandbox integration test",
        })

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

      /**
       * `--memory` / `--cpus` / `--pids-limit` 写进 argv 不等于容器里生效：
       * 只断言参数，Docker 版本或 cgroup 模式变化时上限可能静默落空。
       * 这里读容器内 cgroup 的实际限额；v2 优先，老内核回退 v1 路径。
       */
      const cgroupScript = [
        'const fs=require("node:fs")',
        'const read=(p)=>fs.existsSync(p)?fs.readFileSync(p,"utf8").trim():null',
        'process.stdout.write(JSON.stringify({v2:{memory:read("/sys/fs/cgroup/memory.max"),cpu:read("/sys/fs/cgroup/cpu.max"),pids:read("/sys/fs/cgroup/pids.max")},v1:{memory:read("/sys/fs/cgroup/memory/memory.limit_in_bytes"),quota:read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us"),period:read("/sys/fs/cgroup/cpu/cpu.cfs_period_us"),pids:read("/sys/fs/cgroup/pids/pids.max")}}))',
      ].join("; ")
      const cgroup = await execute(cgroupScript)
      expect(cgroup.exitCode, `stdout=${cgroup.stdout} stderr=${cgroup.stderr}`).toBe(0)
      const limits = JSON.parse(cgroup.stdout) as {
        v2: { memory: string | null; cpu: string | null; pids: string | null }
        v1: {
          memory: string | null
          quota: string | null
          period: string | null
          pids: string | null
        }
      }
      if (limits.v2.memory !== null) {
        expect(limits.v2.memory).toBe("536870912")
        expect(limits.v2.cpu).toBe("50000 100000")
        expect(limits.v2.pids).toBe("128")
      } else {
        expect(limits.v1.memory).toBe("536870912")
        expect(limits.v1.quota).toBe("50000")
        expect(limits.v1.period).toBe("100000")
        expect(limits.v1.pids).toBe("128")
      }
    } finally {
      await fs.rm(hostMarker, { force: true })
      await workspace.cleanup()
    }
  })

  it("cancelling a command removes the container instead of orphaning it", async () => {
    const workspace = await createTempWorkspace()

    try {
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

      const controller = new AbortController()
      const running = selection.backend.exec(
        {
          executable: "node",
          args: ["-e", "setInterval(() => {}, 1000)"],
          cwd: workspace.root,
          timeoutMs: 60_000,
          networkProfile: "none",
          reason: "container cleanup integration test",
        },
        controller.signal,
      )

      // 先确认容器真的起来了，否则这条测试会在"根本没启动"的情况下通过
      const started = await waitFor(async () => (await sandboxContainers()).length > 0, 15_000)
      expect(started, "sandbox container never appeared in docker ps").toBe(true)

      controller.abort()
      const cancelled = await running
      expect(cancelled.cancelled).toBe(true)

      // rm -f 是 await 过的，正常不需要轮询；留一点余量给 daemon 回收
      const cleaned = await waitFor(async () => (await sandboxContainers()).length === 0, 10_000)
      expect(cleaned, `orphaned containers: ${(await sandboxContainers()).join(",")}`).toBe(true)
    } finally {
      await workspace.cleanup()
    }
  })
})
