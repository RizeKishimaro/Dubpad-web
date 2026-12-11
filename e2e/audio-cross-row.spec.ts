import { expect, test, type Page, type Route } from "@playwright/test";

function makePcmWav(sampleRate: number, frames: number) {
  const bytes = Buffer.alloc(44 + frames * 2);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVE", 8);
  bytes.write("fmt ", 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(frames * 2, 40);
  for (let frame = 0; frame < frames; frame++) {
    bytes.writeInt16LE(frame === 0 ? 1000 : 0, 44 + frame * 2);
  }
  return bytes;
}

function installDelayedParts(page: Page, slowPartDelayMs: number) {
  const hits = new Map<string, number>();
  const handler = async (route: Route) => {
    const url = new URL(route.request().url());
    const key = url.pathname;
    hits.set(key, (hits.get(key) ?? 0) + 1);
    const part = Number(url.pathname.match(/part-(\d+)\.wav$/)?.[1] ?? "0");
    if (part > 0) await new Promise((resolve) => setTimeout(resolve, slowPartDelayMs));
    const rate = Number(url.searchParams.get("rate") ?? "48000");
    const frames = Number(url.searchParams.get("frames") ?? "4800");
    await route.fulfill({
      status: 200,
      contentType: "audio/wav",
      body: makePcmWav(rate, frames),
    });
  };
  return {
    hits,
    arm: () => page.route("**/e2e-audio/**/part-*.wav*", handler),
  };
}

test.describe("cross-row remote clip start", () => {
  test("a second stem starts from its audible part while unrelated parts stay slow", async ({ page }) => {
    const parts = installDelayedParts(page, 8_000);
    await page.addInitScript(() => {
      class SilentObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() { return []; }
      }
      window.IntersectionObserver = SilentObserver as unknown as typeof IntersectionObserver;
    });
    await parts.arm();
    await page.goto("/?e2e=1");
    await page.waitForFunction(() => !!window.__SONICLAB_E2E__);
    const ids = await page.evaluate(() => window.__SONICLAB_E2E__!.installRemoteMultipartProject!(6, 144_000));
    const drums = ids.find((id) => id.startsWith("drums:"))!;
    const vocals = ids.find((id) => id.startsWith("vocals:"))!;

    const startedAt = Date.now();
    await page.evaluate(async ([first, second]) => {
      await window.__SONICLAB_E2E__!.playClip(first);
      await window.__SONICLAB_E2E__!.playClip(second);
    }, [drums, vocals] as const);
    const elapsed = Date.now() - startedAt;

    const snapshot = await page.evaluate(() => window.__SONICLAB_E2E__!.snapshot());
    expect(snapshot.audioDiagnostics?.activeSourceCount).toBe(2);
    expect(elapsed).toBeLessThan(4_000);
    expect(snapshot.audioDiagnostics?.playbackStart?.requestToSourceStartMs).toBeLessThan(4_000);
    const schedules = snapshot.audioDiagnostics?.activeSchedules ?? [];
    expect(schedules.map((item) => item.stem).sort()).toEqual(["drums", "vocals"]);
    expect(schedules.every((item) => item.sourceOffsetSamples === 0)).toBe(true);
    expect(Math.abs((schedules[0]?.scheduledContextTime ?? 0) - (schedules[1]?.scheduledContextTime ?? 0))).toBeLessThan(1);
    const drumsPartRequests = [...parts.hits.entries()].filter(([path]) => path.includes("/drums/"));
    expect(drumsPartRequests.find(([path]) => path.endsWith("part-0.wav"))?.[1]).toBe(1);
    expect(snapshot.transport.playingClipIds.length).toBe(2);
  });

  test("a repeated clip reuses the decoded part", async ({ page }) => {
    const parts = installDelayedParts(page, 50);
    await parts.arm();
    await page.goto("/?e2e=1");
    await page.waitForFunction(() => !!window.__SONICLAB_E2E__);
    const ids = await page.evaluate(() => window.__SONICLAB_E2E__!.installRemoteMultipartProject!(3, 144_000));
    const bass = ids.find((id) => id.startsWith("bass:"))!;
    await page.evaluate((id) => window.__SONICLAB_E2E__!.playClip(id), bass);
    await page.evaluate(() => window.__SONICLAB_E2E__!.stop());
    await page.evaluate((id) => window.__SONICLAB_E2E__!.playClip(id), bass);
    const bassPart0 = [...parts.hits.entries()].find(([path]) => path.includes("/bass/part-0.wav"));
    expect(bassPart0?.[1]).toBe(1);
    expect((await page.evaluate(() => window.__SONICLAB_E2E__!.snapshot())).audioDiagnostics?.activeSourceCount).toBe(1);
  });

  test("a failed audible part does not leave a playing clip", async ({ page }) => {
    await page.route("**/e2e-audio/**/part-0.wav*", (route) => route.fulfill({ status: 404, body: "missing" }));
    await page.route("**/e2e-audio/**/part-*.wav*", (route) => route.fulfill({ status: 404, body: "missing" }));
    await page.goto("/?e2e=1");
    await page.waitForFunction(() => !!window.__SONICLAB_E2E__);
    const ids = await page.evaluate(() => window.__SONICLAB_E2E__!.installRemoteMultipartProject!(2, 2_400));
    const other = ids.find((id) => id.startsWith("other:"))!;
    await page.evaluate((id) => window.__SONICLAB_E2E__!.playClip(id), other);
    const snapshot = await page.evaluate(() => window.__SONICLAB_E2E__!.snapshot());
    expect(snapshot.transport.playingClipIds).toEqual([]);
    expect(snapshot.audioDiagnostics?.activeSourceCount).toBe(0);
    expect(snapshot.transport.isPlaying).toBe(false);
  });

  test("stopping during a slow part cancels playback", async ({ page }) => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/e2e-audio/**/part-*.wav*", async (route) => {
      await gate;
      await route.fulfill({ status: 404, body: "cancelled" });
    });
    await page.goto("/?e2e=1");
    await page.waitForFunction(() => !!window.__SONICLAB_E2E__);
    const ids = await page.evaluate(() => window.__SONICLAB_E2E__!.installRemoteMultipartProject!(2, 2_400));
    const vocals = ids.find((id) => id.startsWith("vocals:"))!;
    const playing = page.evaluate((id) => window.__SONICLAB_E2E__!.playClip(id), vocals);
    await page.evaluate(() => window.__SONICLAB_E2E__!.stop());
    release?.();
    await playing;
    const snapshot = await page.evaluate(() => window.__SONICLAB_E2E__!.snapshot());
    expect(snapshot.audioDiagnostics?.activeSourceCount).toBe(0);
    expect(snapshot.transport.playingClipIds).toEqual([]);
  });
});

declare global {
  interface Window {
    __SONICLAB_E2E__?: {
      playClip: (clipId: string) => Promise<void>;
      stop: () => void;
      installRemoteMultipartProject?: (partCount: number, framesPerPart: number) => string[];
      snapshot: () => {
        transport: { isPlaying: boolean; playingClipIds: string[] };
        audioDiagnostics: {
          activeSourceCount: number;
          playbackStart: { requestToSourceStartMs: number } | null;
          activeSchedules: Array<{ stem?: string; sourceOffsetSamples: number; scheduledContextTime: number }>;
        } | null;
      };
    };
  }
}
