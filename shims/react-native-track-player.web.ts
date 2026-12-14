import Hls from "hls.js/dist/hls.min.js";

export enum State {
  None = "none",
  Ready = "ready",
  Playing = "playing",
  Paused = "paused",
  Stopped = "stopped",
  Loading = "loading",
  Buffering = "buffering",
  Error = "error",
  Ended = "ended",
}

export enum Event {
  PlayerError = "player-error",
  PlaybackState = "playback-state",
  PlaybackError = "playback-error",
  PlaybackQueueEnded = "playback-queue-ended",
  PlaybackActiveTrackChanged = "playback-active-track-changed",
  PlaybackPlayWhenReadyChanged = "playback-play-when-ready-changed",
  PlaybackProgressUpdated = "playback-progress-updated",
  RemotePlay = "remote-play",
  RemotePause = "remote-pause",
  RemoteStop = "remote-stop",
  RemoteNext = "remote-next",
  RemotePrevious = "remote-previous",
  RemoteSeek = "remote-seek",
  RemoteDuck = "remote-duck",
}

export enum Capability {
  Play,
  Pause,
  Stop,
  SeekTo,
  Skip,
  SkipToNext,
  SkipToPrevious,
}

export enum IOSCategory {
  Playback = "playback",
}

export enum IOSCategoryOptions {
  AllowAirPlay = "allowAirPlay",
  AllowBluetoothA2DP = "allowBluetoothA2DP",
}

export enum AppKilledPlaybackBehavior {
  ContinuePlayback = "continue-playback",
  PausePlayback = "pause-playback",
  StopPlaybackAndRemoveNotification = "stop-playback-and-remove-notification",
}

export enum TrackType {
  Default = "default",
  Dash = "dash",
  HLS = "hls",
  SmoothStreaming = "smoothstreaming",
}

export enum RepeatMode {
  Off,
  Track,
  Queue,
}

export type PlaybackState = { state: State };

let queue: any[] = [];
let activeIndex = 0;
let currentState: State = State.None;
let shouldPlay = false;
let isLoadingSource = false;
let loadedUrl = "";
let loadSeq = 0;
let repeatMode: RepeatMode = RepeatMode.Off;
const listeners = new Set<(event: any) => void>();
let audioElement: HTMLAudioElement | null = null;
let hlsInstance: Hls | null = null;
let activeBlobUrl = "";
let hlsFallbackController: AbortController | null = null;
let latestProgress = {
  position: 0,
  duration: 0,
  buffered: 0,
};

// Inside the Android app the phone side plays the audio; this page only hears its play state
// and progress, for the play button and progress bars
function isWebViewBridge(): boolean {
  return typeof window !== "undefined" && Boolean((window as any).ReactNativeWebView);
}

if (isWebViewBridge()) {
  const onNativeMessage = (event: any) => {
    let raw = event.data;
    if (typeof raw === "string") {
      try {
        raw = JSON.parse(raw);
      } catch {
        return;
      }
    }
    if (!raw || typeof raw !== "object") return;
    const state = raw.type === Event.PlaybackState || raw.type === "sync" ? raw.state : undefined;
    const progress =
      raw.type === Event.PlaybackProgressUpdated ? raw : raw.type === "sync" ? raw.progress : undefined;
    if (state) {
      currentState = state;
      emit(Event.PlaybackState, { state });
    }
    if (progress) {
      latestProgress = {
        position: progress.position ?? 0,
        duration: progress.duration ?? 0,
        buffered: progress.buffered ?? 0,
      };
      emit(Event.PlaybackProgressUpdated, latestProgress);
    }
  };
  window.addEventListener("message", onNativeMessage);
  if (typeof document !== "undefined") document.addEventListener("message", onNativeMessage as any);
}

function setPlaybackState(nextState: State) {
  currentState = nextState;
  emit(Event.PlaybackState, { state: nextState });
}

