/**
 * Outbound target validation for MCP Streamable HTTP.
 *
 * DNS answers are validated before connecting and pinned to the socket lookup
 * callback. Redirects are not followed by the native HTTP client.
 */

import { lookup as dnsLookup } from "node:dns/promises"
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http"
import { request as httpsRequest } from "node:https"
import { isIP } from "node:net"

export interface McpDnsAddress {
  address: string
  family: number
}

export type McpDnsResolver = (hostname: string) => Promise<readonly McpDnsAddress[]>

export interface ResolvedMcpHttpTarget {
  url: URL
  addresses: readonly McpDnsAddress[]
}

export interface McpHttpResponse {
  status: number
  statusText: string
  ok: boolean
  headers: {
    get(name: string): string | null
  }
  text: string
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

const LOCAL_IPV4_NETWORKS: ReadonlyArray<readonly [string, number]> = [
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
]

const ALWAYS_BLOCKED_IPV4_NETWORKS: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]

const LOCAL_IPV6_NETWORKS: ReadonlyArray<readonly [string, number]> = [
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["fc00::", 7],
  ["fe80::", 10],
]

const ALWAYS_BLOCKED_IPV6_NETWORKS: ReadonlyArray<readonly [string, number]> = [
  ["::", 128],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["ff00::", 8],
]

function parseIpv4(address: string): bigint | undefined {
  const parts = address.split(".")
  if (parts.length !== 4) return undefined
  let result = 0n
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const value = Number(part)
    if (value < 0 || value > 255) return undefined
    result = (result << 8n) | BigInt(value)
  }
  return result
}

function parseIpv6(address: string): bigint | undefined {
  let normalized = address.toLowerCase()
  if (normalized.includes(".")) {
    const separator = normalized.lastIndexOf(":")
    if (separator < 0) return undefined
    const ipv4 = parseIpv4(normalized.slice(separator + 1))
    if (ipv4 === undefined) return undefined
    const high = Number((ipv4 >> 16n) & 0xffffn).toString(16)
    const low = Number(ipv4 & 0xffffn).toString(16)
    normalized = normalized.slice(0, separator + 1) + high + ":" + low
  }

  const compression = normalized.indexOf("::")
  let groups: string[]
  if (compression >= 0) {
    const left = normalized.slice(0, compression).split(":").filter(Boolean)
    const right = normalized
      .slice(compression + 2)
      .split(":")
      .filter(Boolean)
    const missing = 8 - left.length - right.length
    if (missing < 1) return undefined
    groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right]
  } else {
    groups = normalized.split(":")
  }
  if (groups.length !== 8) return undefined

  let result = 0n
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined
    result = (result << 16n) | BigInt(parseInt(group, 16))
  }
  return result
}

function matchesIpv4Subnet(address: string, network: string, prefix: number): boolean {
  const ipValue = parseIpv4(address)
  const networkValue = parseIpv4(network)
  if (ipValue === undefined || networkValue === undefined) return false
  const shift = 32n - BigInt(prefix)
  return ipValue >> shift === networkValue >> shift
}

function matchesIpv6Subnet(address: string, network: string, prefix: number): boolean {
  const ipValue = parseIpv6(address)
  const networkValue = parseIpv6(network)
  if (ipValue === undefined || networkValue === undefined) return false
  const shift = 128n - BigInt(prefix)
  return ipValue >> shift === networkValue >> shift
}

function matchesAnySubnet(
  address: string,
  family: number,
  networks: ReadonlyArray<readonly [string, number]>,
): boolean {
  return networks.some(([network, prefix]) =>
    family === 4
      ? matchesIpv4Subnet(address, network, prefix)
      : matchesIpv6Subnet(address, network, prefix),
  )
}

function normalizedHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname
}

function isAlwaysBlockedMcpAddress(address: string, family: number): boolean {
  if (family !== 4 && family !== 6) return true
  return matchesAnySubnet(
    address,
    family,
    family === 4 ? ALWAYS_BLOCKED_IPV4_NETWORKS : ALWAYS_BLOCKED_IPV6_NETWORKS,
  )
}

function isLocalMcpAddress(address: string, family: number): boolean {
  if (family !== 4 && family !== 6) return true
  return matchesAnySubnet(address, family, family === 4 ? LOCAL_IPV4_NETWORKS : LOCAL_IPV6_NETWORKS)
}

export function isRestrictedMcpAddress(address: string, family = isIP(address)): boolean {
  return isAlwaysBlockedMcpAddress(address, family) || isLocalMcpAddress(address, family)
}

/**
 * Resolve and validate the endpoint once per request. All DNS answers are
 * checked; a hostname with both public and private answers is rejected.
 */
