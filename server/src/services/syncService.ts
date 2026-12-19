import * as cheerio from 'cheerio';
import fs from 'fs';
import path from 'path';
import prisma from '../lib/prisma';
import { emitToAll } from '../lib/socket';

interface RemoteTechnician {
  id: number;
  chan: string;
  emp_code: string;
  timer_status: string;
  timer_end_at: number;
  is_signed_in: number;
  is_field_work: number;
  field_work_status: string;
  media: { id: number; post_id: number; file_path: string; file_type: string }[];
}

const serverRoot = path.join(__dirname, '..', '..');

let syncInterval: NodeJS.Timeout | null = null;
let nextSyncAt: Date | null = null;
let isSyncing = false;
let lastSyncAt: Date | null = null;
let lastSyncCount = 0;
let lastCleanupDate: string | null = null;
let lastAttemptAt: Date | null = null;
let lastError: string | null = null;
let currentRun = 0;
let syncStartedAt = 0;

const FETCH_TIMEOUT_MS = Number(process.env.SYNC_FETCH_TIMEOUT_MS || 30000); // one page request
const MEDIA_TIMEOUT_MS = Number(process.env.SYNC_MEDIA_TIMEOUT_MS || 60000); // one photo/video download
const STALE_SYNC_MS = 20 * 60 * 1000; // a sync "in progress" for longer than this is treated as stuck
const MAX_PAGES = 50;

/** fetch that can never hang: the signal also covers reading the response body. */
function fetchWithTimeout(url: string, init: any, ms: number) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
}

export function getSyncStatus() {
  return {
    isRunning: syncInterval !== null,
    isSyncing,
    lastSyncAt,
    lastAttemptAt,
    lastError,
    lastCleanupDate,
    technicianCount: lastSyncCount,
    syncUrl: process.env.SYNC_URL || 'https://tt.021.lol',
    schedule: describeSchedule(),
    nextSyncAt,
  };
}