function emit(type: Event, data: any = {}) {
  listeners.forEach((listener) => {
    try {
      listener({ type, ...data });
    } catch {}
  });
}

function playAudioElement(audio: HTMLAudioElement, seq: number) {
  audio.play().catch((err) => {
    if (seq !== loadSeq || !shouldPlay) return;
    if (err?.name === "AbortError") return;
    isLoadingSource = false;
    shouldPlay = false;
    if (err?.name === "NotAllowedError") {
      setPlaybackState(State.Paused);
      return;
    }
    setPlaybackState(State.Error);
    emit(Event.PlaybackError, {
      message: err instanceof Error ? err.message : String(err || "Audio playback failed"),
    });
  });
}

function normalizeHeaders(headers?: Record<string, unknown>): [string, string][] {
  if (!headers || typeof headers !== "object") return [];
  return Object.entries(headers).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === "string" && entry[1].length > 0,
  );
}

function getAudio(): HTMLAudioElement | null {
  if (typeof window === "undefined") return null;
  if (!audioElement) {
    audioElement = new Audio();
    audioElement.preload = "auto";
    if (
      typeof document !== "undefined" &&
      document.body &&
      typeof HTMLElement !== "undefined" &&
      audioElement instanceof HTMLElement
    ) {
      audioElement.style.display = "none";
      document.body.appendChild(audioElement);
    }
    audioElement.addEventListener("play", () => {
      if (!shouldPlay) {
        audioElement?.pause();
        return;
      }
      if (!isLoadingSource) {
        setPlaybackState(State.Playing);
      }
    });
    audioElement.addEventListener("playing", () => {
      if (!shouldPlay) {
        audioElement?.pause();
        return;
      }
      isLoadingSource = false;
      setPlaybackState(State.Playing);
    });
    audioElement.addEventListener("pause", () => {
      if (audioElement && audioElement.ended) return;
      if (isLoadingSource || currentState === State.Loading) return;
      shouldPlay = false;
      setPlaybackState(State.Paused);
    });
    audioElement.addEventListener("error", () => {
      if (!loadedUrl) return;
      isLoadingSource = false;
      shouldPlay = false;
      setPlaybackState(State.Error);
      emit(Event.PlaybackError, {
        message: audioElement?.error?.message || "Audio playback error",
        code: audioElement?.error?.code,
      });
    });
    audioElement.addEventListener("ended", () => {
      if (repeatMode === RepeatMode.Track && audioElement) {
        audioElement.currentTime = 0;
        shouldPlay = true;
        playAudioElement(audioElement, loadSeq);
      } else if (activeIndex < queue.length - 1) {
        TrackPlayer.skipToNext();
      } else if (repeatMode === RepeatMode.Queue && queue.length > 0) {
        TrackPlayer.skip(0);
      } else {
        shouldPlay = false;
        isLoadingSource = false;
        setPlaybackState(State.Ended);
        emit(Event.PlaybackQueueEnded);
      }
    });
    audioElement.addEventListener("timeupdate", () => {
      if (audioElement) {
        emit(Event.PlaybackProgressUpdated, {
          position: audioElement.currentTime,
          duration: audioElement.duration || 0,
        });
      }
    });
  }
  return audioElement;
}

function destroyHls() {
  if (hlsInstance) {
    hlsInstance.destroy();
    hlsInstance = null;
  }
}

function cleanupSourceResources() {
  destroyHls();
  if (hlsFallbackController) {
    hlsFallbackController.abort();
    hlsFallbackController = null;
  }
  if (activeBlobUrl) {
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(activeBlobUrl);
    }
    activeBlobUrl = "";
  }
}

