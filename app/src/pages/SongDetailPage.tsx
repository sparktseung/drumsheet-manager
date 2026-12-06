import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { Document, Page, pdfjs } from "react-pdf";
import "react-pdf/dist/Page/TextLayer.css";
import "react-pdf/dist/Page/AnnotationLayer.css";

import { API_BASE_URL, fetchSong, type SongRow } from "../api/client";

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    "pdfjs-dist/build/pdf.worker.min.mjs",
    import.meta.url,
).toString();

const BAR_HEIGHT = 56;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 1.2;
const ZOOM_STEP = 0.05;
const DEFAULT_TITLE = document.title;

function clampZoom(value: number): number {
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

function formatTime(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) {
        return "0:00";
    }

    const totalSeconds = Math.floor(seconds);
    const minutes = Math.floor(totalSeconds / 60);
    const remainingSeconds = totalSeconds % 60;
    return `${minutes}:${String(remainingSeconds).padStart(2, "0")}`;
}

export default function SongDetailPage() {
    const { songId } = useParams<{ songId: string }>();
    const audioRef = useRef<HTMLAudioElement>(null);
    const startTimeoutRef = useRef<number | null>(null);
    const countdownIntervalRef = useRef<number | null>(null);
    const audioContextRef = useRef<AudioContext | null>(null);
    const gainNodeRef = useRef<GainNode | null>(null);
    const [playing, setPlaying] = useState(false);
    const [pendingStart, setPendingStart] = useState(false);
    const [delaySeconds, setDelaySeconds] = useState(3);
    const [countdownSeconds, setCountdownSeconds] = useState<number | null>(null);
    const [currentTime, setCurrentTime] = useState(0);
    const [duration, setDuration] = useState(0);
    const [gainDb, setGainDb] = useState<number | null>(null);
    const [zoomScale, setZoomScale] = useState(1);
    const [viewportHeight, setViewportHeight] = useState(window.innerHeight);
    const [numPages, setNumPages] = useState(0);
    const [song, setSong] = useState<SongRow | null>(null);

    useEffect(() => {
        if (!songId) return;

        let cancelled = false;
        fetchSong(songId)
            .then((fetchedSong) => {
                if (cancelled) return;
                setSong(fetchedSong);
                if (fetchedSong.loudness_gain_db != null) {
                    setGainDb(fetchedSong.loudness_gain_db);
                }
            })
            .catch(() => {
                /* play without gain adjustment */
            });

        return () => {
            cancelled = true;
        };
    }, [songId]);

    useEffect(() => {
        const artist = song?.artist_local ?? song?.artist_en;
        const songName = song?.song_name_local ?? song?.song_name_en;
        document.title =
            artist && songName ? `${artist} - ${songName}` : DEFAULT_TITLE;

        return () => {
            document.title = DEFAULT_TITLE;
        };
    }, [song]);

    useEffect(() => {
        function onResize() {
            setViewportHeight(window.innerHeight);
        }

        window.addEventListener("resize", onResize);

        return () => {
            window.removeEventListener("resize", onResize);
            if (startTimeoutRef.current !== null) {
                window.clearTimeout(startTimeoutRef.current);
            }
            if (countdownIntervalRef.current !== null) {
                window.clearInterval(countdownIntervalRef.current);
            }
            audioContextRef.current?.close().catch(() => {});
            audioContextRef.current = null;
            gainNodeRef.current = null;
        };
    }, []);

    const audioGraphReadyRef = useRef(false);

    async function ensureAudioGraph(): Promise<boolean> {
        if (audioGraphReadyRef.current) return true;
        if (audioContextRef.current) return true;

        const audio = audioRef.current;
        if (!audio) return false;

        try {
            const ctx = new AudioContext();
            const source = ctx.createMediaElementSource(audio);
            const gainNode = ctx.createGain();
            gainNode.gain.value = gainDb != null ? 10 ** (gainDb / 20) : 1;
            source.connect(gainNode);
            gainNode.connect(ctx.destination);

            audioContextRef.current = ctx;
            gainNodeRef.current = gainNode;

            if (ctx.state === "suspended") {
                await ctx.resume();
            }

            audioGraphReadyRef.current = true;
            return true;
        } catch {
            audioContextRef.current = null;
            gainNodeRef.current = null;
            return false;
        }
    }

    useEffect(() => {
        const node = gainNodeRef.current;
        if (!node || gainDb == null) return;
        node.gain.value = 10 ** (gainDb / 20);
    }, [gainDb]);

    if (!songId) {
        return (
            <div className="viewer-shell">
                <p style={{ padding: "2rem", color: "#fff" }}>Missing song id.</p>
            </div>
        );
    }

    const safeBaseUrl = API_BASE_URL.replace(/\/$/, "");
    const drumSheetUrl = `${safeBaseUrl}/files/drum-sheet/${songId}`;
    const audioUrl = `${safeBaseUrl}/files/audio/${songId}`;
    const pageHeight = Math.max(260, viewportHeight - BAR_HEIGHT);

    function onDocumentLoadSuccess({ numPages: n }: { numPages: number }) {
        setNumPages(n);
    }

    function clearPendingStart() {
        if (startTimeoutRef.current !== null) {
            window.clearTimeout(startTimeoutRef.current);
            startTimeoutRef.current = null;
        }
        if (countdownIntervalRef.current !== null) {
            window.clearInterval(countdownIntervalRef.current);
            countdownIntervalRef.current = null;
        }
        setPendingStart(false);
        setCountdownSeconds(null);
    }

    async function togglePlay() {
        const audio = audioRef.current;
        if (!audio) return;

        const graphReady = await ensureAudioGraph();

        if (!graphReady) {
            if (pendingStart) clearPendingStart();
            if (playing) {
                audio.pause();
                setPlaying(false);
            } else {
                void audio.play().catch(() => setPlaying(false));
            }
            return;
        }

        if (pendingStart) {
            clearPendingStart();
            return;
        }

        if (playing) {
            audio.pause();
            setPlaying(false);
            clearPendingStart();
        } else {
            const isAtBeginning = audio.currentTime <= 0.05;
            const shouldDelayStart = delaySeconds > 0 && isAtBeginning;

            if (!shouldDelayStart) {
                void audio.play().catch(() => {
                    setPlaying(false);
                });
                return;
            }

            setPendingStart(true);
            setCountdownSeconds(delaySeconds);
            const startAt = Date.now() + delaySeconds * 1000;

            countdownIntervalRef.current = window.setInterval(() => {
                const nextSeconds = Math.max(0, Math.ceil((startAt - Date.now()) / 1000));
                setCountdownSeconds(nextSeconds);
            }, 100);

            startTimeoutRef.current = window.setTimeout(() => {
                clearPendingStart();
                void audio.play().catch(() => {
                    setPlaying(false);
                });
            }, delaySeconds * 1000);
        }
    }

    function setPlaybackPosition(nextTime: number) {
        const audio = audioRef.current;
        if (!audio) return;

        const safeDuration = Number.isFinite(audio.duration) ? audio.duration : 0;
        const clampedTime = Math.min(Math.max(nextTime, 0), safeDuration);
        audio.currentTime = clampedTime;
        setCurrentTime(clampedTime);
    }

    function skipBy(secondsDelta: number) {
        const audio = audioRef.current;
        if (!audio) return;
        setPlaybackPosition(audio.currentTime + secondsDelta);
    }

    function resetPlayback() {
        const audio = audioRef.current;
        if (!audio) return;

        clearPendingStart();
        audio.pause();
        setPlaying(false);
        setPlaybackPosition(0);
    }

    function onSeek(event: ChangeEvent<HTMLInputElement>) {
        const nextTime = Number(event.target.value);
        setPlaybackPosition(nextTime);
    }

    function adjustZoom(delta: number) {
        setZoomScale((value) => clampZoom(value + delta));
    }

    return (
        <div className="viewer-shell">
            <div className="viewer-scroll-area">
                <Document
                    file={drumSheetUrl}
                    onLoadSuccess={onDocumentLoadSuccess}
                    className="viewer-pages-row"
                >
                    {Array.from({ length: numPages }, (_, i) => (
                        <Page
                            key={i + 1}
                            pageNumber={i + 1}
                            height={pageHeight}
                            scale={zoomScale}
                            renderTextLayer={false}
                            renderAnnotationLayer={false}
                        />
                    ))}
                </Document>
            </div>
            <div className="viewer-bar">
                <div className="viewer-bar-side viewer-bar-side-left">
                    <label className="viewer-delay-control" htmlFor="viewer-delay-seconds">
                        <span title="Gives you time to grab your sticks before playback starts">Start Song in {delaySeconds}s</span>
                        <input
                            id="viewer-delay-seconds"
                            type="range"
                            min="0"
                            max="10"
                            step="1"
                            value={delaySeconds}
                            onChange={(event) => setDelaySeconds(Number(event.target.value))}
                        />
                    </label>
                </div>
                <div className="viewer-bar-center">
                    <button
                        className={`button viewer-play-btn ${playing ? "is-playing" : ""}`}
                        type="button"
                        onClick={togglePlay}
                        aria-label={playing ? "Pause" : pendingStart ? "Cancel delayed start" : "Play"}
                    >
                        {playing ? "Pause" : pendingStart ? `Start in ${countdownSeconds ?? delaySeconds}s` : "Play"}
                    </button>
                    <button
                        className="button viewer-play-btn viewer-reset-btn"
                        type="button"
                        onClick={resetPlayback}
                    >
                        Reset
                    </button>
                </div>
                <div className="viewer-bar-side viewer-bar-side-right">
                    <div className="viewer-right-controls">
                        <div className="viewer-progress-control">
                            <button
                                className="button subtle viewer-seek-btn"
                                type="button"
                                onClick={() => skipBy(-10)}
                                aria-label="Rewind 10 seconds"
                            >
                                -10s
                            </button>
                            <span>{formatTime(currentTime)}</span>
                            <input
                                id="viewer-progress-seconds"
                                type="range"
                                min="0"
                                max={duration || 0}
                                step="0.1"
                                value={Math.min(currentTime, duration || 0)}
                                onChange={onSeek}
                            />
                            <span>{formatTime(duration)}</span>
                            <button
                                className="button subtle viewer-seek-btn"
                                type="button"
                                onClick={() => skipBy(10)}
                                aria-label="Fast-forward 10 seconds"
                            >
                                +10s
                            </button>
                        </div>
                        <div className="viewer-zoom-control" aria-label="PDF zoom controls">
                            <button
                                className="button subtle viewer-zoom-btn"
                                type="button"
                                onClick={() => adjustZoom(-ZOOM_STEP)}
                                aria-label="Zoom out"
                            >
                                -
                            </button>
                            <span>{Math.round(zoomScale * 100)}%</span>
                            <button
                                className="button subtle viewer-zoom-btn"
                                type="button"
                                onClick={() => adjustZoom(ZOOM_STEP)}
                                aria-label="Zoom in"
                            >
                                +
                            </button>
                        </div>
                    </div>
                </div>
                <audio
                    ref={audioRef}
                    src={audioUrl}
                    crossOrigin="anonymous"
                    onLoadedMetadata={(event) => {
                        setDuration(event.currentTarget.duration || 0);
                    }}
                    onTimeUpdate={(event) => {
                        setCurrentTime(event.currentTarget.currentTime);
                    }}
                    onPlay={() => setPlaying(true)}
                    onPause={() => setPlaying(false)}
                    onEnded={() => {
                        setPlaying(false);
                        setCurrentTime(0);
                    }}
                />
            </div>
        </div>
    );
}