export async function syncNow(): Promise<{ success: boolean; count: number; error?: string }> {
  if (isSyncing) {
    if (Date.now() - syncStartedAt < STALE_SYNC_MS) return { success: false, count: 0, error: 'Sync already in progress' };
    console.warn('Previous sync has been running for over 20 minutes and looks stuck; starting a new one');
  }

  const runId = ++currentRun;
  isSyncing = true;
  syncStartedAt = Date.now();
  lastAttemptAt = new Date();
  try {
    const baseUrl = process.env.SYNC_URL || 'https://tt.021.lol';
    const technicians = await fetchAndParse(baseUrl);
    if (!technicians || technicians.length === 0) throw new Error('No technicians fetched; keeping existing data');

    const today = new Date().toISOString().slice(0, 10);
    if (lastCleanupDate !== today) {
      console.log(`Daily cleanup: ${today}`);

      const allMedia = await prisma.media.findMany();
      for (const m of allMedia) {
        const fullPath = path.join(serverRoot, m.filePath);
        try { if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath); } catch {}
      }
      await prisma.media.deleteMany();

      const deletedTechs = await prisma.technician.deleteMany({ where: { externalId: { not: null } } });
      console.log(`Daily cleanup: deleted ${deletedTechs.count} stale technicians`);

      const deletedTimers = await prisma.timer.deleteMany({
        where: { technician: { externalId: { not: null } } }
      });
      console.log(`Daily cleanup: deleted ${deletedTimers.count} stale timers`);

      lastCleanupDate = today;
      emitToAll('sync:cleaned', { date: today, deletedTechs: deletedTechs.count });
    }

    let count = 0;
    let skippedActiveCount = 0;
    const seenExternalIds = new Set<number>();

    for (const remote of technicians) {
      seenExternalIds.add(remote.id);

      const zone = mapZone(remote.chan);
      const status = mapStatus(remote.timer_status, remote.timer_end_at);
      const workingToday = remote.is_signed_in === 1;
      const fieldWork = remote.is_field_work === 1;

      let timerRunning = false;
      let remainingSeconds = 0;
      if (remote.timer_status === '服务中' && remote.timer_end_at > Math.floor(Date.now() / 1000)) {
        timerRunning = true;
        remainingSeconds = remote.timer_end_at - Math.floor(Date.now() / 1000);
      }

      const existing = await prisma.technician.findUnique({
        where: { externalId: remote.id },
        include: { timer: true },
      });

      if (existing && hasProtectedLocalTimer(existing)) {
        if (remote.media && remote.media.length > 0) {
          await syncMedia(existing.id, remote, baseUrl);
        }
        skippedActiveCount++;
        count++;
        continue;
      }

      let tech;
      if (existing) {
        tech = await prisma.technician.update({
          where: { id: existing.id },
          data: {
            name: remote.emp_code,
            zone,
            fieldWork,
            status,
            workingToday,
            syncedAt: new Date(),
          },
        });

        if (timerRunning) {
          await prisma.timer.upsert({
            where: { technicianId: tech.id },
            create: { technicianId: tech.id, remainingSeconds, isRunning: true },
            update: { remainingSeconds, isRunning: true },
          });
        } else {
          await prisma.timer.upsert({
            where: { technicianId: tech.id },
            create: { technicianId: tech.id, remainingSeconds: 0, isRunning: false },
            update: { remainingSeconds: 0, isRunning: false },
          });
        }
      } else {
        tech = await prisma.technician.create({
          data: {
            name: remote.emp_code,
            zone,
            fieldWork,
            status,
            workingToday,
            externalId: remote.id,
            syncedAt: new Date(),
          },
        });

        await prisma.timer.create({
          data: { technicianId: tech.id, remainingSeconds, isRunning: timerRunning },
        });
      }

      if (remote.media && remote.media.length > 0) {
        await syncMedia(tech.id, remote, baseUrl);
      }

      count++;
    }

    const syncedTechs = await prisma.technician.findMany({
      where: { externalId: { not: null } },
      include: { media: true, timer: true },
    });

    for (const tech of syncedTechs) {
      if (!seenExternalIds.has(tech.externalId!)) {
        if (hasProtectedLocalTimer(tech)) {
          continue;
        }

        await prisma.technician.update({
          where: { id: tech.id },
          data: { workingToday: false, status: 'Off Duty', syncedAt: new Date() },
        });
        await prisma.timer.upsert({
          where: { technicianId: tech.id },
          create: { technicianId: tech.id, remainingSeconds: 0, isRunning: false },
          update: { remainingSeconds: 0, isRunning: false },
        });
        const updatedTech = await prisma.technician.findUnique({
          where: { id: tech.id },
          include: { media: true, timer: true },
        });
        emitToAll('technician:updated', updatedTech);
      }
    }

    const allTechs = await prisma.technician.findMany({
      include: { media: true, timer: true },
      orderBy: { createdAt: 'desc' },
    });
    emitToAll('sync:completed', { count, total: allTechs.length, skippedActiveCount });

    lastSyncAt = new Date();
    lastSyncCount = count;
    lastError = null;
    return { success: true, count };
  } catch (error: any) {
    lastError = error?.message || String(error);
    console.error('Sync error:', lastError);
    return { success: false, count: 0, error: lastError || undefined };
  } finally {
    if (runId === currentRun) isSyncing = false; // an old stuck run must not clear a newer run's flag
  }
}

