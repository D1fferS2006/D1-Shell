/* D1-Shell system info — the data half (feature #9, 2026-11-02; all choices can change).
 *
 * Reads CPU temperature, CPU load, RAM, swap, disk free and uptime from /proc,
 * /sys and one filesystem query. Deliberately imports nothing from
 * resource:///org/gnome/shell/, so it runs under plain `gjs` against the real
 * machine (tests/sysinfo/test_sysinfodata.js).
 *
 * Every read is asynchronous (GIO's thread pool), so a slow file can never
 * freeze the desktop. Each value fails on its own: a missing sensor gives
 * `null` for that value and the rest still arrive.
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/* Warning levels, chosen 2026-11-02 (can change). Ryzen 5 2600's limit is 95 °C. */
export const LIMITS = {
    tempWarn: 75, tempHot: 85,     // °C
    ramWarn: 0.85, ramHot: 0.95,   // share of RAM in use
    diskWarn: 0.15, diskHot: 0.05, // share of the disk still free
};

const GIB = 1024 ** 3;
/* Sensor drivers in order of preference; temp1 is the CPU package on both. */
const SENSORS = ['k10temp', 'zenpower', 'coretemp'];

export function tempLevel(c) {
    if (c === null || c === undefined) return '';
    return c >= LIMITS.tempHot ? 'hot' : c >= LIMITS.tempWarn ? 'warn' : '';
}

export function ramLevel(used, total) {
    if (!total) return '';
    const r = used / total;
    return r >= LIMITS.ramHot ? 'hot' : r >= LIMITS.ramWarn ? 'warn' : '';
}

export function diskLevel(free, size) {
    if (!size) return '';
    const r = free / size;
    return r < LIMITS.diskHot ? 'hot' : r < LIMITS.diskWarn ? 'warn' : '';
}

/* Bytes → "4.7" / "160" (GiB, as `df -h` and `free -h` show them). */
export function fmtGiB(bytes) {
    if (bytes === null || bytes === undefined) return '—';
    const g = bytes / GIB;
    return g >= 99.95 ? `${Math.round(g)}` : g.toFixed(1);   // never "100.0"
}

/* 11520 → "3 h 12 m"; under an hour "12 m"; a day or more "2 d 4 h". */
export function fmtUptime(sec) {
    if (!Number.isFinite(sec)) return '';
    const m = Math.floor(sec / 60) % 60, h = Math.floor(sec / 3600) % 24, d = Math.floor(sec / 86400);
    if (d > 0) return `${d} d ${h} h`;
    if (h > 0) return `${h} h ${m} m`;
    return `${m} m`;
}

