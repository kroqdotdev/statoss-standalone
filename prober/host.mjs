// What the machine underneath is doing. Plain JavaScript because it runs in
// two places: inside the app for the server it is on, and on each prober,
// which reports it with every poll. Linux is read from /proc and the cgroup
// files so a container reports its own limits next to the host's figures;
// anything else falls back to what Node's os module knows.

import { readFileSync, statfsSync } from "node:fs";
import os from "node:os";

/**
 * @typedef {object} HostStats
 * @property {string} hostname
 * @property {string} platform
 * @property {string} arch
 * @property {string} nodeVersion
 * @property {number} cpus
 * @property {string} cpuModel
 * @property {number | null} cpuBusy Share of all cores in use since the last sample, 0 to 1. Null on the first sample.
 * @property {number[]} load 1, 5 and 15 minute load averages.
 * @property {number} memTotal Bytes.
 * @property {number} memAvailable Bytes the kernel could hand out without swapping.
 * @property {number} swapTotal
 * @property {number} swapUsed
 * @property {number} uptimeSeconds The machine's.
 * @property {{ total: number, free: number } | null} disk The filesystem holding `dir`.
 * @property {{ memory: number, memoryMax: number | null, cpuBusy: number | null } | null} container Cgroup v2 figures when running in one.
 * @property {{ rss: number, heapUsed: number, uptimeSeconds: number }} process This Node process.
 */

/** @param {string} path */
function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Cumulative busy and total CPU time, in arbitrary units. */
function cpuTimes() {
  const stat = readText("/proc/stat");
  if (stat) {
    const line = stat.split("\n").find((l) => l.startsWith("cpu "));
    if (line) {
      const parts = line.trim().split(/\s+/).slice(1).map(Number);
      const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
      const total = parts.reduce((a, b) => a + b, 0);
      return { busy: total - idle, total };
    }
  }
  let busy = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    busy += t.user + t.nice + t.sys + t.irq;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { busy, total };
}

/** Cgroup v2 CPU time used by this container, in microseconds. */
function containerCpuUsec() {
  const stat = readText("/sys/fs/cgroup/cpu.stat");
  if (!stat) return null;
  const m = /usage_usec (\d+)/.exec(stat);
  return m ? Number(m[1]) : null;
}

/**
 * Two readings of the counters make a rate. The first call after start has
 * nothing to compare with and reports null; every later call compares with
 * the previous one, so a page that reads this once a minute sees the last
 * minute.
 */
let last = {
  at: 0,
  cpu: /** @type {{ busy: number, total: number } | null} */ (null),
  containerUsec: /** @type {number | null} */ (null),
  cpuBusy: /** @type {number | null} */ (null),
  containerBusy: /** @type {number | null} */ (null),
};

/** Reads the counters and updates the rates, unless read within the last second. */
function sample() {
  const now = Date.now();
  if (now - last.at < 1000) return;
  const cpu = cpuTimes();
  const containerUsec = containerCpuUsec();
  if (last.cpu && cpu.total > last.cpu.total)
    last.cpuBusy = (cpu.busy - last.cpu.busy) / (cpu.total - last.cpu.total);
  if (
    containerUsec !== null &&
    last.containerUsec !== null &&
    last.at > 0 &&
    now > last.at
  ) {
    const elapsedUsec = (now - last.at) * 1000 * os.availableParallelism();
    last.containerBusy = Math.min(
      1,
      (containerUsec - last.containerUsec) / elapsedUsec,
    );
  }
  last = { ...last, at: now, cpu, containerUsec };
}

/** Takes the first CPU sample, so the first real reading has something to compare with. */
export function primeHostStats() {
  sample();
}

/** @param {string} text */
function meminfo(text) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const line of text.split("\n")) {
    const m = /^(\w+):\s+(\d+)/.exec(line);
    if (m) out[m[1]] = Number(m[2]) * 1024;
  }
  return out;
}

/**
 * @param {string} dir A path on the filesystem whose free space matters, usually where the database lives.
 * @returns {Promise<HostStats>}
 */
export async function hostStats(dir) {
  sample();
  const mem = readText("/proc/meminfo");
  const info = mem ? meminfo(mem) : null;
  const memTotal = info?.MemTotal ?? os.totalmem();
  const memAvailable = info?.MemAvailable ?? os.freemem();
  const swapTotal = info?.SwapTotal ?? 0;
  const swapUsed = info ? (info.SwapTotal ?? 0) - (info.SwapFree ?? 0) : 0;
  let disk = null;
  // Synchronous, a single system call: the promise version waits for a
  // thread in libuv's pool, which slow lookups can fill, and the prober's
  // next poll waits on this.
  try {
    const fs = statfsSync(dir);
    disk = { total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize };
  } catch {
    disk = null;
  }
  const cgMemory = readText("/sys/fs/cgroup/memory.current");
  const cgMax = readText("/sys/fs/cgroup/memory.max");
  const container =
    cgMemory !== null
      ? {
          memory: Number(cgMemory.trim()),
          memoryMax:
            cgMax === null || cgMax.trim() === "max"
              ? null
              : Number(cgMax.trim()),
          cpuBusy: last.containerBusy,
        }
      : null;
  const usage = process.memoryUsage();
  return {
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    nodeVersion: process.version,
    cpus: os.availableParallelism(),
    cpuModel: os.cpus()[0]?.model?.trim() ?? "",
    cpuBusy: last.cpuBusy,
    load: os.loadavg(),
    memTotal,
    memAvailable,
    swapTotal,
    swapUsed,
    uptimeSeconds: os.uptime(),
    disk,
    container,
    process: {
      rss: usage.rss,
      heapUsed: usage.heapUsed,
      uptimeSeconds: process.uptime(),
    },
  };
}