export function extractAudioFromTs(data: Uint8Array): Uint8Array {
  if (data.length < 188 || data[0] !== 0x47) return data;
  const parts: Uint8Array[] = [];
  let total = 0;
  let audioPid = -1;
  for (let i = 0; i + 188 <= data.length; i += 188) {
    if (data[i] !== 0x47) continue;
    const pusi = (data[i + 1] & 0x40) !== 0;
    const pid = ((data[i + 1] & 0x1f) << 8) | data[i + 2];
    const afc = (data[i + 3] >> 4) & 3;
    if ((afc & 1) === 0) continue;
    let off = i + 4;
    if (afc === 3) off += 1 + data[off];
    if (off >= i + 188) continue;
    if (audioPid === -1 && pusi && off + 4 <= i + 188) {
      if (
        data[off] === 0 &&
        data[off + 1] === 0 &&
        data[off + 2] === 1 &&
        data[off + 3] >= 0xc0 &&
        data[off + 3] <= 0xdf
      ) {
        audioPid = pid;
      }
    }
    if (pid !== audioPid) continue;
    if (
      pusi &&
      off + 9 <= i + 188 &&
      data[off] === 0 &&
      data[off + 1] === 0 &&
      data[off + 2] === 1
    ) {
      off += 9 + data[off + 8];
    }
    if (off < i + 188) {
      const slice = data.subarray(off, i + 188);
      parts.push(slice);
      total += slice.length;
    }
  }
  if (total === 0) return data;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

function supportsMseMp3(): boolean {
  const ms = typeof window !== "undefined" ? (window as any).MediaSource : undefined;
  if (!ms || typeof ms.isTypeSupported !== "function") return true;
  return Boolean(
    ms.isTypeSupported("audio/mpeg") || ms.isTypeSupported('audio/mp4; codecs="mp3"'),
  );
}

async function loadHlsAsMp3Blob(
  audio: HTMLAudioElement,
  playlistUrl: string,
  seq: number,
  headers?: Record<string, string>,
) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  hlsFallbackController = controller;
  const headerEntries = normalizeHeaders(headers);
  const fetchInit: RequestInit = {
    ...(controller ? { signal: controller.signal } : {}),
    ...(headerEntries.length > 0 ? { headers: Object.fromEntries(headerEntries) } : {}),
  };

  try {
    let targetPlaylistUrl = playlistUrl;
    let res = await fetch(targetPlaylistUrl, fetchInit);
    if (!res.ok) throw new Error(`HLS playlist HTTP ${res.status}`);
    let text = await res.text();
    if (seq !== loadSeq) return;

    const parseLines = (m3u8: string, base: string) =>
      m3u8
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
        .map((line) => new URL(line, base).href);

    let entries = parseLines(text, targetPlaylistUrl);
    if (entries.length > 0 && entries[0].includes(".m3u8")) {
      targetPlaylistUrl = entries[0];
      res = await fetch(targetPlaylistUrl, fetchInit);
      if (!res.ok) throw new Error(`HLS variant HTTP ${res.status}`);
      text = await res.text();
      if (seq !== loadSeq) return;
      entries = parseLines(text, targetPlaylistUrl);
    }
    if (entries.length === 0) throw new Error("Empty HLS playlist");

    const chunks = new Array<BlobPart>(entries.length);
    let nextIdx = 0;
    const workerCount = Math.min(6, entries.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIdx < entries.length) {
          const idx = nextIdx++;
          if (seq !== loadSeq) return;
          const segRes = await fetch(entries[idx], fetchInit);
          if (!segRes.ok) throw new Error(`HLS segment HTTP ${segRes.status}`);
          const buf = await segRes.arrayBuffer();
          if (seq !== loadSeq) return;
          const extracted = extractAudioFromTs(new Uint8Array(buf));
          chunks[idx] = extracted.buffer.slice(
            extracted.byteOffset,
            extracted.byteOffset + extracted.byteLength,
          ) as ArrayBuffer;
        }
      }),
    );
    if (seq !== loadSeq) return;

    const blob = new Blob(chunks, { type: "audio/mpeg" });
    const blobUrl = URL.createObjectURL(blob);
    activeBlobUrl = blobUrl;
    audio.src = blobUrl;
    if (shouldPlay) {
      playAudioElement(audio, seq);
    }
  } catch (err: any) {
    if (seq !== loadSeq || err?.name === "AbortError") return;
    console.warn("[NimueBlue audio] HLS MP3 fallback failed:", err);
    isLoadingSource = false;
    shouldPlay = false;
    setPlaybackState(State.Error);
    emit(Event.PlaybackError, {
      message: err instanceof Error ? err.message : String(err || "HLS playback failed"),
    });
  } finally {
    if (hlsFallbackController === controller) {
      hlsFallbackController = null;
    }
  }
}

