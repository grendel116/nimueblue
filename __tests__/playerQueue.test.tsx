// Runs the real player host and provider against the web player stand-in, checking that the
// queue screen's sections and the audio player agree after each listener action
class FakeAudio {
  src = "";
  paused = true;
  currentTime = 0;
  duration = 0;
  addEventListener() {}
  removeEventListener() {}
  removeAttribute() {}
  load() {}
  pause() {
    this.paused = true;
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  canPlayType() {
    return "";
  }
}
(globalThis as any).Audio = FakeAudio;

jest.mock("react-native-track-player", () => require("../shims/react-native-track-player.web"));
let mockDiscoveryServed = 0;
let mockDiscoveryOn = false;
jest.mock("@/scripts/autoplay", () => {
  const nextTrack = () => {
    mockDiscoveryServed += 1;
    return {
      id: `d${mockDiscoveryServed}`,
      title: `Find ${mockDiscoveryServed}`,
      url: `https://example.com/d${mockDiscoveryServed}.mp3`,
    };
  };
  return {
    AUTOPLAY_SOURCE: "Discovery",
    DISCOVERY_BUFFER_SIZE: 12,
    drawFromReservoir: jest.fn((count: number) =>
      mockDiscoveryOn ? Array.from({ length: count }, nextTrack) : [],
    ),
    replenishDiscoveryReservoir: jest.fn(async () =>
      mockDiscoveryOn ? Array.from({ length: 12 }, nextTrack) : [],
    ),
    fetchDiscoveryTracks: jest.fn(async (take: number) =>
      mockDiscoveryOn ? Array.from({ length: take }, nextTrack) : [],
    ),
  };
});

import React from "react";
import { act, create } from "react-test-renderer";
import TrackPlayer from "react-native-track-player";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { PlayerContextProvider, usePlayer, type PlayerContextType } from "@/state/PlayerContext";
import { kvStorage } from "@/scripts/storage/kvStorage";
import { createPlayerHost, QUEUE_KEY, type PlayerHost } from "@/state/player/host";

const song = (id: number, title = `Song ${id}`): RNTrack =>
  ({ id: `s${id}` as any, title, url: `https://example.com/${id}.mp3` }) as RNTrack;

let player: PlayerContextType;
function Probe() {
  player = usePlayer(
    "activeTrack",
    "userQueue",
    "upcoming",
    "queueSource",
    "addToQueue",
    "playTrack",
    "skipNext",
    "skipPrevious",
    "playFromUserQueue",
    "skipToUpcoming",
  ) as PlayerContextType;
  return null;
}

// Lets queued player calls and state updates finish
async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const titles = (list: RNTrack[]) => list.map((t) => t.title);
async function playerOrder() {
  const queue = (await TrackPlayer.getQueue()) as RNTrack[];
  const index = (await TrackPlayer.getActiveTrackIndex()) ?? -1;
  return { titles: titles(queue), index };
}

const album = [
  song(1, "Sator Arepo"),
  song(2, "What Cheer Iowa"),
  song(3, "People on TV"),
  song(4, "Late Night Radio"),
];
const radio = song(9, "50s 60s RETRO HITS");

describe("player queue", () => {
  let renderer: ReturnType<typeof create> | undefined;
  let host: PlayerHost;

  const showScreens = async () => {
    act(() => {
      renderer = create(
        <PlayerContextProvider connection={host}>
          <Probe />
        </PlayerContextProvider>,
      );
    });
    await settle();
  };

  beforeEach(async () => {
    kvStorage.clearAll();
    await AsyncStorage.clear();
    await TrackPlayer.reset();
    host = createPlayerHost();
    await showScreens();
  });

  afterEach(async () => {
    act(() => renderer?.unmount());
    host.dispose();
    await settle();
  });

  test("adding with nothing playing fills Your Queue and leaves the player empty", async () => {
    await act(() => player.addToQueue(radio));
    await settle();
    expect(player.activeTrack).toBeUndefined();
    expect(titles(player.userQueue)).toEqual([radio.title]);
    expect((await playerOrder()).titles).toEqual([]);
  });

  test("the radio stays in Your Queue when an album starts, and plays right after the current song", async () => {
    await act(() => player.addToQueue(radio));
    await act(() => player.playTrack(album[0], album, "Space Trash (EP)"));
    await settle();

    expect(player.activeTrack?.title).toBe("Sator Arepo");
    expect(titles(player.userQueue)).toEqual([radio.title]);
    expect(titles(player.upcoming)).toEqual([
      "What Cheer Iowa",
      "People on TV",
      "Late Night Radio",
    ]);
    expect(player.queueSource).toBe("Space Trash (EP)");
    expect(await playerOrder()).toEqual({
      titles: ["Sator Arepo", radio.title, "What Cheer Iowa", "People on TV", "Late Night Radio"],
      index: 0,
    });

    await act(() => player.skipNext());
    await settle();
    expect(player.activeTrack?.title).toBe(radio.title);
    expect(player.userQueue).toEqual([]);
    expect(await playerOrder()).toEqual({
      titles: ["Sator Arepo", radio.title, "What Cheer Iowa", "People on TV", "Late Night Radio"],
      index: 1,
    });
  });

  test("starting an album and skipping to the second song keeps the rest of the album in Next Up before Discovery", async () => {
    mockDiscoveryOn = true;
    try {
      await act(() => player.playTrack(album[0], album, "Space Trash (EP)"));
      await settle();

      const setQueue = jest.spyOn(TrackPlayer, "setQueue");
      const remove = jest.spyOn(TrackPlayer, "remove");
      const removeUpcoming = jest.spyOn(TrackPlayer, "removeUpcomingTracks");
      try {
        await act(() => player.skipNext());
        await settle();

        expect(player.activeTrack?.title).toBe("What Cheer Iowa");
        expect(player.queueSource).toBe("Space Trash (EP)");
        const nextUp = player.upcoming.filter((t) => !t.autoplay);
        const discovery = player.upcoming.filter((t) => t.autoplay);
        expect(titles(nextUp)).toEqual(["People on TV", "Late Night Radio"]);
        expect(discovery).toHaveLength(12);
        // Skipping within an album is a single skip() call with zero queue rebuilds
        expect(setQueue).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(removeUpcoming).not.toHaveBeenCalled();
      } finally {
        setQueue.mockRestore();
        remove.mockRestore();
        removeUpcoming.mockRestore();
      }
    } finally {
      mockDiscoveryOn = false;
    }
  });

  test("saved queues with legacy colliding _queueKey values are given unique keys on restore", async () => {
    act(() => renderer?.unmount());
    host.dispose();
    kvStorage.set(
      QUEUE_KEY,
      JSON.stringify({
        history: [],
        current: { track: { id: 1, title: "Old Song", url: "https://example.com/1.mp3", _queueKey: "qk-1" }, from: "nextUp" },
        userQueue: [],
        nextUp: [{ id: 2, title: "Album Track 2", url: "https://example.com/2.mp3", _queueKey: "qk-2" }],
        discovery: [{ id: 99, title: "Discovery Track", url: "https://example.com/99.mp3", _queueKey: "qk-2", autoplay: true }],
        source: "Saved Album",
      }),
    );
    host = createPlayerHost();
    await showScreens();

    expect(player.upcoming).toHaveLength(2);
    expect(player.upcoming[0]._queueKey).not.toBe(player.upcoming[1]._queueKey);
    expect(titles(player.upcoming)).toEqual(["Album Track 2", "Discovery Track"]);
  });

  test("adding during playback goes under Your Queue, not into Next Up", async () => {
    await act(() => player.playTrack(album[0], album, "Space Trash (EP)"));
    await settle();
    await act(() => player.addToQueue(radio));
    await settle();
    expect(titles(player.userQueue)).toEqual([radio.title]);
    expect(titles(player.upcoming)).toEqual([
      "What Cheer Iowa",
      "People on TV",
      "Late Night Radio",
    ]);
    expect((await playerOrder()).titles).toEqual([
      "Sator Arepo",
      radio.title,
      "What Cheer Iowa",
      "People on TV",
      "Late Night Radio",
    ]);
  });

  test("the player moving on by itself is followed by the sections", async () => {
    await act(() => player.addToQueue(radio));
    await act(() => player.playTrack(album[0], album, "Space Trash (EP)"));
    await settle();
    await act(() => TrackPlayer.skipToNext());
    await settle();
    expect(player.activeTrack?.title).toBe(radio.title);
    expect(player.userQueue).toEqual([]);
    expect(titles(player.upcoming)).toEqual([
      "What Cheer Iowa",
      "People on TV",
      "Late Night Radio",
    ]);
    expect(await playerOrder()).toEqual({
      titles: ["Sator Arepo", radio.title, "What Cheer Iowa", "People on TV", "Late Night Radio"],
      index: 1,
    });
  });

  test("tapping a Next Up song keeps Your Queue next", async () => {
    await act(() => player.addToQueue(radio));
    await act(() => player.playTrack(album[0], album, "Space Trash (EP)"));
    await settle();
    await act(() => player.skipToUpcoming(1));
    await settle();
    expect(player.activeTrack?.title).toBe("People on TV");
    expect(titles(player.userQueue)).toEqual([radio.title]);
    const order = await playerOrder();
    expect(order.titles[order.index]).toBe("People on TV");
    expect(order.titles[order.index + 1]).toBe(radio.title);
  });

  test("Previous puts a Your Queue song back on top of Your Queue", async () => {
    await act(() => player.addToQueue(radio));
    await act(() => player.playTrack(album[0], album, "Space Trash (EP)"));
    await settle();
    await act(() => player.skipNext());
    await settle();
    await act(() => player.skipPrevious());
    await settle();
    expect(player.activeTrack?.title).toBe("Sator Arepo");
    expect(titles(player.userQueue)).toEqual([radio.title]);
    expect((await playerOrder()).index).toBe(0);
  });

  test("Discovery maintains 12 songs, appending synchronously on skip without rebuilding the player queue", async () => {
    mockDiscoveryOn = true;
    try {
      await act(() => player.playTrack(album[3], album, "Space Trash (EP)"));
      await settle();
      const discovery = () => player.upcoming.filter((t) => t.autoplay);
      expect(discovery()).toHaveLength(12);

      const removeUpcoming = jest.spyOn(TrackPlayer, "removeUpcomingTracks");
      try {
        // Skipping advances playback into discovery, taking 1 song and appending 1 at the tail
        await act(() => player.skipNext());
        await settle();
        expect(player.activeTrack?.autoplay).toBe(true);
        expect(discovery()).toHaveLength(12);
        expect(removeUpcoming).not.toHaveBeenCalled();
      } finally {
        removeUpcoming.mockRestore();
      }

      // Tapping a discovery song directly takes it from the discovery queue
      await act(() => player.skipToUpcoming(1));
      await settle();
      expect(discovery()).toHaveLength(12);
    } finally {
      mockDiscoveryOn = false;
    }
  });

  test("songs that play on while the screens are away show up when they come back", async () => {
    await act(() => player.playTrack(album[0], album, "Space Trash (EP)"));
    await settle();

    // The screens go away (the phone is locked) while the audio player moves on twice
    act(() => renderer?.unmount());
    await act(() => TrackPlayer.skipToNext());
    await settle();
    await act(() => TrackPlayer.skipToNext());
    await settle();

    const setQueue = jest.spyOn(TrackPlayer, "setQueue");
    const reset = jest.spyOn(TrackPlayer, "reset");
    try {
      await showScreens();
      const order = await playerOrder();
      expect(player.activeTrack?.title).toBe("People on TV");
      expect(order.titles[order.index]).toBe("People on TV");
      expect(titles(player.upcoming)).toEqual(["Late Night Radio"]);
      // Coming back never reloads the song playing
      expect(setQueue).not.toHaveBeenCalled();
      expect(reset).not.toHaveBeenCalled();
    } finally {
      setQueue.mockRestore();
      reset.mockRestore();
    }
  });

  test("editing the queue during playback only updates the upcoming tracks", async () => {
    await act(() => player.playTrack(album[0], album, "Space Trash (EP)"));
    await settle();
    const setQueue = jest.spyOn(TrackPlayer, "setQueue");
    const skip = jest.spyOn(TrackPlayer, "skip");
    try {
      await act(() => player.addToQueue(radio));
      await settle();
      expect(await playerOrder()).toEqual({
        titles: ["Sator Arepo", radio.title, "What Cheer Iowa", "People on TV", "Late Night Radio"],
        index: 0,
      });
      expect(setQueue).not.toHaveBeenCalled();
      expect(skip).not.toHaveBeenCalled();
    } finally {
      setQueue.mockRestore();
      skip.mockRestore();
    }
  });
});

describe("web audio shim and stream URL resolution", () => {
  test("resolveStreamUrl routes mirlo.space and api.mirlo.space through API_ROOT on web", () => {
    jest.isolateModules(() => {
      const { Platform } = require("react-native");
      const origPlatform = Platform.OS;
      const origApiKey = process.env.EXPO_PUBLIC_API_KEY;
      Object.defineProperty(Platform, "OS", { value: "web", configurable: true });
      delete process.env.EXPO_PUBLIC_API_KEY;
      try {
        const { API_ROOT } = require("@/constants/api-root");
        const { resolveStreamUrl, toPlayerTrack } = require("@/state/player/trackUtils");
        expect(resolveStreamUrl("https://mirlo.space/v1/tracks/42/stream/playlist.m3u8")).toBe(
          "https://nimueblue-share.nimueblue.workers.dev/mirlo/v1/tracks/42/stream/playlist.m3u8",
        );
        expect(resolveStreamUrl("https://api.mirlo.space/v1/tracks/42/stream/playlist.m3u8")).toBe(
          "https://nimueblue-share.nimueblue.workers.dev/mirlo/v1/tracks/42/stream/playlist.m3u8",
        );
        expect(resolveStreamUrl("/v1/tracks/42/stream/playlist.m3u8")).toBe(
          "https://nimueblue-share.nimueblue.workers.dev/mirlo/v1/tracks/42/stream/playlist.m3u8",
        );
        expect(resolveStreamUrl("https://faircamp.example/audio/1.opus")).toBe(
          "https://faircamp.example/audio/1.opus",
        );
        expect(
          toPlayerTrack({
            id: 40852,
            title: "Chorus Song",
            url: "https://mirlo.space/v1/tracks/40852/stream/external/playlist.m3u8",
          }).url,
        ).toBe(`${API_ROOT}/v1/tracks/40852/stream/playlist.m3u8`);
      } finally {
        Object.defineProperty(Platform, "OS", { value: origPlatform, configurable: true });
        if (origApiKey === undefined) {
          delete process.env.EXPO_PUBLIC_API_KEY;
        } else {
          process.env.EXPO_PUBLIC_API_KEY = origApiKey;
        }
      }
    });
  });

  test("ignores browser pause events queued during setQueue + play and skip + play", async () => {
    const prevAudio = (globalThis as any).Audio;
    const instances: any[] = [];

    class EventFakeAudio {
      src = "";
      paused = true;
      ended = false;
      currentTime = 0;
      duration = 0;
      private handlers = new Map<string, Set<() => void>>();

      constructor() {
        instances.push(this);
      }

      addEventListener(type: string, fn: () => void) {
        if (!this.handlers.has(type)) this.handlers.set(type, new Set());
        this.handlers.get(type)!.add(fn);
      }

      removeEventListener(type: string, fn: () => void) {
        this.handlers.get(type)?.delete(fn);
      }

      emit(type: string) {
        this.handlers.get(type)?.forEach((fn) => fn());
      }

      removeAttribute(attr: string) {
        if (attr === "src") this.src = "";
      }

      pause() {
        this.paused = true;
        // Browsers dispatch "pause" asynchronously on the next task
        setTimeout(() => this.emit("pause"), 0);
      }

      play() {
        this.paused = false;
        setTimeout(() => {
          this.emit("play");
          this.emit("playing");
        }, 0);
        return Promise.resolve();
      }

      canPlayType() {
        return "";
      }
    }

    (globalThis as any).Audio = EventFakeAudio;
    try {
      let Shim: any;
      let StateEnum: any;
      jest.isolateModules(() => {
        const mod = require("../shims/react-native-track-player.web");
        Shim = mod.default;
        StateEnum = mod.State;
      });

      await Shim.setupPlayer();
      await Shim.setQueue([
        { url: "https://example.com/1.mp3", title: "One" },
        { url: "https://example.com/2.mp3", title: "Two" },
      ]);
      await Shim.play();

      // Even before "playing" arrives, state is Loading rather than Paused
      expect((await Shim.getPlaybackState()).state).toBe(StateEnum.Loading);

      // Flush the queued async "pause" from setQueue and the "play"/"playing" events
      await new Promise((r) => setTimeout(r, 15));
      expect(instances[0].src).toBe("https://example.com/1.mp3");
      expect(instances[0].paused).toBe(false);
      expect((await Shim.getPlaybackState()).state).toBe(StateEnum.Playing);

      // Pause, then skip to track 2 and call play (as syncPlayer(true) does)
      await Shim.pause();
      await new Promise((r) => setTimeout(r, 15));
      expect((await Shim.getPlaybackState()).state).toBe(StateEnum.Paused);

      await Shim.skip(1);
      await Shim.play();
      await new Promise((r) => setTimeout(r, 15));
      expect(instances[0].src).toBe("https://example.com/2.mp3");
      expect(instances[0].paused).toBe(false);
      expect((await Shim.getPlaybackState()).state).toBe(StateEnum.Playing);
    } finally {
      (globalThis as any).Audio = prevAudio;
    }
  });

  test("passes track headers to Hls xhrSetup and starts playback on MANIFEST_PARSED", async () => {
    const prevAudio = (globalThis as any).Audio;
    const audioInstances: any[] = [];
    const hlsInstances: any[] = [];

    class EventFakeAudio {
      src = "";
      paused = true;
      ended = false;
      currentTime = 0;
      duration = 0;
      private handlers = new Map<string, Set<() => void>>();

      constructor() {
        audioInstances.push(this);
      }
      addEventListener(type: string, fn: () => void) {
        if (!this.handlers.has(type)) this.handlers.set(type, new Set());
        this.handlers.get(type)!.add(fn);
      }
      removeEventListener(type: string, fn: () => void) {
        this.handlers.get(type)?.delete(fn);
      }
      emit(type: string) {
        this.handlers.get(type)?.forEach((fn) => fn());
      }
      removeAttribute() {}
      pause() {
        this.paused = true;
        setTimeout(() => this.emit("pause"), 0);
      }
      play() {
        this.paused = false;
        this.emit("play");
        this.emit("playing");
        return Promise.resolve();
      }
      canPlayType() {
        return "";
      }
    }

    (globalThis as any).Audio = EventFakeAudio;
    try {
      let Shim: any;
      let StateEnum: any;
      jest.isolateModules(() => {
        class MockHls {
          static isSupported = () => true;
          static Events = { MANIFEST_PARSED: "hlsManifestParsed", ERROR: "hlsError" };
          static ErrorTypes = { NETWORK_ERROR: "networkError", MEDIA_ERROR: "mediaError" };
          config: any;
          listeners = new Map<string, (...args: any[]) => void>();
          loadedSource = "";
          constructor(config: any) {
            this.config = config;
            hlsInstances.push(this);
          }
          loadSource(url: string) {
            this.loadedSource = url;
          }
          attachMedia() {}
          on(event: string, fn: (...args: any[]) => void) {
            this.listeners.set(event, fn);
          }
          startLoad() {}
          stopLoad() {}
          recoverMediaError() {}
          destroy() {}
        }

        jest.doMock("hls.js/dist/hls.min.js", () => ({
          __esModule: true,
          default: MockHls,
        }));
        const mod = require("../shims/react-native-track-player.web");
        Shim = mod.default;
        StateEnum = mod.State;
      });

      await Shim.setupPlayer();
      await Shim.setQueue([
        {
          url: "https://nimueblue-share.nimueblue.workers.dev/mirlo/v1/tracks/27376/stream/external/playlist.m3u8",
          title: "External Track",
          headers: {
            "mirlo-api-key": "",
            "social-music-userid": "listener-uuid-123",
          },
        },
      ]);
      await Shim.play();

      // Flush the async "pause" from setQueue while HLS manifest is still loading
      await new Promise((r) => setTimeout(r, 15));
      expect((await Shim.getPlaybackState()).state).toBe(StateEnum.Loading);

      expect(hlsInstances).toHaveLength(1);
      expect(hlsInstances[0].config?.enableWorker).toBe(false);
      const xhrSetup = hlsInstances[0].config?.xhrSetup;
      expect(typeof xhrSetup).toBe("function");
      const setRequestHeader = jest.fn();
      xhrSetup({ setRequestHeader });
      expect(setRequestHeader).toHaveBeenCalledTimes(1);
      expect(setRequestHeader).toHaveBeenCalledWith("social-music-userid", "listener-uuid-123");

      // Fire MANIFEST_PARSED after the queued pause was ignored
      hlsInstances[0].listeners.get("hlsManifestParsed")();
      expect(audioInstances[0].paused).toBe(false);
      expect((await Shim.getPlaybackState()).state).toBe(StateEnum.Playing);
    } finally {
      jest.dontMock("hls.js/dist/hls.min.js");
      (globalThis as any).Audio = prevAudio;
    }
  });

  test("falls back to MPEG-TS -> MP3 blob playback when MSE lacks MP3 support", async () => {
    const prevAudio = (globalThis as any).Audio;
    const prevMediaSource = (window as any).MediaSource;
    const prevFetch = globalThis.fetch;
    const prevCreateObjectURL = URL.createObjectURL;
    const prevRevokeObjectURL = URL.revokeObjectURL;
    const audioInstances: any[] = [];
    const createdBlobs: Blob[] = [];

    class FallbackFakeAudio {
      src = "";
      preload = "";
      paused = true;
      ended = false;
      currentTime = 0;
      duration = 0;
      private handlers = new Map<string, Set<() => void>>();
      constructor() {
        audioInstances.push(this);
      }
      addEventListener(type: string, fn: () => void) {
        if (!this.handlers.has(type)) this.handlers.set(type, new Set());
        this.handlers.get(type)!.add(fn);
      }
      removeEventListener(type: string, fn: () => void) {
        this.handlers.get(type)?.delete(fn);
      }
      emit(type: string) {
        this.handlers.get(type)?.forEach((fn) => fn());
      }
      removeAttribute(attr: string) {
        if (attr === "src") this.src = "";
      }
      pause() {
        this.paused = true;
      }
      play() {
        this.paused = false;
        this.emit("playing");
        return Promise.resolve();
      }
      canPlayType() {
        return "";
      }
    }

    // Build a valid 188-byte MPEG-TS packet carrying a PES audio header + MP3 frame sync bytes
    const tsPacket = new Uint8Array(188);
    tsPacket[0] = 0x47; // sync byte
    tsPacket[1] = 0x41; // PUSI=1, PID high=0x01
    tsPacket[2] = 0x00; // PID low=0x00 -> PID 0x100
    tsPacket[3] = 0x10; // payload only
    // PES header at offset 4: start code 00 00 01, stream_id 0xC0, len 0, flags, header_data_len 0
    tsPacket[4] = 0x00;
    tsPacket[5] = 0x00;
    tsPacket[6] = 0x01;
    tsPacket[7] = 0xc0;
    tsPacket[12] = 0x00; // pesHeaderDataLength = 0 -> payload starts at offset 13
    tsPacket[13] = 0xff;
    tsPacket[14] = 0xfb;
    tsPacket[15] = 0xe4;
    tsPacket[16] = 0x64;

    (globalThis as any).Audio = FallbackFakeAudio;
    (window as any).MediaSource = { isTypeSupported: () => false };
    (URL as any).createObjectURL = jest.fn((b: Blob) => {
      createdBlobs.push(b);
      return "blob:mock-mp3-url";
    });
    (URL as any).revokeObjectURL = jest.fn();
    globalThis.fetch = jest.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith("playlist.m3u8")) {
        return {
          ok: true,
          status: 200,
          text: async () => "#EXTM3U\n#EXTINF:10.0,\nsegment-000.ts\n",
        } as any;
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => tsPacket.buffer.slice(0),
      } as any;
    }) as any;

    try {
      let Shim: any;
      let StateEnum: any;
      let extractAudioFromTs: (d: Uint8Array) => Uint8Array = (d) => d;
      jest.isolateModules(() => {
        const mod = require("../shims/react-native-track-player.web");
        Shim = mod.default;
        StateEnum = mod.State;
        extractAudioFromTs = mod.extractAudioFromTs;
      });

      const extracted = extractAudioFromTs(tsPacket);
      expect(extracted.length).toBe(188 - 13);
      expect(Array.from(extracted.subarray(0, 4))).toEqual([0xff, 0xfb, 0xe4, 0x64]);

      await Shim.setupPlayer();
      await Shim.setQueue([
        {
          url: "https://nimueblue-share.nimueblue.workers.dev/mirlo/v1/tracks/40648/stream/playlist.m3u8",
          title: "Question (Extended Mix)",
        },
      ]);
      await Shim.play();
      await new Promise((r) => setTimeout(r, 20));

      expect(createdBlobs).toHaveLength(1);
      expect(createdBlobs[0].type).toBe("audio/mpeg");
      expect(audioInstances[0].src).toBe("blob:mock-mp3-url");
      expect(audioInstances[0].paused).toBe(false);
      expect((await Shim.getPlaybackState()).state).toBe(StateEnum.Playing);
    } finally {
      (globalThis as any).Audio = prevAudio;
      (window as any).MediaSource = prevMediaSource;
      globalThis.fetch = prevFetch;
      (URL as any).createObjectURL = prevCreateObjectURL;
      (URL as any).revokeObjectURL = prevRevokeObjectURL;
    }
  });
});