/* /proc/meminfo → bytes. MemAvailable is what `free` calls "available". */
export function parseMeminfo(text) {
    const kb = name => {
        const m = text.match(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm'));
        return m ? Number(m[1]) * 1024 : null;
    };
    const total = kb('MemTotal'), avail = kb('MemAvailable');
    const swapTotal = kb('SwapTotal'), swapFree = kb('SwapFree');
    return {
        ram: total === null || avail === null ? null : {used: total - avail, total},
        swap: swapTotal === null || swapFree === null ? null : {used: swapTotal - swapFree, total: swapTotal},
    };
}

/* /proc/stat → the all-CPU counters, plus how many threads there are. */
export function parseStat(text) {
    const line = text.match(/^cpu\s+(.+)$/m);
    if (!line) return null;
    /* user nice system idle iowait irq softirq steal — guest is already inside user */
    const f = line[1].trim().split(/\s+/).slice(0, 8).map(Number);
    if (f.length < 4 || f.some(n => !Number.isFinite(n))) return null;
    const idle = f[3] + (f[4] ?? 0);
    const total = f.reduce((a, b) => a + b, 0);
    const threads = (text.match(/^cpu\d+\s/gm) ?? []).length;
    return {idle, total, threads};
}

/* Two /proc/stat samples → busy %, 0–100, or null on the first sample. */
export function cpuPercent(prev, cur) {
    if (!prev || !cur) return null;
    const dt = cur.total - prev.total;
    if (dt <= 0) return null;
    const busy = dt - (cur.idle - prev.idle);
    return Math.max(0, Math.min(100, Math.round(busy / dt * 100)));
}

/* "AMD Ryzen 5 2600 Six-Core Processor" → "Ryzen 5 2600". */
export function shortCpuName(model) {
    if (!model) return '';
    return model
        .replace(/\(R\)|\(TM\)/g, '')
        .replace(/^\s*(AMD|Intel)\s+/, '')
        .replace(/\s+(\S+-Core\s+)?Processor\s*$/, '')
        .replace(/\s+CPU\s+@.*$/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function readText(path) {
    return new Promise(resolve => {
        try {
            Gio.File.new_for_path(path).load_contents_async(null, (f, res) => {
                try {
                    const [, bytes] = f.load_contents_finish(res);
                    resolve(new TextDecoder().decode(bytes));
                } catch {
                    resolve(null);
                }
            });
        } catch {
            resolve(null);
        }
    });
}

function queryDisk(path) {
    return new Promise(resolve => {
        try {
            Gio.File.new_for_path(path).query_filesystem_info_async(
                'filesystem::size,filesystem::free', GLib.PRIORITY_DEFAULT, null, (f, res) => {
                    try {
                        const info = f.query_filesystem_info_finish(res);
                        const size = info.get_attribute_uint64('filesystem::size');
                        const free = info.get_attribute_uint64('filesystem::free');
                        resolve(size > 0 ? {free, size} : null);
                    } catch {
                        resolve(null);
                    }
                });
        } catch {
            resolve(null);
        }
    });
}

export class SysReader {
    /* hwmonRoot and diskPath are only changed by the tests. */
    constructor({hwmonRoot = '/sys/class/hwmon', diskPath = '/'} = {}) {
        this._hwmonRoot = hwmonRoot;
        this._diskPath = diskPath;
        this._tempPath = undefined;   // undefined = not looked for yet, null = none found
        this._prevStat = null;
        this._disk = null;
        this.cpuName = '';
        this.threads = 0;
    }

    /* Finds the CPU sensor BY NAME — the hwmonN number can change between boots. */
    async _findSensor() {
        const found = [];
        try {
            const dir = Gio.File.new_for_path(this._hwmonRoot);
            const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = en.next_file(null)) !== null)
                found.push(info.get_name());
            en.close(null);
        } catch {
            return null;
        }
        const names = await Promise.all(found.map(n => readText(`${this._hwmonRoot}/${n}/name`)));
        for (const want of SENSORS) {
            const i = names.findIndex(t => t?.trim() === want);
            if (i >= 0) return `${this._hwmonRoot}/${found[i]}/temp1_input`;
        }
        return null;
    }

    async _readTemp() {
        if (this._tempPath === undefined) {
            this._tempPath = await this._findSensor();
            if (this._tempPath === null)
                console.warn('D1-Shell sysinfo: no CPU temperature sensor found');
        }
        if (!this._tempPath) return null;
        const t = await readText(this._tempPath);
        const milli = Number(t?.trim());
        return t !== null && Number.isFinite(milli) ? Math.round(milli / 1000) : null;
    }

    async _readCpuName() {
        const t = await readText('/proc/cpuinfo');
        return shortCpuName(t?.match(/^model name\s*:\s*(.+)$/m)?.[1] ?? '');
    }

    /* One snapshot. `disk: true` re-queries the filesystem; otherwise the last
     * disk reading is reused (it barely moves, so it is read once a minute). */
    async sample({disk = false} = {}) {
        const [temp, stat, mem, up, d, name] = await Promise.all([
            this._readTemp(),
            readText('/proc/stat'),
            readText('/proc/meminfo'),
            readText('/proc/uptime'),
            disk || !this._disk ? queryDisk(this._diskPath) : Promise.resolve(this._disk),
            this.cpuName ? Promise.resolve(this.cpuName) : this._readCpuName(),
        ]);
        this.cpuName = name;
        if (d) this._disk = d;

        const cur = stat ? parseStat(stat) : null;
        const cpu = cpuPercent(this._prevStat, cur);
        if (cur) {
            this._prevStat = cur;
            this.threads = cur.threads;
        }
        const m = mem ? parseMeminfo(mem) : {ram: null, swap: null};
        const uptime = up ? Number(up.split(' ')[0]) : NaN;

        return {temp, cpu, ram: m.ram, swap: m.swap, disk: this._disk, uptime,
            threads: this.threads, cpuName: this.cpuName};
    }
}