function loadAudioSource(
  audio: HTMLAudioElement,
  url: string,
  autoPlay: boolean,
  headers?: Record<string, string>,
) {
  const seq = ++loadSeq;
  if (autoPlay && url) {
    isLoadingSource = true;
    shouldPlay = true;
    setPlaybackState(State.Loading);
  } else {
    isLoadingSource = false;
    shouldPlay = autoPlay;
  }

  cleanupSourceResources();
  loadedUrl = url;

  if (!url) {
    audio.pause();
    audio.removeAttribute("src");
    return;
  }

  const isHls = url.includes(".m3u8");

  if (isHls) {
    if (Hls.isSupported() && supportsMseMp3()) {
      const headerEntries = normalizeHeaders(headers);
      const instance = new Hls({
        enableWorker: false,
        ...(headerEntries.length > 0
          ? {
              xhrSetup: (xhr) => {
                for (const [key, value] of headerEntries) {
                  xhr.setRequestHeader(key, value);
                }
              },
            }
          : {}),
      });
      let networkRetries = 0;
      let mediaRetries = 0;
      hlsInstance = instance;
      instance.on(Hls.Events.MANIFEST_PARSED, () => {
        if (hlsInstance === instance && shouldPlay) {
          playAudioElement(audio, seq);
        }
      });
      instance.on(Hls.Events.ERROR, (_event, data) => {
        if (hlsInstance !== instance) return;
        if (data.fatal) {
          console.warn("[NimueBlue audio] HLS fatal error:", data.type, data.details);
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR:
              if (shouldPlay && networkRetries < 1) {
                networkRetries += 1;
                instance.startLoad();
              } else {
                isLoadingSource = false;
                shouldPlay = false;
                setPlaybackState(State.Error);
                emit(Event.PlaybackError, {
                  message: data.details || "HLS network error",
                  code: data.response?.code,
                });
              }
              break;
            case Hls.ErrorTypes.MEDIA_ERROR:
              if (shouldPlay && mediaRetries < 1) {
                mediaRetries += 1;
                instance.recoverMediaError();
              } else {
                destroyHls();
                void loadHlsAsMp3Blob(audio, url, seq, headers);
              }
              break;
            default:
              destroyHls();
              void loadHlsAsMp3Blob(audio, url, seq, headers);
              break;
          }
        }
      });
      instance.loadSource(url);
      instance.attachMedia(audio);
      return;
    } else if (audio.canPlayType("application/vnd.apple.mpegurl")) {
      audio.src = url;
      if (shouldPlay) {
        playAudioElement(audio, seq);
      }
      return;
    } else {
      void loadHlsAsMp3Blob(audio, url, seq, headers);
      return;
    }
  }

  audio.src = url;
  if (shouldPlay) {
    playAudioElement(audio, seq);
  }
}