async function fetchAndParse(baseUrl: string): Promise<RemoteTechnician[] | null> {
  try {
    const results: RemoteTechnician[] = [];
    let page = 1;
    let hasMore = true;
    const seen = new Set<number>();

    while (hasMore && page <= MAX_PAGES) {
      const res = await fetchWithTimeout(`${baseUrl}/?chan=ALL&page=${page}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept': 'text/html,application/xhtml+xml',
        },
      }, FETCH_TIMEOUT_MS);
      if (!res.ok) throw new Error(`Remote returned HTTP ${res.status} for page ${page} (${baseUrl})`);

      const html = await res.text();
      const $ = cheerio.load(html);
      let pageCount = 0;

      $('[onclick]').each((_: number, el: any) => {
        const onclick = $(el).attr('onclick');
        if (!onclick || !onclick.includes('showDetail(')) return;

        const match = onclick.match(/showDetail\((\{.*\})\)/);
        if (!match) return;

        try {
          const decoded = match[1]
            .replace(/"/g, '"')
            .replace(/&/g, '&')
            .replace(/</g, '<')
            .replace(/>/g, '>')
            .replace(/'/g, "'")
            .replace(/\\\//g, '/');

          const data = JSON.parse(decoded) as RemoteTechnician;
          if (data.emp_code && data.chan && !seen.has(data.id)) {
            seen.add(data.id);
            results.push(data);
            pageCount++;
          }
        } catch {}
      });

      if (pageCount === 0) hasMore = false;
      else page++;
    }

    if (results.length === 0) {
      throw new Error('Remote page contained no technicians (blocked, challenge page or empty); existing data kept');
    }
    return results;
  } catch (error: any) {
    const reason = error?.name === 'TimeoutError' ? `request timed out after ${FETCH_TIMEOUT_MS}ms` : error?.message;
    console.error('Fetch error:', reason);
    throw new Error(reason);
  }
}

async function syncMedia(techId: number, remote: RemoteTechnician, baseUrl: string) {
  const syncedDir = path.join(serverRoot, 'uploads', 'synced');
  if (!fs.existsSync(syncedDir)) fs.mkdirSync(syncedDir, { recursive: true });

  const existingMedia = await prisma.media.findMany({ where: { technicianId: techId } });
  const existingByFileName = new Map(existingMedia.map((m: { fileName: string }) => [m.fileName, m]));

  for (let i = 0; i < remote.media.length; i++) {
    const m = remote.media[i];
    const remotePath = m.file_path.replace(/\\\//g, '/');
    const fileName = `${remote.emp_code}_${path.basename(remotePath)}`;
    const localPath = path.join(syncedDir, fileName);
    const alreadyInDb = existingByFileName.has(fileName);

    if (alreadyInDb && fs.existsSync(localPath)) continue;

    try {
      const fileUrl = `${baseUrl}/${remotePath}`;
      const response = await fetchWithTimeout(fileUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      }, MEDIA_TIMEOUT_MS);
      if (!response.ok) continue;

      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('text/html')) continue;

      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length === 0) continue;
      fs.writeFileSync(localPath, buffer);

      if (alreadyInDb) continue;

      const type = m.file_type === 'video' ? 'video' : 'photo';
      await prisma.media.create({
        data: {
          technicianId: techId,
          type,
          filePath: `/uploads/synced/${fileName}`,
          fileName,
          displayOrder: i,
        },
      });
    } catch {}
  }
}

function mapZone(chan: string): string {
  const zoneMap: Record<string, string> = { A: 'A', S: 'S', T: 'T', M: 'M', FIELD: 'S' };
  return zoneMap[chan] || 'S';
}

function mapStatus(timerStatus: string, timerEndAt: number): string {
  const now = Math.floor(Date.now() / 1000);
  if (timerStatus === '服务中' && timerEndAt > now) return 'Busy';
  if (timerStatus === '排房中') return 'Busy';
  return 'Available';
}

function scheduleConfig() {
  const [hRaw, mRaw] = (process.env.SYNC_AT || '18:00').split(':').map(Number);
  const offsetRaw = Number(process.env.SYNC_UTC_OFFSET_HOURS || 8); // 8 = Malaysia (UTC+8, no daylight saving)
  return {
    hour: Number.isFinite(hRaw) ? hRaw : 18,
    minute: Number.isFinite(mRaw) ? mRaw : 0,
    offset: Number.isFinite(offsetRaw) ? offsetRaw : 8,
  };
}

function describeSchedule() {
  const { hour, minute, offset } = scheduleConfig();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `daily ${pad(hour)}:${pad(minute)} (UTC${offset >= 0 ? '+' : ''}${offset})`;
}

/** Milliseconds until the next wall-clock hh:mm in the configured UTC offset. Independent of the server's own time zone. */
function msUntilNextRun(now: Date = new Date()): number {
  const { hour, minute, offset } = scheduleConfig();
  const hourMs = 3600 * 1000;
  const local = new Date(now.getTime() + offset * hourMs); // read with getUTC* = wall clock in the target zone
  let target = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute, 0) - offset * hourMs;
  if (target - now.getTime() < 1000) target += 24 * hourMs; // already passed (or timer fired a hair early): use tomorrow
  return target - now.getTime();
}

function scheduleNextSync() {
  const delay = msUntilNextRun();
  nextSyncAt = new Date(Date.now() + delay);
  console.log(`Next sync: ${nextSyncAt.toISOString()} (${describeSchedule()})`);
  syncInterval = setTimeout(() => {
    scheduleNextSync(); // arm the next day's run first, so a slow or failing sync can never stop the schedule
    syncNow().catch((error: any) => console.error('Scheduled sync error:', error?.message));
  }, delay);
}

export function startSync() {
  if (syncInterval) return;
  console.log(`Starting sync service (${describeSchedule()})`);
  // A restart no longer re-imports everything by default; set SYNC_ON_START=true for a sync at boot.
  if (process.env.SYNC_ON_START === 'true') syncNow();
  scheduleNextSync();
}

export function stopSync() {
  if (syncInterval) {
    clearTimeout(syncInterval);
    syncInterval = null;
    nextSyncAt = null;
    console.log('Sync service stopped');
  }
}

function hasProtectedLocalTimer(tech: { status: string; timer?: { remainingSeconds: number } | null }) {
  return tech.status === 'Busy' && Boolean(tech.timer && tech.timer.remainingSeconds > 0);
}