export async function resolveMcpHttpTarget(
  rawUrl: string,
  allowPrivateNetwork = false,
  resolver: McpDnsResolver = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true }),
): Promise<ResolvedMcpHttpTarget> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch (error) {
    throw new Error("MCP HTTP endpoint must be a valid absolute URL", { cause: error })
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("MCP HTTP endpoint must use http or https")
  }
  if (url.username || url.password) {
    throw new Error("MCP HTTP endpoint must not contain URL credentials")
  }
  if (url.hash) {
    throw new Error("MCP HTTP endpoint must not contain a fragment")
  }

  const hostname = normalizedHostname(url.hostname)
  const family = isIP(hostname)
  let addresses: readonly McpDnsAddress[]
  if (family !== 0) {
    addresses = [{ address: hostname, family }]
  } else {
    try {
      addresses = await resolver(hostname)
    } catch (error) {
      throw new Error("MCP HTTP endpoint DNS lookup failed for " + hostname, { cause: error })
    }
  }

  if (addresses.length === 0) {
    throw new Error("MCP HTTP endpoint resolved to no addresses")
  }

  for (const entry of addresses) {
    if (entry.family !== 4 && entry.family !== 6) {
      throw new Error("MCP HTTP endpoint resolved to an unsupported address family")
    }
    if (isIP(entry.address) !== entry.family) {
      throw new Error("MCP HTTP endpoint DNS result did not contain a valid IP address")
    }
    if (
      isAlwaysBlockedMcpAddress(entry.address, entry.family) ||
      (!allowPrivateNetwork && isLocalMcpAddress(entry.address, entry.family))
    ) {
      throw new Error(
        "MCP HTTP endpoint resolves to a loopback, private, link-local, or reserved address; " +
          "set allowPrivateNetwork only when access to local networks is intentional",
      )
    }
  }

  return { url, addresses }
}

function createPinnedLookup(
  addresses: readonly McpDnsAddress[],
): NonNullable<RequestOptions["lookup"]> {
  return (hostname, options, callback) => {
    if (options.all) {
      callback(
        null,
        addresses.map((entry) => ({ ...entry })),
      )
      return
    }
    const first = addresses[0]
    if (!first) {
      const error = Object.assign(new Error("MCP HTTP endpoint has no resolved address"), {
        code: "ENOTFOUND",
      })
      callback(error, "", 0)
      return
    }
    callback(null, first.address, first.family)
  }
}

function headerValue(response: IncomingMessage, name: string): string | null {
  const value = response.headers[name.toLowerCase()]
  if (Array.isArray(value)) return value.join(", ")
  return typeof value === "string" ? value : null
}

function responseStatusText(response: IncomingMessage): string {
  return response.statusMessage ?? ""
}

/**
 * POST one MCP JSON-RPC message. Native http(s).request does not follow
 * redirects; the custom lookup pins the connection to the validated DNS result.
 */
export async function requestMcpHttp(
  method: "GET" | "POST",
  rawUrl: string,
  headers: Readonly<Record<string, string>>,
  body: string | undefined,
  signal: AbortSignal,
  allowPrivateNetwork = false,
): Promise<McpHttpResponse> {
  const target = await resolveMcpHttpTarget(rawUrl, allowPrivateNetwork)
  const lookup = createPinnedLookup(target.addresses)
  const requestOptions: RequestOptions = {
    method,
    headers: { ...headers },
    signal,
    agent: false,
    lookup,
  }

  return new Promise<McpHttpResponse>((resolve, reject) => {
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      reject(error)
    }

    const complete = (response: IncomingMessage, text: string): void => {
      if (settled) return
      settled = true
      const status = response.statusCode ?? 0
      resolve({
        status,
        statusText: responseStatusText(response),
        ok: status >= 200 && status < 300,
        headers: { get: (name) => headerValue(response, name) },
        text,
      })
    }

    const onResponse = (response: IncomingMessage): void => {
      let bytes = 0
      let text = ""
      response.setEncoding("utf8")
      response.on("data", (chunk: string) => {
        bytes += Buffer.byteLength(chunk, "utf8")
        if (bytes > MAX_RESPONSE_BYTES) {
          const error = new Error(
            "MCP HTTP response exceeded the " + MAX_RESPONSE_BYTES + "-byte limit",
          )
          response.destroy(error)
          fail(error)
          return
        }
        text += chunk
      })
      response.on("error", fail)
      response.on("end", () => complete(response, text))
    }

    const request =
      target.url.protocol === "https:"
        ? httpsRequest(target.url, requestOptions, onResponse)
        : httpRequest(target.url, requestOptions, onResponse)

    request.on("error", fail)
    request.end(body)
  })
}


/** GET a bounded response from a DNS-validated, IP-pinned HTTP endpoint. */
export function getMcpHttp(
  rawUrl: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
  allowPrivateNetwork = false,
): Promise<McpHttpResponse> {
  return requestMcpHttp("GET", rawUrl, headers, undefined, signal, allowPrivateNetwork)
}

/** POST one MCP JSON-RPC message. */
export function postMcpHttp(
  rawUrl: string,
  headers: Readonly<Record<string, string>>,
  body: string,
  signal: AbortSignal,
  allowPrivateNetwork = false,
): Promise<McpHttpResponse> {
  return requestMcpHttp("POST", rawUrl, headers, body, signal, allowPrivateNetwork)
}