// The browser's audio player, used by the player host when it runs in the page
const TrackPlayer = {
  setupPlayer: async (_options?: any) => {
    if (currentState === State.None) {
      currentState = State.Ready;
    }
    return undefined;
  },
  updateOptions: async (_options?: any) => undefined,
  emit,
  registerPlaybackService: () => {},
  // Each listener hears only the event type it subscribed to, as in the native player
  addEventListener: (event: Event, listener: (data: any) => void) => {
    const forType = (e: any) => {
      if (e.type === event) listener(e);
    };
    listeners.add(forType);
    return { remove: () => listeners.delete(forType) };
  },
  setQueue: async (newQueue: any[]) => {
    loadSeq += 1;
    queue = [...newQueue];
    activeIndex = 0;
    loadedUrl = "";
    isLoadingSource = false;
    shouldPlay = false;
    destroyHls();
    const audio = getAudio();
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
    }
    if (queue.length > 0) {
      emit(Event.PlaybackActiveTrackChanged, { track: queue[0], index: 0 });
    }
    return undefined;
  },
  getQueue: async () => [...queue],
  reset: async () => {
    loadSeq += 1;
    queue = [];
    activeIndex = 0;
    loadedUrl = "";
    shouldPlay = false;
    isLoadingSource = false;
    cleanupSourceResources();
    const audio = getAudio();
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
    }
    setPlaybackState(State.None);
    return undefined;
  },
  getActiveTrack: async () => (queue.length > 0 ? queue[activeIndex] : undefined),
  getActiveTrackIndex: async () => (queue.length > 0 ? activeIndex : undefined),
  getPlaybackState: async (): Promise<PlaybackState> => ({ state: currentState }),
  add: async (tracks: any[] | any, insertBeforeIndex?: number) => {
    const items = Array.isArray(tracks) ? tracks : [tracks];
    if (
      typeof insertBeforeIndex === "number" &&
      insertBeforeIndex >= 0 &&
      insertBeforeIndex < queue.length
    ) {
      queue.splice(insertBeforeIndex, 0, ...items);
      if (insertBeforeIndex <= activeIndex) activeIndex += items.length;
    } else {
      queue.push(...items);
    }
    return undefined;
  },
  remove: async (indexes: number | number[]) => {
    const list = (Array.isArray(indexes) ? indexes : [indexes]).sort((a, b) => b - a);
    for (const index of list) {
      if (index < 0 || index >= queue.length || index === activeIndex) continue;
      queue.splice(index, 1);
      if (index < activeIndex) activeIndex -= 1;
    }
    return undefined;
  },
  move: async (fromIndex: number, toIndex: number) => {
    if (fromIndex < 0 || fromIndex >= queue.length) return undefined;
    const activeTrack = queue[activeIndex];
    const [item] = queue.splice(fromIndex, 1);
    queue.splice(Math.min(Math.max(toIndex, 0), queue.length), 0, item);
    activeIndex = queue.indexOf(activeTrack);
    return undefined;
  },
  removeUpcomingTracks: async () => {
    queue = queue.slice(0, activeIndex + 1);
    return undefined;
  },
  skip: async (index: number) => {
    if (index >= 0 && index < queue.length) {
      activeIndex = index;
      const track = queue[activeIndex];
      emit(Event.PlaybackActiveTrackChanged, { track, index });
      const audio = getAudio();
      if (shouldPlay && audio && track?.url) {
        loadAudioSource(audio, track.url, true, track.headers);
      } else {
        loadSeq += 1;
        loadedUrl = "";
        isLoadingSource = false;
        cleanupSourceResources();
        if (audio) {
          audio.pause();
          audio.removeAttribute("src");
        }
      }
    }
    return undefined;
  },
  skipToNext: async () => {
    if (activeIndex < queue.length - 1) {
      shouldPlay = true;
      await TrackPlayer.skip(activeIndex + 1);
    }
    return undefined;
  },
  skipToPrevious: async () => {
    if (activeIndex > 0) {
      shouldPlay = true;
      await TrackPlayer.skip(activeIndex - 1);
    }
    return undefined;
  },
  play: async () => {
    shouldPlay = true;
    const audio = getAudio();
    if (audio) {
      const activeTrack = queue[activeIndex];
      const targetUrl = activeTrack?.url || "";
      if (targetUrl && loadedUrl !== targetUrl) {
        loadAudioSource(audio, targetUrl, true, activeTrack?.headers);
      } else if (isLoadingSource || currentState === State.Loading) {
        // Source is already loading with autoPlay enabled.
      } else if (hlsInstance) {
        setPlaybackState(State.Playing);
        hlsInstance.startLoad();
        playAudioElement(audio, loadSeq);
      } else if (audio.src) {
        setPlaybackState(State.Playing);
        playAudioElement(audio, loadSeq);
      }
    } else {
      setPlaybackState(State.Playing);
    }
  },
  pause: async () => {
    loadSeq += 1;
    const wasLoading = isLoadingSource;
    shouldPlay = false;
    isLoadingSource = false;
    if (hlsFallbackController) {
      hlsFallbackController.abort();
      hlsFallbackController = null;
    }
    if (wasLoading && !activeBlobUrl && !hlsInstance) {
      loadedUrl = "";
    }
    setPlaybackState(State.Paused);
    const audio = getAudio();
    if (audio) {
      audio.pause();
    }
  },
  stop: async () => {
    loadSeq += 1;
    shouldPlay = false;
    isLoadingSource = false;
    if (hlsFallbackController) {
      hlsFallbackController.abort();
      hlsFallbackController = null;
    }
    if (hlsInstance) {
      hlsInstance.stopLoad();
    }
    const audio = getAudio();
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    setPlaybackState(State.Stopped);
  },
  seekTo: async (position: number) => {
    const audio = getAudio();
    if (audio) audio.currentTime = position;
  },
  getProgress: async () => {
    const audio = getAudio();
    return {
      position: audio?.currentTime || 0,
      duration: audio?.duration || 0,
      buffered: 0,
    };
  },
  setRepeatMode: async (mode: RepeatMode) => {
    repeatMode = mode;
  },
  getRepeatMode: async () => repeatMode,
};

