import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bufferedAhead, catchUpRate, keepVideosOnClock, offsetToStart, slotAt, videoTarget } from '../apps/player/src/timeline.ts';
import { bestOffset } from '../apps/player/src/clock.ts';

describe('Fester Zeitplan', () => {
  const durations = [10, 5, 15]; // Schleife: 30 s
  const loop = Date.parse('2026-11-05T10:00:00Z'); // durch 30 s teilbar

  it('leitet die Folie allein aus der Uhrzeit ab', () => {
    expect(slotAt(durations, loop)).toEqual({ index: 0, start: loop, end: loop + 10_000 });
    expect(slotAt(durations, loop + 9_999)?.index).toBe(0);
    expect(slotAt(durations, loop + 10_000)).toEqual({ index: 1, start: loop + 10_000, end: loop + 15_000 });
    expect(slotAt(durations, loop + 29_000)).toEqual({ index: 2, start: loop + 15_000, end: loop + 30_000 });
    expect(slotAt(durations, loop + 30_000)?.index).toBe(0);
  });

  it('verschiebt die Uhr so, dass eine gewählte Folie jetzt beginnt (bedienbares Display)', () => {
    for (const t of [loop + 1, loop + 12_345.678, loop + 86_400_000 + 17_000]) {
      for (const index of [0, 1, 2]) {
        const shifted = t + offsetToStart(durations, index, t);
        expect(slotAt(durations, shifted)).toEqual({ index, start: shifted, end: shifted + durations[index] * 1000 });
      }
    }
  });

  it('zeigt auf zwei Displays mit derselben Uhr dieselbe Folie', () => {
    for (const t of [loop + 1, loop + 12_345, loop + 86_400_000 + 17_000]) {
      expect(slotAt([...durations], t)).toEqual(slotAt(durations, t));
    }
  });

  it('kommt ohne Folien und mit Kurzfolien zurecht', () => {
    expect(slotAt([], loop)).toBeNull();
    // Mindestens 1 s pro Folie, sonst wechselt der Player im Millisekundentakt.
    expect(slotAt([0, 0], loop + 1_500)).toEqual({ index: 1, start: loop + 1_000, end: loop + 2_000 });
    // Bruchteile von Sekunden (Videolänge)
    const video = slotAt([12.4], loop)!;
    expect(video.start % 12_400).toBe(0);
    expect(video.end - video.start).toBe(12_400);
  });
});

describe('Videos an der Uhr', () => {
  it('rechnet die Sollposition aus', () => {
    expect(videoTarget(3, 10, false)).toBe(3);
    expect(videoTarget(12, 10, false)).toBeNull();
    expect(videoTarget(23, 10, true)).toBe(3);
    expect(videoTarget(4, NaN, false)).toBe(4);
  });

  it('holt kleine Abstände über die Geschwindigkeit auf', () => {
    expect(catchUpRate(0.02)).toBe(1);
    expect(catchUpRate(0.1)).toBeCloseTo(0.95);
    expect(catchUpRate(-0.06)).toBeCloseTo(1.03);
    // nie mehr als 5 % schneller oder langsamer
    expect(catchUpRate(0.8)).toBeCloseTo(0.95);
    expect(catchUpRate(-0.8)).toBeCloseTo(1.05);
  });

  describe('große Abstände', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    // Ein Video, das 2 s hinter der Uhr liegt und Sprünge mitzählt.
    function lateVideo(loadedUpTo = 60) {
      const seeks: number[] = [];
      const video = {
        paused: false,
        readyState: 4,
        duration: 60,
        loop: false,
        playbackRate: 1,
        buffered: { length: 1, start: () => 0, end: () => loadedUpTo },
        get currentTime() {
          return seeks.at(-1) ?? 0;
        },
        set currentTime(value: number) {
          seeks.push(value);
        },
      };
      const el = { querySelectorAll: () => [video] } as unknown as HTMLElement;
      return { el, seeks, video };
    }

    it('springt nicht gleich nach dem Start, sondern holt erst über die Geschwindigkeit auf', () => {
      const { el, seeks, video } = lateVideo();
      const start = performance.now();
      const stop = keepVideosOnClock(el, () => 2 + (performance.now() - start) / 1000);
      vi.advanceTimersByTime(4000);
      expect(seeks).toEqual([]);
      expect(video.playbackRate).toBeCloseTo(1.05);
      vi.advanceTimersByTime(2000);
      expect(seeks).toHaveLength(1);
      stop();
      expect(video.playbackRate).toBe(1);
    });

    it('springt danach höchstens alle paar Sekunden', () => {
      const { el, seeks } = lateVideo();
      // Die Sollposition läuft davon: Das Video bleibt trotz Sprung zurück.
      const start = performance.now();
      const stop = keepVideosOnClock(el, () => 2 + (3 * (performance.now() - start)) / 1000);
      vi.advanceTimersByTime(12_000);
      expect(seeks.length).toBeLessThanOrEqual(3);
      stop();
    });

    it('springt nie an eine Stelle, die noch nicht geladen ist', () => {
      // Puffer leer gelaufen: Ein Sprung nach vorn würde nur den nächsten Hänger auslösen.
      const { el, seeks, video } = lateVideo(1);
      const start = performance.now();
      const stop = keepVideosOnClock(el, () => 2 + (performance.now() - start) / 1000);
      vi.advanceTimersByTime(20_000);
      expect(seeks).toEqual([]);
      // Auch nicht schneller abspielen: Das leert den Puffer noch mehr.
      expect(video.playbackRate).toBe(1);
      stop();
    });
  });

  it('zählt nur geladene Sekunden ab der gefragten Stelle', () => {
    const ranges = { length: 2, start: (i: number) => [0, 10][i], end: (i: number) => [4, 12][i] } as unknown as TimeRanges;
    expect(bufferedAhead(ranges, 1)).toBe(3);
    expect(bufferedAhead(ranges, 5)).toBe(0);
    expect(bufferedAhead(ranges, 11)).toBe(1);
    expect(bufferedAhead(ranges, 12)).toBe(0);
  });
});

describe('Server-Uhr', () => {
  it('nimmt die Messung mit der kürzesten Laufzeit', () => {
    // Gerät 5 s hinter dem Server; die zweite Antwort kam schnell zurück.
    const samples = [
      { sentAt: 1_000, receivedAt: 1_400, serverNow: 6_100 },
      { sentAt: 2_000, receivedAt: 2_020, serverNow: 7_010 },
      { sentAt: 3_000, receivedAt: 3_300, serverNow: 8_050 },
    ];
    expect(bestOffset(samples)).toBe(5_000);
    expect(bestOffset([])).toBeNull();
  });
});