export default TrackPlayer;

import { useState, useEffect, useRef } from "react";

export function usePlaybackState(): PlaybackState {
  const [state, setState] = useState<State>(currentState);

  useEffect(() => {
    setState(currentState);
    const listener = (e: any) => {
      if (e.type === Event.PlaybackState && e.state !== undefined) {
        setState(e.state);
      }
    };
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  return { state };
}

export function useProgress(updateInterval: number = 250) {
  const [progress, setProgress] = useState(latestProgress);

  useEffect(() => {
    if (isWebViewBridge()) {
      setProgress(latestProgress);
      const listener = (e: any) => {
        if (e.type === Event.PlaybackProgressUpdated) {
          setProgress({
            position: e.position || 0,
            duration: e.duration || 0,
            buffered: e.buffered || 0,
          });
        }
      };
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }

    const audio = getAudio();
    if (!audio) return;

    const update = () => {
      setProgress({
        position: audio.currentTime || 0,
        duration: audio.duration || 0,
        buffered: 0,
      });
    };

    update();
    audio.addEventListener("timeupdate", update);
    audio.addEventListener("loadedmetadata", update);
    audio.addEventListener("durationchange", update);
    audio.addEventListener("seeking", update);
    audio.addEventListener("seeked", update);

    const intervalId = setInterval(update, updateInterval);

    return () => {
      audio.removeEventListener("timeupdate", update);
      audio.removeEventListener("loadedmetadata", update);
      audio.removeEventListener("durationchange", update);
      audio.removeEventListener("seeking", update);
      audio.removeEventListener("seeked", update);
      clearInterval(intervalId);
    };
  }, [updateInterval]);

  return progress;
}

export function useTrackPlayerEvents(events: Event[], handler: (event: any) => void) {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const eventsKey = events.join("|");

  useEffect(() => {
    const listener = (e: any) => {
      if (events.includes(e.type)) handlerRef.current(e);
    };
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventsKey]);
}
